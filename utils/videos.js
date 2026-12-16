const llm = require("./llm");
const logger = require("./logger");
const { CODES } = require("./toolErrors");
const { freshLink } = require("./discordFiles");
const { LINKS, TRAILING_MARKUP, isGifSite } = require("./gifs");
const { VIDEO_MAX_SECONDS } = require("../config.js");

const VIDEO_ID = /^[\w-]{11}$/;
const YOUTUBE_HOSTS = new Set(["youtube.com", "youtube-nocookie.com"]);
const ID_PATHS = new Set(["shorts", "live", "embed", "v"]);
const TITLE_TIMEOUT_MS = 4000;
const FILE_TYPES = { mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime" };
const EMBED_WAIT_MS = 2000;
const EMBED_POLL_MS = 250;

function parseStart(value) {
  if (!value) return 0;
  if (/^\d+s?$/.test(value)) return parseInt(value, 10);
  const parts = value.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  if (!parts) return 0;
  const [, hours = 0, minutes = 0, seconds = 0] = parts;
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}

function parseYouTube(link) {
  let url;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, "");
  const [first, second] = url.pathname.split("/").filter(Boolean);
  let id = null;
  if (host === "youtu.be") id = first;
  else if (YOUTUBE_HOSTS.has(host)) id = ID_PATHS.has(first) ? second : url.searchParams.get("v");
  id = id?.slice(0, 11);
  if (!VIDEO_ID.test(id ?? "")) return null;
  return {
    url: `https://www.youtube.com/watch?v=${id}`,
    start: parseStart(url.searchParams.get("t") ?? url.searchParams.get("start")),
    short: first === "shorts",
  };
}

function parseVideoFile(link) {
  const fileUrl = link.replace(TRAILING_MARKUP, "");
  let url;
  try {
    url = new URL(fileUrl);
  } catch {
    return null;
  }
  if (isGifSite(url)) return null;
  const mimeType = FILE_TYPES[url.pathname.split(".").pop().toLowerCase()];
  return mimeType ? { fileUrl, mimeType } : null;
}

function parseVideoLink(link) {
  return parseYouTube(link) ?? parseVideoFile(link);
}

// Discord proxies the file only when its own player shows it, and site embeds (X, TikTok, YouTube) name their provider.
function playerVideo(embeds) {
  const embed = embeds?.find(e => e.data?.type === "video" && e.video?.proxyURL && !e.provider && !e.author);
  return embed ? { fileUrl: embed.video.proxyURL, mimeType: "video/mp4" } : null;
}

function findVideo(message) {
  const parts = [message, ...(message?.messageSnapshots?.values() ?? [])];
  for (const part of parts) {
    for (const attachment of part?.attachments?.values() ?? []) {
      if (attachment.contentType?.startsWith("video/")) return { fileUrl: attachment.url, mimeType: attachment.contentType };
    }
  }
  for (const part of parts) {
    for (const link of part?.content?.match(LINKS) ?? []) {
      const video = parseVideoLink(link);
      if (video) return video;
    }
  }
  for (const part of parts) {
    const video = playerVideo(part?.embeds);
    if (video) return video;
  }
  return null;
}

// Discord adds embeds to the same message object a moment after it arrives, so only a link with nothing to read is worth waiting on.
async function videoBehindLink(message, page, waitMs = EMBED_WAIT_MS) {
  if (page?.contentType?.startsWith("video/")) return { fileUrl: page.url, mimeType: page.contentType };
  const deadline = Date.now() + (page?.text ? 0 : waitMs);
  while (!message.embeds?.length && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, EMBED_POLL_MS));
  }
  return playerVideo(message.embeds);
}

// Only a 404 or 400 means gone: a watchable video whose owner turned off embedding answers 401.
async function lookUpTitle(url) {
  try {
    const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`, { signal: AbortSignal.timeout(TITLE_TIMEOUT_MS) });
    if (res.status === 404 || res.status === 400) return { missing: true };
    if (!res.ok) return {};
    const { title, author_name: channel } = await res.json();
    return { name: channel ? `"${title}" by ${channel}` : `"${title}"` };
  } catch (err) {
    logger.debug(`[Videos] Title lookup failed for ${url}: ${err.message}`);
    return {};
  }
}

async function watch(video, { question = null, userId = null } = {}) {
  const { missing, name = null } = video.url ? await lookUpTitle(video.url) : {};
  if (missing) return { error: "the video is private or does not exist", error_code: CODES.NOT_FOUND };
  const source = video.fileUrl ? { ...video, fileUrl: await freshLink(video.fileUrl) } : video;
  const seen = await llm.watchVideo({ video: source, question, userId });
  return { ...seen, name };
}

function partialNote({ partial }, { start = 0 }) {
  if (!partial) return "";
  const from = start > 0 ? ` from ${Math.floor(start / 60)}:${String(start % 60).padStart(2, "0")}` : "";
  return `You only watched ${VIDEO_MAX_SECONDS / 60} minutes${from}. If the video runs longer, you have not seen the rest. Say so if it matters.`;
}

function videoContext(seen, video, displayName) {
  const which = seen.name ? `: ${seen.name}` : "";
  if (seen.error) {
    return `[VIDEO UNAVAILABLE: ${displayName} shared a video but you could not watch it${which}]\nReason: ${seen.error}\nTell the user you couldn't watch it and briefly say why, in your own words. Do NOT pretend to have seen it, and do NOT quote error text, status codes, or service names.`;
  }
  return [`[Video you just watched, shared by ${displayName}${which}]`, seen.description, partialNote(seen, video)].filter(Boolean).join("\n");
}

module.exports = { parseYouTube, parseVideoLink, findVideo, videoBehindLink, watch, partialNote, videoContext };
