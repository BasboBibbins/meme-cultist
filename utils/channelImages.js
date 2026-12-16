const { MessageReferenceType, SnowflakeUtil } = require("discord.js");
const { OOC_PREFIX, BANNED_ROLE, CHANNEL_IMAGES_MAX, CHANNEL_IMAGES_WINDOW_MS } = require("../config.js");
const logger = require("./logger");
const { madeBy, recallPicture } = require("./pictureMemory");
const { fromEmbed } = require("./gifs");

const GENERATED_FILE = /\/generated\.(png|jpg)(\?|$)/;
const LINKED_PICTURE_TYPES = new Set(["image", "gifv"]);
const PICTURE_PERCEPTIONS = new Set(["image", "gif"]);
const ID_DIGITS = 8;
const PROMPT_CHARS = 160;
const SEEN_CHARS = 500;
const RECALL_MAX = 3;
const RECALL_LISTED_MAX = 4;

function imageId(messageId, index) {
  return `img_${messageId.slice(-ID_DIGITS)}${index > 0 ? `_${index + 1}` : ""}`;
}

// Other embeds with pictures are game panels, which only count when someone replies to one.
function embedPicture(embed, pointedAt) {
  const main = embed.image?.url;
  if (main && (pointedAt || GENERATED_FILE.test(main))) return { url: main };
  if (!LINKED_PICTURE_TYPES.has(embed.data?.type)) return null;
  const url = embed.thumbnail?.proxyURL ?? embed.thumbnail?.url;
  const media = fromEmbed(embed);
  return url ? { url, clip: media?.kind === "gif" ? { url: media.url, mimeType: media.mimeType } : null } : null;
}

// `url` is a still for editing, `clip` is the whole animation for looking.
function picturesIn(message, pointedAt = false) {
  const pictures = [];
  for (const part of [message, ...(message.messageSnapshots?.values() ?? [])]) {
    for (const attachment of part.attachments?.values() ?? []) {
      const { url, contentType } = attachment;
      if (contentType?.startsWith("image/")) pictures.push({ url, clip: contentType === "image/gif" ? { url, mimeType: contentType } : null });
    }
    for (const embed of part.embeds ?? []) {
      const picture = embedPicture(embed, pointedAt);
      if (picture) pictures.push(picture);
    }
  }
  return pictures;
}

function imagesFrom(message, role, { client, perceptions }) {
  const made = message.author?.id === client.user.id ? madeBy(client.toolCallHistory?.get(message.id)) : [];
  const pictures = picturesIn(message, role === "replied");
  if (pictures.length === 0) return [];
  const seen = perceptions.find(p => PICTURE_PERCEPTIONS.has(p.kind) && p.messageId === message.id)?.text
    ?? recallPicture(message.id)?.slice(0, SEEN_CHARS)
    ?? null;
  return pictures.map(({ url, clip }, index) => ({
    id: imageId(message.id, index),
    messageId: message.id,
    url,
    clip: clip ?? null,
    role,
    at: message.createdTimestamp,
    position: pictures.length > 1 ? `${index + 1} of ${pictures.length}` : null,
    mine: message.author?.id === client.user.id,
    owner: message.member?.displayName ?? message.author?.displayName ?? message.author?.username ?? "someone",
    made: made[index] ?? null,
    seen,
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

function recalledMessages(client, channelId, resetPoint, now) {
  const recalled = client.recalledPictures?.get(channelId);
  if (!recalled || now - recalled.at > CHANNEL_IMAGES_WINDOW_MS) return [];
  return resetPoint && recalled.at < SnowflakeUtil.timestampFrom(resetPoint) ? [] : recalled.messages;
}

// Kept for the turns after the search, when "put a hat on it" means a picture far older than the window.
async function reopenPictures(messageIds, channel, client) {
  const fetched = await Promise.all(messageIds.slice(0, RECALL_MAX).map(id =>
    channel.messages.fetch({ message: id, force: true }).catch(err => {
      logger.warn(`[ChannelImages] Could not reopen the picture in ${id}: ${err.message}`);
      return null;
    })));
  const messages = fetched.filter(Boolean);
  if (messages.length > 0) client.recalledPictures?.set(channel.id, { at: Date.now(), messages });
  return messages.flatMap(m => imagesFrom(m, "recalled", { client, perceptions: [] }));
}

async function collectImages(message, channel, { client, perceptions = [], now = Date.now() }) {
  const context = { client, perceptions };
  const replied = await fetchReplied(message, channel, now);
  const resetPoint = client.contextResetPoints?.get(channel.id);
  const recent = [...channel.messages.cache.values()]
    .filter(m => m.id !== message.id && m.id !== replied?.id)
    .filter(m => now - m.createdTimestamp <= CHANNEL_IMAGES_WINDOW_MS && isVisible(m, resetPoint))
    .sort((a, b) => b.createdTimestamp - a.createdTimestamp);

  const listed = new Set([message, replied, ...recent].map(m => m?.id));
  const recalled = recalledMessages(client, channel.id, resetPoint, now)
    .filter(m => !listed.has(m.id))
    .flatMap(m => imagesFrom(m, "recalled", context))
    .slice(0, RECALL_LISTED_MAX);

  return [
    ...[
      ...imagesFrom(message, "attached", context),
      ...(replied ? imagesFrom(replied, "replied", context) : []),
      ...recent.flatMap(m => imagesFrom(m, "recent", context)),
    ].slice(0, CHANNEL_IMAGES_MAX - recalled.length),
    ...recalled,
  ];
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

const ROLE_TEXT = { attached: " (attached to the message you are answering)", replied: " (the user is replying to this one)", recalled: " (an older one you just found for them)", recent: "" };

function buildImagesBlock(images, now = Date.now()) {
  if (images.length === 0) return "";
  const listed = new Set(images.map(i => i.id));
  const lines = images.map(image => {
    const source = image.mine
      ? `posted by you${image.made?.requestedBy ? ` for ${image.made.requestedBy}` : ""}`
      : `shared by ${image.owner}`;
    const position = image.position ? `, picture ${image.position} in that message` : "";
    return `- ${image.id}${ROLE_TEXT[image.role]}: ${image.clip ? "GIF " : ""}${source} ${ageText(image.at, now)}${position}, ${contentText(image, listed)}`;
  });
  return ["[Images] Pictures in this conversation. The ids are for your tools only, so never show one to the user.", ...lines].join("\n");
}

function repliedPictureNote(images) {
  const ids = images.filter(image => image.role === "replied").map(image => image.id);
  if (ids.length === 0) return "";
  return `[The message they are replying to shows ${ids.join(", ")}. "This" and "it" mean that picture, even if a newer version exists, unless they want it undone.]`;
}

module.exports = { collectImages, reopenPictures, buildImagesBlock, repliedPictureNote };
