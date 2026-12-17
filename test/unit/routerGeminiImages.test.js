const mockReserve = jest.fn();
const mockSettle = jest.fn();
const mockRelease = jest.fn();
const mockProviderError = jest.fn();
const mockGemini = { describeImage: jest.fn(), generateImage: jest.fn(), transcribeAudio: jest.fn(), watchVideo: jest.fn(), describeGif: jest.fn(), isConfigured: jest.fn() };
const mockFlux = jest.fn();
const mockFetchMedia = jest.fn();

jest.mock("../../utils/logger", () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock("../../utils/geminiBudget", () => ({
  reserve: (...a) => mockReserve(...a),
  settle: (...a) => mockSettle(...a),
  release: (...a) => mockRelease(...a),
  recordProviderError: (...a) => mockProviderError(...a),
}));
jest.mock("../../utils/llm/adapters/gemini", () => ({
  describeImage: (...a) => mockGemini.describeImage(...a),
  generateImage: (...a) => mockGemini.generateImage(...a),
  transcribeAudio: (...a) => mockGemini.transcribeAudio(...a),
  watchVideo: (...a) => mockGemini.watchVideo(...a),
  describeGif: (...a) => mockGemini.describeGif(...a),
  isConfigured: (...a) => mockGemini.isConfigured(...a),
}));
jest.mock("../../utils/llm/adapters/cloudflare", () => ({ generateImage: (...a) => mockFlux(...a), embedText: jest.fn() }));
jest.mock("../../utils/llm/adapters/deepseek", () => ({ chat: jest.fn(), chatStream: jest.fn() }));
jest.mock("../../utils/llm/embedCache", () => ({ get: jest.fn(), set: jest.fn(), close: jest.fn() }));
jest.mock("../../utils/llm/media", () => ({ fetchMedia: (...a) => mockFetchMedia(...a) }));

const router = require("../../utils/llm/router");
const { CODES } = require("../../utils/toolErrors");

const HOLD = { category: "image" };
const PICTURE = Buffer.from("gemini");
const USAGE = {
  usageMetadata: {
    promptTokenCount: 0,
    candidatesTokenCount: 1120,
    candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1120 }],
  },
};

beforeEach(() => {
  jest.resetAllMocks();
  mockReserve.mockReturnValue({ allowed: true, reservation: HOLD });
  mockGemini.isConfigured.mockReturnValue(true);
  mockGemini.generateImage.mockResolvedValue({ buffer: PICTURE, mimeType: "image/png", raw: USAGE });
  mockFlux.mockResolvedValue({ buffer: Buffer.from("flux"), mimeType: "image/jpeg" });
  mockFetchMedia.mockResolvedValue({ mimeType: "image/png", base64: "abc" });
});

describe("new images", () => {
  test("use Gemini and settle at the real cost", async () => {
    const res = await router.generateImage({ prompt: "a cat", userId: "u1" });
    expect(res).toMatchObject({ provider: "gemini", buffer: PICTURE });
    expect(res.raw).toBeUndefined();
    expect(mockReserve).toHaveBeenCalledWith("image", expect.any(Number), { userId: "u1" });
    expect(mockSettle).toHaveBeenCalledWith(HOLD, 33600);
    expect(mockFlux).not.toHaveBeenCalled();
  });

  test("fall back to Cloudflare when the budget refuses", async () => {
    mockReserve.mockReturnValue({ allowed: false, reason: "user", resetsAt: 0 });
    expect((await router.generateImage({ prompt: "a cat" })).provider).toBe("cloudflare");
    expect(mockGemini.generateImage).not.toHaveBeenCalled();
  });

  test("fall back and refund when Gemini errors", async () => {
    mockGemini.generateImage.mockRejectedValue(Object.assign(new Error("bad request"), { status: 400 }));
    expect((await router.generateImage({ prompt: "a cat" })).provider).toBe("cloudflare");
    expect(mockRelease).toHaveBeenCalledWith(HOLD);
    expect(mockProviderError).toHaveBeenCalledWith({ status: 400, message: "bad request" });
  });

  test("a timeout keeps its reservation, since Google may still bill it", async () => {
    mockGemini.generateImage.mockReturnValue(new Promise(() => {}));
    expect((await router.generateImage({ prompt: "a cat", timeoutMs: 10 })).provider).toBe("cloudflare");
    expect(mockRelease).not.toHaveBeenCalled();
  });

  test("a declined prompt is charged and never sent to Cloudflare", async () => {
    mockGemini.generateImage.mockResolvedValue({ buffer: null, raw: USAGE });
    await expect(router.generateImage({ prompt: "nope" })).rejects.toMatchObject({ toolErrorCode: CODES.EMPTY_RESULT });
    expect(mockSettle).toHaveBeenCalled();
    expect(mockFlux).not.toHaveBeenCalled();
  });

  test("go straight to Cloudflare without a Gemini key", async () => {
    mockGemini.isConfigured.mockReturnValue(false);
    expect((await router.generateImage({ prompt: "a cat" })).provider).toBe("cloudflare");
    expect(mockReserve).not.toHaveBeenCalled();
  });
});

describe("edits", () => {
  const edit = { prompt: "make it blue", imageUrl: "https://cdn.discordapp.com/a.png", userId: "u1" };

  test("send the source picture to Gemini", async () => {
    await router.generateImage(edit);
    expect(mockGemini.generateImage).toHaveBeenCalledWith(expect.objectContaining({ source: { mimeType: "image/png", base64: "abc" } }));
  });

  test("never fall back, because Cloudflare cannot see the picture", async () => {
    mockReserve.mockReturnValue({ allowed: false, reason: "user", resetsAt: 1_000_000 });
    await expect(router.generateImage(edit)).rejects.toMatchObject({
      toolErrorCode: CODES.GEMINI_BUDGET_EXHAUSTED,
      userMessage: expect.stringContaining("<t:1000:R>"),
    });
    expect(mockFlux).not.toHaveBeenCalled();
  });

  test("a failed download costs nothing", async () => {
    mockFetchMedia.mockResolvedValue({ error: "the image is too large", error_code: CODES.INVALID_INPUT });
    await expect(router.generateImage(edit)).rejects.toMatchObject({ toolErrorCode: CODES.INVALID_INPUT });
    expect(mockReserve).not.toHaveBeenCalled();
  });
});

describe("transcribeAudio", () => {
  const clip = { audioUrl: "https://cdn.discordapp.com/a.ogg", seconds: 10 };

  test("returns the words and settles the voice budget", async () => {
    mockGemini.transcribeAudio.mockResolvedValue({ transcript: "hi", tone: "calm", raw: USAGE });
    expect(await router.transcribeAudio(clip)).toMatchObject({ transcript: "hi", tone: "calm" });
    expect(mockReserve).toHaveBeenCalledWith("voice", expect.any(Number));
    expect(mockSettle).toHaveBeenCalled();
  });

  test("a clip over the length limit is refused before any download", async () => {
    expect((await router.transcribeAudio({ ...clip, seconds: 301 })).error).toMatch(/longer than 5 minutes/);
    expect(mockFetchMedia).not.toHaveBeenCalled();
  });

  test("a spent budget is reported, not thrown", async () => {
    mockReserve.mockReturnValue({ allowed: false, reason: "daily" });
    expect(await router.transcribeAudio(clip)).toMatchObject({ error_code: CODES.GEMINI_BUDGET_EXHAUSTED });
    expect(mockGemini.transcribeAudio).not.toHaveBeenCalled();
  });

  test("unreadable output is still charged", async () => {
    mockGemini.transcribeAudio.mockResolvedValue({ transcript: null, tone: null, raw: USAGE });
    expect((await router.transcribeAudio(clip)).error).toBeTruthy();
    expect(mockSettle).toHaveBeenCalled();
  });
});

describe("watchVideo", () => {
  const link = { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", start: 0, short: false };
  const watched = promptTokenCount => ({ description: "a man sings", raw: { usageMetadata: { promptTokenCount, candidatesTokenCount: 100 } } });

  test("charges the video budget to whoever asked, with fewer frames for a long video", async () => {
    mockGemini.watchVideo.mockResolvedValue(watched(12391));
    expect(await router.watchVideo({ video: link, userId: "u1" })).toMatchObject({ description: "a man sings", partial: false });
    expect(mockReserve).toHaveBeenCalledWith("video", expect.any(Number), { userId: "u1" });
    expect(mockGemini.watchVideo).toHaveBeenCalledWith(expect.objectContaining({ fps: 0.5, seconds: 600 }));
    expect(mockSettle).toHaveBeenCalledWith(HOLD, 3967);
    await router.watchVideo({ video: { ...link, short: true } });
    expect(mockGemini.watchVideo).toHaveBeenLastCalledWith(expect.objectContaining({ fps: 1 }));
  });

  test("notices when the video ran past the limit", async () => {
    mockGemini.watchVideo.mockResolvedValue(watched(34846));
    expect((await router.watchVideo({ video: link })).partial).toBe(true);
  });

  test("a refusal says whether it is the person or everyone", async () => {
    mockReserve.mockReturnValue({ allowed: false, reason: "user", resetsAt: 1_000_000 });
    expect((await router.watchVideo({ video: link })).error).toMatch(/their share.*<t:1000:R>/);
    mockReserve.mockReturnValue({ allowed: false, reason: "daily" });
    expect((await router.watchVideo({ video: link })).error).toMatch(/resting/);
    expect(mockGemini.watchVideo).not.toHaveBeenCalled();
  });

  test("a private video is refunded and explained, not thrown", async () => {
    mockGemini.watchVideo.mockRejectedValue(Object.assign(new Error("The caller does not have permission"), { status: 403 }));
    expect(await router.watchVideo({ video: link })).toMatchObject({ error: expect.stringMatching(/private/), error_code: CODES.NOT_FOUND });
    expect(mockRelease).toHaveBeenCalledWith(HOLD);
  });

  test("an oversized upload is never reserved", async () => {
    mockFetchMedia.mockResolvedValue({ error: "the video is too large", error_code: CODES.INVALID_INPUT });
    expect((await router.watchVideo({ video: { fileUrl: "https://cdn.discordapp.com/a.mp4" } })).error).toMatch(/too large/);
    expect(mockReserve).not.toHaveBeenCalled();
  });

  test("a link that turns out to be a page is never reserved, and an untyped file keeps its extension's type", async () => {
    const file = { fileUrl: "https://example.com/a.webm", mimeType: "video/webm" };
    mockFetchMedia.mockResolvedValue({ mimeType: "text/html", base64: "abc" });
    expect(await router.watchVideo({ video: file })).toMatchObject({ notVideo: true });
    expect(mockReserve).not.toHaveBeenCalled();

    mockGemini.watchVideo.mockResolvedValue(watched(500));
    mockFetchMedia.mockResolvedValue({ mimeType: "application/octet-stream", base64: "abc" });
    await router.watchVideo({ video: file });
    expect(mockGemini.watchVideo).toHaveBeenCalledWith(expect.objectContaining({ media: { mimeType: "video/webm", base64: "abc" } }));
  });
});

describe("describeGif", () => {
  const gif = { url: "https://images-ext-1.discordapp.net/external/a.mp4", mimeType: "video/mp4" };

  test("is paid for by vision, not by anyone's daily videos", async () => {
    mockFetchMedia.mockResolvedValue({ mimeType: "video/mp4", base64: "abc" });
    mockGemini.describeGif.mockResolvedValue({ description: "a nod", raw: USAGE });
    expect(await router.describeGif(gif)).toMatchObject({ description: "a nod" });
    expect(mockReserve).toHaveBeenCalledWith("perception", expect.any(Number));
    expect(mockSettle).toHaveBeenCalled();
  });

  test("a page served instead of a picture is never sent to Gemini", async () => {
    mockFetchMedia.mockResolvedValue({ mimeType: "text/html", base64: "abc" });
    expect((await router.describeGif(gif)).error).toMatch(/not a picture/);
    expect(mockReserve).not.toHaveBeenCalled();
  });
});

describe("describeImage", () => {
  test("refuses without calling Gemini when the budget is spent", async () => {
    mockReserve.mockReturnValue({ allowed: false, reason: "monthly" });
    expect(await router.describeImage({ imageUrls: ["x"] })).toMatchObject({ error_code: CODES.GEMINI_BUDGET_EXHAUSTED });
    expect(mockGemini.describeImage).not.toHaveBeenCalled();
  });

  test("a timeout keeps its reservation", async () => {
    mockGemini.describeImage.mockReturnValue(new Promise(() => {}));
    await expect(router.describeImage({ imageUrls: ["x"], timeoutMs: 10 })).rejects.toBeDefined();
    expect(mockRelease).not.toHaveBeenCalled();
  });

  test("an API error refunds and reports the status", async () => {
    mockGemini.describeImage.mockResolvedValue({ error: "down", upstreamStatus: 403, upstreamMessage: "billing disabled" });
    await router.describeImage({ imageUrls: ["x"] });
    expect(mockRelease).toHaveBeenCalledWith(HOLD);
    expect(mockProviderError).toHaveBeenCalledWith({ status: 403, message: "billing disabled" });
  });
});
