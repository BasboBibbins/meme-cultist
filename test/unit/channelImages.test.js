jest.mock("../../utils/logger", () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockStored = new Map();
jest.mock("../../utils/messageArchive", () => ({ getPicture: id => mockStored.get(id) ?? null }));

const { MessageReferenceType } = require("discord.js");
const { BANNED_ROLE, CHANNEL_IMAGES_MAX, CHANNEL_IMAGES_WINDOW_MS } = require("../../config.js");
const { collectImages, buildImagesBlock, repliedPictureNote } = require("../../utils/channelImages");

const NOW = 1_800_000_000_000;
const BOT = "bot";
const id = n => `10000000000000${String(n).padStart(4, "0")}`;
const img = n => `img_${id(n).slice(-8)}`;

function msg(n, { urls = [], type = "image/png", embeds = [], age = 0, content = "", author = "sam", roles = [], reply = null, snapshots = [] } = {}) {
  return {
    id: id(n),
    content,
    embeds,
    createdTimestamp: NOW - age,
    author: { id: author, username: author },
    member: { displayName: author, roles: { cache: new Map(roles.map(r => [r, r])) } },
    attachments: new Map(urls.map((url, i) => [String(i), { url, contentType: type }])),
    messageSnapshots: new Map(snapshots.map((s, i) => [String(i), s])),
    reference: reply,
  };
}

function scene(others, { history = [], resetPoint = null, fetch = jest.fn().mockRejectedValue(new Error("Unknown Message")) } = {}) {
  const channel = { id: "chan", messages: { cache: new Map(others.map(m => [m.id, m])), fetch } };
  const client = { user: { id: BOT }, toolCallHistory: new Map(history), contextResetPoints: new Map(resetPoint ? [["chan", resetPoint]] : []) };
  return { channel, client };
}

const collect = (message, others, opts = {}) => {
  const { channel, client } = scene(others, opts);
  return collectImages(message, channel, { client, perceptions: opts.perceptions, now: NOW });
};
const generated = (args, success = true) => ({
  function: { name: "generate_image", arguments: JSON.stringify(args) },
  result: success ? { success: true, requested_by: "Sam" } : { error: "nope" },
});
const reply = n => ({ messageId: id(n), type: MessageReferenceType.Default });

describe("collectImages", () => {
  test("orders own, then replied-to, then the rest newest first", async () => {
    const others = [msg(1, { urls: ["old"], age: 9000 }), msg(2, { urls: ["replied"], age: 8000 }), msg(3, { urls: ["new"], age: 1000 })];
    const images = await collect(msg(9, { urls: ["own"], reply: reply(2) }), others);
    expect(images.map(i => i.url)).toEqual(["own", "replied", "new", "old"]);
  });

  test("ids are stable and tell the pictures in one message apart", async () => {
    const images = await collect(msg(9), [msg(2, { urls: ["a", "b"] })]);
    expect(images.map(i => i.id)).toEqual([img(2), `${img(2)}_2`]);
  });

  test("skips stale, out-of-character, banned and pre-reset pictures", async () => {
    const images = await collect(msg(9), [
      msg(1, { urls: ["before reset"] }),
      msg(4, { urls: ["stale"], age: CHANNEL_IMAGES_WINDOW_MS + 1 }),
      msg(5, { urls: ["ooc"], content: "> psst" }),
      msg(6, { urls: ["banned"], roles: [BANNED_ROLE] }),
      msg(7, { urls: ["clip"], type: "video/mp4" }),
      msg(8, { urls: ["kept"] }),
    ], { resetPoint: id(3) });
    expect(images.map(i => i.url)).toEqual(["kept"]);
  });

  test("a GIF keeps its whole animation for looking, and a still for editing", async () => {
    const [upload] = await collect(msg(9, { urls: ["a.gif"], type: "image/gif" }), []);
    expect(upload).toMatchObject({ url: "a.gif", clip: { url: "a.gif", mimeType: "image/gif" } });
    const embed = { data: { type: "gifv", url: "https://klipy.com/gifs/cat" }, thumbnail: { proxyURL: "p.gif" }, video: { proxyURL: "p.mp4" } };
    const [linked] = await collect(msg(9, { embeds: [embed] }), []);
    expect(linked).toMatchObject({ url: "p.gif", clip: { url: "p.mp4", mimeType: "video/mp4" } });
    expect(buildImagesBlock([linked], NOW)).toMatch(/: GIF shared by/);
  });

  test("a game panel only counts when it is replied to, but /generate results always do", async () => {
    const panel = msg(2, { author: BOT, embeds: [{ image: { url: "https://cdn/slots.png?ex=1" } }] });
    const made = msg(3, { author: BOT, embeds: [{ image: { url: "https://cdn/generated.png?ex=1" } }] });
    expect((await collect(msg(9), [panel, made])).map(i => i.id)).toEqual([img(3)]);
    expect((await collect(msg(9, { reply: reply(2) }), [panel, made])).map(i => i.id)).toEqual([img(2), img(3)]);
  });

  test("linked and forwarded pictures count", async () => {
    const linked = msg(2, { embeds: [{ data: { type: "gifv" }, thumbnail: { proxyURL: "gif" } }, { data: { type: "article" }, thumbnail: { url: "news" } }] });
    const forwarded = msg(3, { snapshots: [msg(1, { urls: ["forwarded"] })] });
    expect((await collect(msg(9), [linked, forwarded])).map(i => i.url).sort()).toEqual(["forwarded", "gif"]);
  });

  test("an old replied-to message is refetched so its link is fresh", async () => {
    const stale = msg(2, { urls: ["expired"], age: CHANNEL_IMAGES_WINDOW_MS + 1 });
    const fetch = jest.fn().mockResolvedValue(msg(2, { urls: ["fresh"] }));
    expect((await collect(msg(9, { reply: reply(2) }), [stale], { fetch })).map(i => i.url)).toEqual(["fresh"]);
    expect(fetch).toHaveBeenCalledWith({ message: id(2), force: true });
  });

  test("a deleted reply target leaves the rest, and a forward is never fetched as a reply", async () => {
    expect((await collect(msg(9, { reply: reply(2) }), [msg(3, { urls: ["recent"] })])).map(i => i.url)).toEqual(["recent"]);
    const fetch = jest.fn();
    await collect(msg(9, { reply: { messageId: id(2), type: MessageReferenceType.Forward } }), [], { fetch });
    expect(fetch).not.toHaveBeenCalled();
  });

  test("a crowded channel keeps the attached and replied-to pictures", async () => {
    const crowd = Array.from({ length: 12 }, (_, i) => msg(20 + i, { urls: [`c${i}`] }));
    const images = await collect(msg(99, { urls: ["own"], reply: reply(2) }), [...crowd, msg(2, { urls: ["replied"], age: 9000 })]);
    expect(images).toHaveLength(CHANNEL_IMAGES_MAX);
    expect(images.slice(0, 2).map(i => i.url)).toEqual(["own", "replied"]);
  });
});

describe("buildImagesBlock", () => {
  test("shows the edit chain, who asked, and what has not been seen", async () => {
    const images = await collect(msg(9, { reply: reply(4) }), [
      msg(2, { urls: ["cat"], age: 600_000 }),
      msg(3, { urls: ["e1"], author: BOT, age: 300_000 }),
      msg(4, { urls: ["e2"], author: BOT, age: 60_000 }),
      msg(5, { urls: ["unseen"], author: "alex" }),
    ], {
      perceptions: [{ kind: "image", messageId: id(2), text: "a tabby cat" }],
      history: [
        [id(3), [generated({ prompt: "broken" }, false), generated({ prompt: "add a hat", image: img(2) })]],
        [id(4), [generated({ prompt: "make the hat red", image: img(3) })]],
      ],
    });
    expect(buildImagesBlock(images, NOW).split("\n").slice(1)).toEqual([
      `- ${img(4)} (the user is replying to this one): posted by you for Sam 1 min ago, edited from ${img(3)} with "make the hat red"`,
      `- ${img(5)}: shared by alex just now, you have not looked at it yet`,
      `- ${img(3)}: posted by you for Sam 5 min ago, edited from ${img(2)} with "add a hat"`,
      `- ${img(2)}: shared by sam 10 min ago, shows: a tabby cat`,
    ]);
  });

  test("never points at a picture that is no longer listed", async () => {
    const images = await collect(msg(9), [msg(4, { urls: ["e"], author: BOT })], { history: [[id(4), [generated({ prompt: "x", image: "img_gone" })]]] });
    expect(buildImagesBlock(images, NOW)).toContain("edited from an earlier picture");
  });

  test("the reply note names only the replied-to pictures", async () => {
    const others = [msg(2, { urls: ["a", "b"] }), msg(3, { urls: ["c"] })];
    expect(repliedPictureNote(await collect(msg(9, { reply: reply(2) }), others))).toContain(`shows ${img(2)}, ${img(2)}_2.`);
    expect(repliedPictureNote(await collect(msg(9), others))).toBe("");
  });

  test("is empty without pictures, so ordinary turns pay nothing", () => {
    expect(buildImagesBlock([])).toBe("");
  });
});
