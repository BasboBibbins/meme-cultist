const {
  toMicros, toDollars, pricingFor, costFromUsage, costFromChatUsage,
  estimateTokensMicros, estimateAudioMicros, estimateImageMicros,
  evaluateSpend, billingExhausted,
} = require("../../utils/geminiBudget/logic");

const DEC_1 = Date.UTC(2026, 11, 1, 12);
const DEC_31 = Date.UTC(2026, 11, 31, 12);
const base = {
  estimate: toMicros(0.035),
  categoryCap: toMicros(5),
  categoryMonthUsed: 0,
  categoryDayUsed: 0,
  totalCap: toMicros(9),
  totalMonthUsed: 0,
  now: DEC_1,
  pacingFactor: 2,
};

describe("money units", () => {
  test("micros round trip", () => {
    expect(toMicros(0.0336)).toBe(33600);
    expect(toDollars(33600)).toBeCloseTo(0.0336);
  });
});

describe("pricing", () => {
  test("unknown models cost at least as much as any known model", () => {
    const unknown = pricingFor("gemini-made-up");
    expect(unknown.known).toBe(false);
    expect(unknown.pricing.input).toBeGreaterThanOrEqual(pricingFor("gemini-3.8-flash").pricing.input);
    expect(unknown.pricing.perImage).toBeGreaterThanOrEqual(0.0336);
  });

  test("text usage bills input and output, with thinking as output", () => {
    const usage = { promptTokenCount: 1_000_000, candidatesTokenCount: 500_000, thoughtsTokenCount: 500_000 };
    expect(costFromUsage("gemini-3.5-flash-lite", usage)).toBe(toMicros(0.30 + 2.50));
  });

  test("audio input bills at the audio rate where one exists", () => {
    const usage = {
      promptTokenCount: 1_000_000,
      promptTokensDetails: [{ modality: "AUDIO", tokenCount: 1_000_000 }],
      candidatesTokenCount: 0,
    };
    expect(costFromUsage("gemini-2.5-flash-lite", usage)).toBe(toMicros(0.30));
  });

  test("image output bills at the image rate", () => {
    const usage = {
      promptTokenCount: 0,
      candidatesTokenCount: 1120,
      candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1120 }],
    };
    expect(costFromUsage("gemini-3.1-flash-lite-image", usage)).toBe(toMicros(0.0336));
  });

  test("chat usage counts thinking that only shows up in the total", () => {
    const usage = { prompt_tokens: 1_000_000, completion_tokens: 100_000, total_tokens: 1_500_000 };
    expect(costFromChatUsage("gemini-3.5-flash-lite", usage)).toBe(toMicros(0.30 + 1.25));
  });

  test("missing usage costs nothing", () => {
    expect(costFromChatUsage("gemini-3.5-flash-lite", undefined)).toBe(0);
    expect(costFromUsage("gemini-3.5-flash-lite", undefined)).toBe(0);
  });
});

describe("estimates", () => {
  test("an image is the listed per-image price", () => {
    expect(estimateImageMicros("gemini-3.1-flash-lite-image")).toBe(33600);
    expect(estimateImageMicros("gemini-3.1-flash-lite-image", 2)).toBe(67200);
  });

  test("a minute of audio counts 1,920 tokens", () => {
    expect(estimateAudioMicros("gemini-3.5-flash-lite", 60, 0)).toBe(toMicros((1920 * 0.30) / 1_000_000));
  });

  test("token estimates price both directions", () => {
    expect(estimateTokensMicros("gemini-3.5-flash-lite", 2000, 1500)).toBe(4350);
  });
});

describe("evaluateSpend", () => {
  test("a fresh month allows an image", () => {
    expect(evaluateSpend(base)).toMatchObject({ allowed: true, reason: null });
  });

  test("a provider block wins over everything", () => {
    expect(evaluateSpend({ ...base, blockedUntil: DEC_1 + 1000 }).reason).toBe("provider");
  });

  test("the per-user limit refuses the fourth image", () => {
    expect(evaluateSpend({ ...base, userLimit: 3, userCount: 2 }).allowed).toBe(true);
    expect(evaluateSpend({ ...base, userLimit: 3, userCount: 3 }).reason).toBe("user");
  });

  test("the total cap holds even when the category has room", () => {
    expect(evaluateSpend({ ...base, totalMonthUsed: toMicros(8.99) }).reason).toBe("monthly");
  });

  test("the category cap holds when the estimate would cross it", () => {
    expect(evaluateSpend({ ...base, categoryMonthUsed: toMicros(4.98), now: DEC_31 }).reason).toBe("category");
  });

  test("pacing stops a busy day before it drains the month", () => {
    const decision = evaluateSpend({ ...base, categoryDayUsed: toMicros(0.32), categoryMonthUsed: toMicros(0.32) });
    expect(decision.dailyLimit).toBe(Math.floor((2 * toMicros(5)) / 31));
    expect(decision.reason).toBe("daily");
  });

  test("the last day may spend what is left", () => {
    expect(evaluateSpend({ ...base, categoryMonthUsed: toMicros(4.9), totalMonthUsed: toMicros(4.9), now: DEC_31 }).allowed).toBe(true);
  });
});

describe("billingExhausted", () => {
  test("payment required always blocks", () => {
    expect(billingExhausted({ status: 402, message: "" })).toBe(true);
  });

  test("a rate limit does not block the day, even though Google's text mentions billing", () => {
    const message = "You exceeded your current quota, please check your plan and billing details.";
    expect(billingExhausted({ status: 429, message })).toBe(false);
  });

  test("a billing message blocks", () => {
    expect(billingExhausted({ status: 403, message: "This API method requires billing to be enabled." })).toBe(true);
  });

  test("server errors never block", () => {
    expect(billingExhausted({ status: 500, message: "billing service hiccup" })).toBe(false);
  });
});
