// Device condition record (phase 4, 2026-12-13): what staff write down about a device when it comes
// in, with photos. Runs against a fresh Node server, or against wrangler dev with TEST_URL (see
// test/auth.test.js). Tests that read the database or the source files are Node only.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CODE = process.env.TEST_SETUP_CODE || 'test-setup-code';
const NODE = !process.env.TEST_URL;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orw-condition-'));
if (NODE) { process.env.SETUP_CODE = CODE; process.env.PASSWORD_ITERATIONS = '1000'; }
const app = NODE ? require('../server') : null;
const { canonical } = require('../src/canonical');
const W = require('../src/sign-wording');
const ROOT = path.join(__dirname, '..');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// A 24 by 16 pixel JPEG. Variants differ in one byte of the image data, so each has its own hash.
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wAARCAAQABgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDmaKKK8g/RAooooA//2Q==', 'base64');
function jpeg(n) { const b = Buffer.from(JPEG); b[b.length - 4] = (b[b.length - 4] + n) & 0xff; return b; }

let base; let server;
const S = {};
async function call(method, p, { body, cookie, raw, type } = {}) {
  const headers = { 'user-agent': 'orw-condition-test/1' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (raw !== undefined) headers['content-type'] = type || 'image/jpeg';
  if (cookie) headers.cookie = cookie;
  const r = await fetch(base + p, { method, headers, body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body) });
  const buf = Buffer.from(await r.arrayBuffer());
  let data = null;
  try { data = JSON.parse(buf.toString('utf8')); } catch { data = null; }
  const set = r.headers.getSetCookie?.() || [];
  return { status: r.status, data, buf, headers: r.headers, cookie: set.length ? set[0].split(';')[0] : null };
}
const api = (m, p, o) => call(m, '/api' + p, o);
const sign = (m, token, p = '', body) => api(m, `/sign/${encodeURIComponent(token)}${p}`, { body });
const tokenOf = (link) => link.url.split('/s/')[1];

const DRAWN = { method: 'drawn', width: 320, height: 160, strokes: [
  [[20, 100, 0], [40, 60, 16], [60, 110, 33], [80, 70, 50]],
  [[100, 90, 300], [140, 95, 316], [180, 88, 333]],
] };
const CONDITION = {
  power_on: 'yes',
  damage: [{ area: 'other', note: 'Dent near the volume key' }, { area: 'screen', note: '  Crack   from top left corner ' }, 'back'],
  untested: ['cameras', 'biometrics'],
  notes: 'Customer says it was dropped.\nScreen protector left on.',
};

let FORM;
test.before(async () => {
  if (app) { server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; } else base = process.env.TEST_URL.replace(/\/$/, '');
  const admin = { name: 'Owner', email: 'owner@example.com', password: 'admin-pass-1234' };
  if ((await api('GET', '/status')).data.setup_required) await api('POST', '/setup', { body: { shop_name: 'Test Shop', ...admin, setup_code: CODE } });
  S.admin = (await api('POST', '/login', { body: admin })).cookie;
  const u = { name: 'Condition tech', email: 'condition-tech@example.com', password: 'tech-pass-1234', role: 'tech' };
  await api('POST', '/users', { cookie: S.admin, body: u });
  S.tech = (await api('POST', '/login', { body: u })).cookie;
  assert.ok(S.admin && S.tech, 'could not sign in');
  const t = await api('POST', '/templates', { cookie: S.admin, body: { name: `Condition test form ${Date.now()}`, blocks: [
    { type: 'heading', text: 'Condition test form' },
    { type: 'clause', id: 'one', text: 'I have read point one.', ack: 'checkbox', required: true },
    { type: 'signature', id: 'sig', label: 'Customer signature', typed_name_required: false },
  ] } });
  assert.equal(t.status, 200, JSON.stringify(t.data));
  FORM = t.data.template.slug;
});
test.after(() => server?.close());

async function start(extra = {}) {
  const r = await api('POST', '/signings', { cookie: S.tech, body: {
    template: FORM, channel: 'qr', customer: { name: 'Sam Carter', phone: '555 0100' }, device: { make: 'Phone Maker', model: 'Model 13' }, ...extra,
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
const submit = (token, extra = {}) => sign('POST', token, '/complete', { fields: {}, signature: DRAWN, button_label: W.SIGN.sign_button, ...extra });
async function eventsOf(id) { return (await api('GET', `/events?signing_id=${id}&limit=500`, { cookie: S.admin })).data.events; }

test('staff labels in the staff app match the wording the customer sees', { skip: !NODE }, () => {
  const src = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
  const m = /const CONDITION_LABELS = (\{[\s\S]*?\n {2}\});/.exec(src);
  assert.ok(m, 'CONDITION_LABELS not found in public/app.js');
  // eslint-disable-next-line no-new-func
  const labels = new Function(`return ${m[1]};`)();
  assert.deepStrictEqual(labels.power, { ...W.CONDITION.power });
  assert.deepStrictEqual(labels.areas, { ...W.CONDITION.areas });
  assert.deepStrictEqual(labels.functions, { ...W.CONDITION.functions });
});

test('the condition is cleaned, ordered and stored; its event holds choices and a hash, never the notes', async () => {
  const made = await start({ condition: CONDITION });
  const c = made.signing.id;
  const read = await api('GET', `/signings/${c}`, { cookie: S.tech });
  assert.equal(read.status, 200);
  const got = read.data.signing.condition;
  assert.equal(got.set, true);
  assert.equal(got.locked, false);
  assert.equal(got.power_on, 'yes');
  // Damage in the fixed area order, notes trimmed, a bare area name allowed.
  assert.deepStrictEqual(got.damage, [{ area: 'screen', note: 'Crack from top left corner' }, { area: 'back', note: null }, { area: 'other', note: 'Dent near the volume key' }]);
  assert.deepStrictEqual(got.untested, ['biometrics', 'cameras']);
  assert.equal(got.notes, CONDITION.notes);
  const ev = (await eventsOf(c)).find((e) => e.type === 'condition.recorded');
  assert.ok(ev, 'condition.recorded written');
  assert.deepStrictEqual(ev.data.damage, ['screen', 'back', 'other']);
  assert.match(ev.data.condition_hash, /^[0-9a-f]{64}$/);
  const text = JSON.stringify(ev);
  for (const secret of ['dropped', 'Crack', 'Dent']) assert.ok(!text.includes(secret), `event holds ${secret}`);
});

test('bad condition input is refused with a plain message', async () => {
  const bad = [
    [{ power_on: 'maybe' }, /power_on must be one of/],
    [{ damage: [{ area: 'hinge' }] }, /Unknown damage area/],
    [{ damage: ['screen', 'screen'] }, /listed twice/],
    [{ damage: ['other'] }, /short note for the damage marked Other/],
    [{ untested: ['teleport'] }, /Unknown function/],
    [{ untested: ['touch', 'touch'] }, /listed twice/],
    [{ colour: 'red' }, /is not a condition field/],
    [{ damage: [{ area: 'screen', note: 'x'.repeat(201) }] }, /longer than 200/],
    [{ notes: 'x'.repeat(1001) }, /longer than 1000/],
    [{ notes: 'bell\u0007' }, /control character/],
    [['yes'], /must be an object/],
  ];
  for (const [condition, re] of bad) {
    const r = await api('POST', '/signings', { cookie: S.tech, body: { template: FORM, channel: 'qr', customer: { name: 'Sam' }, condition } });
    assert.equal(r.status, 400, JSON.stringify(condition));
    assert.match(r.data.error, re);
  }
  const made = await start();
  const r = await api('PUT', `/signings/${made.signing.id}/condition`, { cookie: S.tech, body: {} });
  assert.equal(r.status, 400);
});

test('photos: JPEG only, size and count limits, stored with their hash, served back byte for byte, removable while open', async () => {
  const made = await start();
  const id = made.signing.id;
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  let r = await api('POST', `/signings/${id}/photos`, { cookie: S.tech, raw: png, type: 'image/png' });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /JPEG/);
  r = await api('POST', `/signings/${id}/photos`, { cookie: S.tech, raw: Buffer.concat([JPEG, Buffer.alloc(600 * 1024)]) });
  assert.equal(r.status, 413);
  r = await api('POST', `/signings/${id}/photos`, { cookie: S.tech, raw: JPEG });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.photo.sha256, sha(JPEG));
  assert.equal(r.data.photo.width, 24);
  assert.equal(r.data.photo.height, 16);
  const first = r.data.photo.id;
  r = await api('POST', `/signings/${id}/photos`, { cookie: S.tech, raw: JPEG });
  assert.equal(r.status, 409, 'the same photo twice is refused');
  const got = await api('GET', `/signings/${id}/photos/${first}`, { cookie: S.tech });
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'image/jpeg');
  assert.match(got.headers.get('cache-control'), /no-store/);
  assert.ok(got.buf.equals(JPEG));
  assert.equal((await api('GET', `/signings/${id}/photos/${first}`)).status, 401, 'staff only');
  for (let i = 1; i < 8; i++) assert.equal((await api('POST', `/signings/${id}/photos`, { cookie: S.tech, raw: jpeg(i) })).status, 200);
  r = await api('POST', `/signings/${id}/photos`, { cookie: S.tech, raw: jpeg(9) });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /at most 8 photos/);
  r = await api('DELETE', `/signings/${id}/photos/${first}`, { cookie: S.tech });
  assert.equal(r.status, 200);
  assert.equal(r.data.condition.photos.length, 7);
  assert.equal((await api('GET', `/signings/${id}/photos/${first}`, { cookie: S.tech })).status, 404);
  // A photo of another signing is not found through this one.
  const other = await start();
  const op = await api('POST', `/signings/${other.signing.id}/photos`, { cookie: S.tech, raw: JPEG });
  assert.equal((await api('GET', `/signings/${id}/photos/${op.data.photo.id}`, { cookie: S.tech })).status, 404);
  const types = (await eventsOf(id)).map((e) => e.type);
  assert.equal(types.filter((t) => t === 'photo.added').length, 8);
  assert.equal(types.filter((t) => t === 'photo.removed').length, 1);
});

test('the customer sees the condition after consent, must tick it, and it locks; the record seals it with photo hashes', async () => {
  const made = await start({ condition: CONDITION });
  const id = made.signing.id;
  const token = tokenOf(made.link);
  const up = await api('POST', `/signings/${id}/photos`, { cookie: S.tech, raw: jpeg(20) });
  assert.equal(up.status, 200);
  // Before consent: no condition in the view and no photo for the customer.
  const before = await sign('GET', token);
  assert.equal(before.data.condition, undefined);
  assert.equal((await api('GET', `/sign/${token}/photos/${up.data.photo.id}`)).status, 404);
  const view = await consent(token);
  const c = view.condition;
  assert.ok(c, 'condition shown after consent');
  assert.equal(c.title, W.CONDITION.title);
  assert.equal(c.power_on_label, 'Yes');
  assert.deepStrictEqual(c.damage.map((d) => d.label), ['Screen', 'Back glass or cover', 'Other']);
  assert.equal(c.photos.length, 1);
  assert.equal(c.photos[0].sha256, sha(jpeg(20)));
  const photo = await api('GET', `/sign/${token}/photos/${c.photos[0].id}`);
  assert.equal(photo.status, 200);
  assert.ok(photo.buf.equals(jpeg(20)));
  // Locked for staff once the customer agreed to sign on screen.
  let r = await api('PUT', `/signings/${id}/condition`, { cookie: S.tech, body: { condition: { power_on: 'no' } } });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /locked/);
  assert.equal((await api('POST', `/signings/${id}/photos`, { cookie: S.tech, raw: jpeg(21) })).status, 409);
  assert.equal((await api('DELETE', `/signings/${id}/photos/${up.data.photo.id}`, { cookie: S.tech })).status, 409);
  const staffView = await api('GET', `/signings/${id}`, { cookie: S.tech });
  assert.equal(staffView.data.signing.condition.locked, true);
  // The customer must tick the box and send the hash they saw.
  r = await submit(token, { condition_hash: c.hash });
  assert.equal(r.status, 400);
  assert.equal(r.data.error, W.CONDITION.ack_missing);
  r = await submit(token, { condition_ack: true, condition_hash: '0'.repeat(64) });
  assert.equal(r.status, 409);
  assert.equal(r.data.error, W.CONDITION.changed);
  r = await submit(token, { condition_ack: true, condition_hash: c.hash });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const rec = (await api('GET', `/records/${r.data.record_id}`, { cookie: S.tech })).data;
  assert.equal(sha(Buffer.from(canonical(rec.record), 'utf8')), rec.hash);
  const rc = rec.record.condition;
  assert.equal(rc.wording_hash, W.conditionHash());
  assert.equal(rc.wording_version, W.CONDITION.version);
  assert.equal(rc.power_on, 'yes');
  assert.deepStrictEqual(rc.untested, [{ id: 'biometrics', label: 'Face or fingerprint unlock' }, { id: 'cameras', label: 'Cameras' }]);
  assert.equal(rc.notes, CONDITION.notes);
  assert.deepStrictEqual(rc.photos, [{ sha256: sha(jpeg(20)), type: 'image/jpeg', width: 24, height: 16, bytes: jpeg(20).length }]);
  assert.equal(rc.ack, W.CONDITION.ack);
  assert.ok(!('url' in rc.photos[0]) && !('id' in rc.photos[0]), 'no address or row id in the record');
  const captured = (await eventsOf(id)).find((e) => e.type === 'signature.captured');
  assert.equal(captured.data.condition_acknowledged, true);
  // The staff photo stays readable after the seal; the customer link is used up.
  assert.equal((await api('GET', `/signings/${id}/photos/${up.data.photo.id}`, { cookie: S.tech })).status, 200);
  assert.equal((await api('GET', `/sign/${token}/photos/${up.data.photo.id}`)).status, 410);
});

test('a signing without a condition seals a record with no condition key, and refuses a condition tick', async () => {
  const made = await start();
  const token = tokenOf(made.link);
  const view = await consent(token);
  assert.equal(view.condition, undefined);
  let r = await submit(token, { condition_ack: true });
  assert.equal(r.status, 409);
  r = await submit(token);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const rec = (await api('GET', `/records/${r.data.record_id}`, { cookie: S.tech })).data.record;
  assert.ok(!('condition' in rec));
});

test('staff can set, change and clear the condition until consent; each change is one event', async () => {
  const made = await start();
  const id = made.signing.id;
  let r = await api('PUT', `/signings/${id}/condition`, { cookie: S.tech, body: { condition: { power_on: 'no', untested: ['touch', 'display'] } } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepStrictEqual(r.data.condition.untested, ['touch', 'display']);
  r = await api('PUT', `/signings/${id}/condition`, { cookie: S.tech, body: { condition: null } });
  assert.equal(r.status, 200);
  assert.equal(r.data.condition.set, false);
  const evs = (await eventsOf(id)).filter((e) => e.type === 'condition.recorded');
  assert.equal(evs.length, 2);
  assert.equal(evs[1].data.cleared, true);
  // A void signing is locked too.
  await api('POST', `/signings/${id}/void`, { cookie: S.admin, body: { reason: 'Test' } });
  r = await api('PUT', `/signings/${id}/condition`, { cookie: S.tech, body: { condition: { power_on: 'yes' } } });
  assert.equal(r.status, 409);
});

test('the signed copy prints the condition and the photo hashes, and the PDF check still matches', async () => {
  const made = await start({ condition: CONDITION });
  const token = tokenOf(made.link);
  await api('POST', `/signings/${made.signing.id}/photos`, { cookie: S.tech, raw: jpeg(40) });
  const view = await consent(token);
  const done = await submit(token, { condition_ack: true, condition_hash: view.condition.hash });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  const pdf = await api('GET', `/records/${done.data.record_id}/pdf`, { cookie: S.tech });
  assert.equal(pdf.status, 200);
  const text = pdf.buf.toString('latin1');
  assert.ok(text.includes(`(${W.CONDITION.title})`), 'condition heading');
  assert.ok(text.includes(sha(jpeg(40))), 'photo hash printed');
  assert.ok(text.includes('(Screen: Crack from top left corner)'));
  const chk = await api('POST', `/verify/${encodeURIComponent(done.data.verify_code)}/check`, { raw: pdf.buf, type: 'application/pdf' });
  assert.equal(chk.status, 200);
  assert.equal(chk.data.pdf.result, 'match');
});

test('the database refuses to change or remove photos and the condition once the customer agreed', { skip: !NODE }, async () => {
  const db = require('../src/db');
  const made = await start({ condition: { power_on: 'yes' } });
  const p = await api('POST', `/signings/${made.signing.id}/photos`, { cookie: S.tech, raw: jpeg(60) });
  assert.throws(() => db.run('UPDATE condition_photos SET sha256 = ? WHERE id = ?', 'x', p.data.photo.id), /condition photos are locked/);
  await consent(tokenOf(made.link));
  assert.throws(() => db.run('DELETE FROM condition_photos WHERE id = ?', p.data.photo.id), /condition photos are locked/);
  assert.throws(() => db.run('UPDATE signings SET condition = NULL WHERE id = ?', made.signing.id), /condition photos are locked/);
});

test('the full export carries the photos, and the export check catches a changed photo', { skip: !NODE }, async () => {
  const EX = require('../src/exports');
  const r = await api('GET', '/export/full.json', { cookie: S.admin });
  assert.equal(r.status, 200);
  const data = JSON.parse(r.buf.toString('utf8'));
  assert.ok(data.tables.condition_photos.length > 0);
  assert.equal(EX.checkExport(data).ok, true, JSON.stringify(EX.checkExport(data).problems));
  const one = data.tables.condition_photos[0];
  assert.equal(sha(Buffer.from(one.data, 'base64')), one.sha256);
  one.data = Buffer.from('not the photo').toString('base64');
  const out = EX.checkExport(data);
  assert.equal(out.ok, false);
  assert.match(out.problems.join(' '), /Condition photo .* bytes do not match/);
});

test('the condition wording names no supplier, no law and has no dashes', () => {
  const text = JSON.stringify(W.CONDITION);
  assert.doesNotMatch(text, /supplier|parts4cells|p4c/i);
  assert.doesNotMatch(text, /\blaw\b|legally|statute|act of/i);
  assert.doesNotMatch(text, /[–—]/);
});
