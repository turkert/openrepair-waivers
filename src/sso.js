// Single sign-on for staff (phase 4) with the shop's own identity provider, over OpenID Connect:
// Google Workspace, Microsoft Entra ID, Okta, Auth0, Keycloak, Authentik or any other provider
// that publishes /.well-known/openid-configuration. The shop registers this app with its provider
// and pastes the issuer address, client id and client secret into Settings, Single sign-on.
//
// Flow (authorization code with PKCE, RFC 7636):
//   1. GET /api/sso/start: a fresh state, nonce and PKCE verifier go into a short signed cookie
//      (orw_sso, 10 minutes, HttpOnly, only sent to /api/sso), and the browser goes to the provider.
//   2. The provider sends the browser back to GET /api/sso/callback with a code and the state.
//      The state must match the cookie. The code is swapped for an ID token at the provider's token
//      endpoint, with the PKCE verifier and the client secret. The ID token's signature is checked
//      against the provider's published keys (RS256 or ES256), then iss, aud, azp, exp, iat and
//      nonce.
//   3. The staff member is found by their provider account (issuer and subject, saved on the first
//      sign in) or, the first time, by a verified email that matches an active staff member. Nobody
//      is created here: an admin adds staff first, in Settings, Staff. A staff member linked to one
//      provider account cannot be taken over by another account with the same email.
//   4. A staff member with the app's own two-step sign in on still enters their code: the callback
//      sends the browser to the staff app with a short sign in ticket in the address fragment.
//
// Nothing is sent anywhere the shop did not set up: the only outbound requests go to the
// provider's own addresses, and they hold no customer data. The client secret is kept in the
// shop's own database (kv secret.sso_client_secret) and no route returns it.
const crypto = require('node:crypto');
const { get, run, tx, kvGet, kvSet, settingGet, settingSet } = require('./db');
const { AppError } = require('./errors');
const { now } = require('./clock');
const { checkUrl } = require('./outbound');
const audit = require('./audit');

const COOKIE = 'orw_sso';
const STATE_MS = 10 * 60e3;
const SKEW_S = 120; // allowed clock difference with the provider, in seconds
const CACHE_MS = 60 * 60e3;
const FETCH_MS = 10e3;
const SECRET_KEY = 'secret.sso_client_secret';
const DEFAULT_LABEL = 'your work account';

// The message codes the staff app shows after a failed sign in (public/app.js SSO_ERRORS).
const ERRORS = Object.freeze([
  'not-set-up', 'expired', 'state', 'provider', 'denied', 'token', 'no-email', 'email-not-verified',
  'no-account', 'inactive', 'linked-elsewhere', 'too-many',
]);
const fail = (code) => { const e = new AppError(`Single sign-on failed: ${code}`, 400); e.ssoCode = code; return e; };

// ---------- settings

const onOff = (key, dflt) => { const v = settingGet(key); return v === null ? dflt : v === '1'; };
const clientSecret = () => kvGet(SECRET_KEY) || '';
function config() {
  return {
    enabled: onOff('sso_enabled', false),
    issuer: settingGet('sso_issuer') || '',
    client_id: settingGet('sso_client_id') || '',
    label: settingGet('sso_label') || '',
    trust_unverified_email: onOff('sso_trust_unverified_email', false),
    require_sso: onOff('sso_required', false),
  };
}
const ready = () => { const c = config(); return c.enabled && !!c.issuer && !!c.client_id; };
const required = () => ready() && config().require_sso;
const buttonLabel = () => `Sign in with ${config().label || DEFAULT_LABEL}`;

// What Settings shows. The client secret appears only as set or not set.
function read() {
  const c = config();
  return { ...c, client_secret_set: !!clientSecret(), ready: ready(), callback_path: '/api/sso/callback' };
}

function cleanIssuer(value) {
  if (value === null || value === '') return '';
  const v = String(value).trim();
  const u = new URL(checkUrl(v, 'Issuer address'));
  if (u.search || u.hash) throw new AppError('The issuer address has no ? or # part. Copy it from your provider again.');
  return v; // kept as typed: some providers end their issuer with a slash, some do not
}
const cleanText = (value, what, max) => {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string' || value.length > max) throw new AppError(`${what} must be text of ${max} characters or fewer`);
  return value.replace(/\s+/g, ' ').trim();
};
const bool = (v, name) => { if (typeof v !== 'boolean') throw new AppError(`${name} must be true or false`); return v ? '1' : '0'; };

// Part of PUT /api/settings, inside its transaction: { sso: { ... } }. Only the keys sent change.
function update(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) throw new AppError('sso must be an object');
  for (const k of Object.keys(s)) {
    if (!['enabled', 'issuer', 'client_id', 'client_secret', 'label', 'trust_unverified_email', 'require_sso'].includes(k)) throw new AppError(`Unknown single sign-on setting ${k}`);
  }
  if (s.issuer !== undefined) {
    const next = cleanIssuer(s.issuer);
    if (next !== (settingGet('sso_issuer') || '')) forgetCache();
    settingSet('sso_issuer', next);
  }
  if (s.client_id !== undefined) {
    const id = cleanText(s.client_id, 'Client id', 300);
    if (/\s/.test(id)) throw new AppError('The client id has no spaces. Copy it from your provider again.');
    settingSet('sso_client_id', id);
  }
  if (s.client_secret !== undefined) {
    if (s.client_secret === null || s.client_secret === '') run('DELETE FROM kv WHERE key = ?', SECRET_KEY);
    else {
      if (typeof s.client_secret !== 'string' || s.client_secret.length < 8 || s.client_secret.length > 500 || /\s/.test(s.client_secret)) throw new AppError('That client secret does not look right. Paste it again without spaces.');
      kvSet(SECRET_KEY, s.client_secret);
    }
  }
  if (s.label !== undefined) settingSet('sso_label', cleanText(s.label, 'Button name', 60));
  if (s.trust_unverified_email !== undefined) settingSet('sso_trust_unverified_email', bool(s.trust_unverified_email, 'trust_unverified_email'));
  if (s.enabled !== undefined) settingSet('sso_enabled', bool(s.enabled, 'enabled'));
  if (s.require_sso !== undefined) settingSet('sso_required', bool(s.require_sso, 'require_sso'));
  const c = config();
  if (c.enabled && (!c.issuer || !c.client_id)) throw new AppError('Enter the issuer address and the client id before you turn single sign-on on');
  if (c.require_sso && !c.enabled) throw new AppError('Turn single sign-on on before you make it the only way to sign in');
}

// ---------- talking to the provider

async function fetchJson(url, init = {}) {
  let r;
  try {
    r = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(FETCH_MS), headers: { Accept: 'application/json', ...(init.headers || {}) } });
  } catch (e) {
    throw new AppError(`Could not reach ${new URL(url).host}${e && e.name === 'TimeoutError' ? ' (timed out)' : ''}`, 502);
  }
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { json = null; }
  return { status: r.status, json };
}

let cache = { issuer: '', at: 0, meta: null, jwks: null, jwksAt: 0 };
function forgetCache() { cache = { issuer: '', at: 0, meta: null, jwks: null, jwksAt: 0 }; }

// The provider's configuration, checked: the issuer it names must be the one the shop entered, and
// every address the app calls must pass the same rules as other outbound addresses.
async function discover(fresh = false) {
  const { issuer } = config();
  if (!issuer) throw fail('not-set-up');
  if (!fresh && cache.meta && cache.issuer === issuer && now() - cache.at < CACHE_MS) return cache.meta;
  const url = `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;
  const r = await fetchJson(url);
  if (r.status !== 200 || !r.json || typeof r.json !== 'object') throw new AppError(`The provider did not return its configuration at ${url} (status ${r.status})`, 502);
  const m = r.json;
  const norm = (s) => String(s || '').replace(/\/$/, '');
  if (norm(m.issuer) !== norm(issuer)) throw new AppError(`The provider calls itself ${String(m.issuer || 'nothing').slice(0, 200)}, not the issuer address you entered. Enter exactly ${String(m.issuer || '').slice(0, 200)}.`, 502);
  for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
    if (typeof m[k] !== 'string') throw new AppError(`The provider configuration has no ${k}`, 502);
    checkUrl(m[k], `The provider's ${k}`);
  }
  const meta = {
    issuer: m.issuer, authorization_endpoint: m.authorization_endpoint, token_endpoint: m.token_endpoint, jwks_uri: m.jwks_uri,
    token_auth: Array.isArray(m.token_endpoint_auth_methods_supported) ? m.token_endpoint_auth_methods_supported : ['client_secret_basic'],
    algs: Array.isArray(m.id_token_signing_alg_values_supported) ? m.id_token_signing_alg_values_supported : ['RS256'],
    pkce: Array.isArray(m.code_challenge_methods_supported) ? m.code_challenge_methods_supported.includes('S256') : null,
  };
  cache = { issuer, at: now(), meta, jwks: null, jwksAt: 0 };
  return meta;
}

async function keys(meta, refresh = false) {
  if (!refresh && cache.jwks && now() - cache.jwksAt < CACHE_MS) return cache.jwks;
  const r = await fetchJson(meta.jwks_uri);
  if (r.status !== 200 || !r.json || !Array.isArray(r.json.keys)) throw new AppError('The provider did not return its signing keys', 502);
  cache.jwks = r.json.keys.filter((k) => k && typeof k === 'object');
  cache.jwksAt = now();
  return cache.jwks;
}

// ---------- ID token checks (JWS compact form, RS256 or ES256, with Web Crypto)

const ALGS = Object.freeze({
  RS256: { kty: 'RSA', importAlg: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, verifyAlg: { name: 'RSASSA-PKCS1-v1_5' }, pick: (k) => ({ kty: 'RSA', n: k.n, e: k.e }) },
  ES256: { kty: 'EC', crv: 'P-256', importAlg: { name: 'ECDSA', namedCurve: 'P-256' }, verifyAlg: { name: 'ECDSA', hash: 'SHA-256' }, pick: (k) => ({ kty: 'EC', crv: 'P-256', x: k.x, y: k.y }) },
});
const subtle = () => (globalThis.crypto && globalThis.crypto.subtle) || crypto.webcrypto.subtle;
const b64json = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

async function verifySignature(token, jwks) {
  const parts = String(token).split('.');
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return null;
  let header; let claims;
  try { header = b64json(parts[0]); claims = b64json(parts[1]); } catch { return null; }
  const alg = ALGS[header && header.alg]; // "none", HS256 and anything else are refused
  if (!alg || !claims || typeof claims !== 'object') return { header, claims: null };
  const data = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const sig = Buffer.from(parts[2], 'base64url');
  const fits = jwks.filter((k) => k.kty === alg.kty && (!alg.crv || k.crv === alg.crv) && (!k.use || k.use === 'sig') && (!k.alg || k.alg === header.alg) && (!header.kid || k.kid === header.kid));
  for (const k of fits) {
    try {
      const key = await subtle().importKey('jwk', alg.pick(k), alg.importAlg, false, ['verify']);
      if (await subtle().verify(alg.verifyAlg, key, sig, data)) return { header, claims };
    } catch { /* a key that does not import is skipped */ }
  }
  return { header, claims: null };
}

async function checkIdToken(token, meta, { nonce, clientId }) {
  let out = await verifySignature(token, await keys(meta));
  if (out && !out.claims && out.header && out.header.kid && !cache.jwks.some((k) => k.kid === out.header.kid)) {
    out = await verifySignature(token, await keys(meta, true)); // the provider may have rotated its keys
  }
  const c = out && out.claims;
  if (!c) throw fail('token');
  const t = Math.floor(now() / 1000);
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  const ok = c.iss === meta.issuer
    && aud.includes(clientId)
    && (aud.length === 1 || c.azp === clientId)
    && (c.azp === undefined || c.azp === clientId)
    && Number.isFinite(c.exp) && c.exp + SKEW_S > t
    && (c.iat === undefined || (Number.isFinite(c.iat) && c.iat - SKEW_S <= t))
    && (c.nbf === undefined || (Number.isFinite(c.nbf) && c.nbf - SKEW_S <= t))
    && typeof c.nonce === 'string' && c.nonce.length === nonce.length
    && crypto.timingSafeEqual(Buffer.from(c.nonce), Buffer.from(nonce))
    && typeof c.sub === 'string' && c.sub.length > 0 && c.sub.length <= 255;
  if (!ok) throw fail('token');
  return c;
}

// ---------- the short state cookie between start and callback

let signer = null; // set by auth.js, which holds the session secret
const setSigner = (fn) => { signer = fn; };
const rand = () => crypto.randomBytes(32).toString('base64url');
function packState(s) {
  const payload = `sso.${s.state}.${s.nonce}.${s.verifier}.${now() + STATE_MS}`;
  return `${payload}.${signer(payload)}`;
}
function unpackState(value) {
  const parts = String(value || '').split('.');
  if (parts.length !== 6 || parts[0] !== 'sso') return null;
  const good = Buffer.from(signer(parts.slice(0, 5).join('.')));
  const given = Buffer.from(parts[5]);
  if (good.length !== given.length || !crypto.timingSafeEqual(good, given)) return null;
  if (!(Number(parts[4]) > now())) return { expired: true };
  return { state: parts[1], nonce: parts[2], verifier: parts[3] };
}
const stateCookie = (value, secure, maxAge = STATE_MS / 1000) => `${COOKIE}=${value}; Path=/api/sso; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;

// ---------- the two browser steps

const redirectUri = (origin) => `${origin}/api/sso/callback`;

async function start(origin, secure) {
  if (!ready()) return { redirect: '/#sso-error=not-set-up' };
  const meta = await discover();
  const s = { state: rand(), nonce: rand(), verifier: rand() };
  const challenge = crypto.createHash('sha256').update(s.verifier).digest('base64url');
  const u = new URL(meta.authorization_endpoint);
  const q = {
    response_type: 'code', client_id: config().client_id, redirect_uri: redirectUri(origin), scope: 'openid email profile',
    state: s.state, nonce: s.nonce, code_challenge: challenge, code_challenge_method: 'S256',
  };
  for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
  return { redirect: u.href, cookies: { [COOKIE]: stateCookie(packState(s), secure) } };
}

async function swapCode(meta, code, verifier, origin) {
  const { client_id: clientId } = config();
  const secret = clientSecret();
  const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(origin), code_verifier: verifier });
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (secret && !meta.token_auth.includes('client_secret_basic') && meta.token_auth.includes('client_secret_post')) {
    body.set('client_id', clientId); body.set('client_secret', secret);
  } else if (secret) {
    // RFC 6749 section 2.3.1: both parts form encoded before the base64 step.
    const enc = (s) => encodeURIComponent(s).replace(/%20/g, '+');
    headers.Authorization = `Basic ${Buffer.from(`${enc(clientId)}:${enc(secret)}`).toString('base64')}`;
  } else {
    body.set('client_id', clientId); // a public client: PKCE alone
  }
  const r = await fetchJson(meta.token_endpoint, { method: 'POST', headers, body: body.toString() });
  if (r.status !== 200 || !r.json || typeof r.json.id_token !== 'string') throw fail('provider');
  return r.json.id_token;
}

// Finds the staff member for these claims, linking the provider account the first time.
function findUser(claims) {
  const subject = `${claims.iss}|${claims.sub}`;
  const linked = get('SELECT * FROM users WHERE sso_subject = ?', subject);
  if (linked) {
    if (!linked.active) throw fail('inactive');
    return { user: linked, linkedNow: false };
  }
  const trust = config().trust_unverified_email;
  const email = String(claims.email || (trust ? claims.preferred_username || '' : '')).trim();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw fail('no-email');
  const verified = claims.email_verified === true || claims.email_verified === 'true';
  if (!verified && !trust) throw fail('email-not-verified');
  const found = get('SELECT * FROM users WHERE lower(email) = lower(?) ORDER BY id', email);
  if (!found) throw fail('no-account');
  if (!found.active) throw fail('inactive');
  if (found.sso_subject) throw fail('linked-elsewhere');
  return { user: found, subject, linkedNow: true };
}

// The callback. Returns where the browser goes next, and the user to sign in (or a ticket).
async function callback(query, cookieValue, origin, client, makeTicket) {
  if (query.error) throw fail(query.error === 'access_denied' ? 'denied' : 'provider');
  if (!ready()) throw fail('not-set-up');
  const saved = unpackState(cookieValue);
  if (!saved) throw fail('state');
  if (saved.expired) throw fail('expired');
  const given = String(query.state || '');
  if (given.length !== saved.state.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(saved.state))) throw fail('state');
  if (typeof query.code !== 'string' || !query.code || query.code.length > 2000) throw fail('provider');
  const meta = await discover();
  const idToken = await swapCode(meta, query.code, saved.verifier, origin);
  const claims = await checkIdToken(idToken, meta, { nonce: saved.nonce, clientId: config().client_id });
  const { user, subject, linkedNow } = findUser(claims);
  if (linkedNow) {
    tx(() => {
      const r = run('UPDATE users SET sso_subject = ?, sso_linked_at = ? WHERE id = ? AND sso_subject IS NULL', subject, new Date(now()).toISOString(), user.id);
      if (!r.changes) throw fail('linked-elsewhere');
      audit.append('user.sso_linked', { who: { id: user.id, ...client }, data: { user_id: user.id } });
    });
  }
  if (user.totp_secret) return { ticket: makeTicket(user.id) };
  return { userId: user.id };
}

// An admin unlinks a staff member's provider account, for example after the shop moved provider.
// The next single sign-on links again by verified email.
function unlink(userId, who) {
  const u = get('SELECT sso_subject FROM users WHERE id = ?', userId);
  if (!u) throw new AppError('User not found', 404);
  if (!u.sso_subject) throw new AppError('This staff member has no single sign-on account linked', 400);
  tx(() => {
    run('UPDATE users SET sso_subject = NULL, sso_linked_at = NULL WHERE id = ?', userId);
    audit.append('user.sso_unlinked', { who, data: { user_id: userId } });
  });
  return { ok: true };
}

// Settings, Single sign-on, Check: reads the provider's configuration and keys, and says what it found.
async function check() {
  if (!config().issuer) throw new AppError('Enter the issuer address first', 400);
  const meta = await discover(true);
  const jwks = await keys(meta, true);
  const usable = jwks.filter((k) => (k.kty === 'RSA' && k.n && k.e) || (k.kty === 'EC' && k.crv === 'P-256' && k.x && k.y)).length;
  const problems = [];
  if (!config().client_id) problems.push('No client id yet.');
  if (!usable) problems.push('The provider publishes no RS256 or ES256 signing key this app can use.');
  if (meta.pkce === false) problems.push('The provider does not list PKCE (S256). Sign in may still work.');
  if (!meta.algs.some((a) => ALGS[a])) problems.push(`The provider signs ID tokens with ${meta.algs.join(', ')}; this app checks RS256 and ES256.`);
  return {
    ok: problems.length === 0, issuer: meta.issuer, authorization_endpoint: meta.authorization_endpoint,
    token_endpoint: meta.token_endpoint, signing_keys: usable, pkce: meta.pkce, problems,
  };
}

module.exports = {
  COOKIE, ERRORS, ALGS, read, update, ready, required, buttonLabel, setSigner, start, callback, unlink, check,
  forgetCache, unpackState, verifySignature,
};
