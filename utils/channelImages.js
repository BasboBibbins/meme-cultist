const { MessageReferenceType } = require("discord.js");
const { OOC_PREFIX, BANNED_ROLE, CHANNEL_IMAGES_MAX, CHANNEL_IMAGES_WINDOW_MS } = require("../config.js");
const logger = require("./logger");

const GENERATED_FILE = /\/generated\.(png|jpg)(\?|$)/;
const LINKED_PICTURE_TYPES = new Set(["image", "gifv"]);
const ID_DIGITS = 8;
const PROMPT_CHARS = 160;

function imageId(messageId, index) {
  return `img_${messageId.slice(-ID_DIGITS)}${index > 0 ? `_${index + 1}` : ""}`;
}

// Other embeds with pictures are game panels, which only count when someone replies to one.
function embedPicture(embed, pointedAt) {
  const main = embed.image?.url;
  if (main && (pointedAt || GENERATED_FILE.test(main))) return main;
  if (LINKED_PICTURE_TYPES.has(embed.data?.type)) return embed.thumbnail?.proxyURL ?? embed.thumbnail?.url ?? null;
  return null;
}

function pictureUrls(message, pointedAt = false) {
  const urls = [];
  for (const part of [message, ...(message.messageSnapshots?.values() ?? [])]) {
    for (const attachment of part.attachments?.values() ?? []) {
      if (attachment.contentType?.startsWith("image/")) urls.push(attachment.url);
    }
    for (const embed of part.embeds ?? []) {
      const url = embedPicture(embed, pointedAt);
      if (url) urls.push(url);
    }
  }
  return urls;
}

function parseArgs(call) {
  try {
    return JSON.parse(call.function.arguments || "{}");
  } catch {
    return {};
  }
}

function madeBy(calls) {
  return (calls ?? [])
    .filter(c => c.function.name === "generate_image" && c.result?.success)
    .map(c => ({ ...parseArgs(c), requestedBy: c.result.requested_by }));
}

function imagesFrom(message, role, { client, perceptions }) {
  const made = message.author?.id === client.user.id ? madeBy(client.toolCallHistory?.get(message.id)) : [];
  const urls = pictureUrls(message, role === "replied");
  return urls.map((url, index) => ({
    id: imageId(message.id, index),
    url,
    role,
    at: message.createdTimestamp,
    position: urls.length > 1 ? `${index + 1} of ${urls.length}` : null,
    mine: message.author?.id === client.user.id,
    owner: message.member?.displayName ?? message.author?.displayName ?? message.author?.username ?? "someone",
    made: made[index] ?? null,
    seen: perceptions.find(p => p.kind === "image" && p.messageId === message.id)?.text ?? null,
  }));
}

function isVisible(message, resetPoint) {
  return !message.content?.startsWith(OOC_PREFIX)
    && !message.member?.roles?.cache?.has(BANNED_ROLE)
    && (!resetPoint || BigInt(message.id) > BigInt(resetPoint));
}

// Forced past the window because a cached attachment link expires after about a day.
async function fetchReplied(message, channel, now) {
  const ref = message.reference;
  if (!ref?.messageId || ref.type === MessageReferenceType.Forward) return null;
  const cached = channel.messages.cache.get(ref.messageId);
  if (cached && now - cached.createdTimestamp <= CHANNEL_IMAGES_WINDOW_MS) return cached;
  return channel.messages.fetch({ message: ref.messageId, force: true }).catch(err => {
    logger.warn(`[ChannelImages] Could not fetch the replied-to message: ${err.message}`);
    return null;
  });
}

async function collectImages(message, channel, { client, perceptions = [], now = Date.now() }) {
  const context = { client, perceptions };
  const replied = await fetchReplied(message, channel, now);
  const resetPoint = client.contextResetPoints?.get(channel.id);
  const recent = [...channel.messages.cache.values()]
    .filter(m => m.id !== message.id && m.id !== replied?.id)
    .filter(m => now - m.createdTimestamp <= CHANNEL_IMAGES_WINDOW_MS && isVisible(m, resetPoint))
    .sort((a, b) => b.createdTimestamp - a.createdTimestamp);

  return [
    ...imagesFrom(message, "attached", context),
    ...(replied ? imagesFrom(replied, "replied", context) : []),
    ...recent.flatMap(m => imagesFrom(m, "recent", context)),
  ].slice(0, CHANNEL_IMAGES_MAX);
}

function ageText(at, now) {
  const minutes = Math.floor((now - at) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  return minutes < 2880 ? `${Math.floor(minutes / 60)} h ago` : `${Math.floor(minutes / 1440)} days ago`;
}

function contentText(image, listed) {
  if (image.made) {
    const prompt = String(image.made.prompt ?? "").replace(/\s+/g, " ").slice(0, PROMPT_CHARS);
    if (!image.made.image) return `made from "${prompt}"`;
    return `edited from ${listed.has(image.made.image) ? image.made.image : "an earlier picture"} with "${prompt}"`;
  }
  if (image.seen) return image.role === "attached" ? "you are looking at it now" : `shows: ${image.seen}`;
  return "you have not looked at it yet";
}

const ROLE_TEXT = { attached: " (attached to the message you are answering)", replied: " (the user is replying to this one)", recent: "" };

function buildImagesBlock(images, now = Date.now()) {
  if (images.length === 0) return "";
  const listed = new Set(images.map(i => i.id));
  const lines = images.map(image => {
    const source = image.mine
      ? `posted by you${image.made?.requestedBy ? ` for ${image.made.requestedBy}` : ""}`
      : `shared by ${image.owner}`;
    const position = image.position ? `, picture ${image.position} in that message` : "";
    return `- ${image.id}${ROLE_TEXT[image.role]}: ${source} ${ageText(image.at, now)}${position}, ${contentText(image, listed)}`;
  });
  return ["[Images] Pictures in this conversation. The ids are for your tools only, so never show one to the user.", ...lines].join("\n");
}

function repliedPictureNote(images) {
  const ids = images.filter(image => image.role === "replied").map(image => image.id);
  if (ids.length === 0) return "";
  return `[The message they are replying to shows ${ids.join(", ")}. "This" and "it" mean that picture, even if a newer version exists, unless they want it undone.]`;
}

module.exports = { collectImages, buildImagesBlock, repliedPictureNote };
