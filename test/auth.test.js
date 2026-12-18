// MVP item 3: setup, login, roles, sessions, throttling and API keys.
// Runs against a fresh Node server, or against wrangler dev with TEST_URL. For wrangler dev use a
// fresh state folder and the test setup code:
//   npx wrangler dev --persist-to "$(mktemp -d)" --var SETUP_CODE:test-setup-code
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CODE = process.env.TEST_SETUP_CODE || 'test-setup-code';
const NODE = !process.env.TEST_URL;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orw-auth-'));
if (NODE) { process.env.SETUP_CODE = CODE; process.env.PASSWORD_ITERATIONS = '1000'; }
const app = NODE ? require('../server') : null;

// Capture every log line, so a test can prove no password is ever logged.
const logged = [];
for (const k of ['log', 'error', 'warn', 'info']) {
  const orig = console[k];
  console[k] = (...a) => { logged.push(a.map(String).join(' ')); orig.apply(console, a); };
}

let base; let server;
test.before(async () => {
  if (!app) { base = process.env.TEST_URL.replace(/\/$/, ''); return; }
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server?.close());

const bodies = []; // every response body, checked for passwords at the end
async function call(method, p, { body, cookie, key } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = cookie;
  if (key) headers.authorization = `Bearer ${key}`;
  const r = await fetch(base + '/api' + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  bodies.push(text);
  let data = null; try { data = JSON.parse(text); } catch { data = text; }
  const set = r.headers.getSetCookie?.() || [];
  return { status: r.status, data, cookie: set.length ? set[0].split(';')[0] : null, headers: r.headers };
}

const PW = { admin: 'admin-pass-1234', manager: 'manager-pass-1234', tech: 'tech-pass-1234' };
const EMAIL = { admin: 'owner@example.com', manager: 'manager@example.com', tech: 'tech@example.com' };
const S = {}; // session cookies by role
let ids = {};

test('status says setup is needed and a code is required', async () => {
  const r = await call('GET', '/status');
  assert.equal(r.status, 200);
  assert.equal(r.data.setup_required, true);
  assert.equal(r.data.setup_code_required, true);
});

test('setup without the right setup code is refused', async () => {
  const body = { shop_name: 'Test Shop', name: 'Owner', email: EMAIL.admin, password: PW.admin };
  assert.equal((await call('POST', '/setup', { body })).status, 403);
  assert.equal((await call('POST', '/setup', { body: { ...body, setup_code: 'wrong' } })).status, 403);
  assert.equal((await call('GET', '/status')).data.setup_required, true);
});

test('first visitor becomes admin, and a second visitor cannot', async () => {
  const r = await call('POST', '/setup', { body: { shop_name: 'Test Shop', name: 'Owner', email: EMAIL.admin, password: PW.admin, setup_code: CODE } });
  assert.equal(r.status, 200);
  assert.equal(r.data.role, 'admin');
  assert.ok(r.cookie && r.cookie.startsWith('orw_session='));
  S.admin = r.cookie; ids.admin = r.data.id;
  const again = await call('POST', '/setup', { body: { name: 'Intruder', email: 'x@example.com', password: 'whatever-123', setup_code: CODE } });
  assert.equal(again.status, 403);
  const st = await call('GET', '/status');
  assert.equal(st.data.setup_required, false);
  assert.equal(st.data.setup_code_required, false);
  assert.equal(st.data.shop_name, 'Test Shop');
});

test('admin adds a manager and a tech; both can log in', async () => {
  for (const role of ['manager', 'tech']) {
    const r = await call('POST', '/users', { cookie: S.admin, body: { name: role, email: EMAIL[role], password: PW[role], role } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    ids[role] = r.data.id;
    const l = await call('POST', '/login', { body: { email: EMAIL[role].toUpperCase(), password: PW[role] } });
    assert.equal(l.status, 200);
    assert.equal(l.data.role, role);
    S[role] = l.cookie;
  }
  const me = await call('GET', '/me', { cookie: S.tech });
  assert.equal(me.data.email, EMAIL.tech);
});

test('bad input is refused with a clear message', async () => {
  const cases = [
    [{ name: 'A', email: 'not-an-email', password: 'long-enough-1' }, /valid email/],
    [{ name: 'A', email: 'a@example.com', password: 'short' }, /at least 8/],
    [{ name: 'A', email: 'a@example.com', password: 'long-enough-1', role: 'owner' }, /Role must be/],
    [{ name: 'A', email: EMAIL.tech, password: 'long-enough-1' }, /already exists/],
  ];
  for (const [body, msg] of cases) {
    const r = await call('POST', '/users', { cookie: S.admin, body });
    assert.equal(r.status, 400);
    assert.match(r.data.error, msg);
  }
  // The last active admin cannot be demoted.
  const r = await call('PUT', `/users/${ids.admin}`, { cookie: S.admin, body: { role: 'tech' } });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /at least one active admin/);
});

test('wrong password fails and is throttled after 10 tries, with Retry-After', async () => {
  const email = 'nobody@example.com';
  for (let i = 0; i < 10; i++) {
    const r = await call('POST', '/login', { body: { email, password: 'wrong-' + i } });
    assert.equal(r.status, 401);
    assert.equal(r.data.error, 'Wrong email or password');
  }
  const r = await call('POST', '/login', { body: { email, password: 'wrong' } });
  assert.equal(r.status, 429);
  assert.equal(r.data.error, 'Too many attempts. Try again in 15 minutes.');
  assert.ok(Number(r.headers.get('retry-after')) > 0);
  // Another email from the same address is not locked out by this one.
  assert.equal((await call('POST', '/login', { body: { email: EMAIL.tech, password: PW.tech } })).status, 200);
});

test('throttle lifts after the window, and a good login resets the count', { skip: !NODE }, async () => {
  const clock = require('../src/clock');
  const email = EMAIL.manager;
  for (let i = 0; i < 9; i++) assert.equal((await call('POST', '/login', { body: { email, password: 'nope' } })).status, 401);
  assert.equal((await call('POST', '/login', { body: { email, password: PW.manager } })).status, 200); // resets
  for (let i = 0; i < 10; i++) assert.equal((await call('POST', '/login', { body: { email, password: 'nope' } })).status, 401);
  assert.equal((await call('POST', '/login', { body: { email, password: PW.manager } })).status, 429);
  clock.advanceForTests(16 * 60e3);
  try {
    assert.equal((await call('POST', '/login', { body: { email, password: PW.manager } })).status, 200);
    assert.equal((await call('POST', '/login', { body: { email: 'nobody@example.com', password: 'x' } })).status, 401);
  } finally { /* the clock stays moved; sessions are 14 days so nothing below depends on it */ }
});

test('limits: a changed limit takes effect at once, and zero is refused', { skip: !NODE }, () => {
  const limits = require('../src/limits');
  assert.throws(() => limits.setLimit('login_email_ip', 0), /1 or more/);
  assert.throws(() => limits.setLimit('login_email_ip', -5), /1 or more/);
  assert.throws(() => limits.setLimit('nope', 5), /Unknown limit/);
  limits.setLimit('sign_token', 2);
  limits.hit('sign_token', 't1'); limits.hit('sign_token', 't1');
  assert.throws(() => limits.hit('sign_token', 't1'), (e) => e.status === 429 && Number(e.headers['Retry-After']) > 0);
  limits.setLimit('sign_token', 3);
  limits.hit('sign_token', 't1');
  limits.setLimit('sign_token', limits.DEFAULTS.sign_token[0]); // back to the default for later tests
});

test('a tampered or unsigned session cookie is rejected', async () => {
  const [name, value] = S.tech.split('=');
  const parts = decodeURIComponent(value).split('.');
  const asAdmin = [String(ids.admin), parts[1], parts[2], parts[3]].join('.');
  const longer = [parts[0], parts[1], String(Number(parts[2]) + 1e9), parts[3]].join('.');
  for (const v of [asAdmin, longer, parts.slice(0, 3).join('.'), 'garbage']) {
    const r = await call('GET', '/me', { cookie: `${name}=${encodeURIComponent(v)}` });
    assert.equal(r.status, 401, v);
  }
  assert.equal((await call('GET', '/me')).status, 401);
});

// Expected result per route and caller: 'ok' means not refused by auth (any status but 401/403).
const MATRIX = [
  ['GET', '/status', { none: 'ok' }],
  ['POST', '/setup', { none: 403 }], // already set up
  ['POST', '/login', { none: 401 }], // public, but an empty body is a wrong email or password
  ['POST', '/logout', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['GET', '/me', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  // Two-step sign in (phase 4). The second login step is public but needs a ticket.
  ['POST', '/login/two-factor', { none: 401 }],
  ['GET', '/me/two-factor', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['POST', '/me/two-factor/start', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['POST', '/me/two-factor/confirm', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['POST', '/me/two-factor/disable', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['POST', '/me/two-factor/recovery-codes', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['POST', '/users/:id/two-factor/reset', { none: 401, tech: 403, manager: 403, admin: 'ok' }],
  // Single sign-on (phase 4). Both browser steps are public and answer with a redirect, here back
  // to the staff app because single sign-on is not set up.
  ['GET', '/sso/start', { none: 'ok' }],
  ['GET', '/sso/callback', { none: 'ok' }],
  ['GET', '/sso/check', { none: 401, tech: 403, manager: 403, admin: 'ok' }],
  ['POST', '/users/:id/sso/unlink', { none: 401, tech: 403, manager: 403, admin: 'ok' }],
  ['GET', '/dashboard', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['GET', '/users', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['POST', '/users', { none: 401, tech: 403, manager: 403, admin: 'ok' }],
  ['PUT', '/users/:id', { none: 401, tech: 403, manager: 403, admin: 'ok' }],
  ['GET', '/api-keys', { none: 401, tech: 403, manager: 403, admin: 'ok' }],
  ['POST', '/api-keys', { none: 401, tech: 403, manager: 403, admin: 'ok' }],
  ['DELETE', '/api-keys/:id', { none: 401, tech: 403, manager: 403, admin: 'ok' }],
  ['GET', '/templates', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['GET', '/templates/:id', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['GET', '/templates/:id/versions/:version', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['POST', '/templates', { none: 401, tech: 403, manager: 'ok', admin: 'ok' }],
  ['PUT', '/templates/:id', { none: 401, tech: 403, manager: 'ok', admin: 'ok' }],
  ['POST', '/templates/:id/versions', { none: 401, tech: 403, manager: 'ok', admin: 'ok' }],
  ['POST', '/templates/check', { none: 401, tech: 403, manager: 'ok', admin: 'ok' }],
  ['GET', '/templates/:id/draft', { none: 401, tech: 403, manager: 'ok', admin: 'ok' }],
  ['PUT', '/templates/:id/draft', { none: 401, tech: 403, manager: 'ok', admin: 'ok' }],
  ['DELETE', '/templates/:id/draft', { none: 401, tech: 403, manager: 'ok', admin: 'ok' }],
  // Waiver validity and re-sign prompts (phase 4).
  ['PUT', '/templates/:id/validity', { none: 401, tech: 403, manager: 'ok', admin: 'ok' }],
  ['GET', '/waivers/check', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['GET', '/waivers/expiring', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['GET', '/events', { none: 401, tech: 403, manager: 'ok', admin: 'ok' }],
  ['GET', '/events/verify', { none: 401, tech: 403, manager: 'ok', admin: 'ok' }],
  ['POST', '/events/trim', { none: 401, tech: 403, manager: 403, admin: 'ok' }],
  ['GET', '/signings', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['POST', '/signings', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['GET', '/signings/:id', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['POST', '/signings/:id/send', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['POST', '/signings/:id/void', { none: 401, tech: 403, manager: 'ok', admin: 'ok' }],
  ['POST', '/signings/:id/notes', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  // Device condition record (phase 4).
  ['PUT', '/signings/:id/condition', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['POST', '/signings/:id/photos', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['GET', '/signings/:id/photos/:photo', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['DELETE', '/signings/:id/photos/:photo', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['GET', '/records/:id', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['GET', '/records/:id/pdf', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['GET', '/records/:id/audit.pdf', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['POST', '/signings/:id/kiosk', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['POST', '/signings/:id/email', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['POST', '/signings/:id/sms', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['GET', '/offline-held', { none: 401, tech: 403, manager: 'ok', admin: 'ok' }],
  // Settings, webhooks and the delivery log (MVP items 13 to 16), and exports (item 17).
  ['GET', '/settings', { none: 401, tech: 403, manager: 403, admin: 'ok' }],
  ['PUT', '/settings', { none: 401, tech: 403, manager: 403, admin: 'ok' }],
  ['POST', '/settings/sms/test', { none: 401, tech: 403, manager: 403, admin: 'ok' }],
  ['GET', '/webhooks', { none: 401, tech: 403, manager: 403, admin: 'ok' }],
  ['POST', '/webhooks', { none: 401, tech: 403, manager: 403, admin: 'ok' }],
  ['PUT', '/webhooks/:id', { none: 401, tech: 403, manager: 403, admin: 'ok' }],
  ['DELETE', '/webhooks/:id', { none: 401, tech: 403, manager: 403, admin: 'ok' }],
  ['POST', '/webhooks/:id/test', { none: 401, tech: 403, manager: 403, admin: 'ok' }],
  ['GET', '/deliveries', { none: 401, tech: 403, manager: 'ok', admin: 'ok' }],
  ['POST', '/deliveries/:id/retry', { none: 401, tech: 403, manager: 'ok', admin: 'ok' }],
  ['GET', '/export/signings.csv', { none: 401, tech: 403, manager: 'ok', admin: 'ok' }],
  ['GET', '/export/full.json', { none: 401, tech: 403, manager: 403, admin: 'ok' }],
  ['GET', '/export/template.csv', { none: 401, tech: 403, manager: 'ok', admin: 'ok' }],
  ['GET', '/export/copies.zip', { none: 401, tech: 403, manager: 'ok', admin: 'ok' }],
  ['GET', '/kiosks', { none: 401, tech: 'ok', manager: 'ok', admin: 'ok' }],
  ['POST', '/kiosks', { none: 401, tech: 403, manager: 'ok', admin: 'ok' }],
  ['DELETE', '/kiosks/:id', { none: 401, tech: 403, manager: 'ok', admin: 'ok' }],
  // Kiosk routes take only a kiosk key (Authorization: Kiosk orwk_...). A staff cookie is not one.
  ['GET', '/kiosk/me', { none: 401, tech: 401, admin: 401 }],
  ['GET', '/kiosk/next', { none: 401, tech: 401, admin: 401 }],
  ['POST', '/kiosk/leave', { none: 401, tech: 401, admin: 401 }],
  // Public customer routes: an unknown link gets 410 whoever asks.
  ['GET', '/sign/:token', { none: 410, tech: 410 }],
  ['POST', '/sign/:token/events', { none: 410, tech: 410 }],
  ['POST', '/sign/:token/complete', { none: 410, tech: 410 }],
  // A kiosk sync without a sync id is refused before the link is looked at.
  ['POST', '/sign/:token/sync', { none: 400, tech: 400 }],
  ['GET', '/sign/:token/pdf', { none: 410, tech: 410 }],
  ['GET', '/sign/:token/photos/:photo', { none: 410, tech: 410 }],
  // The public verify page: a code that does not exist gets 404 whoever asks.
  ['GET', '/verify/:code', { none: 404, tech: 404 }],
  ['POST', '/verify/:code/check', { none: 404, tech: 404 }],
];

test('every API route has a row in the role matrix, and no route touches a supplier', { skip: !NODE }, () => {
  const { routeTable } = require('../src/api');
  const have = routeTable().map((r) => `${r.method} ${r.path}`).sort();
  assert.deepStrictEqual(have, MATRIX.map(([m, p]) => `${m} ${p}`).sort());
  for (const r of routeTable()) assert.doesNotMatch(r.path, /supplier|parts4cells|p4c/i);
});

test('role matrix: each route answers each caller as expected', async () => {
  for (const [method, p, expect] of MATRIX) {
    if (p === '/logout') continue; // has its own test below, since it ends the session
    const url = p.replace(':id', '999999').replace(':version', '1');
    const body = method === 'GET' ? undefined : {};
    for (const [who, want] of Object.entries(expect)) {
      const r = await call(method, url, { body, cookie: who === 'none' ? undefined : S[who] });
      if (want === 'ok') assert.ok(![401, 403].includes(r.status), `${who} ${method} ${p} got ${r.status}`);
      else assert.equal(r.status, want, `${who} ${method} ${p}`);
    }
  }
});

test('API keys: orw_ prefix, shown once, stored hashed; read only and revoked keys are limited', async () => {
  const full = await call('POST', '/api-keys', { cookie: S.admin, body: { name: 'Front desk tablet' } });
  const ro = await call('POST', '/api-keys', { cookie: S.admin, body: { name: 'Reports', read_only: true } });
  assert.equal(full.status, 200);
  assert.match(full.data.key, /^orw_[A-Za-z0-9_-]{32}$/);
  const list = await call('GET', '/api-keys', { cookie: S.admin });
  assert.ok(!JSON.stringify(list.data).includes(full.data.key), 'the key is shown only once');
  assert.ok(list.data.every((k) => !('key' in k) && !('key_hash' in k)));

  assert.equal((await call('GET', '/me', { key: full.data.key })).data.role, 'manager');
  assert.equal((await call('GET', '/users', { key: full.data.key })).status, 200);
  assert.equal((await call('POST', '/users', { key: full.data.key, body: {} })).status, 403); // admin only
  assert.equal((await call('GET', '/users', { key: ro.data.key })).status, 200);
  const roWrite = await call('POST', '/logout', { key: ro.data.key, body: {} });
  assert.equal(roWrite.status, 403);
  assert.match(roWrite.data.error, /read only/);

  assert.equal((await call('DELETE', `/api-keys/${full.data.id}`, { cookie: S.admin })).status, 200);
  assert.equal((await call('GET', '/me', { key: full.data.key })).status, 401);
  const after = await call('GET', '/api-keys', { cookie: S.admin });
  assert.ok(after.data.find((k) => k.id === full.data.id).revoked_at);
  assert.equal((await call('GET', '/me', { key: 'orw_madeup' })).status, 401);
  assert.equal((await call('GET', '/me', { key: 'orp_' + full.data.key.slice(4) })).status, 401);

  if (NODE) {
    const { all } = require('../src/db');
    const crypto = require('node:crypto');
    const rows = all('SELECT key_hash FROM api_keys');
    const want = crypto.createHash('sha256').update(ro.data.key).digest('hex');
    assert.ok(rows.some((r) => r.key_hash === want));
    assert.ok(rows.every((r) => !r.key_hash.startsWith('orw_')));
  }
});

test('cookie writes from another site are blocked', async () => {
  const r = await fetch(base + '/api/users', { method: 'POST', headers: { 'content-type': 'application/json', cookie: S.admin, origin: 'https://evil.example' }, body: '{}' });
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error, 'Cross-site request blocked');
});

test('role change and logout end the old sessions', async () => {
  const before = S.manager;
  assert.equal((await call('PUT', `/users/${ids.manager}`, { cookie: S.admin, body: { role: 'tech' } })).status, 200);
  assert.equal((await call('GET', '/me', { cookie: before })).status, 401);
  const l = await call('POST', '/login', { body: { email: EMAIL.manager, password: PW.manager } });
  assert.equal(l.data.role, 'tech');
  assert.equal((await call('POST', '/logout', { cookie: l.cookie, body: {} })).status, 200);
  assert.equal((await call('GET', '/me', { cookie: l.cookie })).status, 401);
  // A deactivated user cannot log in.
  assert.equal((await call('PUT', `/users/${ids.tech}`, { cookie: S.admin, body: { active: false } })).status, 200);
  assert.equal((await call('POST', '/login', { body: { email: EMAIL.tech, password: PW.tech } })).status, 401);
});

test('passwords never appear in a response or a log line, and are stored hashed', () => {
  for (const pw of Object.values(PW)) {
    for (const b of bodies) assert.ok(!b.includes(pw), 'password in a response');
    for (const l of logged) assert.ok(!l.includes(pw), 'password in a log line');
  }
  for (const b of bodies) assert.ok(!/password_hash|pbkdf2\$/.test(b), 'hash in a response');
  if (NODE) {
    const { all } = require('../src/db');
    for (const u of all('SELECT password_hash FROM users')) assert.match(u.password_hash, /^pbkdf2\$\d+\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  }
});
