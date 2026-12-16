const config = require("../../config.js");
const logger = require("../logger");
const store = require("./store");
const {
  dayKey, monthKey, endOfUtcDay, projectMonth, toMicros, toDollars,
  evaluateSpend, billingExhausted,
} = require("./logic");

const USER_USAGE_RETENTION_DAYS = 7;

function categoryCapMicros(category) {
  return toMicros(config.GEMINI_BUDGET_CAPS_USD?.[category] ?? 0);
}

function userLimitFor(category) {
  return config.GEMINI_USER_DAILY_LIMITS?.[category] ?? null;
}

function evaluate(category, estimate, userId, now) {
  const day = dayKey(now);
  const month = monthKey(now);
  const userLimit = userId ? userLimitFor(category) : null;
  const usage = {
    day,
    categoryDayUsed: store.daySpend(day, category),
    categoryMonthUsed: store.monthSpend(month, category),
    totalMonthUsed: store.monthSpend(month),
    userCount: userLimit !== null ? store.userCount(day, userId, category) : 0,
  };
  const decision = evaluateSpend({
    estimate,
    categoryCap: categoryCapMicros(category),
    totalCap: toMicros(config.GEMINI_BUDGET_TOTAL_USD),
    now,
    pacingFactor: config.GEMINI_BUDGET_PACING_FACTOR,
    blockedUntil: store.getState("blockedUntil") || 0,
    userLimit,
    ...usage,
  });
  return { ...usage, ...decision, userLimit };
}

// Synchronous from check to write, so two concurrent calls cannot both take the last cents.
function reserve(category, estimateMicros, { userId = null, now = Date.now() } = {}) {
  const decision = evaluate(category, estimateMicros, userId, now);
  if (!decision.allowed) {
    logger.log(`[GeminiBudget] ${category} refused (${decision.reason}): $${toDollars(decision.categoryMonthUsed).toFixed(4)} of $${toDollars(categoryCapMicros(category)).toFixed(2)} this month.`);
    return { allowed: false, reason: decision.reason, resetsAt: endOfUtcDay(now) };
  }
  store.adjustSpend(decision.day, category, estimateMicros);
  const countsUser = decision.userLimit !== null;
  if (countsUser) store.adjustUser(decision.day, userId, category, 1);
  return { allowed: true, reservation: { category, day: decision.day, micros: estimateMicros, userId: countsUser ? userId : null } };
}

function settle(reservation, actualMicros) {
  if (!reservation) return;
  store.adjustSpend(reservation.day, reservation.category, actualMicros - reservation.micros);
  logger.debug(`[GeminiBudget] ${reservation.category} settled at $${toDollars(actualMicros).toFixed(6)} (reserved $${toDollars(reservation.micros).toFixed(6)})`);
}

function release(reservation) {
  if (!reservation) return;
  store.adjustSpend(reservation.day, reservation.category, -reservation.micros);
  if (reservation.userId) store.adjustUser(reservation.day, reservation.userId, reservation.category, -1);
}

function recordProviderError({ status, message }, now = Date.now()) {
  if (!billingExhausted({ status, message })) return false;
  store.setState("blockedUntil", endOfUtcDay(now));
  logger.warn(`[GeminiBudget] Google reported a billing failure (HTTP ${status}). Gemini is off until midnight UTC.`);
  return true;
}

function getUsage(now = Date.now()) {
  const day = dayKey(now);
  const month = monthKey(now);
  const categories = Object.keys(config.GEMINI_BUDGET_CAPS_USD || {}).map(category => {
    const monthUsed = store.monthSpend(month, category);
    return {
      category,
      cap: config.GEMINI_BUDGET_CAPS_USD[category],
      monthUsed: toDollars(monthUsed),
      dayUsed: toDollars(store.daySpend(day, category)),
      projected: toDollars(projectMonth(monthUsed, now)),
    };
  });
  const totalUsed = store.monthSpend(month);
  return {
    month,
    totalCap: config.GEMINI_BUDGET_TOTAL_USD,
    totalUsed: toDollars(totalUsed),
    totalProjected: toDollars(projectMonth(totalUsed, now)),
    blockedUntil: store.getState("blockedUntil") || 0,
    categories,
  };
}

function pruneOldUserUsage(now = Date.now()) {
  return store.pruneUserUsage(dayKey(now - USER_USAGE_RETENTION_DAYS * 86_400_000));
}

module.exports = { reserve, settle, release, recordProviderError, getUsage, pruneOldUserUsage };
