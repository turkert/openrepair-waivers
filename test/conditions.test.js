// Conditional blocks in templates (phase 4, 2026-12-17). Runs against a fresh Node server, or
// against wrangler dev with TEST_URL (see test/auth.test.js). Tests that load modules or read the
// source files are Node only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const CODE = process.env.TEST_SETUP_CODE || 'test-setup-code';
const NODE = !process.env.TEST_URL;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orw-conditions-'));
if (NODE) { process.env.SETUP_CODE = CODE; process.env.PASSWORD_ITERATIONS = '1000'; }
const app = NODE ? require('../server') : null;
const W = require('../src/sign-wording');
const { canonical } = require('../src/canonical');
const ROOT = path.join(__dirname, '..');

let base; let server;
const S = {};
async function call(method, p, { body, cookie } = {}) {
  const headers = { 'user-agent': 'orw-conditions-test/1' };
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
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const DRAWN = { method: 'drawn', width: 320, height: 160, strokes: [[[20, 100, 0], [40, 60, 16], [60, 110, 33]], [[100, 90, 300], [140, 95, 316]]] };
const RUN = Date.now();

// Liquid points only when staff found liquid; a cleaning fee only when the customer wants cleaning;
// a backup question for the customer, with a follow up only when they answer No.
const BLOCKS = [
  { type: 'heading', text: 'Intake' },
  { type: 'field', id: 'liquid', label: 'Liquid found', kind: 'choice', options: ['Yes', 'No'], filled_by: 'staff', required: true },
  { type: 'field', id: 'liquid_area', label: 'Where the liquid was found', kind: 'text', filled_by: 'staff', required: true, show_if: { field: 'liquid', op: 'is', values: ['Yes'] } },
  { type: 'clause', id: 'base', text: 'I agree to the repair terms.', ack: 'checkbox', required: true },
  { type: 'clause', id: 'liquid_risk', text: 'I understand liquid damage can cause later faults ({{field.liquid_area}}).', ack: 'checkbox', required: true, show_if: { field: 'liquid', op: 'is', values: ['Yes'] } },
  { type: 'field', id: 'backup', label: 'Do you have a backup?', kind: 'choice', options: ['Yes', 'No', 'Not sure'], filled_by: 'customer', required: true },
  { type: 'clause', id: 'no_backup', text: 'I accept that data may be lost.', ack: 'initials', required: true, show_if: { field: 'backup', op: 'is_not', values: ['Yes'] } },
  { type: 'field', id: 'contact', label: 'Best time to call', kind: 'text', filled_by: 'customer', required: true, show_if: { field: 'backup', op: 'is', values: ['No'] } },
  { type: 'paragraph', text: 'We will call you before any data step.', show_if: { field: 'contact', op: 'filled' } },
  { type: 'signature', id: 'sig', label: 'Customer signature', typed_name_required: false },
];

test.before(async () => {
  if (app) { server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; } else base = process.env.TEST_URL.replace(/\/$/, '');
  const admin = { name: 'Owner', email: 'owner@example.com', password: 'admin-pass-1234' };
  if ((await api('GET', '/status')).data.setup_required) await api('POST', '/setup', { body: { shop_name: 'Test Shop', ...admin, setup_code: CODE } });
  S.admin = (await api('POST', '/login', { body: admin })).cookie;
  const u = { name: 'Conditions tech', email: `conditions-tech-${RUN}@example.com`, password: 'tech-pass-1234', role: 'tech' };
  await api('POST', '/users', { cookie: S.admin, body: u });
  S.tech = (await api('POST', '/login', { body: u })).cookie;
  assert.ok(S.admin && S.tech, 'could not sign in');
  const t = await api('POST', '/templates', { cookie: S.admin, body: { name: `Conditional intake ${RUN}`, blocks: BLOCKS } });
  assert.equal(t.status, 200, JSON.stringify(t.data));
  S.slug = t.data.template.slug;
});
test.after(() => server?.close());

async function start(fields) {
  const r = await api('POST', '/signings', { cookie: S.tech, body: { template: S.slug, channel: 'qr', customer: { name: 'Cora Test' }, fields } });
  if (r.status !== 200) return r;
  const token = tokenOf(r.data.link);
  await sign('GET', token);
  const c = await sign('POST', token, '/events', { type: 'consent.accepted', agree: true });
  assert.equal(c.status, 200, JSON.stringify(c.data));
  return { ...r, token, doc: c.data.document };
}
const submit = (token, fields) => sign('POST', token, '/complete', { fields, signature: DRAWN, button_label: W.SIGN.sign_button });

test('show_if is saved in its normal form, and a template without conditions keeps its exact hash', { skip: !NODE }, () => {
  const T = require('../src/templates');
  const plain = [{ type: 'paragraph', text: 'Hello' }, { type: 'signature', id: 'sig', label: 'Sign' }];
  assert.deepEqual(Object.keys(T.normalizeBlocks(plain)[0]), ['type', 'text'], 'no show_if key is added');
  for (const slug of ['repair-terms', 'data-loss-consent', 'liquid-damage', 'parts-quality']) {
    const { STARTER_TEMPLATES } = require('../src/starter-templates');
    const s = STARTER_TEMPLATES.find((x) => x.slug === slug);
    if (!s) continue;
    assert.ok(!JSON.stringify(T.normalizeBlocks(s.blocks)).includes('show_if'), `${slug} has no conditions`);
  }
  const out = T.normalizeBlocks([
    { type: 'field', id: 'grade', label: 'Grade', kind: 'choice', options: ['A', 'B', 'C'], filled_by: 'staff' },
    { type: 'field', id: 'count', label: 'Count', kind: 'number', filled_by: 'customer' },
    { type: 'paragraph', text: 'x', show_if: { field: 'grade', op: 'is', values: ['C', 'A'] } },
    { type: 'paragraph', text: 'y', show_if: { field: 'count', values: [3, 1] } },
    { type: 'paragraph', text: 'z', show_if: { field: 'grade', op: 'filled', values: [] } },
    { type: 'signature', id: 'sig', label: 'Sign' },
  ]);
  assert.deepEqual(out[2].show_if, { field: 'grade', op: 'is', values: ['A', 'C'] }, 'choice values follow the option order');
  assert.deepEqual(out[3].show_if, { field: 'count', op: 'is', values: [1, 3] }, 'op defaults to is, numbers are sorted');
  assert.deepEqual(out[4].show_if, { field: 'grade', op: 'filled', values: [] });
});

test('save rules: a condition must point at an earlier staff or customer field and fit its kind', async () => {
  const f = (extra) => ({ type: 'field', id: 'a', label: 'A', kind: 'choice', options: ['Yes', 'No'], filled_by: 'staff', ...extra });
  const sig = { type: 'signature', id: 'sig', label: 'Sign' };
  const cases = [
    [[{ type: 'paragraph', text: 'x', show_if: { field: 'a', op: 'is', values: ['Yes'] } }, f(), sig], /not a field placed before/],
    [[f({ filled_by: 'shop', value: 'Yes' }), { type: 'paragraph', text: 'x', show_if: { field: 'a', op: 'is', values: ['Yes'] } }, sig], /shop field/],
    [[f({ filled_by: 'customer' }), { type: 'field', id: 'b', label: 'B', filled_by: 'staff', show_if: { field: 'a', op: 'filled' } }, sig], /staff field can only depend/],
    [[f(), { type: 'paragraph', text: 'x', show_if: { field: 'a', op: 'is', values: ['Maybe'] } }, sig], /not an option/],
    [[f(), { type: 'paragraph', text: 'x', show_if: { field: 'a', op: 'is', values: [] } }, sig], /at least one value/],
    [[f(), { type: 'paragraph', text: 'x', show_if: { field: 'a', op: 'like', values: ['Yes'] } }, sig], /op must be one of/],
    [[f(), { type: 'paragraph', text: 'x', show_if: { field: 'a', op: 'filled', values: ['Yes'] } }, sig], /takes no values/],
    [[f({ kind: 'text', options: [] }), { type: 'paragraph', text: 'x', show_if: { field: 'a', op: 'is', values: ['Yes'] } }, sig], /choice or number field/],
    [[f(), { type: 'paragraph', text: 'x', show_if: { field: 'a', op: 'is', values: ['Yes'], extra: 1 } }, sig], /no property "extra"/],
    [[f(), { ...sig, show_if: { field: 'a', op: 'filled' } }], /always shown/],
  ];
  for (const [blocks, re] of cases) {
    const r = await api('POST', '/templates/check', { cookie: S.admin, body: { blocks } });
    assert.equal(r.status, 400, `${re}: ${JSON.stringify(r.data)}`);
    assert.match(r.data.error, re);
  }
  // A field with show_if can still be used by a later condition, and a shop field may depend on a customer answer.
  const ok = await api('POST', '/templates/check', { cookie: S.admin, body: { blocks: [
    f({ filled_by: 'customer' }),
    { type: 'field', id: 'fee', label: 'Fee', kind: 'text', filled_by: 'shop', value: 'Ask us', show_if: { field: 'a', op: 'is', values: ['Yes'] } },
    sig] } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
});

test('a staff answer hides blocks before the customer sees them, and hidden staff fields are not required', async () => {
  const no = await start({ liquid: 'No', liquid_area: 'should be dropped' });
  assert.equal(no.status, 200, JSON.stringify(no.data));
  const ids = no.doc.blocks.map((b) => b.id).filter(Boolean);
  assert.ok(!ids.includes('liquid_area') && !ids.includes('liquid_risk'), 'liquid blocks are left out');
  const s = await api('GET', `/signings/${no.data.signing.id}`, { cookie: S.tech });
  assert.equal(s.status, 200);
  // A hidden staff field may not be marked by the customer either.
  const m = await sign('POST', no.token, '/events', { type: 'clause.marked', clause: 'liquid_risk' });
  assert.equal(m.status, 400);
  assert.match(m.data.error, /Unknown point/);

  const missing = await api('POST', '/signings', { cookie: S.tech, body: { template: S.slug, channel: 'qr', customer: { name: 'Cora Test' }, fields: { liquid: 'Yes' } } });
  assert.equal(missing.status, 400, 'a shown required staff field is still required');
  assert.match(missing.data.error, /Where the liquid was found/);

  const yes = await start({ liquid: 'Yes', liquid_area: 'charging port' });
  const shown = yes.doc.blocks.find((b) => b.id === 'liquid_risk');
  assert.ok(shown, 'liquid point shown');
  assert.equal(shown.show_if, undefined, 'a block decided by staff carries no condition to the page');
  assert.match(shown.text, /charging port/);
  // Customer dependent blocks carry their condition to the sign page.
  assert.deepEqual(yes.doc.blocks.find((b) => b.id === 'no_backup').show_if, { field: 'backup', op: 'is_not', values: ['Yes'] });
  assert.deepEqual(yes.doc.blocks.find((b) => b.type === 'paragraph').show_if, { field: 'contact', op: 'filled', values: [] });
});

test('customer answers decide the rest at signing, and the sealed record holds only what was shown', async () => {
  const a = await start({ liquid: 'No' });
  assert.equal((await sign('POST', a.token, '/events', { type: 'clause.marked', clause: 'base' })).status, 200);
  // The customer marks the backup point, then answers Yes, which hides it again.
  assert.equal((await sign('POST', a.token, '/events', { type: 'clause.marked', clause: 'no_backup', initials: 'CT' })).status, 200);
  const done = await submit(a.token, { backup: 'Yes', contact: 'evenings' });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  const rec = (await api('GET', `/records/${done.data.record_id}`, { cookie: S.tech })).data;
  assert.equal(sha(canonical(rec.record)), rec.hash, 'the record hash is recomputed from the stored JSON');
  const r = rec.record;
  assert.deepEqual(r.hidden_blocks, [3, 5, 7, 8, 9], 'block numbers left out for this signing');
  assert.deepEqual(r.clauses.map((c) => c.id), ['base'], 'a mark on a point that got hidden stays out');
  assert.equal(r.fields.contact, null, 'a value sent for a hidden field is dropped');
  assert.equal(r.fields.liquid_area, null);
  assert.equal(r.fields.backup, 'Yes');
  assert.ok(!r.document.some((b) => b.show_if), 'the sealed document has no conditions left');
  assert.deepEqual(r.document.filter((b) => b.id).map((b) => b.id), ['liquid', 'base', 'backup', 'sig']);

  const b = await start({ liquid: 'No' });
  await sign('POST', b.token, '/events', { type: 'clause.marked', clause: 'base' });
  let res = await submit(b.token, { backup: 'No' });
  assert.equal(res.status, 400, 'the shown backup point and contact field are required');
  assert.match(res.data.error, /Best time to call|Point 2/);
  res = await submit(b.token, { backup: 'No', contact: 'mornings' });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /^Point 2:/, 'points are numbered as the customer sees them');
  await sign('POST', b.token, '/events', { type: 'clause.marked', clause: 'no_backup', initials: 'CT' });
  res = await submit(b.token, { backup: 'No', contact: 'mornings' });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const r2 = (await api('GET', `/records/${res.data.record_id}`, { cookie: S.tech })).data.record;
  assert.deepEqual(r2.hidden_blocks, [3, 5]);
  assert.deepEqual(r2.clauses.map((c) => c.id), ['base', 'no_backup']);
  assert.ok(r2.document.some((b2) => b2.type === 'paragraph' && /call you/.test(b2.text)), 'the paragraph behind a filled answer is shown');
});

test('a record of a template without conditions has no hidden_blocks key', async () => {
  const t = await api('POST', '/templates', { cookie: S.admin, body: { name: `Plain ${RUN}`, blocks: [{ type: 'clause', id: 'one', text: 'One.', ack: 'checkbox', required: true }, { type: 'signature', id: 'sig', label: 'Sign', typed_name_required: false }] } });
  const r = await api('POST', '/signings', { cookie: S.tech, body: { template: t.data.template.slug, channel: 'qr', customer: { name: 'Plain' } } });
  const token = tokenOf(r.data.link);
  await sign('GET', token);
  await sign('POST', token, '/events', { type: 'consent.accepted', agree: true });
  await sign('POST', token, '/events', { type: 'clause.marked', clause: 'one' });
  const done = await submit(token, {});
  assert.equal(done.status, 200, JSON.stringify(done.data));
  const rec = (await api('GET', `/records/${done.data.record_id}`, { cookie: S.tech })).data.record;
  assert.ok(!('hidden_blocks' in rec));
});

// The sign page and the staff app each keep a copy of the condition check. Both copies and the
// server module must agree on every case.
function clientCopy(file) {
  const src = fs.readFileSync(path.join(ROOT, 'public', file), 'utf8');
  const m = src.match(/\/\/ <conditions>[\s\S]*?\n([\s\S]*?)\/\/ <\/conditions>/);
  assert.ok(m, `${file} has the conditions markers`);
  const ctx = {};
  vm.runInNewContext(`${m[1]}\nthis.showIfMet = showIfMet; this.applyConditions = typeof applyConditions === 'function' ? applyConditions : null;`, ctx);
  return ctx;
}

test('the sign page, the staff app and the server agree on every condition', { skip: !NODE }, () => {
  const C = require('../src/conditions');
  const sign1 = clientCopy('sign.js');
  const app1 = clientCopy('app.js');
  const cases = [];
  for (const op of ['is', 'is_not', 'filled', 'empty']) {
    for (const values of [['Yes'], ['Yes', 'No'], [7], []]) {
      for (const v of [null, undefined, '', 'Yes', 'No', 'yes', 7, '7', 0]) cases.push([{ op, values }, v]);
    }
  }
  for (const [cond, v] of cases) {
    const want = C.met(cond, v);
    assert.equal(sign1.showIfMet(cond, v), want, `sign.js ${JSON.stringify(cond)} ${v}`);
    assert.equal(app1.showIfMet(cond, v), want, `app.js ${JSON.stringify(cond)} ${v}`);
  }
  // Chains: a block that depends on a hidden field is hidden, whatever its op.
  const blocks = [
    { type: 'field', id: 'a', filled_by: 'customer' },
    { type: 'field', id: 'b', filled_by: 'customer', show_if: { field: 'a', op: 'is', values: ['Yes'] } },
    { type: 'paragraph', show_if: { field: 'b', op: 'empty', values: [] } },
    { type: 'paragraph', show_if: { field: 'a', op: 'is_not', values: ['Yes'] } },
  ];
  for (const answers of [{ a: 'Yes', b: '' }, { a: 'No', b: 'x' }, { a: '', b: '' }, { a: 'Yes', b: 'x' }]) {
    const server1 = C.visibility(blocks, (f) => answers[f.id]);
    const page = sign1.applyConditions(blocks.map((b) => ({ b })), (id) => answers[id]).map((it) => it.shown);
    assert.deepEqual(page, server1, JSON.stringify(answers));
  }
});

test('conditions carry no supplier: the module and editor code name no parts supplier', { skip: !NODE }, () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'conditions.js'), 'utf8');
  assert.ok(!/parts4cells/i.test(src));
  // show_if values go through the same option check, so supplier text cannot enter by a condition.
  const T = require('../src/templates');
  assert.throws(() => T.normalizeBlocks([
    { type: 'field', id: 'a', label: 'A', kind: 'choice', options: ['Yes', 'No'], filled_by: 'staff' },
    { type: 'paragraph', text: 'x', show_if: { field: 'a', op: 'is', values: ['parts4cells.com'] } },
    { type: 'signature', id: 'sig', label: 'Sign' },
  ]), /not an option/);
});
