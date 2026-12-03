// MVP item 9: kiosk mode and QR codes. Runs against a fresh Node server, or against wrangler dev
// with TEST_URL (see test/auth.test.js). Tests that move the clock, change limits or read the
// database are Node only.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CODE = process.env.TEST_SETUP_CODE || 'test-setup-code';
const NODE = !process.env.TEST_URL;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orw-kiosk-'));
if (NODE) { process.env.SETUP_CODE = CODE; process.env.PASSWORD_ITERATIONS = '1000'; }
const app = NODE ? require('../server') : null;
const W = require('../src/sign-wording');
const { read, modulesFromSvg } = require('./qr-read');
const ROOT = path.join(__dirname, '..');

const RUN = crypto.randomBytes(4).readUInt32BE(0);
const TAG = `Kq${(RUN % 46656).toString(36)}`.replace(/[0-9]/g, (d) => 'abcdefghij'[d]);

let base; let server;
const S = {};
async function call(method, p, { body, cookie, kiosk, headers: extra } = {}) {
  const headers = { 'content-type': 'application/json', 'user-agent': 'orw-kiosk-test/1', ...(extra || {}) };
  if (cookie) headers.cookie = cookie;
  if (kiosk) headers.authorization = `Kiosk ${kiosk}`;
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch { data = text; }
  const set = r.headers.getSetCookie?.() || [];
  return { status: r.status, data, text, headers: r.headers, setCookie: set };
}
const api = (m, p, o) => call(m, '/api' + p, o);
const tokenOf = (url) => url.split('/s/')[1];
const DRAWN = { method: 'drawn', width: 320, height: 160, strokes: [
  [[20, 100, 0], [40, 60, 16], [60, 110, 33], [80, 70, 50]],
  [[100, 90, 300], [140, 95, 316], [180, 88, 333]],
] };

let TPL;
const people = {};
test.before(async () => {
  if (app) { server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; } else base = process.env.TEST_URL.replace(/\/$/, '');
  const admin = { name: 'Owner', email: 'owner@example.com', password: 'admin-pass-1234' };
  if ((await api('GET', '/status')).data.setup_required) await api('POST', '/setup', { body: { shop_name: 'Test Shop', ...admin, setup_code: CODE } });
  const login = async (u) => (await api('POST', '/login', { body: u })).setCookie[0].split(';')[0];
  S.admin = await login(admin);
  for (const role of ['manager', 'tech']) {
    const u = { name: `Kiosk ${role}`, email: `kiosk-${role}-${TAG.toLowerCase()}@example.com`, password: `${role}-pass-1234`, role };
    assert.equal((await api('POST', '/users', { cookie: S.admin, body: u })).status, 200);
    people[role] = u;
    S[role] = await login(u);
  }
  const r = await api('POST', '/templates', { cookie: S.admin, body: { name: `Kiosk form ${TAG}`, blocks: [
    { type: 'heading', text: 'Kiosk form' },
    { type: 'paragraph', text: 'For {{customer.name}} at {{shop.name}}.' },
    { type: 'clause', id: 'one', text: 'I have read point one.', ack: 'checkbox', required: true },
    { type: 'signature', id: 'sig', label: 'Customer signature', typed_name_required: true },
  ] } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  TPL = r.data.template.slug;
});
test.after(() => server?.close());

async function addKiosk(name, cookie = S.manager, extra = {}) {
  const r = await api('POST', '/kiosks', { cookie, body: { name, ...extra } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r;
}
async function start(customer, extra = {}, cookie = S.tech) {
  const r = await api('POST', '/signings', { cookie, body: { template: TPL, customer, ...extra } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
}
async function signIt(token) {
  assert.equal((await api('GET', `/sign/${token}`)).status, 200);
  assert.equal((await api('POST', `/sign/${token}/events`, { body: { type: 'consent.accepted', agree: true } })).status, 200);
  assert.equal((await api('POST', `/sign/${token}/events`, { body: { type: 'clause.marked', clause: 'one' } })).status, 200);
  const r = await api('POST', `/sign/${token}/complete`, { body: { typed_name: 'Signed Person', signature: DRAWN, button_label: W.SIGN.sign_button } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
}
async function eventsOf(signingId) {
  return (await api('GET', `/events?signing_id=${signingId}`, { cookie: S.manager })).data.events;
}

test('a manager adds a kiosk: the key is shown once, and the list never holds it', async () => {
  const made = await addKiosk(`Front counter ${TAG}`);
  assert.match(made.data.token, /^orwk_[A-Za-z0-9_-]{32}$/);
  assert.equal(made.data.kiosk.name, `Front counter ${TAG}`);
  assert.equal(made.data.kiosk.active, true);
  const list = await api('GET', '/kiosks', { cookie: S.tech });
  assert.equal(list.status, 200);
  assert.ok(list.data.kiosks.some((k) => k.id === made.data.kiosk.id));
  assert.ok(!list.text.includes(made.data.token), 'the kiosk key is shown only once');
  for (const k of list.data.kiosks) { assert.ok(!('token' in k)); assert.ok(!('token_hash' in k)); }
  const ev = (await api('GET', '/events?type=kiosk.added', { cookie: S.manager })).data.events;
  assert.ok(ev.some((e) => e.data.kiosk_id === made.data.kiosk.id));
  // Bad names are refused.
  for (const name of ['', '   ', 'x'.repeat(61), 'a\u0007b']) assert.equal((await api('POST', '/kiosks', { cookie: S.manager, body: { name } })).status, 400, JSON.stringify(name));
  assert.equal((await api('POST', '/kiosks', { cookie: S.tech, body: { name: 'Tech tablet' } })).status, 403);
});

test('starting kiosk mode on this device signs staff out of this browser only', async () => {
  const made = await addKiosk(`This tablet ${TAG}`, S.manager, { this_device: true });
  const cleared = made.setCookie.find((c) => c.startsWith('orw_session='));
  assert.ok(cleared && /Max-Age=0/.test(cleared), 'the session cookie is cleared on the tablet');
  // The manager's session itself still works on their other devices.
  assert.equal((await api('GET', '/me', { cookie: S.manager })).status, 200);
});

test('a kiosk sees the welcome wording and nothing else; a staff cookie or API key is not a kiosk key', async () => {
  const { data: { token } } = await addKiosk(`Welcome ${TAG}`);
  const me = await api('GET', '/kiosk/me', { kiosk: token });
  assert.equal(me.status, 200);
  assert.equal(me.data.kiosk.name, `Welcome ${TAG}`);
  assert.match(me.data.wording.idle, /^Welcome to .+\. A member of staff will start your document\.$/);
  assert.equal(me.data.wording.leave_button, 'Staff: sign in to leave kiosk mode.');
  assert.equal(me.headers.get('cache-control'), 'no-store');
  assert.deepStrictEqual(Object.keys(me.data).sort(), ['idle_return_ms', 'kiosk', 'poll_ms', 'shop_name', 'wording']);
  assert.deepStrictEqual((await api('GET', '/kiosk/next', { kiosk: token })).data, { token: null });
  // Wrong or missing keys, and staff credentials, are refused.
  for (const opts of [{}, { kiosk: 'orwk_' + 'A'.repeat(32) }, { kiosk: 'nonsense' }, { cookie: S.admin }, { headers: { authorization: `Bearer ${token}` } }]) {
    assert.equal((await api('GET', '/kiosk/next', opts)).status, 401, JSON.stringify(opts));
  }
  // A kiosk key cannot reach staff routes.
  assert.equal((await api('GET', '/signings', { kiosk: token })).status, 401);
  assert.equal((await api('GET', '/signings', { headers: { authorization: `Bearer ${token}` } })).status, 401);
});

test('staff send a signing to a kiosk: the kiosk picks it up once, with a fresh link, and signs it', async () => {
  const { data: { token: key, kiosk } } = await addKiosk(`Counter A ${TAG}`);
  const made = await start({ name: `Kiosk Customer ${TAG}`, phone: '555 0101' }, { channel: 'kiosk', kiosk: kiosk.id });
  assert.equal(made.link, null, 'no link is handed out for a kiosk signing');
  assert.deepStrictEqual(made.kiosk, { id: kiosk.id, name: kiosk.name });
  assert.equal(made.signing.status, 'sent');
  assert.equal(made.signing.kiosk_id, kiosk.id);
  const sent = (await eventsOf(made.signing.id)).find((e) => e.type === 'signing.sent');
  assert.equal(sent.data.via, 'kiosk');
  assert.equal(sent.data.kiosk_id, kiosk.id);

  // Another kiosk does not get it.
  const other = (await addKiosk(`Counter B ${TAG}`)).data.token;
  assert.equal((await api('GET', '/kiosk/next', { kiosk: other })).data.token, null);

  const next = await api('GET', '/kiosk/next', { kiosk: key });
  assert.equal(next.status, 200);
  assert.match(next.data.token, /^[A-Za-z0-9_-]{22}$/);
  assert.ok(!next.text.includes(`Kiosk Customer ${TAG}`), 'the kiosk answer holds no customer data');
  assert.equal((await api('GET', '/kiosk/next', { kiosk: key })).data.token, null, 'picked up once only');

  const done = await signIt(next.data.token);
  assert.equal(done.kiosk, true);
  assert.equal(done.wording.kiosk, W.SIGN.done_kiosk);
  // After the signing the kiosk is back to waiting, and holds nothing from that customer.
  assert.deepStrictEqual((await api('GET', '/kiosk/next', { kiosk: key })).data, { token: null });
  const me = await api('GET', '/kiosk/me', { kiosk: key });
  assert.ok(!me.text.includes(`Kiosk Customer ${TAG}`) && !me.text.includes('555 0101'));
  const view = await api('GET', `/signings/${made.signing.id}`, { cookie: S.tech });
  assert.equal(view.data.signing.status, 'completed');
  assert.deepStrictEqual(view.data.signing.kiosk, { id: kiosk.id, name: kiosk.name });
});

test('a waiting signing can be sent to a kiosk again; the older link stops working when the kiosk picks it up', async () => {
  const { data: { token: key, kiosk } } = await addKiosk(`Resend ${TAG}`);
  const made = await start({ name: `Walked Away ${TAG}` }, { channel: 'link' });
  const oldToken = tokenOf(made.link.url);
  assert.equal((await api('GET', `/sign/${oldToken}`)).status, 200);
  const again = await api('POST', `/signings/${made.signing.id}/kiosk`, { cookie: S.tech, body: { kiosk: kiosk.id } });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  const ev = (await eventsOf(made.signing.id)).filter((e) => e.type === 'signing.sent');
  assert.equal(ev.length, 2);
  assert.equal(ev[1].data.again, true);
  assert.equal(ev[1].data.kiosk_id, kiosk.id);
  const next = await api('GET', '/kiosk/next', { kiosk: key });
  assert.ok(next.data.token && next.data.token !== oldToken);
  assert.equal((await api('GET', `/sign/${oldToken}`)).status, 410, 'the older link no longer works');
  const fresh = await api('GET', `/sign/${next.data.token}`);
  assert.equal(fresh.status, 200);
  assert.equal(fresh.data.kiosk, false, 'the channel stays as the signing was started');

  // A draft sent to a kiosk leaves draft.
  const draft = await start({ name: `Draft ${TAG}` }, { draft: true });
  const sentDraft = await api('POST', `/signings/${draft.signing.id}/kiosk`, { cookie: S.tech, body: { kiosk: kiosk.id } });
  assert.equal(sentDraft.data.signing.status, 'sent');
  assert.ok((await api('GET', '/kiosk/next', { kiosk: key })).data.token);
});

test('void and signed signings are never handed to a kiosk', async () => {
  const { data: { token: key, kiosk } } = await addKiosk(`Void ${TAG}`);
  const a = await start({ name: `Void Me ${TAG}` }, { channel: 'kiosk', kiosk: kiosk.id });
  assert.equal((await api('POST', `/signings/${a.signing.id}/void`, { cookie: S.manager, body: { reason: 'Wrong customer' } })).status, 200);
  assert.equal((await api('GET', '/kiosk/next', { kiosk: key })).data.token, null);
  assert.equal((await api('POST', `/signings/${a.signing.id}/kiosk`, { cookie: S.tech, body: { kiosk: kiosk.id } })).status, 409);
});

test('kiosk input is checked', async () => {
  const { data: { kiosk } } = await addKiosk(`Checks ${TAG}`);
  const bad = [
    [{ channel: 'link', kiosk: kiosk.id }, 400, /channel kiosk/],
    [{ channel: 'kiosk', kiosk: kiosk.id, draft: true }, 400, /draft/],
    [{ channel: 'kiosk', kiosk: 99999999 }, 404, /not found/],
    [{ channel: 'kiosk', kiosk: 'front' }, 400, /id of a kiosk/],
  ];
  for (const [extra, status, msg] of bad) {
    const r = await api('POST', '/signings', { cookie: S.tech, body: { template: TPL, customer: { name: 'A' }, ...extra } });
    assert.equal(r.status, status, JSON.stringify(extra));
    assert.match(r.data.error, msg);
  }
  // The kiosk channel without a kiosk works as before: a link to open on this device.
  const here = await start({ name: `Here ${TAG}` }, { channel: 'kiosk' });
  assert.ok(here.link && here.link.url.includes('/s/'));
  const s = await start({ name: `Pick ${TAG}` }, { channel: 'link' });
  assert.equal((await api('POST', `/signings/${s.signing.id}/kiosk`, { cookie: S.tech, body: {} })).status, 400);
});

test('a revoked kiosk is refused at once, its queue is emptied, and nothing more can be sent to it', async () => {
  const { data: { token: key, kiosk } } = await addKiosk(`Lost tablet ${TAG}`);
  const made = await start({ name: `Queued ${TAG}` }, { channel: 'kiosk', kiosk: kiosk.id });
  assert.equal((await api('DELETE', `/kiosks/${kiosk.id}`, { cookie: S.tech })).status, 403);
  const r = await api('DELETE', `/kiosks/${kiosk.id}`, { cookie: S.manager });
  assert.equal(r.status, 200);
  assert.equal(r.data.kiosk.active, false);
  assert.equal((await api('GET', '/kiosk/me', { kiosk: key })).status, 401);
  assert.equal((await api('GET', '/kiosk/next', { kiosk: key })).status, 401);
  const again = await api('POST', `/signings/${made.signing.id}/kiosk`, { cookie: S.tech, body: { kiosk: kiosk.id } });
  assert.equal(again.status, 409);
  assert.match(again.data.error, /revoked/);
  const ev = (await api('GET', '/events?type=kiosk.revoked', { cookie: S.manager })).data.events;
  assert.ok(ev.some((e) => e.data.kiosk_id === kiosk.id && e.data.how === 'staff'));
  // Revoking twice is fine and writes no second event.
  assert.equal((await api('DELETE', `/kiosks/${kiosk.id}`, { cookie: S.manager })).status, 200);
  const ev2 = (await api('GET', '/events?type=kiosk.revoked', { cookie: S.manager })).data.events.filter((e) => e.data.kiosk_id === kiosk.id);
  assert.equal(ev2.length, 1);
  assert.equal((await api('DELETE', '/kiosks/99999999', { cookie: S.manager })).status, 404);
});

test('leaving kiosk mode needs a staff sign in; it revokes the kiosk and signs the staff member in', async () => {
  const { data: { token: key, kiosk } } = await addKiosk(`Leave ${TAG}`);
  const wrong = await api('POST', '/kiosk/leave', { kiosk: key, body: { email: people.tech.email, password: 'not-the-password' } });
  assert.equal(wrong.status, 401);
  assert.match(wrong.data.error, /Wrong email or password/);
  assert.equal((await api('GET', '/kiosk/me', { kiosk: key })).status, 200, 'a wrong password leaves the kiosk running');
  const ok = await api('POST', '/kiosk/leave', { kiosk: key, body: { email: people.tech.email, password: people.tech.password } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const cookie = ok.setCookie.find((c) => c.startsWith('orw_session='));
  assert.ok(cookie && !/Max-Age=0/.test(cookie));
  assert.equal((await api('GET', '/me', { cookie: cookie.split(';')[0] })).data.email, people.tech.email);
  assert.equal((await api('GET', '/kiosk/me', { kiosk: key })).status, 401);
  const ev = (await api('GET', '/events?type=kiosk.revoked', { cookie: S.manager })).data.events.find((e) => e.data.kiosk_id === kiosk.id);
  assert.equal(ev.data.how, 'left');
  assert.match(ev.actor, /^user:\d+$/);
  assert.ok(!JSON.stringify(ev.data).includes(people.tech.email));
});

test('the QR code returned with a link opens the same signing as the link', async () => {
  const made = await start({ name: `QR Customer ${TAG}` }, { channel: 'qr' });
  assert.equal(made.signing.channel, 'qr');
  const sent = (await eventsOf(made.signing.id)).find((e) => e.type === 'signing.sent');
  assert.equal(sent.data.via, 'qr_shown');
  assert.match(made.link.qr_svg, /^<svg /);
  const fromCode = read(modulesFromSvg(made.link.qr_svg));
  assert.equal(fromCode, made.link.url);
  const opened = await api('GET', `/sign/${tokenOf(fromCode)}`);
  assert.equal(opened.status, 200);
  assert.equal(opened.data.shop_name.length > 0, true);
  // The browser draws the same code from the same file.
  const QR = require('../public/qr');
  assert.equal(QR.toSvg(made.link.url), made.link.qr_svg);
  // A link made by sending a draft carries a code too.
  const draft = await start({ name: `QR Draft ${TAG}` }, { channel: 'qr', draft: true });
  const s = await api('POST', `/signings/${draft.signing.id}/send`, { cookie: S.tech, body: {} });
  assert.equal(read(modulesFromSvg(s.data.link.qr_svg)), s.data.link.url);
});

test('the kiosk page is private, runs no inline script and shows no staff menu or supplier', async () => {
  const page = await call('GET', '/kiosk');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  assert.doesNotMatch(page.text, /<script>|<script [^>]*>[^<]/);
  assert.doesNotMatch(page.text, /data-nav|data-supplier|parts4cells|supplier/i);
  assert.match(page.text, /Staff: sign in to leave kiosk mode\./);
  // The staff app loads the QR writer so the code is drawn in the browser.
  const staff = await call('GET', '/');
  assert.match(staff.text, /<script src="\/qr\.js" defer><\/script>/);
  for (const f of ['public/kiosk.js', 'public/sign.js', 'public/qr.js']) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/, f);
    assert.doesNotMatch(src, /https?:\/\/(?!www\.w3\.org\/2000\/svg)/, `${f} calls no outside address`);
  }
});

test('the sign page goes back to the kiosk after the same idle time the server states', () => {
  const K = require('../src/kiosks');
  const src = fs.readFileSync(path.join(ROOT, 'public/sign.js'), 'utf8');
  const m = src.match(/const IDLE_RETURN_MS = 5 \* 60e3;/);
  assert.ok(m, 'sign.js states IDLE_RETURN_MS');
  assert.equal(K.IDLE_RETURN_MS, 5 * 60e3);
  assert.match(src, /location\.replace\('\/kiosk'\)/);
  const kiosk = fs.readFileSync(path.join(ROOT, 'public/kiosk.js'), 'utf8');
  assert.match(kiosk, /location\.replace\('\/s\/'/);
});

test('kiosk keys are stored only as a hash, and the queue holds no link token', { skip: !NODE }, async () => {
  const db = require('../src/db');
  const { data: { token: key, kiosk } } = await addKiosk(`Hash ${TAG}`);
  const made = await start({ name: `Hash Customer ${TAG}` }, { channel: 'kiosk', kiosk: kiosk.id });
  const rows = JSON.stringify([db.all('SELECT * FROM kiosks'), db.all('SELECT * FROM kiosk_queue')]);
  assert.ok(!rows.includes(key));
  assert.deepStrictEqual(Object.keys(db.get('SELECT * FROM kiosk_queue WHERE signing_id = ?', made.signing.id)).sort(), ['kiosk_id', 'queued_at', 'signing_id']);
  const { token } = (await api('GET', '/kiosk/next', { kiosk: key })).data;
  assert.equal(db.get('SELECT token_hash FROM signings WHERE id = ?', made.signing.id).token_hash, require('../src/signings').tokenHash(token));
  assert.ok(!JSON.stringify(db.all('SELECT * FROM signings')).includes(token));
});

test('an expired signing in a kiosk queue is dropped, not handed out', { skip: !NODE }, async () => {
  const clock = require('../src/clock');
  const { data: { token: key, kiosk } } = await addKiosk(`Expiry ${TAG}`);
  const made = await start({ name: `Late ${TAG}` }, { channel: 'kiosk', kiosk: kiosk.id });
  clock.advanceForTests(48 * 3600e3 + 1000);
  try {
    assert.equal((await api('GET', '/kiosk/next', { kiosk: key })).data.token, null);
    assert.equal((await api('GET', `/signings/${made.signing.id}`, { cookie: S.tech })).data.signing.status, 'expired');
  } finally { clock.resetForTests(); }
});

test('kiosk requests are rate limited per kiosk', { skip: !NODE }, async () => {
  const limits = require('../src/limits');
  const { data: { token: key } } = await addKiosk(`Limit ${TAG}`);
  limits.setLimit('kiosk_token', 3);
  try {
    for (let i = 0; i < 3; i++) assert.equal((await api('GET', '/kiosk/next', { kiosk: key })).status, 200);
    const r = await api('GET', '/kiosk/next', { kiosk: key });
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) > 0);
  } finally { limits.setLimit('kiosk_token', limits.DEFAULTS.kiosk_token[0]); }
});
