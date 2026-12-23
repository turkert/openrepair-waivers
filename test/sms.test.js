// Phase 4: the signing link by text message, through Twilio or the shop's own SMS gateway, against a
// local stub server, so no test calls the network. Node only: it reads the database and sets
// environment variables.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const NODE = !process.env.TEST_URL;
const CODE = 'test-setup-code';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orw-sms-'));
process.env.SETUP_CODE = CODE;
process.env.PASSWORD_ITERATIONS = '1000';
process.env.ORW_ALLOW_PRIVATE_URLS = '1'; // the stub server runs on 127.0.0.1
const app = NODE ? require('../server') : null;
const SMS = require('../src/sms');

let base; let server; let stub; let stubBase;
const S = {};
const got = [];
let respond = () => [201, '{"sid":"SMxx"}'];

async function call(method, p, { body, cookie } = {}) {
  const headers = { 'content-type': 'application/json', 'user-agent': 'orw-sms-test/1' };
  if (cookie) headers.cookie = cookie;
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch { data = text; }
  const set = r.headers.getSetCookie?.() || [];
  return { status: r.status, data, cookie: set.length ? set[0].split(';')[0] : null };
}
const api = (m, p, o) => call(m, '/api' + p, o);
const tokenOf = (link) => link.url.split('/s/')[1];
const SID = 'AC' + 'a1'.repeat(16);
const TOKEN = 'b2'.repeat(16);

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
      res.writeHead(code, { 'content-type': 'application/json', ...(headers || {}) });
      res.end(body);
    });
  }).listen(0);
  await new Promise((r) => stub.once('listening', r));
  stubBase = `http://127.0.0.1:${stub.address().port}`;
  process.env.TWILIO_API_URL = `${stubBase}/twilio`;

  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
  const admin = { name: 'Owner', email: 'owner@example.com', password: 'admin-pass-1234' };
  await api('POST', '/setup', { body: { shop_name: 'Text Shop', ...admin, setup_code: CODE } });
  S.admin = (await api('POST', '/login', { body: admin })).cookie;
  const tech = { name: 'Tech', email: 'tech@example.com', password: 'tech-pass-1234', role: 'tech' };
  await api('POST', '/users', { cookie: S.admin, body: tech });
  S.tech = (await api('POST', '/login', { body: tech })).cookie;
  const t = await api('POST', '/templates', { cookie: S.admin, body: { name: 'Text message test form', blocks: [
    { type: 'heading', text: 'Text message test form' },
    { type: 'clause', id: 'one', text: 'I have read point one.', ack: 'checkbox', required: true },
    { type: 'signature', id: 'sig', label: 'Customer signature', typed_name_required: true },
  ] } });
  assert.equal(t.status, 200, JSON.stringify(t.data));
  TPL = t.data.template.slug;
});
test.after(() => { server?.close(); stub?.closeAllConnections?.(); stub?.close(); });

const draft = (customer, extra = {}) => api('POST', '/signings', { cookie: S.tech, body: { template: TPL, draft: true, customer, ...extra } });

test('phone numbers: the country code form, with the shop default for numbers typed without one', () => {
  assert.equal(SMS.toE164('+44 7700 900123', ''), '+447700900123');
  assert.equal(SMS.toE164('0044 (7700) 900-123', ''), '+447700900123');
  assert.equal(SMS.toE164('07700 900123', '+44'), '+447700900123');
  assert.equal(SMS.toE164('0532 123 45 67', '+90'), '+905321234567');
  assert.equal(SMS.toE164('(555) 010-0199', '+1'), '+15550100199');
  assert.throws(() => SMS.toE164('07700 900123', ''), /country code/);
  assert.throws(() => SMS.toE164('', '+44'), /Add the customer phone/);
  assert.throws(() => SMS.toE164('call me', '+44'), /digits/);
  assert.throws(() => SMS.toE164('+12', ''), /full phone number/);
  assert.throws(() => SMS.toE164('+0 7700 900123', ''), /full phone number/);
});

test('the text: shop, document, ticket, link and expiry, short, with no supplier', () => {
  const t = SMS.linkText({ shop: 'Text Shop', document: 'Repair terms', ticket: 'T-9', url: 'https://x.example/s/abc', expiresAt: '2026-12-16T18:05:00.000Z' });
  assert.equal(t, 'Text Shop: please read and sign "Repair terms" for ticket T-9. Your private link: https://x.example/s/abc It works once and expires 2026-12-16 18:05 UTC.');
  const long = SMS.linkText({ shop: 'S', document: 'D'.repeat(200), url: 'https://x.example/s/abc', expiresAt: '2026-12-16T18:05:00.000Z' });
  assert.ok(long.includes(`"${'D'.repeat(57)}..."`));
  assert.ok(long.length <= SMS.BODY_MAX);
  assert.doesNotMatch(t + long, /supplier|parts4cells|utm_/i);
});

test('settings: checked, secrets never returned, unknown keys refused; not set up means nothing is sent', { skip: !NODE }, async () => {
  const off = await draft({ name: 'Off', phone: '+447700900123' });
  const r = await api('POST', `/signings/${off.data.signing.id}/sms`, { cookie: S.tech });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /Text messages are not set up/);
  assert.equal((await api('GET', '/status')).data.sms_ready, false);
  for (const bad of [
    { provider: 'carrier-pigeon' }, { twilio_account_sid: 'AB123' }, { from: '12' }, { from: 'This name is far too long' },
    { webhook_url: 'ftp://x.example' }, { country_code: '44a' }, { twilio_auth_token: 'short' }, { supplier: 'Other' }, { parts_supplier: 'x' },
  ]) {
    const p = await api('PUT', '/settings', { cookie: S.admin, body: { sms: bad } });
    assert.equal(p.status, 400, JSON.stringify(bad));
  }
  const put = await api('PUT', '/settings', { cookie: S.admin, body: { sms: { provider: 'twilio', twilio_account_sid: SID, twilio_auth_token: TOKEN, from: '+44 7700 900000', country_code: '44' } } });
  assert.equal(put.status, 200, JSON.stringify(put.data));
  const read = await api('GET', '/settings', { cookie: S.admin });
  const text = JSON.stringify(read.data);
  assert.ok(!text.includes(TOKEN));
  assert.equal(read.data.sms.auth_token_set, true);
  assert.equal(read.data.sms.from, '+447700900000');
  assert.equal(read.data.sms.country_code, '+44');
  assert.equal(read.data.sms.ready, true);
  assert.doesNotMatch(JSON.stringify(read.data.sms), /supplier|parts4cells|p4c/i);
  assert.equal((await api('GET', '/status')).data.sms_ready, true);
  // A sender name keeps its space.
  assert.equal((await api('PUT', '/settings', { cookie: S.admin, body: { sms: { from: 'Text Shop' } } })).data.sms.from, 'Text Shop');
  await api('PUT', '/settings', { cookie: S.admin, body: { sms: { from: '+447700900000' } } });
  // The full export never holds the token.
  const ex = await api('GET', '/export/full.json', { cookie: S.admin });
  assert.equal(ex.status, 200);
  assert.ok(!JSON.stringify(ex.data).includes(TOKEN));
});

test('Twilio: the link goes out in a text; sending again makes a fresh link and the older one stops working', { skip: !NODE }, async () => {
  got.length = 0;
  respond = () => [201, '{"sid":"SMxx"}'];
  const db = require('../src/db');
  const made = await draft({ name: 'Ana', phone: '07700 900123' }, { ticket_number: 'T-77' });
  const r = await api('POST', `/signings/${made.data.signing.id}/sms`, { cookie: S.tech });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepStrictEqual(r.data.sms, { sent: true, to: '+447700900123' });
  assert.equal(r.data.signing.status, 'sent');
  const msg = got.find((x) => x.url === `/twilio/2010-04-01/Accounts/${SID}/Messages.json`);
  assert.ok(msg, 'Twilio was called');
  assert.equal(msg.method, 'POST');
  assert.equal(msg.headers.authorization, `Basic ${Buffer.from(`${SID}:${TOKEN}`).toString('base64')}`);
  assert.match(msg.headers['content-type'], /application\/x-www-form-urlencoded/);
  const form = new URLSearchParams(msg.body);
  assert.equal(form.get('To'), '+447700900123');
  assert.equal(form.get('From'), '+447700900000');
  assert.ok(form.get('Body').includes(r.data.link.url));
  assert.match(form.get('Body'), /^Text Shop: please read and sign "Text message test form" for ticket T-77\./);
  assert.equal((await api('GET', `/sign/${tokenOf(r.data.link)}`)).status, 200);
  // The event says it went by text, with no phone number in it.
  const ev = db.all("SELECT data FROM events WHERE type = 'signing.sent' AND signing_id = ?", made.data.signing.id);
  assert.equal(JSON.parse(ev[0].data).via, 'sms');
  assert.doesNotMatch(ev[0].data, /7700/);
  // Again: a fresh link, the older one is gone.
  const again = await api('POST', `/signings/${made.data.signing.id}/sms`, { cookie: S.tech });
  assert.notEqual(again.data.link.url, r.data.link.url);
  assert.equal((await api('GET', `/sign/${tokenOf(r.data.link)}`)).status, 410);
  assert.equal(JSON.parse(db.all("SELECT data FROM events WHERE type = 'signing.sent' AND signing_id = ? ORDER BY seq", made.data.signing.id)[1].data).again, true);
  // A Messaging Service SID goes as MessagingServiceSid.
  got.length = 0;
  const mg = 'MG' + 'c3'.repeat(16);
  await api('PUT', '/settings', { cookie: S.admin, body: { sms: { from: mg } } });
  await api('POST', `/signings/${made.data.signing.id}/sms`, { cookie: S.tech });
  const f2 = new URLSearchParams(got[0].body);
  assert.equal(f2.get('MessagingServiceSid'), mg);
  assert.equal(f2.get('From'), null);
  await api('PUT', '/settings', { cookie: S.admin, body: { sms: { from: '+447700900000' } } });
});

test('a provider failure shows a plain message and still gives the link to copy', { skip: !NODE }, async () => {
  const made = await draft({ name: 'Bo', phone: '+15550100199' });
  respond = () => [500, '{}'];
  const bad = await api('POST', `/signings/${made.data.signing.id}/sms`, { cookie: S.tech });
  assert.equal(bad.status, 200);
  assert.equal(bad.data.sms.sent, false);
  assert.match(bad.data.sms.error, /answered 500/);
  assert.ok(bad.data.link.url);
  respond = () => [401, '{}'];
  const refused = await api('POST', `/signings/${made.data.signing.id}/sms`, { cookie: S.tech });
  assert.match(refused.data.sms.error, /refused the account details/);
  respond = () => [201, '{}'];
});

test('a phone that cannot take a text changes nothing: no link, no event', { skip: !NODE }, async () => {
  const db = require('../src/db');
  await api('PUT', '/settings', { cookie: S.admin, body: { sms: { country_code: '' } } });
  const noCc = await draft({ name: 'Cy', phone: '07700 900555' });
  const r = await api('POST', `/signings/${noCc.data.signing.id}/sms`, { cookie: S.tech });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /country code/);
  const noPhone = await draft({ name: 'Di' });
  assert.equal((await api('POST', `/signings/${noPhone.data.signing.id}/sms`, { cookie: S.tech })).status, 409);
  for (const id of [noCc.data.signing.id, noPhone.data.signing.id]) {
    assert.equal(db.get('SELECT status FROM signings WHERE id = ?', id).status, 'draft');
    assert.equal(db.get("SELECT COUNT(*) AS n FROM events WHERE type = 'signing.sent' AND signing_id = ?", id).n, 0);
  }
  await api('PUT', '/settings', { cookie: S.admin, body: { sms: { country_code: '+44' } } });
});

test('your own SMS gateway: JSON with a bearer token, no redirects followed', { skip: !NODE }, async () => {
  got.length = 0;
  respond = () => [200, '{}'];
  const put = await api('PUT', '/settings', { cookie: S.admin, body: { sms: { provider: 'webhook', webhook_url: `${stubBase}/gateway`, webhook_token: 'gw-token-123456' } } });
  assert.equal(put.status, 200, JSON.stringify(put.data));
  assert.ok(!JSON.stringify(put.data).includes('gw-token-123456'));
  const made = await draft({ name: 'Ed', phone: '+905321234567' });
  const r = await api('POST', `/signings/${made.data.signing.id}/sms`, { cookie: S.tech });
  assert.equal(r.data.sms.sent, true);
  const hit = got.find((x) => x.url === '/gateway');
  assert.equal(hit.headers.authorization, 'Bearer gw-token-123456');
  const body = JSON.parse(hit.body);
  assert.deepStrictEqual(Object.keys(body).sort(), ['body', 'to', 'type']);
  assert.equal(body.type, 'sms');
  assert.equal(body.to, '+905321234567');
  assert.ok(body.body.includes(r.data.link.url));
  respond = () => [302, '{}', { location: 'https://elsewhere.example/' }];
  const redirect = await api('POST', `/signings/${made.data.signing.id}/sms`, { cookie: S.tech });
  assert.equal(redirect.data.sms.sent, false);
  assert.match(redirect.data.sms.error, /redirect/);
  assert.equal(got.filter((x) => x.url !== '/gateway').length, 0, 'the redirect was not followed');
  respond = () => [201, '{}'];
});

test('the test text and the per staff limit', { skip: !NODE }, async () => {
  got.length = 0;
  const t = await api('POST', '/settings/sms/test', { cookie: S.admin, body: { to: '07700 900321' } });
  assert.equal(t.status, 200, JSON.stringify(t.data));
  assert.deepStrictEqual(t.data.sms, { sent: true, to: '+447700900321' });
  assert.match(JSON.parse(got[0].body).body, /^Test message from OpenRepair Waivers for Text Shop\./);
  await api('PUT', '/settings', { cookie: S.admin, body: { limits: { sms_user: 2 } } });
  const made = await draft({ name: 'Fi', phone: '+447700900999' });
  const codes = [];
  for (let i = 0; i < 3; i++) codes.push((await api('POST', `/signings/${made.data.signing.id}/sms`, { cookie: S.tech })).status);
  // The tech sent more than 2 texts in earlier tests this hour, so every one is refused, and refused
  // before any link is made or any text is sent.
  assert.deepStrictEqual(codes, [429, 429, 429]);
  const db = require('../src/db');
  assert.equal(db.get('SELECT status FROM signings WHERE id = ?', made.data.signing.id).status, 'draft');
  await api('PUT', '/settings', { cookie: S.admin, body: { limits: { sms_user: 30 } } });
  assert.equal((await api('POST', `/signings/${made.data.signing.id}/sms`, { cookie: S.tech })).status, 200);
});

test('deployment variables, the same names as OpenRepairPOS, win over saved values', { skip: !NODE }, async () => {
  const db = require('../src/db');
  db.run("DELETE FROM settings WHERE key = 'sms_provider'");
  process.env.TWILIO_SID = 'AC' + 'd4'.repeat(16);
  process.env.TWILIO_TOKEN = 'env-token-1234567';
  process.env.TWILIO_FROM = '+15550109999';
  try {
    const c = SMS.config();
    assert.equal(c.provider, 'twilio');
    assert.equal(c.sid, process.env.TWILIO_SID);
    assert.equal(c.from, '+15550109999');
    const read = (await api('GET', '/settings', { cookie: S.admin })).data.sms;
    assert.equal(read.from_environment, true);
    assert.ok(!JSON.stringify(read).includes('env-token-1234567'));
  } finally {
    delete process.env.TWILIO_SID; delete process.env.TWILIO_TOKEN; delete process.env.TWILIO_FROM;
  }
});

test('MCP: send_signing_link takes by sms', () => {
  const { toolList } = require('../src/mcp');
  const t = toolList().find((x) => x.name === 'send_signing_link');
  assert.deepStrictEqual(t.inputSchema.properties.by.enum, ['email', 'sms', 'link']);
});
