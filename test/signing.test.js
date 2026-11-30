// MVP item 6: signing by link. Runs against a fresh Node server, or against wrangler dev with
// TEST_URL (see test/auth.test.js for the wrangler dev command). Tests that move the clock, change
// a setting directly or edit the database are Node only.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CODE = process.env.TEST_SETUP_CODE || 'test-setup-code';
const NODE = !process.env.TEST_URL;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orw-sign-'));
if (NODE) { process.env.SETUP_CODE = CODE; process.env.PASSWORD_ITERATIONS = '1000'; }
const app = NODE ? require('../server') : null;
const { canonical } = require('../src/canonical');
const W = require('../src/sign-wording');
const ROOT = path.join(__dirname, '..');

const sha = (s) => crypto.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');

let base; let server;
const S = {};
async function call(method, p, { body, cookie, raw } = {}) {
  const headers = { 'content-type': 'application/json', 'user-agent': 'orw-sign-test/1' };
  if (cookie) headers.cookie = cookie;
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch { data = text; }
  const set = r.headers.getSetCookie?.() || [];
  return { status: r.status, data, headers: r.headers, cookie: set.length ? set[0].split(';')[0] : null, raw: raw ? text : undefined };
}
const api = (m, p, o) => call(m, '/api' + p, o);
const sign = (m, token, p = '', body) => api(m, `/sign/${encodeURIComponent(token)}${p}`, { body });
const tokenOf = (link) => link.url.split('/s/')[1];

// A drawn signature of three short strokes, in whole pad pixels.
const DRAWN = { method: 'drawn', width: 320, height: 160, strokes: [
  [[20, 100, 0], [40, 60, 16], [60, 110, 33], [80, 70, 50]],
  [[100, 90, 300], [140, 95, 316], [180, 88, 333]],
  [[200, 60, 600], [230, 120, 616]],
] };
const SHOP_VALUES = {
  inspection_fee: 'Set by the test shop', warranty_terms: 'Set by the test shop', complaint_contact: 'The front desk',
};

async function events(signingId) {
  const r = await api('GET', `/events?signing_id=${signingId}&limit=500`, { cookie: S.admin });
  assert.equal(r.status, 200);
  return r.data.events;
}
const typesOf = (list) => list.map((e) => e.type);

// Repair terms with the shop's own values filled in, so it can be signed.
async function readyRepairTerms() {
  const t = await api('GET', '/templates/repair-terms', { cookie: S.admin });
  const blocks = t.data.active.blocks.map((b) => (b.type === 'field' && b.filled_by === 'shop' ? { ...b, value: SHOP_VALUES[b.id] ?? 'Set by the test shop' } : b));
  const r = await api('POST', '/templates/repair-terms/versions', { cookie: S.admin, body: { blocks } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.published;
}

// A small template with every kind of block, for the edge cases.
async function smallTemplate() {
  const r = await api('POST', '/templates', { cookie: S.admin, body: { name: 'Signing test form', blocks: [
    { type: 'heading', text: 'Signing test form' },
    { type: 'paragraph', text: 'For {{customer.name}} at {{shop.name}}, ticket {{ticket.number}}, colour {{field.colour}}, note {{field.note}}, grade {{field.grade}}.' },
    { type: 'field', id: 'grade', label: 'Part grade', kind: 'choice', options: ['Original', 'Aftermarket'], filled_by: 'staff', required: true },
    { type: 'field', id: 'colour', label: 'Device colour', kind: 'text', filled_by: 'customer', required: true },
    { type: 'field', id: 'note', label: 'Anything else', kind: 'text', filled_by: 'customer', required: false },
    { type: 'clause', id: 'one', text: 'I have read point one.', ack: 'checkbox', required: true },
    { type: 'clause', id: 'two', text: 'I have read point two.', ack: 'initials', required: true },
    { type: 'clause', id: 'three', text: 'Optional point three.', ack: 'checkbox', required: false },
    { type: 'signature', id: 'sig', label: 'Customer signature', typed_name_required: true },
  ] } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.template.slug;
}

async function start(template, extra = {}) {
  const r = await api('POST', '/signings', { cookie: S.tech, body: {
    template, customer: { name: 'Sam Carter', phone: '555 0100', email: 'sam@example.com' },
    device: { make: 'Phone Maker', model: 'Model 13', serial: 'SN123456' }, ticket_number: '1001', ...extra,
  } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
}

async function signSmall(token, { signature = DRAWN } = {}) {
  await sign('GET', token);
  assert.equal((await sign('POST', token, '/events', { type: 'consent.accepted', agree: true })).status, 200);
  assert.equal((await sign('POST', token, '/events', { type: 'clause.marked', clause: 'one' })).status, 200);
  assert.equal((await sign('POST', token, '/events', { type: 'clause.marked', clause: 'two', initials: 'SC' })).status, 200);
  return sign('POST', token, '/complete', { fields: { colour: 'Blue' }, typed_name: 'Sam Carter', signature, button_label: W.SIGN.sign_button });
}

let SMALL;
test.before(async () => {
  if (app) { server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; } else base = process.env.TEST_URL.replace(/\/$/, '');
  const admin = { name: 'Owner', email: 'owner@example.com', password: 'admin-pass-1234' };
  if ((await api('GET', '/status')).data.setup_required) await api('POST', '/setup', { body: { shop_name: 'Test Shop', ...admin, setup_code: CODE } });
  S.admin = (await api('POST', '/login', { body: admin })).cookie;
  for (const role of ['manager', 'tech']) {
    const u = { name: `Sign ${role}`, email: `sign-${role}@example.com`, password: `${role}-pass-1234`, role };
    await api('POST', '/users', { cookie: S.admin, body: u });
    S[role] = (await api('POST', '/login', { body: u })).cookie;
  }
  assert.ok(S.admin && S.manager && S.tech, 'could not sign in');
  SMALL = await smallTemplate();
});
test.after(() => server?.close());

test('a starter template with blank shop values cannot be used until the shop fills them in', async () => {
  const r = await api('POST', '/signings', { cookie: S.tech, body: { template: 'liquid-damage', customer: { name: 'Sam Carter' } } });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /Fill in your own values/);
});

test('the link token is 128 random bits, shown once, stored only as a hash, and the link expires', async () => {
  const made = await start(SMALL, { fields: { grade: 'Original' } });
  const token = tokenOf(made.link);
  assert.match(token, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(Buffer.from(token, 'base64url').length, 16);
  assert.ok(made.link.url.startsWith(base + '/s/'));
  assert.equal(made.signing.status, 'sent');
  const hours = (Date.parse(made.link.expires_at) - Date.parse(made.signing.sent_at)) / 3600e3;
  assert.equal(hours, 48);
  const read = await api('GET', `/signings/${made.signing.id}`, { cookie: S.tech });
  assert.ok(!JSON.stringify(read.data).includes(token), 'the token is not shown again');
  if (NODE) {
    const db = require('../src/db');
    const row = db.get('SELECT * FROM signings WHERE id = ?', made.signing.id);
    assert.ok(!JSON.stringify(row).includes(token), 'the token is not stored');
    assert.equal(row.token_hash, require('../src/signings').tokenHash(token));
  }
  const other = await start(SMALL, { fields: { grade: 'Original' } });
  assert.notEqual(tokenOf(other.link), token);
});

test('a link expires after its time and then cannot be used; expiry writes signing.expired once', { skip: !NODE }, async () => {
  const clock = require('../src/clock');
  const made = await start(SMALL, { fields: { grade: 'Original' } });
  const token = tokenOf(made.link);
  assert.equal((await sign('GET', token)).status, 200);
  clock.advanceForTests(48 * 3600e3 + 1000);
  try {
    const r = await sign('GET', token);
    assert.equal(r.status, 410);
    assert.match(r.data.error, /expired or was already used/);
    assert.equal((await sign('GET', token)).status, 410);
    const s = await api('GET', `/signings/${made.signing.id}`, { cookie: S.tech });
    assert.equal(s.data.signing.status, 'expired');
    assert.equal(typesOf(await events(made.signing.id)).filter((t) => t === 'signing.expired').length, 1);
    assert.equal((await sign('POST', token, '/complete', {})).status, 410);
  } finally { clock.resetForTests(); }
});

test('a draft has no link and no expiry until it is sent', async () => {
  const made = await start(SMALL, { fields: { grade: 'Original' }, draft: true });
  assert.equal(made.link, null);
  assert.equal(made.signing.status, 'draft');
  assert.equal(made.signing.expires_at, null);
  assert.deepStrictEqual(typesOf(await events(made.signing.id)), ['signing.created']);
  const sent = await api('POST', `/signings/${made.signing.id}/send`, { cookie: S.tech, body: { via: 'qr_shown' } });
  assert.equal(sent.status, 200);
  assert.match(tokenOf(sent.data.link), /^[A-Za-z0-9_-]{22}$/);
  const ev = await events(made.signing.id);
  assert.deepStrictEqual(typesOf(ev), ['signing.created', 'signing.sent']);
  assert.equal(ev[1].data.via, 'qr_shown');
  assert.equal((await api('POST', `/signings/${made.signing.id}/send`, { cookie: S.tech, body: {} })).status, 409);
});

test('opening the link writes document.opened once per visit', async () => {
  const made = await start(SMALL, { fields: { grade: 'Original' } });
  const token = tokenOf(made.link);
  const first = await sign('GET', token);
  assert.equal(first.status, 200);
  const again = await sign('GET', token, `?visit=${first.data.visit}`);
  assert.equal(again.data.visit, first.data.visit);
  assert.deepStrictEqual(typesOf(await events(made.signing.id)), ['signing.created', 'signing.sent', 'document.opened', 'consent.shown']);
  const later = await sign('GET', token);
  assert.notEqual(later.data.visit, first.data.visit);
  assert.equal(typesOf(await events(made.signing.id)).filter((t) => t === 'document.opened').length, 2);
  assert.equal((await api('GET', `/signings/${made.signing.id}`, { cookie: S.tech })).data.signing.status, 'opened');
});

test('consent must be accepted before the document is served or marked', async () => {
  const made = await start(SMALL, { fields: { grade: 'Original' } });
  const token = tokenOf(made.link);
  const r = await sign('GET', token);
  assert.equal(r.data.stage, 'consent');
  assert.equal(r.data.document, undefined);
  assert.equal(r.data.consent.body, W.CONSENT.body.replace('{{shop.name}}', 'Test Shop'));
  assert.equal((await sign('POST', token, '/events', { type: 'clause.marked', clause: 'one' })).status, 409);
  assert.equal((await sign('POST', token, '/events', { type: 'consent.accepted' })).status, 400, 'the tick box is required');
  const ok = await sign('POST', token, '/events', { type: 'consent.accepted', agree: true });
  assert.equal(ok.data.stage, 'document');
  assert.equal(ok.data.document.version_hash, made.signing.template.version_hash);
});

test('declining consent writes consent.declined and leaves the link open', async () => {
  const made = await start(SMALL, { fields: { grade: 'Original' } });
  const token = tokenOf(made.link);
  await sign('GET', token);
  const d = await sign('POST', token, '/events', { type: 'consent.declined' });
  assert.equal(d.status, 200);
  assert.equal(d.data.message, W.CONSENT.declined);
  assert.equal((await sign('GET', token)).status, 200);
  assert.ok(typesOf(await events(made.signing.id)).includes('consent.declined'));
});

test('submit is refused for an unmarked required clause, a missing name, an empty or too short signature, and writes nothing', async () => {
  const made = await start(SMALL, { fields: { grade: 'Aftermarket' } });
  const token = tokenOf(made.link);
  await sign('GET', token);
  await sign('POST', token, '/events', { type: 'consent.accepted', agree: true });
  await sign('POST', token, '/events', { type: 'clause.marked', clause: 'one' });
  const before = (await events(made.signing.id)).length;
  const good = { fields: { colour: 'Red' }, typed_name: 'Sam Carter', signature: DRAWN, button_label: W.SIGN.sign_button };

  let r = await sign('POST', token, '/complete', good);
  assert.equal(r.status, 400);
  assert.match(r.data.error, /^Point 2: Please tick this point/);
  await sign('POST', token, '/events', { type: 'clause.marked', clause: 'two', initials: 'SC' });
  const marked = (await events(made.signing.id)).length;
  assert.equal(marked, before + 1);

  r = await sign('POST', token, '/complete', { ...good, typed_name: '  ' });
  assert.equal(r.status, 400); assert.match(r.data.error, /Your full name is missing/);
  r = await sign('POST', token, '/complete', { ...good, signature: { method: 'drawn', width: 320, height: 160, strokes: [] } });
  assert.equal(r.status, 400); assert.equal(r.data.error, W.SIGN.empty_pad);
  r = await sign('POST', token, '/complete', { ...good, signature: { method: 'drawn', width: 320, height: 160, strokes: [[[50, 50, 0]]] } });
  assert.equal(r.status, 400); assert.match(r.data.error, /too short to be a signature/);
  r = await sign('POST', token, '/complete', { ...good, fields: {} });
  assert.equal(r.status, 400); assert.match(r.data.error, /Please fill in: Device colour/);
  assert.equal((await events(made.signing.id)).length, marked, 'refused submits write no event');

  r = await sign('POST', token, '/complete', good);
  assert.equal(r.status, 429, 'the sixth refused submit within 10 minutes is over the limit');
  assert.ok(Number(r.headers.get('retry-after')) > 0);
});

test('a full signing seals a record whose hash matches the stored JSON, with events in the planned order', async () => {
  const version = await readyRepairTerms();
  const made = await start('repair-terms', { fields: { fault: 'Cracked screen', estimate: '', turnaround: 'Two days' } });
  assert.equal(made.signing.template.version_hash, version.hash);
  const token = tokenOf(made.link);
  const opened = await sign('GET', token);
  assert.equal(opened.data.shop_name, 'Test Shop');
  assert.equal(opened.data.footer, 'Signing for Test Shop. Ticket 1001.');
  const accepted = await sign('POST', token, '/events', { type: 'consent.accepted', agree: true });
  const clauses = accepted.data.document.blocks.filter((b) => b.type === 'clause');
  assert.equal(clauses.length, 10);
  for (const c of clauses) {
    const r = await sign('POST', token, '/events', c.ack === 'initials' ? { type: 'clause.marked', clause: c.id, initials: 'SC' } : { type: 'clause.marked', clause: c.id });
    assert.equal(r.status, 200, JSON.stringify(r.data));
  }
  // Marking the same point again changes nothing.
  await sign('POST', token, '/events', { type: 'clause.marked', clause: clauses[0].id });
  const done = await sign('POST', token, '/complete', { typed_name: 'Sam Carter', signature: DRAWN, button_label: W.SIGN.sign_button });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  assert.match(done.data.verify_code, /^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);

  const ev = await events(made.signing.id);
  assert.deepStrictEqual(typesOf(ev), [
    'signing.created', 'signing.sent', 'document.opened', 'consent.shown', 'consent.accepted', 'document.shown',
    ...Array(10).fill('clause.marked'), 'signature.captured', 'record.sealed',
  ]);
  assert.deepStrictEqual(ev.slice(2).map((e) => e.actor), Array(ev.length - 2).fill('customer'));
  assert.deepStrictEqual(ev.find((e) => e.type === 'signature.captured').data, { method: 'drawn', button_label: 'Sign and finish' });
  const sealed = ev[ev.length - 1];
  assert.equal(sealed.data.record_hash, done.data.record_hash);
  // No event holds the customer's name, phone, email, initials or signature.
  const text = JSON.stringify(ev.map((e) => e.data));
  for (const s of ['Sam Carter', '555 0100', 'sam@example.com', '"SC"', 'SN123456', 'strokes']) assert.ok(!text.includes(s), s);

  const rec = await api('GET', `/records/${done.data.record_id}`, { cookie: S.tech });
  assert.equal(rec.status, 200);
  assert.equal(rec.data.hash, done.data.record_hash);
  assert.equal(sha(canonical(rec.data.record)), rec.data.hash, 'the record hash is recomputed from the stored JSON');
  const r = rec.data.record;
  assert.equal(r.last_event_hash, ev[ev.length - 2].hash, 'the record names the last event before sealing');
  assert.equal(r.template.version_hash, version.hash);
  assert.equal(r.verify_code, done.data.verify_code);
  assert.equal(r.signature.method, 'drawn');
  assert.deepStrictEqual(r.signature.strokes, DRAWN.strokes);
  assert.equal(r.typed_name, 'Sam Carter');
  assert.equal(r.consent.hash, W.consentHash());
  assert.equal(r.clauses.length, 10);
  assert.ok(r.clauses.every((c) => c.mark && c.at));
  assert.equal(r.clauses.find((c) => c.ack === 'initials').mark, 'SC');
  // The exact text shown, with every placeholder filled in, and an empty optional value as none.
  const shown = JSON.stringify(r.document);
  assert.ok(!shown.includes('{{'), 'no placeholder is left');
  assert.ok(r.document[1].text.includes('Phone Maker Model 13, serial or IMEI SN123456, left with Test Shop'));
  assert.ok(r.document.some((b) => b.type === 'clause' && b.text.includes('The price I was given is an estimate: none.')));
  assert.ok(r.document.some((b) => b.type === 'clause' && b.text.includes('Set by the test shop')));
  assert.equal(r.fields.fault, 'Cracked screen');
  assert.equal(r.fields.estimate, null);

  const s = await api('GET', `/signings/${made.signing.id}`, { cookie: S.tech });
  assert.equal(s.data.signing.status, 'completed');
  assert.equal(s.data.record.hash, done.data.record_hash);

  // The link is used up: a second submit, or a new visit, gets the same answer as an unknown link.
  const again = await sign('POST', token, '/complete', { typed_name: 'Sam Carter', signature: DRAWN, button_label: W.SIGN.sign_button });
  assert.equal(again.status, 410);
  assert.equal((await sign('GET', token)).status, 410);
  assert.deepStrictEqual((await sign('GET', 'A'.repeat(22))).data, again.data);

  const chain = await api('GET', '/events/verify', { cookie: S.admin });
  assert.equal(chain.data.ok, true);
});

test('the typed signature path signs with no drawing, and the record names the method and the confirm wording', async () => {
  const made = await start(SMALL, { fields: { grade: 'Original' } });
  const token = tokenOf(made.link);
  const typed = { method: 'typed', text: 'Sam Carter', confirmed: true, confirm_label: W.SIGN.typed_confirm };
  let r = await signSmall(token, { signature: { ...typed, confirmed: false } });
  assert.equal(r.status, 400);
  r = await sign('POST', token, '/complete', { fields: { colour: 'Blue' }, typed_name: 'Sam Carter', signature: typed, button_label: W.SIGN.sign_button });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const rec = (await api('GET', `/records/${r.data.record_id}`, { cookie: S.tech })).data.record;
  assert.deepStrictEqual(rec.signature, { method: 'typed', text: 'Sam Carter', confirm_label: W.SIGN.typed_confirm, confirm_hash: W.typedConfirmHash() });
  assert.equal((await events(made.signing.id)).find((e) => e.type === 'signature.captured').data.method, 'typed');
  // The unmarked optional clause wrote no event and is not in the record.
  assert.deepStrictEqual(rec.clauses.map((c) => c.id), ['one', 'two']);
  assert.equal(rec.fields.note, null);
  assert.ok(rec.document[1].text.endsWith('colour Blue, note none, grade Original.'));
});

test('with typed signatures turned off, only a drawn signature is accepted', { skip: !NODE }, async () => {
  const db = require('../src/db');
  db.settingSet('allow_typed_signature', '0');
  try {
    const made = await start(SMALL, { fields: { grade: 'Original' } });
    const token = tokenOf(made.link);
    assert.equal((await sign('GET', token)).data.allow_typed, false);
    const r = await signSmall(token, { signature: { method: 'typed', text: 'Sam Carter', confirmed: true, confirm_label: W.SIGN.typed_confirm } });
    assert.equal(r.status, 400);
    assert.match(r.data.error, /drawn signature/);
  } finally { db.settingSet('allow_typed_signature', '1'); }
});

test('a void signing cannot be signed; a tech cannot void and a void needs a reason', async () => {
  const made = await start(SMALL, { fields: { grade: 'Original' } });
  const token = tokenOf(made.link);
  await sign('GET', token);
  assert.equal((await api('POST', `/signings/${made.signing.id}/void`, { cookie: S.tech, body: { reason: 'Wrong customer' } })).status, 403);
  assert.equal((await api('POST', `/signings/${made.signing.id}/void`, { cookie: S.manager, body: {} })).status, 400);
  const v = await api('POST', `/signings/${made.signing.id}/void`, { cookie: S.manager, body: { reason: 'Wrong customer' } });
  assert.equal(v.status, 200);
  assert.equal(v.data.signing.status, 'voided');
  assert.equal((await sign('GET', token)).status, 410);
  assert.equal((await sign('POST', token, '/events', { type: 'consent.accepted', agree: true })).status, 410);
  assert.equal((await sign('POST', token, '/complete', { typed_name: 'Sam Carter', signature: DRAWN, button_label: W.SIGN.sign_button })).status, 410);
  const ev = await events(made.signing.id);
  assert.equal(ev[ev.length - 1].type, 'signing.voided');
  assert.equal(ev[ev.length - 1].data.reason, 'Wrong customer');
});

test('a signed record stays when the signing is voided, with the same hash', async () => {
  const made = await start(SMALL, { fields: { grade: 'Original' } });
  const done = await signSmall(tokenOf(made.link));
  assert.equal(done.status, 200);
  await api('POST', `/signings/${made.signing.id}/void`, { cookie: S.manager, body: { reason: 'Customer asked to cancel' } });
  const rec = await api('GET', `/records/${done.data.record_id}`, { cookie: S.tech });
  assert.equal(rec.data.hash, done.data.record_hash);
  assert.equal(sha(canonical(rec.data.record)), done.data.record_hash);
});

test('the database refuses any change to a sealed record', { skip: !NODE }, async () => {
  const db = require('../src/db');
  const made = await start(SMALL, { fields: { grade: 'Original' } });
  const done = await signSmall(tokenOf(made.link));
  assert.throws(() => db.run("UPDATE records SET body = '{}' WHERE id = ?", done.data.record_id), /sealed records are immutable/);
  assert.throws(() => db.run('DELETE FROM records WHERE id = ?', done.data.record_id), /sealed records are immutable/);
});

test('customer and staff text is stored and served as plain text, never as markup', async () => {
  const nasty = '<img src=x onerror=alert(1)> "Lee" & co';
  const made = await start(SMALL, { fields: { grade: 'Original' }, customer: { name: nasty } });
  const token = tokenOf(made.link);
  const r = await sign('GET', token);
  assert.ok(r.data.footer.startsWith('Signing for Test Shop'));
  const done = await signSmall(token);
  const rec = (await api('GET', `/records/${done.data.record_id}`, { cookie: S.tech })).data.record;
  assert.equal(rec.signer.name, nasty);
  assert.ok(rec.document[1].text.includes(nasty), 'kept exactly, not escaped into the record');
  const js = fs.readFileSync(path.join(ROOT, 'public/sign.js'), 'utf8');
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
  const html = fs.readFileSync(path.join(ROOT, 'public/sign.html'), 'utf8');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, 'no inline script');
  assert.doesNotMatch(html, /\son[a-z]+=/i, 'no inline event handler');
});

test('the sign page is served at /s/<token> with private headers and no supplier text', async () => {
  const made = await start(SMALL, { fields: { grade: 'Original' } });
  const token = tokenOf(made.link);
  const page = await call('GET', `/s/${token}`, { raw: true });
  assert.equal(page.status, 200);
  assert.match(page.raw, /<script src="\/sign\.js" defer><\/script>/);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.match(page.headers.get('x-robots-tag'), /noindex/);
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  const data = await sign('GET', token);
  assert.equal(data.headers.get('referrer-policy'), 'no-referrer');
  await sign('POST', token, '/events', { type: 'consent.accepted', agree: true });
  const full = JSON.stringify((await sign('GET', token)).data);
  assert.doesNotMatch(full, /parts4cells|parts supplier/i);
  for (const f of ['public/sign.html', 'public/sign.js', 'public/sign.css', 'src/sign-wording.js']) {
    const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.doesNotMatch(text.replace(/No parts supplier is named[^\n]*\n[^\n]*\n/, ''), /parts4cells/i, f);
    assert.doesNotMatch(text, /[\u2013\u2014]/, `${f} has a dash`);
  }
});

test('staff input is checked when a signing starts', async () => {
  const bad = [
    [{ template: SMALL, customer: {}, fields: { grade: 'Original' } }, /Customer name is missing/],
    [{ template: SMALL, customer: { name: 'A', email: 'not an email' }, fields: { grade: 'Original' } }, /email/],
    [{ template: SMALL, customer: { name: 'A' } }, /Part grade is required/],
    [{ template: SMALL, customer: { name: 'A' }, fields: { grade: 'Gold' } }, /must be one of/],
    [{ template: SMALL, customer: { name: 'A' }, fields: { grade: 'Original', colour: 'Red' } }, /not a field staff fill in/],
    [{ template: SMALL, customer: { name: 'A' }, fields: { grade: 'Original' }, channel: 'fax' }, /channel/],
    [{ template: 'no-such-template', customer: { name: 'A' } }, /Template not found/],
  ];
  for (const [body, re] of bad) {
    const r = await api('POST', '/signings', { cookie: S.tech, body });
    assert.ok([400, 404].includes(r.status), `${JSON.stringify(body)} got ${r.status}`);
    assert.match(r.data.error, re);
  }
});

test('the signings list is newest first and filters by status', async () => {
  const all = await api('GET', '/signings?limit=200', { cookie: S.tech });
  assert.equal(all.status, 200);
  const ids = all.data.signings.map((s) => s.id);
  assert.deepStrictEqual(ids, [...ids].sort((a, b) => b - a));
  const done = await api('GET', '/signings?status=completed', { cookie: S.tech });
  assert.ok(done.data.signings.length >= 1);
  assert.ok(done.data.signings.every((s) => s.status === 'completed'));
  assert.equal((await api('GET', '/signings?status=nope', { cookie: S.tech })).status, 400);
});

test('signing code reads time and randomness only through clock.js and random.js', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/signings.js'), 'utf8');
  assert.doesNotMatch(src, /Date\.now|Math\.random|getRandomValues|randomBytes/);
  assert.doesNotMatch(src, /\b(UPDATE|DELETE FROM)\s+(events|records)\b/i);
});
