// Shop settings (MVP items 13 to 16): shop details, signing options, email, the OpenRepairPOS link
// and rate limits. Admins change them in the staff app, Settings.
//
// Secrets (the email provider key and the OpenRepairPOS key) are kept in the kv table, never in
// settings, and no route ever returns them: the app only says whether one is set. Each secret can
// also come from an environment variable with the same name as in OpenRepairPOS (RESEND_API_KEY),
// which wins over the saved value.
//
// There is no parts supplier setting here, on purpose (see src/supplier.js).
const { get, run, tx, kvGet, kvSet, settingGet, settingSet } = require('./db');
const { AppError } = require('./errors');
const limits = require('./limits');
const { checkUrl } = require('./outbound');
const SSO = require('./sso');
const SMS = require('./sms');

const SECRET = { resend_api_key: 'secret.resend_api_key', pos_api_key: 'secret.pos_api_key' };
const ENV = { resend_api_key: 'RESEND_API_KEY' };

const env = (name) => (typeof process !== 'undefined' && process.env && process.env[name]) || '';
function secret(name) {
  if (ENV[name] && env(ENV[name])) return env(ENV[name]);
  return kvGet(SECRET[name]) || '';
}

const onOff = (key, dflt) => { const v = settingGet(key); return v === null ? dflt : v === '1'; };

function cleanUrl(value, what) {
  if (value === null || value === '') return '';
  const u = new URL(checkUrl(value, what));
  return u.origin + u.pathname.replace(/\/+$/, '');
}

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
function cleanSender(value) {
  if (value === null || value === '') return '';
  if (typeof value !== 'string' || value.length > 200) throw new AppError('Sender must be an email address');
  const v = value.trim();
  // Either name@shop.com or Shop Name <name@shop.com>.
  const m = v.match(/^(?:([^<>]{1,100})\s*<([^<>]+)>|([^<>]+))$/);
  const addr = m ? (m[2] || m[3]).trim() : '';
  if (!EMAIL_RE.test(addr)) throw new AppError('Sender must be an email address, such as Your Shop <repairs@yourshop.com>');
  return v;
}

// What the staff app shows. Secrets appear only as set or not set.
function read() {
  return {
    shop_name: settingGet('shop_name') || '',
    link_hours: Number(settingGet('link_hours')) || 48,
    allow_typed_signature: onOff('allow_typed_signature', true),
    email: {
      provider: 'resend',
      from: settingGet('email_from') || '',
      reply_to: settingGet('email_reply_to') || '',
      send_copy: onOff('email_send_copy', true),
      key_set: !!secret('resend_api_key'),
      key_from_environment: !!env(ENV.resend_api_key),
      ready: emailReady(),
    },
    sms: SMS.read(),
    openrepairpos: {
      url: settingGet('pos_url') || '',
      key_set: !!secret('pos_api_key'),
      ready: posReady(),
    },
    client_details_days: Number(settingGet('client_details_days')) || 0,
    require_two_factor: onOff('require_two_factor', false),
    sso: SSO.read(),
    limits: Object.fromEntries(Object.keys(limits.DEFAULTS).map((k) => [k, limits.limitOf(k).max])),
  };
}

// PUT /api/settings. Only the keys sent change. A secret sent as "" is removed.
function update(body) {
  const b = body || {};
  return tx(() => {
    if (b.shop_name !== undefined) {
      const n = String(b.shop_name || '').replace(/\s+/g, ' ').trim();
      if (!n || n.length > 100) throw new AppError('Shop name must be 1 to 100 characters');
      settingSet('shop_name', n);
    }
    if (b.link_hours !== undefined) {
      const n = Number(b.link_hours);
      if (!Number.isInteger(n) || n < 1 || n > 720) throw new AppError('Link lifetime must be 1 to 720 hours');
      settingSet('link_hours', String(n));
    }
    if (b.allow_typed_signature !== undefined) {
      if (typeof b.allow_typed_signature !== 'boolean') throw new AppError('allow_typed_signature must be true or false');
      settingSet('allow_typed_signature', b.allow_typed_signature ? '1' : '0');
    }
    if (b.client_details_days !== undefined) {
      const n = Number(b.client_details_days);
      if (!Number.isInteger(n) || n < 0 || n > 3650) throw new AppError('Keep client details for 0 to 3650 days (0 keeps them)');
      settingSet('client_details_days', String(n));
    }
    if (b.require_two_factor !== undefined) {
      if (typeof b.require_two_factor !== 'boolean') throw new AppError('require_two_factor must be true or false');
      settingSet('require_two_factor', b.require_two_factor ? '1' : '0');
    }
    const e = b.email;
    if (e !== undefined) {
      if (!e || typeof e !== 'object') throw new AppError('email must be an object');
      if (e.from !== undefined) settingSet('email_from', cleanSender(e.from));
      if (e.reply_to !== undefined) {
        const r = e.reply_to ? String(e.reply_to).trim() : '';
        if (r && !EMAIL_RE.test(r)) throw new AppError('Reply to must be an email address');
        settingSet('email_reply_to', r);
      }
      if (e.send_copy !== undefined) {
        if (typeof e.send_copy !== 'boolean') throw new AppError('send_copy must be true or false');
        settingSet('email_send_copy', e.send_copy ? '1' : '0');
      }
      if (e.api_key !== undefined) setSecret('resend_api_key', e.api_key);
    }
    const p = b.openrepairpos;
    if (p !== undefined) {
      if (!p || typeof p !== 'object') throw new AppError('openrepairpos must be an object');
      if (p.url !== undefined) settingSet('pos_url', cleanUrl(p.url, 'OpenRepairPOS address'));
      if (p.api_key !== undefined) setSecret('pos_api_key', p.api_key);
    }
    if (b.sso !== undefined) SSO.update(b.sso);
    if (b.sms !== undefined) SMS.update(b.sms);
    if (b.limits !== undefined) {
      if (!b.limits || typeof b.limits !== 'object') throw new AppError('limits must be an object');
      for (const [k, v] of Object.entries(b.limits)) limits.setLimit(k, v);
    }
    for (const k of Object.keys(b)) {
      if (!['shop_name', 'link_hours', 'allow_typed_signature', 'client_details_days', 'require_two_factor', 'email', 'sms', 'openrepairpos', 'sso', 'limits'].includes(k)) throw new AppError(`Unknown setting ${k}`);
    }
    return read();
  });
}

function setSecret(name, value) {
  if (value === null || value === '') { run('DELETE FROM kv WHERE key = ?', SECRET[name]); return; }
  if (typeof value !== 'string' || value.length < 8 || value.length > 300 || /\s/.test(value)) throw new AppError('That key does not look right. Paste it again without spaces.');
  kvSet(SECRET[name], value);
}

function emailReady() { return !!(secret('resend_api_key') && settingGet('email_from')); }
function posReady() { return !!(settingGet('pos_url') && secret('pos_api_key')); }

// Names of kv keys that must never leave the app (used by the full export).
const SECRET_KV_KEYS = Object.values(SECRET).concat('secret.sso_client_secret', SMS.SECRET_KV_KEYS);

module.exports = { read, update, secret, emailReady, posReady, onOff, cleanUrl, SECRET_KV_KEYS, get };
