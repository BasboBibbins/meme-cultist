const { ChannelType, OverwriteType, PermissionFlagsBits, Routes, SnowflakeUtil } = require("discord.js");
const logger = require("./logger");
const { isChatbotChannel, isNsfwChannel } = require("./channels");
const { optedOutCached } = require("./incognito");
const { DAY_MS, groupConversations, isoDate } = require("./historyTime");
const { tokenize, RETRIEVAL_STOPWORDS } = require("./text");
const config = require("../config.js");

const { HISTORY_CONVERSATION_GAP_HOURS, OOC_PREFIX, SERVER_SEARCH_COUNT_MAX } = config;

const PAGE_SIZE = 25;
const CHANNELS_MAX = 500;
const BROWSE_PAGES = 2;
const LOOSE_WORDS_MAX = 2;
const FEW_HITS = 3;
const EXCERPT_CHARS = 200;
const TRANSCRIPT_LINES = 60;
const TRANSCRIPT_LINE_CHARS = 160;
const TRANSCRIPT_FETCH = 100;
const TRANSCRIPT_RESULTS = 3;
const TRANSCRIPT_RANGE_MS = 8 * DAY_MS;
const TOP = 5;
const INDEX_WAIT_MAX_S = 5;
const BURST = 2;
const QUEUE_MAX_MS = 15000;
const GAP_MS = HISTORY_CONVERSATION_GAP_HOURS * 3600000;
const READ = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];
const SEARCHABLE = new Set([
  ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice, ChannelType.GuildStageVoice,
  ChannelType.PublicThread, ChannelType.AnnouncementThread,
]);

const canRead = (channel, who) => Boolean(channel.permissionsFor(who)?.has(READ));

// Who could read the bot's answer in a private room: each role, and each individually added member, let into it.
async function audienceOf(room, guild) {
  const roles = [...guild.roles.cache.values()]
    .filter(role => !role.tags?.botId && room.permissionsFor(role)?.has(PermissionFlagsBits.ViewChannel));
  const invited = [...(room.permissionOverwrites?.cache?.values() ?? [])]
    .filter(o => o.type === OverwriteType.Member && o.allow.has(PermissionFlagsBits.ViewChannel));
  const members = await Promise.all(invited.map(o => guild.members.fetch(o.id).catch(() => null)));
  return [...roles, ...members.filter(m => m && !m.user.bot)];
}

// A channel counts only if the asker and everyone else in the room can already read it.
async function searchableChannels(message, scope) {
  const { guild, channel } = message;
  if (scope !== "server") return [channel.id];
  const me = guild.members.me;
  const everyone = guild.roles.everyone;
  const room = channel.isThread?.() ? channel.parent ?? channel : channel;
  const audience = room.permissionsFor(everyone)?.has(PermissionFlagsBits.ViewChannel) ? [everyone] : await audienceOf(room, guild);
  // Public stays public even if some role (a jail, say) is denied it.
  const allCanRead = c => canRead(c, everyone) || (audience.length > 0 && audience.every(who => canRead(c, who)));
  const open = [...guild.channels.cache.values()].filter(c =>
    c.id !== channel.id && SEARCHABLE.has(c.type) && !isNsfwChannel(c) &&
    canRead(c, me) && canRead(c, message.member) && allCanRead(c));
  return [channel.id, ...open.map(c => c.id)].slice(0, CHANNELS_MAX);
}

const flakeAt = ms => SnowflakeUtil.generate({ timestamp: Math.max(ms, Number(SnowflakeUtil.epoch)), increment: 0n, workerId: 0n, processId: 0n });

function buildParams({ channels, query, authorId, range, nsfw, sort = "timestamp", direction = "desc", exact = false, offset = 0 }) {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset), sort_by: sort, sort_order: direction });
  for (const id of channels) params.append("channel_id", id);
  if (query) params.set("content", query.slice(0, 1024));
  if (exact) params.set("slop", "0");
  if (authorId) params.set("author_id", authorId);
  else params.set("author_type", "user");
  if (range?.afterMs != null) params.set("min_id", String(flakeAt(range.afterMs) - 1n));
  if (range?.beforeMs != null) params.set("max_id", String(flakeAt(range.beforeMs)));
  if (nsfw) params.set("include_nsfw", "true");
  return params;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let nextTurn = 0;

async function takeTurn() {
  const spacing = config.SERVER_SEARCH_SPACING_MS;
  const now = Date.now();
  const turn = Math.max(nextTurn, now - BURST * spacing) + spacing;
  if (turn - now > QUEUE_MAX_MS) throw new Error("Too many requests: server searches are queued up.");
  nextTurn = turn;
  if (turn > now) await sleep(turn - now);
}

async function fetchPage(search, options) {
  const { client, message } = search;
  const query = buildParams({ ...search, ...options });
  const ask = async () => {
    await takeTurn();
    return client.rest.get(Routes.guildMessagesSearch(message.guild.id), { query });
  };
  let body = await ask();
  if (body.total_results === undefined) {
    await sleep(Math.min(body.retry_after || 2, INDEX_WAIT_MAX_S) * 1000);
    body = await ask();
  }
  if (body.total_results === undefined) throw new Error("Discord search is temporarily unavailable while it builds its index.");
  const privateThreads = new Set((body.threads ?? []).filter(t => t.type === ChannelType.PrivateThread).map(t => t.id));
  const parents = new Map((body.threads ?? []).map(t => [t.id, t.parent_id]));
  const hits = [];
  for (const raw of body.messages.flat()) {
    if (raw.id === message.id) continue;
    const allowed = search.channels.includes(raw.channel_id)
      || (search.channels.includes(parents.get(raw.channel_id)) && !privateThreads.has(raw.channel_id));
    if (!allowed || await optedOutCached(search.optedOut, raw.author.id, raw.channel_id)) continue;
    hits.push({ id: raw.id, channel_id: raw.channel_id, author_id: raw.author.id, author: nameFor(raw.author, message.guild), content: raw.content || "[a picture or file]", created_at: SnowflakeUtil.timestampFrom(raw.id) });
  }
  return { total: body.total_results, hits, indexing: Boolean(body.doing_deep_historical_index) };
}

// Pages can come back short, so the total decides when to stop, not an underfilled page.
async function fetchPages(search, options, maxMessages) {
  const first = await fetchPage(search, options);
  const hits = new Map(first.hits.map(h => [h.id, h]));
  // One at a time, because parallel requests trip Discord's limit and take several times longer.
  for (let offset = PAGE_SIZE; offset < Math.min(first.total, maxMessages); offset += PAGE_SIZE) {
    const page = await fetchPage(search, { ...options, offset });
    for (const hit of page.hits) hits.set(hit.id, hit);
  }
  return { ...first, hits: [...hits.values()], complete: first.total <= maxMessages };
}

function nameFor(user, guild) {
  return guild.members.cache.get(user.id)?.displayName ?? user.global_name ?? user.globalName ?? user.username;
}

function usesOf(text, phrase) {
  const words = phrase.trim().split(/\s+/).map(w => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
  // Symbols such as :emoji: have no word edge, and Discord stores that one as <:emoji:123>.
  const start = /^[\p{L}\p{N}]/u.test(phrase.trim()) ? "(?<![\\p{L}\\p{N}])" : "";
  const end = /[\p{L}\p{N}]$/u.test(phrase.trim()) ? "(?![\\p{L}\\p{N}])" : "";
  return (text.match(new RegExp(`${start}${words}${end}`, "giu")) ?? []).length;
}

function topOf(hits, keyOf) {
  const totals = new Map();
  for (const hit of hits) totals.set(keyOf(hit), (totals.get(keyOf(hit)) ?? 0) + hit.uses);
  return Object.fromEntries([...totals].sort((a, b) => b[1] - a[1]).slice(0, TOP));
}

const spanOf = hits => {
  const times = hits.map(h => h.created_at);
  return { first: isoDate(Math.min(...times)), last: isoDate(Math.max(...times)) };
};

async function countUses(search, query) {
  const phrase = query.replace(/^["'“”]+|["'“”]+$/g, "").trim() || query;
  const { total, hits, complete, indexing } = await fetchPages(search, { query: phrase, exact: true }, SERVER_SEARCH_COUNT_MAX);
  const matches = hits.map(h => ({ ...h, uses: usesOf(h.content, phrase) })).filter(h => h.uses > 0);
  const uses = matches.reduce((sum, h) => sum + h.uses, 0);
  return {
    word: phrase,
    ...(complete
      ? { times_said: uses, messages: matches.length }
      : { times_said: `about ${Number((uses / Math.max(hits.length, 1) * total).toPrecision(2))}` }),
    messages_including_variations: total,
    ...(matches.length > 0 ? { [complete ? "first_said" : "sample_starts"]: spanOf(matches).first, last_said: spanOf(matches).last } : {}),
    ...(search.authorId ? {} : { [complete ? "by_person" : "by_person_in_sample"]: topOf(matches, h => h.author) }),
    [complete ? "by_channel" : "by_channel_in_sample"]: topOf(matches, h => `<#${h.channel_id}>`),
    note: [
      "times_said counts that exact word or phrase. Variations are things like plurals. Give the number plainly.",
      complete ? null : `It is an estimate from the newest ${SERVER_SEARCH_COUNT_MAX} matching messages, so say "about".`,
      indexing ? "Discord is still indexing this server, so older messages may be missing." : null,
    ].filter(Boolean).join(" "),
  };
}

// The same talk rarely repeats every word of the question, so "boss raid" also accepts "boss" or "raid".
async function findHits(search, query, { sort, direction, enough }) {
  const strict = await fetchPage(search, { query, sort, direction });
  const words = [...new Set(tokenize(query, 2, RETRIEVAL_STOPWORDS))].slice(0, LOOSE_WORDS_MAX);
  if (strict.hits.length >= enough || words.length < 2) return { ...strict, exactHits: strict.hits.length };
  const hits = new Map(strict.hits.map(h => [h.id, h]));
  for (const word of words) {
    const loose = await fetchPage(search, { query: word, sort, direction });
    for (const hit of loose.hits) hits.set(hit.id, hit);
  }
  return { ...strict, hits: [...hits.values()], exactHits: strict.hits.length };
}

function conversationsIn(hits) {
  const byChannel = new Map();
  for (const hit of [...hits].sort((a, b) => a.created_at - b.created_at)) {
    byChannel.set(hit.channel_id, [...(byChannel.get(hit.channel_id) ?? []), hit]);
  }
  return [...byChannel.values()].flatMap(rows => groupConversations(rows, GAP_MS))
    .sort((a, b) => b.length - a.length || b[0].created_at - a[0].created_at);
}

async function transcriptOf(search, hits) {
  const { client, message, range } = search;
  const middle = hits[Math.floor(hits.length / 2)];
  const channel = message.guild.channels.cache.get(middle.channel_id) ?? await client.channels.fetch(middle.channel_id).catch(() => null);
  if (!channel?.messages) return null;
  const fetched = await channel.messages.fetch({ around: middle.id, limit: TRANSCRIPT_FETCH, cache: false });
  const asides = isChatbotChannel(channel.id, channel.parentId) ? OOC_PREFIX : null;
  const rows = [];
  for (const m of fetched.values()) {
    const at = m.createdTimestamp;
    if (!m.content || m.author.bot || m.system || (asides && m.content.startsWith(asides)) || m.id === message.id) continue;
    if ((range?.afterMs != null && at < range.afterMs) || (range?.beforeMs != null && at >= range.beforeMs)) continue;
    if (await optedOutCached(search.optedOut, m.author.id, channel.id)) continue;
    rows.push({ id: m.id, created_at: at, line: `${nameFor(m.author, message.guild)}: ${shorten(m.content, TRANSCRIPT_LINE_CHARS)}` });
  }
  rows.sort((a, b) => a.created_at - b.created_at);
  const talk = groupConversations(rows, GAP_MS).find(group => group.some(r => r.id === middle.id));
  if (!talk) return null;
  const at = talk.findIndex(r => r.id === middle.id);
  const from = Math.max(0, Math.min(at - TRANSCRIPT_LINES / 2, talk.length - TRANSCRIPT_LINES));
  const shown = talk.slice(from, from + TRANSCRIPT_LINES);
  return { channel: `<#${channel.id}>`, started: `<t:${Math.floor(shown[0].created_at / 1000)}:f>`, lines: shown.map(r => r.line).join("\n") };
}

function shorten(text, max) {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

function asResults(hits, limit) {
  return hits.slice(0, limit).map((h, i) => ({
    result_index: i + 1,
    message_id: h.id,
    channel: `<#${h.channel_id}>`,
    author: h.author,
    content: shorten(h.content, EXCERPT_CHARS),
    created_at: `<t:${Math.floor(h.created_at / 1000)}:R>`,
  }));
}

async function findMessages(search, query, { order, limit }) {
  const { authorId, range } = search;
  // A short period with nobody named is a question about an event, which a few excerpts cannot answer.
  const event = !authorId && range?.afterMs != null && (range.beforeMs ?? Date.now()) - range.afterMs <= TRANSCRIPT_RANGE_MS;
  const sort = order === "relevance" ? "relevance" : "timestamp";
  const found = await findHits(search, query, { sort, direction: order === "oldest" ? "asc" : "desc", enough: event ? FEW_HITS : 1 });
  const out = { results: asResults(found.hits, event ? Math.min(limit, TRANSCRIPT_RESULTS) : limit), messages_matching: found.total };
  const notes = [];
  if (found.hits.length === 0) {
    notes.push(range
      ? "Nothing matched in that period. If they mean an event people may have worded differently, call once more with the same dates and no query. Otherwise say you found no record of it, not that it never happened."
      : "Nothing matched. Say you found no record of it, not that it never happened. Do not retry with paraphrases.");
  } else {
    if (found.exactHits === 0) notes.push("No message has all of those words together. These only share some of them, so judge whether they really answer the question.");
    if (event) out.conversation = await transcriptOf(search, conversationsIn(found.hits)[0]) ?? undefined;
    if (out.conversation) notes.push("conversation is the busiest talk about it. Answer the question from it in your own words, briefly, and don't retell it line by line.");
  }
  if (found.indexing) notes.push("Discord is still indexing this server, so older messages may be missing.");
  return { ...out, note: notes.join(" ") || undefined };
}

async function browseMessages(search, { order, limit }) {
  const direction = order === "oldest" ? "asc" : "desc";
  const { hits, total } = await fetchPages(search, { direction }, search.authorId ? PAGE_SIZE : BROWSE_PAGES * PAGE_SIZE);
  if (hits.length === 0) return { results: [], messages: total, note: "Nothing found for that period. Say you have no record of it, not that nothing happened." };
  if (search.authorId) return { results: asResults(hits, limit), messages: total, note: "A sample of what they said then, not all of it." };
  const talks = conversationsIn(hits);
  return {
    messages: total,
    busiest: talks.slice(0, TOP).map(talk => ({
      channel: `<#${talk[0].channel_id}>`,
      started: `<t:${Math.floor(talk[0].created_at / 1000)}:f>`,
      people: [...new Set(talk.map(h => h.author))].slice(0, TOP),
      starts_with: shorten(talk[0].content, EXCERPT_CHARS / 2),
    })),
    conversation: await transcriptOf(search, talks[0]) ?? undefined,
    note: `conversation is the busiest one.${total > hits.length ? " The server was busier than this sample shows." : ""} Summarize in your own words.`,
  };
}

async function searchServer({ query, count, authorId, range, order, limit, scope }, message, client) {
  const channels = await searchableChannels(message, scope);
  const search = { client, message, channels, authorId, range, nsfw: isNsfwChannel(message.channel), optedOut: new Map() };
  logger.debug(`[ServerSearch] ${scope}: ${channels.length} channel(s), author ${authorId ?? "anyone"}, count ${Boolean(count)}`);
  const out = query && count
    ? await countUses(search, query)
    : query ? await findMessages(search, query, { order, limit }) : await browseMessages(search, { order, limit });
  return { searched: scope === "server" ? `${channels.length} channels everyone here can see` : "this channel", ...out };
}

module.exports = { searchServer, searchableChannels, buildParams, usesOf };
