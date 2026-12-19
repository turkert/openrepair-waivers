// Other people signing the same document (phase 4, 2026-12-19): a parent or guardian, a device
// owner or another person signs on the same screen after the customer. Runs against a fresh Node
// server, or against wrangler dev with TEST_URL (see test/auth.test.js). Tests that read the
// database or the source files are Node only.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CODE = process.env.TEST_SETUP_CODE || 'test-setup-code';
const NODE = !process.env.TEST_URL;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orw-signers-'));
if (NODE) { process.env.SETUP_CODE = CODE; process.env.PASSWORD_ITERATIONS = '1000'; }
const app = NODE ? require('../server') : null;
const { canonical } = require('../src/canonical');
const W = require('../src/sign-wording');
const ROOT = path.join(__dirname, '..');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

let base; let server;
const S = {};
async function call(method, p, { body, cookie, raw, type, headers: extra } = {}) {
  const headers = { 'user-agent': 'orw-signers-test/1', ...(extra || {}) };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (raw !== undefined) headers['content-type'] = type || 'application/pdf';
  if (cookie) headers.cookie = cookie;
  const r = await fetch(base + p, { method, headers, body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body) });
  const buf = Buffer.from(await r.arrayBuffer());
  let data = null;
  try { data = JSON.parse(buf.toString('utf8')); } catch { data = null; }
  const set = r.headers.getSetCookie?.() || [];
  return { status: r.status, data, buf, headers: r.headers, cookie: set.length ? set[0].split(';')[0] : null };
}
const api = (m, p, o) => call(m, '/api' + p, o);
const sign = (m, token, p = '', body) => api(m, `/sign/${encodeURIComponent(token)}${p}`, { body });
const tokenOf = (link) => link.url.split('/s/')[1];

const DRAWN = { method: 'drawn', width: 320, height: 160, strokes: [
  [[20, 100, 0], [40, 60, 16], [60, 110, 33], [80, 70, 50]],
  [[100, 90, 300], [140, 95, 316], [180, 88, 333]],
] };
const DRAWN2 = { method: 'drawn', width: 300, height: 150, strokes: [
  [[10, 80, 0], [60, 40, 20], [110, 90, 40], [160, 50, 60]],
  [[170, 70, 400], [220, 75, 420], [260, 60, 440]],
] };
const OTHERS = [{ role: 'guardian', name: 'Pat  Carter ' }, { role: 'owner', name: 'Lee Brook' }];

let FORM;
test.before(async () => {
  if (app) { server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; } else base = process.env.TEST_URL.replace(/\/$/, '');
  const admin = { name: 'Owner', email: 'owner@example.com', password: 'admin-pass-1234' };
  if ((await api('GET', '/status')).data.setup_required) await api('POST', '/setup', { body: { shop_name: 'Test Shop', ...admin, setup_code: CODE } });
  S.admin = (await api('POST', '/login', { body: admin })).cookie;
  const u = { name: 'Signers tech', email: 'signers-tech@example.com', password: 'tech-pass-1234', role: 'tech' };
  await api('POST', '/users', { cookie: S.admin, body: u });
  S.tech = (await api('POST', '/login', { body: u })).cookie;
  assert.ok(S.admin && S.tech, 'could not sign in');
  const t = await api('POST', '/templates', { cookie: S.admin, body: { name: `Signers test form ${Date.now()}`, blocks: [
    { type: 'heading', text: 'Signers test form' },
    { type: 'clause', id: 'one', text: 'I have read point one.', ack: 'checkbox', required: true },
    { type: 'signature', id: 'sig', label: 'Customer signature', typed_name_required: false },
  ] } });
  assert.equal(t.status, 200, JSON.stringify(t.data));
  FORM = t.data.template.slug;
});
test.after(() => server?.close());

async function start(extra = {}) {
  const r = await api('POST', '/signings', { cookie: S.tech, body: {
    template: FORM, channel: 'qr', customer: { name: 'Sam Young', phone: '555 0177' }, device: { make: 'Phone Maker', model: 'Model 13' }, ...extra,
  } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
}
async function consent(token) {
  await sign('GET', token);
  const r = await sign('POST', token, '/events', { type: 'consent.accepted', agree: true });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal((await sign('POST', token, '/events', { type: 'clause.marked', clause: 'one' })).status, 200);
  return r.data;
}
const submit = (token, extra = {}) => sign('POST', token, '/complete', { fields: {}, signature: DRAWN, button_label: W.SIGN.sign_button, ...extra });
const others = (view, list) => ({ other_signers_hash: view.other_signers.hash, other_signers: list });
const good = () => [
  { typed_name: 'Pat Carter', confirmed: true, signature: DRAWN2 },
  { typed_name: 'Lee Brook', confirmed: true, signature: { method: 'typed', text: 'Lee Brook', confirmed: true, confirm_label: W.SIGN.typed_confirm } },
];
async function eventsOf(id) { return (await api('GET', `/events?signing_id=${id}&limit=500`, { cookie: S.admin })).data.events; }

test('role labels in the staff app match the wording the customer sees', { skip: !NODE }, () => {
  const src = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
  const m = /const SIGNER_ROLES = (\{[^}]*\});/.exec(src);
  assert.ok(m, 'SIGNER_ROLES not found in public/app.js');
  // eslint-disable-next-line no-new-func
  assert.deepStrictEqual(new Function(`return ${m[1]};`)(), { ...W.COSIGN.roles });
  const max = /const SIGNER_MAX = (\d+);/.exec(src);
  assert.equal(Number(max[1]), require('../src/signers').MAX);
});

test('other signers are checked, stored in order and shown to staff; events hold roles only, never names', async () => {
  const made = await start({ other_signers: OTHERS });
  const id = made.signing.id;
  assert.deepStrictEqual(made.signing.other_signers, [
    { n: 2, role: 'guardian', role_label: 'Parent or guardian', name: 'Pat Carter' },
    { n: 3, role: 'owner', role_label: 'Device owner', name: 'Lee Brook' },
  ]);
  const read = await api('GET', `/signings/${id}`, { cookie: S.tech });
  assert.deepStrictEqual(read.data.signing.other_signers.map((x) => x.name), ['Pat Carter', 'Lee Brook']);
  const created = (await eventsOf(id)).find((e) => e.type === 'signing.created');
  assert.deepStrictEqual(created.data.other_signers, ['guardian', 'owner']);
  assert.ok(!JSON.stringify(await eventsOf(id)).includes('Carter'), 'no name in events');
  // A signing without other signers keeps its event shape and an empty list.
  const plain = await start();
  assert.deepStrictEqual(plain.signing.other_signers, []);
  const ev = (await eventsOf(plain.signing.id)).find((e) => e.type === 'signing.created');
  assert.equal('other_signers' in ev.data, false);
  assert.deepStrictEqual((await start({ other_signers: [] })).signing.other_signers, []);
});

test('bad other signers are refused with a plain message', async () => {
  const bad = [
    [{ role: 'guardian', name: 'A' }, /must be a list/],
    [[{ role: 'friend', name: 'A' }], /role must be one of guardian, owner, account_holder, other/],
    [[{ role: 'guardian' }], /Other signer 1 name is missing/],
    [[{ role: 'guardian', name: '   ' }], /Other signer 1 name is missing/],
    [[{ role: 'owner', name: 'x'.repeat(101) }], /longer than 100/],
    [[{ role: 'owner', name: 'bell\u0007' }], /control character/],
    [[{ role: 'owner', name: 'A', email: 'a@example.com' }], /unknown key "email"/],
    [[1, 2, 3, 4].map((i) => ({ role: 'other', name: `P ${i}` })), /Up to 3 other people/],
    [['guardian'], /must be a list/],
  ];
  for (const [other_signers, re] of bad) {
    const r = await api('POST', '/signings', { cookie: S.tech, body: { template: FORM, channel: 'qr', customer: { name: 'Sam' }, other_signers } });
    assert.equal(r.status, 400, JSON.stringify(other_signers));
    assert.match(r.data.error, re);
  }
});

test('the sign page lists the other signers after consent, and the submit needs each of them', async () => {
  const made = await start({ other_signers: OTHERS });
  const token = tokenOf(made.link);
  assert.equal((await sign('GET', token)).data.other_signers, undefined, 'not before consent');
  const view = await consent(token);
  const o = view.other_signers;
  assert.equal(o.title, W.COSIGN.title);
  assert.deepStrictEqual(o.signers.map((x) => x.heading), ['Signer 2: Parent or guardian, Pat Carter', 'Signer 3: Device owner, Lee Brook']);
  assert.match(o.hash, /^[0-9a-f]{64}$/);
  // Nothing about the other signers: refused as a changed list, and nothing is written.
  const before = (await eventsOf(made.signing.id)).length;
  let r = await submit(token);
  assert.equal(r.status, 409);
  assert.equal(r.data.error, W.COSIGN.changed);
  r = await submit(token, { other_signers_hash: '0'.repeat(64), other_signers: good() });
  assert.equal(r.status, 409, 'a wrong fingerprint');
  r = await submit(token, others(view, good().slice(0, 1)));
  assert.equal(r.status, 409, 'one signer short');
  const cases = [
    [(l) => { l[0].confirmed = false; }, 'Signer 2: please tick the box to say you have read this document.'],
    [(l) => { l[1].typed_name = ' '; }, 'Signer 3: please type your full name.'],
    [(l) => { l[0].signature = { method: 'drawn', width: 300, height: 150, strokes: [] }; }, 'Signer 2: please draw your signature in the box.'],
    [(l) => { l[1].signature.confirmed = false; }, 'Signer 3: Please tick the box to confirm the typed name is your signature.'],
    [(l) => { l[0] = null; }, 'Signer 2: please type your full name.'],
  ];
  assert.equal((await eventsOf(made.signing.id)).length, before, 'a refused submit writes no event');
  // Each case on its own link, since a link takes only a few refused submits.
  for (const [change, message] of cases) {
    const m = await start({ other_signers: OTHERS });
    const t = tokenOf(m.link);
    const v = await consent(t);
    const l = good();
    change(l);
    r = await submit(t, others(v, l));
    assert.equal(r.status, 400, message);
    assert.equal(r.data.error, message);
  }
});

test('one sealed record holds every signature; the PDF prints them and the checks still match', async () => {
  const made = await start({ other_signers: OTHERS });
  const id = made.signing.id;
  const token = tokenOf(made.link);
  const view = await consent(token);
  const done = await submit(token, others(view, good()));
  assert.equal(done.status, 200, JSON.stringify(done.data));
  const rec = (await api('GET', `/records/${done.data.record_id}`, { cookie: S.tech })).data;
  const o = rec.record.other_signers;
  assert.equal(o.wording_hash, W.cosignHash());
  assert.equal(o.wording_version, W.COSIGN.version);
  assert.deepStrictEqual(o.signers.map((x) => [x.n, x.role, x.role_label, x.name, x.typed_name, x.signature.method, x.confirm_label]), [
    [2, 'guardian', 'Parent or guardian', 'Pat Carter', 'Pat Carter', 'drawn', W.COSIGN.confirm],
    [3, 'owner', 'Device owner', 'Lee Brook', 'Lee Brook', 'typed', W.COSIGN.confirm],
  ]);
  assert.deepStrictEqual(o.signers[0].signature.strokes, DRAWN2.strokes);
  assert.ok(o.signers.every((x) => x.signed_at === rec.record.signed_at));
  assert.equal(rec.hash, sha(canonical(rec.record)), 'record hash covers the other signers');
  const captured = (await eventsOf(id)).find((e) => e.type === 'signature.captured');
  assert.deepStrictEqual(captured.data.other_signers, [{ role: 'guardian', method: 'drawn' }, { role: 'owner', method: 'typed' }]);
  assert.ok(!JSON.stringify(await eventsOf(id)).includes('Brook'), 'no name in events');
  // The signed copy and the verify page.
  const pdf = await api('GET', `/records/${done.data.record_id}/pdf`, { cookie: S.tech });
  assert.equal(pdf.status, 200);
  const text = pdf.buf.toString('latin1');
  assert.ok(text.includes('(Signer 2: Parent or guardian, Pat Carter)'), 'signer 2 heading');
  assert.ok(text.includes('(Signer 3: Device owner, Lee Brook)'), 'signer 3 heading');
  assert.ok(text.includes(`(Ticked: ${W.COSIGN.confirm})`));
  const chk = await api('POST', `/verify/${encodeURIComponent(done.data.verify_code)}/check`, { raw: pdf.buf });
  assert.equal(chk.status, 200);
  assert.equal(chk.data.pdf.result, 'match');
  const v = await api('GET', `/verify/${encodeURIComponent(done.data.verify_code)}`);
  assert.equal(v.data.signers, 3);
  assert.ok(!JSON.stringify(v.data).includes('Carter'), 'the verify answer names nobody');
  const page = await call('GET', `/verify/${encodeURIComponent(done.data.verify_code)}`);
  assert.match(page.buf.toString('utf8'), /People who signed<\/dt><dd>3</);
  // A record without other signers keeps its exact shape, and the verify page counts one person.
  const plain = await start();
  const pt = tokenOf(plain.link);
  await consent(pt);
  const pd = await submit(pt);
  assert.equal(pd.status, 200, JSON.stringify(pd.data));
  const pr = (await api('GET', `/records/${pd.data.record_id}`, { cookie: S.tech })).data.record;
  assert.equal('other_signers' in pr, false);
  assert.equal((await api('GET', `/verify/${encodeURIComponent(pd.data.verify_code)}`)).data.signers, 1);
  // Sending other signers for a signing that has none is refused.
  const extra = await start();
  const et = tokenOf(extra.link);
  await consent(et);
  const r = await submit(et, { other_signers: good(), other_signers_hash: 'x' });
  assert.equal(r.status, 409);
});

test('the archive search finds a signing by the name of another signer', async () => {
  const made = await start({ other_signers: [{ role: 'account_holder', name: 'Quinby Marsh' }] });
  const r = await api('GET', '/signings?q=quinb', { cookie: S.tech });
  assert.equal(r.status, 200);
  assert.ok(r.data.signings.some((s) => s.id === made.signing.id));
});

test('a kiosk tablet that lost its connection syncs the other signers with the rest', async () => {
  const k = (await api('POST', '/kiosks', { cookie: S.admin, body: { name: 'Signers counter' } })).data;
  const made = await api('POST', '/signings', { cookie: S.tech, body: { template: FORM, channel: 'kiosk', kiosk: k.kiosk.id, customer: { name: 'Kim Young' }, other_signers: [{ role: 'guardian', name: 'Ray Young' }] } });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  const next = await fetch(base + '/api/kiosk/next', { headers: { authorization: `Kiosk ${k.token}` } });
  const { token } = await next.json();
  await sign('GET', token);
  const view = (await sign('POST', token, '/events', { type: 'consent.accepted', agree: true })).data;
  const body = {
    sync_id: crypto.randomBytes(12).toString('base64url'), version_hash: view.document.version_hash, signed_at: '2026-12-19T10:00:20.000Z',
    marks: [{ clause: 'one', at: '2026-12-19T10:00:05.000Z' }], fields: {}, signature: DRAWN, button_label: W.SIGN.sign_button,
    other_signers_hash: view.other_signers.hash, other_signers: [{ typed_name: 'Ray Young', confirmed: true, signature: DRAWN2 }],
  };
  const r = await sign('POST', token, '/sync', body);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const rec = (await api('GET', `/records/${r.data.record_id}`, { cookie: S.admin })).data.record;
  assert.equal(rec.offline, true);
  assert.deepStrictEqual(rec.other_signers.signers.map((x) => [x.role, x.typed_name]), [['guardian', 'Ray Young']]);
});

test('MCP create_signing takes other signers', async () => {
  const key = (await api('POST', '/api-keys', { cookie: S.admin, body: { name: 'Signers assistant' } })).data.key;
  const r = await call('POST', '/mcp', { headers: { authorization: `Bearer ${key}` }, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_signing', arguments: { template: FORM, customer_name: 'Ana Young', other_signers: [{ role: 'guardian', name: 'Bo Young' }] } } } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(!r.data.result.isError, JSON.stringify(r.data.result));
  const out = r.data.result.structuredContent || JSON.parse(r.data.result.content[0].text);
  assert.deepStrictEqual(out.signing.other_signers.map((x) => x.name), ['Bo Young']);
  const list = await call('POST', '/mcp', { headers: { authorization: `Bearer ${key}` }, body: { jsonrpc: '2.0', id: 2, method: 'tools/list' } });
  const tool = list.data.result.tools.find((t) => t.name === 'create_signing');
  assert.deepStrictEqual(tool.inputSchema.properties.other_signers.items.properties.role.enum, require('../src/signers').ROLES);
});

test('the list of other signers locks once the customer agrees to sign on screen', { skip: !NODE }, async () => {
  const made = await start({ other_signers: OTHERS });
  const db = require('../src/db');
  // Before consent the row can still change (for example by a later feature); after it, never.
  db.run('UPDATE signings SET cosigners = cosigners WHERE id = ?', made.signing.id);
  await consent(tokenOf(made.link));
  assert.throws(() => db.run('UPDATE signings SET cosigners = NULL WHERE id = ?', made.signing.id), /other signers are locked/);
  assert.throws(() => db.run('UPDATE signings SET cosigners = ? WHERE id = ?', '[]', made.signing.id), /other signers are locked/);
  // The wording names no law, makes no legal claim and names no parts supplier.
  assert.doesNotMatch(JSON.stringify(W.COSIGN), /legal|law|valid|supplier|parts4cells|p4c/i);
  assert.doesNotMatch(JSON.stringify(W.COSIGN), /[\u2013\u2014]/);
});
