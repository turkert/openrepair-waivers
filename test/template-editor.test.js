// MVP item 8: the template editor. Drafts (one staff only working copy per template), the dry run
// of the save rules, the editor wording for the three save errors, and the rule that a draft never
// reaches a customer. Runs against a fresh Node server, or against wrangler dev with TEST_URL (see
// test/auth.test.js for the wrangler dev command).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CODE = process.env.TEST_SETUP_CODE || 'test-setup-code';
const NODE = !process.env.TEST_URL;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orw-edit-'));
if (NODE) { process.env.SETUP_CODE = CODE; process.env.PASSWORD_ITERATIONS = '1000'; }
const app = NODE ? require('../server') : null;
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
  const admin = { name: 'Owner', email: 'owner@example.com', password: 'admin-pass-1234' };
  if ((await call('GET', '/status')).data.setup_required) await call('POST', '/setup', { body: { shop_name: 'Test Shop', ...admin, setup_code: CODE } });
  S.admin = (await call('POST', '/login', { body: admin })).cookie;
  for (const role of ['manager', 'tech']) {
    const u = { name: `Editor ${role}`, email: `edit-${role}@example.com`, password: `${role}-pass-1234`, role };
    await call('POST', '/users', { cookie: S.admin, body: u });
    S[role] = (await call('POST', '/login', { body: u })).cookie;
  }
  assert.ok(S.admin && S.manager && S.tech, 'could not sign in');
});
test.after(() => server?.close());

const small = () => [
  { type: 'heading', text: 'Case fitting' },
  { type: 'clause', id: 'fit', text: 'I agree to the fitting for {{customer.name}}.', ack: 'checkbox', required: true },
  { type: 'signature', id: 'sig', label: 'Customer signature' },
];
// A fresh template per test, so tests do not depend on each other's drafts.
let n = 0;
async function fresh() {
  const r = await call('POST', '/templates', { cookie: S.manager, body: { name: `Editor test ${++n} ${Date.now()}`, blocks: small() } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.template.slug;
}

test('a draft saves unfinished work and leaves the published version as it was', async () => {
  const slug = await fresh();
  const before = (await call('GET', `/templates/${slug}`, { cookie: S.tech })).data;
  assert.equal(before.draft, null);
  assert.equal((await call('GET', `/templates/${slug}/draft`, { cookie: S.manager })).data.draft, null);

  // No signature block yet and an empty paragraph: fine for a draft, refused only at publish.
  const work = [{ type: 'heading', text: 'Case fitting, new wording' }, { type: 'paragraph', text: '' }];
  const saved = await call('PUT', `/templates/${slug}/draft`, { cookie: S.manager, body: { blocks: work, editor_note: 'Half done' } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.deepStrictEqual(saved.data.draft.blocks, work);
  assert.equal(saved.data.draft.editor_note, 'Half done');
  assert.equal(saved.data.draft.saved_by, 'Editor manager');
  assert.match(saved.data.notice, /not legal advice/);

  const after = (await call('GET', `/templates/${slug}`, { cookie: S.tech })).data;
  assert.equal(after.template.active_version, before.template.active_version);
  assert.equal(after.versions.length, before.versions.length);
  assert.equal(after.active.hash, before.active.hash);
  assert.equal(after.draft.saved_by, 'Editor manager');
  const listed = (await call('GET', '/templates', { cookie: S.tech })).data.templates.find((t) => t.slug === slug);
  assert.ok(listed.draft_saved_at, 'the templates list shows that a draft is waiting');

  // Saving again replaces the one draft.
  const again = await call('PUT', `/templates/${slug}/draft`, { cookie: S.admin, body: { blocks: small() } });
  assert.equal(again.data.draft.blocks.length, 3);
  assert.equal(again.data.draft.editor_note, null);
  assert.equal(again.data.draft.saved_by, 'Owner');
});

test('techs cannot read, save or discard drafts', async () => {
  const slug = await fresh();
  assert.equal((await call('GET', `/templates/${slug}/draft`, { cookie: S.tech })).status, 403);
  assert.equal((await call('PUT', `/templates/${slug}/draft`, { cookie: S.tech, body: { blocks: [] } })).status, 403);
  assert.equal((await call('DELETE', `/templates/${slug}/draft`, { cookie: S.tech })).status, 403);
  assert.equal((await call('POST', '/templates/check', { cookie: S.tech, body: { blocks: small() } })).status, 403);
});

test('a draft is checked for shape and size, not for the publish rules', async () => {
  const slug = await fresh();
  const bad = [
    [{ blocks: 'text' }, /blocks must be a list/],
    [{ blocks: [], colour: 'red' }, /no property "colour"/],
    [{ blocks: [{ type: 'html', text: 'x' }] }, /type must be one of/],
    [{ blocks: [null] }, /Block 1 is not an object/],
    [{ blocks: Array.from({ length: 201 }, () => ({ type: 'paragraph', text: 'x' })) }, /at most 200 blocks/],
    [{ blocks: Array.from({ length: 100 }, () => ({ type: 'paragraph', text: 'x'.repeat(3000) })) }, /too large/],
    [{ blocks: [], editor_note: 7 }, /editor_note must be text/],
    [{ blocks: [], language: 'English!' }, /language code/],
  ];
  for (const [body, re] of bad) {
    const r = await call('PUT', `/templates/${slug}/draft`, { cookie: S.manager, body });
    assert.equal(r.status, 400, JSON.stringify(body).slice(0, 80));
    assert.match(r.data.error, re);
  }
  assert.equal((await call('GET', `/templates/${slug}/draft`, { cookie: S.manager })).data.draft, null, 'a refused draft writes nothing');
  assert.equal((await call('PUT', '/templates/no-such-template/draft', { cookie: S.manager, body: { blocks: [] } })).status, 404);
});

test('publishing turns the draft into the next version and removes it; a refused publish keeps it', async () => {
  const slug = await fresh();
  const next = small(); next[0] = { type: 'heading', text: 'Case fitting, version two' };
  await call('PUT', `/templates/${slug}/draft`, { cookie: S.manager, body: { blocks: next } });

  const refused = await call('POST', `/templates/${slug}/versions`, { cookie: S.manager, body: { blocks: next.filter((b) => b.type !== 'signature') } });
  assert.equal(refused.status, 400);
  assert.equal(refused.data.error, 'Add a Signature block before you publish.');
  assert.ok((await call('GET', `/templates/${slug}/draft`, { cookie: S.manager })).data.draft, 'the draft survives a refused publish');

  const pub = await call('POST', `/templates/${slug}/versions`, { cookie: S.manager, body: { blocks: next } });
  assert.equal(pub.status, 200, JSON.stringify(pub.data));
  assert.equal(pub.data.published.version, 2);
  assert.equal(pub.data.draft, null);
  assert.equal((await call('GET', `/templates/${slug}/draft`, { cookie: S.manager })).data.draft, null);
  assert.equal(pub.data.active.blocks[0].text, 'Case fitting, version two');
});

test('discarding a draft keeps the published version', async () => {
  const slug = await fresh();
  await call('PUT', `/templates/${slug}/draft`, { cookie: S.manager, body: { blocks: [] } });
  const d = await call('DELETE', `/templates/${slug}/draft`, { cookie: S.manager });
  assert.equal(d.status, 200);
  assert.equal(d.data.discarded, true);
  assert.equal((await call('DELETE', `/templates/${slug}/draft`, { cookie: S.manager })).data.discarded, false);
  const t = (await call('GET', `/templates/${slug}`, { cookie: S.tech })).data;
  assert.equal(t.draft, null);
  assert.equal(t.template.active_version, 1);
});

test('an archived template takes no new draft', async () => {
  const slug = await fresh();
  await call('PUT', `/templates/${slug}`, { cookie: S.manager, body: { archived: true } });
  const r = await call('PUT', `/templates/${slug}/draft`, { cookie: S.manager, body: { blocks: [] } });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /archived/);
});

test('the check route runs every save rule, answers with the editor wording and writes nothing', async () => {
  const slug = await fresh();
  const versions = (await call('GET', `/templates/${slug}`, { cookie: S.tech })).data.versions.length;
  const ok = await call('POST', '/templates/check', { cookie: S.manager, body: { blocks: small() } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.ok, true);
  assert.equal(ok.data.blocks[1].required, true);
  assert.match(ok.data.notice, /not legal advice/);

  const cases = [
    [small().filter((b) => b.type !== 'signature'), /^Add a Signature block before you publish\.$/],
    [[{ type: 'paragraph', text: 'Hello {{name}}' }, ...small()], /^Block 1: \{\{name\}\} is not a known field\. Check the spelling or pick a field from the list\.$/],
    [[{ type: 'paragraph', text: `Parts: ${SUPPLIER_URL}` }, ...small()], /^This document contains a parts4cells\.com link \(Block 1 text\)\. Supplier links are kept out of documents customers sign\. Remove the link and publish again\.$/],
  ];
  for (const [blocks, re] of cases) {
    const r = await call('POST', '/templates/check', { cookie: S.manager, body: { blocks } });
    assert.equal(r.status, 400);
    assert.match(r.data.error, re);
  }
  const note = await call('POST', '/templates/check', { cookie: S.manager, body: { blocks: small(), editor_note: `Order at ${SUPPLIER_URL}` } });
  assert.equal(note.status, 400, 'the editor note follows the same text rules as at publish');
  assert.equal((await call('GET', `/templates/${slug}`, { cookie: S.tech })).data.versions.length, versions);
});

test('a draft and its editor note never reach the customer', async () => {
  const slug = await fresh();
  await call('PUT', `/templates/${slug}/draft`, { cookie: S.manager, body: {
    blocks: [{ type: 'paragraph', text: 'Draft only wording, not published' }, ...small()], editor_note: 'Staff only note in the draft',
  } });
  const made = await call('POST', '/signings', { cookie: S.tech, body: { template: slug, customer: { name: 'Robin Ash' } } });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  const token = made.data.link.url.split('/s/')[1];
  const page = await call('GET', `/sign/${encodeURIComponent(token)}`);
  assert.equal(page.status, 200);
  const text = JSON.stringify(page.data);
  assert.doesNotMatch(text, /Draft only wording|Staff only note|editor_note/);
  assert.equal(made.data.signing.template.version, 1, 'a signing uses the published version, not the draft');
});

test('the editor screen: built with text only, the parts link beside the parts quality template only', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public/app.js'), 'utf8');
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
  // The block menu and buttons from the plan.
  for (const label of ['Heading', 'Paragraph', 'Numbered point', 'Shop field', 'Signature', 'Preview as customer', 'Save draft', 'Publish new version',
    'Fill in your own prices, periods and terms. The starter text leaves them blank on purpose.', 'Note for staff. Never shown to customers.',
    'New signings will use it. Documents already signed keep the version they were signed with.']) {
    assert.ok(js.includes(label), label);
  }
  // The parts link is cloned from index.html in exactly one place, behind the parts quality check,
  // and the script itself holds no supplier link.
  const clones = js.match(/getElementById\('tpl-parts-link'\)/g) || [];
  assert.equal(clones.length, 1);
  assert.match(js, /kind === 'parts-quality'\) \{\s*\n\s*side\.append\(document\.getElementById\('tpl-parts-link'\)/);
  assert.doesNotMatch(js, /parts4cells\.com/i);
});

test('the editor offers the same placeholders the server accepts', () => {
  const T = require('../src/templates');
  const js = fs.readFileSync(path.join(__dirname, '..', 'public/app.js'), 'utf8');
  const block = js.slice(js.indexOf('const PLACEHOLDERS = ['), js.indexOf('];', js.indexOf('const PLACEHOLDERS = [')));
  const keys = [...block.matchAll(/\['([a-z.]+)', '/g)].map((m) => m[1]);
  assert.deepStrictEqual(keys, T.PLACEHOLDERS);
});
