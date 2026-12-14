// Rate limits. Every request reaches the one shop database, so hits are counted exactly in the
// rate_hits table (bucket, window_start, count). Works the same on Node.js and Cloudflare.
// The shop can change each number (settings key limit.<name>); zero or less is refused so a
// limit cannot be switched off by mistake.
const { get, run } = require('./db');
const { now } = require('./clock');
const { AppError } = require('./errors');

const MIN = 60e3;
// name: [max, window in ms]. Routes added by later MVP items use the rows already listed here.
const DEFAULTS = Object.freeze({
  login_email_ip: [10, 15 * MIN], // failed logins per email and IP address
  login_ip: [50, 60 * MIN], // failed logins per IP address, any email
  setup_ip: [10, 15 * MIN], // first run setup tries per IP address
  verify_ip: [30, 10 * MIN],
  verify_unknown_ip: [10, 10 * MIN],
  verify_pdf_ip: [10, 10 * MIN],
  sign_token: [60, 10 * MIN],
  sign_ip: [120, 10 * MIN],
  sign_submit_refused_token: [5, 10 * MIN],
  kiosk_sync_token: [120, 10 * MIN],
  kiosk_token: [300, 10 * MIN], // kiosk requests per kiosk; the idle screen asks about every 5 seconds
  kiosk_ip: [600, 10 * MIN], // kiosk requests per IP address, any token
  api_key: [300, MIN],
  two_factor_user: [5, 15 * MIN], // wrong two-step codes per staff member, any address
  sso_ip: [30, 10 * MIN], // single sign-on starts and returns per IP address
  sms_user: [30, 60 * MIN], // signing links sent by text message per staff member; each text costs the shop
});

const MESSAGES = { sms_user: 'Too many text messages from your account this hour. Copy the link instead, or try again later.', two_factor_user: 'Too many wrong codes. Try again in 15 minutes.', login_email_ip: 'Too many attempts. Try again in 15 minutes.', login_ip: 'Too many attempts. Try again later.' };

function limitOf(name) {
  const d = DEFAULTS[name];
  if (!d) throw new Error(`Unknown limit ${name}`);
  const s = get('SELECT value FROM settings WHERE key = ?', `limit.${name}`);
  const max = s ? Number(s.value) : d[0];
  return { max: Number.isInteger(max) && max > 0 ? max : d[0], windowMs: d[1] };
}

function setLimit(name, max) {
  if (!DEFAULTS[name]) throw new AppError(`Unknown limit ${name}`);
  const n = Number(max);
  if (!Number.isInteger(n) || n < 1) throw new AppError('A limit must be a whole number of 1 or more');
  run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', `limit.${name}`, String(n));
  return { name, max: n };
}

const windowOf = (windowMs, t) => Math.floor(t / windowMs) * windowMs;
const bucketOf = (name, key) => `${name}|${String(key).toLowerCase()}`;

function count(name, key) {
  const { windowMs } = limitOf(name);
  const r = get('SELECT count FROM rate_hits WHERE bucket = ? AND window_start = ?', bucketOf(name, key), windowOf(windowMs, now()));
  return r ? r.count : 0;
}

// Throws a 429 with Retry-After when the bucket is full. Does not count.
function check(name, key) {
  const { max, windowMs } = limitOf(name);
  if (count(name, key) < max) return;
  const t = now();
  const retry = Math.max(1, Math.ceil((windowOf(windowMs, t) + windowMs - t) / 1000));
  throw new AppError(MESSAGES[name] || 'Too many requests. Try again later.', 429, { 'Retry-After': String(retry) });
}

function add(name, key) {
  const { windowMs } = limitOf(name);
  const t = now();
  run(`INSERT INTO rate_hits (bucket, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT(bucket, window_start) DO UPDATE SET count = count + 1`, bucketOf(name, key), windowOf(windowMs, t));
  // Keep the table small: drop windows older than a day.
  run('DELETE FROM rate_hits WHERE window_start < ?', t - 24 * 60 * MIN);
}

// Check and count in one step, for limits on every request.
function hit(name, key) { check(name, key); add(name, key); }

function clear(name, key) { run('DELETE FROM rate_hits WHERE bucket = ?', bucketOf(name, key)); }

module.exports = { DEFAULTS, limitOf, setLimit, check, add, hit, clear, count };
