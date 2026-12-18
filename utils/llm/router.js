// Provider router. Today every task maps to a single adapter; future routing
// (cost-aware fallback, health-aware skipping) lands here.
//
// Each adapter call is wrapped uniformly with retry + timeout. Adapters
// themselves stay retry-naive.

const config = require("../../config.js");
const logger = require("../logger");
const { withTimeout, retryWithBackoff } = require("./retry");
const { estimateCost, estimateTokenCount } = require("./cost");
const deepseek = require("./adapters/deepseek");
const gemini = require("./adapters/gemini");
const cloudflare = require("./adapters/cloudflare");
const embedCache = require("./embedCache");
const health = require("./health");
const { embedBreaker, breakerOpenError } = require("./breaker");
const { classifyToolError, CODES } = require("../toolErrors");
const geminiBudget = require("../geminiBudget");
const { toDollars, estimateTokensMicros, estimateImageMicros, estimateAudioMicros, estimateVideoMicros, watchedSeconds, costFromUsage, costFromChatUsage } = require("../geminiBudget/logic");
const { fetchMedia } = require("./media");

const VISION_ESTIMATE_TOKENS = { perImage: 1200, prompt: 800, output: 1500 };
const IMAGE_ESTIMATE_TOKENS = { input: 2000, output: 1000 };
const CHAT_ESTIMATE_OUTPUT_TOKENS = 2000;
// Used only when Discord gives no duration: the slowest bitrate worth planning for.
const ASSUMED_AUDIO_BYTES_PER_SECOND = 4000;
const ASSUMED_VIDEO_BYTES_PER_SECOND = 40_000;
const VIDEO_ESTIMATE_OUTPUT_TOKENS = 600;
// Half the frames cost a third less on a long video and described it just as well.
const VIDEO_FPS = { short: 1, long: 0.5 };
const GIF_LOOK = { fps: 2, seconds: 10, outputTokens: 120 };
const VIDEO_REFUSALS = {
  user: hold => `they have had you watch their share of videos for today, and it resets <t:${Math.floor(hold.resetsAt / 1000)}:R>`,
  default: () => "watching videos is resting until its allowance refills",
};
const OUTAGE_CODES = new Set([
  CODES.TIMEOUT, CODES.NETWORK, CODES.UPSTREAM_UNAVAILABLE, CODES.UPSTREAM_ERROR, CODES.RATE_LIMITED, CODES.QUOTA_EXCEEDED,
]);

// In-memory per-variant cache stats. Populated by chat() when callers pass
// args.variant. Exposed via getCacheStats() for a future /admin command.
const _cacheStats = new Map();
// A stream aborting before its usage chunk still made a call worth counting.
function recordCacheStats(variant, usage, model) {
  if (!variant) return;
  usage = usage || {};
  const hit = usage.prompt_cache_hit_tokens || 0;
  const miss = usage.prompt_cache_miss_tokens || 0;
  const entry = _cacheStats.get(variant) || { hit: 0, miss: 0, calls: 0, completion: 0, cost: 0 };
  entry.hit += hit;
  entry.miss += miss;
  entry.calls += 1;
  entry.completion += usage.completion_tokens || 0;
  entry.cost += Number(estimateCost({ usage }, model));
  _cacheStats.set(variant, entry);
  const ratio = ((entry.hit / Math.max(1, entry.hit + entry.miss)) || 0).toFixed(2);
  logger.debug(`[cache] variant=${variant} hit=${hit} miss=${miss} cum_ratio=${ratio} calls=${entry.calls}`);
}
function getCacheStats() {
  const out = {};
  for (const [k, v] of _cacheStats.entries()) out[k] = { ...v };
  return out;
}
function resetCacheStats() {
  _cacheStats.clear();
}

// Health is recorded here, once, after the retry ladder resolves — one logical
// call is one health sample, not one per attempt. Every operation except
// chatStream passes through this function, so this is the only place that needs
// to know about it.
async function _run(label, fn, { timeoutMs, retries, baseDelay, provider } = {}) {
  const start = Date.now();
  const effectiveTimeout = timeoutMs ?? config.LLM_DEFAULT_TIMEOUT_MS ?? 60000;
  const effectiveRetries = retries ?? config.LLM_MAX_RETRIES ?? 3;
  try {
    const out = await retryWithBackoff(
      () => withTimeout(fn(), effectiveTimeout, `${label} timed out (${effectiveTimeout}ms)`),
      effectiveRetries,
      baseDelay ?? 1000,
    );
    if (provider) health.record(provider, { ok: true, latency_ms: Date.now() - start });
    return { out, latency_ms: Date.now() - start };
  } catch (err) {
    if (provider) {
      health.record(provider, { ok: false, latency_ms: Date.now() - start, code: classifyToolError(err) });
    }
    throw err;
  }
}

let _fallbackUntil = 0;

function isChatFallbackActive() {
  if (!config.CHAT_FALLBACK_ENABLED || !gemini.isConfigured()) return false;
  return config.CHAT_FALLBACK_FORCE || Date.now() < _fallbackUntil;
}

// Returns whether Gemini should take over; the cooldown spares later calls the full DeepSeek retry ladder.
function noteDeepseekOutage(err) {
  if (!config.CHAT_FALLBACK_ENABLED || !gemini.isConfigured() || !OUTAGE_CODES.has(classifyToolError(err))) return false;
  _fallbackUntil = Date.now() + config.CHAT_FALLBACK_COOLDOWN_MS;
  logger.warn(`[llm] DeepSeek is unavailable (${classifyToolError(err)}), so Gemini answers chat for the next ${Math.round(config.CHAT_FALLBACK_COOLDOWN_MS / 60000)} min.`);
  return true;
}

async function chatWithDeepseek(args) {
  const label = args.label || "chat";
  const { out, latency_ms } = await _run(label, () => deepseek.chat(args), {
    timeoutMs: args.timeoutMs,
    retries: args.retries,
    baseDelay: args.baseDelay,
    provider: "deepseek",
  });
  if (args.variant) recordCacheStats(args.variant, out.usage, args.model);
  return {
    result: out.result,
    usage: { ...out.usage, cost_usd: estimateCost({ usage: out.usage }, args.model) },
    latency_ms,
    raw: out.raw,
  };
}

async function chatWithGemini(args) {
  const model = config.GEMINI_CHAT_MODEL;
  const inputTokens = estimateTokenCount(JSON.stringify([args.messages, args.tools]));
  const hold = geminiBudget.reserve("chat", estimateTokensMicros(model, inputTokens, args.max_tokens ?? CHAT_ESTIMATE_OUTPUT_TOKENS));
  if (!hold.allowed) throw new Error(`Gemini chat budget refused (${hold.reason}).`);
  let result;
  try {
    result = await _run(`${args.label || "chat"}:gemini`, () => gemini.chat({ ...args, model }), {
      timeoutMs: args.timeoutMs,
      retries: 1,
      provider: "gemini",
    });
  } catch (err) {
    settleFailedGeminiCall(hold.reservation, err);
    throw err;
  }
  const { out, latency_ms } = result;
  const micros = costFromChatUsage(model, out.usage);
  geminiBudget.settle(hold.reservation, micros);
  return { result: out.result, usage: { ...out.usage, cost_usd: toDollars(micros).toFixed(6) }, latency_ms, raw: out.raw };
}

// Only calls that set `fallback` may reach Gemini; background work waits for DeepSeek to return.
async function chat(args) {
  const startOnGemini = args.fallback && isChatFallbackActive();
  if (startOnGemini) {
    try {
      return await chatWithGemini(args);
    } catch (err) {
      logger.warn(`[llm] Gemini chat fallback failed, trying DeepSeek: ${err?.message ?? err}`);
    }
  }
  try {
    const answer = await chatWithDeepseek(args);
    _fallbackUntil = 0;
    return answer;
  } catch (err) {
    if (!args.fallback || startOnGemini || !noteDeepseekOutage(err)) throw err;
    try {
      return await chatWithGemini(args);
    } catch (fallbackErr) {
      logger.error(`[llm] Gemini chat fallback failed too: ${fallbackErr?.message ?? fallbackErr}`);
      throw err;
    }
  }
}

// A call that returned usage was billed even if it produced nothing useful.
function settleGeminiCall(reservation, model, out) {
  if (out?.raw?.usageMetadata) {
    geminiBudget.settle(reservation, costFromUsage(model, out.raw.usageMetadata));
    return;
  }
  geminiBudget.release(reservation);
  if (out?.upstreamStatus) geminiBudget.recordProviderError({ status: out.upstreamStatus, message: out.upstreamMessage });
}

// Google may still bill a call we stopped waiting for, so a timeout keeps its reservation.
function settleFailedGeminiCall(reservation, err) {
  if (classifyToolError(err) === CODES.TIMEOUT) return;
  geminiBudget.release(reservation);
  geminiBudget.recordProviderError({ status: err?.status ?? err?.response?.status, message: err?.message });
}

async function describeImage(args) {
  const model = config.GEMINI_VISION_MODEL;
  const estimate = estimateTokensMicros(model, VISION_ESTIMATE_TOKENS.prompt + VISION_ESTIMATE_TOKENS.perImage * args.imageUrls.length, VISION_ESTIMATE_TOKENS.output);
  const hold = geminiBudget.reserve("perception", estimate);
  if (!hold.allowed) {
    return { error: "vision is resting until its allowance refills", error_code: CODES.GEMINI_BUDGET_EXHAUSTED, retryable: false, latency_ms: 0 };
  }
  let result;
  try {
    result = await _run("describeImage", () => gemini.describeImage({ ...args, model }), {
      timeoutMs: args.timeoutMs ?? 30000,
      retries: args.retries ?? 1,
      provider: "gemini",
    });
  } catch (err) {
    settleFailedGeminiCall(hold.reservation, err);
    throw err;
  }
  settleGeminiCall(hold.reservation, model, result.out);
  return { ...result.out, latency_ms: result.latency_ms };
}

async function transcribeAudio({ audioUrl, seconds = null, timeoutMs, retries }) {
  if (!gemini.isConfigured()) return { error: "hearing audio is not set up on this bot", error_code: CODES.NOT_CONFIGURED };
  const tooLong = `the clip is longer than ${Math.round(config.VOICE_MAX_SECONDS / 60)} minutes`;
  if (seconds > config.VOICE_MAX_SECONDS) return { error: tooLong, error_code: CODES.INVALID_INPUT };
  const media = await fetchMedia(audioUrl, { noun: "audio clip", fallbackType: "audio/ogg", maxBytes: config.VOICE_MAX_BYTES });
  if (media.error) return media;

  const model = config.GEMINI_VOICE_MODEL;
  const length = seconds ?? Buffer.byteLength(media.base64, "base64") / ASSUMED_AUDIO_BYTES_PER_SECOND;
  const hold = geminiBudget.reserve("voice", estimateAudioMicros(model, length, 300 + Math.ceil(length * 5)));
  if (!hold.allowed) return { error: "hearing audio is resting until its allowance refills", error_code: CODES.GEMINI_BUDGET_EXHAUSTED };
  let result;
  try {
    result = await _run("transcribeAudio", () => gemini.transcribeAudio({ media, model }), {
      timeoutMs: timeoutMs ?? 45000,
      retries: retries ?? 1,
      provider: "gemini",
    });
  } catch (err) {
    settleFailedGeminiCall(hold.reservation, err);
    throw err;
  }
  const { raw, transcript, tone } = result.out;
  settleGeminiCall(hold.reservation, model, { raw });
  if (transcript === null) return { error: "the audio could not be made out", error_code: CODES.EMPTY_RESULT };
  return { transcript, tone, latency_ms: result.latency_ms };
}

async function watchVideo({ video, question = null, userId = null, timeoutMs }) {
  if (!gemini.isConfigured()) return { error: "watching videos is not set up on this bot", error_code: CODES.NOT_CONFIGURED };
  const media = video.fileUrl ? await fetchMedia(video.fileUrl, { noun: "video", fallbackType: video.mimeType }) : null;
  if (media?.error) return media;
  if (media?.mimeType === "application/octet-stream") media.mimeType = video.mimeType;
  if (media && !media.mimeType.startsWith("video/")) return { error: "that link is not a video file", error_code: CODES.INVALID_INPUT, notVideo: true };

  const model = config.GEMINI_VIDEO_MODEL;
  const fps = media || video.short ? VIDEO_FPS.short : VIDEO_FPS.long;
  const seconds = config.VIDEO_MAX_SECONDS;
  const expected = media ? Math.min(seconds, Buffer.byteLength(media.base64, "base64") / ASSUMED_VIDEO_BYTES_PER_SECOND) : seconds;
  const hold = geminiBudget.reserve("video", estimateVideoMicros(model, expected, fps, VIDEO_ESTIMATE_OUTPUT_TOKENS), { userId });
  if (!hold.allowed) return { error: (VIDEO_REFUSALS[hold.reason] ?? VIDEO_REFUSALS.default)(hold), error_code: CODES.GEMINI_BUDGET_EXHAUSTED };

  let result;
  try {
    result = await _run("watchVideo", () => gemini.watchVideo({ youtubeUrl: video.url, media, start: video.start, seconds, fps, question, model }), {
      timeoutMs: timeoutMs ?? 60000,
      retries: 0,
      provider: "gemini",
    });
  } catch (err) {
    settleFailedGeminiCall(hold.reservation, err);
    const code = classifyToolError(err);
    logger.error(`[llm] watchVideo failed (${code}): ${err?.message ?? err}`);
    if ([400, 403, 404].includes(err?.status)) return { error: "the video is private, restricted, or in a format you cannot play", error_code: CODES.NOT_FOUND };
    return { error: "the video would not load", error_code: code };
  }
  const { raw, description } = result.out;
  settleGeminiCall(hold.reservation, model, { raw });
  if (!description) return { error: "nothing could be made out in the video", error_code: CODES.EMPTY_RESULT };
  return { description, partial: watchedSeconds(raw?.usageMetadata, fps) >= seconds * 0.98, latency_ms: result.latency_ms };
}

async function describeGif({ url, mimeType, kind = "gif", question = null }) {
  if (!gemini.isConfigured()) return { error: "vision is not set up on this bot", error_code: CODES.NOT_CONFIGURED };
  const media = await fetchMedia(url, { noun: kind, fallbackType: mimeType });
  if (media.error) return media;
  if (!/^(image|video)\//.test(media.mimeType)) return { error: "that link is not a picture", error_code: CODES.INVALID_INPUT };

  const model = config.GEMINI_VISION_MODEL;
  const { fps, seconds, outputTokens } = GIF_LOOK;
  const hold = geminiBudget.reserve("perception", estimateVideoMicros(model, seconds, fps, outputTokens));
  if (!hold.allowed) return { error: "vision is resting until its allowance refills", error_code: CODES.GEMINI_BUDGET_EXHAUSTED };
  let result;
  try {
    result = await _run("describeGif", () => gemini.describeGif({ media, kind, question, fps, seconds, model }), {
      timeoutMs: 20000,
      retries: 1,
      provider: "gemini",
    });
  } catch (err) {
    settleFailedGeminiCall(hold.reservation, err);
    throw err;
  }
  const { raw, description } = result.out;
  settleGeminiCall(hold.reservation, model, { raw });
  if (!description) return { error: "nothing could be made out", error_code: CODES.EMPTY_RESULT };
  return { description, latency_ms: result.latency_ms };
}

function imageError(message, code, userMessage) {
  return Object.assign(new Error(message), { toolErrorCode: code, userMessage });
}

async function generateWithGemini({ prompt, imageUrl, userId, timeoutMs, retries }) {
  const source = imageUrl ? await fetchMedia(imageUrl) : null;
  if (source?.error) throw imageError(source.error, source.error_code);

  const model = config.GEMINI_IMAGE_MODEL;
  const estimate = estimateImageMicros(model) + estimateTokensMicros(model, IMAGE_ESTIMATE_TOKENS.input, IMAGE_ESTIMATE_TOKENS.output);
  const hold = geminiBudget.reserve("image", estimate, { userId });
  if (!hold.allowed) {
    const userMessage = hold.reason === "user"
      ? `You've used all your Gemini images for today, so I can't edit that one. They reset <t:${Math.floor(hold.resetsAt / 1000)}:R>.`
      : "Image editing has used up its allowance for now. I can still make new images.";
    throw imageError(`Gemini image budget refused (${hold.reason}).`, CODES.GEMINI_BUDGET_EXHAUSTED, userMessage);
  }

  let result;
  try {
    result = await _run("generateImage", () => gemini.generateImage({ prompt, source, model }), {
      timeoutMs: timeoutMs ?? 45000,
      retries: retries ?? 1,
      provider: "gemini",
    });
  } catch (err) {
    settleFailedGeminiCall(hold.reservation, err);
    throw err;
  }
  const { raw, ...image } = result.out;
  settleGeminiCall(hold.reservation, model, { raw });
  if (!image.buffer) {
    throw imageError("Gemini returned no image.", CODES.EMPTY_RESULT, "The image model wouldn't make that one. Try wording it differently.");
  }
  return { ...image, provider: "gemini", latency_ms: result.latency_ms };
}

// A prompt Gemini declined is never handed to Cloudflare; only outages and spent budgets are.
async function generateImage(args) {
  if (gemini.isConfigured()) {
    try {
      return await generateWithGemini(args);
    } catch (err) {
      if (args.imageUrl || err?.toolErrorCode === CODES.EMPTY_RESULT) throw err;
      logger.warn(`[llm] Gemini image generation unavailable, using Cloudflare: ${err?.message ?? err}`);
    }
  } else if (args.imageUrl) {
    throw imageError("GEMINI_API_KEY is not set.", CODES.NOT_CONFIGURED);
  }
  const { out, latency_ms } = await _run("generateImage", () => cloudflare.generateImage({ prompt: args.prompt }), {
    timeoutMs: args.timeoutMs ?? 60000,
    retries: args.retries ?? 1,
    provider: "cloudflare",
  });
  return { ...out, provider: "cloudflare", latency_ms };
}

async function embed(args) {
  // A cache hit must never reach the health ring: it makes no network call, so
  // recording it as a 0 ms success would flood the ring with fake wins and mask
  // a dead endpoint entirely. The early return keeps that automatic — do not
  // move health recording above this line.
  //
  // `noCache` exists for the health probe, which would otherwise be answered
  // from cache after its first run and stop measuring anything.
  if (!args.noCache) {
    const cached = embedCache.get(args.text);
    if (cached) return { embedding: cached, latency_ms: 0, cached: true };
  }

  // Checked after the cache so a cached hit is served even while the breaker is
  // open — there is no upstream to protect on that path.
  if (embedBreaker.shouldShortCircuit()) throw breakerOpenError("embed");

  try {
    const { out, latency_ms } = await _run("embed", () => cloudflare.embedText(args), {
      timeoutMs: args.timeoutMs ?? 30000,
      retries: args.retries ?? 2,
      provider: "cloudflare",
    });
    embedBreaker.recordSuccess();
    if (!args.noCache) embedCache.set(args.text, out.embedding);
    return { ...out, latency_ms };
  } catch (err) {
    embedBreaker.recordFailure(err);
    throw err;
  }
}

// Streaming does not retry automatically (mid-stream retry would require
// replaying any text already shown to the user). The router still applies a
// first-chunk timeout and a per-chunk inactivity watchdog so a stalled
// upstream cannot hang a Discord reply indefinitely, and emits latency /
// chunk-count telemetry on completion to match the non-streaming `chat()`
// observability.
async function* chatStream(args) {
  const label = args.label || "chatStream";
  const firstChunkMs = args.timeoutMs ?? config.LLM_DEFAULT_TIMEOUT_MS ?? 60000;
  const idleMs = args.streamIdleTimeoutMs ?? config.LLM_STREAM_IDLE_TIMEOUT_MS ?? 30000;
  const start = Date.now();
  let firstChunkAt = null;
  let chunks = 0;
  let usage = null;
  let streamHealthRecorded = false;

  const inner = deepseek.chatStream(args);
  const iter = inner[Symbol.asyncIterator]();

  try {
    while (true) {
      const waitMs = firstChunkAt === null ? firstChunkMs : idleMs;
      const next = iter.next();
      const timeoutErr = new Error(
        firstChunkAt === null
          ? `${label} first chunk timed out (${waitMs}ms)`
          : `${label} stalled — no chunk for ${waitMs}ms`
      );
      let step;
      try {
        step = await withTimeout(next, waitMs, timeoutErr);
      } catch (err) {
        // Best-effort close the upstream iterator so the socket releases.
        try { await iter.return?.(); } catch (_) {}
        logger.warn(`[llm] ${label} stream aborted after ${Date.now() - start}ms (${chunks} chunks): ${err.message}`);
        // Streaming does not pass through _run, so health is recorded here
        // instead. A stream that yielded chunks before dying still delivered
        // value, so only a zero-chunk abort counts as a failed call.
        health.record("deepseek", {
          ok: chunks > 0,
          latency_ms: Date.now() - start,
          code: classifyToolError(err),
        });
        streamHealthRecorded = true;
        if (args.fallback && chunks === 0) noteDeepseekOutage(err);
        throw err;
      }
      if (step.done) break;
      if (firstChunkAt === null) firstChunkAt = Date.now();
      chunks += 1;
      if (step.value?.usage) usage = step.value.usage;
      yield step.value;
    }
  } finally {
    const total = Date.now() - start;
    const ttfb = firstChunkAt !== null ? firstChunkAt - start : null;
    logger.debug(`[llm] ${label} stream done chunks=${chunks} ttfb_ms=${ttfb ?? "n/a"} total_ms=${total}`);
    if (args.variant) recordCacheStats(args.variant, usage, args.model);
    if (!streamHealthRecorded) health.record("deepseek", { ok: true, latency_ms: total });
  }
}

module.exports = {
  chat, chatStream, describeImage, transcribeAudio, watchVideo, describeGif, generateImage, embed, isChatFallbackActive,
  getCacheStats, resetCacheStats,
  getHealth: health.snapshotAll, isDegraded: health.isDegraded, resetHealth: health.reset,
  getBreakerState: () => embedBreaker.snapshot(), resetBreaker: () => embedBreaker.reset(),
};
