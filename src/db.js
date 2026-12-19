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
  // 3: templates and their versions (MVP item 4). A published version is never changed: the two
  // triggers refuse any UPDATE or DELETE, so an edit can only add the next version.
  `
  CREATE TABLE templates (
    id INTEGER PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'custom',
    language TEXT NOT NULL DEFAULT 'en', active_version INTEGER, archived INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL);
  CREATE TABLE template_versions (
    id INTEGER PRIMARY KEY, template_id INTEGER NOT NULL REFERENCES templates(id), version INTEGER NOT NULL,
    language TEXT NOT NULL, body TEXT NOT NULL, hash TEXT NOT NULL, editor_note TEXT,
    published_by TEXT NOT NULL, published_at TEXT NOT NULL,
    UNIQUE (template_id, version));
  CREATE TRIGGER template_versions_no_update BEFORE UPDATE ON template_versions
    BEGIN SELECT RAISE(ABORT, 'template versions are immutable'); END;
  CREATE TRIGGER template_versions_no_delete BEFORE DELETE ON template_versions
    BEGIN SELECT RAISE(ABORT, 'template versions are immutable'); END;
  `,
  // 4: the audit trail (MVP item 5), append only and hash chained (see src/audit.js). The only
  // change allowed on a row is blanking ip, user_agent and client_salt after the retention period.
  `
  CREATE TABLE events (
    seq INTEGER PRIMARY KEY, type TEXT NOT NULL, at TEXT NOT NULL, signing_id INTEGER, actor TEXT NOT NULL,
    ip TEXT, user_agent TEXT, client_salt TEXT, client_digest TEXT, data TEXT NOT NULL,
    prev_hash TEXT NOT NULL, hash TEXT NOT NULL UNIQUE);
  CREATE INDEX events_signing ON events (signing_id, seq);
  CREATE INDEX events_type ON events (type, seq);
  CREATE TRIGGER events_no_delete BEFORE DELETE ON events
    BEGIN SELECT RAISE(ABORT, 'audit events are append only'); END;
  CREATE TRIGGER events_no_update BEFORE UPDATE ON events
    WHEN NEW.seq IS NOT OLD.seq OR NEW.type IS NOT OLD.type OR NEW.at IS NOT OLD.at
      OR NEW.signing_id IS NOT OLD.signing_id OR NEW.actor IS NOT OLD.actor OR NEW.client_digest IS NOT OLD.client_digest
      OR NEW.data IS NOT OLD.data OR NEW.prev_hash IS NOT OLD.prev_hash OR NEW.hash IS NOT OLD.hash
      OR (NEW.ip IS NOT NULL AND NEW.ip IS NOT OLD.ip)
      OR (NEW.user_agent IS NOT NULL AND NEW.user_agent IS NOT OLD.user_agent)
      OR (NEW.client_salt IS NOT NULL AND NEW.client_salt IS NOT OLD.client_salt)
    BEGIN SELECT RAISE(ABORT, 'audit events are append only'); END;
  `,
  // 5: signings and sealed records (MVP item 6). The link token is stored only as its SHA-256,
  // so a copy of the database cannot be used to sign. A sealed record is never changed: the two
  // triggers refuse any UPDATE or DELETE. Clause marks wait in signing_marks until the record is
  // sealed, and the record keeps a copy of them.
  `
  CREATE TABLE signings (
    id INTEGER PRIMARY KEY, token_hash TEXT UNIQUE, template_id INTEGER NOT NULL REFERENCES templates(id),
    template_slug TEXT NOT NULL, version INTEGER NOT NULL, version_hash TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('draft', 'sent', 'opened', 'completed', 'voided', 'expired')),
    channel TEXT NOT NULL CHECK (channel IN ('link', 'qr', 'kiosk')),
    customer_name TEXT NOT NULL, customer_phone TEXT, customer_email TEXT,
    device_make TEXT, device_model TEXT, device_serial TEXT, ticket_number TEXT,
    staff_values TEXT NOT NULL DEFAULT '{}', created_by TEXT NOT NULL, created_at TEXT NOT NULL,
    sent_at TEXT, expires_at TEXT, opened_at TEXT, visit_id TEXT, consent_at TEXT, consent_hash TEXT,
    completed_at TEXT, record_id TEXT, voided_at TEXT, voided_by TEXT, void_reason TEXT);
  CREATE INDEX signings_status ON signings (status, created_at);
  CREATE INDEX signings_created ON signings (created_at);
  CREATE INDEX signings_ticket ON signings (ticket_number);
  CREATE TABLE signing_marks (
    signing_id INTEGER NOT NULL REFERENCES signings(id), clause_id TEXT NOT NULL, mark TEXT NOT NULL,
    at TEXT NOT NULL, PRIMARY KEY (signing_id, clause_id));
  CREATE TABLE records (
    id TEXT PRIMARY KEY, signing_id INTEGER UNIQUE NOT NULL REFERENCES signings(id),
    verify_code TEXT UNIQUE NOT NULL, body TEXT NOT NULL, hash TEXT NOT NULL, sealed_at TEXT NOT NULL);
  CREATE TRIGGER records_no_update BEFORE UPDATE ON records
    BEGIN SELECT RAISE(ABORT, 'sealed records are immutable'); END;
  CREATE TRIGGER records_no_delete BEFORE DELETE ON records
    BEGIN SELECT RAISE(ABORT, 'sealed records are immutable'); END;
  `,
  // 6: the signings archive (MVP item 7). Search terms for each signing (see src/search.js), read
  // through the primary key so a search never reads the whole table; indexes for the dashboard
  // counts and the template filter; and staff notes. A note is never changed or removed: the two
  // triggers refuse it, and each note is also an audit event that holds the hash of its text.
  `
  CREATE TABLE signing_search (
    term TEXT NOT NULL, signing_id INTEGER NOT NULL REFERENCES signings(id),
    PRIMARY KEY (term, signing_id)) WITHOUT ROWID;
  CREATE INDEX signings_completed ON signings (completed_at);
  CREATE INDEX signings_expires ON signings (status, expires_at);
  CREATE INDEX signings_template ON signings (template_id, id);
  CREATE TABLE signing_notes (
    id INTEGER PRIMARY KEY, signing_id INTEGER NOT NULL REFERENCES signings(id), body TEXT NOT NULL,
    body_hash TEXT NOT NULL, author TEXT NOT NULL, at TEXT NOT NULL);
  CREATE INDEX signing_notes_signing ON signing_notes (signing_id, id);
  CREATE TRIGGER signing_notes_no_update BEFORE UPDATE ON signing_notes
    BEGIN SELECT RAISE(ABORT, 'staff notes cannot be changed'); END;
  CREATE TRIGGER signing_notes_no_delete BEFORE DELETE ON signing_notes
    BEGIN SELECT RAISE(ABORT, 'staff notes cannot be changed'); END;
  `,
  // 7: template drafts (MVP item 8). One working copy per template, saved from the template editor.
  // A draft is staff only: it is never shown to a customer, never hashed and never signed. Publishing
  // turns it into the next immutable version and removes it in the same transaction.
  `
  CREATE TABLE template_drafts (
    template_id INTEGER PRIMARY KEY REFERENCES templates(id), body TEXT NOT NULL,
    language TEXT, editor_note TEXT, saved_by TEXT NOT NULL, saved_at TEXT NOT NULL);
  `,
  // 8: kiosk tablets (MVP item 9). A kiosk signs in with its own token, stored only as a SHA-256,
  // and can be revoked. kiosk_queue says which signing a kiosk should open next. It holds no link
  // token: the kiosk gets a fresh one when it picks the signing up (see src/kiosks.js).
  `
  CREATE TABLE kiosks (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, prefix TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
    created_by TEXT NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT, revoked_at TEXT);
  ALTER TABLE signings ADD COLUMN kiosk_id INTEGER REFERENCES kiosks(id);
  CREATE TABLE kiosk_queue (
    signing_id INTEGER PRIMARY KEY REFERENCES signings(id), kiosk_id INTEGER NOT NULL REFERENCES kiosks(id),
    queued_at TEXT NOT NULL);
  CREATE INDEX kiosk_queue_by_kiosk ON kiosk_queue (kiosk_id, queued_at);
  `,
  // 9: connectors and offline signing (MVP items 12 to 16). webhooks are the shop's own endpoints.
  // outbox holds every outgoing delivery (webhook, email copy, OpenRepairPOS note), written in the
  // same transaction as the event it follows so a crash cannot lose it; delivery_log keeps each try
  // for 30 days (not an audit event). offline_held keeps a kiosk sync that could not be matched to
  // its document, for staff to review: nothing signed offline is dropped.
  `
  CREATE TABLE webhooks (
    id INTEGER PRIMARY KEY, url TEXT NOT NULL, events TEXT NOT NULL, secret TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1, paused_reason TEXT, fail_streak INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT);
  CREATE TABLE outbox (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('webhook', 'email', 'pos')),
    target_id INTEGER, delivery_id TEXT UNIQUE NOT NULL, event TEXT NOT NULL, signing_id INTEGER,
    payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'failed', 'cancelled')),
    tries INTEGER NOT NULL DEFAULT 0, next_at TEXT NOT NULL, last_code INTEGER, last_error TEXT, last_ms INTEGER,
    created_at TEXT NOT NULL, done_at TEXT);
  CREATE INDEX outbox_due ON outbox (state, next_at);
  CREATE INDEX outbox_signing ON outbox (signing_id, id);
  CREATE TABLE delivery_log (
    id INTEGER PRIMARY KEY, outbox_id INTEGER NOT NULL REFERENCES outbox(id), try INTEGER NOT NULL,
    at TEXT NOT NULL, code INTEGER, error TEXT, ms INTEGER);
  CREATE INDEX delivery_log_outbox ON delivery_log (outbox_id, id);
  CREATE INDEX delivery_log_at ON delivery_log (at);
  ALTER TABLE signings ADD COLUMN offline_sync_id TEXT;
  CREATE UNIQUE INDEX signings_offline_sync ON signings (offline_sync_id);
  CREATE TABLE offline_held (
    id INTEGER PRIMARY KEY, signing_id INTEGER REFERENCES signings(id), sync_id TEXT UNIQUE NOT NULL,
    body TEXT NOT NULL, reason TEXT NOT NULL, received_at TEXT NOT NULL);
  `,
  // 10: two-step sign in for staff (phase 4). totp_pending holds a new secret until its first code
  // is confirmed; totp_last_step stops a code being used twice. Recovery codes are kept as hashes.
  `
  ALTER TABLE users ADD COLUMN totp_secret TEXT;
  ALTER TABLE users ADD COLUMN totp_pending TEXT;
  ALTER TABLE users ADD COLUMN totp_last_step INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE users ADD COLUMN totp_enabled_at TEXT;
  CREATE TABLE recovery_codes (
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), code_hash TEXT NOT NULL, used_at TEXT);
  CREATE INDEX recovery_codes_user ON recovery_codes (user_id);
  `,
  // 11: single sign-on for staff (phase 4). sso_subject is the provider account linked on the first
  // single sign-on (issuer and subject); one provider account belongs to one staff member at most.
  `
  ALTER TABLE users ADD COLUMN sso_subject TEXT;
  ALTER TABLE users ADD COLUMN sso_linked_at TEXT;
  CREATE UNIQUE INDEX users_sso_subject ON users (sso_subject);
  `,
  // 12: device condition record (phase 4). condition is the canonical JSON staff entered; photos are
  // JPEG files kept as base64. Both are locked once the customer agrees to sign on screen.
  `
  ALTER TABLE signings ADD COLUMN condition TEXT;
  CREATE TABLE condition_photos (
    id INTEGER PRIMARY KEY, signing_id INTEGER NOT NULL REFERENCES signings(id), sha256 TEXT NOT NULL,
    type TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, bytes INTEGER NOT NULL,
    data TEXT NOT NULL, added_by TEXT NOT NULL, added_at TEXT NOT NULL);
  CREATE UNIQUE INDEX condition_photos_signing ON condition_photos (signing_id, sha256);
  CREATE TRIGGER condition_photos_no_update BEFORE UPDATE ON condition_photos
    BEGIN SELECT RAISE(ABORT, 'condition photos are locked'); END;
  CREATE TRIGGER condition_photos_locked_delete BEFORE DELETE ON condition_photos
    WHEN (SELECT consent_at FROM signings WHERE id = OLD.signing_id) IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'condition photos are locked'); END;
  CREATE TRIGGER signings_condition_locked BEFORE UPDATE OF condition ON signings
    WHEN OLD.consent_at IS NOT NULL AND (NEW.condition IS NOT OLD.condition)
    BEGIN SELECT RAISE(ABORT, 'condition photos are locked'); END;
  `,
  // 13: waiver validity and re-sign prompts (phase 4). A validity rule per template (see
  // src/validity.js), and an email key and a phone key per signing to find returning customers.
  // The keys are filled here for older signings with the same steps as emailKey() and phoneKey():
  // lower case email; phone without spaces, dashes, brackets, dots, plus signs and slashes, digits
  // only, at least 7, last 9 kept. lower() changes A to Z only, as emailKey() does.
  `
  ALTER TABLE templates ADD COLUMN valid_days INTEGER;
  ALTER TABLE templates ADD COLUMN valid_from TEXT;
  ALTER TABLE templates ADD COLUMN resign_on_new_version INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE signings ADD COLUMN email_key TEXT;
  ALTER TABLE signings ADD COLUMN phone_key TEXT;
  UPDATE signings SET email_key = lower(trim(customer_email)) WHERE customer_email IS NOT NULL AND trim(customer_email) <> '';
  UPDATE signings SET phone_key = substr(replace(replace(replace(replace(replace(replace(replace(customer_phone, ' ', ''), '-', ''), '(', ''), ')', ''), '.', ''), '+', ''), '/', ''), -9)
    WHERE customer_phone IS NOT NULL AND length(replace(replace(replace(replace(replace(replace(replace(customer_phone, ' ', ''), '-', ''), '(', ''), ')', ''), '.', ''), '+', ''), '/', '')) >= 7 AND replace(replace(replace(replace(replace(replace(replace(customer_phone, ' ', ''), '-', ''), '(', ''), ')', ''), '.', ''), '+', ''), '/', '') NOT GLOB '*[^0-9]*';
  CREATE INDEX signings_email_key ON signings (email_key, template_id, completed_at);
  CREATE INDEX signings_phone_key ON signings (phone_key, template_id, completed_at);
  `,
  // 14: other people signing the same document (phase 4, see src/signers.js). cosigners is the
  // canonical JSON list of { role, name } staff entered. It is locked once the customer agrees to
  // sign on screen.
  `
  ALTER TABLE signings ADD COLUMN cosigners TEXT;
  CREATE TRIGGER signings_cosigners_locked BEFORE UPDATE OF cosigners ON signings
    WHEN OLD.consent_at IS NOT NULL AND (NEW.cosigners IS NOT OLD.cosigners)
    BEGIN SELECT RAISE(ABORT, 'other signers are locked'); END;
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
