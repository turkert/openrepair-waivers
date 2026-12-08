// MVP item 11: the public verify page and the PDF check. Runs against a fresh Node server, or
// against wrangler dev with TEST_URL (see AGENTS.md). Tests that change limits or the clock run on
// Node.js only. On wrangler dev every file shares one address, so this file keeps its lookups
// under the verify limits together with the role matrix in test/auth.test.js.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const CODE = process.env.TEST_SETUP_CODE || 'test-setup-code';
const NODE = !process.env.TEST_URL;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orw-verify-'));
if (NODE) { process.env.SETUP_CODE = CODE; process.env.PASSWORD_ITERATIONS = '1000'; }
const app = NODE ? require('../server') : null;
const W = require('../src/sign-wording');
const V = require('../src/verify');
const { canonical } = require('../src/canonical');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const STROKES = [[[20, 100, 0], [40, 60, 16], [60, 110, 33]], [[100, 90, 300], [180, 88, 333]]];
// Personal details of the test signing. None of them may appear on the verify page or its API.
const PERSONAL = ['Vera Okafor', '555 0177', 'vera@example.com', 'Handset Co', 'Model 77', 'SNVERIFY42', 'T-77Q', 'Mauve', 'orw-verify-test', '127.0.0.1', 'strokes', 'VO'];

let base; let server;
const S = {};
async function call(method, p, { body, cookie, raw, type } = {}) {
  const headers = { 'user-agent': 'orw-verify-test/1' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (raw !== undefined) headers['content-type'] = type || 'application/pdf';
  if (cookie) headers.cookie = cookie;
  const r = await fetch(base + p, { method, headers, body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const buf = Buffer.from(await r.arrayBuffer());
  let data = null;
  try { data = JSON.parse(buf.toString('utf8')); } catch { data = buf.toString('utf8'); }
  const set = r.headers.getSetCookie?.() || [];
  return { status: r.status, data, buf, text: buf.toString('utf8'), headers: r.headers, cookie: set.length ? set[0].split(';')[0] : null };
}
const api = (m, p, o) => call(m, '/api' + p, o);
const sign = (m, token, p = '', body) => api(m, `/sign/${encodeURIComponent(token)}${p}`, { body });
const check = (code, raw) => api('POST', `/verify/${encodeURIComponent(code)}/check`, { raw });

let FORM;
test.before(async () => {
  if (app) { server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; } else base = process.env.TEST_URL.replace(/\/$/, '');
  const admin = { name: 'Owner', email: 'owner@example.com', password: 'admin-pass-1234' };
  if ((await api('GET', '/status')).data.setup_required) await api('POST', '/setup', { body: { shop_name: 'Test Shop', ...admin, setup_code: CODE } });
  S.admin = (await api('POST', '/login', { body: admin })).cookie;
  const u = { name: 'Verify tech', email: 'verify-tech@example.com', password: 'tech-pass-1234', role: 'tech' };
  await api('POST', '/users', { cookie: S.admin, body: u });
  S.tech = (await api('POST', '/login', { body: u })).cookie;
  assert.ok(S.admin && S.tech, 'could not sign in');
  const r = await api('POST', '/templates', { cookie: S.admin, body: { name: `Verify test form ${Date.now()}`, blocks: [
    { type: 'heading', text: 'Verify test form' },
    { type: 'paragraph', text: 'For {{customer.name}} at {{shop.name}}.' },
    { type: 'field', id: 'colour', label: 'Device colour', kind: 'text', filled_by: 'customer', required: true },
    { type: 'clause', id: 'one', text: 'I have read point one.', ack: 'initials', required: true },
    { type: 'signature', id: 'sig', label: 'Customer signature', typed_name_required: true },
  ] } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  FORM = r.data.template;
});
test.after(() => server?.close());

async function signed() {
  const made = await api('POST', '/signings', { cookie: S.tech, body: {
    template: FORM.slug, customer: { name: 'Vera Okafor', phone: '555 0177', email: 'vera@example.com' },
    device: { make: 'Handset Co', model: 'Model 77', serial: 'SNVERIFY42' }, ticket_number: 'T-77Q',
  } });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  const token = made.data.link.url.split('/s/')[1];
  await sign('GET', token);
  assert.equal((await sign('POST', token, '/events', { type: 'consent.accepted', agree: true })).status, 200);
  assert.equal((await sign('POST', token, '/events', { type: 'clause.marked', clause: 'one', initials: 'VO' })).status, 200);
  const done = await sign('POST', token, '/complete', { fields: { colour: 'Mauve' }, typed_name: 'Vera Okafor', signature: { method: 'drawn', width: 320, height: 160, strokes: STROKES }, button_label: W.SIGN.sign_button });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  return { id: made.data.signing.id, token, done: done.data };
}

function noPersonal(text, where) {
  for (const p of PERSONAL) assert.ok(!text.includes(p), `${where} shows ${p}`);
}

test('codes are read in any case, with or without dashes and spaces', () => {
  assert.equal(V.normalise('abcd-efgh-jkmn'), 'ABCD-EFGH-JKMN');
  assert.equal(V.normalise(' ABCD EFGH JKMN '), 'ABCD-EFGH-JKMN');
  assert.equal(V.normalise('ABCDEFGHJKMN'), 'ABCD-EFGH-JKMN');
  assert.equal(V.normalise('ABCD-EFGH-JKM0'), null); // 0 is not in the code alphabet
  assert.equal(V.normalise('ABCD-EFGH'), null);
  assert.equal(V.normalise(null), null);
});

let ONE;
test('a good code shows hash, template version, sign time, events and chain state, and no personal data', async () => {
  ONE = await signed();
  const { done, id } = ONE;
  const r = await api('GET', `/verify/${done.verify_code.toLowerCase()}`);
  assert.equal(r.status, 200, r.text);
  const a = r.data;
  assert.equal(a.found, true);
  assert.equal(a.code, done.verify_code);
  assert.equal(a.status, 'signed');
  assert.equal(a.record_hash, done.record_hash);
  assert.equal(a.record_intact, true);
  assert.equal(a.template.version, 1);
  assert.equal(a.template.name, FORM.name);
  assert.match(a.template.version_hash, /^[0-9a-f]{64}$/);
  assert.match(a.signed_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(a.signature_method, 'drawn');
  assert.deepStrictEqual(a.chain, { ok: true, audit_trail: 'intact', record_linked: true });
  // Event types and times, in order, with nothing else.
  const staff = (await api('GET', `/events?signing_id=${id}&limit=500`, { cookie: S.admin })).data.events;
  assert.deepStrictEqual(a.events.map((e) => e.type), staff.map((e) => e.type));
  assert.ok(a.events.some((e) => e.type === 'record.sealed' && e.name === 'Record sealed'));
  for (const e of a.events) assert.deepStrictEqual(Object.keys(e).sort(), ['at', 'name', 'seq', 'type']);
  assert.ok(a.message.includes('has not been changed'));
  assert.ok(a.notice.includes('does not say whether the document is legally binding'));
  noPersonal(r.text, 'GET /api/verify');
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.headers.get('x-robots-tag'), 'noindex, nofollow');
});

test('the page is drawn on the server, so it works with scripts blocked', async () => {
  const { done } = ONE;
  const r = await call('GET', `/verify/${done.verify_code}`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html/);
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(r.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
  for (const want of [done.verify_code, done.record_hash, 'Record sealed', 'Drawn signature', FORM.name, 'is intact']) assert.ok(r.text.includes(want), want);
  // Only our own script file, never an inline one.
  const scripts = [...r.text.matchAll(/<script([^>]*)>/g)].map((m) => m[1]);
  assert.deepStrictEqual(scripts, [' src="/verify.js" defer']);
  assert.doesNotMatch(r.text, /\son\w+=/i);
  noPersonal(r.text, 'the verify page');
  assert.doesNotMatch(r.text, /parts4cells|p4c|supplier/i);
  // The form moves a typed code to its page.
  const f = await call('GET', `/verify?code=${encodeURIComponent(done.verify_code.toLowerCase().replace(/-/g, ' '))}`);
  assert.equal(f.status, 303);
  assert.equal(f.headers.get('location'), `/verify/${done.verify_code}`);
  const blank = await call('GET', '/verify');
  assert.equal(blank.status, 200);
  assert.ok(blank.text.includes('<form method="get" action="/verify"'));
});

test('a wrong code and an unknown code get the same answer, with every key of a good one', async () => {
  const wrong = await api('GET', '/verify/not-a-code');
  const unknown = await api('GET', '/verify/ZZZZ-ZZZZ-ZZZZ');
  assert.equal(wrong.status, 404);
  assert.equal(unknown.status, 404);
  assert.deepStrictEqual(wrong.data, unknown.data);
  const good = await api('GET', `/verify/${ONE.done.verify_code}`);
  assert.deepStrictEqual(Object.keys(unknown.data).filter((k) => k !== 'error').sort(), Object.keys(good.data).sort());
  assert.equal(unknown.data.found, false);
  assert.equal(unknown.data.message, V.WORDING.not_found);
  const page = await call('GET', '/verify/ZZZZ-ZZZZ-ZZZZ');
  assert.equal(page.status, 404);
  assert.ok(page.text.includes(V.WORDING.not_found));
  // Text in the address is shown back escaped, never as markup.
  const odd = await call('GET', `/verify/${encodeURIComponent('<b>x</b>')}`);
  assert.ok(!odd.text.includes('<b>x</b>'));
});

test('a dropped PDF matches when untouched and fails when one byte changes', async () => {
  const { done } = ONE;
  const copy = (await api('GET', `/records/${done.record_id}/pdf`, { cookie: S.tech })).buf;
  const ok = await check(done.verify_code, copy);
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.data.pdf.result, 'match');
  assert.equal(ok.data.pdf.match, true);
  assert.equal(ok.data.pdf.file_hash, sha(copy));
  assert.equal(ok.data.pdf.message, V.WORDING.pdf_match);
  noPersonal(ok.text, 'the PDF check');

  // One byte changed in the page text, outside the attached record: not the issued file any more.
  const body = Buffer.from(canonical((await api('GET', `/records/${done.record_id}`, { cookie: S.tech })).data.record), 'utf8');
  const at = copy.indexOf(body);
  assert.ok(at > 0, 'record.json not found in the file');
  const textAt = copy.indexOf('Mauve');
  assert.ok(textAt > 0 && textAt < at);
  const page = Buffer.from(copy); page[textAt + 4] = 'f'.charCodeAt(0); // Mauve to Mauvf
  const p = await check(done.verify_code, page);
  assert.equal(p.data.pdf.result, 'record_only');
  assert.equal(p.data.pdf.match, false);

  // One byte changed inside the attached record: no match.
  const rec = Buffer.from(copy); const m = rec.indexOf('Mauve', at); rec[m + 4] = 'f'.charCodeAt(0);
  const q = await check(done.verify_code, rec);
  assert.equal(q.data.pdf.result, 'no_match');
  assert.equal(q.data.pdf.message, V.WORDING.pdf_no_match);

  // A viewer that saved the file again with the record compressed: the record inside still matches.
  const head = copy.lastIndexOf('<<', copy.lastIndexOf('/Type /EmbeddedFile', at));
  const dict = copy.subarray(head, at).toString('latin1');
  assert.match(dict, /\/Type \/EmbeddedFile/);
  const packed = zlib.deflateSync(body);
  const newDict = dict.replace(/\/Length \d+/, `/Filter /FlateDecode /Length ${packed.length}`);
  const resaved = Buffer.concat([copy.subarray(0, head), Buffer.from(newDict, 'latin1'), packed, copy.subarray(at + body.length)]);
  assert.equal((await check(done.verify_code, resaved)).data.pdf.result, 'record_only');
});

test('the PDF check refuses an unknown code with the same answer shape, and files over 5 MB', { skip: !NODE }, async () => {
  const copy = Buffer.from('%PDF-1.7\nnot a copy\n%%EOF\n');
  const u = await check('ZZZZ-ZZZZ-ZZZZ', copy);
  assert.equal(u.status, 404);
  assert.equal(u.data.found, false);
  assert.equal(u.data.pdf, null);
  assert.equal((await check(ONE.done.verify_code, copy)).data.pdf.result, 'no_record');
  const big = await check(ONE.done.verify_code, Buffer.alloc(V.MAX_PDF + 1, 32));
  assert.equal(big.status, 413);
  assert.equal(big.data.error, V.WORDING.pdf_too_large);
  assert.equal((await check(ONE.done.verify_code, Buffer.alloc(0))).status, 400);
});

test('lookups, unknown codes and PDF checks are rate limited, with the same answer shape', { skip: !NODE }, async () => {
  const db = require('../src/db');
  const limits = require('../src/limits');
  const reset = () => { db.run("DELETE FROM rate_hits WHERE bucket LIKE 'verify%'"); db.run("DELETE FROM settings WHERE key LIKE 'limit.verify%'"); };
  reset();
  try {
    limits.setLimit('verify_unknown_ip', 2);
    assert.equal((await api('GET', '/verify/ZZZZ-ZZZZ-ZZZZ')).status, 404);
    assert.equal((await api('GET', '/verify/YYYY-YYYY-YYYY')).status, 404);
    // Now even a good code is refused from this address until the window ends.
    const r = await api('GET', `/verify/${ONE.done.verify_code}`);
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) > 0);
    const good = await (async () => { reset(); return api('GET', `/verify/${ONE.done.verify_code}`); })();
    assert.deepStrictEqual(Object.keys(r.data).filter((k) => k !== 'error').sort(), Object.keys(good.data).sort());
    assert.equal(r.data.found, false);
    const page = await (async () => { limits.setLimit('verify_ip', 1); return call('GET', `/verify/${ONE.done.verify_code}`); })();
    assert.equal(page.status, 429);
    assert.ok(page.text.includes(V.WORDING.too_many));
    reset();
    limits.setLimit('verify_pdf_ip', 1);
    const copy = (await api('GET', `/records/${ONE.done.record_id}/pdf`, { cookie: S.tech })).buf;
    assert.equal((await check(ONE.done.verify_code, copy)).status, 200);
    const again = await check(ONE.done.verify_code, copy);
    assert.equal(again.status, 429);
    assert.equal(again.data.pdf, null);
  } finally { reset(); }
});

test('the sign page done screen and the staff proof box link to the verify page', async () => {
  assert.equal(ONE.done.wording.verify, W.SIGN.verify_link);
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'sign.js'), 'utf8');
  assert.ok(js.includes('/verify/${encodeURIComponent(done.verify_code)}'));
  const staff = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.ok(staff.includes('/verify/${encodeURIComponent(d.record.verify_code)}'));
  // The verify page serves its own files.
  for (const f of ['/verify.js', '/verify.css']) assert.equal((await call('GET', f)).status, 200, f);
});

test('a voided record shows as voided, without the reason', async () => {
  // Voids the shared signing, so this test runs last. On wrangler dev every file shares one
  // address and the sign page limit per address is nearly spent by then, so this file signs once.
  const v = ONE;
  const pre = await api('GET', `/records/${v.done.record_id}/pdf`, { cookie: S.tech });
  assert.equal((await api('POST', `/signings/${v.id}/void`, { cookie: S.admin, body: { reason: 'Wrong customer file' } })).status, 200);
  const r = await api('GET', `/verify/${v.done.verify_code}`);
  assert.equal(r.status, 200);
  assert.equal(r.data.status, 'voided');
  assert.ok(r.data.voided_at);
  assert.ok(r.data.message.startsWith('The shop voided this signing'));
  assert.equal(r.data.record_hash, v.done.record_hash);
  assert.ok(r.data.events.some((e) => e.type === 'signing.voided'));
  assert.ok(!r.text.includes('Wrong customer file'));
  noPersonal(r.text, 'a voided record');
  // A copy saved before the void and one downloaded after it both match.
  const post = await api('GET', `/records/${v.done.record_id}/pdf`, { cookie: S.tech });
  assert.ok(!pre.buf.equals(post.buf));
  assert.equal((await check(v.done.verify_code, pre.buf)).data.pdf.result, 'match');
  assert.equal((await check(v.done.verify_code, post.buf)).data.pdf.result, 'match');
});
