const { StickerFormatType } = require("discord.js");
const llm = require("./llm");
const logger = require("./logger");
const { CODES, summarizeFailure } = require("./toolErrors");
const { isDiscordFile, freshLink, smallerCopies } = require("./discordFiles");

const LINKS = /https?:\/\/[^\s<>"']+/gi;
const TRAILING_MARKUP = /[)\].,!?*_~|]+$/;
const GIF_SITES = /(^|\.)(klipy\.com|tenor\.com|tenor\.co|giphy\.com|gph\.is)$/;
const FILE_TYPES = { gif: "image/gif", webp: "image/webp", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg" };
const CLIP_TYPES = { mp4: "video/mp4", webm: "video/webm" };
const ANIMATED_FLAG = 1 << 5;
const MAX_PER_MESSAGE = 3;
const MAX_REMEMBERED = 500;
const EMBED_WAIT_MS = 2500;
const EMBED_POLL_MS = 250;

const remembered = new Map();

function parseUrl(link) {
  try {
    return new URL(link);
  } catch {
    return null;
  }
}

function isGifSite(url) {
  return GIF_SITES.test(url.hostname);
}

// The same GIF keeps its key across reposts, whichever Discord host or signature the link carries.
function keyFor(link) {
  const url = parseUrl(link);
  if (!url) return link;
  return isDiscordFile(url) ? url.pathname : url.host + url.pathname;
}

// GIF sites put a readable description in the address: /view/bocchi-sad-gif-27572643
function nameFromLink(link) {
  const last = parseUrl(link)?.pathname.split("/").filter(Boolean).pop() ?? "";
  const words = last.split("-").filter(word => /^[a-z]{2,}$/i.test(word) && word.toLowerCase() !== "gif");
  return words.length > 0 && last.includes("-") ? words.join(" ") : null;
}

function partsOf(message) {
  return [message, ...(message?.messageSnapshots?.values() ?? [])];
}

// Discord serves these through its own proxy, so a site that blocks bots never sees the request.
function fromEmbed(embed) {
  const { type, url: page, thumbnail } = embed.data ?? {};
  if (type !== "gifv" && type !== "image") return null;
  const name = type === "gifv" ? nameFromLink(page) ?? embed.data.title ?? null : null;
  if (type === "gifv" && embed.video?.proxyURL) {
    return { kind: "gif", url: embed.video.proxyURL, mimeType: embed.data.video?.content_type ?? "video/mp4", key: keyFor(page), name };
  }
  const url = embed.thumbnail?.proxyURL ?? embed.thumbnail?.url;
  if (!url) return null;
  const mimeType = thumbnail?.content_type ?? FILE_TYPES[parseUrl(url)?.pathname.split(".").pop().toLowerCase()] ?? "image/jpeg";
  const moves = type === "gifv" || mimeType === "image/gif" || Boolean(thumbnail?.flags & ANIMATED_FLAG);
  return { kind: moves ? "gif" : "picture", url, mimeType, key: keyFor(page ?? url), name };
}

function fromEmbeds(message) {
  return partsOf(message).flatMap(part => part?.embeds ?? []).map(fromEmbed).filter(Boolean);
}

function fromAttachment(attachment) {
  if (attachment.contentType !== "image/gif") return null;
  return { kind: "gif", url: attachment.url, mimeType: "image/gif", key: keyFor(attachment.url), name: null, uploaded: true };
}

function fromSticker(sticker) {
  const drawn = sticker.format === StickerFormatType.Lottie;
  return {
    kind: "sticker",
    url: drawn ? null : sticker.url,
    mimeType: sticker.format === StickerFormatType.GIF ? "image/gif" : "image/png",
    key: `sticker/${sticker.id}`,
    name: sticker.name,
  };
}

async function waitForEmbeds(message, waitMs) {
  const deadline = Date.now() + waitMs;
  while (!message.embeds?.length && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, EMBED_POLL_MS));
  }
}

// Returns null for an ordinary link, so only GIF sites and picture files ever wait for an embed.
async function fromLink(message, rawLink, waitMs) {
  const link = rawLink.replace(TRAILING_MARKUP, "");
  const url = parseUrl(link);
  if (!url) return null;
  const extension = url.pathname.split(".").pop().toLowerCase();
  const site = isGifSite(url);
  const mimeType = FILE_TYPES[extension] ?? (site ? CLIP_TYPES[extension] : undefined);
  if (!mimeType && !site && extension !== "gifv") return null;

  const kind = site || mimeType === "image/gif" ? "gif" : "picture";
  const file = { kind, url: link, mimeType, key: keyFor(link), name: site ? nameFromLink(link) : null };
  if (isDiscordFile(url)) return [{ ...file, url: await freshLink(link) }];
  await waitForEmbeds(message, waitMs);
  const embedded = fromEmbeds(message);
  if (embedded.length > 0) return embedded;
  return [mimeType ? file : { ...file, kind: "gif", url: null }];
}

async function findGifs(message, waitMs = EMBED_WAIT_MS) {
  const parts = partsOf(message);
  const found = parts.flatMap(part => [
    ...[...(part?.attachments?.values() ?? [])].map(fromAttachment),
    ...[...(part?.stickers?.values() ?? [])].map(fromSticker),
  ]).filter(Boolean);

  let linked = null;
  for (const link of parts.flatMap(part => part?.content?.match(LINKS) ?? [])) {
    linked = await fromLink(message, link, waitMs);
    if (linked) break;
  }
  const unique = new Map([...found, ...(linked ?? fromEmbeds(message))].map(item => [item.key, item]));
  return [...unique.values()].slice(0, MAX_PER_MESSAGE);
}

// For links that only turn out to be pictures once the page reader has tried them.
function pictureBehindLink(message, page) {
  const embedded = fromEmbeds(message);
  if (embedded.length > 0) return embedded.slice(0, MAX_PER_MESSAGE);
  if (!page?.contentType?.startsWith("image/")) return [];
  return [{ kind: page.contentType === "image/gif" ? "gif" : "picture", url: page.url, mimeType: page.contentType, key: keyFor(page.url), name: null }];
}

function remember(key, seen) {
  remembered.set(key, seen);
  if (remembered.size > MAX_REMEMBERED) remembered.delete(remembered.keys().next().value);
}

async function describeAtAnySize({ url, mimeType, kind }, question) {
  let seen = await llm.describeGif({ url, mimeType, kind, question });
  if (seen.error_code !== CODES.INVALID_INPUT || mimeType.startsWith("video/")) return seen;
  for (const smaller of smallerCopies(url)) {
    seen = await llm.describeGif({ url: smaller, mimeType, kind, question });
    if (!seen.error) break;
  }
  return seen;
}

// Reposts are free: a reaction GIF is described once and reused, so its description must not depend on who asked what.
async function look(item, question) {
  const asks = item.kind === "picture" ? question : null;
  if (!asks && remembered.has(item.key)) return remembered.get(item.key);
  if (!item.url) return null;
  try {
    const seen = await describeAtAnySize(item, asks);
    if (seen.error) {
      logger.warn(`[Gifs] Could not look at ${item.key}: ${seen.error}`);
      return null;
    }
    if (!asks) remember(item.key, seen.description);
    return seen.description;
  } catch (err) {
    logger.error(`[Gifs] Looking at ${item.key} failed (${summarizeFailure(err).code}): ${err.message}`);
    return null;
  }
}

const LABELS = { gif: "GIF", sticker: "Sticker", picture: "Picture" };

function lineFor({ kind, name }, description) {
  const title = `${LABELS[kind]}${name ? ` "${name}"` : ""}`;
  if (description) return `${title}: ${description}`;
  if (name) return `${title}: you only caught the name, so go by what it suggests. If they ask about details, say you didn't get a good look.`;
  return `${title}: it did not load for you. Say so briefly, and do not guess what it showed.`;
}

async function seeGifs(items, { displayName, question = null }) {
  const descriptions = await Promise.all(items.map(item => look(item, question)));
  const lines = items.map((item, i) => lineFor(item, descriptions[i]));
  const reaction = items.some(item => item.kind !== "picture")
    ? ["A GIF or sticker is usually a reaction to what was just said. Answer what they mean by it, the way a friend would, and don't describe it back to them."]
    : [];
  const shown = items.map((item, i) => descriptions[i] && `${LABELS[item.kind]}${item.name ? ` "${item.name}"` : ""}: ${descriptions[i]}`).filter(Boolean);
  const kept = items.map((item, i) => (item.uploaded || item.kind === "picture") && descriptions[i]).filter(Boolean);
  return {
    block: [`[What ${displayName} just posted, as you see it]`, ...lines, ...reaction].join("\n"),
    summary: shown.join(" ") || items.map(item => item.name && `${LABELS[item.kind]} "${item.name}"`).filter(Boolean).join(" ") || null,
    toArchive: kept.join(" ") || null,
  };
}

module.exports = { LINKS, TRAILING_MARKUP, isGifSite, describeAtAnySize, fromEmbed, findGifs, pictureBehindLink, seeGifs, nameFromLink };
