// Phase 4: two-step sign in for staff (TOTP, RFC 6238) with recovery codes, admin reset, the shop
// wide requirement and the kiosk leave step. Node only: it reads codes from the clock and moves it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const NODE = !process.env.TEST_URL;
const CODE = 'test-setup-code';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orw-2fa-'));
process.env.SETUP_CODE = CODE;
process.env.PASSWORD_ITERATIONS = '1000';
const app = NODE ? require('../server') : null;
const TF = require('../src/twofactor');
const clock = require('../src/clock');

let base; let server;
test.before(async () => {
  if (!NODE) return;
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server?.close(); clock.resetForTests(); });

const bodies = [];
async function api(method, p, { body, cookie, kiosk, key } = {}) {
  const headers = { 'content-type': 'application/json', 'user-agent': 'orw-2fa-test/1' };
  if (cookie) headers.cookie = cookie;
  if (kiosk) headers.authorization = `Kiosk ${kiosk}`;
  if (key) headers.authorization = `Bearer ${key}`;
  const r = await fetch(base + '/api' + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); bodies.push(text);
  let data = null; try { data = JSON.parse(text); } catch { data = text; }
  const set = r.headers.getSetCookie?.() || [];
  return { status: r.status, data, cookie: set.length ? set[0].split(';')[0] : null };
}
const codeFor = (secret, ms = clock.now()) => TF.totp(TF.base32Decode(secret), ms);
const nextStep = () => clock.advanceForTests(TF.STEP_MS); // a fresh code, since a used one is refused
const events = (type) => require('../src/db').all('SELECT * FROM events WHERE type = ? ORDER BY seq', type).map((e) => ({ ...e, data: JSON.parse(e.data) }));

const PW = { admin: 'admin-pass-1234', tech: 'tech-pass-1234', manager: 'manager-pass-1234' };
const EMAIL = { admin: 'owner@example.com', tech: 'tech@example.com', manager: 'manager@example.com' };
const S = {}; const ID = {}; let secret = ''; let recovery = [];

test('RFC 6238 test vectors (SHA-1, 8 digits) and base32 round trip', () => {
  const key = Buffer.from('12345678901234567890');
  const vectors = [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130']];
  for (const [t, want] of vectors) assert.equal(TF.totp(key, t * 1000, 8), want, `T=${t}`);
  // RFC 4226 appendix D, HOTP 6 digits.
  assert.deepStrictEqual([0, 1, 2, 3, 9].map((c) => TF.hotp(key, c)), ['755224', '287082', '359152', '969429', '520489']);
  assert.equal(TF.base32Encode(Buffer.from('foobar')), 'MZXW6YTBOI');
  assert.deepStrictEqual(TF.base32Decode('mzxw 6ytb-oi'), Buffer.from('foobar'));
});

test('setup, a tech and a manager', { skip: !NODE }, async () => {
  const r = await api('POST', '/setup', { body: { shop_name: 'Test: Shop', name: 'Owner', email: EMAIL.admin, password: PW.admin, setup_code: CODE } });
  assert.equal(r.status, 200); S.admin = r.cookie; ID.admin = r.data.id;
  assert.equal(r.data.two_factor, false);
  for (const role of ['tech', 'manager']) {
    const u = await api('POST', '/users', { cookie: S.admin, body: { name: role, email: EMAIL[role], password: PW[role], role } });
    ID[role] = u.data.id;
    S[role] = (await api('POST', '/login', { body: { email: EMAIL[role], password: PW[role] } })).cookie;
  }
});

test('an API key gets a clear refusal on the two-step routes', { skip: !NODE }, async () => {
  const { key } = (await api('POST', '/api-keys', { cookie: S.admin, body: { name: 'Two-step test' } })).data;
  for (const [method, p] of [['GET', ''], ['POST', '/start'], ['POST', '/confirm'], ['POST', '/disable'], ['POST', '/recovery-codes']]) {
    const r = await api(method, `/me/two-factor${p}`, { key, body: method === 'POST' ? { code: '123456', password: 'x' } : undefined });
    assert.equal(r.status, 400, p);
    assert.match(r.data.error, /Only staff accounts/);
  }
});

test('turning it on: start gives a secret, a wrong code is refused, the right one turns it on', { skip: !NODE }, async () => {
  assert.deepStrictEqual((await api('GET', '/me/two-factor', { cookie: S.tech })).data, { enabled: false, enabled_at: null, recovery_codes_left: 0, required: false });
  const st = await api('POST', '/me/two-factor/start', { cookie: S.tech });
  assert.equal(st.status, 200);
  secret = st.data.secret;
  assert.match(secret, /^[A-Z2-7]{32}$/);
  const uri = new URL(st.data.otpauth_uri);
  assert.equal(uri.protocol, 'otpauth:');
  assert.equal(uri.searchParams.get('secret'), secret);
  assert.equal(uri.searchParams.get('digits'), '6');
  assert.equal(uri.searchParams.get('period'), '30');
  assert.match(uri.searchParams.get('issuer'), /^Test Shop \(OpenRepair Waivers\)$/, 'a colon in the shop name cannot break the label');
  // Not on until confirmed: the password alone still signs in.
  assert.equal((await api('POST', '/login', { body: { email: EMAIL.tech, password: PW.tech } })).data.two_factor, false);
  const bad = await api('POST', '/me/two-factor/confirm', { cookie: S.tech, body: { code: '000000' === codeFor(secret) ? '111111' : '000000' } });
  assert.equal(bad.status, 400);
  const ok = await api('POST', '/me/two-factor/confirm', { cookie: S.tech, body: { code: codeFor(secret) } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  recovery = ok.data.recovery_codes;
  assert.equal(recovery.length, 10);
  for (const c of recovery) assert.match(c, /^[a-z2-7]{5}-[a-z2-7]{5}$/);
  assert.equal(new Set(recovery).size, 10);
  // Other sessions end; this browser gets a fresh cookie.
  assert.ok(ok.cookie);
  assert.equal((await api('GET', '/me', { cookie: S.tech })).status, 401, 'the old session ended');
  S.tech = ok.cookie;
  const me = await api('GET', '/me', { cookie: S.tech });
  assert.equal(me.data.two_factor, true);
  assert.equal((await api('GET', '/me/two-factor', { cookie: S.tech })).data.recovery_codes_left, 10);
  assert.equal((await api('POST', '/me/two-factor/start', { cookie: S.tech })).status, 409, 'cannot start over while on');
  const ev = events('user.two_factor_on');
  assert.equal(ev.length, 1);
  assert.deepStrictEqual(ev[0].data, { user_id: ID.tech });
});

test('signing in takes two steps; the password alone gives no session', { skip: !NODE }, async () => {
  nextStep();
  const first = await api('POST', '/login', { body: { email: EMAIL.tech, password: PW.tech } });
  assert.equal(first.status, 200);
  assert.equal(first.data.two_factor_required, true);
  assert.equal(first.cookie, null, 'no session after the password step');
  assert.equal(first.data.email, undefined, 'nothing about the account before the second step');
  const wrong = await api('POST', '/login/two-factor', { body: { ticket: first.data.ticket, code: codeFor(secret, clock.now() + 10 * TF.STEP_MS) } });
  assert.equal(wrong.status, 401);
  const good = await api('POST', '/login/two-factor', { body: { ticket: first.data.ticket, code: codeFor(secret) } });
  assert.equal(good.status, 200, JSON.stringify(good.data));
  assert.equal(good.data.id, ID.tech);
  assert.ok(good.cookie.startsWith('orw_session='));
  assert.equal((await api('GET', '/me', { cookie: good.cookie })).data.id, ID.tech);
  // The same code is never good twice, even with a new ticket.
  const again = await api('POST', '/login', { body: { email: EMAIL.tech, password: PW.tech } });
  assert.equal((await api('POST', '/login/two-factor', { body: { ticket: again.data.ticket, code: codeFor(secret) } })).status, 401);
  // A code one step old or one step ahead still works (phone clocks drift).
  nextStep(); nextStep();
  const drift = await api('POST', '/login/two-factor', { body: { ticket: again.data.ticket, code: codeFor(secret, clock.now() - TF.STEP_MS) } });
  assert.equal(drift.status, 200);
});

test('a ticket is signed, short lived and ends with a password change', { skip: !NODE }, async () => {
  nextStep();
  const t = (await api('POST', '/login', { body: { email: EMAIL.tech, password: PW.tech } })).data.ticket;
  const parts = t.split('.');
  const forged = [parts[0], String(ID.admin), ...parts.slice(2)].join('.');
  assert.equal((await api('POST', '/login/two-factor', { body: { ticket: forged, code: codeFor(secret) } })).status, 401);
  assert.equal((await api('POST', '/login/two-factor', { body: { ticket: 'nonsense', code: codeFor(secret) } })).status, 401);
  // A session token is not a ticket.
  const session = decodeURIComponent(S.tech.split('=')[1]);
  assert.equal((await api('POST', '/login/two-factor', { body: { ticket: session, code: codeFor(secret) } })).status, 401);
  // A password change (or role change, or deactivation) ends open tickets, like sessions.
  const t3 = (await api('POST', '/login', { body: { email: EMAIL.tech, password: PW.tech } })).data.ticket;
  assert.equal((await api('PUT', `/users/${ID.tech}`, { cookie: S.admin, body: { password: PW.tech } })).status, 200);
  assert.equal((await api('POST', '/login/two-factor', { body: { ticket: t3, code: codeFor(secret) } })).status, 401);
  clock.advanceForTests(5 * 60e3 + 1000);
  assert.equal((await api('POST', '/login/two-factor', { body: { ticket: t, code: codeFor(secret) } })).status, 401, 'expired after 5 minutes');
});

test('wrong codes are limited per staff member', { skip: !NODE }, async () => {
  nextStep();
  const t = (await api('POST', '/login', { body: { email: EMAIL.tech, password: PW.tech } })).data.ticket;
  const wrong = codeFor(secret, clock.now() + 20 * TF.STEP_MS);
  for (let i = 0; i < 5; i++) assert.equal((await api('POST', '/login/two-factor', { body: { ticket: t, code: wrong } })).status, 401);
  const blocked = await api('POST', '/login/two-factor', { body: { ticket: t, code: codeFor(secret) } });
  assert.equal(blocked.status, 429, 'even the right code waits once the limit is reached');
  clock.advanceForTests(15 * 60e3);
  const t2 = (await api('POST', '/login', { body: { email: EMAIL.tech, password: PW.tech } })).data.ticket;
  const ok = await api('POST', '/login/two-factor', { body: { ticket: t2, code: codeFor(secret) } });
  assert.equal(ok.status, 200);
  S.tech = ok.cookie;
});

test('a recovery code signs in once', { skip: !NODE }, async () => {
  const t = (await api('POST', '/login', { body: { email: EMAIL.tech, password: PW.tech } })).data.ticket;
  const r = await api('POST', '/login/two-factor', { body: { ticket: t, code: recovery[0].toUpperCase().replace('-', ' ') } });
  assert.equal(r.status, 200, 'case, spaces and dashes do not matter');
  const t2 = (await api('POST', '/login', { body: { email: EMAIL.tech, password: PW.tech } })).data.ticket;
  assert.equal((await api('POST', '/login/two-factor', { body: { ticket: t2, code: recovery[0] } })).status, 401, 'used once only');
  assert.equal((await api('GET', '/me/two-factor', { cookie: S.tech })).data.recovery_codes_left, 9);
  const ev = events('user.recovery_code_used');
  assert.deepStrictEqual(ev.at(-1).data, { user_id: ID.tech, left: 9 });
  // Only hashes are stored.
  const { all } = require('../src/db');
  const stored = all('SELECT code_hash FROM recovery_codes WHERE user_id = ?', ID.tech).map((x) => x.code_hash);
  for (const c of recovery) assert.ok(!stored.includes(c) && !stored.some((h) => h.includes(c.replace('-', ''))));
});

test('new recovery codes need a current code; the old ones stop working', { skip: !NODE }, async () => {
  nextStep();
  assert.equal((await api('POST', '/me/two-factor/recovery-codes', { cookie: S.tech, body: { code: '12345' } })).status, 400);
  const r = await api('POST', '/me/two-factor/recovery-codes', { cookie: S.tech, body: { code: codeFor(secret) } });
  assert.equal(r.status, 200);
  const t = (await api('POST', '/login', { body: { email: EMAIL.tech, password: PW.tech } })).data.ticket;
  assert.equal((await api('POST', '/login/two-factor', { body: { ticket: t, code: recovery[1] } })).status, 401);
  recovery = r.data.recovery_codes;
  assert.equal((await api('GET', '/me/two-factor', { cookie: S.tech })).data.recovery_codes_left, 10);
  assert.equal(events('user.recovery_codes_made').length, 1);
});

test('kiosk leave asks for the code from a staff member with two-step sign in', { skip: !NODE }, async () => {
  const k = await api('POST', '/kiosks', { cookie: S.manager, body: { name: 'Counter tablet' } });
  assert.equal(k.status, 200, JSON.stringify(k.data));
  const key = k.data.token;
  const noCode = await api('POST', '/kiosk/leave', { kiosk: key, body: { email: EMAIL.tech, password: PW.tech } });
  assert.equal(noCode.status, 401);
  assert.equal(noCode.data.two_factor_required, true);
  assert.equal(noCode.cookie, null);
  nextStep();
  const ok = await api('POST', '/kiosk/leave', { kiosk: key, body: { email: EMAIL.tech, password: PW.tech, code: codeFor(secret) } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.ok(ok.cookie);
});

test('an admin resets a lost phone; a user cannot reset their own that way', { skip: !NODE }, async () => {
  assert.equal((await api('POST', `/users/${ID.tech}/two-factor/reset`, { cookie: S.manager })).status, 403);
  assert.equal((await api('POST', `/users/${ID.admin}/two-factor/reset`, { cookie: S.admin })).status, 400);
  assert.equal((await api('POST', `/users/${ID.manager}/two-factor/reset`, { cookie: S.admin })).status, 400, 'not on for the manager');
  const r = await api('POST', `/users/${ID.tech}/two-factor/reset`, { cookie: S.admin });
  assert.equal(r.status, 200);
  assert.equal((await api('GET', '/me', { cookie: S.tech })).status, 401, 'their sessions end');
  const login = await api('POST', '/login', { body: { email: EMAIL.tech, password: PW.tech } });
  assert.equal(login.data.two_factor, false);
  S.tech = login.cookie;
  assert.deepStrictEqual(events('user.two_factor_off').at(-1).data, { user_id: ID.tech, by: 'admin' });
  const list = (await api('GET', '/users', { cookie: S.admin })).data;
  assert.equal(list.find((u) => u.id === ID.tech).two_factor, false);
});

test('the shop can require it: the admin first, then everyone without it sees only their account page', { skip: !NODE }, async () => {
  const early = await api('PUT', '/settings', { cookie: S.admin, body: { require_two_factor: true } });
  assert.equal(early.status, 409, 'the admin must have it on first');
  assert.equal((await api('PUT', '/settings', { cookie: S.admin, body: { require_two_factor: 'yes' } })).status, 400);
  // The admin turns it on.
  const s = (await api('POST', '/me/two-factor/start', { cookie: S.admin })).data.secret;
  const on = await api('POST', '/me/two-factor/confirm', { cookie: S.admin, body: { code: codeFor(s) } });
  S.admin = on.cookie;
  assert.equal((await api('PUT', '/settings', { cookie: S.admin, body: { require_two_factor: 'yes' } })).status, 400);
  const put = await api('PUT', '/settings', { cookie: S.admin, body: { require_two_factor: true } });
  assert.equal(put.status, 200);
  assert.equal(put.data.require_two_factor, true);
  // The tech has no two-step sign in now: only the account routes answer.
  const me = await api('GET', '/me', { cookie: S.tech });
  assert.equal(me.status, 200);
  assert.equal(me.data.two_factor_setup_required, true);
  const dash = await api('GET', '/dashboard', { cookie: S.tech });
  assert.equal(dash.status, 403);
  assert.equal(dash.data.two_factor_setup_required, true);
  assert.equal((await api('GET', '/signings', { cookie: S.tech })).status, 403);
  assert.equal((await api('GET', '/me/two-factor', { cookie: S.tech })).data.required, true);
  const st = (await api('POST', '/me/two-factor/start', { cookie: S.tech })).data.secret;
  secret = st;
  const conf = await api('POST', '/me/two-factor/confirm', { cookie: S.tech, body: { code: codeFor(st) } });
  S.tech = conf.cookie;
  assert.equal((await api('GET', '/dashboard', { cookie: S.tech })).status, 200);
  assert.equal((await api('GET', '/me', { cookie: S.tech })).data.two_factor_setup_required, false);
  // While required, it cannot be turned off by the user.
  nextStep();
  const off = await api('POST', '/me/two-factor/disable', { cookie: S.tech, body: { password: PW.tech, code: codeFor(st) } });
  assert.equal(off.status, 403);
  // API keys are not staff sign ins and keep working.
  const key = (await api('POST', '/api-keys', { cookie: S.admin, body: { name: 'POS' } })).data.key;
  const viaKey = await fetch(base + '/api/dashboard', { headers: { authorization: `Bearer ${key}` } });
  assert.equal(viaKey.status, 200);
  await api('PUT', '/settings', { cookie: S.admin, body: { require_two_factor: false } });
});

test('turning it off needs the password and a code', { skip: !NODE }, async () => {
  nextStep();
  assert.equal((await api('POST', '/me/two-factor/disable', { cookie: S.tech, body: { password: 'wrong-password', code: codeFor(secret) } })).status, 403);
  assert.equal((await api('POST', '/me/two-factor/disable', { cookie: S.tech, body: { password: PW.tech, code: '000000' === codeFor(secret) ? '111111' : '000000' } })).status, 401);
  const off = await api('POST', '/me/two-factor/disable', { cookie: S.tech, body: { password: PW.tech, code: codeFor(secret) } });
  assert.equal(off.status, 200);
  S.tech = off.cookie;
  assert.equal((await api('GET', '/me', { cookie: S.tech })).data.two_factor, false);
  assert.deepStrictEqual(events('user.two_factor_off').at(-1).data, { user_id: ID.tech, by: 'self' });
});

test('secrets never leave the app: not in answers, events or the full export', { skip: !NODE }, async () => {
  const exp = await fetch(base + '/api/export/full.json', { headers: { cookie: S.admin } });
  const text = await exp.text();
  const data = JSON.parse(text);
  for (const u of data.tables.users) for (const k of ['totp_secret', 'totp_pending', 'totp_last_step', 'password_hash']) assert.ok(!(k in u), k);
  assert.ok(!('recovery_codes' in data.tables));
  const { all } = require('../src/db');
  const secrets = all('SELECT totp_secret FROM users WHERE totp_secret IS NOT NULL').map((x) => x.totp_secret);
  assert.ok(secrets.length >= 1);
  for (const s of secrets) {
    assert.ok(!text.includes(s), 'not in the export');
    for (const e of all('SELECT data FROM events')) assert.ok(!e.data.includes(s), 'not in an event');
  }
  // Answers carry a secret only from start, never afterwards.
  const after = bodies.filter((b) => !b.includes('otpauth_uri'));
  for (const s of secrets) for (const b of after) assert.ok(!b.includes(s));
  // The audit chain still checks.
  assert.equal((await api('GET', '/events/verify', { cookie: S.admin })).data.ok, true);
});
