const mockDeepseek = jest.fn();
const mockDeepseekStream = jest.fn();
const mockGeminiChat = jest.fn();
const mockReserve = jest.fn();
const mockSettle = jest.fn();
const mockRelease = jest.fn();

jest.mock("../../utils/logger", () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock("../../utils/geminiBudget", () => ({
  reserve: (...a) => mockReserve(...a),
  settle: (...a) => mockSettle(...a),
  release: (...a) => mockRelease(...a),
  recordProviderError: jest.fn(),
}));
jest.mock("../../utils/llm/adapters/deepseek", () => ({
  chat: (...a) => mockDeepseek(...a),
  chatStream: (...a) => mockDeepseekStream(...a),
}));
jest.mock("../../utils/llm/adapters/gemini", () => ({ chat: (...a) => mockGeminiChat(...a), isConfigured: () => true }));
jest.mock("../../utils/llm/adapters/cloudflare", () => ({ generateImage: jest.fn(), embedText: jest.fn() }));
jest.mock("../../utils/llm/embedCache", () => ({ get: jest.fn(), set: jest.fn(), close: jest.fn() }));

const config = require("../../config.js");
const answer = (content, usage = {}) => ({ result: { content }, usage, raw: { data: { choices: [{ message: { content } }] } } });
const down = Object.assign(new Error("Service Unavailable"), { response: { status: 503 } });
const turn = { model: "deepseek-v4-flash", messages: [{ role: "user", content: "hi" }], fallback: true, retries: 0 };

let router;
beforeEach(() => {
  jest.resetAllMocks();
  config.CHAT_FALLBACK_ENABLED = true;
  config.CHAT_FALLBACK_FORCE = false;
  mockReserve.mockReturnValue({ allowed: true, reservation: { category: "chat" } });
  mockGeminiChat.mockResolvedValue(answer("from gemini", { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 }));
  mockDeepseek.mockResolvedValue(answer("from deepseek"));
  jest.isolateModules(() => { router = require("../../utils/llm/router"); });
});

describe("chat fallback", () => {
  test("DeepSeek answers while it is healthy", async () => {
    expect((await router.chat(turn)).result.content).toBe("from deepseek");
    expect(mockGeminiChat).not.toHaveBeenCalled();
  });

  test("Gemini takes over on an outage, is charged, then skips DeepSeek for the cooldown", async () => {
    mockDeepseek.mockRejectedValue(down);
    expect((await router.chat(turn)).result.content).toBe("from gemini");
    expect(mockGeminiChat.mock.calls[0][0].model).toBe(config.GEMINI_CHAT_MODEL);
    expect(mockSettle).toHaveBeenCalledWith({ category: "chat" }, 550);

    await router.chat(turn);
    expect(mockDeepseek).toHaveBeenCalledTimes(1);
    expect(router.isChatFallbackActive()).toBe(true);
  });

  test("background calls never spend Gemini money", async () => {
    mockDeepseek.mockRejectedValue(down);
    await expect(router.chat({ ...turn, fallback: undefined })).rejects.toBe(down);
    expect(mockGeminiChat).not.toHaveBeenCalled();
  });

  test("a bad request is a bug, not an outage", async () => {
    const bad = Object.assign(new Error("bad request"), { response: { status: 400 } });
    mockDeepseek.mockRejectedValue(bad);
    await expect(router.chat(turn)).rejects.toBe(bad);
    expect(mockGeminiChat).not.toHaveBeenCalled();
  });

  test("during the cooldown a spent budget goes back to DeepSeek, and its success ends the cooldown", async () => {
    mockDeepseek.mockRejectedValueOnce(down);
    await router.chat(turn);
    mockReserve.mockReturnValue({ allowed: false, reason: "daily" });
    expect((await router.chat(turn)).result.content).toBe("from deepseek");
    expect(router.isChatFallbackActive()).toBe(false);
  });

  test("the original error surfaces when both are down", async () => {
    mockDeepseek.mockRejectedValue(down);
    mockGeminiChat.mockRejectedValue(new Error("also down"));
    await expect(router.chat(turn)).rejects.toBe(down);
    expect(mockRelease).toHaveBeenCalled();
  });

  test("a stream that dies before its first chunk starts the cooldown", async () => {
    mockDeepseekStream.mockReturnValue({ [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(down), return: async () => ({}) }) });
    const drain = async () => { for await (const chunk of router.chatStream(turn)) void chunk; };
    await expect(drain()).rejects.toBe(down);
    expect(router.isChatFallbackActive()).toBe(true);
  });
});

describe("toGeminiMessage", () => {
  const { toGeminiMessage } = jest.requireActual("../../utils/llm/adapters/gemini");
  const call = id => ({ id, type: "function", function: { name: "get_balance", arguments: "{}" } });

  test("signs the first tool call another model made and drops DeepSeek's reasoning", () => {
    const out = toGeminiMessage({ role: "assistant", content: null, reasoning_content: "hmm", tool_calls: [call("a"), call("b")] });
    expect(out.reasoning_content).toBeUndefined();
    expect(out.tool_calls[0].extra_content.google.thought_signature).toBeTruthy();
    expect(out.tool_calls[1].extra_content).toBeUndefined();
  });

  test("keeps Gemini's own signature", () => {
    const signed = { ...call("a"), extra_content: { google: { thought_signature: "real" } } };
    expect(toGeminiMessage({ role: "assistant", tool_calls: [signed] }).tool_calls[0]).toBe(signed);
  });
});
