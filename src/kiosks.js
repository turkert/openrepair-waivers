// Kiosk tablets (MVP item 9).
//
// A manager starts kiosk mode on a shop tablet from the staff app. The tablet gets its own kiosk
// token (orwk_ and 32 characters), shown once and kept in that browser; the database keeps only
// its SHA-256. Starting kiosk mode signs the staff member out of that browser, so the tablet holds
// no staff session. The kiosk shows a welcome screen and asks the app every few seconds whether a
// signing is waiting for it.
//
// Staff send a signing to a kiosk from the counter. kiosk_queue holds only the signing id and the
// kiosk id. When the kiosk picks the signing up, it gets a fresh link token and the old one stops
// working, so no usable link token is ever stored, and a link copied earlier cannot be used on a
// second device at the same time. Kiosk requests return no customer data at all: the customer's
// details are shown only by the sign page, for the one signing in progress.
//
// Leaving kiosk mode needs a staff sign in on the tablet. It revokes that kiosk token and signs the
// staff member in again. A manager can also revoke a lost or stolen tablet from the staff app.
const crypto = require('node:crypto');
const { all, get, run, tx, settingGet } = require('./db');
const { AppError } = require('./errors');
const { now } = require('./clock');
const random = require('./random');
const audit = require('./audit');
const limits = require('./limits');

const TOKEN_PREFIX = 'orwk_';
const TOKEN_RE = /^orwk_[A-Za-z0-9_-]{32}$/;
const NAME_MAX = 60;
const SEEN_EVERY_MS = 60e3;
// How often the idle screen asks for the next signing, and how long a kiosk sign page may sit
// untouched before the tablet goes back to the welcome screen. Both are told to the kiosk page.
const POLL_MS = 5000;
const IDLE_RETURN_MS = 5 * 60e3;

const WORDING = Object.freeze({
  idle: 'Welcome to {{shop.name}}. A member of staff will start your document.',
  leave_button: 'Staff: sign in to leave kiosk mode.',
  leave_title: 'Leave kiosk mode',
  leave_body: 'Sign in with your staff account. This tablet stops being a kiosk and its kiosk key no longer works.',
  revoked: 'This tablet is no longer a kiosk. A member of staff can start kiosk mode again from the staff app.',
  offline: 'No internet right now. Documents sent to this tablet will show when the connection is back.',
});

const iso = (t = now()) => new Date(t).toISOString();
const hashOf = (token) => crypto.createHash('sha256').update(`kiosk-token:${token}`).digest('hex');

function cleanName(value) {
  const t = String(value ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!t) throw new AppError('Give the tablet a name, for example Front counter');
  if (t.length > NAME_MAX) throw new AppError(`The tablet name is longer than ${NAME_MAX} characters`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(t)) throw new AppError('The tablet name holds a control character');
  return t;
}

const kioskOut = (k) => ({
  id: k.id, name: k.name, prefix: k.prefix, created_at: k.created_at, last_seen_at: k.last_seen_at,
  revoked_at: k.revoked_at, active: !k.revoked_at,
});

// ---------- staff side

function createKiosk(body, who) {
  const name = cleanName(body.name);
  const token = TOKEN_PREFIX + random.bytes(24).toString('base64url');
  return tx(() => {
    const r = run('INSERT INTO kiosks (name, prefix, token_hash, created_by, created_at) VALUES (?, ?, ?, ?, ?)',
      name, token.slice(0, 9), hashOf(token), audit.actorOf(who), iso());
    const id = Number(r.lastInsertRowid);
    audit.append('kiosk.added', { who, data: { kiosk_id: id } });
    return { kiosk: kioskOut(get('SELECT * FROM kiosks WHERE id = ?', id)), token };
  });
}

function listKiosks() {
  return { kiosks: all('SELECT * FROM kiosks ORDER BY revoked_at IS NOT NULL, name, id LIMIT 200').map(kioskOut) };
}

function findKiosk(id) {
  const k = get('SELECT * FROM kiosks WHERE id = ?', Number(id));
  if (!k) throw new AppError('Kiosk not found', 404);
  return k;
}

function revokeInternal(k, who, how) {
  const r = run('UPDATE kiosks SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', iso(), k.id);
  if (!r.changes) return false;
  run('DELETE FROM kiosk_queue WHERE kiosk_id = ?', k.id);
  audit.append('kiosk.revoked', { who, data: { kiosk_id: k.id, how } });
  return true;
}

function revokeKiosk(id, who) {
  return tx(() => {
    const k = findKiosk(id);
    revokeInternal(k, who, 'staff');
    return { kiosk: kioskOut(findKiosk(id)) };
  });
}

// An active kiosk to send a signing to, for src/signings.js.
function activeKiosk(id) {
  if (id === undefined || id === null || id === '') return null;
  if (!/^\d+$/.test(String(id))) throw new AppError('kiosk must be the id of a kiosk');
  const k = get('SELECT * FROM kiosks WHERE id = ?', Number(id));
  if (!k) throw new AppError('Kiosk not found', 404);
  if (k.revoked_at) throw new AppError(`The kiosk "${k.name}" has been revoked. Pick another tablet.`, 409);
  return k;
}

// Put a signing in a kiosk's queue. One queue row per signing: sending it again moves it.
function queue(signingId, kioskId) {
  run(`INSERT INTO kiosk_queue (signing_id, kiosk_id, queued_at) VALUES (?, ?, ?)
       ON CONFLICT(signing_id) DO UPDATE SET kiosk_id = excluded.kiosk_id, queued_at = excluded.queued_at`, signingId, kioskId, iso());
  run('UPDATE signings SET kiosk_id = ? WHERE id = ?', kioskId, signingId);
}

const kioskNames = () => Object.fromEntries(all('SELECT id, name FROM kiosks').map((k) => [k.id, k.name]));

// ---------- kiosk side (Authorization: Kiosk orwk_...)

function check(token, ip) {
  limits.hit('kiosk_ip', ip || 'unknown');
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  const k = get('SELECT * FROM kiosks WHERE token_hash = ?', hashOf(token));
  if (!k || k.revoked_at) return null;
  limits.hit('kiosk_token', String(k.id));
  const t = now();
  if (!k.last_seen_at || Date.parse(k.last_seen_at) < t - SEEN_EVERY_MS) run('UPDATE kiosks SET last_seen_at = ? WHERE id = ?', iso(t), k.id);
  return k;
}

const shopName = () => settingGet('shop_name') || 'the shop';

function me(k) {
  return {
    kiosk: { id: k.id, name: k.name }, shop_name: shopName(), poll_ms: POLL_MS, idle_return_ms: IDLE_RETURN_MS,
    wording: { ...WORDING, idle: WORDING.idle.replace('{{shop.name}}', shopName()) },
  };
}

// The next signing for this kiosk, as a fresh link token. Signings that can no longer be signed
// are dropped from the queue on the way. tokenFor is passed in by src/signings.js.
function next(k, renew) {
  return tx(() => {
    for (let i = 0; i < 50; i++) { // each pass removes one queue row, so this always ends
      const q = get('SELECT signing_id FROM kiosk_queue WHERE kiosk_id = ? ORDER BY queued_at, signing_id LIMIT 1', k.id);
      if (!q) return { token: null };
      run('DELETE FROM kiosk_queue WHERE signing_id = ?', q.signing_id);
      const out = renew(q.signing_id);
      if (out) return { token: out.token, expires_at: out.expires_at };
    }
    return { token: null };
  });
}

// Leave kiosk mode: a staff sign in on the tablet. Wrong details count towards the login limits.
function leave(k, user, who) {
  return tx(() => {
    revokeInternal(k, who, 'left');
    return { ok: true, user };
  });
}

module.exports = {
  TOKEN_PREFIX, WORDING, POLL_MS, IDLE_RETURN_MS, createKiosk, listKiosks, revokeKiosk, activeKiosk, queue, kioskNames,
  check, me, next, leave, hashOf,
};
