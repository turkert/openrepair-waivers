// Waiver validity and re-sign prompts for returning customers (phase 4, 2026-12-16). Runs against a
// fresh Node server, or against wrangler dev with TEST_URL (see test/auth.test.js). Tests that read
// the database, call the module with a later time or read the source files are Node only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CODE = process.env.TEST_SETUP_CODE || 'test-setup-code';
const NODE = !process.env.TEST_URL;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orw-validity-'));
if (NODE) { process.env.SETUP_CODE = CODE; process.env.PASSWORD_ITERATIONS = '1000'; }
const app = NODE ? require('../server') : null;
const W = require('../src/sign-wording');
const ROOT = path.join(__dirname, '..');
const DAY = 86400e3;

let base; let server;
const S = {};
async function call(method, p, { body, cookie } = {}) {
  const headers = { 'user-agent': 'orw-validity-test/1' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  const set = r.headers.getSetCookie?.() || [];
  return { status: r.status, data, cookie: set.length ? set[0].split(';')[0] : null };
}
const api = (m, p, o) => call(m, '/api' + p, o);
const sign = (m, token, p = '', body) => api(m, `/sign/${encodeURIComponent(token)}${p}`, { body });
const tokenOf = (link) => link.url.split('/s/')[1];
const DRAWN = { method: 'drawn', width: 320, height: 160, strokes: [
  [[20, 100, 0], [40, 60, 16], [60, 110, 33], [80, 70, 50]],
  [[100, 90, 300], [140, 95, 316], [180, 88, 333]],
] };
const BLOCKS = (n) => [
  { type: 'heading', text: `Validity test form ${n}` },
  { type: 'clause', id: 'one', text: `I have read point one, edition ${n}.`, ack: 'checkbox', required: true },
  { type: 'signature', id: 'sig', label: 'Customer signature', typed_name_required: false },
];
const RUN = Date.now();
const T = {};

test.before(async () => {
  if (app) { server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; } else base = process.env.TEST_URL.replace(/\/$/, '');
  const admin = { name: 'Owner', email: 'owner@example.com', password: 'admin-pass-1234' };
  if ((await api('GET', '/status')).data.setup_required) await api('POST', '/setup', { body: { shop_name: 'Test Shop', ...admin, setup_code: CODE } });
  S.admin = (await api('POST', '/login', { body: admin })).cookie;
  const u = { name: 'Validity tech', email: `validity-tech-${RUN}@example.com`, password: 'tech-pass-1234', role: 'tech' };
  await api('POST', '/users', { cookie: S.admin, body: u });
  S.tech = (await api('POST', '/login', { body: u })).cookie;
  assert.ok(S.admin && S.tech, 'could not sign in');
  for (const k of ['a', 'b']) {
    const t = await api('POST', '/templates', { cookie: S.admin, body: { name: `Validity form ${k} ${RUN}`, blocks: BLOCKS(1) } });
    assert.equal(t.status, 200, JSON.stringify(t.data));
    T[k] = t.data.template.slug;
  }
});
test.after(() => server?.close());

async function signed(template, customer) {
  const r = await api('POST', '/signings', { cookie: S.tech, body: { template, channel: 'qr', customer } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const token = tokenOf(r.data.link);
  await sign('GET', token);
  assert.equal((await sign('POST', token, '/events', { type: 'consent.accepted', agree: true })).status, 200);
  assert.equal((await sign('POST', token, '/events', { type: 'clause.marked', clause: 'one' })).status, 200);
  const done = await sign('POST', token, '/complete', { fields: {}, signature: DRAWN, button_label: W.SIGN.sign_button });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  return r.data.signing.id;
}
const check = (q, cookie = S.tech) => api('GET', `/waivers/check?${new URLSearchParams(q)}`, { cookie });

test('email and phone keys: the same person is found however the number or email is typed', { skip: !NODE }, () => {
  const V = require('../src/validity');
  assert.equal(V.emailKey('  Jo.Smith@Example.COM '), 'jo.smith@example.com');
  assert.equal(V.emailKey(''), null);
  assert.equal(V.phoneKey('+44 7700 900123'), '700900123');
  assert.equal(V.phoneKey('07700 900123'), '700900123');
  assert.equal(V.phoneKey('(0770) 090-0123'), '700900123');
  assert.equal(V.phoneKey('555 01'), null, 'too short');
  assert.equal(V.phoneKey('call me on 555 0100'), null, 'letters are not a number');
});

test('migration 13 fills the keys for older signings exactly as the app does', { skip: !NODE }, () => {
  const { MIGRATIONS } = require('../src/db');
  const V = require('../src/validity');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE templates (id INTEGER PRIMARY KEY, slug TEXT, name TEXT, active_version INTEGER, archived INTEGER DEFAULT 0);
    CREATE TABLE signings (id INTEGER PRIMARY KEY, template_id INTEGER, status TEXT, customer_phone TEXT, customer_email TEXT, completed_at TEXT);`);
  const samples = [['+44 7700 900123', 'Jo@Example.com'], ['07700/900.123', ' jo@example.com '], ['555 01', null], ['12345678x', 'MIXED@Case.Org'], [null, ''], ['(555) 010-0999', 'a@b.co']];
  const ins = db.prepare('INSERT INTO signings (template_id, status, customer_phone, customer_email) VALUES (1, ?, ?, ?)');
  for (const [p, e] of samples) ins.run('completed', p, e);
  db.exec(MIGRATIONS[12]);
  const rows = db.prepare('SELECT customer_phone, customer_email, email_key, phone_key FROM signings ORDER BY id').all();
  for (const r of rows) {
    assert.equal(r.email_key, V.emailKey(r.customer_email), `email ${r.customer_email}`);
    assert.equal(r.phone_key, V.phoneKey(r.customer_phone), `phone ${r.customer_phone}`);
  }
});

test('the lookup reads through the key index, never the whole signings table', { skip: !NODE }, () => {
  const { all } = require('../src/db');
  const V = require('../src/validity');
  for (const col of ['email_key', 'phone_key']) {
    for (const t of [null, 1]) {
      const plan = all(`EXPLAIN QUERY PLAN ${V.lookupQuery(col, t)}`, ...(t ? ['x', t] : ['x'])).map((r) => r.detail).join(' | ');
      assert.match(plan, new RegExp(`USING INDEX signings_${col}`), plan);
    }
  }
});

test('a validity rule is set by managers, checked, and written to the audit trail', async () => {
  const bad = [
    [{ valid_days: 0 }, /valid_days must be/], [{ valid_days: 3651 }, /valid_days must be/], [{ valid_days: 1.5 }, /valid_days must be/],
    [{ valid_from: '2026-02-30' }, /valid_from must be/], [{ valid_from: '16/12/2026' }, /valid_from must be/],
    [{ resign_on_new_version: 'yes' }, /true or false/], [{ supplier: 'other' }, /can be set here/],
  ];
  for (const [body, re] of bad) {
    const r = await api('PUT', `/templates/${T.a}/validity`, { cookie: S.admin, body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.data.error, re);
  }
  assert.equal((await api('PUT', `/templates/${T.a}/validity`, { cookie: S.tech, body: { valid_days: 30 } })).status, 403);
  const ok = await api('PUT', `/templates/${T.a}/validity`, { cookie: S.admin, body: { valid_days: 365, resign_on_new_version: true } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.deepStrictEqual(ok.data.validity, { valid_days: 365, valid_from: null, resign_on_new_version: true });
  const read = await api('GET', `/templates/${T.a}`, { cookie: S.tech });
  assert.deepStrictEqual(read.data.template.validity, ok.data.validity);
  const ev = (await api('GET', '/events?type=template.validity_set&limit=50', { cookie: S.admin })).data.events.filter((e) => e.type === 'template.validity_set' && e.data.template === T.a);
  assert.equal(ev.length, 1);
  assert.deepStrictEqual(ev[0].data, { template: T.a, valid_days: 365, valid_from: null, resign_on_new_version: true });
  // Saving the same rule again writes no second event.
  await api('PUT', `/templates/${T.a}/validity`, { cookie: S.admin, body: { valid_days: 365 } });
  const again = (await api('GET', '/events?type=template.validity_set&limit=50', { cookie: S.admin })).data.events.filter((e) => e.type === 'template.validity_set' && e.data.template === T.a);
  assert.equal(again.length, 1);
});

test('a returning customer is found by email or phone, with the newest signed copy per template', async () => {
  const email = `returning-${RUN}@example.com`;
  const first = await signed(T.a, { name: 'Robin Ash', phone: '+44 7700 9' + String(RUN).slice(-5), email });
  const second = await signed(T.a, { name: 'Robin Ash', phone: '07700 9' + String(RUN).slice(-5) });
  const other = await signed(T.b, { name: 'Robin Ash', email: email.toUpperCase() });
  // A waiting signing does not count.
  await api('POST', '/signings', { cookie: S.tech, body: { template: T.b, channel: 'qr', customer: { name: 'Robin Ash', email } } });

  const both = await check({ email, phone: '7700 9' + String(RUN).slice(-5) });
  assert.equal(both.status, 200, JSON.stringify(both.data));
  const a = both.data.results.find((x) => x.template.slug === T.a);
  const b = both.data.results.find((x) => x.template.slug === T.b);
  assert.equal(a.signing_id, second, 'the newest signed copy wins');
  assert.deepStrictEqual(a.matched_by, ['phone']);
  assert.equal(a.state, 'valid');
  assert.equal(a.customer_name, 'Robin Ash');
  assert.ok(a.days_left >= 364 && a.days_left <= 365);
  assert.match(a.message, /counts until \d{4}-\d{2}-\d{2} under your rule/);
  assert.equal(b.signing_id, other);
  assert.equal(b.state, 'no_rule');
  assert.match(b.message, /no validity rule/);
  assert.ok(first < second);

  const one = await check({ email: 'nobody-' + RUN + '@example.com', template: T.a });
  assert.deepStrictEqual(one.data.results, []);
  assert.equal(one.data.for_template.state, 'none');
  assert.match(one.data.for_template.message, /No signed .* on file/);

  const bad = await check({ phone: '12' });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /email or a phone number/);
  assert.equal((await check({ email }, '')).status, 401);
});

test('a new version asks for a new signature when the rule says so; voided copies never count', async () => {
  const email = `version-${RUN}@example.com`;
  const id = await signed(T.a, { name: 'Lee Park', email });
  assert.equal((await check({ email, template: T.a })).data.for_template.state, 'valid');
  const pub = await api('POST', `/templates/${T.a}/versions`, { cookie: S.admin, body: { blocks: BLOCKS(2) } });
  assert.equal(pub.status, 200, JSON.stringify(pub.data));
  const after = (await check({ email, template: T.a })).data.for_template;
  assert.equal(after.state, 'resign');
  assert.equal(after.reason, 'new_version');
  assert.match(after.message, /older version/);
  const rec = await api('GET', `/signings/${id}`, { cookie: S.tech });
  assert.equal(rec.data.signing.validity.state, 'resign');
  assert.equal(rec.data.signing.validity.reason, 'new_version');

  await api('PUT', `/templates/${T.a}/validity`, { cookie: S.admin, body: { resign_on_new_version: false } });
  assert.equal((await check({ email, template: T.a })).data.for_template.state, 'valid');
  assert.equal((await api('POST', `/signings/${id}/void`, { cookie: S.admin, body: { reason: 'Signed for the wrong person' } })).status, 200);
  assert.equal((await check({ email, template: T.a })).data.for_template.state, 'none');
});

test('signatures run out after the set days, and a cut off date asks everyone before it again', { skip: !NODE }, async () => {
  const V = require('../src/validity');
  const { now } = require('../src/clock');
  const email = `expiry-${RUN}@example.com`;
  await signed(T.b, { name: 'Kim Dale', email });
  await api('PUT', `/templates/${T.b}/validity`, { cookie: S.admin, body: { valid_days: 30 } });
  const at = (days) => now() + days * DAY;
  const r = (days) => V.check({ email, template: T.b }, at(days)).for_template;
  assert.equal(r(0).state, 'valid');
  assert.equal(r(0).expiring_soon, false);
  assert.equal(r(20).expiring_soon, true);
  assert.equal(r(29.9).state, 'valid');
  assert.equal(r(30.1).state, 'resign');
  assert.equal(r(30.1).reason, 'expired');
  assert.match(r(30.1).message, /ran out on \d{4}-\d{2}-\d{2}\. Ask the customer to sign again\./);

  const tomorrow = new Date(at(1)).toISOString().slice(0, 10);
  await api('PUT', `/templates/${T.b}/validity`, { cookie: S.admin, body: { valid_days: null, valid_from: tomorrow } });
  const cut = V.check({ email, template: T.b }, at(2)).for_template;
  assert.equal(cut.state, 'resign');
  assert.equal(cut.reason, 'cut_off');
  assert.equal(cut.valid_until, null);
  await api('PUT', `/templates/${T.b}/validity`, { cookie: S.admin, body: { valid_from: null } });
  assert.equal(V.check({ email, template: T.b }, at(400)).for_template.state, 'no_rule');
});

test('the record view points to a newer signed copy of the same document', async () => {
  const email = `newer-${RUN}@example.com`;
  const old = await signed(T.b, { name: 'Ari Moss', email });
  const fresh = await signed(T.b, { name: 'Ari Moss', email });
  assert.equal((await api('GET', `/signings/${old}`, { cookie: S.tech })).data.signing.validity.newer_signing_id, fresh);
  assert.equal((await api('GET', `/signings/${fresh}`, { cookie: S.tech })).data.signing.validity.newer_signing_id, null);
});

test('validity adds no supplier anywhere: no rule key, no wording, no link', { skip: !NODE }, () => {
  for (const f of ['src/validity.js', 'docs/VALIDITY.md']) {
    const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.doesNotMatch(text.replace(/supplier: 'other'/g, ''), /parts4cells|supplier/i, f);
  }
  const V = require('../src/validity');
  assert.deepStrictEqual(Object.keys(V.ruleOf({})), ['valid_days', 'valid_from', 'resign_on_new_version']);
});

// ---------- signed documents that run out soon (phase 4, 2026-12-16 evening)

const expiring = (q, cookie = S.tech) => api('GET', `/waivers/expiring?${new URLSearchParams(q)}`, { cookie });

test('running out soon: checks its input, and lists nothing for templates without a time limit', async () => {
  for (const q of [{ days: 0 }, { days: 366 }, { days: 'soon' }, { ran_out_days: 366 }, { ran_out_days: '-1' }, { limit: 0 }, { limit: 501 }]) {
    const r = await expiring(q);
    assert.equal(r.status, 400, JSON.stringify(q));
    assert.match(r.data.error, /must be a whole number of days/);
  }
  assert.equal((await expiring({}, '')).status, 401);
  const t = await api('POST', '/templates', { cookie: S.admin, body: { name: `Validity form none ${RUN}`, blocks: BLOCKS(1) } });
  await signed(t.data.template.slug, { name: 'No Rule', email: `norule-${RUN}@example.com` });
  const r = await expiring({ template: t.data.template.slug, days: 365 });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.templates_with_time_limit, 0);
  assert.deepStrictEqual(r.data.items, []);
});

test('running out soon: newest copy per customer, soonest first, and ran out copies on request', async () => {
  const t = await api('POST', '/templates', { cookie: S.admin, body: { name: `Validity form soon ${RUN}`, blocks: BLOCKS(1) } });
  const slug = t.data.template.slug;
  assert.equal((await api('PUT', `/templates/${slug}/validity`, { cookie: S.admin, body: { valid_days: 30 } })).status, 200);
  const email = `soon-${RUN}@example.com`;
  const phone = '+44 7700 8' + String(RUN).slice(-5);
  const a = await signed(slug, { name: 'Sam Reed', email });
  const b = await signed(slug, { name: 'Pat Hill', phone });
  const c1 = await signed(slug, { name: 'Jo Lane', email: `jo-${RUN}@example.com` });
  const c2 = await signed(slug, { name: 'Jo Lane', email: `JO-${RUN}@example.com` });
  const v = await signed(slug, { name: 'Void Case', email: `void-${RUN}@example.com` });
  assert.equal((await api('POST', `/signings/${v}/void`, { cookie: S.admin, body: { reason: 'Wrong customer' } })).status, 200);
  await api('POST', '/signings', { cookie: S.tech, body: { template: slug, channel: 'qr', customer: { name: 'Still Waiting', email: `wait-${RUN}@example.com` } } });

  const r = await expiring({ template: slug, days: 30 });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const ids = r.data.items.map((x) => x.signing_id);
  assert.deepStrictEqual(ids, [a, b, c2], 'soonest first, the older copy of Jo and the void and waiting ones left out');
  assert.ok(!ids.includes(c1));
  const first = r.data.items[0];
  assert.equal(first.state, 'running_out');
  assert.equal(first.customer.name, 'Sam Reed');
  assert.equal(first.customer.email, email);
  assert.equal(first.template.slug, slug);
  assert.ok(first.days_left >= 29 && first.days_left <= 30);
  assert.match(first.message, /counts until \d{4}-\d{2}-\d{2} under your rule/);
  assert.equal(r.data.running_out, 3);
  assert.equal(r.data.truncated, false);
  // Not yet inside a 7 day window.
  assert.deepStrictEqual((await expiring({ template: slug, days: 7 })).data.items, []);
  const lim = await expiring({ template: slug, days: 30, limit: 2 });
  assert.equal(lim.data.items.length, 2);
  assert.equal(lim.data.truncated, true);
  // The dashboard count is a whole number.
  assert.ok(Number.isInteger((await api('GET', '/dashboard', { cookie: S.tech })).data.running_out_soon));
  S.soonSlug = slug; S.soonIds = [a, b, c2];
});

test('running out soon over time: 14 day count, ran out copies, signing again, and a cut off date', { skip: !NODE }, async () => {
  const V = require('../src/validity');
  const { now } = require('../src/clock');
  const at = (d) => now() + d * DAY;
  const slug = S.soonSlug;
  const ids = (q, d) => V.expiring({ template: slug, ...q }, at(d)).items.map((x) => x.signing_id);
  assert.deepStrictEqual(ids({ days: 14 }, 20), S.soonIds, 'runs out in about 10 days');
  assert.ok(V.soonCount(at(20)) >= 3);
  assert.deepStrictEqual(ids({ days: 14 }, 31), [], 'ran out, and not asked for');
  const past = V.expiring({ template: slug, days: 14, ran_out_days: 7 }, at(31));
  assert.deepStrictEqual(past.items.map((x) => x.signing_id), S.soonIds);
  assert.ok(past.items.every((x) => x.state === 'ran_out' && x.days_left === 0));
  assert.equal(past.ran_out, 3);
  assert.match(past.items[0].message, /ran out on/);
  assert.deepStrictEqual(ids({ days: 14, ran_out_days: 7 }, 40), [], 'ran out more than 7 days ago');
  // Pat signs again: the older copy leaves the list.
  const again = await signed(slug, { name: 'Pat Hill', phone: '07700 8' + String(RUN).slice(-5) });
  assert.deepStrictEqual(ids({ days: 14 }, 20), [S.soonIds[0], S.soonIds[2], again], 'only the newest copy of Pat, last since it runs out last');
  // A cut off date already asks everyone before it again, so they leave this list.
  const tomorrow = new Date(at(1)).toISOString().slice(0, 10);
  await api('PUT', `/templates/${slug}/validity`, { cookie: S.admin, body: { valid_from: tomorrow } });
  assert.deepStrictEqual(ids({ days: 45 }, 20), []);
  await api('PUT', `/templates/${slug}/validity`, { cookie: S.admin, body: { valid_from: null } });
});

test('running out soon reads signings through an index', { skip: !NODE }, () => {
  const { all } = require('../src/db');
  const V = require('../src/validity');
  const plan = all(`EXPLAIN QUERY PLAN ${V.windowQuery()}`, 1, 'a', 'b').map((r) => r.detail).join(' | ');
  assert.match(plan, /USING (COVERING )?INDEX/, plan);
  assert.doesNotMatch(plan, /SCAN signings(?! USING)/, plan);
});
