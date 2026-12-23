// Two-step sign in for staff (phase 4): a time based one time code (TOTP, RFC 6238) from any
// authenticator app, plus ten single use recovery codes. Uses only node:crypto, so it runs on
// Node.js and on Cloudflare. Nothing leaves the shop's own database.
//
// Flow: POST /login with email and password. A user with two-step sign in on gets no session yet,
// only a short sign in ticket (5 minutes, signed, tied to the user's session version). POST
// /login/two-factor with the ticket and a 6 digit code, or one recovery code, gives the session.
// A code is good for one 30 second step either side of now, and never twice (last used step kept).
//
// An admin can require two-step sign in for every staff member (setting require_two_factor). A
// staff member without it can then only reach their own account page until they turn it on.
// API keys are not staff sign ins and are not affected.
const crypto = require('node:crypto');
const { all, get, run, tx, settingGet } = require('./db');
const { AppError } = require('./errors');
const { now } = require('./clock');
const limits = require('./limits');
const audit = require('./audit');

const STEP_MS = 30e3;
const DIGITS = 6;
const WINDOW = 1; // steps either side of now
const TICKET_MS = 5 * 60e3;
const RECOVERY_COUNT = 10;
const ISSUER = 'OpenRepair Waivers';

// ---------- base32 (RFC 4648, no padding), the form authenticator apps take

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Encode(buf) {
  let bits = 0; let value = 0; let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function base32Decode(text) {
  const clean = String(text).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0; let value = 0; const out = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('Not base32');
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

// ---------- HOTP and TOTP

function hotp(key, counter, digits = DIGITS, algo = 'sha1') {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac(algo, key).update(msg).digest();
  const off = mac[mac.length - 1] & 15;
  const n = ((mac[off] & 127) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  return String(n % 10 ** digits).padStart(digits, '0');
}
const stepAt = (ms) => Math.floor(ms / STEP_MS);
const totp = (key, ms, digits = DIGITS, algo = 'sha1') => hotp(key, stepAt(ms), digits, algo);

// The step a code matches, or 0. Steps at or before lastStep are refused (no reuse).
function matchStep(secretB32, code, lastStep = 0) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return 0;
  const key = base32Decode(secretB32);
  const t = stepAt(now());
  let hit = 0;
  for (let s = t - WINDOW; s <= t + WINDOW; s++) {
    const want = Buffer.from(hotp(key, s));
    if (crypto.timingSafeEqual(want, Buffer.from(c)) && s > lastStep) hit = s;
  }
  return hit;
}

// ---------- recovery codes: 10 characters in two groups, such as k7qm2-x9fpa, stored as a hash

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const normRecovery = (c) => String(c || '').toLowerCase().replace(/[^a-z2-7]/g, '');
function makeRecoveryCodes() {
  return Array.from({ length: RECOVERY_COUNT }, () => {
    const s = base32Encode(crypto.randomBytes(7)).toLowerCase().slice(0, 10);
    return `${s.slice(0, 5)}-${s.slice(5)}`;
  });
}
function saveRecoveryCodes(userId, codes) {
  run('DELETE FROM recovery_codes WHERE user_id = ?', userId);
  for (const c of codes) run('INSERT INTO recovery_codes (user_id, code_hash) VALUES (?, ?)', userId, sha(normRecovery(c)));
}
function useRecoveryCode(userId, code) {
  const n = normRecovery(code);
  if (n.length !== 10) return false;
  const r = get('SELECT id FROM recovery_codes WHERE user_id = ? AND code_hash = ? AND used_at IS NULL', userId, sha(n));
  if (!r) return false;
  run('UPDATE recovery_codes SET used_at = ? WHERE id = ?', new Date(now()).toISOString(), r.id);
  return true;
}
const recoveryLeft = (userId) => get('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ? AND used_at IS NULL', userId).n;

// ---------- checking a code for a user with two-step sign in on

// code: 6 digits, or a recovery code. Returns 'code' or 'recovery', or throws. Counts failures
// per user, so the 6 digit space cannot be walked through.
function checkSecondStep(user, code, who) {
  limits.check('two_factor_user', String(user.id));
  const u = get('SELECT id, totp_secret, totp_last_step FROM users WHERE id = ?', user.id);
  if (!u || !u.totp_secret) throw new AppError('Two-step sign in is not on for this account', 400);
  const step = matchStep(u.totp_secret, code, u.totp_last_step);
  if (step) {
    run('UPDATE users SET totp_last_step = ? WHERE id = ?', step, u.id);
    limits.clear('two_factor_user', String(u.id));
    return 'code';
  }
  if (useRecoveryCode(u.id, code)) {
    audit.append('user.recovery_code_used', { who, data: { user_id: u.id, left: recoveryLeft(u.id) } });
    limits.clear('two_factor_user', String(u.id));
    return 'recovery';
  }
  limits.add('two_factor_user', String(u.id));
  throw new AppError('That code did not work. Check the time on your phone and try the newest code.', 401);
}

// ---------- the sign in ticket between the two steps

let signer = null; // set by auth.js, which holds the session secret
const setSigner = (fn) => { signer = fn; };
function makeTicket(userId) {
  const v = get('SELECT session_version FROM users WHERE id = ?', userId).session_version;
  const payload = `2fa.${userId}.${v}.${now() + TICKET_MS}`;
  return `${payload}.${signer(payload)}`;
}
function readTicket(ticket) {
  const parts = String(ticket || '').split('.');
  if (parts.length !== 5 || parts[0] !== '2fa') return null;
  const good = Buffer.from(signer(parts.slice(0, 4).join('.')));
  const given = Buffer.from(parts[4]);
  if (good.length !== given.length || !crypto.timingSafeEqual(good, given)) return null;
  if (!(Number(parts[3]) > now())) return null;
  const u = get('SELECT * FROM users WHERE id = ? AND active = 1', Number(parts[1]));
  if (!u || u.session_version !== Number(parts[2]) || !u.totp_secret) return null;
  return u;
}

// ---------- turning it on and off

const isOn = (userId) => !!get('SELECT totp_secret FROM users WHERE id = ?', userId)?.totp_secret;
const required = () => settingGet('require_two_factor') === '1';

// API keys have no staff account, so the account routes answer them plainly.
const staffOnly = (user) => { if (!user.id) throw new AppError('Only staff accounts can use two-step sign in', 400); };

function status(user) {
  staffOnly(user);
  const u = get('SELECT totp_secret, totp_enabled_at FROM users WHERE id = ?', user.id);
  return { enabled: !!u.totp_secret, enabled_at: u.totp_enabled_at || null, recovery_codes_left: u.totp_secret ? recoveryLeft(user.id) : 0, required: required() };
}

// Step 1: a new secret, kept as pending until a code from it is confirmed.
function start(user) {
  staffOnly(user);
  const u = get('SELECT email, totp_secret FROM users WHERE id = ?', user.id);
  if (u.totp_secret) throw new AppError('Two-step sign in is already on. Turn it off first to move it to a new phone.', 409);
  const secret = base32Encode(crypto.randomBytes(20));
  run('UPDATE users SET totp_pending = ? WHERE id = ?', secret, user.id);
  const shop = (settingGet('shop_name') || '').replace(/[:]/g, ' ').replace(/\s+/g, ' ').trim();
  const issuer = shop ? `${shop} (${ISSUER})` : ISSUER;
  const label = encodeURIComponent(`${issuer}:${u.email}`);
  const uri = `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_MS / 1000}`;
  return { secret, otpauth_uri: uri, digits: DIGITS, period: STEP_MS / 1000 };
}

// Step 2: the first code proves the app has the secret. Returns the recovery codes, shown once.
// Every other session of this user ends; the route signs this browser in again.
function confirm(user, code, who) {
  staffOnly(user);
  limits.check('two_factor_user', String(user.id));
  const u = get('SELECT totp_pending, totp_secret FROM users WHERE id = ?', user.id);
  if (u.totp_secret) throw new AppError('Two-step sign in is already on', 409);
  if (!u.totp_pending) throw new AppError('Start again: no setup is waiting', 400);
  const step = matchStep(u.totp_pending, code, 0);
  if (!step) { limits.add('two_factor_user', String(user.id)); throw new AppError('That code did not work. Check the time on your phone and try the newest code.', 400); }
  const codes = makeRecoveryCodes();
  tx(() => {
    run('UPDATE users SET totp_secret = totp_pending, totp_pending = NULL, totp_last_step = ?, totp_enabled_at = ?, session_version = session_version + 1 WHERE id = ?',
      step, new Date(now()).toISOString(), user.id);
    saveRecoveryCodes(user.id, codes);
    audit.append('user.two_factor_on', { who, data: { user_id: user.id } });
  });
  limits.clear('two_factor_user', String(user.id));
  return { enabled: true, recovery_codes: codes };
}

function clear(userId) {
  run('UPDATE users SET totp_secret = NULL, totp_pending = NULL, totp_last_step = 0, totp_enabled_at = NULL, session_version = session_version + 1 WHERE id = ?', userId);
  run('DELETE FROM recovery_codes WHERE user_id = ?', userId);
}

// The user turns it off: password and a current code (or recovery code). Refused while the shop
// requires it.
function disable(user, { password, code } = {}, who, checkPassword) {
  staffOnly(user);
  if (!isOn(user.id)) throw new AppError('Two-step sign in is not on for this account', 400);
  if (required()) throw new AppError('Your shop requires two-step sign in, so it cannot be turned off. An admin can reset it if you lost your phone.', 403);
  const u = get('SELECT password_hash FROM users WHERE id = ?', user.id);
  if (!checkPassword(String(password || ''), u.password_hash)) throw new AppError('Wrong password', 403);
  checkSecondStep(user, code, who);
  tx(() => { clear(user.id); audit.append('user.two_factor_off', { who, data: { user_id: user.id, by: 'self' } }); });
  return { enabled: false };
}

// An admin resets another staff member who lost their phone. They set it up again at next sign in
// (if the shop requires it) or when they choose.
function adminReset(targetId, who) {
  if (who.id === targetId) throw new AppError('Turn off your own two-step sign in from your account page', 400);
  if (!get('SELECT 1 FROM users WHERE id = ?', targetId)) throw new AppError('User not found', 404);
  if (!isOn(targetId)) throw new AppError('Two-step sign in is not on for this user', 400);
  tx(() => { clear(targetId); audit.append('user.two_factor_off', { who, data: { user_id: targetId, by: 'admin' } }); });
  return { ok: true };
}

// New recovery codes, the old ones stop working. Needs a current code from the app.
function renewRecoveryCodes(user, code, who) {
  staffOnly(user);
  const u = get('SELECT totp_secret, totp_last_step FROM users WHERE id = ?', user.id);
  if (!u.totp_secret) throw new AppError('Two-step sign in is not on for this account', 400);
  limits.check('two_factor_user', String(user.id));
  const step = matchStep(u.totp_secret, code, u.totp_last_step);
  if (!step) { limits.add('two_factor_user', String(user.id)); throw new AppError('Enter a current code from your authenticator app', 400); }
  const codes = makeRecoveryCodes();
  tx(() => {
    run('UPDATE users SET totp_last_step = ? WHERE id = ?', step, user.id);
    saveRecoveryCodes(user.id, codes);
    audit.append('user.recovery_codes_made', { who, data: { user_id: user.id } });
  });
  return { recovery_codes: codes };
}

// Routes a signed in staff member without two-step sign in may still use while the shop requires it.
const ALLOWED_WHILE_MISSING = Object.freeze(['GET /me', 'POST /logout', 'GET /me/two-factor', 'POST /me/two-factor/start', 'POST /me/two-factor/confirm']);

module.exports = {
  STEP_MS, DIGITS, ALLOWED_WHILE_MISSING, base32Encode, base32Decode, hotp, totp, matchStep,
  setSigner, makeTicket, readTicket, checkSecondStep, isOn, required, status, start, confirm, disable,
  adminReset, renewRecoveryCodes, recoveryLeft,
};
