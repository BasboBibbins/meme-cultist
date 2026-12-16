const config = require("../../config.js");
const logger = require("../logger");
const { isSafeUrl } = require("../ssrf");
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
  const check = isSafeUrl(url);
  if (!check.safe) {
    logger.warn(`[Media] Blocked unsafe URL: ${url} (${check.reason})`);
    return refusal(`the ${noun} URL is not allowed: ${check.reason}`, CODES.NOT_PERMITTED);
  }
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (res.url && res.url !== url) {
      const redirect = isSafeUrl(res.url);
      if (!redirect.safe) {
        logger.warn(`[Media] Blocked redirect to unsafe URL: ${res.url} (${redirect.reason})`);
        return refusal(`the ${noun} URL is not allowed: ${redirect.reason}`, CODES.NOT_PERMITTED);
      }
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
