// The audit trail (MVP item 5). Every step is one row in events, numbered 1, 2, 3 with no gaps and
// chained by hash, so a changed, removed or reordered row is found by walking the chain.
//
//   hash = SHA-256( prev_hash + canonical JSON of { seq, type, at, signing_id, actor, client, data } )
//
// prev_hash of event 1 is 64 zeros. client is a salted SHA-256 of the IP address and user agent,
// not the raw values: those sit in their own columns so the shop can blank them after its retention
// period (privacy.trimmed) and the chain still verifies. Blanking also removes the salt, so the
// digest left behind cannot be used to guess the address.
//
// The Durable Object runs one request at a time and node:sqlite is synchronous, so the order is
// exact. Two triggers refuse any change to a row other than blanking those three columns, and any
// delete. The shop owns its database, so the chain proves a record was not changed by accident or
// by a casual edit; it is not a qualified or certified signature (see docs/AUDIT.md).
const { all, get, run, tx, kvGet, kvSet } = require('./db');
const { canonical, sha256 } = require('./canonical');
const { AppError } = require('./errors');
const { now } = require('./clock');
const random = require('./random');

const GENESIS = '0'.repeat(64);

// The one list of event types. A test fails when code writes a type outside it.
const TYPES = Object.freeze([
  'template.published', 'signing.created', 'signing.sent', 'document.opened', 'consent.shown',
  'consent.accepted', 'consent.declined', 'document.shown', 'clause.marked', 'signature.captured',
  'record.sealed', 'copy.sent', 'copy.downloaded', 'offline.synced', 'signing.voided', 'signing.expired',
  'pos.attached', 'privacy.trimmed', 'export.created', 'import.completed', 'note.added',
  // Staff and key changes, added 2026-11-29. Their data never holds a name, email or password.
  'user.created', 'user.updated', 'apikey.created', 'apikey.revoked',
  // Kiosk tablets, added 2026-12-03 (MVP item 9).
  'kiosk.added', 'kiosk.revoked',
  // Two-step sign in for staff, added 2026-12-11 (phase 4). Data holds the user id only.
  'user.two_factor_on', 'user.two_factor_off', 'user.recovery_code_used', 'user.recovery_codes_made',
  // Single sign-on for staff, added 2026-12-12 (phase 4). Data holds the user id only.
  'user.sso_linked', 'user.sso_unlinked',
  // Device condition record, added 2026-12-13 (phase 4). Data holds choices, counts and hashes,
  // never the staff notes or a photo.
  'condition.recorded', 'photo.added', 'photo.removed',
  // Waiver validity rule per template, added 2026-12-16 (phase 4). Data holds the slug and the rule.
  'template.validity_set',
]);

const LIMIT_UA = 400;
const LIMIT_IP = 64;

// Who did it: a staff user, an API key, the customer or the app itself.
function actorOf(user) {
  if (!user) return 'system';
  if (user === 'customer') return 'customer';
  if (user.api_key_id) return `key:${user.api_key_id}`;
  if (user.id) return `user:${user.id}`;
  return 'system';
}

const clientDigest = (salt, ip, ua) => sha256(salt + canonical({ ip, user_agent: ua }));

// The object that is hashed for one event row.
function rowDocument(r) {
  return {
    seq: r.seq, type: r.type, at: r.at, signing_id: r.signing_id ?? null, actor: r.actor,
    client: r.client_digest ?? null, data: typeof r.data === 'string' ? JSON.parse(r.data) : r.data,
  };
}
const rowHash = (prev, r) => sha256(prev + canonical(rowDocument(r)));

const iso = () => new Date(now()).toISOString();

// Append one event. who: a user object from the API (with ip and user_agent), 'customer', or null
// for the app itself. Runs inside the caller's transaction when there is one.
function append(type, { who = null, signing_id = null, data = {}, ip, user_agent } = {}) {
  if (!TYPES.includes(type)) throw new Error(`Unknown audit event type ${type}`);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Audit event data must be an object');
  const addr = String((ip ?? who?.ip) || '').slice(0, LIMIT_IP) || null;
  const ua = String((user_agent ?? who?.user_agent) || '').slice(0, LIMIT_UA) || null;
  return tx(() => {
    const last = get('SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1');
    const row = {
      seq: (last?.seq || 0) + 1, type, at: iso(), signing_id: signing_id === null ? null : Number(signing_id),
      actor: actorOf(who), data: canonical(data), client_salt: null, client_digest: null,
    };
    if (addr || ua) { row.client_salt = random.hex(16); row.client_digest = clientDigest(row.client_salt, addr, ua); }
    const prev = last?.hash || GENESIS;
    const hash = rowHash(prev, row);
    run(`INSERT INTO events (seq, type, at, signing_id, actor, ip, user_agent, client_salt, client_digest, data, prev_hash, hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.seq, type, row.at, row.signing_id, row.actor, addr, ua, row.client_salt, row.client_digest, row.data, prev, hash);
    kvSet('audit_head', `${row.seq}:${hash}`);
    return { seq: row.seq, hash, at: row.at };
  });
}

const PAGE = 500;

// Walk the chain from the start, or from a later seq (the walk then trusts the row before it).
// Returns { ok, length, head, checked, first_bad, problem }.
function verify({ from = 1 } = {}) {
  const head = kvGet('audit_head');
  const length = get('SELECT COUNT(*) AS n FROM events').n;
  let expect = Math.max(1, Math.floor(Number(from)) || 1);
  let prev = GENESIS;
  let checked = 0;
  const bad = (seq, problem) => ({ ok: false, length, head: head ? head.split(':')[1] : null, checked, first_bad: seq, problem });
  if (expect > 1) {
    const r = get('SELECT hash FROM events WHERE seq = ?', expect - 1);
    if (!r) return bad(expect - 1, 'missing');
    prev = r.hash;
  }
  for (;;) {
    const rows = all('SELECT * FROM events WHERE seq >= ? ORDER BY seq LIMIT ?', expect, PAGE);
    if (!rows.length) break;
    for (const r of rows) {
      if (r.seq !== expect) return bad(expect, 'missing');
      if (!TYPES.includes(r.type)) return bad(r.seq, 'unknown type');
      if (r.prev_hash !== prev) return bad(r.seq, 'broken link');
      let h;
      try { h = rowHash(prev, r); } catch { return bad(r.seq, 'unreadable'); }
      if (h !== r.hash) return bad(r.seq, 'changed');
      if (r.client_salt ? clientDigest(r.client_salt, r.ip, r.user_agent) !== r.client_digest : (r.ip || r.user_agent)) return bad(r.seq, 'client details changed');
      prev = r.hash; expect++; checked++;
    }
  }
  const last = expect - 1;
  if (last === 0 && !head) return { ok: true, length: 0, head: null, checked: 0, first_bad: null, problem: null };
  // The stored head catches rows removed from the end, which a walk alone cannot see.
  if (head !== `${last}:${prev}`) return bad(last + 1, 'head mismatch');
  if (length !== last) return bad(last + 1, 'missing');
  return { ok: true, length, head: prev, checked, first_bad: null, problem: null };
}

// Cheap check for /health: walks only what is new since the last good walk in this process, and
// always compares the stored head. The full walk is GET /api/events/verify.
let checkpoint = 0;
let checkpointHash = null;
function quickCheck() {
  if (checkpoint && get('SELECT hash FROM events WHERE seq = ?', checkpoint)?.hash !== checkpointHash) checkpoint = 0;
  const res = verify({ from: checkpoint + 1 });
  if (res.ok && res.length) { checkpoint = res.length; checkpointHash = res.head; }
  return res;
}
function forgetCheckpoint() { checkpoint = 0; checkpointHash = null; }

function list({ signing_id, type, after, limit } = {}) {
  const where = []; const vals = [];
  if (signing_id !== undefined && signing_id !== '') { where.push('signing_id = ?'); vals.push(Number(signing_id)); }
  if (type) {
    if (!TYPES.includes(type)) throw new AppError('Unknown event type');
    where.push('type = ?'); vals.push(type);
  }
  if (after !== undefined && after !== '') { where.push('seq > ?'); vals.push(Number(after) || 0); }
  const n = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const rows = all(`SELECT seq, type, at, signing_id, actor, ip, user_agent, client_digest, data, prev_hash, hash FROM events
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY seq LIMIT ?`, ...vals, n);
  return { events: rows.map((r) => ({ ...r, data: JSON.parse(r.data) })), next_after: rows.length === n ? rows[rows.length - 1].seq : null };
}

// Blank IP address, user agent and salt on every event before the given time, then record that.
// This is the only change the triggers allow on an event row.
function trimClientDetails(before, who = null) {
  const t = new Date(String(before || ''));
  if (!before || Number.isNaN(t.getTime())) throw new AppError('before must be a date, such as 2026-01-31');
  const cut = t.toISOString();
  if (cut > iso()) throw new AppError('before cannot be in the future');
  return tx(() => {
    const r = run('UPDATE events SET ip = NULL, user_agent = NULL, client_salt = NULL WHERE at < ? AND (ip IS NOT NULL OR user_agent IS NOT NULL OR client_salt IS NOT NULL)', cut);
    const ev = append('privacy.trimmed', { who, data: { before: cut, events: r.changes } });
    return { trimmed: r.changes, event: ev.seq };
  });
}

module.exports = { TYPES, GENESIS, append, verify, quickCheck, forgetCheckpoint, list, trimClientDetails, actorOf, rowDocument, clientDigest };
