const mockDescribeGif = jest.fn();
const mockPost = jest.fn();
jest.mock("../../utils/logger", () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock("../../utils/llm", () => ({ describeGif: (...args) => mockDescribeGif(...args), watchVideo: jest.fn() }));
jest.mock("discord.js", () => ({
  ...jest.requireActual("discord.js"),
  REST: class {
    setToken() { return this; }
    post(...args) { return mockPost(...args); }
  },
}));

const { Embed, StickerFormatType } = require("discord.js");
const { findGifs, pictureBehindLink, seeGifs, nameFromLink } = require("../../utils/gifs");
const { freshLink } = require("../../utils/discordFiles");
const { findVideo } = require("../../utils/videos");

const PROXY = "https://images-ext-1.discordapp.net/external/sig/https/";
const CDN = "https://cdn.discordapp.com/attachments/1/2/cat.gif";
const FUTURE = Math.floor(Date.now() / 1000 + 86400).toString(16);
const SIGNED = `${CDN}?ex=${FUTURE}&is=1&hm=abc&`;

// The shape Discord sends for GIF pickers, captured from a real message.
const picker = (page, provider) => new Embed({
  type: "gifv",
  url: page,
  title: "Some GIF",
  provider: { name: provider },
  video: { url: "https://media.site/a.mp4", proxy_url: `${PROXY}media.site/a.mp4`, content_type: "video/mp4" },
  thumbnail: { url: "https://media.site/a.gif", proxy_url: `${PROXY}media.site/a.gif`, content_type: "image/gif", flags: 32 },
});
const pictureEmbed = (link, type, flags = 0) => new Embed({ type: "image", url: link, thumbnail: { url: link, proxy_url: `${PROXY}pic`, content_type: type, flags } });
const message = (content, { attachments = [], stickers = [], embeds = [], snapshots = [] } = {}) => ({
  content,
  embeds,
  attachments: new Map(attachments.map((a, i) => [String(i), a])),
  stickers: new Map(stickers.map(s => [s.id, s])),
  messageSnapshots: new Map(snapshots.map((s, i) => [String(i), s])),
});
const find = (...args) => findGifs(message(...args), 0);

let unique = 0;
const gif = (extra = {}) => ({ kind: "gif", url: "https://x/a.gif", mimeType: "image/gif", key: `k${unique++}`, name: null, ...extra });

beforeEach(() => {
  jest.clearAllMocks();
  mockDescribeGif.mockResolvedValue({ description: "a cat falls over" });
});

describe("findGifs", () => {
  test.each([
    ["https://klipy.com/gifs/cat-falls-over", "Klipy", "cat falls over"],
    ["https://tenor.com/view/bocchi-sad-gif-27572643", "Tenor", "bocchi sad"],
    ["https://giphy.com/gifs/hello-hi-3o7TKoWXm3okO1kgHC", "Giphy", "hello hi"],
  ])("plays %s through Discord's copy", async (link, provider, name) => {
    expect(await find(link, { embeds: [picker(link, provider)] })).toEqual([expect.objectContaining({ kind: "gif", url: `${PROXY}media.site/a.mp4`, mimeType: "video/mp4", name })]);
  });

  test("waits for an embed that arrives after the message", async () => {
    const link = "https://klipy.com/gifs/cat-falls-over";
    const late = message(link);
    setTimeout(() => { late.embeds = [picker(link, "Klipy")]; }, 50);
    expect((await findGifs(late))[0].url).toBe(`${PROXY}media.site/a.mp4`);
  });

  test("falls back to the name in the link when no embed ever comes", async () => {
    expect(await find("https://klipy.com/gifs/cat-falls-over")).toEqual([expect.objectContaining({ url: null, name: "cat falls over" })]);
  });

  test("an uploaded GIF counts, and a still picture is left to the normal route", async () => {
    const found = await find("", { attachments: [{ contentType: "image/gif", url: SIGNED }, { contentType: "image/png", url: "p" }] });
    expect(found).toEqual([expect.objectContaining({ url: SIGNED, uploaded: true })]);
  });

  test("a favorite with an expired Discord link is renewed without waiting for an embed", async () => {
    mockPost.mockResolvedValue({ refreshed_urls: [{ refreshed: SIGNED }] });
    const [found] = await findGifs(message(`${CDN}?ex=1&is=1&hm=old&`));
    expect(found).toMatchObject({ kind: "gif", url: SIGNED });
  });

  test("a linked picture is a picture, and one that moves is a GIF", async () => {
    const link = "https://site.com/a.webp";
    expect(await find(link, { embeds: [pictureEmbed(link, "image/webp")] })).toEqual([expect.objectContaining({ kind: "picture", url: `${PROXY}pic` })]);
    expect((await find(link, { embeds: [pictureEmbed(link, "image/webp", 32)] }))[0].kind).toBe("gif");
    expect((await find("(https://site.com/a.gif)"))[0]).toMatchObject({ kind: "gif", url: "https://site.com/a.gif" });
  });

  test("stickers count, and a vector one is known by its name", async () => {
    const found = await find("", { stickers: [
      { id: "1", name: "Wave", format: StickerFormatType.GIF, url: "s.gif" },
      { id: "2", name: "Blob", format: StickerFormatType.APNG, url: "s.png" },
      { id: "3", name: "Clyde", format: StickerFormatType.Lottie, url: "s.json" },
    ] });
    expect(found.map(s => [s.name, s.url, s.mimeType])).toEqual([["Wave", "s.gif", "image/gif"], ["Blob", "s.png", "image/png"], ["Clyde", null, "image/png"]]);
  });

  test("a forwarded GIF counts", async () => {
    const link = "https://tenor.com/view/wow-gif-123";
    expect(await find("", { snapshots: [message(link, { embeds: [picker(link, "Tenor")] })] })).toHaveLength(1);
  });

  test("ordinary links, YouTube and videos are left alone without waiting", async () => {
    const started = Date.now();
    for (const link of ["https://news.site/story", "https://youtu.be/dQw4w9WgXcQ", "https://site.com/clip.mp4", "https://nottenor.com/view/a-gif-1"]) {
      expect(await findGifs(message(link))).toEqual([]);
    }
    expect(Date.now() - started).toBeLessThan(200);
  });

  test("a GIF site's mp4 is a GIF, so it never uses up a daily video", async () => {
    const link = "https://media.tenor.com/abc/cat.mp4";
    expect(findVideo(message(link))).toBeNull();
    expect((await find(link))[0]).toMatchObject({ kind: "gif", url: link, mimeType: "video/mp4" });
  });

  test("a picture link with no file extension is found after the page reader gives up", () => {
    expect(pictureBehindLink(message("https://s/1"), { url: "https://s/1", error: "x", contentType: "image/gif" })).toEqual([expect.objectContaining({ kind: "gif", url: "https://s/1" })]);
    expect(pictureBehindLink(message("https://s/1"), { url: "https://s/1", error: "x" })).toEqual([]);
  });
});

describe("nameFromLink", () => {
  test.each([
    ["https://tenor.com/view/anime-gif-10680558442683617469", "anime"],
    ["https://klipy.com/gifs/AbC123xyz", null],
    ["not a link", null],
  ])("%s", (link, name) => expect(nameFromLink(link)).toBe(name));
});

describe("freshLink", () => {
  test("leaves a live link, another site, and nonsense alone", async () => {
    for (const link of [SIGNED, "https://site.com/a.gif", "nonsense"]) expect(await freshLink(link)).toBe(link);
    expect(mockPost).not.toHaveBeenCalled();
  });

  test("keeps the old link if Discord refuses", async () => {
    mockPost.mockRejectedValue(new Error("403"));
    expect(await freshLink(CDN)).toBe(CDN);
  });
});

describe("seeGifs", () => {
  const see = (items, question = null) => seeGifs(items, { displayName: "Sam", question });

  test("the same GIF is only looked at once, whatever is said with it", async () => {
    const item = gif();
    await see([item]);
    await see([{ ...item, url: "https://x/other" }], "lol");
    expect(mockDescribeGif).toHaveBeenCalledTimes(1);
    expect(mockDescribeGif).toHaveBeenCalledWith(expect.objectContaining({ question: null }));
  });

  test("a failed look is not remembered", async () => {
    const item = gif({ name: "cat falls" });
    mockDescribeGif.mockResolvedValueOnce({ error: "resting" });
    expect((await see([item])).block).toMatch(/GIF "cat falls": you only caught the name/);
    expect((await see([item])).block).toMatch(/GIF "cat falls": a cat falls over/);
  });

  test("a GIF that is too large is tried again at a smaller size", async () => {
    mockDescribeGif.mockResolvedValueOnce({ error: "the gif is too large", error_code: "invalid_input" });
    expect((await see([gif({ url: SIGNED })])).block).toMatch(/a cat falls over/);
    const retried = new URL(mockDescribeGif.mock.calls[1][0].url);
    expect(retried.host).toBe("media.discordapp.net");
    expect(Object.fromEntries(retried.searchParams)).toMatchObject({ ex: FUTURE, hm: "abc", width: "320", height: "320" });
  });

  test("another site's file cannot be resized, so it is not retried", async () => {
    mockDescribeGif.mockResolvedValue({ error: "the gif is too large", error_code: "invalid_input" });
    expect((await see([gif()])).block).toMatch(/did not load/);
    expect(mockDescribeGif).toHaveBeenCalledTimes(1);
  });

  test("a GIF with neither picture nor name is admitted, not guessed", async () => {
    mockDescribeGif.mockRejectedValue(new Error("fetch failed"));
    const seen = await see([gif()]);
    expect(seen.block).toMatch(/did not load/);
    expect(seen.summary).toBeNull();
  });

  test("a linked picture gets the question and no reaction advice", async () => {
    const { block } = await see([gif({ kind: "picture" })], "who is this");
    expect(mockDescribeGif).toHaveBeenCalledWith(expect.objectContaining({ question: "who is this" }));
    expect(block).not.toMatch(/reaction/);
  });

  test("only someone's own picture is kept for later, never a picker GIF", async () => {
    expect((await see([gif()])).toArchive).toBeNull();
    expect((await see([gif({ uploaded: true })])).toArchive).toBe("a cat falls over");
  });
});
