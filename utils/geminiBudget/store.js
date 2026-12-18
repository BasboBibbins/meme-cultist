const path = require("path");
const Database = require("better-sqlite3");
const config = require("../../config.js");
const logger = require("../logger");

let _db = null;

function openDb() {
  if (_db) return _db;
  const dbPath = path.resolve(process.cwd(), config.GEMINI_BUDGET_DB_PATH || "db/gemini_budget.sqlite");
  _db = new Database(dbPath);
  _db.pragma("journal_mode = WAL");
  _db.pragma("synchronous = NORMAL");
  _db.pragma("busy_timeout = 5000");
  _db.exec(`
        CREATE TABLE IF NOT EXISTS spend (
            day TEXT NOT NULL,
            category TEXT NOT NULL,
            micros INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (day, category)
        );
        CREATE TABLE IF NOT EXISTS user_usage (
            day TEXT NOT NULL,
            user_id TEXT NOT NULL,
            category TEXT NOT NULL,
            count INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (day, user_id, category)
        );
        CREATE TABLE IF NOT EXISTS state (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
    `);
  logger.log(`[GeminiBudget] Opened ${dbPath} (WAL)`);
  return _db;
}

function daySpend(day, category) {
  return openDb().prepare("SELECT micros FROM spend WHERE day = ? AND category = ?").get(day, category)?.micros ?? 0;
}

function monthSpend(month, category = null) {
  const db = openDb();
  const row = category
    ? db.prepare("SELECT COALESCE(SUM(micros), 0) AS total FROM spend WHERE day LIKE ? AND category = ?").get(`${month}-%`, category)
    : db.prepare("SELECT COALESCE(SUM(micros), 0) AS total FROM spend WHERE day LIKE ?").get(`${month}-%`);
  return row.total;
}

function adjustSpend(day, category, delta) {
  openDb()
    .prepare("INSERT INTO spend (day, category, micros) VALUES (?, ?, MAX(?, 0)) ON CONFLICT(day, category) DO UPDATE SET micros = MAX(micros + ?, 0)")
    .run(day, category, delta, delta);
}

function userCount(day, userId, category) {
  return openDb()
    .prepare("SELECT count FROM user_usage WHERE day = ? AND user_id = ? AND category = ?")
    .get(day, userId, category)?.count ?? 0;
}

function adjustUser(day, userId, category, delta) {
  openDb()
    .prepare("INSERT INTO user_usage (day, user_id, category, count) VALUES (?, ?, ?, MAX(?, 0)) ON CONFLICT(day, user_id, category) DO UPDATE SET count = MAX(count + ?, 0)")
    .run(day, userId, category, delta, delta);
}

function pruneUserUsage(beforeDay) {
  return openDb().prepare("DELETE FROM user_usage WHERE day < ?").run(beforeDay).changes;
}

function getState(key) {
  const row = openDb().prepare("SELECT value FROM state WHERE key = ?").get(key);
  return row ? JSON.parse(row.value) : null;
}

function setState(key, value) {
  openDb()
    .prepare("INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(key, JSON.stringify(value));
}

module.exports = { daySpend, monthSpend, adjustSpend, userCount, adjustUser, pruneUserUsage, getState, setState };
