const messageArchive = require("./messageArchive");

const VOICE_NOTE_MARKER = "[voice note]";
const MAX_REMEMBERED = 200;

const remembered = new Map();

function findAudioAttachment(message) {
  for (const attachment of message?.attachments?.values() ?? []) {
    if (attachment.contentType?.startsWith("audio/")) return attachment;
  }
  return null;
}

function applyTranscript(message, transcript) {
  if (message.content?.includes(VOICE_NOTE_MARKER)) return;
  message.content = [message.content, `${VOICE_NOTE_MARKER} ${transcript}`].filter(Boolean).join("\n");
}

function rememberVoiceNote(message, transcript, { persist }) {
  remembered.set(message.id, transcript);
  if (remembered.size > MAX_REMEMBERED) remembered.delete(remembered.keys().next().value);
  if (persist) messageArchive.saveTranscript(message.id, transcript, message.createdTimestamp);
  applyTranscript(message, transcript);
}

// Every Discord fetch resets a voice message's content to empty, so this runs again after each one.
function hydrateVoiceNote(message) {
  if (!findAudioAttachment(message)) return message;
  const transcript = remembered.get(message.id) ?? messageArchive.getTranscript(message.id);
  if (transcript) applyTranscript(message, transcript);
  return message;
}

module.exports = { VOICE_NOTE_MARKER, findAudioAttachment, rememberVoiceNote, hydrateVoiceNote };
