// End to end tests: npm test
// Runs against a fresh Node server by default, or against any running instance with TEST_URL
// (for example `npx wrangler dev` then `TEST_URL=http://localhost:8787 npm test`).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orw-test-'));
const app = process.env.TEST_URL ? null : require('../server');

let base; let server;
test.before(async () => {
  if (!app) { base = process.env.TEST_URL.replace(/\/$/, ''); return; }
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server?.close());

test('health check reports app, schema and supplier', async () => {
  const r = await fetch(base + '/health');
  assert.equal(r.status, 200);
  const h = await r.json();
  assert.equal(h.ok, true);
  assert.equal(h.supplier, 'ok');
  assert.ok(h.schema >= 1);
  assert.equal(r.headers.get('cache-control'), 'no-store');
});

test('admin app is served with security headers', async () => {
  const r = await fetch(base + '/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  const html = await r.text();
  assert.match(html, /OpenRepair Waivers/);
});

test('unknown API routes answer 404 as JSON', async () => {
  const r = await fetch(base + '/api/nope');
  assert.equal(r.status, 404);
  assert.equal((await r.json()).error, 'not_found');
});

test('static files cannot escape public/', { skip: !!process.env.TEST_URL }, async () => {
  const r = await fetch(base + '/..%2fpackage.json');
  assert.notEqual(r.status, 200);
  assert.equal((await fetch(base + '/_headers')).status, 404);
});

test('migrations run once and are append only', () => {
  const { setDriver, migrate, get, MIGRATIONS } = require('../src/db');
  const { nodeDriver } = require('../src/drivers/node');
  setDriver(nodeDriver(path.join(process.env.DATA_DIR, 'm.db')));
  migrate(); migrate();
  assert.equal(get('SELECT COUNT(*) AS n FROM _migrations').n, MIGRATIONS.length);
  // No migration may create a supplier table or column.
  for (const m of MIGRATIONS) assert.doesNotMatch(m, /supplier|parts4cells|p4c/i);
});
