// Staff accounts, sessions (signed cookies) and API keys. Uses only node:crypto, so it runs on
// Node.js and on Cloudflare. Matches OpenRepairPOS: PBKDF2 passwords, signed session tokens with a
// per user version, three roles, API keys shown once and stored as a hash.
const crypto = require('node:crypto');
const { all, get, run, tx, kvGet, kvSet } = require('./db');
const { AppError } = require('./errors');
const { now } = require('./clock');
const limits = require('./limits');
const audit = require('./audit');
const twofactor = require('./twofactor');
const sso = require('./sso');

const ROLES = ['admin', 'manager', 'tech'];
const RANK = { tech: 1, manager: 2, admin: 3 };
const SESSION_DAYS = 14;
const KEY_PREFIX = 'orw_';

// Session secret: from the environment, or made once and kept in the shop's own database.
let SECRET = null;
function secret() {
  if (SECRET) return SECRET;
  SECRET = process.env.SESSION_SECRET || kvGet('session_secret');
  if (!SECRET) { SECRET = crypto.randomBytes(32).toString('hex'); kvSet('session_secret', SECRET); }
  return SECRET;
}
function forgetSecret() { SECRET = null; } // tests and restore only

// PBKDF2-SHA256. The count is stored with each hash so it can be raised later without breaking
// logins. Cloudflare caps PBKDF2 at 100000, so wrangler.jsonc sets PASSWORD_ITERATIONS to that.
const iterations = () => Number(process.env.PASSWORD_ITERATIONS) || 210000;
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const n = iterations();
  return `pbkdf2$${n}$${salt}$${crypto.pbkdf2Sync(pw, salt, n, 32, 'sha256').toString('hex')}`;
}
function checkPassword(pw, stored) {
  const [kind, iter, salt, hash] = String(stored).split('$');
  if (kind !== 'pbkdf2') return false;
  const test = crypto.pbkdf2Sync(pw, salt, Number(iter), 32, 'sha256');
  const want = Buffer.from(hash, 'hex');
  return want.length === test.length && crypto.timingSafeEqual(test, want);
}
let dummy = null; // same work for unknown emails, so timing does not reveal which emails exist
const dummyHash = () => (dummy ||= `pbkdf2$${iterations()}$${'0'.repeat(32)}$${'0'.repeat(64)}`);

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const sign = (v) => crypto.createHmac('sha256', secret()).update(v).digest('base64url');
const publicUser = (u) => (u ? { id: u.id, name: u.name, email: u.email, role: u.role, active: !!u.active, two_factor: !!u.totp_secret, sso: !!u.sso_subject } : null);
twofactor.setSigner((v) => crypto.createHmac('sha256', secret()).update(`two-factor|${v}`).digest('base64url'));
sso.setSigner((v) => crypto.createHmac('sha256', secret()).update(`sso|${v}`).digest('base64url'));

// Session token: userId.sessionVersion.expiry.signature. Raising a user's session_version
// (sign out, password or role change, deactivation) ends all of that user's sessions.
function makeSession(userId) {
  const v = get('SELECT session_version FROM users WHERE id = ?', userId)?.session_version ?? 0;
  const payload = `${userId}.${v}.${now() + SESSION_DAYS * 864e5}`;
  return `${payload}.${sign(payload)}`;
}
function readSession(token) {
  if (!token) return null;
  const parts = String(token).split('.');
  if (parts.length !== 4) return null;
  const good = Buffer.from(sign(parts.slice(0, 3).join('.')));
  const given = Buffer.from(parts[3]);
  if (good.length !== given.length || !crypto.timingSafeEqual(good, given)) return null;
  if (!(Number(parts[2]) > now())) return null;
  const u = get('SELECT * FROM users WHERE id = ? AND active = 1', Number(parts[0]));
  if (!u || u.session_version !== Number(parts[1])) return null;
  return publicUser(u);
}
const readSessionUser = (id) => publicUser(get('SELECT * FROM users WHERE id = ?', id));
function endSessions(userId) { run('UPDATE users SET session_version = session_version + 1 WHERE id = ?', userId); }

const needsSetup = () => get('SELECT COUNT(*) AS n FROM users').n === 0;

function login(email, password, ip = '') {
  email = String(email || '').trim();
  const ek = `${email.toLowerCase()}|${ip}`;
  limits.check('login_email_ip', ek);
  limits.check('login_ip', ip);
  const u = get('SELECT * FROM users WHERE email = ? AND active = 1', email);
  const ok = checkPassword(String(password || ''), u ? u.password_hash : dummyHash());
  if (!u || !ok) {
    limits.add('login_email_ip', ek);
    limits.add('login_ip', ip);
    throw new AppError('Wrong email or password', 401);
  }
  limits.clear('login_email_ip', ek); // a good login resets the count for this email and address
  // With single sign-on as the only way in, a password still works for admins, so a provider
  // outage cannot lock the shop out. Checked after the password, so it reveals nothing to a guesser.
  if (sso.required() && u.role !== 'admin') throw new AppError(`Your shop signs in with single sign-on. Use ${sso.buttonLabel()} instead.`, 403, {}, { sso_required: true });
  return publicUser(u);
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function listUsers() { return all('SELECT id, name, email, role, active, created_at, totp_secret IS NOT NULL AS two_factor, sso_subject IS NOT NULL AS sso FROM users ORDER BY id').map((u) => ({ ...u, active: !!u.active, two_factor: !!u.two_factor, sso: !!u.sso })); }
function saveUser({ name, email, password, role, active } = {}, id = null, who = null) {
  if (role !== undefined && !ROLES.includes(role)) throw new AppError(`Role must be one of ${ROLES.join(', ')}`);
  if (email !== undefined && !EMAIL.test(String(email))) throw new AppError('Please enter a valid email address');
  if (password !== undefined && String(password).length < 8) throw new AppError('Password must be at least 8 characters');
  if (name !== undefined && !String(name).trim()) throw new AppError('Name is required');
  if (id) {
    const cur = get('SELECT * FROM users WHERE id = ?', id);
    if (!cur) throw new AppError('User not found', 404);
    if (email && get('SELECT 1 FROM users WHERE email = ? AND id <> ?', email, id)) throw new AppError('A user with that email already exists');
    const losingAdmin = cur.role === 'admin' && cur.active && ((role && role !== 'admin') || (active !== undefined && !active));
    if (losingAdmin && get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1").n <= 1) throw new AppError('You need at least one active admin');
    const sets = []; const vals = [];
    if (name !== undefined) { sets.push('name = ?'); vals.push(String(name).trim().slice(0, 100)); }
    if (email !== undefined) { sets.push('email = ?'); vals.push(String(email).trim()); }
    if (role !== undefined) { sets.push('role = ?'); vals.push(role); }
    if (active !== undefined) { sets.push('active = ?'); vals.push(active ? 1 : 0); }
    if (password !== undefined) { sets.push('password_hash = ?'); vals.push(hashPassword(String(password))); }
    if (password !== undefined || (role && role !== cur.role) || (active !== undefined && !!active !== !!cur.active)) sets.push('session_version = session_version + 1');
    if (sets.length) {
      // Field names only: the event never holds a name, email or password.
      const changed = ['name', 'email', 'role', 'active', 'password'].filter((k) => ({ name, email, role, active, password })[k] !== undefined);
      tx(() => {
        run(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, ...vals, id);
        const u = get('SELECT role, active FROM users WHERE id = ?', id);
        audit.append('user.updated', { who, data: { user_id: id, changed, role: u.role, active: !!u.active } });
      });
    }
    return publicUser(get('SELECT * FROM users WHERE id = ?', id));
  }
  // With single sign-on ready, an admin may add a staff member without a password: they can then
  // sign in only with single sign-on (the stored value is not a password hash, so no password fits).
  const ssoOnly = !password && sso.ready() && who !== null;
  if (!name || !email || (!password && !ssoOnly)) throw new AppError(sso.ready() ? 'Name and email are required' : 'Name, email and password are required');
  if (get('SELECT 1 FROM users WHERE lower(email) = lower(?)', email)) throw new AppError('A user with that email already exists');
  const hash = ssoOnly ? 'sso-only' : hashPassword(String(password));
  const newId = tx(() => {
    const r = run('INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)', String(name).trim().slice(0, 100), String(email).trim(), hash, role || 'tech');
    audit.append('user.created', { who, data: { user_id: r.lastInsertRowid, role: role || 'tech' } });
    return r.lastInsertRowid;
  });
  return publicUser(get('SELECT * FROM users WHERE id = ?', newId));
}

// API keys: shown once, stored only as a SHA-256 hash. A key acts as manager, or as tech with
// GET routes only when made read only. A revoked key stays listed, marked revoked, and is refused.
function createApiKey({ name, read_only } = {}, actor = null) {
  const key = KEY_PREFIX + crypto.randomBytes(24).toString('base64url');
  const r = tx(() => {
    const ins = run('INSERT INTO api_keys (name, prefix, key_hash, read_only, created_by) VALUES (?, ?, ?, ?, ?)',
      String(name || 'API key').slice(0, 100), key.slice(0, 8), sha(key), !!read_only, actor?.id || null);
    audit.append('apikey.created', { who: actor, data: { key_id: ins.lastInsertRowid, read_only: !!read_only } });
    return ins;
  });
  return { id: r.lastInsertRowid, key, name: String(name || 'API key').slice(0, 100), read_only: !!read_only };
}
function listApiKeys() {
  return all('SELECT id, name, prefix, read_only, created_at, last_used_at, revoked_at FROM api_keys ORDER BY id DESC')
    .map((k) => ({ ...k, read_only: !!k.read_only }));
}
function revokeApiKey(id, who = null) {
  const r = tx(() => {
    const u = run('UPDATE api_keys SET revoked_at = CURRENT_TIMESTAMP WHERE id = ? AND revoked_at IS NULL', id);
    if (u.changes) audit.append('apikey.revoked', { who, data: { key_id: id } });
    return u;
  });
  if (!r.changes && !get('SELECT 1 FROM api_keys WHERE id = ?', id)) throw new AppError('API key not found', 404);
  return { ok: true };
}
function checkApiKey(key) {
  if (!key || !String(key).startsWith(KEY_PREFIX)) return null;
  const k = get('SELECT * FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL', sha(String(key)));
  if (!k) return null;
  limits.hit('api_key', String(k.id));
  run('UPDATE api_keys SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?', k.id);
  return { id: null, name: `API: ${k.name}`, role: k.read_only ? 'tech' : 'manager', api_key_id: k.id, read_only: !!k.read_only };
}

module.exports = {
  ROLES, RANK, KEY_PREFIX, makeSession, readSession, readSessionUser, endSessions, needsSetup, login,
  listUsers, saveUser, createApiKey, listApiKeys, revokeApiKey, checkApiKey, hashPassword, checkPassword, forgetSecret,
};
