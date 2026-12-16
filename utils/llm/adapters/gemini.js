const { GoogleGenAI } = require("@google/genai");
const { OpenAIApi, Configuration } = require("openai");
const config = require("../../../config.js");
const logger = require("../../logger");
const { summarizeFailure } = require("../../toolErrors");
const { fetchMedia } = require("../media");
const { completeChat } = require("./openaiCompat");

const OPENAI_COMPAT_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
// Google's documented placeholder for tool calls that another model made.
const FOREIGN_CALL_SIGNATURE = "skip_thought_signature_validator";

const VOICE_PROMPT = "Transcribe the speech word for word, in its own language. If there is no speech, leave transcript empty. " +
  "In tone, describe in one short sentence how it sounds and any notable background sound. " +
  "The speaker is in a casino Discord server whose currency is called koku.";
const VOICE_SCHEMA = {
  type: "OBJECT",
  properties: { transcript: { type: "STRING" }, tone: { type: "STRING" } },
  required: ["transcript", "tone"],
};
const VOICE_MAX_OUTPUT_TOKENS = 4000;
const VIDEO_MAX_OUTPUT_TOKENS = 1500;
const GIF_MAX_OUTPUT_TOKENS = 400;
const VIDEO_TYPE_ALIASES = { "video/quicktime": "video/mov", "video/x-m4v": "video/mp4" };
const AUDIO_TYPE_ALIASES = { "audio/x-wav": "audio/wav", "audio/mp4": "audio/m4a", "audio/x-m4a": "audio/m4a" };

let _client = null;
function getClient() {
  if (_client) return _client;
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    logger.warn("GEMINI_API_KEY is not set — Gemini features will be unavailable.");
    return null;
  }
  _client = new GoogleGenAI({ apiKey });
  return _client;
}

// All pictures share one inline request, so they also share its size cap.
async function loadImages(urls) {
  const images = [];
  let firstError = null;
  let remaining = config.GEMINI_MEDIA_MAX_BYTES;
  for (const url of urls) {
    const media = await fetchMedia(url, { maxBytes: remaining });
    if (media.error) {
      firstError = firstError || media;
      continue;
    }
    remaining -= Buffer.byteLength(media.base64, "base64");
    images.push(media);
  }
  return { images, firstError };
}

async function describeImage({ imageUrls, userHint = null, model }) {
  const ai = getClient();
  if (!ai) return { error: "Vision is unavailable (GEMINI_API_KEY not configured)." };

  const { images, firstError } = await loadImages(imageUrls);
  if (images.length === 0) return firstError;

  const several = images.length > 1;
  const subject = several ? `${images.length} images` : "an image";
  let promptText = several
    ? "Describe each image in order, numbered, in 1-3 sentences each. Note subjects, setting, mood, text, anything unusual, and how the images relate."
    : "Describe this image in 2-4 sentences. Note subjects, setting, mood, text, and anything unusual.";
  if (userHint) {
    promptText = `A user has shared ${subject} and said: "${userHint}". Start with one sentence saying what ${several ? "each image" : "the image"} shows. Then, if they asked something, answer it directly using what you see as your source, and include any relevant context that supports your answer. If they asked for the image to be changed, only describe it.`;
  }

  // Every other failure here returns { error }, and callers rely on that — a
  // throw from the API would abort the whole message handler.
  let raw;
  try {
    raw = await ai.models.generateContent({
      model,
      contents: [{
        role: "user",
        parts: [
          { text: promptText },
          ...images.map(media => ({ inlineData: { mimeType: media.mimeType, data: media.base64 } })),
        ],
      }],
    });
  } catch (err) {
    const { code, retryable, reason } = summarizeFailure(err);
    logger.error(`[Gemini] describeImage failed (${code}): ${err.message}`);
    return {
      error: `vision is unavailable right now, ${reason}`,
      error_code: code,
      retryable,
      upstreamStatus: Number.isInteger(err?.status) ? err.status : null,
      upstreamMessage: err?.message || "",
    };
  }

  const text =
        raw?.text ??
        raw?.candidates?.[0]?.content?.parts?.find(p => p.text)?.text ??
        null;
  if (!text) {
    logger.warn("[Gemini] describeImage returned no text.");
    return { error: "Vision model returned no description (possibly blocked or filtered).", raw };
  }
  return { description: text.trim(), skipped: imageUrls.length - images.length, raw };
}

function isConfigured() {
  return Boolean(process.env.GEMINI_API_KEY);
}

async function generateImage({ prompt, source = null, model }) {
  const ai = getClient();
  if (!ai) throw new Error("GEMINI_API_KEY is not set.");

  const parts = [{ text: source ? `Edit the attached image: ${prompt}` : `Generate an image: ${prompt}` }];
  if (source) parts.push({ inlineData: { mimeType: source.mimeType, data: source.base64 } });

  const raw = await ai.models.generateContent({
    model,
    contents: [{ role: "user", parts }],
    config: { responseModalities: ["TEXT", "IMAGE"] },
  });

  const candidate = raw?.candidates?.[0];
  const image = (candidate?.content?.parts ?? []).find(p => p.inlineData?.data && !p.thought)?.inlineData;
  if (!image) {
    logger.warn(`[Gemini] generateImage returned no image (finish=${candidate?.finishReason ?? "none"}, block=${raw?.promptFeedback?.blockReason ?? "none"}).`);
    return { buffer: null, raw };
  }
  return { buffer: Buffer.from(image.data, "base64"), mimeType: image.mimeType || "image/png", text: null, raw };
}

async function transcribeAudio({ media, model }) {
  const ai = getClient();
  if (!ai) throw new Error("GEMINI_API_KEY is not set.");

  const raw = await ai.models.generateContent({
    model,
    contents: [{ role: "user", parts: [{ text: VOICE_PROMPT }, { inlineData: { mimeType: AUDIO_TYPE_ALIASES[media.mimeType] || media.mimeType, data: media.base64 } }] }],
    config: { responseMimeType: "application/json", responseSchema: VOICE_SCHEMA, maxOutputTokens: VOICE_MAX_OUTPUT_TOKENS },
  });
  try {
    const { transcript, tone } = JSON.parse(raw.text);
    return { transcript: (transcript || "").trim(), tone: (tone || "").trim(), raw };
  } catch (err) {
    logger.warn(`[Gemini] transcribeAudio returned unusable output (finish=${raw?.candidates?.[0]?.finishReason ?? "none"}): ${err.message}`);
    return { transcript: null, tone: null, raw };
  }
}

function videoPrompt(question) {
  const report = "Only report what you see and hear in the video itself, even if you recognize it.";
  if (question) return `Someone shared this video and said: "${question}". Start with one sentence saying what the video is. If they asked something, answer it directly with rough timestamps. Otherwise describe what happens in order, what is said, any text on screen, and the tone, in at most 200 words. ${report}`;
  return `Describe this video for someone who has not seen it, in at most 200 words: what it is, what happens in order with rough timestamps, what is said (quote the best line), any text on screen, and the tone. ${report}`;
}

async function watchVideo({ youtubeUrl = null, media = null, start = 0, seconds, fps, question = null, model }) {
  const ai = getClient();
  if (!ai) throw new Error("GEMINI_API_KEY is not set.");

  const source = youtubeUrl
    ? { fileData: { fileUri: youtubeUrl } }
    : { inlineData: { mimeType: VIDEO_TYPE_ALIASES[media.mimeType] || media.mimeType, data: media.base64 } };
  const raw = await ai.models.generateContent({
    model,
    contents: [{
      role: "user",
      parts: [
        { ...source, videoMetadata: { startOffset: `${start}s`, endOffset: `${start + seconds}s`, fps } },
        { text: videoPrompt(question) },
      ],
    }],
    config: { mediaResolution: "MEDIA_RESOLUTION_LOW", maxOutputTokens: VIDEO_MAX_OUTPUT_TOKENS },
  });
  const description = raw?.text?.trim() || null;
  if (!description) logger.warn(`[Gemini] watchVideo returned no text (finish=${raw?.candidates?.[0]?.finishReason ?? "none"}, block=${raw?.promptFeedback?.blockReason ?? "none"}).`);
  return { description, raw };
}

const GIF_PROMPTS = {
  gif: "This is a GIF someone posted in a chat. In 1 to 3 short sentences: what happens in it from start to end, any caption word for word, who or what it is if you are sure, and the feeling or joke it is used for. If some text is too small to read clearly, say it is there but do not quote it.",
  sticker: "This is a sticker someone posted in a chat. In 1 or 2 short sentences: what it shows, any text word for word, and the feeling it is used for.",
  picture: "Describe this image in 2 to 4 sentences. Note subjects, setting, mood, text, and anything unusual.",
};

// Labeled as an image, a GIF is read as its first frame only. Labeled as a video, all of it is watched.
async function describeGif({ media, kind, question = null, fps, seconds, model }) {
  const ai = getClient();
  if (!ai) throw new Error("GEMINI_API_KEY is not set.");

  const mimeType = media.mimeType === "image/gif" ? "video/gif" : media.mimeType;
  const part = { inlineData: { mimeType, data: media.base64 } };
  if (mimeType.startsWith("video/")) part.videoMetadata = { fps, endOffset: `${seconds}s` };
  const prompt = question ? `${GIF_PROMPTS[kind]} Then answer what was said about it: "${question}"` : GIF_PROMPTS[kind];
  const raw = await ai.models.generateContent({
    model,
    contents: [{ role: "user", parts: [part, { text: prompt }] }],
    // Small text was misread at anything below high, which costs about four times as much.
    config: { mediaResolution: question ? "MEDIA_RESOLUTION_HIGH" : "MEDIA_RESOLUTION_LOW", maxOutputTokens: GIF_MAX_OUTPUT_TOKENS },
  });
  return { description: raw?.text?.trim() || null, raw };
}

let _chatClient = null;
function getChatClient() {
  if (_chatClient) return _chatClient;
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY is not set.");
  _chatClient = new OpenAIApi(new Configuration({ apiKey, basePath: OPENAI_COMPAT_URL }));
  return _chatClient;
}

// Gemini rejects a turn whose first tool call carries no signature, which is every call DeepSeek made.
function toGeminiMessage({ reasoning_content, ...message }) {
  if (message.role !== "assistant" || !message.tool_calls?.length) return message;
  const [first, ...rest] = message.tool_calls;
  if (first.extra_content?.google?.thought_signature) return message;
  return {
    ...message,
    tool_calls: [{ ...first, extra_content: { google: { thought_signature: FOREIGN_CALL_SIGNATURE } } }, ...rest],
  };
}

async function chat(args) {
  let out;
  try {
    out = await completeChat(getChatClient(), { ...args, messages: (args.messages || []).map(toGeminiMessage) });
  } catch (err) {
    if (err.response?.data) err.message = `${err.message}: ${JSON.stringify(err.response.data).slice(0, 500)}`;
    throw err;
  }
  const choice = out.raw?.data?.choices?.[0];
  if (!choice) throw new Error("Gemini returned no chat choice.");
  return out;
}

module.exports = { describeImage, generateImage, transcribeAudio, watchVideo, describeGif, chat, toGeminiMessage, isConfigured, getClient };
