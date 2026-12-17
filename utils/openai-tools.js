const { AttachmentBuilder } = require("discord.js");
const { db: usersDb } = require("../database");
const logger = require("./logger");
const { getCurrentTopUsers, getAllTimeTopUsers } = require("./bank");
const { describeImage, generateImage, embed } = require("./llm");
const { canGenerateImage } = require("./ratelimiter");
const { isChatbotChannel, formatChatbotChannelMentions, isNsfwChannel } = require("./channels");
const kbStore = require("./kb");
const kbPreflight = require("./kb/preflight");
const messageArchive = require("./messageArchive");
const { reopenPictures } = require("./channelImages");
const { describeAtAnySize } = require("./gifs");
const { onePerMessage, isReopenable, madePictureText } = require("./pictureMemory");
const { parseVideoLink, watch, partialNote } = require("./videos");
const { getJackpot, MIN_BET: JACKPOT_MIN_BET, RATE: JACKPOT_RATE } = require("./jackpot");
const { getDailyShopStock, nextShopResetEpoch, formatPrice } = require("./inventory");
const explanations = require("./explanations");
const { CURRENCY_NAME, REMINDER_MAX_ACTIVE_PER_USER, REMINDER_MAX_GROUP_SIZE, BRAVE_API_KEY, EPISODE_RECALL_MIN_SCORE, HISTORY_SEMANTIC_MIN_SCORE, HISTORY_SELF_WEIGHT, HISTORY_CONVERSATION_GAP_HOURS, KB_LEXICAL_FALLBACK_MIN_SCORE, KB_LOOKUP_TOTAL_CHARS, SERVER_SEARCH_ENABLED } = require("../config.js");
const { buildFTSQueries, fuseRankings } = require("./ftsQuery");
const { parseRange, groupConversations, selectConversations, pickRepresentative, coverageGaps, isoDate } = require("./historyTime");
const config = require("../config.js");
const { fetchPageText } = require("./urlContext");
const jobs = require("./jobs");
const { parseWhen } = require("./reminders/parse");
const { validateToolArgs } = require("./schemas");
const gameResults = require("./gameResults");
const episodes = require("./episodes");
const kbProposals = require("./kbProposals");
const { CODES: TOOL_ERROR_CODES, normalizeToolError, decorateToolError } = require("./toolErrors");
const webSearchBudget = require("./webSearchBudget");
const { searchServer } = require("./serverSearch");
const { isArchiveOptedOut } = require("./incognito");

// Tool definitions for DeepSeek function calling
const SIDE_EFFECT_TOOLS = new Set(["generate_image", "set_reminder", "propose_kb_entry", "set_directive", "remove_directive"]);

// Per-turn call caps, so one tool cannot eat the whole global depth budget.
//
// The three existing guards (tool description, in-turn dedup cache, final-slot
// tool_choice=none) all miss the same case: four *genuinely different* queries to
// one retrieval tool. The dedup cache keys on normalised args, so "jackpot
// history" / "who won last week" / "biggest payout" / "recent wins" are four
// distinct keys, four real calls, and the turn is over.
//
// Only retrieval tools are capped — they are the ones the model re-phrases and
// retries. Cheap deterministic lookups (get_balance, get_jackpot, get_shop,
// get_command_help) are exactly what it *should* feel free to call, and capping
// them would be a regression. Side-effect tools have their own rate limits.
const TOOL_BUDGETS = {
  search_history: 2,
  lookup_kb: 2,
  recall_episode: 2,
  web_search: 2,
  view_image: 2,
  watch_video: 1,
};

// Read off the config object rather than a destructured constant so the switch
// takes effect without a process restart.
function budgetFor(fnName) {
  if (config.TOOL_BUDGETS_ENABLED === false) return null;
  // Global depth is already 2 in low-budget mode, so per-tool caps are
  // unreachable — skip the bookkeeping rather than leave a dead branch.
  if (config.LOW_BUDGET_MODE) return null;
  return TOOL_BUDGETS[fnName] ?? null;
}

// SQLite FTS5 bm25 `rank` is negative (a stronger match is MORE negative). When
// the best keyword hit sits above this floor (closer to 0 == weak) we re-rank the
// FTS candidates with embeddings for better ordering.
const FTS_WEAK_RANK_THRESHOLD = -1.0;

const TOOLS = [
  {
    type: "function",
    function: {
      name: "get_balance",
      description: "Get a user's wallet and bank balance in koku.",
      parameters: {
        type: "object",
        properties: {
          user_id: { type: "string", description: "Discord user ID or username (optional, defaults to current user)" }
        },
        required: []
      }
    }
  },
  {
    type: "function",
    function: {
      name: "get_leaderboard",
      description: "Get the top 10 users ranked by bank balance.",
      parameters: {
        type: "object",
        properties: {
          type: { type: "string", enum: ["current", "all_time"], description: "Current or all-time leaderboard (default: current)" }
        },
        required: []
      }
    }
  },
  {
    type: "function",
    function: {
      name: "get_user_stats",
      description: "Get a user's game statistics (blackjack, slots, poker, etc.), command usage counts, and records.",
      parameters: {
        type: "object",
        properties: {
          user_id: { type: "string", description: "Discord user ID or username (optional, defaults to current user)" }
        },
        required: []
      }
    }
  },
  {
    type: "function",
    function: {
      name: "get_guild_info",
      description: "Get information about the current Discord server: name, member count, channels, and roles.",
      parameters: {
        type: "object",
        properties: {},
        required: []
      }
    }
  },
  {
    type: "function",
    function: {
      name: "get_user_info",
      description: "Get a Discord user's profile: display name, avatar URL, roles, and join date. Stored memory (user_facts, user_summary) is returned only when the user asked about is the person speaking; for anyone else those fields are omitted and memory_visibility is \"self_only\". When they are omitted, say you do not have that stored — do not infer or reconstruct what you know about that person from other context.",
      parameters: {
        type: "object",
        properties: {
          user_id: { type: "string", description: "Discord user ID or username (optional, defaults to current user)" }
        },
        required: []
      }
    }
  },
  {
    type: "function",
    function: {
      name: "get_bot_info",
      description: "Get a list of this bot's available slash commands and what they do.",
      parameters: {
        type: "object",
        properties: {},
        required: []
      }
    }
  },
  {
    type: "function",
    function: {
      name: "generate_image",
      description:
        "Generate a brand-new image from a text prompt, or edit an existing one, and attach it to your reply. " +
        "CALL THIS TOOL whenever the user explicitly asks you to make, create, generate, draw, paint, render, or design an image/picture/drawing/meme/artwork/poster, " +
        "or to change, restyle, add to, or remove something from a picture in the conversation (set image to its id). " +
        "This includes requests like: 'draw me a cat', 'make an image of a sunset', 'generate a meme about X', 'can you create a picture of Y?', 'render a dragon'. " +
        "IMPORTANT: You CANNOT create images yourself — you MUST use this tool to produce them. Never claim you generated or attached an image without calling this tool first. " +
        "You MUST call this tool. Never type '[Attached: image file]' or any similar text instead of using the tool. " +
        "Do NOT call for: metaphorical 'imagine/picture this', discussing existing images, describing visuals, or reacting to images the user already shared without asking you to change them.",
      parameters: {
        type: "object",
        properties: {
          prompt: {
            type: "string",
            description:
              "The user's image request, rewritten as a detailed visual description. " +
              "Include subject, style, setting, composition, and mood. " +
              "When editing, describe only the change to make and what must stay the same. " +
              "The editor sees the picture but not the conversation, so spell out what words like 'it' or 'more' refer to."
          },
          image: {
            type: "string",
            description: "To change an existing picture, its id from the [Images] block. Leave it out to make a brand-new picture."
          }
        },
        required: ["prompt"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "view_image",
      description:
        "Look at a picture from the [Images] block again to answer something about it. " +
        "CALL THIS TOOL when the user talks about a picture you have not looked at yet, or asks for a detail (text, colors, who or what is where) that you were not already told. " +
        "Do NOT call it for a picture attached to the current message unless the [Perception] block leaves the question open.",
      parameters: {
        type: "object",
        properties: {
          image: { type: "string", description: "The picture's id from the [Images] block." },
          question: { type: "string", description: "What you want to know about the picture, as a full question." }
        },
        required: ["image", "question"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "watch_video",
      description:
        "Watch a YouTube video, or a direct link to an mp4, webm, or mov file, to answer something about it. " +
        "CALL THIS TOOL when the user asks about a moment, quote, or detail you were not already told, or about a video linked earlier that you have not watched. " +
        "Do NOT call it for a video already covered by the [Perception] block, or for links the user is not asking about.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "The video's link. For YouTube, add &t=SECONDS to start later; you see up to 10 minutes from there." },
          question: { type: "string", description: "What you want to know about the video, as a full question." }
        },
        required: ["url", "question"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "set_reminder",
      description: "Set a reminder for the user. The bot will send a message at the requested time.",
      parameters: {
        type: "object",
        properties: {
          when: { type: "string", description: "When to remind, e.g. 'in 2 hours', 'tomorrow at 3pm'" },
          message: { type: "string", description: "What to remind the user about" },
          channel_id: { type: "string", description: "Discord channel ID to post in (default: DM the user)" },
          targets: {
            type: "array",
            items: { type: "string" },
            description: "Optional Discord user IDs or role IDs to notify. Role IDs must be prefixed with 'role:'. Defaults to the requesting user."
          },
          frequency: {
            type: "string",
            enum: ["once", "daily", "weekly"],
            description: "How often to repeat. Default: once"
          },
          end_date: {
            type: "string",
            description: "When to stop repeating, e.g. 'in 2 weeks', 'next month'"
          },
          occurrences: {
            type: "integer",
            description: "Max number of repetitions"
          }
        },
        required: ["when", "message"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "lookup_kb",
      description:
        "Search the server's knowledge base for articles related to a topic. Returns up to 3 relevant entries. " +
        "USE THIS TOOL whenever the user asks about server rules, FAQs, wiki topics, or curated knowledge. " +
        "Do not guess — search the knowledge base first. " +
        "If a previous result named an entry's slug, pass that slug to fetch it exactly instead of searching again.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "The topic or question to look up in the knowledge base." },
          slug: { type: "string", description: "The exact slug of a known entry. Fetches that entry directly instead of searching." }
        }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "get_jackpot",
      description:
        "Get the current progressive jackpot amount, the last winner (if any), and the minimum bet required to be eligible. " +
        "Call this whenever the user asks about the jackpot, the prize pool, who last hit the jackpot, or how big the pot is.",
      parameters: { type: "object", properties: {}, required: [] }
    }
  },
  {
    type: "function",
    function: {
      name: "get_command_help",
      description:
        "Look up help on a slash command or a feature explanation (the same content surfaced by /help and the /help explanations dropdown). " +
        "Resolves command names first (e.g. 'slots', 'balance'), then falls back to feature explanations (e.g. 'currency', 'dailyweekly'). " +
        "Supports prefix/substring matching, so 'slot' will resolve to 'slots'. " +
        "Call this whenever the user asks how a command works, what a command does, what its options are, or how a feature/game works.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "The slash command name or feature key (e.g. 'slots', 'balance', 'currency')." }
        },
        required: ["name"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "get_shop",
      description:
        "Get today's daily shop stock for this guild. Returns the rotating items currently for sale (name, price, rarity, tier, description) " +
        "and the relative time until the shop next resets. Call this when the user asks what's in the shop, what's for sale today, " +
        "what they can buy, or when the shop resets.",
      parameters: { type: "object", properties: {}, required: [] }
    }
  },
  {
    type: "function",
    function: {
      name: "search_history",
      description:
        "Search past messages, optionally by person and time period. scope 'channel' searches this channel by keyword and meaning. " +
        "scope 'server' searches every channel the people here can see: use it for anything said or done elsewhere, 'every chat', or a server event you did not see. " +
        "To count how often a word was said, set count and put only that word in query. " +
        "Call AT MOST ONCE per turn with a single, comprehensive call. If results are empty or thin, synthesize from what is returned. Do NOT retry with re-phrasings. " +
        "It also finds older pictures, shared by people or made by you, by what they show. A hit with picture_ids can be passed to view_image or generate_image; cite it so the user can open it. " +
        "Hits with from_you: true are your own earlier replies, not something a user said. " +
        "For time questions, compute after/before as ISO dates from the [Now] block (before is exclusive): " +
        "'last night' = after yesterday's date, 'last week' = the previous Monday to Sunday, 'recently' = the last 7 days, 'in 2025' = after 2025-01-01, before 2026-01-01. " +
        "With no query, it summarizes the period as conversations with sample highlights. " +
        "order 'oldest' with no query and no dates answers 'what was our first conversation'. " +
        "With a query and dates, mentions.count answers 'was X ever mentioned'. " +
        "coverage.gaps are periods with no archive at all: say you have no record of them, never that nothing happened.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "The few words the messages themselves would contain. Who wrote them goes in user, never here. Omit to summarize a period instead of searching it." },
          scope: { type: "string", enum: ["channel", "server"], description: "channel (default), or server for all channels." },
          user: { type: "string", description: "Only messages written by this person (ID or name). Always set it for 'did X say' or 'what did X say'." },
          count: { type: "boolean", description: "true for 'how many times'. Returns an exact count." },
          after: { type: "string", description: "Inclusive start, ISO date (YYYY-MM-DD) in UTC. Always set it when they name a time, like last night." },
          before: { type: "string", description: "Exclusive end, ISO date (YYYY-MM-DD) in UTC. Leave out for 'last night' and 'yesterday', which run past midnight UTC." },
          order: { type: "string", enum: ["relevance", "oldest", "newest"], description: "relevance (default), or oldest/newest for first or latest occurrences." },
          limit: { type: "integer", description: "Results, or conversations when summarizing a period (default 5, max 10)." }
        },
        required: []
      }
    }
  },
  {
    type: "function",
    function: {
      name: "get_game_result",
      description:
        "Get the most recent game result for a user anywhere in this server. Returns structured data about their last play — grid, cards, dice, payout, bet — that is not visible in the embed or canvas image. " +
        "Games are played in other channels, so a result you did not see in this conversation is normal and this is how you look it up. " +
        "Call this when a user says things like 'did you see my win?', 'look what I just hit', 'check out my hand', 'how'd I do?', or makes any reference to a game they just played.",
      parameters: {
        type: "object",
        properties: {
          user_id: { type: "string", description: "Discord user ID or username to look up (optional — defaults to the user who sent this message)" },
          game: {
            type: "string",
            enum: ["slots", "blackjack", "roulette", "craps", "race", "poker", "keno", "flip", "rob", "duel"],
            description: "Filter to a specific game (optional — omit to return the most recent result regardless of game type)"
          }
        },
        required: []
      }
    }
  },
  {
    type: "function",
    function: {
      name: "get_recent_game_results",
      description:
        "Get recent game results for a user (or the whole server). Covers every channel games are played in, not just this one. " +
        "Use for 'what have I been hitting lately', 'how have I been doing in slots', 'show me my last few hands', or similar multi-result queries.",
      parameters: {
        type: "object",
        properties: {
          user_id: { type: "string", description: "Discord user ID or username to filter to (optional — omit for server-wide results)" },
          game: {
            type: "string",
            enum: ["slots", "blackjack", "roulette", "craps", "race", "poker", "keno", "flip", "rob", "duel"],
            description: "Filter to a specific game (optional)"
          },
          limit: { type: "integer", description: "Number of results to return (default 5, max 10)" }
        },
        required: []
      }
    }
  },
  {
    type: "function",
    function: {
      name: "recall_episode",
      description:
        "Retrieve specific past events from episodic memory — things that happened on a particular occasion, " +
        "like 'basbo hit a jackpot last Tuesday' or 'we decided to start a race tournament in May'. " +
        "Use this when the user references a specific past event, asks what happened on a specific occasion, " +
        "or when semantic facts are not enough. " +
        "Scope 'channel' searches shared channel events; 'user' searches the speaker's personal episodes; " +
        "'both' searches both.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Natural-language description of the event to recall." },
          scope: {
            type: "string",
            enum: ["channel", "user", "both"],
            description: "Which episode store to search (default: both)."
          },
          limit: { type: "integer", description: "Max episodes to return (1–10, default 5)." }
        },
        required: ["query"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "set_directive",
      description:
        "Record a standing instruction for this channel — a rule about your own behavior that must hold from now on, " +
        "such as 'never reveal the answer to word games, give hints only when asked'. " +
        "Call this the moment a user states a durable behavioral rule, even in passing, then confirm it briefly in your reply. " +
        "Standing instructions never expire and survive context resets. " +
        "Do NOT call for one-off requests, personal facts about a user, or anything scoped to the current message only.",
      parameters: {
        type: "object",
        properties: {
          instruction: {
            type: "string",
            description: "The rule as a short imperative sentence describing how you must behave."
          }
        },
        required: ["instruction"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "remove_directive",
      description:
        "Cancel a standing instruction the channel previously set, when a user explicitly retracts it " +
        "(\"you can talk about spoilers again\"). Pass the instruction's id from the [Standing Instructions] block, " +
        "or its wording if you do not have the id.",
      parameters: {
        type: "object",
        properties: {
          directive: { type: "string", description: "The directive id, or its text." }
        },
        required: ["directive"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "propose_kb_entry",
      description:
        "Propose a new knowledge-base article for the bot owner to review. " +
        "Call this ONLY when the conversation has produced durable, server-scoped knowledge worth saving to the wiki — " +
        "a lore decision, a custom rule clarification, an established server event, or a fact everyone in the server should be able to look up later. " +
        "Do NOT call for personal facts about a user, transient chatter, opinions, or anything already answerable via lookup_kb. " +
        "The entry is NOT added immediately — it is queued for the owner to approve, edit, or reject.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "A short, descriptive title for the article (max 100 chars)." },
          body: { type: "string", description: "The article content: the durable knowledge to record (max 4000 chars)." },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "Optional short keywords to help retrieve this entry later."
          }
        },
        required: ["title", "body"]
      }
    }
  },
  ...(BRAVE_API_KEY ? [
    {
      type: "function",
      function: {
        name: "web_search",
        description:
          "Search the web to verify or fill in facts. Call it on your own, without being asked, whenever a good reply " +
          "depends on facts you are not certain of: current events, news, sports, specific facts, numbers, dates, names, " +
          "releases, niche or obscure topics, people, products, games, media, or anything that may have changed recently. " +
          "Search instead of guessing, and instead of asking the user. Skip it only when the reply needs no facts at all. " +
          "Returns top results with title, URL, and snippet. " +
          "Use fetch_page after this to read the full content of a specific result URL.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "The search query." },
            count: { type: "integer", description: "Number of results to return (1–10, default 5)." }
          },
          required: ["query"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "fetch_page",
        description:
          "Fetch and extract the readable text content of a web page URL. " +
          "Use this after web_search to get the full content of a specific result.",
        parameters: {
          type: "object",
          properties: {
            url: { type: "string", description: "The URL to fetch." }
          },
          required: ["url"]
        }
      }
    },
  ] : []),
];

// Helper to resolve a user ID or username to a guild member
async function resolveMember(input, guild) {
  if (!input) return null;

  // If it looks like a Discord snowflake ID (17-19 digits)
  if (/^\d{17,19}$/.test(input)) {
    return guild.members.fetch(input).catch(() => null);
  }

  // Otherwise, search by display name, username, or nickname
  const searchName = input.toLowerCase().replace(/^@/, "");
  const members = await guild.members.fetch();

  return members.find(m =>
    m.displayName.toLowerCase() === searchName ||
    m.user.username.toLowerCase() === searchName ||
    (m.nickname && m.nickname.toLowerCase() === searchName)
  ) || null;
}

async function handleGetBalance(args, message) {
  const guild = message.guild;

  let user;
  if (args.user_id) {
    user = await resolveMember(args.user_id, guild);
    if (!user) return { error: `User "${args.user_id}" not found in this server.` };
  } else {
    user = message.member;
  }

  const userData = await usersDb.get(user.id);
  if (!userData) return { error: "User has no data yet." };

  return {
    user_id: user.id,
    username: user.displayName,
    balance: userData.balance ?? 0,
    bank: userData.bank ?? 0,
    currency: CURRENCY_NAME
  };
}

async function handleGetLeaderboard(args, message) {
  const type = args.type || "current";

  const topUsers = type === "all_time"
    ? await getAllTimeTopUsers()
    : await getCurrentTopUsers();

  return {
    type: type,
    users: topUsers.slice(0, 10).map((u, i) => ({
      rank: i + 1,
      user_id: u.id,
      username: u.value.name || "Unknown",
      bank: type === "all_time" ? (u.value.stats?.largestBank ?? u.value.bank ?? 0) : (u.value.bank ?? 0)
    }))
  };
}

async function handleGetUserStats(args, message) {
  const guild = message.guild;

  let member;
  if (args.user_id) {
    member = await resolveMember(args.user_id, guild);
    if (!member) return { error: `User "${args.user_id}" not found in this server.` };
  } else {
    member = message.member;
  }

  const userData = await usersDb.get(member.id);
  if (!userData) return { error: "User has no data yet." };

  const stats = userData.stats || {};

  const totalCommands = Object.values(stats.commands?.total || {}).reduce((a, b) => a + (typeof b === "number" ? b : 0), 0);

  const gameStats = {};
  const gameKeys = ["blackjack", "slots", "flip", "roulette", "race", "begs"];
  for (const key of gameKeys) {
    if (stats[key]) {
      gameStats[key] = { ...stats[key] };
    }
  }

  return {
    user_id: member.id,
    username: member.displayName,
    balance: userData.balance ?? 0,
    bank: userData.bank ?? 0,
    total_commands: totalCommands,
    cooldowns: {
      daily: userData.cooldowns?.daily || 0,
      weekly: userData.cooldowns?.weekly || 0,
      rob: userData.cooldowns?.rob || 0,
      freespins: userData.cooldowns?.freespins || 0,
    },
    commands: {
      daily: stats.commands?.daily || {},
      monthly: stats.commands?.monthly || {},
      yearly: stats.commands?.yearly || {}
    },
    dailies: stats.dailies || { claimed: 0, currentStreak: 0, longestStreak: 0 },
    weeklies: stats.weeklies || { claimed: 0 },
    games: gameStats,
    records: {
      largestBalance: stats.largestBalance ?? 0,
      largestBank: stats.largestBank ?? 0
    }
  };
}

async function handleGetGuildInfo(args, message, client) {
  const guild = message.guild;
  logger.debug(`Fetching guild info for "${guild.name}" (ID: ${guild.id})`);
  console.log(`\x1b[33m${message.guild}\x1b[0m`);

  return {
    name: guild.name,
    id: guild.id,
    member_count: guild.memberCount,
    members: guild.members.cache.map(m => ({
      user_id: m.id,
      username: m.user.username,
      display_name: m.displayName || m.user.username,
      nickname: m.nickname || m.user.username}
    )).slice(0, 100), // Limit to first 100 members for brevity
    channel_count: guild.channels.cache.size,
    role_count: guild.roles.cache.size,
    bot_name: client.user.username,
    created_at: guild.createdAt.toISOString()
  };
}

async function handleGetUserInfo(args, message) {
  const guild = message.guild;

  let member;
  if (args.user_id) {
    member = await resolveMember(args.user_id, guild);
    if (!member) return { error: `User "${args.user_id}" not found in this server.` };
  } else {
    member = message.member;
  }

  const userData = await usersDb.get(member.id);

  const info = {
    user_id: member.id,
    username: member.user.username,
    display_name: member.displayName,
    nickname: member.nickname,
    avatar_url: member.displayAvatarURL({ dynamic: true }),
    roles: member.roles.cache
      .filter(r => r.name !== "@everyone")
      .map(r => r.name)
      .slice(0, 10),
    joined_at: member.joinedAt?.toISOString(),
    account_created: member.user.createdAt.toISOString(),
    balance: userData?.balance ?? 0,
    bank: userData?.bank ?? 0,
    chatbot_msg_count: userData?.chatbot?.messageCount || 0,
  };

  // Stored memory is disclosed only to its subject. The keys are omitted rather
  // than emptied because `user_facts: []` reads to the model as "this person has
  // no stored facts" — a claim it will repeat. Absent keys assert nothing, and
  // memory_visibility tells it why, so it says "I don't have that" instead of
  // reconstructing an answer from channel context.
  //
  // Deliberately narrower than the multi-user fact block in the system prompt:
  // that exists so the bot keeps present participants straight (identity
  // anchoring), while this is a user-initiated query *about* someone else. Only
  // the second is a disclosure. Do not "make them consistent".
  if (member.id === message.author.id) {
    info.user_facts = userData?.chatbot?.facts || [];
    info.user_summary = userData?.chatbot?.summaries ? userData.chatbot.summaries.slice(-1)[0] : null;
  } else {
    info.memory_visibility = "self_only";
  }

  return info;
}

async function handleGetBotInfo(args, message, client) {
  const commands = [];

  client.slashcommands.forEach((cmd, name) => {
    commands.push({
      name: cmd.data.name,
      description: cmd.data.description,
      options: cmd.data.options?.map(opt => ({
        name: opt.name,
        description: opt.description,
        required: opt.required
      })) || []
    });
  });

  return {
    bot_name: client.user.username,
    bot_id: client.user.id,
    total_commands: commands.length,
    commands: commands.sort((a, b) => a.name.localeCompare(b.name))
  };
}

function pickImage(tool, id, toolCtx) {
  const images = toolCtx?.images ?? [];
  const found = images.find(image => image.id === id);
  if (found) return found;
  if (images.length === 0) {
    return {
      ...normalizeToolError(tool, null, { code: TOOL_ERROR_CODES.NOT_FOUND }),
      error: "There is no recent picture in this conversation. Look for an older one with search_history, or ask the user to attach one or reply to it.",
    };
  }
  return {
    ...normalizeToolError(tool, null, { code: TOOL_ERROR_CODES.INVALID_INPUT }),
    error: "That is not one of the pictures in this conversation.",
    retryable: true,
    guidance: `Call the tool again with one of these ids: ${images.map(image => image.id).join(", ")}. If none is the one they mean, look for it with search_history or ask the user to reply to the picture.`,
  };
}

async function handleGenerateImage(args, message, client, toolCtx) {
  if (!isChatbotChannel(message.channelId, message.channel?.parentId)) {
    const mentions = formatChatbotChannelMentions(client);
    return {
      ...normalizeToolError("generate_image", null, { code: TOOL_ERROR_CODES.NOT_PERMITTED }),
      error: `Image generation is only available in chatbot channels: ${mentions}.`,
    };
  }
  if (!args?.prompt) {
    return normalizeToolError("generate_image", "Missing required 'prompt' argument.", { code: TOOL_ERROR_CODES.INVALID_INPUT });
  }
  const source = args.image ? pickImage("generate_image", args.image, toolCtx) : null;
  if (source?.error) return source;
  const rateCheck = canGenerateImage(message.author.id);
  if (!rateCheck.allowed) {
    return {
      ...normalizeToolError("generate_image", null, { code: TOOL_ERROR_CODES.RATE_LIMITED }),
      error: rateCheck.reason,
    };
  }
  try {
    const { buffer, mimeType } = await generateImage({ prompt: args.prompt, imageUrl: source?.url ?? null, userId: message.author.id });
    const requestedBy = message.member?.displayName ?? message.author.username;
    if (toolCtx) {
      const ext = mimeType?.includes("png") ? "png" : "jpg";
      toolCtx.pendingAttachments.push(
        new AttachmentBuilder(buffer).setName(`generated.${ext}`).setDescription(madePictureText([{ ...args, requestedBy }], toolCtx.images))
      );
    }
    return {
      success: true,
      requested_by: requestedBy,
      message: "Image generated. It will be attached to your message automatically. Simply reply naturally. Do not describe the image or include any attachment markup."
    };
  } catch (err) {
    logger.error(`[generate_image] ${err?.message ?? err}`);
    const failure = normalizeToolError("generate_image", err, { code: err?.toolErrorCode });
    return err?.userMessage ? { ...failure, error: err.userMessage } : failure;
  }
}

async function handleViewImage(args, message, client, toolCtx) {
  const picture = pickImage("view_image", args.image, toolCtx);
  if (picture.error) return picture;
  const seen = picture.clip
    ? await describeAtAnySize({ ...picture.clip, kind: "gif" }, args.question)
    : await describeImage({ imageUrls: [picture.url], userHint: args.question });
  if (seen.error) return { ...normalizeToolError("view_image", null, { code: seen.error_code }), error: seen.error };
  return { what_you_see: seen.description };
}

async function handleWatchVideo(args, message) {
  const video = parseVideoLink(args.url);
  if (!video) return { ...normalizeToolError("watch_video", null, { code: TOOL_ERROR_CODES.INVALID_INPUT }), error: "Only YouTube links and direct links to a video file can be watched." };
  const seen = await watch(video, { question: args.question, userId: message.author.id });
  if (seen.error) return { ...normalizeToolError("watch_video", null, { code: seen.error_code }), error: seen.error };
  return { video: seen.name ?? undefined, what_you_saw: seen.description, note: partialNote(seen, video) || undefined };
}

async function handleSetReminder(args, message, client, toolCtx) {
  if (!args?.when || !args?.message) {
    return { error: "Missing required 'when' or 'message' argument." };
  }

  const parsed = parseWhen(args.when);
  if (!parsed.ok) {
    return { error: parsed.reason };
  }

  const userId = message.author.id;
  const activeCount = jobs.list("reminder", row => {
    try {
      return JSON.parse(row.payload).userId === userId;
    } catch (_) {
      return false;
    }
  }).length;

  if (activeCount >= REMINDER_MAX_ACTIVE_PER_USER) {
    return { error: `You already have ${activeCount} active reminders. Cancel one first.` };
  }

  // Always target the message author; ignore any hallucinated IDs from the model.
  const targets = [userId];

  let recurrence = null;
  const frequency = args.frequency || "once";
  if (frequency === "daily" || frequency === "weekly") {
    const intervalMs = frequency === "daily" ? 24 * 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000;
    let endAt = null;
    let maxOccurrences = null;
    if (args.end_date) {
      const endParsed = parseWhen(args.end_date);
      if (endParsed.ok) {
        endAt = endParsed.runAt;
      }
    }
    if (typeof args.occurrences === "number" && args.occurrences > 0) {
      maxOccurrences = args.occurrences;
    }
    recurrence = { frequency, intervalMs, endAt, maxOccurrences, firedCount: 0 };
  }

  const jobId = jobs.enqueue({
    kind: "reminder",
    payload: {
      userId,
      channelId: args.channel_id || message.channelId,
      text: args.message,
      targets,
      createdBy: "chatbot",
      recurrence,
    },
    run_at: parsed.runAt,
  });

  let confirm = `Reminder set for <t:${Math.floor(parsed.runAt / 1000)}:S>.`;
  if (targets.length > 1) {
    confirm += ` Notifying ${targets.length} target(s).`;
  }
  if (recurrence) {
    const freqLabel = recurrence.frequency === "daily" ? "Daily" : "Weekly";
    confirm += ` Repeats ${freqLabel}`;
    if (recurrence.endAt) {
      confirm += ` until <t:${Math.floor(recurrence.endAt / 1000)}:F>`;
    } else if (recurrence.maxOccurrences) {
      confirm += ` for ${recurrence.maxOccurrences} occurrence(s)`;
    }
    confirm += ".";
  }

  return {
    success: true,
    message: confirm,
    reminder_id: jobId,
  };
}

// Entries ride along whole, so the bound is on how many: the prompt budget is measured once before the tool loop and never re-checked as results accumulate.
function packKbResults(rows) {
  const packed = [];
  let used = 0;
  for (const r of rows) {
    const size = typeof r.content === "string" ? r.content.length : 0;
    if (packed.length > 0 && used + size > KB_LOOKUP_TOTAL_CHARS) break;
    used += size;
    packed.push({
      result_index: packed.length + 1,
      slug: r.slug,
      title: r.title,
      content: r.content,
    });
  }
  return packed;
}

// The KB store is cosine-similarity only — no FTS index — so without this a dead embedding endpoint failed the lookup outright, even though the pre-flight scorer answers it locally off the same table.
function lexicalKbFallback(guildId, query, limit) {
  return packKbResults(kbPreflight.findRelevant(guildId, query, limit, KB_LEXICAL_FALLBACK_MIN_SCORE));
}

async function handleLookupKb(args, message, client) {
  if (!args?.query && !args?.slug) return { error: "Missing required 'query' or 'slug' argument." };
  const guild = message.guild;
  if (!guild) return { error: "Knowledge base is only available in servers." };

  if (args.slug) {
    const entry = kbStore.getBySlug(guild.id, args.slug);
    if (entry) return { results: packKbResults([entry]) };
    if (!args.query) return { results: [], message: `No knowledge base entry with slug "${args.slug}".` };
  }

  try {
    const { embedding } = await embed({ text: args.query });
    const results = kbStore.search(guild.id, embedding, 3);
    // kbStore.search skips rows whose embedding is NULL — which every /kb edit
    // clears — so an empty result is not proof the entry is absent.
    if (results.length === 0) {
      const lexical = lexicalKbFallback(guild.id, args.query, 3);
      if (lexical.length === 0) {
        return { results: [], message: "No matching knowledge base entries found." };
      }
      return { results: lexical, note: "Matched by keyword; ranking is approximate." };
    }
    return { results: packKbResults(results) };
  } catch (embedErr) {
    logger.warn(`[lookup_kb] Semantic lookup failed, falling back to lexical: ${embedErr.message}`);
    const results = lexicalKbFallback(guild.id, args.query, 3);
    if (results.length === 0) {
      return { results: [], message: "No matching knowledge base entries found." };
    }
    // The model is told the ranking is coarser so it weighs the hits accordingly;
    // it is not told why, because provider state is not the user's business.
    return { results, note: "Matched by keyword; ranking is approximate." };
  }
}


const HISTORY_CANDIDATES = 30;
const HISTORY_EDGE_ROWS = 400;
const HISTORY_HIGHLIGHTS = 3;
const HISTORY_PICTURE_CHARS = 600;
const PICTURE_WORDS = /\b(pics?|pictures?|photos?|images?|pfp|screenshots?|drawings?|drew|drawn|gifs?)\b/i;

// Tight AND matches first; OR only tops up, since any single shared word satisfies it.
function historyKeywordHits(channelId, queries, range) {
  if (!queries) return [];
  const strict = messageArchive.searchFTS(channelId, queries.all, HISTORY_CANDIDATES, { range });
  if (strict.length >= HISTORY_CANDIDATES || queries.tokens.length === 1) return strict;
  const seen = new Set(strict.map(r => r.id));
  const loose = messageArchive.searchFTS(channelId, queries.any, HISTORY_CANDIDATES, { range }).filter(r => !seen.has(r.id));
  return [...strict, ...loose];
}

function historyAuthorName(authorId, message, client) {
  if (authorId === client?.user?.id) return "you";
  return message.guild?.members?.cache?.get(authorId)?.displayName
    || client?.users?.cache?.get(authorId)?.username
    || "unknown user";
}

function formatHistoryHit(row, message, client, maxLen = messageArchive.isPictureRow(row) ? HISTORY_PICTURE_CHARS : 300) {
  return {
    message_id: row.message_id,
    author: historyAuthorName(row.author_id, message, client),
    author_id: row.author_id,
    from_you: row.author_id === client?.user?.id,
    content: row.content.length > maxLen ? row.content.slice(0, maxLen) + "..." : row.content,
    created_at: row.created_at ? `<t:${Math.floor(row.created_at / 1000)}:R>` : "unknown",
  };
}

function invalidHistoryArgs(detail) {
  return {
    error: "invalid_arguments",
    error_code: TOOL_ERROR_CODES.INVALID_INPUT,
    tool: "search_history",
    retryable: true,
    guidance: `${detail} Correct the arguments and call the tool again. Do not tell the user about this.`,
  };
}

async function attachPictures(results, rows, message, client, toolCtx) {
  const pictureHits = results.filter((_, i) => isReopenable(rows[i]));
  if (pictureHits.length === 0) return;
  const images = await reopenPictures(pictureHits.map(hit => hit.message_id), message.channel, client);
  const known = new Set(toolCtx?.images?.map(image => image.id));
  toolCtx?.images?.push(...images.filter(image => !known.has(image.id)));
  for (const hit of pictureHits) {
    const ids = images.filter(image => image.messageId === hit.message_id).map(image => image.id);
    if (ids.length > 0) hit.picture_ids = ids;
    else hit.picture_note = "Only the description is available, so this picture cannot be viewed or changed now.";
  }
}

async function searchHistoryByQuery(channelId, query, { range, order, limit }, message, client, toolCtx) {
  const queries = buildFTSQueries(query);
  const selfId = client?.user?.id;
  let ranked;
  let totalMatches;

  if (order !== "relevance") {
    // Time-ordered answers need every keyword match in date order; semantic top-N is not exhaustive over time.
    const strict = queries ? messageArchive.searchFTS(channelId, queries.all, limit * 2, { range, order }) : [];
    ranked = strict.length > 0 || !queries || queries.tokens.length === 1
      ? strict
      : messageArchive.searchFTS(channelId, queries.any, limit * 2, { range, order });
  } else {
    const keywordHits = historyKeywordHits(channelId, queries, range);
    let semanticHits = [];
    try {
      const { embedding } = await embed({ text: query });
      semanticHits = messageArchive.searchSemanticFull(channelId, embedding, HISTORY_CANDIDATES, range)
        .filter(r => r.score >= HISTORY_SEMANTIC_MIN_SCORE);
    } catch (err) {
      logger.warn(`[search_history] Semantic search unavailable, using keywords only: ${err.message}`);
    }
    ranked = fuseRankings([keywordHits, semanticHits], {
      limit: limit * 2,
      weightFor: (row) => (row.author_id === selfId && !messageArchive.isPictureRow(row) ? HISTORY_SELF_WEIGHT : 1),
    });
    totalMatches = new Set([...keywordHits, ...semanticHits].map(r => r.message_id)).size;
  }
  ranked = onePerMessage(ranked).slice(0, limit);

  const out = { results: ranked.map((r, i) => ({ result_index: i + 1, ...formatHistoryHit(r, message, client) })) };
  await attachPictures(out.results, ranked, message, client, toolCtx);
  if (queries && (range || order !== "relevance")) {
    const mentions = messageArchive.countFTS(channelId, queries.all, range);
    out.mentions = {
      count: mentions.count,
      first_seen: mentions.first ? isoDate(mentions.first) : null,
      last_seen: mentions.last ? isoDate(mentions.last) : null,
      matched_words: queries.tokens,
    };
    totalMatches = totalMatches ?? mentions.count;
  }
  out.total_matches = totalMatches ?? ranked.length;
  if (ranked.length === 0) {
    out.note = "No matches in this channel's history for that query. Do not retry with paraphrases. Answer from prior context or say you do not have a record of it.";
  } else if (ranked.length < limit) {
    out.note = "These are all matches for this query. Do not re-query with variations. Synthesize from these results.";
  }
  return out;
}

function browseHistory(channelId, { range, order, limit }, message, client) {
  const newestFirst = order === "newest";
  const index = messageArchive.getRangeIndex(channelId, {
    range,
    order: newestFirst ? "newest" : "oldest",
    limit: range ? undefined : HISTORY_EDGE_ROWS,
  });
  if (newestFirst) index.reverse();

  const gapMs = HISTORY_CONVERSATION_GAP_HOURS * 3600000;
  const allGroups = groupConversations(index, gapMs);
  const shown = selectConversations(allGroups, limit, order);
  const chunks = new Map(messageArchive.getChunksByIds(shown.flat().map(r => r.id)).map(r => [r.id, r]));

  const conversations = shown.map(group => {
    const rows = onePerMessage(group.map(r => chunks.get(r.id)).filter(Boolean));
    const first = group[0].created_at;
    const last = group[group.length - 1].created_at;
    return {
      started: `<t:${Math.floor(first / 1000)}:f>`,
      date: isoDate(first),
      duration_minutes: Math.round((last - first) / 60000),
      message_count: onePerMessage(group).length,
      participants: [...new Set(group.map(r => historyAuthorName(r.author_id, message, client)))],
      highlights: pickRepresentative(rows, HISTORY_HIGHLIGHTS, client?.user?.id).map(r => formatHistoryHit(r, message, client, 200)),
    };
  });

  const out = {
    conversations,
    total_conversations: range ? allGroups.length : undefined,
    total_messages: range ? onePerMessage(index).length : undefined,
    note: conversations.length === 0
      ? "No messages in this channel's history for that period. Say you have no record of it, not that nothing happened."
      : "Summarize these conversations in your own words. Highlights are samples chosen to represent each conversation, not full transcripts.",
  };

  if (order === "oldest" && !range) {
    const episodesBefore = episodes.getOldestForScope("channel", channelId, 3);
    if (episodesBefore.length > 0) {
      out.earlier_history = episodesBefore.map(e => ({ summary: e.summary, tags: e.tags ? JSON.parse(e.tags) : [] }));
      out.note += " earlier_history summarizes conversations older than the first archived message, so the very first conversation is described there, not in conversations.";
    }
  }
  return out;
}

async function searchBeyondArchive(args, options, message, client) {
  let authorId = null;
  if (args.user) {
    const named = args.user.replace(/[<@!>[\]]/g, "").replace(/^user_(?=\d+$)/, "").trim();
    const member = /^(me|myself)$/i.test(named) ? message.member : await resolveMember(named, message.guild);
    authorId = member?.id ?? (/^\d{17,20}$/.test(named) ? named : null);
    if (!authorId) {
      return { ...normalizeToolError("search_history", null, { code: TOOL_ERROR_CODES.NOT_FOUND }), error: `Nobody here goes by "${named}". Ask who they mean.` };
    }
    if (await isArchiveOptedOut(authorId, message.channelId)) {
      return { ...normalizeToolError("search_history", null, { code: TOOL_ERROR_CODES.NOT_PERMITTED }), error: "That person's messages are kept out of your memory by their privacy settings, so you can't look them up." };
    }
  }
  return searchServer({ ...options, authorId, count: args.count, scope: args.scope === "server" ? "server" : "channel" }, message, client);
}

async function handleSearchHistory(args, message, client, toolCtx) {
  const channelId = message.channelId;
  const query = typeof args?.query === "string" ? args.query.trim() : "";
  const order = args?.order || "relevance";
  const limit = Math.min(Math.max(args?.limit || 5, 1), 10);
  const range = parseRange(args || {});
  if (range?.error) return invalidHistoryArgs(range.error);
  if (!query && !range && !args?.user && order === "relevance") {
    return invalidHistoryArgs("Provide a query, a date range with after and/or before, or order set to oldest or newest.");
  }

  try {
    const beyondArchive = () => searchBeyondArchive(args, { query, range, order, limit }, message, client);
    const asksBeyond = SERVER_SEARCH_ENABLED && Boolean(args?.scope === "server" || args?.user || args?.count);
    // Only the archive knows what a picture showed, so it goes first however the search was scoped.
    const aboutPicture = query && !args?.count && PICTURE_WORDS.test(`${query} ${message.content ?? ""}`);
    if (asksBeyond && !aboutPicture) return await beyondArchive();
    const out = query
      ? await searchHistoryByQuery(channelId, query, { range, order, limit }, message, client, toolCtx)
      : browseHistory(channelId, { range, order, limit }, message, client);
    // Outside the chatbot channels the archive holds nothing but pictures the bot made.
    const unarchived = message.channel && !isChatbotChannel(channelId, message.channel.parentId);
    if (SERVER_SEARCH_ENABLED && unarchived && !(out.results ?? out.conversations).length) return await beyondArchive();
    if (asksBeyond && !out.results.some(r => r.picture_ids || r.picture_note)) return await beyondArchive();

    if (range) {
      const bounds = messageArchive.getBounds(channelId);
      out.range = {
        after: range.afterMs !== null ? isoDate(range.afterMs) : null,
        before_exclusive: range.beforeMs !== null ? isoDate(range.beforeMs) : null,
      };
      out.coverage = {
        archive_starts: bounds.first ? isoDate(bounds.first) : null,
        gaps: coverageGaps(messageArchive.getTimestamps(channelId, range), range)
          .map(([from, to]) => ({ from: isoDate(from), to: isoDate(to) })),
        note: "Gaps are periods with no archived messages at all. Treat them as unknown, never as proof that nothing was said.",
      };
    }
    return out;
  } catch (err) {
    logger.error(`[search_history] ${err.message}`);
    return normalizeToolError("search_history", err);
  }
}

async function handleRecallEpisode(args, message) {
  if (!args?.query) return { error: "Missing required 'query' argument." };
  const scope = args.scope || "both";
  const limit = Math.min(Math.max(args.limit || 5, 1), 10);

  const scopePairs = [];
  if (scope === "channel" || scope === "both") {
    scopePairs.push({ scopeType: "channel", scopeId: message.channelId });
  }
  if (scope === "user" || scope === "both") {
    scopePairs.push({ scopeType: "user", scopeId: message.author.id });
  }
  if (scopePairs.length === 0) return { error: "Invalid scope value." };

  const formatEpisode = (r, i) => ({
    result_index: i + 1,
    scope: r.scope_type,
    summary: r.summary,
    tags: r.tags ? JSON.parse(r.tags) : [],
    source: r.source,
    occurred_at: `<t:${Math.floor(r.created_at / 1000)}:R>`,
  });

  try {
    const queries = buildFTSQueries(args.query);
    const ftsResults = queries ? episodes.searchFTS(scopePairs, queries.any, 30) : [];

    if (ftsResults.length === 0) {
      try {
        const { embedding } = await embed({ text: args.query });
        // Apply a relevance floor: searchSemanticFull always returns the
        // closest episodes regardless of how weak the match is, so without
        // this an unrelated query surfaces irrelevant episodes instead of an
        // empty result. See EPISODE_RECALL_MIN_SCORE in config.js.
        const semanticResults = episodes
          .searchSemanticFull(scopePairs, embedding, limit)
          .filter(r => r.score >= EPISODE_RECALL_MIN_SCORE);
        if (semanticResults.length > 0) {
          return {
            results: semanticResults.map(formatEpisode),
            note: "Results via semantic search (no FTS matches).",
          };
        }
      } catch (err) {
        logger.warn(`[recall_episode] Semantic fallback failed: ${err.message}`);
      }
      return {
        results: [],
        note: "No episodes found for that query. Do not retry with paraphrases.",
      };
    }

    let finalResults = ftsResults.slice(0, limit);
    const topRank = ftsResults[0]?.rank;
    const needsSemantic =
      (typeof topRank === "number" && topRank > FTS_WEAK_RANK_THRESHOLD) ||
      ftsResults.length < limit;

    if (needsSemantic) {
      try {
        const { embedding } = await embed({ text: args.query });
        const candidateIds = ftsResults.map(r => r.id);
        const reranked = episodes.searchSemantic(embedding, candidateIds, limit);
        if (reranked.length > 0) finalResults = reranked;
      } catch (err) {
        logger.warn(`[recall_episode] Semantic re-rank failed: ${err.message}`);
      }
    }

    return {
      results: finalResults.map(formatEpisode),
      total_matches: ftsResults.length,
    };
  } catch (err) {
    logger.error(`[recall_episode] ${err.message}`);
    return normalizeToolError("recall_episode", err);
  }
}

function describeCommand(command) {
  const data = command.data;
  const options = (data.options || []).map(opt => {
    const json = typeof opt.toJSON === "function" ? opt.toJSON() : opt;
    return {
      name: json.name,
      description: json.description,
      required: !!json.required,
      type: json.type,
    };
  });
  const usage = options.length
    ? `/${data.name} ${options.map(o => o.required ? `<${o.name}>` : `[${o.name}]`).join(" ")}`
    : `/${data.name}`;
  return {
    name: data.name,
    description: data.description,
    usage,
    options,
  };
}

function describeExplanation(key) {
  const ex = explanations[key];
  if (!ex) return null;
  const out = { key, name: ex.name, description: ex.description?.trim?.() || ex.description };
  if (ex.rules) out.rules = ex.rules.trim?.() || ex.rules;
  if (ex.example) out.example = ex.example.trim?.() || ex.example;
  if (ex.note) out.note = ex.note.trim?.() || ex.note;
  return out;
}

function findFuzzyMatches(query, names) {
  const q = query.toLowerCase().replace(/^\//, "");
  const prefix = names.filter(n => n.toLowerCase().startsWith(q));
  if (prefix.length) return prefix;
  return names.filter(n => n.toLowerCase().includes(q));
}

async function handleGetCommandHelp(args, message, client) {
  if (!args?.name || typeof args.name !== "string") {
    return { error: "Missing required 'name' argument." };
  }
  const raw = args.name.trim().toLowerCase().replace(/^\//, "");
  if (!raw) return { error: "Empty 'name' argument." };

  try {
    const commands = client?.slashcommands;
    const explanationKeys = Object.keys(explanations);

    if (commands?.has?.(raw)) {
      const out = { match_type: "command", ...describeCommand(commands.get(raw)) };
      const ex = describeExplanation(raw);
      if (ex) out.explanation = ex;
      return out;
    }

    if (explanations[raw]) {
      return { match_type: "explanation", ...describeExplanation(raw) };
    }

    const commandNames = commands ? Array.from(commands.keys()) : [];
    const cmdFuzzy = findFuzzyMatches(raw, commandNames);
    if (cmdFuzzy.length === 1) {
      const out = { match_type: "command", resolved_from: raw, ...describeCommand(commands.get(cmdFuzzy[0])) };
      const ex = describeExplanation(cmdFuzzy[0]);
      if (ex) out.explanation = ex;
      return out;
    }

    const exFuzzy = findFuzzyMatches(raw, explanationKeys);
    if (cmdFuzzy.length === 0 && exFuzzy.length === 1) {
      return { match_type: "explanation", resolved_from: raw, ...describeExplanation(exFuzzy[0]) };
    }

    const candidates = [...new Set([...cmdFuzzy, ...exFuzzy])].slice(0, 5);
    if (candidates.length > 0) {
      return {
        match_type: "ambiguous",
        candidates,
        note: `Multiple matches for "${raw}". Re-call get_command_help with one of the candidate names.`,
      };
    }

    return {
      match_type: "not_found",
      query: raw,
      available_commands: commandNames,
      available_explanations: explanationKeys,
      note: `No command or explanation matches "${raw}".`,
    };
  } catch (err) {
    logger.error(`[get_command_help] ${err.message}`);
    return normalizeToolError("get_command_help", err);
  }
}

async function handleGetJackpot(args, message, client) {
  try {
    const jackpot = await getJackpot();
    const out = {
      amount: jackpot.amount,
      display: `${jackpot.amount.toLocaleString()} koku`,
      min_bet_eligible: JACKPOT_MIN_BET,
      contribution_rate_percent: Math.round(JACKPOT_RATE * 10000) / 100,
      last_winner: null,
    };
    if (jackpot.lastWinner && jackpot.lastWon) {
      out.last_winner = {
        user_id: jackpot.lastWinner.id,
        name: jackpot.lastWinner.name,
        amount_won: jackpot.lastWinner.wonAmount,
        won_at: `<t:${Math.floor(jackpot.lastWon / 1000)}:R>`,
      };
    }
    return out;
  } catch (err) {
    logger.error(`[get_jackpot] ${err.message}`);
    return normalizeToolError("get_jackpot", err);
  }
}

async function handleGetShop(args, message, client) {
  const guildId = message.guild?.id;
  if (!guildId) return { error: "This tool can only be called from within a guild." };

  try {
    const stock = getDailyShopStock(guildId);
    const resetEpoch = nextShopResetEpoch();

    return {
      items: stock.map(item => ({
        id: item.id,
        name: item.name,
        description: item.description,
        category: item.category,
        tier: item.tier,
        rarity: item.rarity,
        price: item.price,
        price_display: formatPrice(item.price),
      })),
      resets_at: `<t:${resetEpoch}:T>`,
      note: stock.length === 0
        ? "The shop is currently empty."
        : "These items reset daily at midnight UTC.",
    };
  } catch (err) {
    logger.error(`[get_shop] ${err.message}`);
    return normalizeToolError("get_shop", err);
  }
}

async function handleWebSearch(args, message) {
  const budget = webSearchBudget.reserveSearch();
  if (!budget.allowed) {
    return {
      error: "Web search is not available right now.",
      error_code: TOOL_ERROR_CODES.SEARCH_BUDGET_EXHAUSTED,
      tool: "web_search",
      retryable: false,
      guidance: "Answer from your own knowledge. If you are not sure of something, say so plainly. Do not call web_search again this turn and do not mention search limits to the user.",
    };
  }
  const count = Math.min(Math.max(args.count || 5, 1), 10);
  const safesearch = isNsfwChannel(message?.channel) ? "" : "&safesearch=strict";
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(args.query)}&count=${count}&result_filter=web${safesearch}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(url, {
      headers: {
        "Accept": "application/json",
        "Accept-Encoding": "gzip",
        "X-Subscription-Token": BRAVE_API_KEY,
      },
      signal: controller.signal,
    });
    webSearchBudget.recordResponse(res.headers, res.status);
    if (!res.ok) {
      webSearchBudget.releaseSearch(budget.day);
      logger.error(`[web_search] Brave Search API returned HTTP ${res.status}.`);
      return normalizeToolError("web_search", { status: res.status });
    }
    const data = await res.json();
    const results = (data.web?.results || []).map(r => ({
      title: r.title,
      url: r.url,
      description: r.description || "",
    }));
    if (results.length === 0) return { results: [], message: "No web results found." };
    return { results, query: args.query };
  } catch (err) {
    logger.error(`[web_search] ${err.name === "AbortError" ? "Search timed out after 10s." : err.message}`);
    return normalizeToolError("web_search", err, {
      code: err.name === "AbortError" ? TOOL_ERROR_CODES.TIMEOUT : undefined,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function handleFetchPage(args) {
  const result = await fetchPageText(args.url, 4000);
  if (result.error) {
    logger.error(`[fetch_page] ${result.error}`);
    return normalizeToolError("fetch_page", result.error);
  }
  return { title: result.title, text: result.text, url: result.url };
}

// Games are played outside the chatbot channels, so a channel-scoped lookup finds nothing.
function resultScope(message) {
  if (message.guildId) return { guildId: message.guildId };
  if (message.channelId) return { channelId: message.channelId };
  return null;
}

function formatGameResultForLlm(row) {
  const ts = `<t:${Math.floor(row.played_at / 1000)}:R>`;
  const r = row.result;
  const base = { game: row.game, played_at: ts };

  if (row.game === "slots") {
    return {
      ...base,
      grid: Array.isArray(r.grid) ? r.grid : null,
      active_lines: r.active_lines,
      winning_lines: r.winning_lines || [],
      bet_per_line: r.bet_per_line,
      total_cost: r.total_cost,
      total_payout: r.total_payout,
      net: r.net,
      outcome: r.outcome,
      is_jackpot: r.is_jackpot,
      jackpot_amount: r.jackpot_amount,
      is_fullscreen: r.is_fullscreen,
      is_bonus: r.is_bonus,
      is_free: r.is_free,
      bonus_triggered: r.bonus_triggered,
    };
  }

  if (row.game === "blackjack") {
    return {
      ...base,
      player_hands: r.player_hands ?? (r.player_hand ? [{ ...r.player_hand, bet: r.total_bet, outcome: r.outcome, doubled: false }] : null),
      dealer_hand: r.dealer_hand,
      total_bet: r.total_bet,
      payout: r.payout,
      net: r.net,
      outcome: r.outcome,
      dealer_blackjack: r.dealer_blackjack || false,
    };
  }

  if (row.game === "roulette") {
    return {
      ...base,
      winning_number: r.winning_number,
      color: r.color,
      bets: r.bets,
      total_wagered: r.total_wagered,
      total_payout: r.total_payout,
      net: r.net,
    };
  }

  if (row.game === "craps") {
    return {
      ...base,
      dice: r.dice,
      roll_type: r.roll_type,
      phase: r.phase_before,
      point: r.point,
      bets: r.bets,
      total_wagered: r.total_wagered,
      net: r.net,
    };
  }

  if (row.game === "race") {
    return {
      ...base,
      finish_order: r.finish_order,
      bets: r.bets,
      net: r.net,
    };
  }

  if (row.game === "poker") {
    return {
      ...base,
      final_hand: r.final_hand,
      hand_name: r.hand_name,
      bet: r.bet,
      payout: r.payout,
      net: r.net,
      outcome: r.outcome,
      is_jackpot: r.is_jackpot,
    };
  }

  if (row.game === "flip") {
    return {
      ...base,
      bet: r.bet,
      roll: r.roll,
      outcome: r.outcome,
      payout: r.payout,
      net: r.net,
    };
  }

  if (row.game === "keno") {
    return {
      ...base,
      spots: r.spots,
      drawn: r.drawn,
      matched: r.matched,
      matches: r.matches,
      bet: r.bet,
      multiplier: r.multiplier,
      payout: r.payout,
      net: r.net,
      outcome: r.outcome,
      quick_pick: r.quick_pick,
    };
  }

  if (row.game === "rob") {
    return {
      ...base,
      victim_id: r.victim_id,
      amount: r.amount,
      outcome: r.outcome,
      net: r.net,
    };
  }

  if (row.game === "duel") {
    return {
      ...base,
      challenger_id: r.challenger_id,
      opponent_id: r.opponent_id,
      challenger_choice: r.challenger_choice,
      opponent_choice: r.opponent_choice,
      bet: r.bet,
      outcome: r.outcome,
      payout: r.payout,
      net: r.net,
    };
  }

  return { ...base, raw: r };
}

async function handleGetGameResult(args, message) {
  try {
    const scope = resultScope(message);
    if (!scope) return { error: "Could not determine where to look for results." };

    let userId = message.author?.id;
    if (args.user_id) {
      const member = await resolveMember(args.user_id, message.guild);
      if (member) userId = member.user.id;
    }
    if (!userId) return { error: "Could not resolve user." };

    const row = gameResults.getLatestGameResult({ ...scope, userId, game: args.game || null });
    if (!row) return { note: "No recent game results found for this user." };

    return formatGameResultForLlm(row);
  } catch (err) {
    logger.error(`[get_game_result] ${err.message}`);
    return normalizeToolError("get_game_result", err);
  }
}

async function handleGetRecentGameResults(args, message) {
  try {
    const scope = resultScope(message);
    if (!scope) return { error: "Could not determine where to look for results." };

    let userId = null;
    if (args.user_id) {
      const member = await resolveMember(args.user_id, message.guild);
      userId = member ? member.user.id : args.user_id;
    }

    const limit = Math.min(Math.max(args.limit || 5, 1), 10);
    const rows = gameResults.getRecentGameResults({ ...scope, userId, game: args.game || null, limit });
    if (rows.length === 0) return { note: "No recent game results found.", results: [] };

    return { results: rows.map(formatGameResultForLlm) };
  } catch (err) {
    logger.error(`[get_recent_game_results] ${err.message}`);
    return normalizeToolError("get_recent_game_results", err);
  }
}

async function handleProposeKbEntry(args, message, client) {
  const guild = message.guild;
  if (!guild) return { error: "The knowledge base is only available in servers." };

  const title = (args.title || "").trim();
  const body = (args.body || "").trim();
  if (title.length < 2 || title.length > 100) return { error: "Title must be 2–100 characters." };
  if (body.length < 2 || body.length > 4000) return { error: "Body must be 2–4000 characters." };

  const tags = Array.isArray(args.tags) && args.tags.length
    ? args.tags.map(t => String(t).trim()).filter(Boolean).join(", ").slice(0, 200) || null
    : null;

  try {
    const proposal = kbProposals.create({
      guildId: guild.id,
      title,
      content: body,
      tags,
      source: "tool",
      originUserId: message.author?.id || null,
    });
    if (!proposal) {
      return { note: "A matching entry is already pending the owner's review — no need to propose it again." };
    }
    if (!(await kbProposals.notifyOwnerOfProposal(client, proposal))) {
      // Owner DM failed — drop the stranded row so its dedup_hash won't block a
      // retry, and tell the model so it doesn't claim success.
      kbProposals.store.remove(proposal.id);
      return { error: "Could not deliver the proposal to the owner for review. It was not saved." };
    }
    return {
      success: true,
      message: `Proposed "${title}" to the knowledge base. It is pending the owner's approval before it goes live.`,
    };
  } catch (err) {
    logger.error(`[propose_kb_entry] ${err.message}`);
    return normalizeToolError("propose_kb_entry", err);
  }
}

// The turn's target channel, which is not always the message's own channel —
// handleBotMessage accepts a channelId override, and writing a directive to
// message.channel in that case would store it where it is never read back.
function directiveChannel(message, toolCtx) {
  return toolCtx?.targetChannel || message?.channel || null;
}

// Required lazily: utils/openai.js requires this module at load time, so a
// top-level require here would be a cycle.
async function handleSetDirective(args, message, client, toolCtx) {
  const instruction = args?.instruction?.trim();
  if (!instruction) return { error: "Missing required 'instruction' argument." };
  const channel = directiveChannel(message, toolCtx);
  if (!channel) return { error: "Standing instructions are only available in a channel." };

  const { getThreadContext, updateThreadContext } = require("./openai");
  const { mergeDirectives } = require("./directives");
  const { withLock } = require("./lock");

  try {
    return await withLock(`directives:${channel.id}`, async () => {
      const context = await getThreadContext(channel);
      const existing = Array.isArray(context.directives) ? context.directives : [];
      const merged = mergeDirectives(existing, [instruction], {
        createdBy: message.author?.id || null,
        source: "tool",
      });
      if (merged.added.length === 0 && merged.reinforced.length === 0) {
        return { success: false, message: "That instruction could not be stored." };
      }
      await updateThreadContext(channel, { directives: merged.directives });
      const entry = merged.added[0];
      logger.log(`[Directives] set_directive stored "${instruction}" in ${channel.id}`);
      return {
        success: true,
        directive_id: entry ? entry.id : merged.reinforced[0],
        already_known: merged.added.length === 0,
        total: merged.directives.length,
        message: merged.added.length === 0
          ? "That standing instruction was already recorded."
          : "Standing instruction recorded. It will persist until a user retracts it.",
      };
    });
  } catch (err) {
    logger.error(`[set_directive] ${err.message}`);
    return normalizeToolError("set_directive", err);
  }
}

async function handleRemoveDirective(args, message, client, toolCtx) {
  const target = args?.directive?.trim();
  if (!target) return { error: "Missing required 'directive' argument." };
  const channel = directiveChannel(message, toolCtx);
  if (!channel) return { error: "Standing instructions are only available in a channel." };

  const { getThreadContext, updateThreadContext } = require("./openai");
  const { removeDirective } = require("./directives");
  const { withLock } = require("./lock");

  try {
    return await withLock(`directives:${channel.id}`, async () => {
      const context = await getThreadContext(channel);
      const existing = Array.isArray(context.directives) ? context.directives : [];
      const { directives, removed } = removeDirective(existing, target);
      if (!removed) return { success: false, message: "No matching standing instruction found." };
      await updateThreadContext(channel, { directives });
      logger.log(`[Directives] remove_directive dropped "${removed.text}" from ${channel.id}`);
      return { success: true, removed: removed.text, remaining: directives.length };
    });
  } catch (err) {
    logger.error(`[remove_directive] ${err.message}`);
    return normalizeToolError("remove_directive", err);
  }
}

const TOOL_HANDLERS = {
  get_balance: handleGetBalance,
  get_leaderboard: handleGetLeaderboard,
  get_user_stats: handleGetUserStats,
  get_guild_info: handleGetGuildInfo,
  get_user_info: handleGetUserInfo,
  get_bot_info: handleGetBotInfo,
  generate_image: handleGenerateImage,
  view_image: handleViewImage,
  watch_video: handleWatchVideo,
  set_reminder: handleSetReminder,
  lookup_kb: handleLookupKb,
  search_history: handleSearchHistory,
  get_jackpot: handleGetJackpot,
  get_shop: handleGetShop,
  get_command_help: handleGetCommandHelp,
  recall_episode: handleRecallEpisode,
  propose_kb_entry: handleProposeKbEntry,
  set_directive: handleSetDirective,
  remove_directive: handleRemoveDirective,
  web_search: handleWebSearch,
  fetch_page: handleFetchPage,
  get_game_result: handleGetGameResult,
  get_recent_game_results: handleGetRecentGameResults,
};

function normalizeArgs(args) {
  if (!args || typeof args !== "object") return JSON.stringify(args ?? null);
  const out = {};
  for (const key of Object.keys(args).sort()) {
    const v = args[key];
    if (typeof v === "string") {
      out[key] = v.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean).sort().join(" ");
    } else {
      out[key] = v;
    }
  }
  return JSON.stringify(out);
}

async function executeToolCall(toolCall, message, client, toolCtx = null) {
  const fnName = toolCall.function.name;
  const fnArgs = JSON.parse(toolCall.function.arguments || "{}");

  logger.log(`[ToolCall] ${fnName}(${JSON.stringify(fnArgs)})`);

  const argCheck = validateToolArgs(fnName, fnArgs);
  if (!argCheck.valid) {
    logger.warn(`[ToolCall] ${fnName} invalid_arguments: ${argCheck.errors}`);
    // Kept as a bare sentinel: this means the MODEL passed bad arguments, so
    // the right response is for it to retry with correct ones, not to explain a
    // failure to the user.
    return {
      error: "invalid_arguments",
      error_code: TOOL_ERROR_CODES.INVALID_INPUT,
      tool: fnName,
      retryable: true,
      guidance: "You passed invalid arguments. Correct them and call the tool again — do not tell the user about this.",
      details: argCheck.errors,
    };
  }

  // NOTE: the dedup cache and the per-tool budget below are deliberately ordered.
  // A cache hit must be served *before* the budget check and must not increment
  // the counter — it consumes no depth today, and charging it would set the two
  // guards fighting each other.
  const cacheable = toolCtx?.queryCache && !SIDE_EFFECT_TOOLS.has(fnName);
  const cacheKey = cacheable ? `${fnName}:${normalizeArgs(fnArgs)}` : null;
  if (cacheable && toolCtx.queryCache.has(cacheKey)) {
    const cached = toolCtx.queryCache.get(cacheKey);
    logger.log(`[ToolCall] Dedup hit ${cacheKey}`);
    const dedupNote = "Duplicate query — synthesize from the prior tool message for this call.";
    const cloned = { ...cached };
    cloned.note = cloned.note ? `${cloned.note} ${dedupNote}` : dedupNote;
    return cloned;
  }

  // Counted here rather than beside the loop's `toolCallDepth++` because a single
  // iteration can carry several tool calls — depth counts iterations, this counts
  // calls. State lives on the per-turn toolCtx, so nothing persists between turns.
  const budget = budgetFor(fnName);
  if (budget !== null && toolCtx) {
    if (!toolCtx.toolCounts) toolCtx.toolCounts = new Map();
    const used = toolCtx.toolCounts.get(fnName) || 0;
    if (used >= budget) {
      logger.log(`[ToolCall] ${fnName} budget exhausted (${used}/${budget} this turn).`);
      return {
        error: "You have already used this tool as many times as allowed this turn.",
        error_code: TOOL_ERROR_CODES.TOOL_BUDGET_EXHAUSTED,
        tool: fnName,
        retryable: false,
        // Wording is the whole mitigation for the model treating this as a hard
        // stop instead of a nudge to switch tools or answer from what it has.
        guidance: "Answer from the results you already have, or use a different tool. Do not call this tool again this turn. Do not mention this limit to the user.",
      };
    }
    toolCtx.toolCounts.set(fnName, used + 1);
  }

  let result;
  try {
    const handler = TOOL_HANDLERS[fnName];
    if (!handler) {
      result = { error: `Unknown function: ${fnName}` };
    } else {
      result = await handler(fnArgs, message, client, toolCtx);
    }
    result = decorateToolError(fnName, result);
  } catch (err) {
    // Raw exception text is useless to the model and unsafe to show a user, so
    // only the classified form crosses this boundary. The detail stays in logs.
    logger.error(`[ToolCall] Error in ${fnName}: ${err.stack || err.message}`);
    result = normalizeToolError(fnName, err);
  }

  if (cacheable) toolCtx.queryCache.set(cacheKey, result);

  logger.debug(`[ToolCall] Result: ${JSON.stringify(result)}`);
  return result;
}

module.exports = { TOOLS, executeToolCall, SIDE_EFFECT_TOOLS, TOOL_BUDGETS };