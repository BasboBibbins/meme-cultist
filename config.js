/**
 * Configuration module for meme-cultist Discord bot.
 * Values are read from environment variables first, then fall back to defaults.
 * Copy .env.example to .env and fill in your values.
 */

const config = {
  // Discord application IDs (must be set in .env)
  CLIENT_ID: process.env.CLIENT_ID || "YOUR_CLIENT_ID_HERE",
  GUILD_ID: process.env.GUILD_ID || "YOUR_GUILD_ID_HERE",

  // Role configuration
  DEFAULT_ROLE: "Peasant",
  BANNED_ROLE: process.env.BANNED_ROLE || "YOUR_BANNED_ROLE_ID_HERE",
  OWNER_ID: process.env.OWNER_ID || "YOUR_OWNER_ID_HERE",
  TESTING_ROLE: process.env.TESTING_ROLE || "YOUR_TESTING_ROLE_ID_HERE",

  // Channel IDs
  RULES_CHANNEL_ID: process.env.RULES_CHANNEL_ID || "YOUR_RULES_CHANNEL_ID_HERE",
  WELCOME_CHANNEL_ID: process.env.WELCOME_CHANNEL_ID || "YOUR_WELCOME_CHANNEL_ID_HERE",
  WELCOME_CHANNEL_NAME: "welcome",
  RIP_CHANNEL_ID: process.env.RIP_CHANNEL_ID || "YOUR_RIP_CHANNEL_ID_HERE",
  RIP_CHANNEL_NAME: "rip",
  CHATBOT_CHANNELS: (process.env.CHATBOT_CHANNELS || process.env.CHATBOT_CHANNEL || "YOUR_CHATBOT_CHANNEL_ID_HERE")
    .split(",")
    .map(id => id.trim())
    .filter(Boolean),

  // Admin configuration
  ADMIN_COMMANDS_OWNER_ONLY: true, // true = only OWNER_ID can use admin commands, false = users with 'administrator' permission can use admin commands

  // April Fools configuration
  APRILFOOLS_ROLE: "Fwen",
  APRIL_FOOLS_MODE: false,
  PHANTOM_CHANNEL_CATEGORY: process.env.PHANTOM_CHANNEL_CATEGORY || "YOUR_PHANTOM_CATEGORY_ID_HERE",

  // GitHub configuration
  GITHUB_REPO_OWNER: "basbobibbins",
  GITHUB_REPO_NAME: "meme-cultist",

  // Debug/testing flags
  DEBUG_LOGGING: false,
  TESTING_MODE: false,

  // Chatbot configuration
  CHATBOT_ENABLED: true,
  CHATBOT_LOCAL: false,
  CONVO_MODEL: process.env.CONVO_MODEL || "deepseek-v4-flash",
  PAST_MESSAGES: 15,
  MAX_API_MESSAGES: 45,

  // History window anchoring. A window that slides by one message every turn
  // breaks the prompt cache immediately after the system message, so the oldest
  // message is instead pinned and the window grows until it hits the ceiling —
  // turning a miss every turn into a miss every (MAX - MIN) turns.
  HISTORY_ANCHOR_ENABLED: true,
  HISTORY_MIN_MESSAGES: 15,
  HISTORY_MAX_MESSAGES: 30,
  HISTORY_FETCH_LIMIT: 60,

  // Custom emoji listed in the prompt roster.
  EMOJI_BLOCK_CAP: 25,

  // Replayed side-effect tool results are truncated: an uncapped image or KB
  // payload can dominate the history window.
  TOOL_RESULT_REPLAY_CHARS: 400,
  SUMMARY_INTERVAL: 25,
  FACTS_INTERVAL: 15,
  TOPIC_UPDATE_INTERVAL: 20,
  MAX_FACTS: 25,
  MAX_SUMMARIES: 3,
  FACT_TTL_DAYS: 30, // Days before facts expire (TTL)
  OOC_PREFIX: ">",

  // AI model token limits. CHAT_MAX_PROMPT_TOKENS now covers the tool schema
  // too (~3k tokens), which the estimator previously ignored entirely.
  CHAT_MAX_PROMPT_TOKENS: 10000,
  SUMMARY_MAX_PROMPT_TOKENS: 4000,
  INCLUDE_CHANNEL_FACTS_IN_PROMPT: true,
  INCLUDE_USER_FACTS_IN_PROMPT: true,

  // Event-driven fact extraction
  IMMEDIATE_FACTS_ENABLED: true,
  IMMEDIATE_FACTS_MIN_LENGTH: 10,
  IMMEDIATE_FACTS_DEBOUNCE_MS: 60000,
  MAX_FACTS_IN_PROMPT: 15,
  FACT_CONFIDENCE_THRESHOLD: 2,

  // Standing directives — persistent behavioral rules a channel has asked the
  // bot to follow. Unlike facts these never expire and are never compressed.
  DIRECTIVES_ENABLED: true,
  MAX_DIRECTIVES: 20,
  DIRECTIVE_MAX_LENGTH: 2000,

  // Weight of lexical relevance-to-current-turn in fact selection. The
  // remaining weight is split between reinforcement and recency. Set to 0 to
  // restore purely score-based selection.
  FACT_RELEVANCE_WEIGHT: 0.5,

  // Deterministic knowledge-base pre-flight: lexical (no embedding call) match
  // of each inbound turn against KB titles/tags/content, injected into the
  // prompt so the model does not have to spend a lookup_kb tool call.
  KB_PREFLIGHT_ENABLED: true,
  KB_PREFLIGHT_MIN_SCORE: 0.25,
  KB_PREFLIGHT_MAX_ENTRIES: 2,
  // Display cap on the ambient block only — retrieval and lookup_kb return entries whole.
  KB_PREFLIGHT_CONTENT_CHARS: 800,

  // Threshold for the lexical fallback used by lookup_kb and /kb search when the
  // embedding endpoint is unavailable. Looser than the pre-flight score above:
  // that one gates unprompted injection, this one answers a lookup someone
  // deliberately made, where a weak match beats an error.
  KB_LEXICAL_FALLBACK_MIN_SCORE: 0.10,

  // Total chars of KB content one lookup_kb result set may carry. Entries are
  // never cut; the lowest-ranked ones are dropped once the budget is spent.
  KB_LOOKUP_TOTAL_CHARS: 8000,

  // Per-tool call caps within a single turn, so one retrieval tool cannot spend
  // the whole global depth budget re-phrasing the same question. The table itself
  // lives in utils/openai-tools.js — it is keyed by tool name and only changes
  // when the tools do. Disabling restores purely global depth limiting.
  TOOL_BUDGETS_ENABLED: true,

  // Retry budget for embedding jobs. The queue backs off by 2^attempts seconds,
  // so the default of 3 covers only ~14s — shorter than any real provider
  // outage, which is the one thing these jobs need to survive. 8 attempts spans
  // roughly 8.5 minutes. Embedding is a background enhancement (FTS serves
  // retrieval meanwhile), so a long tail costs nothing a user can feel.
  EMBED_JOB_MAX_ATTEMPTS: 8,

  // Per-channel ring of recent image/link descriptions, kept in memory only so
  // image-only messages (which carry no text and are dropped from history)
  // remain visible on follow-up turns.
  PERCEPTION_CACHE_SIZE: 5,
  PERCEPTION_CACHE_TTL_MS: 3600000,
  PERCEPTION_MAX_IMAGES: 4,
  CHANNEL_IMAGES_MAX: 8,
  CHANNEL_IMAGES_WINDOW_MS: 6 * 60 * 60 * 1000,
  VOICE_MAX_SECONDS: 300,
  VOICE_MAX_BYTES: 5 * 1024 * 1024,
  VIDEO_MAX_SECONDS: 600,

  // Rate limiting
  MENTION_COOLDOWN: parseInt(process.env.MENTION_COOLDOWN || "60", 10),
  IMAGE_GEN_LIMIT: 5,
  IMAGE_GEN_WINDOW: 1800, // seconds (30 minutes)
  MENTION_LIMIT: 3,
  MENTION_WINDOW: 3600, // seconds (1 hour)

  // Chatbot-channel throttle (reply-gated + rolling burst cap).
  // In-flight timeout protects against a handler that threw or a restart
  // mid-turn so a user is never permanently locked out.
  CHAT_INFLIGHT_TIMEOUT_MS: parseInt(process.env.CHAT_INFLIGHT_TIMEOUT_MS || "120000", 10),
  CHAT_BURST_LIMIT: parseInt(process.env.CHAT_BURST_LIMIT || "12", 10),
  CHAT_BURST_WINDOW_MS: parseInt(process.env.CHAT_BURST_WINDOW_MS || "300000", 10),

  // Currency/game settings
  CURRENCY_NAME: "koku",
  // Marginal brackets: each slice of the bank earns only its own rate.
  INTEREST_TIERS: [
    { upTo: 1000000, ratePercent: 1 },
    { upTo: 10000000, ratePercent: 0.5 },
    { upTo: 100000000, ratePercent: 0.1 },
    { upTo: Infinity, ratePercent: 0 },
  ],
  INTEREST_ACTIVE_WINDOW_DAYS: 7,
  BLACKJACK_MAX_HANDS: 4,
  ROULETTE_MIN_BET: 10,
  ROULETTE_MAX_BET: 0, // default 5000
  ROULETTE_HOUSE_EDGE: 2.7,
  ROULETTE_IDLE_TIMEOUT: 120000,
  DUEL_MIN_BET: 50,
  DUEL_COOLDOWN: 300000,
  RACE_MIN_BET: 100,
  RACE_MAX_BET: 0, // default 1000
  RACE_BETTING_TIME: 60000,
  RACE_HOUSE_EDGE: 0.05,
  RACE_ANIMATION_TICKS: 15,
  RACE_TICK_INTERVAL: 1250,
  RACE_COMMENTARY_LAP_INTERVAL: 2,
  RACE_FINAL_COMMENTARY_LAP: 0, // default 0; resolves to lap 12/15
  RACE_PLACE_MULTIPLIER: 0.45,
  RACE_SHOW_MULTIPLIER: 0.28,

  // Shared panel idle timeout (blackjack, poker, slots hub panels)
  PANEL_IDLE_TIMEOUT: 5 * 60 * 1000, // 5 min idle -> session ends

  // Craps settings
  CRAPS_MIN_BET: 10,
  CRAPS_MAX_BET: 0, // 0 = no cap
  CRAPS_ROUND_TIMEOUT: 5 * 60 * 1000, // 5 min idle -> refund + end
  CRAPS_ANIMATION_HOLD_MS: 1100,

  // Slots settings
  SLOTS_MAX_LINES: 5,
  SLOTS_NEAR_MISS_CHANCE: 0.10,
  SLOTS_BONUS_FREE_SPINS: 3,
  SLOTS_BONUS_MULTIPLIER: 2,
  SLOTS_DAILY_COOLDOWN: 8.64e7, // default: 24 hours = 8.64e7
  SLOTS_DAILY_FREE_SPINS: 5,
  SLOTS_DAILY_BET: 400,
  SLOTS_DAILY_LINES: 3,
  SLOTS_FULLSCREEN_CHANCE: 0.00004, // 1 in 25,000 paid spins, default 0.00004
  SLOTS_FULLSCREEN_MULTIPLIER: 500, // payout = bet * lines * multiplier

  // Keno settings. Raising KENO_MAX_BET raises max exposure with it — the top
  // multiplier is 10,000x. Spot ceiling lives in utils/keno.js with the paytable.
  KENO_MIN_BET: 100,
  KENO_MAX_BET: 100000,
  KENO_DEFAULT_QUICK_PICK: 5,

  // Jackpot settings
  JACKPOT_SEED: 1000000,
  JACKPOT_CONTRIBUTION_RATE: 0.02,
  JACKPOT_MIN_BET: 1000,
  JACKPOT_INTEREST_TIERS: [
    { upTo: 5000000, ratePercent: 2 },
    { upTo: 25000000, ratePercent: 0.5 },
    { upTo: Infinity, ratePercent: 0 },
  ],
  // Above this the pot grows from bets alone.
  JACKPOT_INTEREST_CAP: 50000000,

  CLEANUP_INACTIVE_DAYS: 365,
  CLEANUP_ACTIVE_DAYS: 30,
  CLEANUP_JACKPOT_SHARE: 0.25,

  // Claim payouts in koku, inclusive. /help reads these.
  DAILY_MIN: 1000,
  DAILY_MAX: 2000,
  DAILY_STREAK_BONUS_MIN_PER_DAY: 8,
  DAILY_STREAK_BONUS_MAX_PER_DAY: 80,
  WEEKLY_MIN: 5000,
  WEEKLY_MAX: 10000,

  // Cooldown durations in ms. /help reads these, so editing here also fixes the docs.
  DAILY_COOLDOWN: 8.64e7,
  WEEKLY_COOLDOWN: 6.048e8,
  ROB_COOLDOWN: 300000,

  // Trick or Treat treat range in koku, inclusive. Claims reset at midnight UTC.
  TRICK_OR_TREAT_MIN: 1200,
  TRICK_OR_TREAT_MAX: 3200,
  // Bonus added at zero wallet plus bank, fading logarithmically to 0 at the cap.
  TRICK_OR_TREAT_WEALTH_BONUS_MAX: 4800,
  TRICK_OR_TREAT_WEALTH_CAP: 10000000,
  // Share of claims that roll a trick instead of a treat.
  TRICK_OR_TREAT_TRICK_CHANCE: 0.15,
  // Share of wallet plus bank the theft trick takes, wallet first.
  TRICK_OR_TREAT_THEFT_RATE: 0.005,
  TRICK_OR_TREAT_POSSESSED_MS: 3600000,
  // One set is picked per message. Custom emojis use <:name:id> or <a:name:id>, and a set cannot repeat an emoji.
  TRICK_OR_TREAT_POSSESSED_COMBOS: [
    ["🎃", "👻", "💀"],
    ["🇧", "🅾️", "🇴"],
    ["🚽", "🪠"],
    ["🕷️", "🕸️"],
    ["🧛‍♂️", "🩸"],
    ["<:hallomiku:1300605144840540160>"],
  ],
  TRICK_OR_TREAT_TIMEOUT_MS: 300000,
  // Channel ID where impersonation posts. Empty, missing, or unusable falls back to the channel /trickortreat ran in.
  TRICK_OR_TREAT_IMPERSONATION_CHANNEL: process.env.TRICK_OR_TREAT_IMPERSONATION_CHANNEL || "",
  // Dev only: opens /trickortreat outside October and removes its daily cooldown.
  HALLOWEEN_FORCE_ACTIVE: process.env.HALLOWEEN_FORCE_ACTIVE === "true",
  // Dev only: "treat" or a trick id forces that outcome. A forced trick that cannot apply still rerolls.
  TRICK_OR_TREAT_FORCE_OUTCOME: process.env.TRICK_OR_TREAT_FORCE_OUTCOME || "",

  // Transfers at or above this many koku require a button confirmation.
  GIVE_CONFIRM_THRESHOLD: 10000,
  GIVE_CONFIRM_TIMEOUT: 30000,

  // How many past game results /history shows. The store caps any request at 20.
  HISTORY_RESULT_LIMIT: 10,

  // Legacy commands list
  LEGACY_COMMANDS: [
    "help",
    "restart",
    "uptime",
    "leave",
    "np",
    "pause",
    "play",
    "queue",
    "remove",
    "repeat",
    "shuffle",
    "skip",
    "skipall",
    "skipto",
    "volume",
    "8ball",
    "avatar",
    "ayy",
    "choose",
    "darkmaga",
    "fbi",
    "fortnite",
    "meme",
    "memegen",
    "normies",
    "oof",
    "owo",
    "quack",
    "rate",
    "safebooru",
    "slots",
    "smuganimegirl",
    "tts",
    "urban",
    "xp",
    "bobs",
    "hentai",
    "rule34"
  ],

  // Cloudflare Workers AI credentials (used by utils/llm/adapters/cloudflare.js)
  CF_ACCOUNT_ID: process.env.CF_ACCOUNT_ID || "",
  CF_API_KEY: process.env.CF_API_KEY || "",

  // Brave Search API (used by the web_search tool in utils/openai-tools.js)
  BRAVE_API_KEY: process.env.BRAVE_API_KEY || "",
  // Brave bills $5 per 1,000 searches against a $5 monthly credit, so 900 leaves a margin under free.
  WEB_SEARCH_MONTHLY_BUDGET: parseInt(process.env.WEB_SEARCH_MONTHLY_BUDGET || "900", 10),
  // Today's cap is this multiple of an even share of what the month has left.
  WEB_SEARCH_PACING_FACTOR: 2,
  WEB_SEARCH_DAILY_FLOOR: 10,
  WEB_SEARCH_COST_PER_1K: 5,
  WEB_SEARCH_DB_PATH: process.env.WEB_SEARCH_DB_PATH || "db/web_search.sqlite",

  // Gemini is billed against $10 a month in credits; the last dollar is a cushion for estimation error.
  GEMINI_BUDGET_TOTAL_USD: parseFloat(process.env.GEMINI_BUDGET_TOTAL_USD || "9"),
  GEMINI_BUDGET_CAPS_USD: {
    image: 5.00,
    video: 1.00,
    chat: 0.75,
    perception: 1.00,
    voice: 0.50,
    speech: 0.75,
  },
  GEMINI_BUDGET_PACING_FACTOR: 2,
  GEMINI_USER_DAILY_LIMITS: { image: 6, video: 5 },
  GEMINI_BUDGET_DB_PATH: process.env.GEMINI_BUDGET_DB_PATH || "db/gemini_budget.sqlite",
  GEMINI_VISION_MODEL: process.env.GEMINI_VISION_MODEL || "gemini-3.5-flash-lite",
  GEMINI_VOICE_MODEL: process.env.GEMINI_VOICE_MODEL || "gemini-3.5-flash-lite",
  GEMINI_VIDEO_MODEL: process.env.GEMINI_VIDEO_MODEL || "gemini-3.5-flash-lite",
  GEMINI_CHAT_MODEL: process.env.GEMINI_CHAT_MODEL || "gemini-3.5-flash-lite",
  GEMINI_IMAGE_MODEL: process.env.GEMINI_IMAGE_MODEL || "gemini-3.1-flash-lite-image",
  // Gemini rejects inline requests over 20 MB, and base64 adds a third.
  GEMINI_MEDIA_MAX_BYTES: 12 * 1024 * 1024,

  // Path to a Netscape-format cookie jar passed to yt-dlp as --cookies, which is what
  // gets age-restricted YouTube videos to play. A cookie string will not work; yt-dlp
  // wants a file. Empty means no cookies and age-gated tracks fail with a chat message.
  YTDLP_COOKIES: process.env.YTDLP_COOKIES || "",

  // LLM provider layer (utils/llm/)
  LLM_DEFAULT_TIMEOUT_MS: parseInt(process.env.LLM_DEFAULT_TIMEOUT_MS || "60000", 10),
  LLM_MAX_RETRIES: parseInt(process.env.LLM_MAX_RETRIES || "3", 10),

  // Gemini answers chat only while DeepSeek is down. FORCE sends every reply to Gemini, for testing.
  CHAT_FALLBACK_ENABLED: true,
  CHAT_FALLBACK_FORCE: /^(1|true|yes|on)$/i.test(process.env.CHAT_FALLBACK_FORCE || ""),
  CHAT_FALLBACK_COOLDOWN_MS: 300000,

  // Provider health ring. Disabling makes record() a no-op and
  // isDegraded() always false, so every consumer falls back to prior behaviour.
  PROVIDER_HEALTH_ENABLED: true,
  PROVIDER_HEALTH_PROBE_ENABLED: true, // the periodic synthetic ping only
  PROVIDER_HEALTH_RING_SIZE: 50,
  // Below this many samples a provider is never reported degraded — two failures
  // on a cold ring must not trip anything.
  PROVIDER_HEALTH_MIN_SAMPLES: 10,
  PROVIDER_DEGRADED_ERROR_RATE: 0.25,
  PROVIDER_DEGRADED_P95_MS: 15000,
  PROVIDER_PROBE_INTERVAL_MIN: 5,

  // Embedding circuit breaker. Thresholds are inherited from the health
  // ring above rather than duplicated. Disabling pins the breaker CLOSED, which
  // is exactly the pre-breaker behaviour.
  EMBED_BREAKER_ENABLED: true,
  EMBED_BREAKER_COOLDOWN_MIN: 10, // OPEN → HALF_OPEN
  EMBED_BREAKER_DRAIN_RATE_PER_SEC: 1, // replay rate for deferred jobs on close
  // Per-chunk inactivity watchdog for streaming completions. Lower than the
  // overall LLM timeout because once chunks are flowing, a 30s gap is already
  // pathological.
  LLM_STREAM_IDLE_TIMEOUT_MS: parseInt(process.env.LLM_STREAM_IDLE_TIMEOUT_MS || "30000", 10),

  // Durable job queue (utils/jobs/)
  JOB_TICK_MS: parseInt(process.env.JOB_TICK_MS || "2000", 10),
  JOB_BATCH_SIZE: parseInt(process.env.JOB_BATCH_SIZE || "5", 10),
  JOB_DB_PATH: process.env.JOB_DB_PATH || "db/jobs.sqlite",

  // Persistent personas (utils/personas/)
  PERSONA_DB_PATH: process.env.PERSONA_DB_PATH || "db/personas.sqlite",

  // Self-serve roles (utils/selfRoles/)
  SELF_ROLES_DB_PATH: process.env.SELF_ROLES_DB_PATH || "db/self_roles.sqlite",
  ROLES_MODAL_TIMEOUT_MS: parseInt(process.env.ROLES_MODAL_TIMEOUT_MS || "600000", 10),

  // Nightly archive prune by age and by per-channel row count; 0 disables either, and both default off so search sees all history.
  ARCHIVE_RETENTION_DAYS: parseInt(process.env.ARCHIVE_RETENTION_DAYS || "0", 10),
  ARCHIVE_MAX_ROWS_PER_CHANNEL: parseInt(process.env.ARCHIVE_MAX_ROWS_PER_CHANNEL || "0", 10),
  // Compaction deletes the archive rows it summarizes into episodes, so it stays off unless deliberately enabled.
  ARCHIVE_COMPACTION_ENABLED: /^(1|true|yes|on)$/i.test(process.env.ARCHIVE_COMPACTION_ENABLED || ""),
  // Minimum archived chunks per channel before the 6h compaction job converts
  // the oldest SUMMARY_INTERVAL-sized window into an episode entry.
  ARCHIVE_COMPACTION_THRESHOLD: parseInt(process.env.ARCHIVE_COMPACTION_THRESHOLD || "100", 10),
  // History backfill fetches this many 100-message pages per job, then requeues itself after the delay.
  ARCHIVE_BACKFILL_PAGES_PER_RUN: 20,
  ARCHIVE_BACKFILL_DELAY_MS: 2000,
  // Minimum cosine similarity an episode must clear in recall_episode's semantic
  // fallback (the branch taken when FTS finds no keyword match). Without a floor
  // the closest-ranked episodes are always returned, so unrelated queries surface
  // irrelevant episodes instead of an empty "no record" result. Measured noise
  // sits ~0.51 and genuine matches ~0.58, so 0.55 separates them.
  EPISODE_RECALL_MIN_SCORE: parseFloat(process.env.EPISODE_RECALL_MIN_SCORE || "0.55"),
  // Unrelated message pairs score a median 0.57 and a p99 of 0.72 on bge-base, so the floor sits near that p99.
  HISTORY_SEMANTIC_MIN_SCORE: parseFloat(process.env.HISTORY_SEMANTIC_MIN_SCORE || "0.70"),
  // The bot writes half the archive at 6x user length, so its own rows would otherwise crowd out users.
  HISTORY_SELF_WEIGHT: 0.5,
  // Silence longer than this starts a new conversation when search_history summarizes a time range.
  HISTORY_CONVERSATION_GAP_HOURS: 6,
  // Searches channels outside the archive through Discord's own search, limited to what everyone in the room can read.
  SERVER_SEARCH_ENABLED: !/^(0|false|no|off)$/i.test(process.env.SERVER_SEARCH_ENABLED || ""),
  // Word counts read this many messages, 25 per request, and estimate past that.
  SERVER_SEARCH_COUNT_MAX: 125,
  // Measured: Discord allows about 2 searches per 5 seconds per server, which its rate limit headers do not show.
  SERVER_SEARCH_SPACING_MS: 2600,
  // Unembedded archive backlog drains this many rows per job, one job per interval.
  ARCHIVE_EMBED_DRAIN_BATCH: 100,
  ARCHIVE_EMBED_DRAIN_INTERVAL_MS: 900000,

  // Polish-milestone toggles
  LOW_BUDGET_MODE: /^(1|true|yes|on)$/i.test(process.env.LOW_BUDGET_MODE || ""),
  CRITIQUE_ENABLED: !/^(0|false|no|off)$/i.test(process.env.CRITIQUE_ENABLED || ""),
  // A temperature-0 schema check: a reasoning model only buys its own cache namespace.
  CRITIQUE_MODEL: process.env.CRITIQUE_MODEL || process.env.CONVO_MODEL || "deepseek-v4-flash",
  BOOKMARK_EMOJI: process.env.BOOKMARK_EMOJI || "📌",
  STREAMING_ENABLED: /^(1|true|yes|on)$/i.test(process.env.STREAMING_ENABLED || ""),

  // Reminders
  REMINDER_MAX_ACTIVE_PER_USER: parseInt(process.env.REMINDER_MAX_ACTIVE_PER_USER || "10", 10),
  REMINDER_DM_FALLBACK: /^(1|true|yes|on)$/i.test(process.env.REMINDER_DM_FALLBACK || "1"),
  REMINDER_MAX_GROUP_SIZE: parseInt(process.env.REMINDER_MAX_GROUP_SIZE || "25", 10),
};

module.exports = config;
