// MVP item 7: the admin app. Dashboard, the signings archive (search, filters, paging), staff notes
// and void. Runs against a fresh Node server, or against wrangler dev with TEST_URL (see
// test/auth.test.js). Tests that read the query plan, move the clock or edit the database are Node only.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CODE = process.env.TEST_SETUP_CODE || 'test-setup-code';
const NODE = !process.env.TEST_URL;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orw-staff-'));
if (NODE) { process.env.SETUP_CODE = CODE; process.env.PASSWORD_ITERATIONS = '1000'; }
const app = NODE ? require('../server') : null;
const W = require('../src/sign-wording');
const supplier = require('../src/supplier');
const ROOT = path.join(__dirname, '..');

const sha = (s) => crypto.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
// Each run uses its own made up words and numbers, so a shared wrangler dev database does not
// change the results.
const RUN = crypto.randomBytes(4).readUInt32BE(0);
const TAG = `Qv${(RUN % 46656).toString(36)}`.replace(/[0-9]/g, (d) => 'abcdefghij'[d]);
const PHONE = String(5000000 + (RUN % 4000000));

let base; let server;
const S = {};
async function call(method, p, { body, cookie } = {}) {
  const headers = { 'content-type': 'application/json', 'user-agent': 'orw-admin-test/1' };
  if (cookie) headers.cookie = cookie;
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch { data = text; }
  const set = r.headers.getSetCookie?.() || [];
  return { status: r.status, data, text, cookie: set.length ? set[0].split(';')[0] : null };
}
const api = (m, p, o) => call(m, '/api' + p, o);
const tokenOf = (link) => link.url.split('/s/')[1];
const DRAWN = { method: 'drawn', width: 320, height: 160, strokes: [
  [[20, 100, 0], [40, 60, 16], [60, 110, 33], [80, 70, 50]],
  [[100, 90, 300], [140, 95, 316], [180, 88, 333]],
] };

let T1; let T2;
async function template(name) {
  const r = await api('POST', '/templates', { cookie: S.admin, body: { name, blocks: [
    { type: 'heading', text: name },
    { type: 'paragraph', text: 'For {{customer.name}} at {{shop.name}}.' },
    { type: 'clause', id: 'one', text: 'I have read point one.', ack: 'checkbox', required: true },
    { type: 'signature', id: 'sig', label: 'Customer signature', typed_name_required: true },
  ] } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.template.slug;
}

async function start(tpl, customer, device = {}, ticket) {
  const r = await api('POST', '/signings', { cookie: S.tech, body: { template: tpl, customer, device, ticket_number: ticket } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
}

async function signIt(token) {
  await api('GET', `/sign/${token}`);
  assert.equal((await api('POST', `/sign/${token}/events`, { body: { type: 'consent.accepted', agree: true } })).status, 200);
  assert.equal((await api('POST', `/sign/${token}/events`, { body: { type: 'clause.marked', clause: 'one' } })).status, 200);
  const r = await api('POST', `/sign/${token}/complete`, { body: { typed_name: 'Signed Person', signature: DRAWN, button_label: W.SIGN.sign_button } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
}

const M = {};
test.before(async () => {
  if (app) { server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; } else base = process.env.TEST_URL.replace(/\/$/, '');
  const admin = { name: 'Owner', email: 'owner@example.com', password: 'admin-pass-1234' };
  if ((await api('GET', '/status')).data.setup_required) await api('POST', '/setup', { body: { shop_name: 'Test Shop', ...admin, setup_code: CODE } });
  S.admin = (await api('POST', '/login', { body: admin })).cookie;
  for (const role of ['manager', 'tech']) {
    const u = { name: `Admin ${role}`, email: `admin-${role}@example.com`, password: `${role}-pass-1234`, role };
    await api('POST', '/users', { cookie: S.admin, body: u });
    S[role] = (await api('POST', '/login', { body: u })).cookie;
  }
  assert.ok(S.admin && S.manager && S.tech, 'could not sign in');
  T1 = await template(`Intake ${TAG}`);
  T2 = await template(`Pickup ${TAG}`);
  // Four customers chosen for search edge cases: accents and Turkish letters, digits, email words.
  M.gul = await start(T1, { name: `Gül Yılmaz ${TAG}`, phone: `+90 ${PHONE.slice(0, 3)} ${PHONE.slice(3)}`, email: `gul.${TAG.toLowerCase()}@example.com` }, { make: 'Phone Maker', model: `Pixel ${TAG}`, serial: `IMEI35${PHONE}` }, `T-${PHONE}`);
  M.sam = await start(T1, { name: `Sam Carter ${TAG}`, phone: `444 ${PHONE.slice(-4)}`, email: `sam@${TAG.toLowerCase()}.example` }, { make: 'Other Maker', model: 'Model 13', serial: `SN-${TAG}-1` }, `W${PHONE.slice(-3)}`);
  M.ana = await start(T2, { name: `Ana Ruiz ${TAG}` }, { model: 'Tab 7' });
  M.bo = await start(T2, { name: `Bo Chen ${TAG}` });
  M.samSigned = await signIt(tokenOf(M.sam.link));
  const v = await api('POST', `/signings/${M.bo.signing.id}/void`, { cookie: S.manager, body: { reason: 'Customer changed their mind' } });
  assert.equal(v.status, 200);
});
test.after(() => server?.close());

const ids = (r) => r.data.signings.map((s) => s.id);
async function find(params) {
  const r = await api('GET', `/signings?${new URLSearchParams(params)}`, { cookie: S.tech });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return ids(r);
}

test('dashboard: counts, the waiting list and the built-in parts supplier panel', async () => {
  const r = await api('GET', '/dashboard', { cookie: S.tech });
  assert.equal(r.status, 200);
  assert.ok(r.data.signed_today >= 1);
  assert.ok(r.data.waiting >= 2);
  assert.ok(Number.isInteger(r.data.expired_this_week));
  assert.ok(r.data.waiting_list.length <= 10);
  const waitingIds = r.data.waiting_list.map((s) => s.id);
  assert.ok(waitingIds.includes(M.ana.signing.id));
  assert.ok(!waitingIds.includes(M.bo.signing.id), 'a void signing is not waiting');
  assert.ok(r.data.waiting_list.every((s) => ['draft', 'sent', 'opened'].includes(s.status)));
  // The panel data is the fixed data from src/supplier.js, with the utm tag.
  assert.deepStrictEqual(r.data.supplier, supplier.placementData());
  assert.ok(supplier.hasUtm(r.data.supplier.catalog_url));
  // The served dashboard page holds the panel marker and the tagged catalog link.
  const page = await call('GET', '/');
  assert.equal(page.status, 200);
  assert.match(page.text, /data-supplier-placement="dashboard-panel"/);
  assert.ok(page.text.includes('https://parts4cells.com/?utm_source=openrepair-waivers&amp;utm_medium=referral&amp;utm_campaign=app_parts_links'));
  assert.deepStrictEqual(supplier.selfCheck(page.text), []);
  // day_start must be the start of today, not any time.
  assert.equal((await api('GET', '/dashboard?day_start=2001-01-01T00:00:00Z', { cookie: S.tech })).status, 400);
  const start = new Date(); start.setUTCHours(0, 0, 0, 0);
  assert.equal((await api('GET', `/dashboard?day_start=${start.toISOString()}`, { cookie: S.tech })).status, 200);
  assert.equal((await api('GET', '/dashboard')).status, 401);
});

test('search finds a signing by name, phone, email, device, serial and ticket number', async () => {
  const gul = M.gul.signing.id; const sam = M.sam.signing.id;
  const cases = [
    [`gul ${TAG}`, [gul]], [`GÜL YILMAZ ${TAG}`, [gul]], [`yilmaz ${TAG}`, [gul]], [`Yılm ${TAG}`, [gul]],
    [`${TAG} carter`, [sam]],
    [`+90 ${PHONE.slice(0, 3)} ${PHONE.slice(3)}`, [gul]], [`90${PHONE}`, [gul]], [PHONE, [gul]],
    [`gul.${TAG.toLowerCase()}@example.com`, [gul]], [`sam@${TAG.toLowerCase()}.example`, [sam]],
    [`pixel ${TAG}`, [gul]], [`Pixel${TAG}`, [gul]],
    [`IMEI35${PHONE}`, [gul]], [`SN-${TAG}-1`, [sam]],
    [`T-${PHONE}`, [gul]], [`t${PHONE}`, [gul]],
  ];
  for (const [q, want] of cases) assert.deepStrictEqual(await find({ q }), want, `search "${q}"`);
  // Endings of 4 digits or more find a phone number or serial.
  assert.ok((await find({ q: PHONE.slice(-4) })).includes(sam), 'last four phone digits');
  assert.ok((await find({ q: PHONE.slice(-6) })).includes(gul), 'end of the serial');
  // Every word must match, and words match from their start only.
  assert.deepStrictEqual(await find({ q: `gul carter ${TAG}` }), []);
  assert.deepStrictEqual(await find({ q: `ilmaz ${TAG}` }), []);
  assert.deepStrictEqual(await find({ q: TAG }).then((l) => l.length), 4);
});

test('filters: status, document and date, together with search', async () => {
  const all4 = await find({ q: TAG });
  assert.deepStrictEqual(await find({ q: TAG, status: 'signed' }), [M.sam.signing.id]);
  assert.deepStrictEqual(await find({ q: TAG, status: 'void' }), [M.bo.signing.id]);
  assert.deepStrictEqual((await find({ q: TAG, status: 'waiting' })).sort(), [M.gul.signing.id, M.ana.signing.id].sort());
  assert.deepStrictEqual(await find({ q: TAG, status: 'all' }), all4);
  assert.deepStrictEqual((await find({ q: TAG, template: T2 })).sort(), [M.ana.signing.id, M.bo.signing.id].sort());
  assert.deepStrictEqual(await find({ q: TAG, template: T2, status: 'void' }), [M.bo.signing.id]);
  const today = M.gul.signing.created_at.slice(0, 10);
  const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86400e3).toISOString().slice(0, 10);
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86400e3).toISOString().slice(0, 10);
  assert.deepStrictEqual(await find({ q: TAG, from: today, to: today }), all4);
  assert.deepStrictEqual(await find({ q: TAG, from: tomorrow }), []);
  assert.deepStrictEqual(await find({ q: TAG, to: yesterday }), []);
  for (const bad of [{ status: 'nope' }, { from: '2026-13-40' }, { to: 'today' }, { from: tomorrow, to: yesterday }, { before: 'x' }]) {
    assert.equal((await api('GET', `/signings?${new URLSearchParams(bad)}`, { cookie: S.tech })).status, 400, JSON.stringify(bad));
  }
  assert.equal((await api('GET', '/signings?template=no-such-template', { cookie: S.tech })).status, 404);
});

test('every list is paged: before walks the whole result once, and a page is at most 200', async () => {
  const seen = [];
  let before = '';
  for (let i = 0; i < 10; i++) {
    const r = await api('GET', `/signings?q=${TAG}&limit=1${before ? `&before=${before}` : ''}`, { cookie: S.tech });
    assert.ok(r.data.signings.length <= 1);
    seen.push(...ids(r));
    if (!r.data.next_before) break;
    before = r.data.next_before;
  }
  assert.deepStrictEqual(seen, await find({ q: TAG }));
  assert.equal(new Set(seen).size, 4);
  const big = await api('GET', '/signings?limit=5000', { cookie: S.tech });
  assert.ok(big.data.signings.length <= 200);
});

test('search, filters and dashboard counts use indexes, not a read of the whole table', { skip: !NODE }, () => {
  const { all } = require('../src/db');
  const SG = require('../src/signings');
  const plan = (sql, vals) => all(`EXPLAIN QUERY PLAN ${sql}`, ...vals).map((r) => r.detail);
  const search = SG.listQuery({ q: `gul yilmaz ${TAG}`, limit: 50 });
  const p1 = plan(search.sql, search.vals);
  assert.ok(p1.some((d) => /signing_search USING (COVERING |PRIMARY )?(INDEX|KEY)/.test(d)), p1.join(' | '));
  assert.ok(!p1.some((d) => /^SCAN signing_search/.test(d)), p1.join(' | '));
  const byTemplate = SG.listQuery({ template: T2, limit: 50 });
  const p2 = plan(byTemplate.sql, byTemplate.vals);
  assert.ok(p2.some((d) => /signings USING (COVERING )?INDEX signings_template/.test(d)), p2.join(' | '));
  for (const [sql, vals] of [
    ["SELECT COUNT(*) AS n FROM signings WHERE completed_at >= ? AND status = 'completed'", ['2026-01-01']],
    ["SELECT COUNT(*) AS n FROM signings WHERE status IN ('draft', 'sent', 'opened')", []],
    ["SELECT COUNT(*) AS n FROM signings WHERE status = 'expired' AND expires_at >= ?", ['2026-01-01']],
  ]) {
    const p = plan(sql, vals);
    assert.ok(p.every((d) => !/^SCAN signings$/.test(d)), `${sql}: ${p.join(' | ')}`);
  }
  // The dashboard and list code run exactly these queries.
  const src = fs.readFileSync(path.join(ROOT, 'src/signings.js'), 'utf8');
  assert.ok(src.includes("completed_at >= ? AND status = 'completed'"));
  assert.ok(src.includes("status = 'expired' AND expires_at >= ?"));
});

test('an expired link shows in the dashboard count and the Expired filter', { skip: !NODE }, async () => {
  const clock = require('../src/clock');
  const made = await start(T1, { name: `Eve Expired ${TAG}` });
  clock.advanceForTests(49 * 3600e3);
  try {
    assert.deepStrictEqual(await find({ q: `eve ${TAG}`, status: 'expired' }), [made.signing.id]);
    const d = await api('GET', '/dashboard', { cookie: S.tech });
    assert.ok(d.data.expired_this_week >= 1);
    assert.ok(!d.data.waiting_list.some((s) => s.id === made.signing.id));
  } finally { clock.resetForTests(); }
});

test('notes: saved for any staff member, in the audit trail by hash, and never change the record', async () => {
  const id = M.sam.signing.id;
  const before = await api('GET', `/records/${M.samSigned.record_id}`, { cookie: S.tech });
  const text = `Customer called back about the screen. Ticket ${PHONE}.\nSecond line.`;
  const r = await api('POST', `/signings/${id}/notes`, { cookie: S.tech, body: { text } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.note.text, text);
  assert.equal(r.data.note.hash, sha(text));
  assert.equal(r.data.note.by, 'Admin tech');

  const after = await api('GET', `/records/${M.samSigned.record_id}`, { cookie: S.tech });
  assert.deepStrictEqual(after.data, before.data, 'the sealed record is unchanged');
  assert.equal(after.data.hash, M.samSigned.record_hash);

  const view = await api('GET', `/signings/${id}`, { cookie: S.tech });
  assert.equal(view.data.notes[0].text, text);
  assert.equal(view.data.signing.status, 'completed');
  assert.equal(view.data.record.hash, M.samSigned.record_hash);
  assert.equal(view.data.record.signature_method, 'drawn');
  const ev = view.data.events.filter((e) => e.type === 'note.added');
  assert.equal(ev.length, 1);
  assert.deepStrictEqual(ev[0].data, { note_hash: sha(text), note_id: r.data.note.id });
  const events = await api('GET', `/events?signing_id=${id}&limit=500`, { cookie: S.admin });
  assert.ok(!JSON.stringify(events.data).includes('Customer called back'), 'the note text is not in the audit trail');
  assert.equal((await api('GET', '/events/verify', { cookie: S.admin })).data.ok, true);

  for (const [body, re] of [[{}, /Write a note/], [{ text: '   ' }, /Write a note/], [{ text: 5 }, /must be text/], [{ text: 'x'.repeat(2001) }, /up to 2000/], [{ text: 'bad \u0007 bell' }, /control/]]) {
    const bad = await api('POST', `/signings/${id}/notes`, { cookie: S.tech, body });
    assert.equal(bad.status, 400, JSON.stringify(body));
    assert.match(bad.data.error, re);
  }
  assert.equal((await api('POST', '/signings/999999/notes', { cookie: S.tech, body: { text: 'x' } })).status, 404);
});

test('a customer never sees staff notes', async () => {
  const made = await start(T1, { name: `Nia Note ${TAG}` });
  const secret = `Staff only remark ${TAG}`;
  assert.equal((await api('POST', `/signings/${made.signing.id}/notes`, { cookie: S.tech, body: { text: secret } })).status, 200);
  const token = tokenOf(made.link);
  const open = await api('GET', `/sign/${token}`);
  await api('POST', `/sign/${token}/events`, { body: { type: 'consent.accepted', agree: true } });
  const doc = await api('GET', `/sign/${token}?visit=${open.data.visit}`);
  assert.ok(!doc.text.includes(secret) && !open.text.includes(secret));
});

test('notes cannot be changed or removed in the database', { skip: !NODE }, () => {
  const { run } = require('../src/db');
  assert.throws(() => run("UPDATE signing_notes SET body = 'changed'"), /staff notes cannot be changed/);
  assert.throws(() => run('DELETE FROM signing_notes'), /staff notes cannot be changed/);
});

test('void needs a manager and a reason, keeps the record and writes signing.voided', async () => {
  const made = await start(T1, { name: `Vic Void ${TAG}` });
  const done = await signIt(tokenOf(made.link));
  const id = made.signing.id;
  assert.equal((await api('POST', `/signings/${id}/void`, { cookie: S.tech, body: { reason: 'Wrong customer' } })).status, 403);
  const noReason = await api('POST', `/signings/${id}/void`, { cookie: S.manager, body: {} });
  assert.equal(noReason.status, 400);
  assert.match(noReason.data.error, /reason/i);
  const ok = await api('POST', `/signings/${id}/void`, { cookie: S.manager, body: { reason: 'Signed on the wrong ticket' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.signing.status, 'voided');
  assert.equal((await api('POST', `/signings/${id}/void`, { cookie: S.manager, body: { reason: 'Again' } })).status, 409);
  const view = await api('GET', `/signings/${id}`, { cookie: S.tech });
  assert.equal(view.data.signing.voided_by, 'Admin manager');
  assert.equal(view.data.signing.void_reason, 'Signed on the wrong ticket');
  const ev = view.data.events.find((e) => e.type === 'signing.voided');
  assert.deepStrictEqual(ev.data, { reason: 'Signed on the wrong ticket', was: 'completed' });
  const rec = await api('GET', `/records/${done.record_id}`, { cookie: S.tech });
  assert.equal(rec.status, 200);
  assert.equal(rec.data.hash, done.record_hash, 'the record stays, unchanged');
  assert.deepStrictEqual(await find({ q: `vic ${TAG}`, status: 'void' }), [id]);
});

test('the staff app: every planned screen and its wording, no inline script, text set safely', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, 'no inline script');
  assert.doesNotMatch(html, /\son[a-z]+=/i, 'no inline event handler');
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
  const wording = [
    'Set up OpenRepair Waivers', 'Create my shop', 'Setup code. You chose it when you deployed the app.',
    'The document templates in this app are a starting point, not legal advice.', 'Sign in',
    'Signed today', 'Waiting to be signed', 'Links expired this week',
    'Nothing is waiting. Start a new signing when a customer drops off a device.',
    'How will they sign', 'Hand them this tablet', 'Send them a link before they arrive', 'Start signing',
    'Copy link', 'Open on this tablet', 'To send links by email, add your email provider in Settings, Email.',
    'Search by name, phone, email, serial or ticket number', 'No signings match. Try a shorter search or clear the filters.',
    'What happened, in order', 'Staff note. Customers never see notes. Each note is added to the audit trail.', 'Save note',
    'Void this signing?', 'The record stays in the archive, marked void, with your reason. This cannot be undone.',
    'Void signing', 'These templates are a starting point, not legal advice. We do not claim they are valid in any place.',
    'Parts4Cells is the parts supplier built into OpenRepair Waivers.', 'Search parts', 'Open the catalog',
    'Nothing about your shop or your customers is sent.', 'There is no parts supplier tab',
  ];
  const both = html + js;
  for (const w of wording) assert.ok(both.includes(w.replace(/'/g, "\\'")) || both.includes(w), `missing wording: ${w}`);
  // Public text rules: no en or em dash, no emoji, and the words AI or sponsored nowhere on screen.
  for (const [f, text] of [['public/index.html', html], ['public/app.js', js], ['public/app.css', fs.readFileSync(path.join(ROOT, 'public/app.css'), 'utf8')]]) {
    assert.doesNotMatch(text, /[–—]/, `${f} has a dash`);
    assert.doesNotMatch(text, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, `${f} has an emoji`);
    assert.doesNotMatch(text, /\bAI\b|sponsored/i, f);
  }
  // The supplier links live only in index.html, where the startup check guards them; the app code
  // reads the search address from /api/supplier and has no supplier setting of its own.
  assert.doesNotMatch(js, /parts4cells\.com/i);
  assert.doesNotMatch(js, /supplier_?(enabled|url|name)\s*[:=]/i);
  const page = await call('GET', '/');
  assert.match(page.text, /<script src="\/app\.js" defer><\/script>/);
  const status = await api('GET', '/status');
  assert.match(status.data.version, /^\d+\.\d+\.\d+$/);
});
