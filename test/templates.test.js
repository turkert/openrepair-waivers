// MVP item 4: templates, versions with a hash, the six starter templates and the not legal
// advice notice. Runs against a fresh Node server, or against wrangler dev with TEST_URL (see
// test/auth.test.js for the wrangler dev command).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CODE = process.env.TEST_SETUP_CODE || 'test-setup-code';
const NODE = !process.env.TEST_URL;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orw-tpl-'));
if (NODE) { process.env.SETUP_CODE = CODE; process.env.PASSWORD_ITERATIONS = '1000'; }
const app = NODE ? require('../server') : null;
const T = require('../src/templates');
const { canonical, sha256 } = require('../src/canonical');
const { STARTER_TEMPLATES } = require('../src/starter-templates');

// Pinned on 2026-11-28. A change to any starter wording changes these on purpose.
const PINNED = {
  'repair-terms': '8fc3636f9ccf0884c1081ae175419204b10ccbda329f3f2605827bab4976a812',
  'data-loss-consent': '238ee53a82d9436aa27f7a79ba78f334ceafc64cfbf637f55306cef6c440bb7b',
  'liquid-damage': '1f07b80f64b02795b2c31e7616d25182a4bfee5db5d6ec802617890bf6be9a9c',
  'unclaimed-device': 'f4eb8a9928adf84d0342f1138c5d70896cf8c9491b0c2bf01bd9140206ff5dd4',
  'parts-quality': 'c860df64193632c43060a5f31565a6a30041564fb09bf00083c5e6a4028d03a7',
  'collection-sign-off': 'd7e33f43d9f627c1360845a02f543f4bf10e9e086ebef1aff4763800f6c8ad14',
};
const NOTICE = 'These templates are a starting point, not legal advice. Laws differ by place. Have a lawyer in your area review your documents before you use them.';
// Built at runtime so the project wide link scan in test/supplier.test.js does not see it.
const SUPPLIER_URL = 'https://' + 'parts4cells.com/?utm_source=openrepair-waivers&utm_medium=referral&utm_campaign=app_parts_links';

let base; let server;
const S = {};
async function call(method, p, { body, cookie } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = cookie;
  const r = await fetch(base + '/api' + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch { data = text; }
  const set = r.headers.getSetCookie?.() || [];
  return { status: r.status, data, cookie: set.length ? set[0].split(';')[0] : null };
}

test.before(async () => {
  if (app) { server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; } else base = process.env.TEST_URL.replace(/\/$/, '');
  // Same accounts as test/auth.test.js, so either file can run first against wrangler dev.
  const admin = { name: 'Owner', email: 'owner@example.com', password: 'admin-pass-1234' };
  if ((await call('GET', '/status')).data.setup_required) await call('POST', '/setup', { body: { shop_name: 'Test Shop', ...admin, setup_code: CODE } });
  S.admin = (await call('POST', '/login', { body: admin })).cookie;
  const tech = { name: 'Tpl Tech', email: 'tpl-tech@example.com', password: 'tech-pass-1234', role: 'tech' };
  await call('POST', '/users', { cookie: S.admin, body: tech });
  S.tech = (await call('POST', '/login', { body: tech })).cookie;
  assert.ok(S.admin && S.tech, 'could not sign in');
});
test.after(() => server?.close());

// A small valid template body for the save rule tests.
const good = () => [
  { type: 'heading', text: 'Screen protector fitting' },
  { type: 'field', id: 'fee', label: 'Fitting fee', filled_by: 'shop', required: true },
  { type: 'clause', id: 'ok', text: 'I agree to the fee: {{field.fee}}. Device {{device.model}}.', ack: 'checkbox', required: true },
  { type: 'signature', id: 'sig', label: 'Customer signature' },
];
const refused = (blocks, pattern) => assert.throws(() => T.normalizeBlocks(blocks), (e) => e.status === 400 && pattern.test(e.message), String(pattern));

test('six starter templates load on first start and hash to the pinned values', async () => {
  const r = await call('GET', '/templates', { cookie: S.tech });
  assert.equal(r.status, 200);
  assert.equal(r.data.notice, NOTICE);
  const bySlug = Object.fromEntries(r.data.templates.map((t) => [t.slug, t]));
  for (const [slug, hash] of Object.entries(PINNED)) {
    assert.ok(bySlug[slug], slug);
    // repair-terms may already be at a later version if this file ran before against wrangler dev.
    const one = await call('GET', `/templates/${slug}/versions/1`, { cookie: S.tech });
    assert.equal(one.status, 200, slug);
    assert.equal(one.data.version.hash, hash, `${slug} hash on the server`);
    assert.equal(one.data.version.published_by, 'system');
    assert.equal(T.starterHash(slug), hash, `${slug} hash from the source file`);
  }
});

test('the version hash from the server equals one computed here from the returned blocks', async () => {
  // On TEST_URL this compares the Worker with Node.js.
  for (const slug of Object.keys(PINNED)) {
    const r = await call('GET', `/templates/${slug}/versions/1`, { cookie: S.tech });
    const doc = T.versionDocument(slug, 1, r.data.version.language, r.data.version.blocks);
    assert.equal(sha256(canonical(doc)), r.data.version.hash, slug);
  }
});

test('seed data checks: placeholders, ids, one signature, blank shop fields, plain wording', () => {
  assert.equal(STARTER_TEMPLATES.length, 6);
  for (const s of STARTER_TEMPLATES) {
    const blocks = T.normalizeBlocks(s.blocks); // throws on an unknown placeholder or a repeated id
    assert.equal(blocks.filter((b) => b.type === 'signature').length, 1, s.slug);
    for (const b of blocks.filter((x) => x.type === 'field' && x.filled_by === 'shop')) assert.equal(b.value, null, `${s.slug}.${b.id} has a default value`);
    const text = JSON.stringify(s);
    assert.doesNotMatch(text, /https?:\/\/|www\./i, s.slug);
    assert.doesNotMatch(text, /[‐-―−]/, `${s.slug} holds a dash character other than a hyphen`);
    assert.doesNotMatch(text, /legally binding|legally valid|compliant/i, s.slug);
    assert.doesNotMatch(text, /parts4cells|supplier/i, s.slug);
    assert.doesNotMatch(text, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, `${s.slug} holds an emoji`);
  }
});

test('every template response carries the not legal advice notice', async () => {
  for (const p of ['/templates', '/templates/parts-quality', '/templates/parts-quality/versions/1']) {
    const r = await call('GET', p, { cookie: S.tech });
    assert.equal(r.status, 200, p);
    assert.equal(r.data.notice, NOTICE, p);
  }
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'src/templates.js'), 'utf8'), new RegExp(NOTICE.replace(/\./g, '\\.')));
});

test('save rule: block ids are unique', () => refused([...good(), { type: 'clause', id: 'ok', text: 'Again', ack: 'checkbox' }], /used twice/));
test('save rule: exactly one signature block', () => {
  refused(good().filter((b) => b.type !== 'signature'), /^Add a Signature block before you publish\.$/);
  refused([...good(), { type: 'signature', id: 'sig2', label: 'Second' }], /^Use only one Signature block\. This template has 2\.$/);
});
test('save rule: no block type outside the five', () => refused([...good(), { type: 'html', text: '<b>x</b>' }], /type must be one of/));
test('save rule: text length limits', () => {
  refused([{ type: 'heading', text: 'x'.repeat(T.LIMITS.heading + 1) }, ...good()], /longer than/);
  refused([{ type: 'paragraph', text: 'x'.repeat(T.LIMITS.paragraph + 1) }, ...good()], /longer than/);
  refused(Array.from({ length: T.LIMITS.blocks }, () => ({ type: 'paragraph', text: 'x' })).concat(good()), /at most/);
});
test('save rule: no parts4cells.com URL anywhere in the body, even with its tag', () => {
  // The editor wording from the plan: the link case says what to do.
  refused([{ type: 'paragraph', text: `Parts from ${SUPPLIER_URL}` }, ...good()], /^This document contains a parts4cells\.com link \(Block 1 text\)\. Supplier links are kept out of documents customers sign\. Remove the link and publish again\.$/);
  refused([{ type: 'paragraph', text: 'Order at parts4cells . com' }, ...good()], /parts4cells\.com link/);
  refused([{ type: 'paragraph', text: 'Ask about Parts4Cells parts' }, ...good()], /names a parts supplier\. Supplier names and links are kept out of documents customers sign/);
  const g = good(); g[1].label = 'See parts4cells dot com';
  refused(g, /names a parts supplier/);
});
test('save rule: plain text only, no links, no HTML', () => {
  refused([{ type: 'paragraph', text: 'See https://example.com/terms' }, ...good()], /web address/);
  refused([{ type: 'paragraph', text: 'See www.example.org' }, ...good()], /web address/);
  refused([{ type: 'paragraph', text: 'Hello <script>alert(1)</script>' }, ...good()], /HTML/);
});
test('save rule: unknown or unclosed placeholders fail', () => {
  refused([{ type: 'paragraph', text: 'Dear {{customer.address}}' }, ...good()], /^Block 1: \{\{customer\.address\}\} is not a known field\. Check the spelling or pick a field from the list\.$/);
  refused([{ type: 'paragraph', text: 'Fee {{field.missing}}' }, ...good()], /\{\{field\.missing\}\} is not a known field/);
  refused([{ type: 'paragraph', text: 'Dear {{customer.name' }, ...good()], /not closed/);
});
test('save rule: blocks are strict about their properties', () => {
  refused([{ type: 'heading', text: 'x', link: 'anything' }, ...good()], /unknown property "link"/);
  refused([{ type: 'clause', id: 'c', text: 'x', ack: 'none', required: true }, ...good()], /needs a checkbox or initials/);
  refused([{ type: 'field', id: 'g', label: 'Grade', kind: 'choice', options: ['Only one'] }, ...good()], /at least two options/);
  refused([{ type: 'field', id: 'g', label: 'Grade', filled_by: 'staff', value: 'preset' }, ...good()], /only a shop field/);
  refused([{ type: 'clause', id: 'Bad Id', text: 'x' }, ...good()], /id must start/);
});
test('blocks have one normal form, so left out defaults give the same hash', () => {
  const short = [{ type: 'clause', id: 'a', text: 'Text' }, { type: 'signature', id: 's', label: 'Sign' }];
  const full = [{ type: 'clause', id: 'a', text: 'Text', ack: 'checkbox', required: false }, { type: 'signature', id: 's', label: 'Sign', typed_name_required: true }];
  assert.equal(canonical(T.normalizeBlocks(short)), canonical(T.normalizeBlocks(full)));
  // Decomposed accents are stored composed.
  const a = T.normalizeBlocks([{ type: 'paragraph', text: 'José' }, ...good()]);
  assert.equal(a[0].text, 'José');
});

test('publishing makes a new version with its own hash; the old version stays as it was', async () => {
  const before = await call('GET', '/templates/repair-terms', { cookie: S.tech });
  const v = before.data.active;
  const blocks = v.blocks.map((b) => (b.id === 'time' ? { ...b, text: 'The time I was given is an estimate: {{field.turnaround}}. Waiting for parts can make it longer, and the shop will tell me if there is a delay.' } : b));
  const r = await call('POST', '/templates/repair-terms/versions', { cookie: S.admin, body: { blocks } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.published.version, v.version + 1);
  assert.notEqual(r.data.published.hash, v.hash);
  assert.equal(r.data.template.active_version, v.version + 1);
  const old = await call('GET', `/templates/repair-terms/versions/${v.version}`, { cookie: S.tech });
  assert.equal(old.data.version.hash, v.hash);
  assert.deepStrictEqual(old.data.version.blocks, v.blocks);
  // Publishing the same wording again is refused.
  const same = await call('POST', '/templates/repair-terms/versions', { cookie: S.admin, body: { blocks } });
  assert.equal(same.status, 400);
  assert.match(same.data.error, /Nothing has changed/);
});

test('a published version cannot be edited: no route, and the database refuses it', async () => {
  for (const method of ['PUT', 'DELETE']) assert.equal((await call(method, '/templates/repair-terms/versions/1', { cookie: S.admin, body: {} })).status, 405);
  const put = await call('PUT', '/templates/repair-terms', { cookie: S.admin, body: { blocks: [] } });
  assert.equal(put.status, 400);
  assert.match(put.data.error, /publish a new version/);
});

test('database triggers refuse UPDATE and DELETE on template versions', { skip: !NODE }, () => {
  const { run, get } = require('../src/db');
  const row = get('SELECT id, hash FROM template_versions ORDER BY id LIMIT 1');
  assert.throws(() => run('UPDATE template_versions SET body = ? WHERE id = ?', '{}', row.id), /immutable/);
  assert.throws(() => run('DELETE FROM template_versions WHERE id = ?', row.id), /immutable/);
  assert.equal(get('SELECT hash FROM template_versions WHERE id = ?', row.id).hash, row.hash);
  // Every stored hash is the SHA-256 of the stored body.
  const { all } = require('../src/db');
  for (const v of all('SELECT body, hash FROM template_versions')) assert.equal(sha256(v.body), v.hash);
});

test('bad saves through the API are refused and write nothing', async () => {
  const before = (await call('GET', '/templates/parts-quality', { cookie: S.tech })).data.versions.length;
  const g = good();
  for (const blocks of [[{ type: 'paragraph', text: `Order from ${SUPPLIER_URL}` }, ...g], [{ type: 'paragraph', text: 'Hi {{customer.nickname}}' }, ...g]]) {
    const r = await call('POST', '/templates/parts-quality/versions', { cookie: S.admin, body: { blocks } });
    assert.equal(r.status, 400, JSON.stringify(r.data));
  }
  const bad = await call('POST', '/templates', { cookie: S.admin, body: { name: 'Bad', blocks: [{ type: 'paragraph', text: SUPPLIER_URL }, ...g] } });
  assert.equal(bad.status, 400);
  assert.equal((await call('GET', '/templates/parts-quality', { cookie: S.tech })).data.versions.length, before);
  assert.ok(!(await call('GET', '/templates?archived=1', { cookie: S.tech })).data.templates.some((t) => t.name === 'Bad'));
});

test('a shop creates, renames and archives its own template; the editor note stays out of the hash', async () => {
  const name = 'Screen protector fitting';
  const r = await call('POST', '/templates', { cookie: S.admin, body: { name, blocks: good(), editor_note: 'Staff only: check the fee with the owner.' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const t = r.data.template;
  assert.equal(t.kind, 'custom');
  assert.equal(r.data.active.editor_note, 'Staff only: check the fee with the owner.');
  const doc = T.versionDocument(t.slug, 1, 'en', r.data.active.blocks);
  assert.equal(sha256(canonical(doc)), r.data.published.hash);
  assert.doesNotMatch(canonical(doc), /Staff only/);
  const ren = await call('PUT', `/templates/${t.id}`, { cookie: S.admin, body: { name: `${name} v2` } });
  assert.equal(ren.data.template.name, `${name} v2`);
  assert.equal(ren.data.active.hash, r.data.published.hash, 'a rename does not touch any version');
  await call('PUT', `/templates/${t.id}`, { cookie: S.admin, body: { archived: true } });
  assert.ok(!(await call('GET', '/templates', { cookie: S.tech })).data.templates.some((x) => x.id === t.id));
  assert.ok((await call('GET', '/templates?archived=1', { cookie: S.tech })).data.templates.some((x) => x.id === t.id));
});

test('seeding runs once, even if called again', { skip: !NODE }, () => {
  const { get } = require('../src/db');
  const n = get('SELECT COUNT(*) AS n FROM templates').n;
  assert.equal(T.seed(), false);
  assert.equal(get('SELECT COUNT(*) AS n FROM templates').n, n);
});
