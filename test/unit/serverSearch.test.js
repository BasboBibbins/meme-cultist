const mockUsers = new Map();
jest.mock("../../utils/logger", () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock("../../database", () => ({ db: { get: jest.fn(async key => mockUsers.get(key) ?? null) } }));
jest.mock("../../utils/llm", () => ({ embed: jest.fn(async () => { throw new Error("offline"); }) }));
jest.mock("../../utils/jobs", () => ({ enqueue: jest.fn() }));

const { ChannelType, OverwriteType, PermissionsBitField, SnowflakeUtil } = require("discord.js");
const { searchServer, searchableChannels, buildParams, usesOf } = require("../../utils/serverSearch");
const { executeToolCall } = require("../../utils/openai-tools");
const { applyCitations } = require("../../utils/openai");
const config = require("../../config.js");

const { SERVER_SEARCH_COUNT_MAX } = config;

const ALL = new PermissionsBitField(["ViewChannel", "ReadMessageHistory"]);
const HOUR = 3_600_000;
const NOW = Date.now();
let serial = 0n;
const flake = at => String(SnowflakeUtil.generate({ timestamp: at, increment: serial++ % 4096n, workerId: 0n, processId: 0n }));

const role = (id, tags = null) => ({ id, tags });
const everyone = role("everyone");
const staff = role("staff");
const booster = role("booster", { premiumSubscriberRole: true });
const musicBot = role("musicbot", { botId: "55" });
const person = (id, name, roles = [], bot = false) => ({ id, displayName: name, user: { id, username: name, bot }, roles: [everyone, ...roles] });
const sam = person("100000000000001001", "Sam");
const mod = person("100000000000001002", "Mod", [staff]);
const guest = person("100000000000001003", "Guest");
const me = person("999", "Bot", [musicBot], true);

// `seenBy` lists the role and member ids allowed in; a person is in if any of theirs is.
function channel(id, seenBy, { type = ChannelType.GuildText, nsfw = false, invited = [], denied = [], messages = [] } = {}) {
  const lets = who => who === me || (who.roles ? [who.id, ...who.roles.map(r => r.id)] : [who.id]).some(x => seenBy.includes(x) || seenBy.includes("everyone"));
  return {
    id, type, nsfw, isThread: () => false,
    permissionsFor: who => (lets(who) && !denied.includes(who.id) ? ALL : new PermissionsBitField()),
    permissionOverwrites: { cache: new Map(invited.map(m => [m, { id: m, type: OverwriteType.Member, allow: ALL }])) },
    messages: { fetch: jest.fn(async () => new Map(messages.map(m => [m.id, m]))) },
  };
}

const general = channel("10", ["everyone"]);
const games = channel("11", ["everyone"]);
const office = channel("12", ["staff"]);
const lounge = channel("13", ["booster", "staff"]);
const spicy = channel("14", ["everyone"], { nsfw: true });

function world(channels, { room = general, asker = sam, roles = [everyone, staff, booster, musicBot], answer = () => ({ total: 0, hits: [] }) } = {}) {
  const people = new Map([sam, mod, guest, me].map(p => [p.id, p]));
  const guild = {
    id: "g",
    roles: { everyone, cache: new Map(roles.map(r => [r.id, r])) },
    channels: { cache: new Map(channels.map(c => [c.id, c])) },
    members: { me, cache: people, fetch: jest.fn(async id => (id ? people.get(id) ?? Promise.reject(new Error("Unknown Member")) : Object.assign(people, { find: fn => [...people.values()].find(fn) }))) },
  };
  const get = jest.fn(async (_, { query }) => {
    const { total, hits, ...rest } = answer(query);
    return { total_results: total ?? hits.length, messages: hits.map(h => [h]), ...rest };
  });
  const message = { id: "asking", guild, channel: room, channelId: room.id, member: asker, author: asker.user };
  return { message, client: { rest: { get }, user: { id: "999" }, channels: { fetch: jest.fn() } }, get };
}

const said = (who, content, { in: where = games, at = NOW - HOUR } = {}) => ({ id: flake(at), channel_id: where.id, author: { id: who.id, username: who.displayName, bot: who.user.bot }, content });
const inChannel = (who, content, at) => ({ id: flake(at), content, createdTimestamp: at, author: { id: who.id, username: who.displayName, bot: who.user.bot } });
const run = (options, w) => searchServer({ order: "relevance", limit: 5, scope: "server", authorId: null, range: null, ...options }, w.message, w.client);

beforeEach(() => {
  config.SERVER_SEARCH_SPACING_MS = 0;
  mockUsers.clear();
  jest.clearAllMocks();
});

describe("which channels may be searched", () => {
  const all = [general, games, office, lounge, spicy];
  const ids = (room, asker, extra) => searchableChannels(world(all, { room, asker, ...extra }).message, "server");

  test("a mod asking in public never opens the staff channel", async () => {
    expect(await ids(general, mod)).toEqual(["10", "11"]);
  });

  test("inside the staff channel, that channel counts too", async () => {
    expect(await ids(office, mod)).toEqual(["12", "10", "11", "13"]);
  });

  test("a booster lounge does not open the staff channel, though staff can see both", async () => {
    expect(await ids(lounge, mod)).toEqual(["13", "10", "11"]);
  });

  test("someone invited to a room on their own counts as its audience", async () => {
    const meeting = channel("15", ["staff", "100000000000001003"], { invited: ["100000000000001003"] });
    expect(await searchableChannels(world([...all, meeting], { room: meeting, asker: mod }).message, "server")).toEqual(["15", "10", "11"]);
  });

  test("a room nobody but another bot's role can be named for stays closed to private channels", async () => {
    const odd = channel("16", ["musicbot"]);
    expect(await searchableChannels(world([general, office, odd], { room: odd, asker: sam }).message, "server")).toEqual(["16", "10"]);
  });

  test("a role shut out of public channels does not make them private", async () => {
    const town = channel("17", ["everyone"], { denied: ["booster"] });
    expect(await searchableChannels(world([general, town]).message, "server")).toEqual(["10", "17"]);
  });

  test("on a server hidden behind a role, members can search what that role sees", async () => {
    const verified = role("verified");
    const member = person("100000000000001004", "Vera", [verified]);
    const [chat, art, admin] = [channel("20", ["verified"]), channel("21", ["verified"]), channel("22", ["staff"])];
    const w = world([chat, art, admin], { room: chat, asker: member, roles: [everyone, verified, role("red")] });
    expect(await searchableChannels(w.message, "server")).toEqual(["20", "21"]);
  });

  test("age-restricted channels only count from inside", async () => {
    expect(await ids(general, sam)).not.toContain("14");
    expect(await ids(spicy, sam)).toContain("14");
  });

  test("channel scope is this channel alone", async () => {
    expect(await searchableChannels(world(all).message, "channel")).toEqual(["10"]);
  });
});

describe("buildParams", () => {
  test("keeps bots out unless a person is named, and covers the whole period", () => {
    const range = { afterMs: NOW - HOUR, beforeMs: NOW };
    const open = buildParams({ channels: ["1", "2"], query: "raid", range });
    expect(open.getAll("channel_id")).toEqual(["1", "2"]);
    expect(open.get("author_type")).toBe("user");
    expect(BigInt(open.get("min_id"))).toBeLessThan(BigInt(flake(NOW - HOUR)));
    expect(SnowflakeUtil.timestampFrom(open.get("max_id"))).toBe(NOW);
    const named = buildParams({ channels: ["1"], authorId: "999" });
    expect([named.get("author_id"), named.get("author_type")]).toEqual(["999", null]);
  });
});

describe("usesOf", () => {
  test.each([
    ["Game game games gamer", "game", 2],
    ["do  this\nagain, do this again", "do this again", 2],
    ["café cafés", "café", 1],
    ["c++ is c++!", "c++", 2],
    ["😭😭 no 😭", "😭", 3],
    ["<:miku:123> hi", ":miku:", 1],
  ])("%j has %j %i times", (text, word, uses) => expect(usesOf(text, word)).toBe(uses));
});

describe("counting", () => {
  test("counts every use across pages, even when a page comes back short", async () => {
    const pages = { 0: Array.from({ length: 24 }, () => said(sam, "lol lol")), 25: Array.from({ length: 25 }, () => said(sam, "LOL", { in: general })), 50: [said(sam, "lols")] };
    const w = world([general, games], { answer: q => ({ total: 51, hits: pages[q.get("offset")] }) });
    const out = await run({ query: "\"lol\"", count: true, authorId: sam.id }, w);
    expect(out).toMatchObject({ word: "lol", times_said: 73, messages: 49, messages_including_variations: 51, by_channel: { "<#11>": 48, "<#10>": 25 } });
    expect(out.by_person).toBeUndefined();
    expect(out.searched).toMatch(/2 channels/);
  });

  test("a very common word is estimated from a sample", async () => {
    const w = world([general], { answer: () => ({ total: 5000, hits: [said(sam, "the the", { in: general }), said(sam, "theme", { in: general })] }) });
    const out = await run({ query: "the", count: true }, w);
    expect(out.times_said).toBe("about 5000");
    expect(out.first_said).toBeUndefined();
    expect(out.by_person_in_sample).toEqual({ Sam: expect.any(Number) });
    expect(w.get).toHaveBeenCalledTimes(SERVER_SEARCH_COUNT_MAX / 25);
  });

  test("a long count is paced after its first burst", async () => {
    config.SERVER_SEARCH_SPACING_MS = 20;
    const w = world([general], { answer: () => ({ total: 250, hits: [] }) });
    const started = Date.now();
    await run({ query: "the", count: true }, w);
    expect(w.get).toHaveBeenCalledTimes(5);
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
  });

  test("a crowded queue is turned away instead of left hanging", async () => {
    config.SERVER_SEARCH_SPACING_MS = 16000;
    const w = world([general]);
    const settled = await Promise.allSettled([1, 2, 3].map(() => run({ query: "x" }, w)));
    expect(settled[2].reason?.message).toMatch(/Too many requests/);
  });

  test("never said is a plain zero", async () => {
    expect(await run({ query: "moist", count: true }, world([general]))).toMatchObject({ times_said: 0, messages: 0 });
  });
});

describe("privacy of results", () => {
  test("drops incognito people, the question itself, and anything outside the allowed channels", async () => {
    mockUsers.set("100000000000001003.chatbot", { incognitoMode: true });
    mockUsers.set("100000000000001002.chatbot", { incognitoChannels: ["11"] });
    const own = { ...said(sam, "who said raid"), id: "123456789012345678" };
    const thread = { ...said(sam, "raid in a private thread"), channel_id: "77" };
    const hits = [said(guest, "raid"), said(mod, "raid"), said(mod, "raid here", { in: general }), said(sam, "raid", { in: office }), own, thread];
    const w = world([general, games, office], { answer: () => ({ hits, threads: [{ id: "77", parent_id: "11", type: ChannelType.PrivateThread }] }) });
    w.message.id = own.id;
    expect((await run({ query: "raid" }, w)).results.map(r => r.content)).toEqual(["raid here"]);
  });
});

describe("finding messages", () => {
  test("loosens the words only when nothing has them all, and says so", async () => {
    const w = world([general, games], { answer: q => ({ hits: q.get("content") === "raid" ? [said(sam, "that raid was rough")] : [] }) });
    const out = await run({ query: "boss raid" }, w);
    expect(out.results).toHaveLength(1);
    expect(out.note).toMatch(/only share some/);
    expect(out.conversation).toBeUndefined();
  });

  test("an event question gets the busiest talk about it, trimmed and without bots or incognito people", async () => {
    mockUsers.set("100000000000001003.chatbot", { incognitoMode: true });
    const at = NOW - 10 * HOUR;
    const talk = Array.from({ length: 90 }, (_, i) => inChannel(sam, `line ${i}`, at + i * 1000));
    talk[45] = inChannel(sam, "raid wiped us", at + 45_000);
    const busy = channel("11", ["everyone"], { messages: [...talk, inChannel(me, "slots", at + 1), inChannel(guest, "secret", at + 2), inChannel(sam, "days ago", at - 30 * HOUR)] });
    const hit = (m, c) => ({ id: m.id, channel_id: c, author: { id: m.author.id, username: "Sam" }, content: m.content });
    const w = world([general, busy], { answer: () => ({ hits: [said(sam, "raid?", { in: general }), hit(talk[45], "11"), hit(talk[46], "11")] }) });
    const out = await run({ query: "raid", range: { afterMs: NOW - 24 * HOUR, beforeMs: null } }, w);
    const lines = out.conversation.lines.split("\n");
    expect(out.conversation.channel).toBe("<#11>");
    expect(lines).toHaveLength(60);
    expect(lines).toContain("Sam: raid wiped us");
    expect(out.conversation.lines).not.toMatch(/slots|secret|days ago/);
  });

  test("naming a person skips the talk and just quotes them", async () => {
    const w = world([general, games], { answer: () => ({ hits: [said(sam, "i quit")] }) });
    const out = await run({ query: "quit", authorId: sam.id, range: { afterMs: NOW - 24 * HOUR, beforeMs: null } }, w);
    expect(out.conversation).toBeUndefined();
    expect(out.results[0]).toMatchObject({ channel: "<#11>", author: "Sam", content: "i quit" });
  });

  test("waits once while Discord builds its index, then reports it", async () => {
    const w = world([general]);
    w.client.rest.get = jest.fn().mockResolvedValueOnce({ retry_after: 0.01, code: 110000 }).mockResolvedValue({ total_results: 0, messages: [] });
    expect((await run({ query: "x" }, w)).results).toEqual([]);
    w.client.rest.get = jest.fn().mockResolvedValue({ retry_after: 0.01, code: 110000 });
    await expect(run({ query: "x" }, w)).rejects.toThrow(/unavailable/);
  });
});

describe("the search_history tool", () => {
  const call = (args, w) => executeToolCall({ function: { name: "search_history", arguments: JSON.stringify(args) } }, w.message, w.client, { queryCache: new Map(), toolCounts: new Map(), images: [] });

  test("finds a person by name, mention, or as the asker", async () => {
    for (const user of ["sam", "<@100000000000001001>", "user_100000000000001001", "me"]) {
      const w = world([general], { answer: () => ({ hits: [said(sam, "lol", { in: general })] }) });
      expect(await call({ query: "lol", user, count: true, scope: "server" }, w)).toMatchObject({ times_said: 1 });
      expect(w.get.mock.calls[0][1].query.get("author_id")).toBe("100000000000001001");
    }
  });

  test("an unknown name or an incognito person is never searched", async () => {
    const w = world([general]);
    expect(await call({ query: "lol", user: "nobody" }, w)).toMatchObject({ error_code: "not_found" });
    mockUsers.set("100000000000001001.chatbot", { incognitoMode: true });
    expect(await call({ query: "lol", user: "sam" }, w)).toMatchObject({ error_code: "not_permitted" });
    expect(w.get).not.toHaveBeenCalled();
  });

  test("a link to a result opens the channel it came from", () => {
    const citations = { msg: new Map([[1, "11/500000000000000001"], [2, "500000000000000002"]]), kb: new Set() };
    expect(applyCitations("a [[cite:msg:1]] b [[cite:msg:500000000000000002]]", citations, "g", "c"))
      .toBe("a ([jump](https://discord.com/channels/g/11/500000000000000001)) b ([jump](https://discord.com/channels/g/c/500000000000000002))");
  });
});
