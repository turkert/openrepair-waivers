// Database layer. The app talks to SQLite through a small driver so the same code runs:
//   on Node.js (self hosting)            src/drivers/node.js     (node:sqlite)
//   on Cloudflare (one click deploy)     src/drivers/durable.js  (Durable Object SQLite)
// A driver provides: all(sql, params), get(sql, params), run(sql, params) returning
// { lastInsertRowid, changes }, exec(sql) for multi statement scripts, and transaction(fn).
let driver = null;
function setDriver(d) { driver = d; }
function need() { if (!driver) throw new Error('Database driver not set'); return driver; }

// SQLite cannot bind undefined or booleans; normalise once here for every driver.
const norm = (p) => p.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));
const all = (sql, ...p) => need().all(sql, norm(p));
const get = (sql, ...p) => need().get(sql, norm(p));
const run = (sql, ...p) => need().run(sql, norm(p));
const tx = (fn) => need().transaction(fn);

// Each migration runs once, in order. Add new ones at the end; never edit old ones.
// There is no supplier table or supplier setting, on purpose (see src/supplier.js).
const MIGRATIONS = [
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT);
  `,
  // 2: staff accounts, API keys and rate limit counters (MVP item 3).
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL COLLATE NOCASE,
    password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'tech' CHECK (role IN ('admin', 'manager', 'tech')),
    active INTEGER NOT NULL DEFAULT 1, session_version INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE api_keys (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, prefix TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
    read_only INTEGER NOT NULL DEFAULT 0, created_by INTEGER REFERENCES users(id),
    created_at TEXT DEFAULT CURRENT_TIMESTAMP, last_used_at TEXT, revoked_at TEXT);
  CREATE TABLE rate_hits (
    bucket TEXT NOT NULL, window_start INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (bucket, window_start));
  `,
];

function migrate() {
  need().exec('CREATE TABLE IF NOT EXISTS _migrations (id INTEGER PRIMARY KEY, applied_at TEXT DEFAULT CURRENT_TIMESTAMP)');
  const done = new Set(all('SELECT id FROM _migrations').map((r) => r.id));
  MIGRATIONS.forEach((sql, i) => {
    const id = i + 1;
    if (done.has(id)) return;
    tx(() => { need().exec(sql); run('INSERT INTO _migrations (id) VALUES (?)', id); });
  });
}

const kvGet = (key) => get('SELECT value FROM kv WHERE key = ?', key)?.value ?? null;
const kvSet = (key, value) => run('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
const settingGet = (key) => get('SELECT value FROM settings WHERE key = ?', key)?.value ?? null;
const settingSet = (key, value) => run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);

const schemaVersion = () => get('SELECT MAX(id) AS v FROM _migrations')?.v || 0;

module.exports = { setDriver, migrate, all, get, run, tx, kvGet, kvSet, settingGet, settingSet, schemaVersion, MIGRATIONS };
