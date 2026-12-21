// MVP item 10: the PDF writer, the signed copy and the audit report. The first tests build PDFs
// from a fixed record with no server. The rest run against a fresh Node server, or against
// wrangler dev with TEST_URL (see test/auth.test.js), and check that the server's PDF is byte for
// byte the one this machine draws from the same record, so both runtimes give the same file.
//
// Every PDF is opened with pdf.js (a dev dependency used only here, never shipped) to read its
// text and its attached files back.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CODE = process.env.TEST_SETUP_CODE || 'test-setup-code';
const NODE = !process.env.TEST_URL;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orw-pdf-'));
if (NODE) { process.env.SETUP_CODE = CODE; process.env.PASSWORD_ITERATIONS = '1000'; }
const app = NODE ? require('../server') : null;
const PDF = require('../src/pdf');
const { canonical } = require('../src/canonical');
const W = require('../src/sign-wording');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// ---------- reading a PDF back

let pdfjs;
async function open(bytes) {
  pdfjs = pdfjs || await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0, isEvalSupported: false, disableFontFace: true, useSystemFonts: false, stopAtErrors: true }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const tc = await page.getTextContent();
    pages.push(tc.items.map((x) => x.str).join('\n'));
  }
  const files = (await doc.getAttachments()) || {};
  const out = { pages: pages.length, text: pages.join('\n'), files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, Buffer.from(v.content)])), fonts: Buffer.from(bytes).toString('latin1').match(/\/BaseFont \/[A-Za-z-]+/g) };
  await doc.destroy();
  return out;
}

// ---------- a fixed record

const DRAWN = { method: 'drawn', pad: { width: 320, height: 160 }, strokes: [
  [[20, 100, 0], [40, 60, 16], [60, 110, 33], [80, 70, 50]],
  [[100, 90, 300], [140, 95, 316], [180, 88, 333]],
  [[200, 60, 600], [230, 120, 616]],
] };

function fixedRecord(over = {}) {
  return {
    format: 'openrepair-waivers-record', format_version: 1, record_id: 'rec_0011223344556677889a', verify_code: 'ABCD-EFGH-JKMN',
    shop: { name: 'Corner Phone Fix' },
    template: { slug: 'repair-terms', version: 2, version_hash: 'a'.repeat(64) },
    document: [
      { type: 'heading', text: 'Repair terms' },
      { type: 'paragraph', text: 'These terms cover the repair of the device listed below (ticket 1001). Please read them before you sign.' },
      { type: 'field', id: 'inspection_fee', label: 'Inspection fee', kind: 'text', filled_by: 'shop', required: true, value: 'Set by the test shop' },
      { type: 'field', id: 'colour', label: 'Device colour', kind: 'text', filled_by: 'customer', required: false, value: null },
      { type: 'clause', id: 'backup', text: 'I have backed up my data, or I accept that it may be lost.', ack: 'checkbox', required: true },
      { type: 'clause', id: 'quote', text: 'The shop will call me before doing work that costs more than the quote.', ack: 'initials', required: true },
      { type: 'clause', id: 'news', text: 'An optional point that was left unmarked.', ack: 'checkbox', required: false },
      { type: 'signature', id: 'sig', label: 'Customer signature', typed_name_required: true },
    ],
    fields: { inspection_fee: 'Set by the test shop', colour: null },
    clauses: [
      { id: 'backup', ack: 'checkbox', mark: 'ticked', at: '2026-12-07T09:10:01.000Z' },
      { id: 'quote', ack: 'initials', mark: 'SC', at: '2026-12-07T09:10:05.000Z' },
    ],
    signature: DRAWN, typed_name: 'Sam Carter', button_label: W.SIGN.sign_button,
    signer: { name: 'Sam Carter', phone: '555 0100', email: 'sam@example.com' },
    device: { make: 'Phone Maker', model: 'Model 13', serial: 'SN123456' },
    ticket_number: '1001', channel: 'link',
    consent: { version: 1, text: W.CONSENT.body.replace('{{shop.name}}', 'Corner Phone Fix'), checkbox: W.CONSENT.checkbox, hash: 'b'.repeat(64), accepted_at: '2026-12-07T09:09:00.000Z' },
    created_at: '2026-12-07T09:00:00.000Z', opened_at: '2026-12-07T09:08:00.000Z', signed_at: '2026-12-07T09:11:00.000Z',
    offline: false, last_event_hash: 'c'.repeat(64), ...over,
  };
}
const rowOf = (rec) => { const body = canonical(rec); return { body, hash: sha(Buffer.from(body, 'utf8')), verify_code: rec.verify_code }; };
const EVENTS = [
  ['signing.created', 'user:1', '09:00:00'], ['signing.sent', 'user:1', '09:00:01'], ['document.opened', 'customer', '09:08:00'],
  ['consent.shown', 'customer', '09:08:00'], ['consent.accepted', 'customer', '09:09:00'], ['document.shown', 'customer', '09:09:00'],
  ['clause.marked', 'customer', '09:10:01'], ['clause.marked', 'customer', '09:10:05'], ['signature.captured', 'customer', '09:11:00'],
  ['record.sealed', 'customer', '09:11:00'], ['copy.downloaded', 'customer', '09:12:00'],
].map(([type, actor, t], i) => ({ seq: 20 + i, type, actor, at: `2026-12-07T${t}.000Z`, data: {}, prev_hash: String(i).repeat(64).slice(0, 64), hash: String(i + 1).repeat(64).slice(0, 64) }));

// Pinned: change only on purpose, when the layout or wording of the signed copy changes.
const PINNED_COPY = '86768ce627bf961952eba395e05495afbdc09b2a80238212d396ace5eec5c834';

test('the signed copy is the same bytes on every run, and its hash is pinned', () => {
  const row = rowOf(fixedRecord());
  const a = PDF.signedCopy(row, { events: EVENTS }).bytes;
  const b = PDF.signedCopy(row, { events: EVENTS }).bytes;
  assert.ok(Buffer.from(a).equals(Buffer.from(b)));
  assert.equal(Buffer.from(a.slice(0, 9)).toString('latin1'), '%PDF-1.7\n');
  assert.ok(Buffer.from(a.slice(-6)).toString('latin1') === '%%EOF\n');
  assert.equal(sha(a), PINNED_COPY, 'the signed copy layout changed: update PINNED_COPY only if that was meant');
  // Events after the seal never change the copy, so a later download gives the same file.
  const later = PDF.signedCopy(row, { events: [...EVENTS, { ...EVENTS[10], seq: 99, type: 'note.added' }] }).bytes;
  assert.ok(Buffer.from(a).equals(Buffer.from(later)));
});

test('the signed copy opens and holds the document, the marks, the name, the time, the hash and the code', async () => {
  const rec = fixedRecord();
  const row = rowOf(rec);
  const doc = await open(PDF.signedCopy(row, { events: EVENTS }).bytes);
  assert.equal(doc.pages, 2);
  for (const want of ['Corner Phone Fix', 'Repair terms', 'I have backed up my data, or I accept that it may be lost.', 'Ticked at 2026-12-07 09:10:01 UTC',
    'Initialled SC at 2026-12-07 09:10:05 UTC', 'Not marked (optional point)', 'Set by the test shop', 'Signed by drawing', 'Sam Carter',
    '2026-12-07 09:11:00 UTC', row.hash, 'ABCD-EFGH-JKMN', 'a'.repeat(64), 'c'.repeat(64), W.CONSENT.checkbox, 'Record sealed', 'Signing started']) {
    assert.ok(doc.text.includes(want), `missing: ${want}`);
  }
  assert.ok(!doc.text.includes('Copy downloaded'), 'the audit summary stops at the seal');
  assert.match(doc.text, /Device colour:\s*\n?none/);
  // The fonts are the standard ones only; nothing is embedded.
  assert.deepStrictEqual([...new Set(doc.fonts)].sort(), ['/BaseFont /Courier', '/BaseFont /Helvetica', '/BaseFont /Helvetica-Bold', '/BaseFont /Times-Italic']);
});

test('the sealed record attached inside the copy reads back and hashes to the record hash', async () => {
  const row = rowOf(fixedRecord());
  const doc = await open(PDF.signedCopy(row).bytes);
  assert.deepStrictEqual(Object.keys(doc.files), ['record.json']);
  assert.equal(doc.files['record.json'].toString('utf8'), row.body);
  assert.equal(sha(doc.files['record.json']), row.hash);
});

test('a typed signature is set in Times Italic and named as typed', async () => {
  const sig = { method: 'typed', text: 'Sam Carter', confirm_label: W.SIGN.typed_confirm, confirm_hash: 'd'.repeat(64) };
  const bytes = PDF.signedCopy(rowOf(fixedRecord({ signature: sig }))).bytes;
  const doc = await open(bytes);
  assert.ok(doc.text.includes('Signed by typing'));
  assert.ok(doc.text.includes(`Confirmed: ${W.SIGN.typed_confirm}`));
  assert.match(Buffer.from(bytes).toString('latin1'), /\/F3 \d+ Tf [\d.]+ [\d.]+ Td \(Sam Carter\) Tj/);
});

test('letters outside every bundled font are shown plainly, counted and explained; the record keeps them', async () => {
  // Turkish letters now come from the bundled font (test/pdf-font.test.js); Chinese does not.
  const name = 'Ayşe Yılmaz 李';
  const row = rowOf(fixedRecord({ typed_name: name, signer: { name, phone: null, email: null } }));
  const out = PDF.signedCopy(row);
  assert.equal(out.fonts, 'bundled');
  // One letter, printed twice (the name and the customer line).
  assert.equal(out.missing, 2);
  const doc = await open(out.bytes);
  assert.ok(doc.text.includes('Ayşe Yılmaz ?'));
  assert.match(doc.text, /2 characters in this record cannot be shown/);
  assert.ok(doc.files['record.json'].toString('utf8').includes(name));
  // The standard fonts only, as copies were drawn before the bundled font: six letters plain.
  const old = PDF.signedCopy(row, { fonts: 'standard' });
  assert.equal(old.fonts, 'standard');
  assert.equal(old.missing, 6);
  const oldDoc = await open(old.bytes);
  assert.ok(oldDoc.text.includes('Ayse Yilmaz ?'));
  assert.match(oldDoc.text, /6 characters in this record cannot be shown/);
  // A record that fits the fonts carries no such line.
  assert.doesNotMatch((await open(PDF.signedCopy(rowOf(fixedRecord())).bytes)).text, /cannot be shown/);
});

test('brackets, backslashes and Western European letters are written safely and read back exactly', async () => {
  const text = 'Screen (front) and back\\cover, a lone ) bracket and a lone ( one, café crème, Größe, 20 € fee.';
  const rec = fixedRecord();
  rec.document[1] = { type: 'paragraph', text };
  const doc = await open(PDF.signedCopy(rowOf(rec)).bytes);
  assert.ok(doc.text.replace(/\n/g, ' ').includes(text), doc.text.slice(0, 400));
});

test('a void signing says so at the top of the copy', async () => {
  const doc = await open(PDF.signedCopy(rowOf(fixedRecord()), { voided: { at: '2026-12-08T10:00:00.000Z', reason: 'Wrong customer' } }).bytes);
  assert.ok(doc.text.includes('This signing was voided by the shop on 2026-12-08 10:00:00 UTC.'));
  assert.ok(doc.text.includes('Reason: Wrong customer'));
});

test('a record that does not match its hash is refused', () => {
  const row = rowOf(fixedRecord());
  assert.throws(() => PDF.signedCopy({ ...row, hash: 'f'.repeat(64) }), /does not match/);
});

test('a long document flows over pages and every line stays inside the page', async () => {
  const rec = fixedRecord();
  const long = Array.from({ length: 60 }, (_, i) => ({ type: 'clause', id: `c${i}`, text: `Point ${i + 1}. ${'A long sentence about the repair. '.repeat(6)}Averyveryverylongwordwithoutanyspacesatallthatmustbesplitacrosslinessafely`, ack: 'checkbox', required: false }));
  rec.document = [rec.document[0], ...long, rec.document[7]];
  const bytes = PDF.signedCopy(rowOf(rec)).bytes;
  const doc = await open(bytes);
  assert.ok(doc.pages >= 4);
  // No text is placed beyond the right margin or below the bottom margin.
  const s = Buffer.from(bytes).toString('latin1');
  for (const m of s.matchAll(/ ([\d.]+) ([\d.]+) Td/g)) {
    assert.ok(Number(m[1]) >= 56 && Number(m[1]) <= 540, `x ${m[1]}`);
    assert.ok(Number(m[2]) >= 36, `y ${m[2]}`);
  }
  assert.ok(doc.text.includes('Point 60.'));
});

test('the audit report lists every event in order and its hash covers the attached events', async () => {
  const row = rowOf(fixedRecord());
  const out = PDF.auditReport(row, EVENTS, { made: { at: '2026-12-07T12:00:00.000Z', chain: { ok: true } }, names: { 'user:1': 'Owner', customer: 'Customer' } });
  const again = PDF.auditReport(row, EVENTS, { made: { at: '2026-12-07T12:00:00.000Z', chain: { ok: true } }, names: { 'user:1': 'Owner', customer: 'Customer' } });
  assert.ok(Buffer.from(out.bytes).equals(Buffer.from(again.bytes)));
  const doc = await open(out.bytes);
  const seqs = [...doc.text.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
  assert.deepStrictEqual(seqs, EVENTS.map((e) => e.seq));
  for (const e of EVENTS) assert.ok(doc.text.includes(e.hash), `event ${e.seq} hash`);
  assert.ok(doc.text.includes('intact when this report was made'));
  assert.ok(doc.text.includes('by Owner'));
  assert.equal(sha(doc.files['events.json']), out.report_hash);
  assert.ok(doc.text.includes(out.report_hash));
  assert.deepStrictEqual(JSON.parse(doc.files['events.json']).events.map((e) => e.seq), EVENTS.map((e) => e.seq));
  const bad = await open(PDF.auditReport(row, EVENTS, { made: { at: '2026-12-07T12:00:00.000Z', chain: { ok: false, first_bad: 23 } } }).bytes);
  assert.ok(bad.text.includes('problem found at event 23'));
});

test('no PDF names a parts supplier', () => {
  const row = rowOf(fixedRecord());
  for (const bytes of [PDF.signedCopy(row, { events: EVENTS }).bytes, PDF.auditReport(row, EVENTS).bytes]) {
    assert.doesNotMatch(Buffer.from(bytes).toString('latin1'), /parts4cells|p4c|supplier/i);
  }
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'src', 'pdf.js'), 'utf8').replace(/^\/\/.*$/gm, ''), /parts4cells|p4c|supplier/i);
});

// ---------- through the server

let base; let server;
const S = {};
async function call(method, p, { body, cookie, bytes } = {}) {
  const headers = { 'content-type': 'application/json', 'user-agent': 'orw-pdf-test/1' };
  if (cookie) headers.cookie = cookie;
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const buf = Buffer.from(await r.arrayBuffer());
  let data = null;
  if (!bytes) { try { data = JSON.parse(buf.toString('utf8')); } catch { data = buf.toString('utf8'); } }
  const set = r.headers.getSetCookie?.() || [];
  return { status: r.status, data, buf, headers: r.headers, cookie: set.length ? set[0].split(';')[0] : null };
}
const api = (m, p, o) => call(m, '/api' + p, o);
const sign = (m, token, p = '', body) => api(m, `/sign/${encodeURIComponent(token)}${p}`, { body });
const tokenOf = (link) => link.url.split('/s/')[1];

let FORM;
test.before(async () => {
  if (app) { server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; } else base = process.env.TEST_URL.replace(/\/$/, '');
  const admin = { name: 'Owner', email: 'owner@example.com', password: 'admin-pass-1234' };
  if ((await api('GET', '/status')).data.setup_required) await api('POST', '/setup', { body: { shop_name: 'Test Shop', ...admin, setup_code: CODE } });
  S.admin = (await api('POST', '/login', { body: admin })).cookie;
  const u = { name: 'Pdf tech', email: 'pdf-tech@example.com', password: 'tech-pass-1234', role: 'tech' };
  await api('POST', '/users', { cookie: S.admin, body: u });
  S.tech = (await api('POST', '/login', { body: u })).cookie;
  assert.ok(S.admin && S.tech, 'could not sign in');
  const r = await api('POST', '/templates', { cookie: S.admin, body: { name: `Pdf test form ${Date.now()}`, blocks: [
    { type: 'heading', text: 'Pdf test form' },
    { type: 'paragraph', text: 'For {{customer.name}} at {{shop.name}}, ticket {{ticket.number}}.' },
    { type: 'field', id: 'colour', label: 'Device colour', kind: 'text', filled_by: 'customer', required: true },
    { type: 'clause', id: 'one', text: 'I have read point one.', ack: 'checkbox', required: true },
    { type: 'clause', id: 'two', text: 'I have read point two.', ack: 'initials', required: true },
    { type: 'signature', id: 'sig', label: 'Customer signature', typed_name_required: true },
  ] } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  FORM = r.data.template.slug;
});
test.after(() => server?.close());

async function signed() {
  const made = await api('POST', '/signings', { cookie: S.tech, body: {
    template: FORM, customer: { name: 'Sam Carter', phone: '555 0100', email: 'sam@example.com' },
    device: { make: 'Phone Maker', model: 'Model 13', serial: 'SN123456' }, ticket_number: '1001',
  } });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  const token = tokenOf(made.data.link);
  await sign('GET', token);
  assert.equal((await sign('POST', token, '/events', { type: 'consent.accepted', agree: true })).status, 200);
  assert.equal((await sign('POST', token, '/events', { type: 'clause.marked', clause: 'one' })).status, 200);
  assert.equal((await sign('POST', token, '/events', { type: 'clause.marked', clause: 'two', initials: 'SC' })).status, 200);
  const done = await sign('POST', token, '/complete', { fields: { colour: 'Blue' }, typed_name: 'Sam Carter', signature: { method: 'drawn', width: 320, height: 160, strokes: DRAWN.strokes }, button_label: W.SIGN.sign_button });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  return { id: made.data.signing.id, token, done: done.data };
}
async function eventsOf(id) { return (await api('GET', `/events?signing_id=${id}&limit=500`, { cookie: S.admin })).data.events; }

test('the server copy is byte for byte the copy drawn here from the same record', async () => {
  const { id, done } = await signed();
  assert.equal(done.wording.download, W.SIGN.download_button);
  assert.ok(done.copy_until);
  const r = await api('GET', `/records/${done.record_id}/pdf`, { cookie: S.tech, bytes: true });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'application/pdf');
  assert.equal(r.headers.get('content-disposition'), `attachment; filename="signed-copy-${done.verify_code}.pdf"`);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const rec = (await api('GET', `/records/${done.record_id}`, { cookie: S.tech })).data;
  const body = canonical(rec.record);
  assert.equal(sha(Buffer.from(body, 'utf8')), done.record_hash);
  const local = PDF.signedCopy({ body, hash: rec.hash }, { events: await eventsOf(id) }).bytes;
  assert.ok(r.buf.equals(Buffer.from(local)), 'server and local PDF differ');
  const doc = await open(r.buf);
  assert.equal(sha(doc.files['record.json']), done.record_hash);
  assert.ok(doc.text.includes('Blue'));
  assert.doesNotMatch(r.buf.toString('latin1'), /parts4cells|p4c|supplier/i);
  // A second download is the same file, and both downloads are in the audit trail.
  const again = await api('GET', `/records/${done.record_id}/pdf`, { cookie: S.tech, bytes: true });
  assert.ok(again.buf.equals(r.buf));
  const dl = (await eventsOf(id)).filter((e) => e.type === 'copy.downloaded');
  assert.equal(dl.length, 2);
  assert.deepStrictEqual(dl[0].data, { record_id: done.record_id, file: 'signed_copy', by: 'staff' });
});

test('the customer downloads their own copy from the same link, and the download is audited', async () => {
  const { id, token, done } = await signed();
  const mine = await sign('GET', token, '/pdf');
  assert.equal(mine.status, 200);
  assert.equal(mine.headers.get('content-type'), 'application/pdf');
  assert.equal(mine.headers.get('referrer-policy'), 'no-referrer');
  const staff = await api('GET', `/records/${done.record_id}/pdf`, { cookie: S.tech, bytes: true });
  assert.ok(Buffer.from(mine.buf).equals(staff.buf));
  const ev = (await eventsOf(id)).filter((e) => e.type === 'copy.downloaded');
  assert.equal(ev[0].actor, 'customer');
  assert.equal(ev[0].data.by, 'customer');
  // The link still cannot open the document again.
  assert.equal((await sign('GET', token)).status, 410);
  assert.equal((await sign('GET', 'AAAAAAAAAAAAAAAAAAAAAA', '/pdf')).status, 410);
});

test('a link that is not signed yet, or a voided signing, gives no copy to the customer', async () => {
  const made = await api('POST', '/signings', { cookie: S.tech, body: { template: FORM, customer: { name: 'Sam Carter' } } });
  assert.equal((await sign('GET', tokenOf(made.data.link), '/pdf')).status, 410);
  const { id, token, done } = await signed();
  assert.equal((await api('POST', `/signings/${id}/void`, { cookie: S.admin, body: { reason: 'Wrong ticket' } })).status, 200);
  assert.equal((await sign('GET', token, '/pdf')).status, 410);
  const staff = await api('GET', `/records/${done.record_id}/pdf`, { cookie: S.tech, bytes: true });
  assert.equal(staff.status, 200);
  assert.ok((await open(staff.buf)).text.includes('Reason: Wrong ticket'));
});

test('the customer copy stops when the link expires, and is never given out on a shop tablet', { skip: !NODE }, async () => {
  const clock = require('../src/clock');
  const db = require('../src/db');
  const a = await signed();
  const b = await signed();
  db.run("UPDATE signings SET channel = 'kiosk' WHERE id = ?", b.id);
  const k = await sign('GET', b.token, '/pdf');
  assert.equal(k.status, 403);
  assert.equal(k.data.error, W.SIGN.copy_kiosk);
  clock.advanceForTests(48 * 3600e3 + 1000);
  try { assert.equal((await sign('GET', a.token, '/pdf')).status, 410); } finally { clock.resetForTests(); }
  assert.equal((await sign('GET', a.token, '/pdf')).status, 200);
});

test('the audit report from the server lists every event of the signing in order', async () => {
  const { id, done } = await signed();
  const r = await api('GET', `/records/${done.record_id}/audit.pdf`, { cookie: S.tech, bytes: true });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-disposition'), `attachment; filename="audit-report-${done.verify_code}.pdf"`);
  const doc = await open(r.buf);
  const before = (await eventsOf(id)).filter((e) => !(e.type === 'copy.downloaded' && e.data.file === 'audit_report'));
  const seqs = [...doc.text.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
  assert.deepStrictEqual(seqs, before.map((e) => e.seq));
  assert.ok(doc.text.includes('intact when this report was made'));
  assert.ok(doc.text.includes('by Pdf tech'));
  const report = JSON.parse(doc.files['events.json']);
  assert.equal(report.record_hash, done.record_hash);
  const last = (await eventsOf(id)).at(-1);
  assert.equal(last.type, 'copy.downloaded');
  assert.equal(last.data.report_hash, sha(doc.files['events.json']));
  assert.doesNotMatch(r.buf.toString('latin1'), /parts4cells|p4c|supplier/i);
});

test('a PDF of an unknown record is a 404, and staff downloads need a sign in', async () => {
  assert.equal((await api('GET', '/records/rec_missing/pdf', { cookie: S.tech })).status, 404);
  assert.equal((await api('GET', '/records/rec_missing/audit.pdf', { cookie: S.tech })).status, 404);
  assert.equal((await api('GET', '/records/rec_missing/pdf')).status, 401);
});
