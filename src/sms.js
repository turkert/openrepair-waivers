// Text messages (phase 4): the signing link by SMS, through the shop's own Twilio account or any SMS
// gateway the shop runs behind a webhook (n8n, Make, Zapier, an Android SMS gateway app and so on).
// With nothing set up, the app sends no text messages and no request of any kind.
//
// Same names as OpenRepairPOS for the deployment variables: TWILIO_SID, TWILIO_TOKEN and
// TWILIO_FROM. A variable wins over a value saved in Settings, as RESEND_API_KEY does for email.
// The Twilio auth token and the gateway token are kept in the kv table, never returned by any route
// and never written to an export.
//
// The link is made, sent and forgotten, as for email: only its hash is kept. A text message never
// names a parts supplier (see src/supplier.js); there is no supplier setting here.
const { run, kvGet, kvSet, settingGet, settingSet } = require('./db');
const { AppError } = require('./errors');
const { checkUrl } = require('./outbound');

const PROVIDERS = Object.freeze(['', 'twilio', 'webhook']);
const SECRET = Object.freeze({ twilio_auth_token: 'secret.twilio_auth_token', webhook_token: 'secret.sms_webhook_token' });
const ENV = Object.freeze({ sid: 'TWILIO_SID', token: 'TWILIO_TOKEN', from: 'TWILIO_FROM' });
const TIMEOUT_MS = 10e3;
const BODY_MAX = 480; // three SMS parts at most, so a long template name cannot run up the cost

const env = (name) => (typeof process !== 'undefined' && process.env && process.env[name]) || '';

const SID_RE = /^AC[0-9a-fA-F]{32}$/;
const SERVICE_RE = /^MG[0-9a-fA-F]{32}$/;
const E164_RE = /^\+[1-9]\d{6,14}$/;
const ALPHA_RE = /^(?=.*[A-Za-z])[A-Za-z0-9 ]{1,11}$/;
const CC_RE = /^\+[1-9]\d{0,3}$/;

// What the app sends with. Deployment variables win over saved values.
function config() {
  const sid = env(ENV.sid) || settingGet('sms_twilio_sid') || '';
  const token = env(ENV.token) || kvGet(SECRET.twilio_auth_token) || '';
  const from = env(ENV.from) || settingGet('sms_from') || '';
  let provider = settingGet('sms_provider');
  // A deployment that sets all three Twilio variables, like OpenRepairPOS, needs no choice here.
  if (provider === null && env(ENV.sid) && env(ENV.token) && env(ENV.from)) provider = 'twilio';
  return {
    provider: PROVIDERS.includes(provider) ? provider : '',
    sid, token, from,
    webhook_url: settingGet('sms_webhook_url') || '',
    webhook_token: kvGet(SECRET.webhook_token) || '',
    country_code: settingGet('sms_country_code') || '',
  };
}

function ready(c = config()) {
  if (c.provider === 'twilio') return !!(c.sid && c.token && c.from);
  if (c.provider === 'webhook') return !!c.webhook_url;
  return false;
}

// What Settings shows. Secrets appear only as set or not set.
function read() {
  const c = config();
  return {
    provider: c.provider,
    twilio_account_sid: c.sid,
    from: c.from,
    auth_token_set: !!c.token,
    from_environment: !!(env(ENV.sid) || env(ENV.token) || env(ENV.from)),
    webhook_url: c.webhook_url,
    webhook_token_set: !!c.webhook_token,
    country_code: c.country_code,
    ready: ready(c),
  };
}

function setSecret(key, value) {
  if (value === null || value === '') { run('DELETE FROM kv WHERE key = ?', key); return; }
  if (typeof value !== 'string' || value.length < 8 || value.length > 300 || /\s/.test(value)) throw new AppError('That key does not look right. Paste it again without spaces.');
  kvSet(key, value);
}

// PUT /api/settings with { sms: {...} }. Only the keys sent change. A secret sent as "" is removed.
function update(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new AppError('sms must be an object');
  for (const k of Object.keys(b)) {
    if (!['provider', 'twilio_account_sid', 'twilio_auth_token', 'from', 'webhook_url', 'webhook_token', 'country_code'].includes(k)) throw new AppError(`Unknown text message setting ${k}`);
  }
  if (b.provider !== undefined) {
    if (!PROVIDERS.includes(b.provider)) throw new AppError('Text messages go through twilio, webhook, or "" for none');
    settingSet('sms_provider', b.provider);
  }
  if (b.twilio_account_sid !== undefined) {
    const v = String(b.twilio_account_sid || '').trim();
    if (v && !SID_RE.test(v)) throw new AppError('The Twilio Account SID starts with AC and has 32 more letters and digits');
    settingSet('sms_twilio_sid', v);
  }
  if (b.from !== undefined) {
    let v = String(b.from || '').trim();
    // A phone number may be typed with spaces, brackets or dashes; a sender name keeps its spaces.
    if (/^[+\d(]/.test(v)) v = v.replace(/[\s().-]/g, '');
    if (v && !E164_RE.test(v) && !SERVICE_RE.test(v) && !ALPHA_RE.test(v)) {
      throw new AppError('Send from must be a phone number with its country code (such as +447700900123), a Messaging Service SID (MG...) or a sender name of up to 11 letters and digits');
    }
    settingSet('sms_from', v);
  }
  if (b.webhook_url !== undefined) settingSet('sms_webhook_url', b.webhook_url ? checkUrl(b.webhook_url, 'SMS gateway address') : '');
  if (b.twilio_auth_token !== undefined) setSecret(SECRET.twilio_auth_token, b.twilio_auth_token);
  if (b.webhook_token !== undefined) setSecret(SECRET.webhook_token, b.webhook_token);
  if (b.country_code !== undefined) {
    let v = String(b.country_code || '').replace(/\s/g, '');
    if (v && !v.startsWith('+')) v = `+${v}`;
    if (v && !CC_RE.test(v)) throw new AppError('Default country code must be a plus sign and 1 to 4 digits, such as +44');
    settingSet('sms_country_code', v);
  }
}

// The customer phone as typed at the counter, made into the +countrycode form every SMS provider
// takes. A number with no country code takes the shop's default, dropping one leading 0.
function toE164(raw, countryCode = config().country_code) {
  const typed = String(raw || '').trim();
  if (!typed) throw new AppError('Add the customer phone to this signing first', 409);
  if (/[^\d\s().+-]/.test(typed)) throw new AppError('The customer phone can only hold digits, spaces, brackets, dashes and a leading plus sign', 409);
  let n = typed.replace(/[\s().-]/g, '');
  if (n.startsWith('00')) n = `+${n.slice(2)}`;
  if (!n.startsWith('+')) {
    if (!countryCode) throw new AppError('The customer phone has no country code. Type it with one, such as +44 7700 900123, or set a default country code in Settings, Text messages.', 409);
    n = countryCode + n.replace(/^0/, '');
  }
  if (!E164_RE.test(n)) throw new AppError('The customer phone does not look like a full phone number', 409);
  return n;
}

// The text with the signing link. Plain words, no supplier, no tracking.
function linkText({ shop, document, ticket, url, expiresAt }) {
  const name = String(document).length > 60 ? `${String(document).slice(0, 57)}...` : String(document);
  const when = new Date(expiresAt).toISOString().slice(0, 16).replace('T', ' ');
  return `${shop}: please read and sign "${name}"${ticket ? ` for ticket ${ticket}` : ''}. Your private link: ${url} It works once and expires ${when} UTC.`.slice(0, BODY_MAX);
}

const twilioBase = () => env('TWILIO_API_URL') || 'https://api.twilio.com';

// Send one text message. Never throws: answers { sent: true } or { sent: false, error } with words
// staff can act on.
async function send(to, body, fetchImpl = globalThis.fetch, c = config()) {
  if (!ready(c)) return { sent: false, error: 'Text messages are not set up. Add your SMS provider in Settings, Text messages.' };
  let url; let init;
  if (c.provider === 'twilio') {
    const form = new URLSearchParams({ To: to, Body: body });
    if (SERVICE_RE.test(c.from)) form.set('MessagingServiceSid', c.from); else form.set('From', c.from);
    url = `${twilioBase()}/2010-04-01/Accounts/${encodeURIComponent(c.sid)}/Messages.json`;
    init = { method: 'POST', body: form.toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${Buffer.from(`${c.sid}:${c.token}`).toString('base64')}` } };
  } else {
    try { url = checkUrl(c.webhook_url, 'SMS gateway address'); } catch (e) { return { sent: false, error: e.message }; }
    const headers = { 'Content-Type': 'application/json', 'User-Agent': 'OpenRepair-Waivers-SMS' };
    if (c.webhook_token) headers.Authorization = `Bearer ${c.webhook_token}`;
    init = { method: 'POST', headers, body: JSON.stringify({ type: 'sms', to, body }) };
  }
  let r;
  try {
    r = await fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
    await r.text().catch(() => '');
  } catch {
    return { sent: false, error: 'Could not reach the SMS provider. Copy the link and send it another way.' };
  }
  if (r.status >= 200 && r.status < 300) return { sent: true };
  if (r.status === 401 || r.status === 403) return { sent: false, error: 'The SMS provider refused the account details. Check them in Settings, Text messages.' };
  if (r.status >= 300 && r.status < 400) return { sent: false, error: 'The SMS gateway answered with a redirect, which is not followed. Check its address in Settings, Text messages.' };
  return { sent: false, error: `The SMS provider answered ${r.status}. Copy the link and send it another way.` };
}

// kv keys that never leave the app (used by the full export).
const SECRET_KV_KEYS = Object.freeze(Object.values(SECRET));

module.exports = { PROVIDERS, ENV, BODY_MAX, config, ready, read, update, toE164, linkText, send, SECRET_KV_KEYS };
