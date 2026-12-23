// MVP items 13, 14 and 16: email, webhooks and the OpenRepairPOS ticket note, against a local stub
// server, so no test calls the network. Node only: it moves the clock and reads the database.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const NODE = !process.env.TEST_URL;
const CODE = 'test-setup-code';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orw-conn-'));
process.env.SETUP_CODE = CODE;
process.env.PASSWORD_ITERATIONS = '1000';
process.env.ORW_ALLOW_PRIVATE_URLS = '1'; // the stub server runs on 127.0.0.1
const app = NODE ? require('../server') : null;
const W = require('../src/sign-wording');

let base; let server; let stub; let stubBase;
const S = {};
const got = []; // every request the stub received
let respond = () => [200, '{}'];

async function call(method, p, { body, cookie } = {}) {
  const headers = { 'content-type': 'application/json', 'user-agent': 'orw-conn-test/1' };
  if (cookie) headers.cookie = cookie;
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch { data = text; }
  const set = r.headers.getSetCookie?.() || [];
  return { status: r.status, data, cookie: set.length ? set[0].split(';')[0] : null };
}
const api = (m, p, o) => call(m, '/api' + p, o);
const sign = (m, token, p = '', body) => api(m, `/sign/${encodeURIComponent(token)}${p}`, { body });
const tokenOf = (link) => link.url.split('/s/')[1];
const DRAWN = { method: 'drawn', width: 320, height: 160, strokes: [[[10, 10, 0], [40, 60, 16], [80, 30, 33]], [[100, 90, 300], [140, 95, 316], [180, 88, 333]]] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`); await sleep(20); }
}

let TPL;
test.before(async () => {
  if (!NODE) return;
  stub = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rec = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      got.push(rec);
      const [code, body, headers] = respond(rec);
      if (code === 'hang') return; // never answers
      res.writeHead(code, { 'content-type': 'application/json', ...(headers || {}) });
      res.end(body);
    });
  }).listen(0);
  await new Promise((r) => stub.once('listening', r));
  stubBase = `http://127.0.0.1:${stub.address().port}`;
  process.env.RESEND_API_URL = `${stubBase}/resend/emails`;

  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
  const admin = { name: 'Owner', email: 'owner@example.com', password: 'admin-pass-1234' };
  await api('POST', '/setup', { body: { shop_name: 'Test Shop', ...admin, setup_code: CODE } });
  S.admin = (await api('POST', '/login', { body: admin })).cookie;
  const tech = { name: 'Tech', email: 'tech@example.com', password: 'tech-pass-1234', role: 'tech' };
  await api('POST', '/users', { cookie: S.admin, body: tech });
  S.tech = (await api('POST', '/login', { body: tech })).cookie;
  const t = await api('POST', '/templates', { cookie: S.admin, body: { name: 'Connector test form', blocks: [
    { type: 'heading', text: 'Connector test form' },
    { type: 'clause', id: 'one', text: 'I have read point one.', ack: 'checkbox', required: true },
    { type: 'signature', id: 'sig', label: 'Customer signature', typed_name_required: true },
  ] } });
  assert.equal(t.status, 200, JSON.stringify(t.data));
  TPL = t.data.template.slug;
});
test.after(() => { server?.close(); stub?.closeAllConnections?.(); stub?.close(); });

async function startAndSign(extra = {}) {
  const made = await api('POST', '/signings', { cookie: S.tech, body: {
    template: TPL, customer: { name: 'Sam Carter', phone: '555 0100', email: 'sam@example.com' }, device: { make: 'Phone Maker', model: 'Model 13' }, ticket_number: 'T-1001', ...extra,
  } });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  const token = tokenOf(made.data.link);
  await sign('GET', token);
  await sign('POST', token, '/events', { type: 'consent.accepted', agree: true });
  await sign('POST', token, '/events', { type: 'clause.marked', clause: 'one' });
  const done = await sign('POST', token, '/complete', { typed_name: 'Sam Carter', signature: DRAWN, button_label: W.SIGN.sign_button });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  return { made: made.data, done: done.data };
}

test('with no connector set up, signing works and nothing is queued or sent', { skip: !NODE }, async () => {
  const db = require('../src/db');
  await startAndSign();
  await sleep(100);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM outbox').n, 0);
  assert.equal(got.length, 0);
});

test('outbound addresses: https only and no private network address', { skip: !NODE }, () => {
  const CN = require('../src/connectors');
  delete process.env.ORW_ALLOW_PRIVATE_URLS;
  for (const bad of ['http://example.com/x', 'https://localhost/x', 'https://127.0.0.1/x', 'https://10.0.0.5/x', 'https://192.168.1.2/x', 'https://172.20.0.1/x', 'https://169.254.169.254/x', 'https://[::1]/x', 'https://printer.local/x', 'https://localhost./x', 'https://printer.local./x', 'https://[fe80::1]/x', 'https://[fe90::1]/x', 'https://router/x', 'https://user:pw@example.com/x', 'ftp://example.com/']) {
    assert.throws(() => CN.checkUrl(bad, 'Webhook address'), /Webhook address/, bad);
  }
  assert.equal(CN.checkUrl('https://hooks.example.com/in', 'Webhook address'), 'https://hooks.example.com/in');
  process.env.ORW_ALLOW_PRIVATE_URLS = '1';
});

test('settings: secrets are never returned, only whether they are set; unknown keys refused', { skip: !NODE }, async () => {
  const put = await api('PUT', '/settings', { cookie: S.admin, body: { email: { from: 'Test Shop <repairs@example.com>', api_key: 're_test_key_123456' }, openrepairpos: { url: `${stubBase}/pos`, api_key: 'orp_test_key_123456' } } });
  assert.equal(put.status, 200, JSON.stringify(put.data));
  const read = await api('GET', '/settings', { cookie: S.admin });
  const text = JSON.stringify(read.data);
  assert.ok(!text.includes('re_test_key_123456') && !text.includes('orp_test_key_123456'));
  assert.equal(read.data.email.key_set, true);
  assert.equal(read.data.email.ready, true);
  assert.equal(read.data.openrepairpos.ready, true);
  assert.doesNotMatch(text, /supplier|parts4cells|p4c/i);
  assert.equal((await api('PUT', '/settings', { cookie: S.admin, body: { supplier: 'Other' } })).status, 400);
  assert.equal((await api('PUT', '/settings', { cookie: S.admin, body: { link_hours: 0 } })).status, 400);
  assert.equal((await api('PUT', '/settings', { cookie: S.admin, body: { limits: { login_ip: 0 } } })).status, 400);
});

test('after signing: the customer gets the signed copy by email and the ticket gets a note', { skip: !NODE }, async () => {
  got.length = 0;
  respond = (r) => {
    if (r.url.startsWith('/pos/api/tickets?')) return [200, JSON.stringify([{ id: 77, number: 'T-1001' }, { id: 78, number: 'T-10010' }])];
    return [200, '{"id":"ok"}'];
  };
  const { done } = await startAndSign();
  await waitFor(() => got.find((r) => r.url === '/resend/emails') && got.find((r) => r.url === '/pos/api/tickets/77/notes'), 'email and note');
  const mail = got.find((r) => r.url === '/resend/emails');
  assert.equal(mail.headers.authorization, 'Bearer re_test_key_123456');
  const m = JSON.parse(mail.body);
  assert.deepStrictEqual(m.to, ['sam@example.com']);
  assert.equal(m.from, 'Test Shop <repairs@example.com>');
  assert.match(m.text, new RegExp(done.verify_code));
  assert.equal(m.attachments.length, 1);
  assert.ok(Buffer.from(m.attachments[0].content, 'base64').subarray(0, 5).toString() === '%PDF-');
  assert.doesNotMatch(mail.body, /parts4cells|p4c/i);
  const note = got.find((r) => r.url === '/pos/api/tickets/77/notes');
  assert.equal(note.headers.authorization, 'Bearer orp_test_key_123456');
  const n = JSON.parse(note.body);
  assert.equal(n.type, 'internal');
  assert.ok(n.body.includes(done.record_hash) && n.body.includes(`/verify/${done.verify_code}`));
  assert.ok(!n.body.includes('sam@example.com') && !n.body.includes('555 0100'), 'no customer contact details in the note');
  const ev = await api('GET', `/events?signing_id=${(await api('GET', `/records/${done.record_id}`, { cookie: S.admin })).data.signing_id}&limit=500`, { cookie: S.admin });
  await waitFor(async () => true, 'events');
  const types = ev.data.events.map((e) => e.type);
  assert.ok(types.includes('record.sealed'));
  await waitFor(() => require('../src/db').get("SELECT COUNT(*) AS n FROM events WHERE type IN ('copy.sent', 'pos.attached')").n >= 2, 'copy.sent and pos.attached');
});

test('a ticket number OpenRepairPOS does not know is retried, then fails, and the signing stays complete', { skip: !NODE }, async () => {
  const clock = require('../src/clock');
  const CN = require('../src/connectors');
  const db = require('../src/db');
  respond = (r) => (r.url.startsWith('/pos/api/tickets?') ? [200, '[]'] : [200, '{}']);
  const { done } = await startAndSign({ ticket_number: 'NOPE-1', customer: { name: 'Lee' } });
  const rec = db.get('SELECT signing_id FROM records WHERE id = ?', done.record_id);
  const row = await waitFor(() => { const r = db.get("SELECT * FROM outbox WHERE kind = 'pos' AND signing_id = ?", rec.signing_id); return r && r.tries >= 1 && r; }, 'first try');
  for (let i = 0; i < 4; i++) { clock.advanceForTests(2 * 3600e3); await CN.runDue(); }
  const final = db.get('SELECT * FROM outbox WHERE id = ?', row.id);
  assert.equal(final.state, 'failed');
  assert.equal(final.tries, CN.OTHER_WAITS.length);
  assert.match(final.last_error, /was not found/);
  assert.equal(db.get('SELECT status FROM signings WHERE id = ?', rec.signing_id).status, 'completed');
  // Retry now starts a fresh run.
  assert.equal((await api('POST', `/deliveries/${row.id}/retry`, { cookie: S.admin })).status, 200);
  assert.equal(db.get('SELECT state, tries FROM outbox WHERE id = ?', row.id).state, 'pending');
  db.run("UPDATE outbox SET state = 'cancelled' WHERE id = ?", row.id);
});

test('the signing link by email: sent with a fresh link; without email set up it says so', { skip: !NODE }, async () => {
  got.length = 0;
  respond = () => [200, '{"id":"x"}'];
  const made = await api('POST', '/signings', { cookie: S.tech, body: { template: TPL, draft: true, customer: { name: 'Ana', email: 'ana@example.com' } } });
  const r = await api('POST', `/signings/${made.data.signing.id}/email`, { cookie: S.tech });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.email.sent, true);
  const mail = got.find((x) => x.url === '/resend/emails');
  const m = JSON.parse(mail.body);
  assert.deepStrictEqual(m.to, ['ana@example.com']);
  assert.ok(m.text.includes(r.data.link.url));
  assert.equal((await sign('GET', tokenOf(r.data.link))).status, 200);
  // Sending again makes a fresh link; the older one stops working.
  const again = await api('POST', `/signings/${made.data.signing.id}/email`, { cookie: S.tech });
  assert.notEqual(again.data.link.url, r.data.link.url);
  assert.equal((await sign('GET', tokenOf(r.data.link))).status, 410);
  // A provider error is shown, and the link is still returned.
  respond = () => [500, '{}'];
  const bad = await api('POST', `/signings/${made.data.signing.id}/email`, { cookie: S.tech });
  assert.equal(bad.data.email.sent, false);
  assert.ok(bad.data.link.url);
  // No email on the signing.
  const noMail = await api('POST', '/signings', { cookie: S.tech, body: { template: TPL, draft: true, customer: { name: 'No Mail' } } });
  assert.equal((await api('POST', `/signings/${noMail.data.signing.id}/email`, { cookie: S.tech })).status, 409);
  // Email switched off.
  await api('PUT', '/settings', { cookie: S.admin, body: { email: { api_key: '' } } });
  const off = await api('POST', `/signings/${made.data.signing.id}/email`, { cookie: S.tech });
  assert.equal(off.status, 409);
  assert.match(off.data.error, /Email is not set up/);
  await api('PUT', '/settings', { cookie: S.admin, body: { openrepairpos: { url: '' } } });
});

test('webhooks: signed with HMAC over id.timestamp.body, filtered by event, no personal data or supplier field', { skip: !NODE }, async () => {
  got.length = 0;
  respond = () => [200, '{}'];
  const bad = await api('POST', '/webhooks', { cookie: S.admin, body: { url: `${stubBase}/hook`, events: ['nope'] } });
  assert.equal(bad.status, 400);
  const w = await api('POST', '/webhooks', { cookie: S.admin, body: { url: `${stubBase}/hook`, events: ['signing.created', 'signing.completed'] } });
  assert.equal(w.status, 200, JSON.stringify(w.data));
  const secret = w.data.secret;
  assert.match(secret, /^whsec_/);
  assert.ok(!JSON.stringify((await api('GET', '/webhooks', { cookie: S.admin })).data).includes(secret), 'the secret is shown once');
  const { done } = await startAndSign();
  const hooks = await waitFor(() => { const h = got.filter((r) => r.url === '/hook'); return h.length >= 2 && h; }, 'two webhook calls');
  assert.deepStrictEqual(hooks.map((h) => JSON.parse(h.body).type), ['signing.created', 'signing.completed']);
  for (const h of hooks) {
    const id = h.headers['x-openrepair-waivers-id'];
    const ts = h.headers['x-openrepair-waivers-timestamp'];
    const want = 'sha256=' + crypto.createHmac('sha256', secret).update(`${id}.${ts}.${h.body}`).digest('hex');
    assert.equal(h.headers['x-openrepair-waivers-signature'], want);
    assert.equal(JSON.parse(h.body).id, id);
    assert.doesNotMatch(h.body, /Sam Carter|sam@example\.com|555 0100|supplier|parts4cells|p4c/i);
  }
  const completed = JSON.parse(hooks[1].body);
  assert.equal(completed.data.record.record_hash, done.record_hash);
  assert.equal(completed.data.signing.status, 'completed');
  await api('DELETE', `/webhooks/${w.data.webhook.id}`, { cookie: S.admin });
});

test('webhook retries: a stub that fails 7 times then answers 200 sees exactly 8 tries on the planned schedule, with the same id', { skip: !NODE }, async () => {
  const clock = require('../src/clock');
  const CN = require('../src/connectors');
  const db = require('../src/db');
  got.length = 0;
  let fails = 7;
  respond = (r) => (r.url === '/flaky' ? (fails-- > 0 ? [503, '{}'] : [200, '{}']) : [200, '{}']);
  const w = await api('POST', '/webhooks', { cookie: S.admin, body: { url: `${stubBase}/flaky`, events: ['signing.created'] } });
  const made = await api('POST', '/signings', { cookie: S.tech, body: { template: TPL, draft: true, customer: { name: 'Retry' } } });
  assert.equal(made.status, 200);
  const row = await waitFor(() => db.get("SELECT o.* FROM outbox o JOIN delivery_log l ON l.outbox_id = o.id WHERE o.kind = 'webhook' AND o.target_id = ?", w.data.webhook.id), 'first try');
  const times = [Date.parse(db.get('SELECT at FROM delivery_log WHERE outbox_id = ? ORDER BY id LIMIT 1', row.id).at)];
  for (let i = 1; i < CN.WEBHOOK_WAITS.length; i++) {
    const next = Date.parse(db.get('SELECT next_at FROM outbox WHERE id = ?', row.id).next_at);
    const wait = next - times[times.length - 1];
    assert.ok(wait >= CN.WEBHOOK_WAITS[i] && wait <= CN.WEBHOOK_WAITS[i] * 1.1 + 2000, `wait before try ${i + 1}: ${wait}`);
    clock.advanceForTests(next - require('../src/clock').now() + 1);
    await CN.runDue();
    times.push(require('../src/clock').now());
  }
  const calls = got.filter((r) => r.url === '/flaky');
  assert.equal(calls.length, 8);
  assert.equal(new Set(calls.map((c) => c.headers['x-openrepair-waivers-id'])).size, 1, 'same id on every try');
  assert.equal(db.get('SELECT state FROM outbox WHERE id = ?', row.id).state, 'sent');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM delivery_log WHERE outbox_id = ?', row.id).n, 8);
  await api('DELETE', `/webhooks/${w.data.webhook.id}`, { cookie: S.admin });
});

test('webhooks: a redirect is not followed, and 410 Gone pauses the endpoint', { skip: !NODE }, async () => {
  const db = require('../src/db');
  got.length = 0;
  respond = (r) => (r.url === '/moved' ? [302, '', { location: `${stubBase}/elsewhere` }] : r.url === '/gone' ? [410, '{}'] : [200, '{}']);
  const moved = await api('POST', '/webhooks', { cookie: S.admin, body: { url: `${stubBase}/moved`, events: ['signing.created'] } });
  const gone = await api('POST', '/webhooks', { cookie: S.admin, body: { url: `${stubBase}/gone`, events: ['signing.created'] } });
  await api('POST', '/signings', { cookie: S.tech, body: { template: TPL, draft: true, customer: { name: 'Redirect' } } });
  await waitFor(() => got.some((r) => r.url === '/moved') && got.some((r) => r.url === '/gone') && db.get('SELECT active FROM webhooks WHERE id = ?', gone.data.webhook.id).active === 0, 'calls');
  await sleep(50);
  assert.ok(!got.some((r) => r.url === '/elsewhere'), 'redirect not followed');
  assert.match(db.get("SELECT last_error FROM outbox WHERE target_id = ? AND kind = 'webhook'", moved.data.webhook.id).last_error, /Redirects are not followed/);
  const list = (await api('GET', '/webhooks', { cookie: S.admin })).data.webhooks;
  const g = list.find((x) => x.id === gone.data.webhook.id);
  assert.equal(g.active, false);
  assert.match(g.paused_reason, /410/);
  // Resume in Settings.
  assert.equal((await api('PUT', `/webhooks/${g.id}`, { cookie: S.admin, body: { active: true } })).data.active, true);
  for (const x of [moved, gone]) await api('DELETE', `/webhooks/${x.data.webhook.id}`, { cookie: S.admin });
});

test('a slow endpoint does not delay the signing response', { skip: !NODE }, async () => {
  respond = (r) => (r.url === '/slow' ? ['hang'] : [200, '{}']);
  const w = await api('POST', '/webhooks', { cookie: S.admin, body: { url: `${stubBase}/slow`, events: ['signing.created'] } });
  const t0 = Date.now();
  const made = await api('POST', '/signings', { cookie: S.tech, body: { template: TPL, draft: true, customer: { name: 'Slow' } } });
  assert.equal(made.status, 200);
  assert.ok(Date.now() - t0 < 2000);
  await api('DELETE', `/webhooks/${w.data.webhook.id}`, { cookie: S.admin });
});
