const fs = require("fs");
const os = require("os");
const path = require("path");

const TEST_DB = path.join(os.tmpdir(), `picture_memory_test_${process.pid}_${Date.now()}.sqlite`);
process.env.ARCHIVE_TEST_DB = TEST_DB;

const mockEnqueue = jest.fn();
const mockUsers = new Map();
jest.mock("../../utils/logger", () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock("../../database", () => ({ db: { get: jest.fn(async key => mockUsers.get(key) ?? null) } }));
jest.mock("../../utils/llm", () => ({ embed: jest.fn(async () => { throw new Error("offline"); }), generateImage: jest.fn(), describeImage: jest.fn() }));
jest.mock("../../utils/jobs", () => ({ enqueue: (...args) => mockEnqueue(...args) }));

const archive = require("../../utils/messageArchive");
const llm = require("../../utils/llm");
const { CHANNEL_IMAGES_WINDOW_MS } = require("../../config.js");
const { sharedPictureText, madePictureText, recallPicture } = require("../../utils/pictureMemory");
const { collectImages, buildImagesBlock } = require("../../utils/channelImages");
const { executeToolCall } = require("../../utils/openai-tools");
const { archivePicture, applyCitations } = require("../../utils/openai");

const BOT = "bot";
const MONTH = 30 * 86400000;
const id = n => `10000000000000${String(n).padStart(4, "0")}`;
const img = n => `img_${id(n).slice(-8)}`;

let channelCount = 0;
let channelId;

function pictureMessage(n, { author = "sam", urls = ["https://cdn/fresh.png"] } = {}) {
  return {
    id: id(n), content: "", embeds: [], createdTimestamp: Date.now() - MONTH,
    author: { id: author, username: author }, member: null, messageSnapshots: new Map(), reference: null,
    attachments: new Map(urls.map((url, i) => [String(i), { url, contentType: "image/png" }])),
  };
}

function scene(onDiscord = []) {
  const channel = {
    id: channelId,
    messages: {
      cache: new Map(),
      fetch: jest.fn(async ({ message }) => {
        const found = onDiscord.find(m => m.id === message);
        if (!found) throw new Error("Unknown Message");
        return found;
      }),
    },
  };
  const client = { user: { id: BOT }, toolCallHistory: new Map(), contextResetPoints: new Map(), recalledPictures: new Map() };
  return { client, channel, message: { id: id(99), channelId, channel, guild: null, author: { id: "sam", username: "sam" } } };
}

const newTurn = () => ({ images: [], queryCache: new Map(), toolCounts: new Map(), pendingAttachments: [], pendingToolCalls: [] });
const call = (name, args, { message, client }, turn) => executeToolCall({ function: { name, arguments: JSON.stringify(args) } }, message, client, turn);

function storeText(n, content, author = "sam") {
  archive.insertChunk({ channelId, messageId: id(n), authorId: author, content, createdAt: Date.now() - MONTH });
}
const storePicture = (n, content, author = "sam") => archive.insertPicture({ channelId, messageId: id(n), authorId: author, content, createdAt: Date.now() - MONTH });

beforeEach(() => {
  channelId = `chan${channelCount++}`;
  archive.deleteChunks(Array.from({ length: 500 }, (_, i) => i + 1));
  mockUsers.clear();
  jest.clearAllMocks();
});

afterAll(() => {
  archive.close();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(TEST_DB + suffix, { force: true });
});

describe("what gets stored", () => {
  test("a shared picture keeps its caption and loses nothing but whitespace", () => {
    expect(sharedPictureText("A cat\n on a sofa", "meet  Biscuit")).toBe("Picture: A cat on a sofa (posted with the words \"meet Biscuit\")");
    expect(sharedPictureText("A cat", "")).toBe("Picture: A cat");
  });

  test("an edit carries what its source showed, through a chain of edits", () => {
    storePicture(1, sharedPictureText("A tabby cat", "put a hat on him"));
    const hat = madePictureText([{ prompt: "add a red hat", image: img(1), requestedBy: "Sam" }], [{ id: img(1), messageId: id(1) }]);
    storePicture(2, hat, BOT);
    const night = madePictureText([{ prompt: "make it night", image: img(2), requestedBy: "Sam: the 2nd" }], [{ id: img(2), messageId: id(2) }]);
    storePicture(3, night, BOT);
    expect(night).toBe("Picture made for Sam the 2nd: A tabby cat, then changed: add a red hat, then changed: make it night");
    expect(recallPicture(id(3))).toBe("A tabby cat, then changed: add a red hat, then changed: make it night");
  });

  test("a source that was never stored stays unknown", () => {
    expect(madePictureText([{ prompt: "make it night", image: img(7), requestedBy: "Sam" }], [{ id: img(7), messageId: id(7), seen: "a secret" }]))
      .toBe("Picture made for Sam: an earlier picture, then changed: make it night");
  });

  test("storing queues one embedding, and a repeat queues none", async () => {
    const picture = { messageId: id(1), ownerId: "sam", content: "Picture: a cat" };
    await archivePicture(channelId, picture);
    await archivePicture(channelId, picture);
    expect(mockEnqueue).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["everywhere", { incognitoMode: true }],
    ["in this channel", () => ({ incognitoChannels: [channelId] })],
  ])("nothing is stored for someone incognito %s, even a picture the bot made for them", async (_, setting) => {
    mockUsers.set("sam.chatbot", typeof setting === "function" ? setting() : setting);
    await archivePicture(channelId, { messageId: id(1), ownerId: "sam", content: "Picture: a cat" });
    await archivePicture(channelId, { messageId: id(2), ownerId: "sam", authorId: BOT, content: "Picture made for Sam: a cat" });
    expect(archive.getPicture(id(1))).toBeNull();
    expect(archive.getPicture(id(2))).toBeNull();
  });

  test("a lone picture does not make a channel look archived", () => {
    storePicture(1, "Picture: a cat");
    expect(archive.countForChannel(channelId)).toBe(0);
    storeText(2, "hello");
    expect(archive.countForChannel(channelId)).toBe(1);
  });
});

describe("finding a picture again", () => {
  test("a search hit can be edited straight away, using a fresh link", async () => {
    storePicture(1, "Picture: a tabby cat wearing a red party hat");
    const s = scene([pictureMessage(1)]);
    const turn = newTurn();
    const found = await call("search_history", { query: "cat party hat" }, s, turn);
    expect(found.results[0]).toMatchObject({ message_id: id(1), picture_ids: [img(1)] });

    llm.describeImage.mockResolvedValue({ description: "red" });
    expect(await call("view_image", { image: img(1), question: "what colour is the hat" }, s, turn)).toEqual({ what_you_see: "red" });
    expect(llm.describeImage).toHaveBeenCalledWith(expect.objectContaining({ imageUrls: ["https://cdn/fresh.png"] }));
  });

  test("is found even when the search names a person or the whole server", async () => {
    storePicture(1, "Picture: a tabby cat asleep in a box");
    const s = scene([pictureMessage(1)]);
    const found = await call("search_history", { query: "cat in a box picture", user: "Sam", scope: "server" }, s, newTurn());
    expect(found.results[0].picture_ids).toEqual([img(1)]);
  });

  test("the link to a found picture works whether it is cited by number or by message id", () => {
    const citations = { msg: new Map([[1, id(1)], [2, id(2)]]), kb: new Set() };
    expect(applyCitations(`here [[cite:msg:${id(2)}]] [[cite:msg:2]] [[cite:msg:${id(7)}]]`, citations, "g", "c"))
      .toBe(`here ([jump](https://discord.com/channels/g/c/${id(2)}))  `);
  });

  test("a picture and its caption are one result and one mention", async () => {
    storeText(1, "meet Biscuit");
    storePicture(1, sharedPictureText("a tabby cat", "meet Biscuit"));
    const found = await call("search_history", { query: "Biscuit", order: "newest" }, scene([pictureMessage(1)]), newTurn());
    expect(found.results).toHaveLength(1);
    expect(found.results[0].picture_ids).toEqual([img(1)]);
    expect(found.mentions.count).toBe(1);
  });

  test("browsing a period counts messages, not rows", async () => {
    storeText(1, "meet Biscuit");
    storePicture(1, sharedPictureText("a tabby cat", "meet Biscuit"));
    storeText(2, "cute");
    const found = await call("search_history", { after: "2020-01-01" }, scene(), newTurn());
    expect(found.total_messages).toBe(2);
    expect(found.conversations[0].message_count).toBe(2);
  });

  test("a deleted picture keeps its description but offers no id", async () => {
    storePicture(1, "Picture: a tabby cat");
    const found = await call("search_history", { query: "tabby" }, scene(), newTurn());
    expect(found.results[0].picture_ids).toBeUndefined();
    expect(found.results[0].picture_note).toMatch(/cannot be viewed/);
  });

  test("the picture stays listed on later turns until it goes stale or the chat is refreshed", async () => {
    storePicture(1, "Picture: a tabby cat");
    const s = scene([pictureMessage(1)]);
    await call("search_history", { query: "tabby" }, s, newTurn());
    const next = { ...pictureMessage(98, { urls: [] }), createdTimestamp: Date.now() };

    const listed = await collectImages(next, s.channel, { client: s.client });
    expect(listed.map(i => i.id)).toEqual([img(1)]);
    expect(buildImagesBlock(listed)).toMatch(/an older one you just found for them.*shows: a tabby cat/);

    expect(await collectImages(next, s.channel, { client: s.client, now: Date.now() + CHANNEL_IMAGES_WINDOW_MS + 1000 })).toEqual([]);

    const discordEpoch = 1420070400000;
    s.client.contextResetPoints.set(channelId, String(BigInt(Date.now() + 1000 - discordEpoch) << 22n));
    expect(await collectImages(next, s.channel, { client: s.client })).toEqual([]);
  });

  test("messages full of pictures never crowd out the current ones", async () => {
    const many = ["a", "b", "c", "d", "e"];
    for (const n of [1, 2, 3]) storePicture(n, `Picture: a tabby cat number ${n}`);
    const s = scene([1, 2, 3].map(n => pictureMessage(n, { urls: many })));
    await call("search_history", { query: "tabby" }, s, newTurn());
    const own = { ...pictureMessage(98, { urls: ["mine"] }), createdTimestamp: Date.now() };
    const listed = await collectImages(own, s.channel, { client: s.client });
    expect(listed[0]).toMatchObject({ url: "mine", role: "attached" });
    expect(listed).toHaveLength(5);
  });
});
