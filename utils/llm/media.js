const config = require("../../config.js");
const logger = require("../logger");
const { fetchSafely } = require("../ssrf");
const { CODES, summarizeFailure } = require("../toolErrors");

const DOWNLOAD_TIMEOUT_MS = 20000;

function refusal(error, code, retryable = false) {
  return { error, error_code: code, retryable };
}

async function readCapped(res, maxBytes) {
  if (Number(res.headers.get("content-length")) > maxBytes) return null;
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > maxBytes) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function fetchMedia(url, { noun = "image", fallbackType = "image/jpeg", maxBytes = config.GEMINI_MEDIA_MAX_BYTES } = {}) {
  try {
    const { res, blocked, target } = await fetchSafely(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (blocked) {
      logger.warn(`[Media] Blocked unsafe URL: ${target} (${blocked})`);
      return refusal(`the ${noun} URL is not allowed: ${blocked}`, CODES.NOT_PERMITTED);
    }
    if (!res.ok) {
      logger.warn(`[Media] Failed to fetch ${noun} (${res.status}): ${url}`);
      return refusal(`the ${noun} could not be downloaded (HTTP ${res.status})`, CODES.NOT_FOUND);
    }
    const buffer = await readCapped(res, maxBytes);
    if (!buffer) {
      logger.warn(`[Media] ${noun} over ${maxBytes} bytes: ${url}`);
      return refusal(`the ${noun} is too large`, CODES.INVALID_INPUT);
    }
    const mimeType = res.headers.get("content-type")?.split(";")[0] || fallbackType;
    return { mimeType, base64: buffer.toString("base64") };
  } catch (err) {
    const { code, retryable, reason } = summarizeFailure(err);
    logger.error(`[Media] Could not download ${noun} (${code}): ${err.message}`);
    return refusal(`the ${noun} could not be downloaded, ${reason}`, code, retryable);
  }
}

module.exports = { fetchMedia };
