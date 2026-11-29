// MVP item 5: the audit event chain and its check. Runs against a fresh Node server, or against
// wrangler dev with TEST_URL (see test/auth.test.js for the wrangler dev command). Tests that edit
// the database directly, the way someone with access to the shop's own storage could, are Node only.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CODE = process.env.TEST_SETUP_CODE || 'test-setup-code';
const NODE = !process.env.TEST_URL;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orw-audit-'));
if (NODE) { process.env.SETUP_CODE = CODE; process.env.PASSWORD_ITERATIONS = '1000'; }
const app = NODE ? require('../server') : null;
const { canonical } = require('../src/canonical');
const T = require('../src/templates');
const audit = require('../src/audit');
const db = require('../src/db');

const ZERO = '0'.repeat(64);
const sha = (s) => crypto.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
// Written out again here on purpose, so a change to the rule in src/audit.js fails this test.
const expectHash = (prev, e) => sha(prev + canonical({ seq: e.seq, type: e.type, at: e.at, signing_id: e.signing_id, actor: e.actor, client: e.client_digest, data: e.data }));

let base; let server;
const S = {};
async function call(method, p, { body, cookie } = {}) {
  const headers = { 'content-type': 'application/json', 'user-agent': 'orw-audit-test/1' };
  if (cookie) headers.cookie = cookie;
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch { data = text; }
  const set = r.headers.getSetCookie?.() || [];
  return { status: r.status, data, cookie: set.length ? set[0].split(';')[0] : null };
}
const api = (m, p, o) => call(m, '/api' + p, o);
async function allEvents() {
  const out = []; let after = 0;
  for (;;) {
    const r = await api('GET', `/events?limit=500&after=${after}`, { cookie: S.admin });
    assert.equal(r.status, 200);
    out.push(...r.data.events);
    if (!r.data.next_after) return out;
    after = r.data.next_after;
  }
}
const publish = (slug, word) => api('POST', `/templates/${slug}/versions`, { cookie: S.admin, body: { blocks: [
  { type: 'heading', text: `Audit test ${word}` },
  { type: 'clause', id: 'c1', text: 'I have read this.', ack: 'checkbox', required: true },
  { type: 'signature', id: 'sig', label: 'Customer signature' },
] } });

test.before(async () => {
  if (app) { server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; } else base = process.env.TEST_URL.replace(/\/$/, '');
  const admin = { name: 'Owner', email: 'owner@example.com', password: 'admin-pass-1234' };
  if ((await api('GET', '/status')).data.setup_required) await api('POST', '/setup', { body: { shop_name: 'Test Shop', ...admin, setup_code: CODE } });
  S.admin = (await api('POST', '/login', { body: admin })).cookie;
  for (const role of ['manager', 'tech']) {
    const u = { name: `Audit ${role}`, email: `audit-${role}@example.com`, password: `${role}-pass-1234`, role };
    await api('POST', '/users', { cookie: S.admin, body: u });
    S[role] = (await api('POST', '/login', { body: u })).cookie;
  }
  assert.ok(S.admin && S.manager && S.tech, 'could not sign in');
  await api('POST', '/templates', { cookie: S.admin, body: { name: 'Audit test form', blocks: [
    { type: 'heading', text: 'Audit test form' }, { type: 'signature', id: 'sig', label: 'Customer signature' }] } });
});
test.after(() => server?.close());

test('the first start writes one template.published event per starter template, by the app itself', async () => {
  const seeded = (await api('GET', '/events?type=template.published&limit=6', { cookie: S.admin })).data.events;
  assert.equal(seeded.length, 6);
  for (const e of seeded) {
    assert.equal(e.actor, 'system');
    assert.equal(e.data.version, 1);
    if (NODE) assert.equal(e.data.hash, T.starterHash(e.data.template));
  }
  assert.deepStrictEqual(seeded.map((e) => e.data.template).sort(),
    ['collection-sign-off', 'data-loss-consent', 'liquid-damage', 'parts-quality', 'repair-terms', 'unclaimed-device']);
  if (NODE) assert.deepStrictEqual(seeded.map((e) => e.seq), [1, 2, 3, 4, 5, 6]);
});

test('every hash is SHA-256 of the previous hash plus the canonical row, starting from 64 zeros', async () => {
  const events = await allEvents();
  assert.ok(events.length >= 10);
  let prev = ZERO;
  events.forEach((e, i) => {
    assert.equal(e.seq, i + 1, 'seq has no gaps');
    assert.equal(e.prev_hash, prev);
    assert.equal(e.hash, expectHash(prev, e), `event ${e.seq}`);
    assert.ok(audit.TYPES.includes(e.type));
    prev = e.hash;
  });
  const v = (await api('GET', '/events/verify', { cookie: S.manager })).data;
  assert.equal(v.ok, true);
  assert.equal(v.length, events.length);
  assert.equal(v.head, prev);
});

test('a published version writes one event with the staff member, address digest and version hash', async () => {
  const r = await publish('audit-test-form', 'one');
  assert.equal(r.status, 200);
  const e = (await api('GET', '/events?type=template.published&limit=500', { cookie: S.admin })).data.events.pop();
  const me = (await api('GET', '/me', { cookie: S.admin })).data;
  assert.equal(e.actor, `user:${me.id}`);
  assert.deepStrictEqual(e.data, { template: 'audit-test-form', version: r.data.published.version, hash: r.data.published.hash, language: 'en' });
  assert.equal(e.user_agent, 'orw-audit-test/1');
  assert.match(e.client_digest, /^[0-9a-f]{64}$/);
  // A refused save writes nothing.
  const before = (await api('GET', '/events/verify', { cookie: S.admin })).data.length;
  assert.equal((await publish('audit-test-form', 'one')).status, 400);
  assert.equal((await api('GET', '/events/verify', { cookie: S.admin })).data.length, before);
});

test('staff and API key events hold ids and roles only, never a name, email, password or key', async () => {
  const k = await api('POST', '/api-keys', { cookie: S.admin, body: { name: 'Audit key' } });
  await api('DELETE', `/api-keys/${k.data.id}`, { cookie: S.admin });
  const t = (await api('POST', '/users', { cookie: S.admin, body: { name: 'Audit temp', email: 'audit-temp@example.com', password: 'temp-pass-1234' } })).data;
  await api('PUT', `/users/${t.id}`, { cookie: S.admin, body: { password: 'new-temp-pass-1234' } });
  const events = await allEvents();
  const text = JSON.stringify(events.filter((e) => e.type.startsWith('user.') || e.type.startsWith('apikey.')).map((e) => e.data));
  for (const secret of ['example.com', 'Audit temp', 'Audit tech', 'pass-1234', k.data.key, 'Audit key']) assert.ok(!text.includes(secret), secret);
  const upd = events.filter((e) => e.type === 'user.updated').pop();
  assert.deepStrictEqual(upd.data, { user_id: t.id, changed: ['password'], role: 'tech', active: true });
  assert.ok(events.some((e) => e.type === 'apikey.created' && e.data.key_id === k.data.id));
  assert.ok(events.some((e) => e.type === 'apikey.revoked' && e.data.key_id === k.data.id));
  assert.ok(events.some((e) => e.type === 'user.created' && e.data.role === 'manager'));
});

test('publishes sent at the same time get one number each, with no gaps', async () => {
  const start = (await api('GET', '/events/verify', { cookie: S.admin })).data.length;
  const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => publish('audit-test-form', `burst ${i}`)));
  assert.ok(rs.every((r) => r.status === 200));
  const v = (await api('GET', '/events/verify', { cookie: S.admin })).data;
  assert.equal(v.ok, true);
  assert.equal(v.length, start + 20);
});

test('only managers and admins read the trail; only admins blank client details', async () => {
  assert.equal((await api('GET', '/events', { cookie: S.tech })).status, 403);
  assert.equal((await api('GET', '/events/verify', { cookie: S.tech })).status, 403);
  assert.equal((await api('POST', '/events/trim', { cookie: S.manager, body: { before: '2026-01-01' } })).status, 403);
  assert.equal((await api('POST', '/events/trim', { cookie: S.admin, body: { before: 'soon' } })).status, 400);
  assert.equal((await api('POST', '/events/trim', { cookie: S.admin, body: { before: '2999-01-01' } })).status, 400);
  assert.equal((await api('GET', '/events?type=made.up', { cookie: S.admin })).status, 400);
});

test('the health check reports the audit trail without showing its length or hashes', async () => {
  const r = await call('GET', '/health');
  assert.equal(r.status, 200);
  assert.equal(r.data.audit, 'ok');
  assert.ok(!/[0-9a-f]{64}/.test(JSON.stringify(r.data)));
});

test('a burst of 200 events written in one go is numbered with no gaps', { skip: !NODE }, () => {
  const start = audit.verify().length;
  for (let i = 0; i < 200; i++) audit.append('note.added', { signing_id: 1 + (i % 7), data: { n: i } });
  const rows = db.all('SELECT seq FROM events ORDER BY seq');
  rows.forEach((r, i) => assert.equal(r.seq, i + 1));
  const v = audit.verify();
  assert.equal(v.ok, true);
  assert.equal(v.length, start + 200);
  assert.equal(v.checked, start + 200);
  // A walk from a later point checks only the rest.
  assert.equal(audit.verify({ from: start + 101 }).checked, 100);
});

test('the database refuses any change or removal of an event, except blanking client details', { skip: !NODE }, () => {
  const seq = audit.append('note.added', { ip: '203.0.113.7', user_agent: 'tablet', data: { x: 1 } }).seq;
  assert.throws(() => db.run('UPDATE events SET data = ? WHERE seq = ?', '{"x":2}', seq), /append only/);
  assert.throws(() => db.run('UPDATE events SET ip = ? WHERE seq = ?', '198.51.100.1', seq), /append only/);
  assert.throws(() => db.run('UPDATE events SET hash = ? WHERE seq = ?', ZERO, seq), /append only/);
  assert.throws(() => db.run('DELETE FROM events WHERE seq = ?', seq), /append only/);
  assert.throws(() => audit.append('made.up', {}), /Unknown audit event type/);
  assert.equal(audit.verify().ok, true);
});

// The triggers stop casual edits. These tests switch them off, the way someone with direct access
// to the shop's storage could, to prove the chain still finds the change.
function withoutTriggers(fn) {
  db.run('DROP TRIGGER events_no_update'); db.run('DROP TRIGGER events_no_delete');
  try { fn(); } finally {
    const m = db.MIGRATIONS[3];
    for (const name of ['events_no_delete', 'events_no_update']) {
      const start = m.indexOf(`CREATE TRIGGER ${name}`);
      db.run(m.slice(start, m.indexOf('END;', start) + 4));
    }
    audit.forgetCheckpoint();
  }
}

test('the chain check names the first bad event after a direct edit, and health turns 503', { skip: !NODE }, async () => {
  const k = 9;
  const orig = db.get('SELECT * FROM events WHERE seq = ?', k);
  const target = db.get("SELECT seq, ip FROM events WHERE ip IS NOT NULL ORDER BY seq DESC LIMIT 1");
  withoutTriggers(() => {
    db.run('UPDATE events SET data = ? WHERE seq = ?', orig.data.replace('}', ',"edited":1}'), k);
    let v = audit.verify();
    assert.equal(v.ok, false); assert.equal(v.first_bad, k); assert.equal(v.problem, 'changed');
    db.run('UPDATE events SET data = ? WHERE seq = ?', orig.data, k);
    assert.equal(audit.verify().ok, true);

    db.run('UPDATE events SET ip = ? WHERE seq = ?', '198.51.100.99', target.seq);
    v = audit.verify();
    assert.equal(v.first_bad, target.seq); assert.equal(v.problem, 'client details changed');
    db.run('UPDATE events SET ip = ? WHERE seq = ?', target.ip, target.seq);

    db.run('DELETE FROM events WHERE seq = ?', k);
    v = audit.verify();
    assert.equal(v.first_bad, k); assert.equal(v.problem, 'missing');
    db.run(`INSERT INTO events (${Object.keys(orig).join(', ')}) VALUES (${Object.keys(orig).map(() => '?').join(', ')})`, ...Object.values(orig));
    assert.equal(audit.verify().ok, true);
  });

  const last = db.get('SELECT * FROM events ORDER BY seq DESC LIMIT 1');
  withoutTriggers(() => {
    db.run('DELETE FROM events WHERE seq = ?', last.seq);
    const v = audit.verify();
    assert.equal(v.ok, false); assert.equal(v.first_bad, last.seq); assert.equal(v.problem, 'head mismatch');
  });
  let h = await call('GET', '/health');
  assert.equal(h.status, 503); assert.equal(h.data.audit, 'problem');
  assert.equal(h.data.supplier, 'ok', 'a chain problem is not reported as a supplier problem');
  withoutTriggers(() => db.run(`INSERT INTO events (${Object.keys(last).join(', ')}) VALUES (${Object.keys(last).map(() => '?').join(', ')})`, ...Object.values(last)));
  h = await call('GET', '/health');
  assert.equal(h.status, 200); assert.equal(h.data.audit, 'ok');
});

test('blanking client details keeps the chain intact and writes privacy.trimmed', async () => {
  const before = new Date().toISOString();
  await new Promise((r) => setTimeout(r, 5));
  const r = await api('POST', '/events/trim', { cookie: S.admin, body: { before } });
  assert.equal(r.status, 200);
  assert.ok(r.data.trimmed > 0);
  const events = await allEvents();
  const old = events.filter((e) => e.at < before);
  assert.ok(old.every((e) => e.ip === null && e.user_agent === null));
  assert.ok(old.some((e) => /^[0-9a-f]{64}$/.test(e.client_digest || '')), 'the digest stays, so the hash still matches');
  const trim = events.find((e) => e.seq === r.data.event);
  assert.equal(trim.type, 'privacy.trimmed');
  assert.deepStrictEqual(trim.data, { before, events: r.data.trimmed });
  assert.equal((await api('GET', '/events/verify', { cookie: S.admin })).data.ok, true);
  if (NODE) assert.ok(db.all('SELECT client_salt FROM events WHERE at < ?', before).every((e) => e.client_salt === null), 'the salt goes too');
  // A second trim finds nothing left to blank but still records that it ran.
  assert.equal((await api('POST', '/events/trim', { cookie: S.admin, body: { before } })).data.trimmed, 0);
});

test('no code in src/ deletes or rewrites an event; the one UPDATE only blanks client details', { skip: !NODE }, () => {
  const files = [];
  const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (/\.m?js$/.test(f.name)) files.push(p); } };
  walk(path.join(__dirname, '..', 'src'));
  const updates = [];
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(text, /DELETE\s+FROM\s+events\b/i, f);
    assert.doesNotMatch(text, /(INSERT\s+OR\s+REPLACE|REPLACE)\s+INTO\s+events\b/i, f);
    for (const m of text.matchAll(/UPDATE\s+events\b[^'`"]*/gi)) updates.push(`${path.basename(f)}: ${m[0].replace(/\s+/g, ' ').trim()}`);
  }
  assert.deepStrictEqual(updates, ['audit.js: UPDATE events SET ip = NULL, user_agent = NULL, client_salt = NULL WHERE at < ? AND (ip IS NOT NULL OR user_agent IS NOT NULL OR client_salt IS NOT NULL)']);
});

test('every event type the code writes is on the one list', { skip: !NODE }, () => {
  const src = path.join(__dirname, '..', 'src');
  const used = new Set();
  for (const f of fs.readdirSync(src)) {
    if (!f.endsWith('.js')) continue;
    for (const m of fs.readFileSync(path.join(src, f), 'utf8').matchAll(/append\(\s*'([^']+)'/g)) used.add(m[1]);
  }
  assert.ok(used.size >= 6);
  for (const t of used) assert.ok(audit.TYPES.includes(t), t);
  assert.ok(Object.isFrozen(audit.TYPES));
  for (const t of audit.TYPES) assert.doesNotMatch(t, /supplier|parts4cells|p4c/i);
});
