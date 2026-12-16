const { MessageReferenceType } = require("discord.js");
const llm = require("./llm");
const logger = require("./logger");
const messageArchive = require("./messageArchive");
const { isVisible, ageText } = require("./channelImages");
const { findAudioAttachment, hydrateVoiceNote, rememberVoiceNote, VOICE_NOTE_MARKER } = require("./voiceNotes");
const { HISTORY_CONVERSATION_GAP_HOURS } = require("../config.js");

const FETCH_LIMIT = 40;
const SIDE_MAX = 6;
const REPLIED_CHARS = 2000;
const NEARBY_CHARS = 300;
const GAP_MS = HISTORY_CONVERSATION_GAP_HOURS * 60 * 60 * 1000;
const UNLISTED_KINDS = new Set(["link", "audio", "video"]);

const HOW_TO_USE = "Their new message is about that one, so read the two together to work out what they want. " +
  "If they want an earlier request done again, do it now, using your tools if it needs them and making any change they ask for. Don't repeat your old answer or point back to it. " +
  "If they want something answered, finished, explained or settled, work from what was said around it. " +
  "If they only pinged you or typed something like \"this\", respond to that message itself. " +
  "The messages around it are background, so don't answer them one by one, and only search the history for something they leave out.";

// Walks outward from the replied-to message and stops where that conversation did.
function sameConversation(outward, start) {
  const kept = [];
  let last = start;
  for (const m of outward) {
    if (kept.length === SIDE_MAX || Math.abs(m.createdTimestamp - last) > GAP_MS) break;
    kept.push(m);
    last = m.createdTimestamp;
  }
  return kept;
}

async function hearClip(message, perceptions) {
  const clip = findAudioAttachment(message);
  if (!clip || message.content?.includes(VOICE_NOTE_MARKER) || perceptions.some(p => p.messageId === message.id)) return null;
  try {
    const { transcript, tone, error } = await llm.transcribeAudio({ audioUrl: clip.url, seconds: clip.duration });
    if (transcript) rememberVoiceNote(message, transcript, { persist: false });
    return error ? null : tone;
  } catch (err) {
    logger.warn(`[Reply] Could not listen to the replied-to clip: ${err.message}`);
    return null;
  }
}

async function loadReply(message, channel, { perceptions = [] } = {}) {
  const ref = message.reference;
  if (!ref?.messageId || ref.type === MessageReferenceType.Forward) return null;
  const missing = { replied: null, before: [], after: [], tone: null };
  let found;
  try {
    found = [...(await channel.messages.fetch({ around: ref.messageId, limit: FETCH_LIMIT })).values()].map(hydrateVoiceNote);
  } catch (err) {
    logger.warn(`[Reply] Could not fetch the replied-to message: ${err.message}`);
    return missing;
  }
  const replied = found.find(m => m.id === ref.messageId);
  if (!replied) return missing;

  const others = found
    .filter(m => !m.system && !m.content?.startsWith("⏳") && isVisible(m))
    .sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  const older = others.filter(m => BigInt(m.id) < BigInt(replied.id)).reverse();
  const newer = others.filter(m => BigInt(m.id) > BigInt(replied.id) && BigInt(m.id) < BigInt(message.id));
  return {
    replied,
    before: sameConversation(older, replied.createdTimestamp).reverse(),
    after: sameConversation(newer, replied.createdTimestamp),
    tone: await hearClip(replied, perceptions),
  };
}

// An edit's source picture sits just before the request and its result just after.
function nearestFirst({ before, after }) {
  const closest = [...before].reverse();
  return Array.from({ length: SIDE_MAX }, (_, i) => [after[i], closest[i]]).flat().filter(Boolean);
}

function embedText(embed) {
  const fields = (embed.fields ?? []).map(f => `${f.name}: ${f.value}`);
  return [embed.title, embed.description, ...fields].filter(Boolean).join(" | ");
}

function attachmentText(message, images, full) {
  const listed = images.filter(i => i.messageId === message.id).map(i => `[picture ${i.id}]`);
  const files = [...(message.attachments?.values() ?? [])].map(({ contentType, url }) => {
    if (contentType?.startsWith("image/")) return listed.length > 0 ? null : "[a picture]";
    if (contentType?.startsWith("video/")) return full ? `[a video file: ${url}]` : "[a video]";
    if (contentType?.startsWith("audio/")) return message.content?.includes(VOICE_NOTE_MARKER) ? null : "[an audio clip]";
    return "[a file]";
  });
  const stickers = [...(message.stickers?.values() ?? [])].map(s => `[sticker "${s.name}"]`);
  return [...listed, ...files, ...stickers].filter(Boolean).join(" ");
}

function textOf(message, images, limit, full = false) {
  const forwarded = [...(message.messageSnapshots?.values() ?? [])].map(s => s.content && `[forwarded] ${s.content}`);
  const words = [message.content, ...forwarded].filter(Boolean).join("\n");
  const panel = message.author.bot || !words ? (message.embeds ?? []).map(embedText).filter(Boolean).join("\n") : "";
  const text = [words, panel].filter(Boolean).join("\n");
  const cut = text.length > limit ? `${text.slice(0, limit)}...` : text;
  return [full ? cut : cut.replace(/\s+/g, " "), attachmentText(message, images, full)].filter(Boolean).join(" ");
}

function nameOf(message) {
  return message.member?.displayName ?? message.author.displayName ?? message.author.username;
}

function lineFor(message, text, botId) {
  return message.author.id === botId ? `You: ${text}` : `[user_${message.author.id}] ${nameOf(message)}: ${text}`;
}

function whatYouSaw(message, perceptions, tone) {
  const seen = perceptions.find(p => p.messageId === message.id && UNLISTED_KINDS.has(p.kind))?.text;
  const stored = messageArchive.getPicture(message.id);
  const text = seen ?? tone ?? (stored?.startsWith("Video: ") ? stored : null);
  return text ? `What you saw or heard in it: ${text}` : null;
}

function buildReplyBlock({ replied, before, after, tone }, { message, botId, images = [], perceptions = [], historyStart = null, now = Date.now() }) {
  const speaker = nameOf(message);
  if (!replied) {
    return `[ReplyTo] ${speaker} is replying to an earlier message that could not be opened, so it may be deleted. Never guess what it said from the rest of the chat. If their new message makes sense without it, answer that. Otherwise use no tools: tell them you can't see that message and ask what it was.`;
  }
  const own = replied.author.id === message.author.id;
  const yours = replied.author.id === botId;
  const whose = own ? "their own" : yours ? "your" : `${nameOf(replied)}'s`;

  const inHistory = m => Boolean(historyStart) && BigInt(m.id) >= BigInt(historyStart);
  const lines = list => list.filter(m => !inHistory(m))
    .map(m => [m, textOf(m, images, NEARBY_CHARS)])
    .filter(([, text]) => text)
    .map(([m, text]) => lineFor(m, text, botId));
  const earlier = lines(before);
  const later = lines(after);

  return [
    `[ReplyTo] ${speaker} is replying to ${whose} message from ${ageText(replied.createdTimestamp, now)}.`,
    ...(earlier.length > 0 ? ["Said just before it:", ...earlier] : []),
    "The message they are replying to:",
    lineFor(replied, textOf(replied, images, REPLIED_CHARS, true) || "[nothing you can read]", botId),
    whatYouSaw(replied, perceptions, tone),
    ...(later.length > 0 ? ["Said just after it:", ...later] : []),
    [...before, ...after].some(inHistory) ? "The rest of what was said around it is in the conversation above." : null,
    HOW_TO_USE,
    own || yours ? null : `If they are simply talking to ${nameOf(replied)}, join in the way anyone else in the chat would.`,
  ].filter(Boolean).join("\n");
}

module.exports = { loadReply, nearestFirst, buildReplyBlock };
