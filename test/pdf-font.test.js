// The bundled open font for PDF copies (phase 4, 2026-12-21). A record or report with letters the
// standard PDF fonts cannot show (Turkish, Polish, Czech, Vietnamese, Greek, Cyrillic and more) is
// drawn with DejaVu Sans, cut down to the glyphs it uses and embedded. Records that fit the standard
// fonts keep the exact same bytes as before. The first tests need no server; the rest run against a
// fresh Node server, or against wrangler dev with TEST_URL (see test/auth.test.js).
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CODE = process.env.TEST_SETUP_CODE || 'test-setup-code';
const NODE = !process.env.TEST_URL;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orw-pdf-font-'));
if (NODE) { process.env.SETUP_CODE = CODE; process.env.PASSWORD_ITERATIONS = '1000'; }
const app = NODE ? require('../server') : null;
const PDF = require('../src/pdf');
const TTF = require('../src/ttf');
const DATA = require('../src/pdf-font-data');
const { canonical } = require('../src/canonical');
const ROOT = path.join(__dirname, '..');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const latin1 = (b) => Buffer.from(b).toString('latin1');

let pdfjs;
async function open(bytes) {
  pdfjs = pdfjs || await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0, isEvalSupported: false, disableFontFace: true, useSystemFonts: false, stopAtErrors: true }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) pages.push((await (await doc.getPage(i)).getTextContent()).items.map((x) => x.str).join('\n'));
  const files = (await doc.getAttachments()) || {};
  await doc.destroy();
  return { text: pages.join('\n'), files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, Buffer.from(v.content)])) };
}

// The embedded font files of a PDF (FontFile2 streams), as bytes.
function fontFiles(bytes) {
  const s = latin1(bytes);
  const out = [];
  const re = /<< \/Length1 (\d+) \/Length (\d+) >>\nstream\n/g;
  let m;
  while ((m = re.exec(s))) out.push(Buffer.from(bytes).subarray(m.index + m[0].length, m.index + m[0].length + Number(m[2])));
  return out;
}

const DRAWN = { method: 'drawn', pad: { width: 320, height: 160 }, strokes: [[[20, 100, 0], [40, 60, 16], [60, 110, 33]]] };
function record(over = {}) {
  return {
    format: 'openrepair-waivers-record', format_version: 1, record_id: 'rec_00112233445566778899', verify_code: 'ABCD-EFGH-JKMN',
    shop: { name: 'Corner Phone Fix' },
    template: { slug: 'repair-terms', version: 1, version_hash: 'a'.repeat(64) },
    document: [
      { type: 'heading', text: 'Repair terms' },
      { type: 'paragraph', text: 'Please read these terms before you sign.' },
      { type: 'clause', id: 'one', text: 'Data on the device may be lost.', ack: 'checkbox', required: true },
      { type: 'signature', id: 'sig', label: 'Customer signature' },
    ],
    clauses: [{ id: 'one', mark: 'ticked', at: '2026-12-21T10:00:00.000Z' }],
    signature: DRAWN, typed_name: 'Sam Carter', signed_at: '2026-12-21T10:01:00.000Z',
    signer: { name: 'Sam Carter', phone: null, email: null }, channel: 'link',
    consent: { text: 'I agree to sign on screen.', checkbox: 'I agree', accepted_at: '2026-12-21T10:00:00.000Z' },
    last_event_hash: 'b'.repeat(64),
    ...over,
  };
}
const rowOf = (rec) => { const body = canonical(rec); return { body, hash: sha(Buffer.from(body, 'utf8')), verify_code: rec.verify_code }; };
const EVENTS = [
  { seq: 1, type: 'signing.created', at: '2026-12-21T09:59:00.000Z', actor: 'user:1', data: {}, prev_hash: '0'.repeat(64), hash: '1'.repeat(64) },
  { seq: 2, type: 'record.sealed', at: '2026-12-21T10:01:00.000Z', actor: null, data: {}, prev_hash: '1'.repeat(64), hash: '2'.repeat(64) },
];

const SAMPLES = {
  Turkish: 'Ayşe Yılmaz, Gökhan Öztürk, Çağrı Işık, İstanbul. Ekran değişimi 1.500 ₺.',
  Polish: 'Zażółć gęślą jaźń, Łódź.',
  Czech: 'Příliš žluťoučký kůň úpěl ďábelské ódy.',
  Romanian: 'Ștefan Țăran, București.',
  Vietnamese: 'Nguyễn Văn Đức, Thành phố Hồ Chí Minh.',
  Greek: 'Γιώργος Παπαδόπουλος, Αθήνα.',
  Russian: 'Сергей Иванов, ремонт экрана.',
  Ukrainian: 'Ґанна Їжак, Київ.',
};

// ---------- the font itself

test('the bundled font is DejaVu Sans as built by the script, with its license in the repo', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/pdf-font-data.js'), 'utf8');
  for (const [key, file] of [['regular', 'DejaVuSans.ttf'], ['bold', 'DejaVuSans-Bold.ttf']]) {
    const m = new RegExp(`// ${file.replace('.', '\\.')}: original SHA-256 [0-9a-f]{64}, cut down SHA-256 ([0-9a-f]{64})`).exec(src);
    assert.ok(m, `${file} line`);
    assert.equal(sha(Buffer.from(DATA[key], 'base64')), m[1], `${file} matches the hash the script wrote`);
    const f = TTF.parse(new Uint8Array(Buffer.from(DATA[key], 'base64')));
    assert.equal(f.upm, 2048);
    for (const t of Object.values(SAMPLES)) for (const ch of t) assert.ok(f.cmap.has(ch.codePointAt(0)), `${file} has ${ch}`);
  }
  const lic = fs.readFileSync(path.join(ROOT, 'fonts/LICENSE-DejaVu.txt'), 'utf8');
  assert.match(lic, /Bitstream Vera Fonts Copyright/);
  assert.match(lic, /Arev Fonts Copyright/);
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts/build-pdf-font.py')));
});

test('a cut down font keeps every glyph number, holds only the glyphs used, and has valid checksums', () => {
  const f = TTF.parse(new Uint8Array(Buffer.from(DATA.regular, 'base64')));
  const gids = [...'Ayşe Ǻ'].map((c) => f.cmap.get(c.codePointAt(0)));
  const cut = TTF.subset(f, gids);
  const g = TTF.parse(cut);
  assert.equal(g.numGlyphs, f.numGlyphs);
  assert.deepStrictEqual(g.widths, f.widths);
  const kept = [];
  for (let i = 0; i < g.numGlyphs; i++) if (g.loca[i + 1] > g.loca[i]) kept.push(i);
  // Glyph 0, the glyphs asked for (the space has no outline) and the parts of composite glyphs.
  const want = new Set([0, ...gids]);
  for (const x of [...want]) for (const c of TTF.components(f, x)) want.add(c);
  assert.deepStrictEqual(kept, [...want].filter((x) => f.loca[x + 1] > f.loca[x]).sort((a, b) => a - b));
  assert.ok(TTF.components(f, f.cmap.get(0x01FA)).length > 0, 'a composite glyph was part of the test');
  // The whole file sums to the TrueType magic number.
  const pad = new Uint8Array((cut.length + 3) & ~3); pad.set(cut);
  const dv = new DataView(pad.buffer);
  let sum = 0; for (let i = 0; i < pad.length; i += 4) sum = (sum + dv.getUint32(i)) >>> 0;
  assert.equal(sum, 0xB1B0AFBA);
  assert.ok(cut.length < 40000, `small: ${cut.length} bytes`);
});

// ---------- PDF copies

test('records that fit the standard fonts keep the exact same file as before', () => {
  for (const rec of [record(), record({ typed_name: 'Zoë Müller', signer: { name: 'Zoë Müller', phone: null, email: null } })]) {
    const out = PDF.signedCopy(rowOf(rec), { events: EVENTS });
    assert.equal(out.fonts, 'standard');
    assert.equal(out.missing, 0);
    assert.ok(Buffer.from(out.bytes).equals(Buffer.from(PDF.signedCopy(rowOf(rec), { events: EVENTS, fonts: 'standard' }).bytes)));
    assert.doesNotMatch(latin1(out.bytes), /FontFile2|Type0/);
  }
});

for (const [lang, text] of Object.entries(SAMPLES)) {
  test(`${lang}: every letter is drawn with the bundled font and reads back exactly`, async () => {
    const name = text.split(',')[0];
    const rec = record({ shop: { name: `${name} Repair` }, typed_name: name, signer: { name, phone: null, email: null } });
    rec.document[1] = { type: 'paragraph', text };
    const out = PDF.signedCopy(rowOf(rec), { events: EVENTS });
    assert.equal(out.fonts, 'bundled');
    assert.equal(out.missing, 0);
    const doc = await open(out.bytes);
    const flat = doc.text.replace(/\s+/g, ' ');
    assert.ok(flat.includes(text), `${lang} paragraph: ${flat.slice(0, 300)}`);
    assert.ok(flat.includes(`Customer: ${name}`), `${lang} name`);
    assert.ok(flat.includes(`${name} Repair. Verify code ABCD-EFGH-JKMN.`), `${lang} footer`);
    assert.doesNotMatch(flat, /cannot be shown/);
    assert.ok(doc.files['record.json'].equals(Buffer.from(rowOf(rec).body, 'utf8')));
  });
}

test('the bundled font is embedded as a cut down Type 0 font with a ToUnicode map; hashes stay in Courier', () => {
  const rec = record({ typed_name: 'Ayşe Yılmaz', signer: { name: 'Ayşe Yılmaz', phone: null, email: null } });
  const bytes = PDF.signedCopy(rowOf(rec), { events: EVENTS }).bytes;
  const s = latin1(bytes);
  const names = [...new Set(s.match(/\/BaseFont \/[A-Z]{6}\+DejaVuSans(-Bold)?\b/g))].map((x) => x.replace(/[A-Z]{6}\+/, '')).sort();
  assert.deepStrictEqual(names, ['/BaseFont /DejaVuSans', '/BaseFont /DejaVuSans-Bold']);
  assert.match(s, /\/Subtype \/CIDFontType2 /);
  assert.match(s, /\/Encoding \/Identity-H /);
  assert.match(s, /\/CIDToGIDMap \/Identity /);
  assert.match(s, /beginbfchar/);
  assert.match(s, /\/BaseFont \/Courier /);
  assert.doesNotMatch(s, /\/BaseFont \/Helvetica|\/BaseFont \/Times-Italic/);
  // Every embedded font is a cut down copy that still parses, and the file stays small.
  const files = fontFiles(bytes);
  assert.equal(files.length, 2);
  for (const f of files) { const p = TTF.parse(new Uint8Array(f)); assert.ok(p.numGlyphs > 1000); assert.ok(f.length < 45000); }
  assert.ok(bytes.length < 120000, `file size ${bytes.length}`);
  // The same record always gives the same bytes.
  assert.ok(Buffer.from(bytes).equals(Buffer.from(PDF.signedCopy(rowOf(rec), { events: EVENTS }).bytes)));
});

test('a typed signature in the bundled font is drawn slanted, at a size that fits the box', async () => {
  const rec = record({ signature: { method: 'typed', text: 'Çağrı Işık' }, typed_name: 'Çağrı Işık' });
  const bytes = PDF.signedCopy(rowOf(rec)).bytes;
  const m = /BT \/F1 (\d+) Tf 1 0 0\.21 1 [\d.]+ [\d.]+ Tm <[0-9A-F]+> Tj ET/.exec(latin1(bytes));
  assert.ok(m, 'slanted text matrix');
  assert.ok(Number(m[1]) <= 24 && Number(m[1]) >= 8);
  assert.ok((await open(bytes)).text.includes('Çağrı Işık'));
});

test('letters no bundled font has are still counted and explained, with the rest drawn properly', async () => {
  const rec = record({ typed_name: 'Ayşe 李 محمد', signer: { name: 'Ayşe 李 محمد', phone: null, email: null } });
  const out = PDF.signedCopy(rowOf(rec));
  assert.equal(out.fonts, 'bundled');
  // Five letters, printed twice (the name and the customer line).
  assert.equal(out.missing, 10);
  const text = (await open(out.bytes)).text.replace(/\s+/g, ' ');
  assert.ok(text.includes('Ayşe ? ????'));
  assert.match(text, /10 characters in this record cannot be shown/);
});

test('the audit report draws staff names and the shop name with the bundled font when needed', async () => {
  const rec = record({ shop: { name: 'Şişli Telefon' } });
  const out = PDF.auditReport(rowOf(rec), EVENTS, { made: { at: '2026-12-21T11:00:00.000Z', chain: { ok: true } }, names: { 'user:1': 'Çağla Doğan' } });
  assert.equal(out.fonts, 'bundled');
  assert.equal(out.missing, 0);
  const text = (await open(out.bytes)).text.replace(/\s+/g, ' ');
  assert.ok(text.includes('Şişli Telefon'));
  assert.ok(text.includes('by Çağla Doğan'));
  const plain = PDF.auditReport(rowOf(record()), EVENTS, { names: { 'user:1': 'Sam' } });
  assert.equal(plain.fonts, 'standard');
});

// ---------- end to end

let base; let server;
const S = {};
async function call(method, p, { body, cookie, raw } = {}) {
  const headers = { 'user-agent': 'orw-pdf-font-test/1' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (raw !== undefined) headers['content-type'] = 'application/pdf';
  if (cookie) headers.cookie = cookie;
  const r = await fetch(base + p, { method, headers, body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body) });
  const buf = Buffer.from(await r.arrayBuffer());
  let data = null;
  try { data = JSON.parse(buf.toString('utf8')); } catch { data = null; }
  const set = r.headers.getSetCookie?.() || [];
  return { status: r.status, data, buf, cookie: set.length ? set[0].split(';')[0] : null };
}
const api = (m, p, o) => call(m, '/api' + p, o);
const sign = (m, token, p = '', body) => api(m, `/sign/${encodeURIComponent(token)}${p}`, { body });
let FORM;

test.before(async () => {
  if (app) { server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; } else base = process.env.TEST_URL.replace(/\/$/, '');
  const admin = { name: 'Owner', email: 'owner@example.com', password: 'admin-pass-1234' };
  if ((await api('GET', '/status')).data.setup_required) await api('POST', '/setup', { body: { shop_name: 'Test Shop', ...admin, setup_code: CODE } });
  S.admin = (await api('POST', '/login', { body: admin })).cookie;
  assert.ok(S.admin, 'could not sign in');
  const t = await api('POST', '/templates', { cookie: S.admin, body: { name: `Font test ${Date.now()}`, blocks: [
    { type: 'heading', text: 'Onarım şartları' },
    { type: 'paragraph', text: 'Ticket: {{ticket.number}}' },
    { type: 'clause', id: 'one', text: 'Cihazdaki veriler silinebilir.', ack: 'checkbox', required: true },
    { type: 'signature', id: 'sig', label: 'Müşteri imzası', typed_name_required: false },
  ] } });
  assert.equal(t.status, 200, JSON.stringify(t.data));
  FORM = t.data.template.slug;
});
test.after(() => server?.close());

test('a Turkish signing: the copy matches on the verify page, and so does a copy drawn the old way', async () => {
  const made = await api('POST', '/signings', { cookie: S.admin, body: { template: FORM, channel: 'qr', ticket_number: 'T-81', customer: { name: 'Ayşe Yılmaz', phone: '555 0191' }, device: { make: 'Phone Maker', model: 'Model 13' } } });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  const token = made.data.link.url.split('/s/')[1];
  const view = (await sign('GET', token)).data;
  assert.equal((await sign('POST', token, '/events', { type: 'consent.accepted', agree: true })).status, 200);
  assert.equal((await sign('POST', token, '/events', { type: 'clause.marked', clause: 'one' })).status, 200);
  const done = await sign('POST', token, '/complete', { fields: {}, typed_name: 'Ayşe Yılmaz', signature: { method: 'typed', text: 'Ayşe Yılmaz', confirmed: true, confirm_label: view.wording.typed_confirm }, button_label: view.wording.sign_button });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  const pdf = await api('GET', `/records/${done.data.record_id}/pdf`, { cookie: S.admin });
  assert.equal(pdf.status, 200);
  assert.match(latin1(pdf.buf), /\+DejaVuSans/);
  const text = (await open(pdf.buf)).text.replace(/\s+/g, ' ');
  for (const want of ['Onarım şartları', 'Cihazdaki veriler silinebilir.', 'Müşteri imzası', 'Customer: Ayşe Yılmaz']) assert.ok(text.includes(want), want);
  assert.doesNotMatch(text, /cannot be shown/);
  const code = encodeURIComponent(done.data.verify_code);
  assert.equal((await api('POST', `/verify/${code}/check`, { raw: pdf.buf })).data.pdf.result, 'match');
  // A copy drawn with the standard fonts only, as before this change, is still a copy the shop gave out.
  const rec = (await api('GET', `/records/${done.data.record_id}`, { cookie: S.admin })).data;
  const events = (await api('GET', `/events?signing_id=${made.data.signing.id}&limit=500`, { cookie: S.admin })).data.events;
  const old = PDF.signedCopy({ body: canonical(rec.record), hash: rec.hash, verify_code: done.data.verify_code }, { events: events.slice().sort((a, b) => a.seq - b.seq), fonts: 'standard' });
  assert.equal(old.fonts, 'standard');
  const oldCheck = await api('POST', `/verify/${code}/check`, { raw: Buffer.from(old.bytes) });
  assert.equal(oldCheck.data.pdf.result, 'match');
  // One changed byte in a page is no longer a match, but the record inside still is.
  const bad = Buffer.from(pdf.buf); const at = bad.indexOf('Tj ET'); bad[at - 3] = bad[at - 3] === 0x41 ? 0x42 : 0x41;
  assert.equal((await api('POST', `/verify/${code}/check`, { raw: bad })).data.pdf.result, 'record_only');
  // The audit report draws the Turkish heading of the shop the same way.
  const report = await api('GET', `/records/${done.data.record_id}/audit.pdf`, { cookie: S.admin });
  assert.equal(report.status, 200);
  assert.ok((await open(report.buf)).text.includes('Signing started'));
});
