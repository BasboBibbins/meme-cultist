const { dayKey, monthKey, endOfUtcDay, dailyLimit, projectMonth } = require("../webSearchBudget/logic");

const MICROS_PER_DOLLAR = 1_000_000;
const AUDIO_TOKENS_PER_SECOND = 32;
// Measured at low resolution: a fixed share per second for sound, plus one share per frame.
const VIDEO_TOKENS = { perSecond: 25, perFrame: 66 };

// USD per 1M tokens, at the 2027 rate wherever the price rises on Jan 1 so the cap never under-counts.
const GEMINI_PRICING = {
  "gemini-3.5-flash-lite": { input: 0.30, output: 2.50 },
  "gemini-2.5-flash-lite": { input: 0.10, audioInput: 0.30, output: 0.40 },
  "gemini-3.1-flash-lite-image": { input: 0.25, output: 1.50, imageOutput: 30.00, perImage: 0.0336 },
  "gemini-3.8-flash": { input: 1.50, output: 7.50 },
};

const FALLBACK_PRICING = ["input", "audioInput", "output", "imageOutput", "perImage"].reduce((acc, field) => {
  acc[field] = Math.max(...Object.values(GEMINI_PRICING).map(p => p[field] ?? 0));
  return acc;
}, {});

function toMicros(dollars) {
  return Math.round(dollars * MICROS_PER_DOLLAR);
}

function toDollars(micros) {
  return micros / MICROS_PER_DOLLAR;
}

function pricingFor(model) {
  const pricing = GEMINI_PRICING[model];
  return pricing ? { pricing, known: true } : { pricing: FALLBACK_PRICING, known: false };
}

function modalityTokens(details, modality) {
  return (details || [])
    .filter(d => d?.modality === modality)
    .reduce((sum, d) => sum + (d.tokenCount || 0), 0);
}

// Cached input is billed as uncached, which only ever overstates spend.
function costFromUsage(model, usage) {
  const { pricing } = pricingFor(model);
  const u = usage || {};
  const prompt = u.promptTokenCount || 0;
  const audioIn = modalityTokens(u.promptTokensDetails, "AUDIO");
  const output = (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0);
  const imageOut = modalityTokens(u.candidatesTokensDetails, "IMAGE");
  const dollars = (
    (prompt - audioIn) * pricing.input +
    audioIn * (pricing.audioInput ?? pricing.input) +
    (output - imageOut) * pricing.output +
    imageOut * (pricing.imageOutput ?? pricing.output)
  ) / 1_000_000;
  return toMicros(Math.max(0, dollars));
}

// Google's OpenAI-style usage can leave thinking out of completion_tokens, so output is taken from the total.
function costFromChatUsage(model, usage) {
  const prompt = usage?.prompt_tokens || 0;
  const output = Math.max(usage?.completion_tokens || 0, (usage?.total_tokens || 0) - prompt);
  return costFromUsage(model, { promptTokenCount: prompt, candidatesTokenCount: output });
}

function estimateTokensMicros(model, inputTokens, outputTokens) {
  const { pricing } = pricingFor(model);
  return toMicros((inputTokens * pricing.input + outputTokens * pricing.output) / 1_000_000);
}

function estimateAudioMicros(model, seconds, outputTokens) {
  const { pricing } = pricingFor(model);
  const audioTokens = Math.ceil(seconds * AUDIO_TOKENS_PER_SECOND);
  return toMicros((audioTokens * (pricing.audioInput ?? pricing.input) + outputTokens * pricing.output) / 1_000_000);
}

function videoTokensPerSecond(fps) {
  return VIDEO_TOKENS.perSecond + VIDEO_TOKENS.perFrame * fps;
}

function estimateVideoMicros(model, seconds, fps, outputTokens) {
  return estimateTokensMicros(model, Math.ceil(seconds * videoTokensPerSecond(fps)), outputTokens);
}

function watchedSeconds(usage, fps) {
  return (usage?.promptTokenCount || 0) / videoTokensPerSecond(fps);
}

function estimateImageMicros(model, count = 1) {
  const { pricing } = pricingFor(model);
  return toMicros((pricing.perImage || FALLBACK_PRICING.perImage) * count);
}

function evaluateSpend({
  estimate, categoryCap, categoryMonthUsed, categoryDayUsed,
  totalCap, totalMonthUsed, now, pacingFactor, blockedUntil = 0, userCount = 0, userLimit = null,
}) {
  const limit = dailyLimit({
    monthlyBudget: categoryCap,
    monthUsed: categoryMonthUsed,
    dayUsed: categoryDayUsed,
    now,
    pacingFactor,
    dailyFloor: 0,
  });
  const base = { dailyLimit: limit, categoryRemaining: Math.max(0, categoryCap - categoryMonthUsed) };
  if (blockedUntil > now) return { ...base, allowed: false, reason: "provider" };
  if (userLimit !== null && userCount >= userLimit) return { ...base, allowed: false, reason: "user" };
  if (totalMonthUsed + estimate > totalCap) return { ...base, allowed: false, reason: "monthly" };
  if (categoryMonthUsed + estimate > categoryCap) return { ...base, allowed: false, reason: "category" };
  if (categoryDayUsed + estimate > limit) return { ...base, allowed: false, reason: "daily" };
  return { ...base, allowed: true, reason: null };
}

// Spent credits arrive as 402. Every 429 mentions "billing details", even a per-minute rate limit.
function billingExhausted({ status, message }) {
  return status === 402 || (status === 403 && /billing/i.test(message || ""));
}

module.exports = {
  GEMINI_PRICING, AUDIO_TOKENS_PER_SECOND,
  dayKey, monthKey, endOfUtcDay, projectMonth,
  toMicros, toDollars, pricingFor, costFromUsage, costFromChatUsage,
  estimateTokensMicros, estimateAudioMicros, estimateImageMicros, estimateVideoMicros, watchedSeconds,
  evaluateSpend, billingExhausted,
};
