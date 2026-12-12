// Phase 4: single sign-on for staff with the shop's own identity provider (OpenID Connect,
// authorization code with PKCE). A small fake provider runs in this test on 127.0.0.1, so the whole
// flow is checked: settings, start, the state cookie, the code swap, the ID token checks, linking,
// two-step sign in after single sign-on, password sign in for admins only, and unlinking.
// Node only: the fake provider is on this machine, which a Worker under wrangler dev cannot reach.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const NODE = !process.env.TEST_URL;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orw-sso-'));
process.env.SETUP_CODE = 'test-setup-code';
process.env.PASSWORD_ITERATIONS = '1000';
process.env.ORW_ALLOW_PRIVATE_URLS = '1'; // the fake provider is on http://127.0.0.1
const app = NODE ? require('../server') : null;
const TF = NODE ? require('../src/twofactor') : null;
const clock = NODE ? require('../src/clock') : null;

const CLIENT_ID = 'orw-test-client';
const CLIENT_SECRET = 'test-client-secret-123';
const logged = [];
for (const k of ['log', 'error', 'warn', 'info']) {
  const orig = console[k];
  console[k] = (...a) => { logged.push(a.map(String).join(' ')); orig.apply(console, a); };
}

// ---------- the fake identity provider

const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const rsaOther = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const idp = { base: '', codes: new Map(), keys: [], tokenCalls: [], discoveryIssuer: null };
const jwk = (pub, kid, alg) => ({ ...pub.export({ format: 'jwk' }), kid, alg, use: 'sig' });
idp.keys = [jwk(rsa.publicKey, 'rsa-1', 'RS256'), jwk(ec.publicKey, 'ec-1', 'ES256')];

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function makeToken(claims, { alg = 'RS256', kid = 'rsa-1', key = rsa.privateKey } = {}) {
  const head = b64({ alg, kid, typ: 'JWT' });
  const body = b64(claims);
  const data = Buffer.from(`${head}.${body}`);
  let sig = '';
  if (alg === 'RS256') sig = crypto.sign('sha256', data, key).toString('base64url');
  else if (alg === 'ES256') sig = crypto.sign('sha256', data, { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  else if (alg === 'HS256') sig = crypto.createHmac('sha256', CLIENT_SECRET).update(data).digest('base64url');
  return `${head}.${body}.${sig}`;
}

const provider = http.createServer((req, res) => {
  const url = new URL(req.url, idp.base);
  const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (url.pathname === '/.well-known/openid-configuration') {
    return send(200, {
      issuer: idp.discoveryIssuer || idp.base, authorization_endpoint: `${idp.base}/authorize`, token_endpoint: `${idp.base}/token`,
      jwks_uri: `${idp.base}/jwks`, code_challenge_methods_supported: ['S256'], id_token_signing_alg_values_supported: ['RS256', 'ES256'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
    });
  }
  if (url.pathname === '/jwks') return send(200, { keys: idp.keys });
  if (url.pathname === '/token' && req.method === 'POST') {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const form = new URLSearchParams(raw);
      idp.tokenCalls.push({ form: Object.fromEntries(form), auth: req.headers.authorization || '' });
      const [user, pass] = Buffer.from(String(req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString().split(':').map(decodeURIComponent);
      if (user !== CLIENT_ID || pass !== CLIENT_SECRET) return send(401, { error: 'invalid_client' });
      const entry = idp.codes.get(form.get('code'));
      if (!entry || entry.used) return send(400, { error: 'invalid_grant' });
      entry.used = true;
      const challenge = crypto.createHash('sha256').update(form.get('code_verifier') || '').digest('base64url');
      if (challenge !== entry.challenge) return send(400, { error: 'invalid_grant', error_description: 'PKCE' });
      if (form.get('redirect_uri') !== entry.redirectUri) return send(400, { error: 'invalid_grant' });
      return send(200, { access_token: 'at', token_type: 'Bearer', id_token: entry.token(entry.nonce) });
    });
    return undefined;
  }
  return send(404, { error: 'not_found' });
});

// ---------- the app

let base; let server;
test.before(async () => {
  if (!NODE) return;
  provider.listen(0); await new Promise((r) => provider.once('listening', r));
  idp.base = `http://127.0.0.1:${provider.address().port}`;
  server = app.listen(0); await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server?.close(); provider.close(); clock?.resetForTests(); });

const bodies = [];
async function api(method, p, { body, cookie } = {}) {
  const headers = { 'content-type': 'application/json', 'user-agent': 'orw-sso-test/1' };
  if (cookie) headers.cookie = cookie;
  const r = await fetch(base + '/api' + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); bodies.push(text);
  let data = null; try { data = JSON.parse(text); } catch { data = text; }
  const set = r.headers.getSetCookie?.() || [];
  return { status: r.status, data, cookie: set.length ? set[0].split(';')[0] : null };
}
const events = (type) => require('../src/db').all('SELECT * FROM events WHERE type = ? ORDER BY seq', type).map((e) => ({ ...e, data: JSON.parse(e.data) }));

// Runs one whole single sign-on. claims(nonce) gives the ID token claims; opts can change the state,
// drop the cookie or sign the token another way.
async function ssoSignIn(claims, opts = {}) {
  const r1 = await fetch(`${base}/api/sso/start`, { redirect: 'manual' });
  assert.equal(r1.status, 302);
  const to = new URL(r1.headers.get('location'));
  const startCookies = r1.headers.getSetCookie();
  if (!to.href.startsWith(idp.base)) return { start: to, location: to.href };
  const q = Object.fromEntries(to.searchParams);
  const code = crypto.randomBytes(12).toString('hex');
  const signWith = opts.sign || {};
  idp.codes.set(code, {
    challenge: q.code_challenge, nonce: q.nonce, redirectUri: q.redirect_uri,
    token: (nonce) => (opts.rawToken ? opts.rawToken(nonce) : makeToken(claims(nonce), signWith)),
  });
  const cookie = opts.noCookie ? '' : startCookies.map((c) => c.split(';')[0]).join('; ');
  const state = opts.state || q.state;
  const extra = opts.error ? `&error=${opts.error}` : '';
  const r2 = await fetch(`${base}/api/sso/callback?code=${code}&state=${encodeURIComponent(state)}${extra}`, { redirect: 'manual', headers: { cookie } });
  const set = r2.headers.getSetCookie();
  const session = set.map((c) => c.split(';')[0]).find((c) => c.startsWith('orw_session=') && c.length > 'orw_session='.length) || null;
  return { status: r2.status, location: r2.headers.get('location'), session, start: to, startCookies, callbackCookies: set, q };
}
const claimsFor = (over = {}) => (nonce) => ({
  iss: idp.base, aud: CLIENT_ID, sub: 'sub-tech', email: 'tech@example.com', email_verified: true, nonce,
  iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300, ...over,
});

const S = {}; const ID = {};

test('setup: an admin, a tech and a manager', { skip: !NODE }, async () => {
  const setup = await api('POST', '/setup', { body: { shop_name: 'SSO Shop', name: 'Owner', email: 'owner@example.com', password: 'admin-pass-1234', setup_code: 'test-setup-code' } });
  assert.equal(setup.status, 200);
  S.admin = setup.cookie; ID.admin = setup.data.id;
  for (const [role, email] of [['tech', 'tech@example.com'], ['manager', 'Manager@Example.com']]) {
    const u = await api('POST', '/users', { cookie: S.admin, body: { name: role, email, password: `${role}-pass-1234`, role } });
    assert.equal(u.status, 200); ID[role] = u.data.id; assert.equal(u.data.sso, false);
  }
  assert.equal((await api('PUT', '/settings', { cookie: S.admin, body: { limits: { sso_ip: 1000 } } })).status, 200);
});

test('start without single sign-on set up goes back to the staff app with an error code', { skip: !NODE }, async () => {
  const r = await fetch(`${base}/api/sso/start`, { redirect: 'manual' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/#sso-error=not-set-up');
  assert.deepStrictEqual((await api('GET', '/status')).data.sso, { enabled: false });
});

test('settings: checked, the secret is never returned, and on needs an issuer and a client id', { skip: !NODE }, async () => {
  assert.equal((await api('PUT', '/settings', { cookie: S.admin, body: { sso: { enabled: true } } })).status, 400);
  assert.equal((await api('PUT', '/settings', { cookie: S.admin, body: { sso: { issuer: 'not a url' } } })).status, 400);
  assert.equal((await api('PUT', '/settings', { cookie: S.admin, body: { sso: { issuer: `${idp.base}?x=1` } } })).status, 400);
  assert.equal((await api('PUT', '/settings', { cookie: S.admin, body: { sso: { client_secret: 'short' } } })).status, 400);
  assert.equal((await api('PUT', '/settings', { cookie: S.admin, body: { sso: { supplier: 'x' } } })).status, 400);
  assert.equal((await api('PUT', '/settings', { cookie: S.admin, body: { sso: { require_sso: true } } })).status, 400);
  const r = await api('PUT', '/settings', { cookie: S.admin, body: { sso: { issuer: idp.base, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, label: 'Test Provider', enabled: true } } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.sso.ready, true);
  assert.equal(r.data.sso.client_secret_set, true);
  assert.ok(!JSON.stringify(r.data).includes(CLIENT_SECRET));
  assert.ok(!JSON.stringify((await api('GET', '/settings', { cookie: S.admin })).data).includes(CLIENT_SECRET));
  assert.deepStrictEqual((await api('GET', '/status')).data.sso, { enabled: true, label: 'Sign in with Test Provider', required: false });
  // Only admins see or change it.
  const tech = await api('POST', '/login', { body: { email: 'tech@example.com', password: 'tech-pass-1234' } });
  S.techPw = tech.cookie;
  assert.equal((await api('PUT', '/settings', { cookie: S.techPw, body: { sso: { enabled: false } } })).status, 403);
});

test('check reads the provider configuration and keys', { skip: !NODE }, async () => {
  const r = await api('GET', '/sso/check', { cookie: S.admin });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.ok, true);
  assert.equal(r.data.issuer, idp.base);
  assert.equal(r.data.signing_keys, 2);
  assert.equal(r.data.pkce, true);
});

test('a provider that names another issuer is refused', { skip: !NODE }, async () => {
  idp.discoveryIssuer = 'https://someone-else.example.com';
  const r = await api('GET', '/sso/check', { cookie: S.admin });
  idp.discoveryIssuer = null;
  assert.equal(r.status, 502);
  assert.match(r.data.error, /not the issuer address you entered/);
  require('../src/sso').forgetCache();
});

test('start: PKCE S256, state and nonce, and a short HttpOnly state cookie only for /api/sso', { skip: !NODE }, async () => {
  const r = await fetch(`${base}/api/sso/start`, { redirect: 'manual' });
  const to = new URL(r.headers.get('location'));
  assert.equal(`${to.origin}${to.pathname}`, `${idp.base}/authorize`);
  const q = Object.fromEntries(to.searchParams);
  assert.equal(q.response_type, 'code');
  assert.equal(q.client_id, CLIENT_ID);
  assert.equal(q.redirect_uri, `${base}/api/sso/callback`);
  assert.equal(q.scope, 'openid email profile');
  assert.equal(q.code_challenge_method, 'S256');
  assert.match(q.code_challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.match(q.state, /^[A-Za-z0-9_-]{43}$/);
  assert.match(q.nonce, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(!to.href.includes(CLIENT_SECRET));
  const c = r.headers.getSetCookie().find((x) => x.startsWith('orw_sso='));
  assert.match(c, /Path=\/api\/sso/); assert.match(c, /HttpOnly/); assert.match(c, /SameSite=Lax/); assert.match(c, /Max-Age=600/);
});

test('a verified email links the staff member, signs them in and writes one event', { skip: !NODE }, async () => {
  const r = await ssoSignIn(claimsFor());
  assert.equal(r.status, 302);
  assert.equal(r.location, '/#/');
  assert.ok(r.session, 'a session cookie is set');
  assert.ok(r.callbackCookies.some((c) => /^orw_sso=;/.test(c) && /Max-Age=0/.test(c)), `the state cookie is cleared: ${r.callbackCookies.join(' / ')}`);
  const me = await api('GET', '/me', { cookie: r.session });
  assert.equal(me.data.email, 'tech@example.com');
  assert.equal(me.data.sso, true);
  // The token request: the code, the PKCE verifier and HTTP Basic client authentication.
  const call = idp.tokenCalls.at(-1);
  assert.equal(call.form.grant_type, 'authorization_code');
  assert.ok(call.form.code_verifier);
  assert.match(call.auth, /^Basic /);
  const ev = events('user.sso_linked');
  assert.equal(ev.length, 1);
  assert.deepStrictEqual(ev[0].data, { user_id: ID.tech });
  assert.equal(ev[0].actor, `user:${ID.tech}`);
  const users = await api('GET', '/users', { cookie: S.admin });
  assert.equal(users.data.find((u) => u.id === ID.tech).sso, true);
  // Next time the linked account is found by its subject, even after an email change at the provider.
  const again = await ssoSignIn(claimsFor({ email: 'renamed@example.com' }));
  assert.equal(again.location, '/#/');
  assert.equal((await api('GET', '/me', { cookie: again.session })).data.id, ID.tech);
  assert.equal(events('user.sso_linked').length, 1);
});

test('email matching ignores letter case, and an ES256 token works', { skip: !NODE }, async () => {
  const r = await ssoSignIn(claimsFor({ sub: 'sub-manager', email: 'manager@example.com' }), { sign: { alg: 'ES256', kid: 'ec-1', key: ec.privateKey } });
  assert.equal(r.location, '/#/');
  assert.equal((await api('GET', '/me', { cookie: r.session })).data.id, ID.manager);
});

test('another provider account with the same email cannot take over a linked staff member', { skip: !NODE }, async () => {
  const r = await ssoSignIn(claimsFor({ sub: 'sub-intruder' }));
  assert.equal(r.location, '/#sso-error=linked-elsewhere');
  assert.equal(r.session, null);
});

test('bad tokens and bad returns are refused without a session', { skip: !NODE }, async () => {
  const cases = [
    ['wrong audience', claimsFor({ sub: 's1', email: 'owner@example.com', aud: 'someone-else' }), {}, 'token'],
    ['two audiences without azp', claimsFor({ sub: 's1', email: 'owner@example.com', aud: [CLIENT_ID, 'other'] }), {}, 'token'],
    ['wrong issuer', claimsFor({ sub: 's1', email: 'owner@example.com', iss: 'https://evil.example.com' }), {}, 'token'],
    ['expired', claimsFor({ sub: 's1', email: 'owner@example.com', exp: Math.floor(Date.now() / 1000) - 600 }), {}, 'token'],
    ['issued in the future', claimsFor({ sub: 's1', email: 'owner@example.com', iat: Math.floor(Date.now() / 1000) + 3600 }), {}, 'token'],
    ['wrong nonce', (n) => claimsFor({ sub: 's1', email: 'owner@example.com' })(`${n}x`), {}, 'token'],
    ['signed with an unknown key', claimsFor({ sub: 's1', email: 'owner@example.com' }), { sign: { key: rsaOther.privateKey } }, 'token'],
    ['HS256 with the client secret', claimsFor({ sub: 's1', email: 'owner@example.com' }), { sign: { alg: 'HS256' } }, 'token'],
    ['alg none', null, { rawToken: (n) => `${b64({ alg: 'none' })}.${b64(claimsFor({ sub: 's1', email: 'owner@example.com' })(n))}.` }, 'token'],
    ['wrong state', claimsFor({ sub: 's1', email: 'owner@example.com' }), { state: 'A'.repeat(43) }, 'state'],
    ['no state cookie', claimsFor({ sub: 's1', email: 'owner@example.com' }), { noCookie: true }, 'state'],
    ['the provider says no', claimsFor({ sub: 's1', email: 'owner@example.com' }), { error: 'access_denied' }, 'denied'],
    ['unverified email', claimsFor({ sub: 's1', email: 'owner@example.com', email_verified: false }), {}, 'email-not-verified'],
    ['no email', claimsFor({ sub: 's1', email: undefined }), {}, 'no-email'],
    ['no staff member with that email', claimsFor({ sub: 's1', email: 'stranger@example.com' }), {}, 'no-account'],
  ];
  for (const [name, claims, opts, code] of cases) {
    const r = await ssoSignIn(claims, opts);
    assert.equal(r.location, `/#sso-error=${code}`, name);
    assert.equal(r.session, null, name);
  }
  assert.equal(events('user.sso_linked').length, 2);
});

test('an expired state cookie is refused', { skip: !NODE }, async () => {
  const r1 = await fetch(`${base}/api/sso/start`, { redirect: 'manual' });
  const q = Object.fromEntries(new URL(r1.headers.get('location')).searchParams);
  const cookie = r1.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  clock.advanceForTests(11 * 60e3);
  const r2 = await fetch(`${base}/api/sso/callback?code=x&state=${q.state}`, { redirect: 'manual', headers: { cookie } });
  clock.resetForTests();
  assert.equal(r2.headers.get('location'), '/#sso-error=expired');
});

test('trusting unverified email lets a provider without email_verified link by email', { skip: !NODE }, async () => {
  assert.equal((await api('PUT', '/settings', { cookie: S.admin, body: { sso: { trust_unverified_email: true } } })).status, 200);
  const r = await ssoSignIn(claimsFor({ sub: 'sub-owner', email: undefined, email_verified: undefined, preferred_username: 'owner@example.com' }));
  assert.equal(r.location, '/#/');
  assert.equal((await api('GET', '/me', { cookie: r.session })).data.id, ID.admin);
  assert.equal((await api('PUT', '/settings', { cookie: S.admin, body: { sso: { trust_unverified_email: false } } })).status, 200);
});

test('an inactive staff member cannot sign in with single sign-on', { skip: !NODE }, async () => {
  assert.equal((await api('PUT', `/users/${ID.manager}`, { cookie: S.admin, body: { active: false } })).status, 200);
  const r = await ssoSignIn(claimsFor({ sub: 'sub-manager', email: 'manager@example.com' }));
  assert.equal(r.location, '/#sso-error=inactive');
  assert.equal((await api('PUT', `/users/${ID.manager}`, { cookie: S.admin, body: { active: true } })).status, 200);
});

test('with two-step sign in on, single sign-on still asks for the code', { skip: !NODE }, async () => {
  const st = await api('POST', '/me/two-factor/start', { cookie: S.techPw });
  assert.equal(st.status, 200);
  const conf = await api('POST', '/me/two-factor/confirm', { cookie: S.techPw, body: { code: TF.totp(TF.base32Decode(st.data.secret), clock.now()) } });
  assert.equal(conf.status, 200);
  const r = await ssoSignIn(claimsFor());
  assert.equal(r.session, null);
  const m = /^\/#two-factor=(.+)$/.exec(r.location);
  assert.ok(m, r.location);
  clock.advanceForTests(TF.STEP_MS);
  const done = await api('POST', '/login/two-factor', { body: { ticket: decodeURIComponent(m[1]), code: TF.totp(TF.base32Decode(st.data.secret), clock.now()) } });
  clock.resetForTests();
  assert.equal(done.status, 200);
  assert.equal(done.data.id, ID.tech);
  assert.ok(done.cookie);
});

test('single sign-on as the only way in: password sign in works for admins only', { skip: !NODE }, async () => {
  assert.equal((await api('PUT', '/settings', { cookie: S.admin, body: { sso: { require_sso: true } } })).status, 200);
  assert.equal((await api('GET', '/status')).data.sso.required, true);
  const tech = await api('POST', '/login', { body: { email: 'manager@example.com', password: 'manager-pass-1234' } });
  assert.equal(tech.status, 403);
  assert.equal(tech.data.sso_required, true);
  assert.equal(tech.cookie, null);
  // A wrong password still gets the plain answer, so nothing is revealed about the account.
  assert.equal((await api('POST', '/login', { body: { email: 'manager@example.com', password: 'nope-nope-nope' } })).status, 401);
  const admin = await api('POST', '/login', { body: { email: 'owner@example.com', password: 'admin-pass-1234' } });
  assert.equal(admin.status, 200);
  // Turning single sign-on off while it is required is refused until required is off.
  assert.equal((await api('PUT', '/settings', { cookie: S.admin, body: { sso: { enabled: false } } })).status, 400);
  assert.equal((await api('PUT', '/settings', { cookie: S.admin, body: { sso: { require_sso: false } } })).status, 200);
  assert.equal((await api('POST', '/login', { body: { email: 'manager@example.com', password: 'manager-pass-1234' } })).status, 200);
});

test('an admin can add a staff member without a password once single sign-on is ready', { skip: !NODE }, async () => {
  const u = await api('POST', '/users', { cookie: S.admin, body: { name: 'New tech', email: 'new@example.com', role: 'tech' } });
  assert.equal(u.status, 200, JSON.stringify(u.data));
  // No password fits that account.
  for (const pw of ['', 'sso-only', 'anything-at-all']) assert.equal((await api('POST', '/login', { body: { email: 'new@example.com', password: pw } })).status, 401);
  const r = await ssoSignIn(claimsFor({ sub: 'sub-new', email: 'new@example.com' }));
  assert.equal(r.location, '/#/');
});

test('an admin unlinks a staff member; the next single sign-on links again', { skip: !NODE }, async () => {
  assert.equal((await api('POST', `/users/${ID.manager}/sso/unlink`, { cookie: S.admin })).status, 200);
  assert.equal((await api('POST', `/users/${ID.manager}/sso/unlink`, { cookie: S.admin })).status, 400);
  assert.deepStrictEqual(events('user.sso_unlinked').map((e) => e.data), [{ user_id: ID.manager }]);
  const r = await ssoSignIn(claimsFor({ sub: 'sub-manager-2', email: 'manager@example.com' }));
  assert.equal(r.location, '/#/');
});

test('no secret, token or code is ever logged or returned, and nothing names a supplier', { skip: !NODE }, async () => {
  const all = bodies.join('\n') + logged.join('\n');
  assert.ok(!all.includes(CLIENT_SECRET));
  assert.ok(!/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\./.test(all), 'no ID token');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'sso.js'), 'utf8');
  assert.doesNotMatch(src, /supplier|parts4cells|p4c/i);
  // The export never holds the client secret.
  const ex = await fetch(`${base}/api/export/full.json`, { headers: { cookie: S.admin } });
  assert.equal(ex.status, 200);
  assert.ok(!(await ex.text()).includes(CLIENT_SECRET));
});
