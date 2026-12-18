const mockWatchVideo = jest.fn();
jest.mock("../../utils/logger", () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock("../../utils/llm", () => ({ watchVideo: (...args) => mockWatchVideo(...args) }));

const { parseYouTube, parseVideoLink, findVideo, videoBehindLink, watch, videoContext } = require("../../utils/videos");
const { sharedVideoText, isReopenable } = require("../../utils/pictureMemory");

const ID = "dQw4w9WgXcQ";
const WATCH = `https://www.youtube.com/watch?v=${ID}`;
const realFetch = global.fetch;
const message = (content, attachments = [], rest = {}) => ({ content, attachments: new Map(attachments.map((a, i) => [String(i), a])), embeds: [], ...rest });
const PROXY = "https://images-ext-1.discordapp.net/external/abc/clip.mp4";
const embed = ({ type = "video", proxyURL = PROXY, provider = null, author = null } = {}) => ({ data: { type }, video: { url: "https://site/clip", proxyURL }, provider, author });
const PLAYER = { fileUrl: PROXY, mimeType: "video/mp4" };

function oembed(status, body = {}) {
  global.fetch = jest.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }));
}

beforeEach(() => {
  jest.clearAllMocks();
  mockWatchVideo.mockResolvedValue({ description: "a man sings", partial: false });
});

afterEach(() => {
  global.fetch = realFetch;
});

describe("parseYouTube", () => {
  test.each([
    [`https://youtu.be/${ID}?si=abc`, 0, false],
    [`https://www.youtube.com/watch?list=PL1&v=${ID}`, 0, false],
    [`https://m.youtube.com/watch?v=${ID}&t=1m30s`, 90, false],
    [`https://youtu.be/${ID}?t=75`, 75, false],
    [`https://youtu.be/${ID}?t=1h2s`, 3602, false],
    [`https://youtu.be/${ID}?t=soon`, 0, false],
    [`https://music.youtube.com/watch?v=${ID}`, 0, false],
    [`https://www.youtube.com/live/${ID}`, 0, false],
    [`https://youtube.com/shorts/${ID}`, 0, true],
    [`https://youtu.be/${ID}).`, 0, false],
  ])("%s", (link, start, short) => {
    expect(parseYouTube(link)).toEqual({ url: WATCH, start, short });
  });

  test.each([
    "https://www.youtube.com/@BlenderOfficial",
    "https://www.youtube.com/playlist?list=PL1234567890a",
    "https://www.youtube.com/watch",
    `https://notyoutube.com/watch?v=${ID}`,
    `https://youtube.com.evil.example/watch?v=${ID}`,
    "not a link",
  ])("ignores %s", link => {
    expect(parseYouTube(link)).toBeNull();
  });
});

describe("findVideo", () => {
  test("finds a YouTube link anywhere in the message", () => {
    expect(findVideo(message(`see https://example.com and https://youtu.be/${ID}`))).toMatchObject({ url: WATCH });
  });

  test("an uploaded clip wins over a link, and other files do not count", () => {
    const clip = { contentType: "video/mp4", url: "clip" };
    expect(findVideo(message(`https://youtu.be/${ID}`, [clip]))).toEqual({ fileUrl: "clip", mimeType: "video/mp4" });
    expect(findVideo(message("hi", [{ contentType: "image/png", url: "p" }]))).toBeNull();
    expect(findVideo(message(""))).toBeNull();
  });

  test.each([
    ["https://example.com/a/clip.MP4", "video/mp4"],
    ["https://cdn.discordapp.com/attachments/1/2/clip.webm?ex=1&is=2", "video/webm"],
    ["https://example.com/clip.mov).", "video/quicktime"],
  ])("a direct link counts: %s", (link, mimeType) => {
    expect(findVideo(message(`look ${link}`))).toEqual({ fileUrl: link.replace(").", ""), mimeType });
  });

  test("a link hidden behind a spoiler still downloads", () => {
    expect(findVideo(message("||https://example.com/clip.mp4||")).fileUrl).toBe("https://example.com/clip.mp4");
  });

  test.each(["https://example.com/clip.mp4/comments", "https://example.com/?file=clip.mp4", "https://example.com/song.mp3"])("%s is not a video file", link => {
    expect(parseVideoLink(link)).toBeNull();
  });

  test("a forwarded message counts too", () => {
    const forwarded = content => message("", [], { messageSnapshots: new Map([["1", content]]) });
    expect(findVideo(forwarded(message("", [{ contentType: "video/mp4", url: "clip" }])))).toMatchObject({ fileUrl: "clip" });
    expect(findVideo(forwarded(message("", [], { embeds: [embed()] })))).toEqual(PLAYER);
  });

  test("only Discord's own player counts, not a site's embed", () => {
    const found = e => findVideo(message("https://site/clip", [], { embeds: [e] }));
    expect(found(embed())).toEqual(PLAYER);
    expect(found(embed({ provider: { name: "TikTok" } }))).toBeNull();
    expect(found(embed({ author: { name: "Someone (@x)" } }))).toBeNull();
    expect(found(embed({ type: "gifv" }))).toBeNull();
    expect(found(embed({ proxyURL: null }))).toBeNull();
  });
});

describe("videoBehindLink", () => {
  test("waits for a late embed when the page had nothing to read", async () => {
    const late = message("https://site/clip");
    setTimeout(() => { late.embeds = [embed()]; }, 50);
    expect(await videoBehindLink(late, { error: "Page contained no readable text." })).toEqual(PLAYER);
  });

  test("never delays a page that could be read, and stops waiting at a site's embed", async () => {
    const started = Date.now();
    expect(await videoBehindLink(message("https://news"), { text: "story" })).toBeNull();
    expect(await videoBehindLink(message("https://x", [], { embeds: [embed({ provider: { name: "X" } })] }), { error: "nothing" })).toBeNull();
    expect(Date.now() - started).toBeLessThan(200);
  });

  test("gives up when no embed comes", async () => {
    expect(await videoBehindLink(message("https://site"), { error: "HTTP 404" }, 50)).toBeNull();
  });

  test("a video served without a file extension needs no embed", async () => {
    expect(await videoBehindLink(message("https://site/v/1"), { url: "https://site/v/1", error: "no", contentType: "video/webm" })).toEqual({ fileUrl: "https://site/v/1", mimeType: "video/webm" });
  });
});

describe("watch", () => {
  test("a missing video never reaches Gemini", async () => {
    oembed(404);
    expect((await watch({ url: WATCH, start: 0 })).error).toMatch(/private or does not exist/);
    expect(mockWatchVideo).not.toHaveBeenCalled();
  });

  test("a video with embedding turned off is still watched", async () => {
    oembed(401);
    expect(await watch({ url: WATCH, start: 0 })).toMatchObject({ description: "a man sings", name: null });
  });

  test("an uploaded clip needs no title lookup", async () => {
    oembed(200);
    await watch({ fileUrl: "clip" }, { userId: "u1" });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockWatchVideo).toHaveBeenCalledWith({ video: { fileUrl: "clip" }, question: null, userId: "u1" });
  });

  test("the title survives a refusal, so the bot can still say what it was", async () => {
    oembed(200, { title: "Never Gonna", author_name: "Rick" });
    mockWatchVideo.mockResolvedValue({ error: "resting" });
    const block = videoContext(await watch({ url: WATCH, start: 0 }), { start: 0 }, "Sam");
    expect(block).toMatch(/^\[VIDEO UNAVAILABLE: Sam .*"Never Gonna" by Rick\]\nReason: resting/);
  });
});

describe("what the bot is told", () => {
  test("a cut-off video says where watching started", () => {
    expect(videoContext({ description: "x", partial: true }, { start: 95 }, "Sam")).toMatch(/only watched 10 minutes from 1:35/);
    expect(videoContext({ description: "x", partial: false }, { start: 0 }, "Sam")).not.toMatch(/only watched/);
  });

  test("a stored video is searchable but is not offered as a picture", () => {
    const content = sharedVideoText({ name: "\"Never Gonna\" by Rick", description: "a man sings" }, `lol https://youtu.be/${ID}`);
    expect(content).toBe(`Video: "Never Gonna" by Rick. a man sings (posted with the words "lol https://youtu.be/${ID}")`);
    expect(isReopenable({ chunk_index: 1, content })).toBe(false);
    expect(isReopenable({ chunk_index: 1, content: "Picture: a cat" })).toBe(true);
  });
});
