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

const schemaVersion = () => get('SELECT MAX(id) AS v FROM _migrations')?.v || 0;

module.exports = { setDriver, migrate, all, get, run, tx, schemaVersion, MIGRATIONS };
