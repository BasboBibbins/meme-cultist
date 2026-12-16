const mockTranscribe = jest.fn();
const mockPictures = new Map();
jest.mock("../../utils/logger", () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock("../../utils/llm", () => ({ transcribeAudio: (...args) => mockTranscribe(...args) }));
jest.mock("../../utils/messageArchive", () => ({ getPicture: id => mockPictures.get(id) ?? null, getTranscript: () => null, saveTranscript: jest.fn() }));

const { MessageReferenceType } = require("discord.js");
const { BANNED_ROLE } = require("../../config.js");
const { loadReply, nearestFirst, buildReplyBlock } = require("../../utils/replyContext");
const { collectImages } = require("../../utils/channelImages");
const { saveTranscript } = require("../../utils/messageArchive");

const BOT = "999";
const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;
const id = n => `10000000000000${String(n).padStart(4, "0")}`;
const people = { sam: "100", alex: "200", bot: BOT };

// Messages are a minute apart by number unless told otherwise.
function msg(n, who, content, { at = NOW - 100 * HOUR + n * 60_000, files = [], embeds = [], roles = [], replyTo = null, ...extra } = {}) {
  return {
    id: id(n),
    content,
    embeds,
    createdTimestamp: at,
    author: { id: people[who], username: who, bot: who === "bot" },
    member: { displayName: who, roles: { cache: new Map(roles.map(r => [r, r])) } },
    attachments: new Map(files.map(([contentType, url], i) => [String(i), { contentType, url }])),
    reference: replyTo ? { messageId: id(replyTo), type: MessageReferenceType.Default } : null,
    ...extra,
  };
}

const ask = (who, content, replyTo) => msg(900, who, content, { at: NOW, replyTo });
const channelOf = messages => ({ id: "chan", messages: { cache: new Map(), fetch: jest.fn().mockResolvedValue(new Map(messages.map(m => [m.id, m]))) } });
const block = async (message, messages, opts = {}) =>
  buildReplyBlock(await loadReply(message, channelOf(messages), opts), { message, botId: BOT, now: NOW, ...opts });

beforeEach(() => {
  jest.clearAllMocks();
  mockPictures.clear();
});

describe("loadReply", () => {
  test("only a real reply loads anything", async () => {
    const channel = channelOf([]);
    expect(await loadReply(msg(9, "sam", "hi"), channel)).toBeNull();
    const forward = { ...msg(9, "sam", ""), reference: { messageId: id(1), type: MessageReferenceType.Forward } };
    expect(await loadReply(forward, channel)).toBeNull();
    expect(channel.messages.fetch).not.toHaveBeenCalled();
  });

  test("takes both sides in order, whatever order Discord sends them", async () => {
    const all = [5, 1, 4, 2, 3].map(n => msg(n, "alex", `m${n}`));
    const { before, replied, after } = await loadReply(ask("sam", "this", 3), channelOf(all));
    expect([before, [replied], after].map(list => list.map(m => m.content))).toEqual([["m1", "m2"], ["m3"], ["m4", "m5"]]);
  });

  test("keeps the closest six a side, and never the new message or later ones", async () => {
    const all = Array.from({ length: 30 }, (_, i) => msg(i + 1, "alex", `m${i + 1}`));
    const asking = { ...ask("sam", "this", 15), id: id(19) };
    const { before, after } = await loadReply(asking, channelOf(all));
    expect(before.map(m => m.content)).toEqual(["m9", "m10", "m11", "m12", "m13", "m14"]);
    expect(after.map(m => m.content)).toEqual(["m16", "m17", "m18"]);
  });

  test("stops where the conversation went quiet", async () => {
    const all = [msg(1, "alex", "yesterday", { at: NOW - 50 * HOUR }), msg(2, "alex", "near", { at: NOW - 21 * HOUR }), msg(3, "sam", "target", { at: NOW - 20 * HOUR }), msg(4, "alex", "next day", { at: NOW - 2 * HOUR })];
    const { before, after } = await loadReply(ask("sam", "this", 3), channelOf(all));
    expect(before.map(m => m.content)).toEqual(["near"]);
    expect(after).toEqual([]);
  });

  test("skips out-of-character, banned, rate limit and system messages around it", async () => {
    const all = [msg(1, "alex", "> psst"), msg(2, "alex", "x", { roles: [BANNED_ROLE] }), msg(3, "sam", "target"), msg(4, "bot", "⏳ slow down"), msg(5, "alex", "joined", { system: true }), msg(6, "alex", "kept")];
    const { before, after } = await loadReply(ask("sam", "this", 3), channelOf(all));
    expect([...before, ...after].map(m => m.content)).toEqual(["kept"]);
  });

  test("a deleted message or a failed fetch is admitted", async () => {
    expect(await block(ask("sam", "do this again", 3), [msg(2, "alex", "other")])).toMatch(/could not be opened/);
    const channel = { messages: { fetch: jest.fn().mockRejectedValue(new Error("Missing Access")) } };
    expect((await loadReply(ask("sam", "this", 3), channel)).replied).toBeNull();
  });

  test("a clip nobody listened to is heard once, and not stored", async () => {
    mockTranscribe.mockResolvedValue({ transcript: "bring snacks", tone: "cheerful" });
    const clip = msg(3, "alex", "", { files: [["audio/ogg", "note.ogg"]] });
    expect(await block(ask("sam", "what did they say", 3), [clip])).toMatch(/alex: \[voice note\] bring snacks/);
    await block(ask("sam", "again", 3), [{ ...clip, content: "" }]);
    expect(mockTranscribe).toHaveBeenCalledTimes(1);
    expect(saveTranscript).not.toHaveBeenCalled();
  });

  test("a clip that cannot be heard does not break the reply", async () => {
    mockTranscribe.mockRejectedValue(new Error("503"));
    expect(await block(ask("sam", "?", 4), [msg(4, "alex", "", { files: [["audio/ogg", "b.ogg"]] })])).toMatch(/alex: \[an audio clip\]/);
  });
});

describe("buildReplyBlock", () => {
  const scene = [msg(1, "alex", "we need a mascot"), msg(2, "sam", "draw me a dragon"), msg(3, "bot", "one dragon, fresh out the egg")];

  test("says who wrote it and lays out both sides", async () => {
    const text = await block(ask("sam", "do this again", 2), scene);
    expect(text.split("\n").slice(0, 7)).toEqual([
      "[ReplyTo] sam is replying to their own message from 4 days ago.",
      "Said just before it:",
      "[user_200] alex: we need a mascot",
      "The message they are replying to:",
      "[user_100] sam: draw me a dragon",
      "Said just after it:",
      "You: one dragon, fresh out the egg",
    ]);
  });

  test("a reply to someone else allows for them just talking to each other", async () => {
    expect(await block(ask("sam", "lol", 1), scene)).toMatch(/replying to alex's message[^]*simply talking to alex/);
    const toBot = await block(ask("sam", "lol", 3), scene);
    expect(toBot).toMatch(/replying to your message/);
    expect(toBot).not.toMatch(/simply talking/);
  });

  test("never repeats what the conversation already holds", async () => {
    const text = await block(ask("sam", "do this again", 2), scene, { historyStart: id(2) });
    expect(text).toMatch(/we need a mascot/);
    expect(text).toMatch(/draw me a dragon/);
    expect(text).not.toMatch(/fresh out the egg/);
    expect(text).toMatch(/in the conversation above/);
  });

  test("keeps the replied-to message long and the rest short", async () => {
    const long = "word ".repeat(700);
    const lines = (await block(ask("sam", "shorter", 2), [msg(1, "alex", long), msg(2, "bot", long)])).split("\n");
    expect(lines[2].length).toBeLessThan(330);
    expect(lines[4].length).toBeGreaterThan(1900);
  });

  test("reads game panels, forwards, stickers and files", async () => {
    const panel = msg(2, "bot", "", { embeds: [{ title: "Slots", description: "You won 500", fields: [{ name: "Bet", value: "50" }] }] });
    const forward = msg(1, "alex", "", { messageSnapshots: new Map([["0", { content: "party at 8" }]]) });
    const media = msg(3, "alex", "", { files: [["video/mp4", "https://cdn/clip.mp4"]], stickers: new Map([["1", { name: "Wave" }]]) });
    const text = await block(ask("sam", "this", 2), [forward, panel, media]);
    expect(text).toContain("alex: [forwarded] party at 8");
    expect(text).toContain("You: Slots | You won 500 | Bet: 50");
    expect(text).toContain("alex: [a video] [sticker \"Wave\"]");
    expect(await block(ask("sam", "watch this", 3), [media])).toContain("[a video file: https://cdn/clip.mp4]");
  });

  test("brings back what was seen in a replied-to video", async () => {
    mockPictures.set(id(1), "Video: a cat rides a robot vacuum");
    expect(await block(ask("sam", "what happens at the end", 1), scene)).toMatch(/What you saw or heard in it: Video: a cat rides/);
  });
});

describe("pictures around the replied-to message", () => {
  test("old ones get ids, closest first, with the replied-to one ahead", async () => {
    const photo = (n, who) => msg(n, who, "", { files: [["image/png", `p${n}`]] });
    const messages = [photo(1, "sam"), msg(2, "sam", "put a hat on him"), photo(3, "bot")];
    const message = ask("sam", "again but blue", 2);
    const reply = await loadReply(message, channelOf(messages));
    const client = { user: { id: BOT } };
    const images = collectImages(message, channelOf([]), { client, replied: reply.replied, nearby: nearestFirst(reply), now: NOW });
    expect(images.map(i => [i.url, i.role])).toEqual([["p3", "nearby"], ["p1", "nearby"]]);
    expect(buildReplyBlock(reply, { message, botId: BOT, images, now: NOW })).toContain(`sam: [picture ${images[1].id}]`);
  });
});
