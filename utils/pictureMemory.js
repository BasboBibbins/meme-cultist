const messageArchive = require("./messageArchive");

const DESCRIPTION_CHARS = 1000;
const CAPTION_CHARS = 200;
const MADE_CHARS = 800;
const CHANGE_CHARS = 160;
const VIDEO_LABEL = "Video: ";
const LABEL = /^Picture(?: made for [^:]*)?: /;
const CAPTION = / \(posted with the words ".*"\)$/;

function tidy(text, max) {
  return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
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

function withCaption(text, caption) {
  const said = tidy(caption, CAPTION_CHARS);
  return said ? `${text} (posted with the words "${said}")` : text;
}

function sharedPictureText(description, caption) {
  return withCaption(`Picture: ${tidy(description, DESCRIPTION_CHARS)}`, caption);
}

// Videos share the picture rows, but a found video is rewatched by its link rather than reopened.
function sharedVideoText({ name, description }, caption) {
  return withCaption(`${VIDEO_LABEL}${name ? `${name}. ` : ""}${tidy(description, DESCRIPTION_CHARS)}`, caption);
}

function isReopenable(row) {
  return messageArchive.isPictureRow(row) && !row.content.startsWith(VIDEO_LABEL);
}

function recallPicture(messageId) {
  return messageArchive.getPicture(messageId)?.replace(LABEL, "") ?? null;
}

// An edit prompt alone ("make it night") says nothing about the subject, so it carries its source's text.
function madePictureText(made, images = []) {
  const shows = made.map(({ prompt, image }) => {
    if (!image) return tidy(prompt, MADE_CHARS);
    const source = images.find(i => i.id === image);
    const before = (source && recallPicture(source.messageId)?.replace(CAPTION, "")) || "an earlier picture";
    const change = `, then changed: ${tidy(prompt, CHANGE_CHARS)}`;
    return `${before.slice(0, MADE_CHARS - change.length)}${change}`;
  });
  const requester = tidy(made[0]?.requestedBy, 64).replace(/:/g, "") || "someone";
  return `Picture made for ${requester}: ${shows.join("; ")}`;
}

// A picture's row repeats its caption, so it stands in for the caption's own row.
function onePerMessage(rows) {
  const byMessage = new Map();
  for (const row of rows) {
    if (!byMessage.has(row.message_id) || messageArchive.isPictureRow(row)) byMessage.set(row.message_id, row);
  }
  return [...byMessage.values()];
}

module.exports = { madeBy, sharedPictureText, sharedVideoText, isReopenable, madePictureText, recallPicture, onePerMessage };
