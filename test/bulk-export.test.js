// Phase 4: bulk exports. One document as CSV with a column per field and per point, and every
// signed copy in a range as one ZIP archive with an index and, if asked, the audit reports.
// Runs against a fresh Node server, or against wrangler dev with TEST_URL.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CODE = process.env.TEST_SETUP_CODE || 'test-setup-code';
const NODE = !process.env.TEST_URL;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orw-bulk-'));
if (NODE) { process.env.SETUP_CODE = CODE; process.env.PASSWORD_ITERATIONS = '1000'; }
const app = NODE ? require('../server') : null;
const W = require('../src/sign-wording');
const EX = require('../src/exports');
const ZIP = require('../src/zip');

let base; let server;
const S = {};
async function call(method, p, { body, cookie } = {}) {
  const headers = { 'content-type': 'application/json', 'user-agent': 'orw-bulk-test/1' };
  if (cookie) headers.cookie = cookie;
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const buf = new Uint8Array(await r.arrayBuffer());
  const text = new TextDecoder().decode(buf);
  let data = null; try { data = JSON.parse(text); } catch { data = text; }
  const set = r.headers.getSetCookie?.() || [];
  return { status: r.status, data, text, buf, headers: r.headers, cookie: set.length ? set[0].split(';')[0] : null };
}
const api = (m, p, o) => call(m, '/api' + p, o);
const sign = (m, token, p = '', body) => api(m, `/sign/${encodeURIComponent(token)}${p}`, { body });
const DRAWN = { method: 'drawn', width: 320, height: 160, strokes: [[[10, 10, 0], [40, 60, 16], [80, 30, 33]], [[100, 90, 300], [140, 95, 316], [180, 88, 333]]] };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const today = () => new Date().toISOString().slice(0, 10);
const csvRows = (text) => text.replace(/^\uFEFF/, '').trim().split('\r\n').map((l) => [...l.matchAll(/"((?:[^"]|"")*)"/g)].map((m) => m[1].replace(/""/g, '"')));

let TPL; let OTHER;
test.before(async () => {
  if (app) { server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; } else base = process.env.TEST_URL.replace(/\/$/, '');
  const admin = { name: 'Owner', email: 'owner@example.com', password: 'admin-pass-1234' };
  if ((await api('GET', '/status')).data.setup_required) await api('POST', '/setup', { body: { shop_name: 'Test Shop', ...admin, setup_code: CODE } });
  S.admin = (await api('POST', '/login', { body: admin })).cookie;
  if (!NODE) assert.equal((await api('PUT', '/settings', { cookie: S.admin, body: { limits: { sign_ip: 5000 } } })).status, 200);
  const tech = { name: 'Bulk tech', email: 'bulk-tech@example.com', password: 'tech-pass-1234', role: 'tech' };
  await api('POST', '/users', { cookie: S.admin, body: tech });
  S.tech = (await api('POST', '/login', { body: tech })).cookie;
  const t = await api('POST', '/templates', { cookie: S.admin, body: { name: `Bulk form ${Date.now()}`, blocks: [
    { type: 'heading', text: 'Bulk form' },
    { type: 'field', id: 'passcode_given', label: 'Passcode given', kind: 'choice', options: ['Yes', 'No'], filled_by: 'staff', required: true },
    { type: 'field', id: 'colour', label: 'Phone colour', kind: 'text', filled_by: 'customer' },
    { type: 'clause', id: 'backup', text: 'I made a backup.', ack: 'checkbox', required: true },
    { type: 'clause', id: 'liquid', text: 'Liquid damage may get worse.', ack: 'initials', required: true },
    { type: 'signature', id: 'sig', label: 'Customer signature', typed_name_required: true },
  ] } });
  assert.equal(t.status, 200, JSON.stringify(t.data));
  TPL = t.data.template.slug;
  const o = await api('POST', '/templates', { cookie: S.admin, body: { name: `Other form ${Date.now()}`, blocks: [
    { type: 'clause', id: 'one', text: 'Point one.', ack: 'checkbox', required: true },
    { type: 'signature', id: 'sig', label: 'Customer signature' },
  ] } });
  OTHER = o.data.template.slug;
});
test.after(() => server?.close());

async function signOne(template, { name = 'Ana Lima', fields = {}, customerFields, marks = [] } = {}) {
  const made = await api('POST', '/signings', { cookie: S.tech, body: { template, customer: { name, email: 'ana@example.com' }, ticket_number: '=T9', fields } });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  const token = made.data.link.url.split('/s/')[1];
  await sign('GET', token);
  await sign('POST', token, '/events', { type: 'consent.accepted', agree: true });
  for (const [clause, initials] of marks) await sign('POST', token, '/events', { type: 'clause.marked', clause, ...(initials ? { initials } : {}) });
  const done = await sign('POST', token, '/complete', { typed_name: name, signature: DRAWN, button_label: W.SIGN.sign_button, ...(customerFields ? { fields: customerFields } : {}) });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  return { made: made.data, done: done.data };
}

test('zip writer: a stored archive that unzip and the CRC read back; names cannot climb out', () => {
  const bytes = ZIP.zip([{ name: 'a.txt', data: 'hello' }, { name: '../../etc/b.txt', data: new Uint8Array([1, 2, 3]) }, { name: 'dir/ü.pdf', data: 'x' }]);
  const out = ZIP.unzip(bytes);
  assert.deepStrictEqual(out.map((f) => f.name), ['a.txt', 'etc/b.txt', 'dir/_.pdf']);
  assert.ok(out.every((f) => f.crc_ok));
  assert.equal(new TextDecoder().decode(out[0].data), 'hello');
  assert.equal(ZIP.crc32(new TextEncoder().encode('123456789')), 0xcbf43926, 'the standard CRC-32 check value');
  assert.throws(() => ZIP.zip([{ name: 'x', data: '1' }, { name: 'x', data: '2' }]), /Two files/);
  // The system unzip tool reads it too, when there is one.
  if (NODE) {
    const file = path.join(os.tmpdir(), `orw-zip-${process.pid}.zip`);
    fs.writeFileSync(file, bytes);
    const r = require('node:child_process').spawnSync('unzip', ['-t', file], { encoding: 'utf8' });
    if (!r.error) assert.equal(r.status, 0, r.stdout + r.stderr);
  }
});

test('one document as CSV: a column per field and per point, sealed values for signed rows, staff values for waiting rows', async () => {
  const a = await signOne(TPL, { fields: { passcode_given: 'No' }, customerFields: { colour: '+Blue' }, marks: [['backup'], ['liquid', 'AL']] });
  const waiting = await api('POST', '/signings', { cookie: S.tech, body: { template: TPL, customer: { name: 'Still Waiting' }, fields: { passcode_given: 'Yes' } } });
  assert.equal(waiting.status, 200);
  assert.equal((await api('GET', `/export/template.csv?template=${TPL}`, { cookie: S.tech })).status, 403, 'techs cannot export');
  assert.equal((await api('GET', '/export/template.csv', { cookie: S.admin })).status, 400, 'a document is required');
  assert.equal((await api('GET', '/export/template.csv?template=nope-nope', { cookie: S.admin })).status, 404);
  const r = await api('GET', `/export/template.csv?template=${TPL}`, { cookie: S.admin });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/csv/);
  assert.match(r.headers.get('content-disposition'), /attachment; filename="[a-z0-9-]+-\d{4}-\d{2}-\d{2}\.csv"/);
  const rows = csvRows(r.text);
  assert.deepStrictEqual(rows[0], [...EX.TEMPLATE_CSV_BASE, 'field_passcode_given', 'field_colour', 'point_backup', 'point_liquid']);
  const col = (n) => rows[0].indexOf(n);
  const signed = rows.find((x) => x[col('signing_id')] === String(a.made.signing.id));
  assert.equal(signed[col('status')], 'signed');
  assert.equal(signed[col('field_passcode_given')], 'No');
  assert.equal(signed[col('field_colour')], "'+Blue", 'formula guard on field values');
  assert.equal(signed[col('ticket_number')], "'=T9");
  assert.equal(signed[col('point_backup')], 'ticked');
  assert.equal(signed[col('point_liquid')], 'AL');
  assert.match(signed[col('record_hash')], /^[0-9a-f]{64}$/);
  const wait = rows.find((x) => x[col('signing_id')] === String(waiting.data.signing.id));
  assert.equal(wait[col('status')], 'waiting');
  assert.equal(wait[col('field_passcode_given')], 'Yes');
  assert.equal(wait[col('point_backup')], '');
  // Only this document's signings.
  assert.equal(rows.length, 3);
});

test('a column for a field only an older version had stays, after the newer ones', async () => {
  const list = (await api('GET', '/templates', { cookie: S.admin })).data.templates;
  const t = list.find((x) => x.slug === OTHER);
  await signOne(OTHER, { name: 'Old Version', marks: [['one']] });
  const pub = await api('POST', `/templates/${t.id}/versions`, { cookie: S.admin, body: { blocks: [
    { type: 'field', id: 'imei', label: 'IMEI', kind: 'text', filled_by: 'staff' },
    { type: 'signature', id: 'sig', label: 'Customer signature' },
  ] } });
  assert.equal(pub.status, 200, JSON.stringify(pub.data));
  const rows = csvRows((await api('GET', `/export/template.csv?template=${OTHER}`, { cookie: S.admin })).text);
  assert.deepStrictEqual(rows[0].slice(EX.TEMPLATE_CSV_BASE.length), ['field_imei', 'point_one']);
  assert.equal(rows[1][rows[0].indexOf('point_one')], 'ticked');
});

test('signed copies as one ZIP: index with file and record hashes, audit reports on request, managers only', async () => {
  assert.equal((await api('GET', '/export/copies.zip', { cookie: S.tech })).status, 403);
  assert.equal((await api('GET', '/export/copies.zip?from=2026-13-01', { cookie: S.admin })).status, 400);
  assert.equal((await api('GET', '/export/copies.zip?from=2026-12-10&to=2026-12-01', { cookie: S.admin })).status, 400);
  assert.equal((await api('GET', '/export/copies.zip?to=2000-01-01', { cookie: S.admin })).status, 404, 'nothing in range');
  const r = await api('GET', `/export/copies.zip?from=${today()}&to=${today()}&template=${TPL}`, { cookie: S.admin });
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.equal(r.headers.get('content-type'), 'application/zip');
  assert.match(r.headers.get('content-disposition'), /attachment; filename="signed-copies-\d{4}-\d{2}-\d{2}-to-\d{4}-\d{2}-\d{2}\.zip"/);
  const files = ZIP.unzip(r.buf);
  assert.ok(files.every((f) => f.crc_ok));
  assert.deepStrictEqual(files.slice(0, 2).map((f) => f.name), ['README.txt', 'index.csv']);
  const readme = new TextDecoder().decode(files[0].data);
  assert.match(readme, /not legal advice/);
  assert.doesNotMatch(readme, /[–—]/);
  const index = csvRows(new TextDecoder().decode(files[1].data));
  assert.deepStrictEqual(index[0], [...EX.INDEX_COLUMNS]);
  assert.equal(index.length, 2, 'one signed copy of this document today');
  const row = Object.fromEntries(index[0].map((k, i) => [k, index[1][i]]));
  const pdf = files.find((f) => f.name === row.signed_copy_file);
  assert.ok(pdf, 'the copy is in the archive');
  assert.equal(sha(pdf.data), row.signed_copy_sha256);
  assert.equal(new TextDecoder().decode(pdf.data.slice(0, 5)), '%PDF-');
  assert.equal(row.audit_report_file, '');
  // The same bytes as the single download from the record view.
  const single = await api('GET', `/records/${row.record_id}/pdf`, { cookie: S.admin });
  assert.equal(sha(single.buf), row.signed_copy_sha256);
  // The PDF check on the public verify page accepts the copy from the archive.
  const check = await fetch(`${base}/api/verify/${row.verify_code}/check`, { method: 'POST', body: pdf.data });
  assert.equal(check.status, 200);
  const checked = await check.json();
  assert.equal(checked.pdf.match, true, JSON.stringify(checked));
  // With audit reports.
  const withAudit = ZIP.unzip((await api('GET', `/export/copies.zip?template=${TPL}&audit=1`, { cookie: S.admin })).buf);
  const idx = csvRows(new TextDecoder().decode(withAudit[1].data));
  const ar = idx[0].indexOf('audit_report_file');
  assert.match(idx[1][ar], /^audit-reports\/.+\.pdf$/);
  const rep = withAudit.find((f) => f.name === idx[1][ar]);
  assert.equal(sha(rep.data), idx[1][idx[0].indexOf('audit_report_sha256')]);
  // Each export is in the audit trail with counts only, no names.
  const ev = (await api('GET', '/events?type=export.created&limit=500', { cookie: S.admin })).data.events;
  const zipEvents = ev.filter((e) => e.data.kind === 'copies_zip');
  assert.ok(zipEvents.length >= 2);
  assert.ok(zipEvents.some((e) => e.data.audit_reports === true && e.data.records === 1 && e.data.template === TPL));
  assert.ok(ev.some((e) => e.data.kind === 'template_csv' && e.data.template === TPL));
  assert.doesNotMatch(JSON.stringify(ev), /Ana Lima|ana@example/);
});

test('an archive takes at most MAX_COPIES records; a bigger range is refused with the count', { skip: !NODE }, () => {
  assert.equal(EX.MAX_COPIES, 200);
  const who = { id: 1, role: 'admin', ip: '127.0.0.1', user_agent: 'unit' };
  assert.throws(() => EX.copiesZip({}, who, { max: 1 }), (e) => e.status === 413 && /holds \d+ signed copies.*at most 1/.test(e.message));
  // Inside the limit the same call works.
  const out = EX.copiesZip({}, who, { max: 500 });
  assert.ok(out.zip.length > 1000);
});

test('no parts supplier link or name in the bulk export code or files', async () => {
  for (const f of ['src/zip.js']) assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), /parts4cells/i);
  const z = ZIP.unzip((await api('GET', `/export/copies.zip?template=${TPL}`, { cookie: S.admin })).buf);
  for (const f of z.filter((x) => /\.(txt|csv)$/.test(x.name))) assert.doesNotMatch(new TextDecoder().decode(f.data), /parts4cells/i);
});
