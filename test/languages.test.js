// Sign page languages (phase 4, 2026-12-20): the customer sign page, the consent step, the device
// condition section and the other signers section follow the language of the template version
// being signed. Runs against a fresh Node server, or against wrangler dev with TEST_URL (see
// test/auth.test.js). Tests that read the source files are Node only.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CODE = process.env.TEST_SETUP_CODE || 'test-setup-code';
const NODE = !process.env.TEST_URL;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orw-languages-'));
if (NODE) { process.env.SETUP_CODE = CODE; process.env.PASSWORD_ITERATIONS = '1000'; }
const app = NODE ? require('../server') : null;
const { canonical } = require('../src/canonical');
const W = require('../src/sign-wording');
const { HIGH } = require('../src/pdf-fonts');
const ROOT = path.join(__dirname, '..');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

let base; let server;
const S = {};
async function call(method, p, { body, cookie, raw } = {}) {
  const headers = { 'user-agent': 'orw-languages-test/1' };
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
const tokenOf = (link) => link.url.split('/s/')[1];

const DRAWN = { method: 'drawn', width: 320, height: 160, strokes: [
  [[20, 100, 0], [40, 60, 16], [60, 110, 33], [80, 70, 50]],
  [[100, 90, 300], [140, 95, 316], [180, 88, 333]],
] };

let pdfjs;
async function pdfText(bytes) {
  pdfjs = pdfjs || await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0, isEvalSupported: false, disableFontFace: true, useSystemFonts: false, stopAtErrors: true }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) pages.push((await (await doc.getPage(i)).getTextContent()).items.map((x) => x.str).join('\n'));
  await doc.destroy();
  return pages.join('\n');
}

const BLOCKS = (title) => [
  { type: 'heading', text: title },
  { type: 'paragraph', text: 'Ticket: {{ticket.number}}' },
  { type: 'clause', id: 'one', text: 'Punto uno.', ack: 'checkbox', required: true },
  { type: 'signature', id: 'sig', label: 'Firma del cliente', typed_name_required: false },
];
const FORMS = {};
test.before(async () => {
  if (app) { server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; } else base = process.env.TEST_URL.replace(/\/$/, '');
  const admin = { name: 'Owner', email: 'owner@example.com', password: 'admin-pass-1234' };
  if ((await api('GET', '/status')).data.setup_required) await api('POST', '/setup', { body: { shop_name: 'Test Shop', ...admin, setup_code: CODE } });
  S.admin = (await api('POST', '/login', { body: admin })).cookie;
  assert.ok(S.admin, 'could not sign in');
  for (const lang of ['es', 'en', 'pt-BR', 'tr', 'de']) {
    const t = await api('POST', '/templates', { cookie: S.admin, body: { name: `Languages ${lang} ${Date.now()}`, language: lang, blocks: BLOCKS(`Form ${lang}`) } });
    assert.equal(t.status, 200, JSON.stringify(t.data));
    FORMS[lang] = t.data.template.slug;
  }
});
test.after(() => server?.close());

async function start(lang, extra = {}) {
  const r = await api('POST', '/signings', { cookie: S.admin, body: {
    template: FORMS[lang], channel: 'qr', customer: { name: 'Ana Ruiz', phone: '555 0190' }, device: { make: 'Phone Maker', model: 'Model 13' }, ...extra,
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

// ---------- the wording itself

const keysOf = (o, pre = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' ? keysOf(v, `${pre}${k}.`) : [`${pre}${k}`])).sort();
const strings = (o) => Object.values(o).flatMap((v) => (v && typeof v === 'object' ? strings(v) : typeof v === 'string' ? [v] : []));
const holes = (t) => (t.match(/\{\{[^}]+\}\}/g) || []).sort();
const PARTS = ['CONSENT', 'SIGN', 'CONDITION', 'COSIGN'];

test('English wording hashes are the same as before languages came', () => {
  assert.equal(W.consentHash(), '7c5932839dbb0a0a1c48666570939f6f1a84141eba1f9524ad25cdd833a09db4');
  assert.equal(W.typedConfirmHash(), 'd34d32703ece6174d04c9e8340ebb2598e0e673f7b1b8a941fc1aa085782e42d');
  assert.equal(W.conditionHash(), 'a3dbf58bc840cb055727488d12d022736e53f318017ef13600b960cf5e9fa75b');
  assert.equal(W.cosignHash(), 'db3194d8cd4014f8b33d6d4d4c815d77c8f1428e17615f6d721df357412d1b1d');
  const en = W.wordingFor('en');
  assert.equal(en.consentHash(), W.consentHash());
  assert.equal(en.SIGN, W.SIGN);
});

test('every language has the English keys, versions and placeholders, and its own hashes', () => {
  const codes = W.LANGUAGES.map((l) => l.code);
  assert.deepStrictEqual(codes, ['en', 'es', 'fr', 'de', 'pt']);
  const en = W.PACKS.en;
  const seen = new Set();
  for (const code of codes.slice(1)) {
    const P = W.PACKS[code];
    assert.equal(P.code, code);
    for (const part of PARTS) {
      assert.deepStrictEqual(keysOf(P[part]), keysOf(en[part]), `${code} ${part} keys`);
      if (en[part].version !== undefined) assert.equal(P[part].version, en[part].version, `${code} ${part} version`);
      for (const k of keysOf(en[part])) {
        const get = (o) => k.split('.').reduce((x, y) => x[y], o);
        if (typeof get(en[part]) === 'string') assert.deepStrictEqual(holes(get(P[part])), holes(get(en[part])), `${code} ${part}.${k} placeholders`);
      }
    }
    // Buttons the server checks must differ from English, so a stale page cannot sign in the wrong language.
    assert.notEqual(P.SIGN.sign_button, en.SIGN.sign_button);
    assert.notEqual(P.SIGN.typed_confirm, en.SIGN.typed_confirm);
    const L = W.wordingFor(code);
    for (const h of [L.consentHash(), L.typedConfirmHash(), L.conditionHash(), L.cosignHash()]) {
      assert.match(h, /^[0-9a-f]{64}$/);
      assert.ok(!seen.has(h), 'hashes differ between languages');
      seen.add(h);
    }
  }
});

test('language codes resolve to wording: exact, then the first part, else English', () => {
  assert.equal(W.resolve('es'), 'es');
  assert.equal(W.resolve('pt-BR'), 'pt');
  assert.equal(W.resolve('DE'), 'de');
  assert.equal(W.resolve('fr-CA'), 'fr');
  assert.equal(W.resolve('tr'), 'en');
  assert.equal(W.resolve(undefined), 'en');
  assert.equal(W.resolve(42), 'en');
  assert.equal(W.wordingFor('xx').code, 'en');
});

test('translated wording: plain text the PDF fonts can draw, no dashes, no emoji, no law and no supplier', () => {
  // The standard fonts, or the bundled font for other Latin, Greek and Cyrillic letters (docs/PDF.md).
  const TTF = require('../src/ttf');
  const DATA = require('../src/pdf-font-data');
  const bundled = TTF.parse(new Uint8Array(Buffer.from(DATA.regular, 'base64'))).cmap;
  const win = new Set([...Array.from({ length: 95 }, (_, i) => 32 + i), ...HIGH.filter(Boolean), ...Array.from({ length: 96 }, (_, i) => 0xa0 + i), ...bundled.keys()]);
  for (const P of Object.values(W.PACKS)) {
    for (const part of PARTS) {
      for (const t of strings(P[part])) {
        for (const ch of t) assert.ok(win.has(ch.codePointAt(0)), `${P.code}: "${ch}" in "${t}" cannot be drawn in the PDF`);
        assert.ok(!/[\u2013\u2014]/.test(t), `${P.code}: no en or em dash in "${t}"`);
        assert.ok(!/[<>]/.test(t), `${P.code}: no markup in "${t}"`);
        assert.ok(!/parts4cells|supplier|proveedor|fournisseur|lieferant|fornecedor/i.test(t), `${P.code}: no supplier in "${t}"`);
        assert.ok(!/\b(legally|legal|legalmente|juridique|rechtlich|rechtsg|ley|loi|gesetz|lei)\b/i.test(t), `${P.code}: no legal claim or law in "${t}"`);
      }
    }
  }
});

test('the staff app language list matches the sign page languages', { skip: !NODE }, () => {
  const src = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
  const m = /const SIGN_LANGUAGES = (\[[^\n]*\]);/.exec(src);
  assert.ok(m, 'SIGN_LANGUAGES not found in public/app.js');
  // eslint-disable-next-line no-new-func
  assert.deepStrictEqual(new Function(`return ${m[1]};`)(), W.LANGUAGES.map((l) => [l.code, l.name]));
});

test('the sign page script takes every customer text from the wording, with English only as a fallback', { skip: !NODE }, () => {
  const src = fs.readFileSync(path.join(ROOT, 'public/sign.js'), 'utf8');
  for (const [k, v] of Object.entries(W.SIGN)) {
    if (!v.includes(' ') || !src.includes(`'${v}'`)) continue;
    // A literal English text must sit right next to its key, as a fallback.
    const near = new RegExp(`(T\\('${k}', |w\\.${k} \\|\\| )'${v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`);
    assert.match(src, near, `sign.js uses "${v}" without its key ${k}`);
  }
});

// ---------- end to end

test('a Spanish template gets a Spanish sign page, record and PDF; the English button is refused', async () => {
  const L = W.wordingFor('es');
  const made = await start('es', { ticket_number: 'T-77' });
  const token = tokenOf(made.link);
  const first = await sign('GET', token);
  assert.equal(first.status, 200);
  assert.equal(first.data.language, 'es');
  assert.equal(first.data.consent.title, L.CONSENT.title);
  assert.equal(first.data.consent.hash, L.consentHash());
  assert.equal(first.data.wording.sign_button, L.SIGN.sign_button);
  assert.equal(first.data.footer, 'Firma para Test Shop. Orden T-77.');
  // Refusals in the customer's language.
  const noTick = await sign('POST', token, '/events', { type: 'consent.accepted', agree: false });
  assert.equal(noTick.data.error, L.SIGN.agree_missing);
  const agreed = await sign('POST', token, '/events', { type: 'consent.accepted', agree: true });
  assert.equal(agreed.status, 200);
  const early = await sign('POST', token, '/complete', { fields: {}, signature: DRAWN, button_label: L.SIGN.sign_button });
  assert.equal(early.data.error, `Punto 1: ${L.SIGN.clause_not_marked}`);
  assert.equal((await sign('POST', token, '/events', { type: 'clause.marked', clause: 'one' })).status, 200);
  const empty = await sign('POST', token, '/complete', { fields: {}, signature: { method: 'drawn', width: 320, height: 160, strokes: [] }, button_label: L.SIGN.sign_button });
  assert.equal(empty.data.error, L.SIGN.empty_pad);
  const english = await sign('POST', token, '/complete', { fields: {}, signature: DRAWN, button_label: W.SIGN.sign_button });
  assert.equal(english.status, 400);
  assert.equal(english.data.error, L.SIGN.reload);
  const wrongTyped = await sign('POST', token, '/complete', { fields: {}, signature: { method: 'typed', text: 'Ana Ruiz', confirmed: true, confirm_label: W.SIGN.typed_confirm }, button_label: L.SIGN.sign_button });
  assert.equal(wrongTyped.data.error, L.SIGN.reload);
  const done = await sign('POST', token, '/complete', { fields: {}, typed_name: 'Ana Ruiz', signature: { method: 'typed', text: 'Ana Ruiz', confirmed: true, confirm_label: L.SIGN.typed_confirm }, button_label: L.SIGN.sign_button });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  assert.equal(done.data.wording.title, L.SIGN.done_title);
  const rec = (await api('GET', `/records/${done.data.record_id}`, { cookie: S.admin })).data;
  assert.equal(rec.record.language, 'es');
  assert.equal(rec.record.consent.text, L.CONSENT.body.replace('{{shop.name}}', 'Test Shop'));
  assert.equal(rec.record.consent.checkbox, L.CONSENT.checkbox);
  assert.equal(rec.record.consent.hash, L.consentHash());
  assert.equal(rec.record.button_label, L.SIGN.sign_button);
  assert.equal(rec.record.signature.confirm_hash, L.typedConfirmHash());
  assert.equal(rec.hash, sha(canonical(rec.record)));
  // The audit trail holds the Spanish hashes and button.
  const events = (await api('GET', `/events?signing_id=${made.signing.id}&limit=500`, { cookie: S.admin })).data.events;
  assert.equal(events.find((e) => e.type === 'consent.accepted').data.consent_hash, L.consentHash());
  assert.equal(events.find((e) => e.type === 'signature.captured').data.button_label, L.SIGN.sign_button);
  // The PDF prints the Spanish consent text and names the language; the verify check still matches.
  const pdf = await api('GET', `/records/${done.data.record_id}/pdf`, { cookie: S.admin });
  assert.equal(pdf.status, 200);
  const text = (await pdfText(pdf.buf)).replace(/\s+/g, ' ');
  assert.ok(text.includes('Acepto firmar este documento de forma electrónica.'), 'consent checkbox in the PDF');
  assert.ok(text.includes('Español (es)'), 'language in the PDF details');
  assert.ok(!text.includes('?'.repeat(2)), 'no missing letters');
  const chk = await api('POST', `/verify/${encodeURIComponent(done.data.verify_code)}/check`, { raw: pdf.buf });
  assert.equal(chk.data.pdf.result, 'match');
  // A used link answers in Spanish too.
  const used = await sign('GET', token);
  assert.equal(used.status, 410);
  assert.equal(used.data.error, L.SIGN.expired.replace('{{shop.name}}', 'Test Shop'));
});

test('English records keep their exact shape; pt-BR uses Portuguese; a language without wording gets English', async () => {
  const en = await start('en');
  const et = tokenOf(en.link);
  const v = await consent(et);
  assert.equal(v.language, 'en');
  const done = await sign('POST', et, '/complete', { fields: {}, signature: DRAWN, button_label: W.SIGN.sign_button });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  const rec = (await api('GET', `/records/${done.data.record_id}`, { cookie: S.admin })).data.record;
  assert.equal('language' in rec, false);
  assert.equal(rec.consent.hash, W.consentHash());

  const pt = await start('pt-BR');
  const pv = (await sign('GET', tokenOf(pt.link))).data;
  assert.equal(pv.language, 'pt');
  assert.equal(pv.consent.title, W.PACKS.pt.CONSENT.title);

  const tr = await start('tr');
  const tv = (await sign('GET', tokenOf(tr.link))).data;
  assert.equal(tv.language, 'en');
  assert.equal(tv.consent.title, W.CONSENT.title);
});

test('device condition and other signers follow the language, and their checks use its hashes', async () => {
  const L = W.wordingFor('de');
  const made = await start('de', {
    condition: { power_on: 'yes', damage: [{ area: 'screen', note: 'Riss oben links' }], untested: ['cameras'] },
    other_signers: [{ role: 'guardian', name: 'Eva Ruiz' }],
  });
  const token = tokenOf(made.link);
  const view = await consent(token);
  assert.equal(view.condition.title, L.CONDITION.title);
  assert.equal(view.condition.power_on_label, 'Ja');
  assert.deepStrictEqual(view.condition.damage.map((d) => d.label), ['Display']);
  assert.equal(view.condition.ack, L.CONDITION.ack);
  assert.equal(view.other_signers.title, L.COSIGN.title);
  assert.equal(view.other_signers.signers[0].heading, 'Unterzeichner 2: Elternteil oder Vormund, Eva Ruiz');
  const base0 = { fields: {}, signature: DRAWN, button_label: L.SIGN.sign_button, condition_hash: view.condition.hash, other_signers_hash: view.other_signers.hash };
  const noAck = await sign('POST', token, '/complete', { ...base0, other_signers: [{ typed_name: 'Eva Ruiz', confirmed: true, signature: DRAWN }] });
  assert.equal(noAck.data.error, L.CONDITION.ack_missing);
  const noTick = await sign('POST', token, '/complete', { ...base0, condition_ack: true, other_signers: [{ typed_name: 'Eva Ruiz', confirmed: false, signature: DRAWN }] });
  assert.equal(noTick.data.error, 'Unterzeichner 2: Bitte setzen Sie das Häkchen, um zu bestätigen, dass Sie dieses Dokument gelesen haben.');
  // The English list fingerprint does not fit a German page.
  const SIGNERS = NODE ? require('../src/signers') : null;
  if (SIGNERS) assert.notEqual(view.other_signers.hash, SIGNERS.versionHash({ cosigners: JSON.stringify([{ role: 'guardian', name: 'Eva Ruiz' }]) }));
  const done = await sign('POST', token, '/complete', { ...base0, condition_ack: true, other_signers: [{ typed_name: 'Eva Ruiz', confirmed: true, signature: DRAWN }] });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  const rec = (await api('GET', `/records/${done.data.record_id}`, { cookie: S.admin })).data.record;
  assert.equal(rec.language, 'de');
  assert.equal(rec.condition.wording_hash, L.conditionHash());
  assert.equal(rec.condition.power_on_label, 'Ja');
  assert.deepStrictEqual(rec.condition.untested.map((f) => f.label), ['Kameras']);
  assert.equal(rec.other_signers.wording_hash, L.cosignHash());
  assert.equal(rec.other_signers.signers[0].role_label, 'Elternteil oder Vormund');
  assert.equal(rec.other_signers.signers[0].confirm_label, L.COSIGN.confirm);
  const pdf = await api('GET', `/records/${done.data.record_id}/pdf`, { cookie: S.admin });
  const text = (await pdfText(pdf.buf)).replace(/\s+/g, ' ');
  assert.ok(text.includes(L.CONDITION.title), 'condition heading in German');
  assert.ok(text.includes('Lässt sich einschalten'), 'German label with an umlaut');
});

test('the template editor saves and publishes the language; publishing only a new language makes a new version', async () => {
  const t = await api('POST', '/templates', { cookie: S.admin, body: { name: `Lang switch ${Date.now()}`, blocks: BLOCKS('Switch') } });
  assert.equal(t.data.template.language, 'en');
  const slug = t.data.template.slug;
  const d = await api('PUT', `/templates/${slug}/draft`, { cookie: S.admin, body: { blocks: BLOCKS('Switch'), language: 'fr' } });
  assert.equal(d.status, 200, JSON.stringify(d.data));
  assert.equal((await api('GET', `/templates/${slug}/draft`, { cookie: S.admin })).data.draft.language, 'fr');
  const v = await api('POST', `/templates/${slug}/versions`, { cookie: S.admin, body: { blocks: BLOCKS('Switch'), language: 'fr' } });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  const got = (await api('GET', `/templates/${slug}`, { cookie: S.admin })).data;
  assert.equal(got.template.language, 'fr');
  assert.equal(got.template.active_version, 2);
  const bad = await api('POST', `/templates/${slug}/versions`, { cookie: S.admin, body: { blocks: BLOCKS('Switch'), language: 'not a code' } });
  assert.equal(bad.status, 400);
});
