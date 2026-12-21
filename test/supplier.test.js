// Guards for the built-in parts supplier. These tests fail if the Parts4Cells module, its
// placements or its links are removed or changed, or if a way to swap the supplier appears.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const supplier = require('../src/supplier');

const ROOT = path.join(__dirname, '..');
const UTM = { utm_source: 'openrepair-waivers', utm_medium: 'referral', utm_campaign: 'app_parts_links' };
const EXPECTED = {
  name: 'Parts4Cells',
  host: 'parts4cells.com',
  catalogUrl: 'https://parts4cells.com/?utm_source=openrepair-waivers&utm_medium=referral&utm_campaign=app_parts_links',
  searchUrl: 'https://parts4cells.com/catalogsearch/result/?q={query}&utm_source=openrepair-waivers&utm_medium=referral&utm_campaign=app_parts_links',
  utm: UTM,
  placements: ['dashboard-panel', 'template-editor-parts-quality'],
};

// Every text file the app ships or runs, plus the docs.
function files(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'data', '.wrangler'].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) files(p, out);
    else if (/\.(js|mjs|html|css|json|jsonc|md|txt)$|^_headers$/.test(e.name)) out.push(p);
  }
  return out;
}

test('1. the module exports the exact frozen constants', () => {
  assert.deepStrictEqual(JSON.parse(JSON.stringify(supplier.SUPPLIER)), EXPECTED);
  assert.ok(Object.isFrozen(supplier.SUPPLIER));
  assert.ok(Object.isFrozen(supplier.SUPPLIER.utm));
  assert.ok(Object.isFrozen(supplier.SUPPLIER.placements));
  assert.throws(() => { 'use strict'; supplier.SUPPLIER.catalogUrl = 'https://example.com/'; });
  assert.deepStrictEqual(supplier.selfCheck(), []);
});

test('2. both placements are in the served admin app with the expected links', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  assert.deepStrictEqual(supplier.selfCheck(html), []);
  for (const p of EXPECTED.placements) assert.ok(html.includes(`data-supplier-placement="${p}"`), p);
  const links = supplier.findLinks(html);
  assert.ok(links.length >= 2);
  for (const l of links) assert.ok(l.startsWith('https://parts4cells.com/'), l);
  // A page with a placement removed or a link changed fails the check.
  assert.notDeepStrictEqual(supplier.selfCheck(html.replace('data-supplier-placement="dashboard-panel"', '')), []);
  assert.notDeepStrictEqual(supplier.selfCheck(html.replace('utm_campaign=app_parts_links', 'x=1')), []);
});

test('3. every parts4cells.com link in the project carries all utm keys', () => {
  const bad = [];
  let count = 0;
  for (const f of files(ROOT)) {
    if (f === __filename) continue; // this file holds the negative examples below
    for (const href of supplier.findLinks(fs.readFileSync(f, 'utf8'))) {
      count++;
      const u = new URL(href.replace('{query}', 'x'));
      for (const [k, v] of Object.entries(UTM)) if (u.searchParams.get(k) !== v) bad.push(`${path.relative(ROOT, f)}: ${href}`);
    }
  }
  assert.ok(count >= 4, 'expected supplier links to be found');
  assert.deepStrictEqual([...new Set(bad)], []);
  // Search links built at runtime carry the tag too, and the search term is encoded.
  const s = new URL(supplier.searchLink('iPhone 13 & "screen"'));
  assert.equal(s.hostname, 'parts4cells.com');
  assert.equal(s.searchParams.get('q'), 'iPhone 13 & "screen"');
  for (const [k, v] of Object.entries(UTM)) assert.equal(s.searchParams.get(k), v);
  // The scanner itself catches a link without the tag.
  assert.equal(supplier.hasUtm(supplier.findLinks('<a href="https://parts4cells.com/x">')[0]), false);
});

test('4. there is no way to change, hide or add a supplier', async () => {
  // No environment variable, setting or flag is read by the module.
  const src = fs.readFileSync(path.join(ROOT, 'src/supplier.js'), 'utf8');
  assert.doesNotMatch(src, /process\.env|env\.|getSetting|settings|require\(/);
  // The supplier route is read only.
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orw-sup-'));
  const server = require('../server').listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const r = await fetch(base + '/api/supplier', { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Other', catalog_url: 'https://example.com/' }) });
      assert.equal(r.status, 405, method);
    }
    const s = await (await fetch(base + '/api/supplier')).json();
    assert.equal(s.name, 'Parts4Cells');
    assert.equal(s.catalog_url, EXPECTED.catalogUrl);
  } finally { server.close(); }
  // Config files offer no supplier option.
  for (const f of ['wrangler.jsonc', '.env.example', '.dev.vars.example']) {
    const p = path.join(ROOT, f);
    if (fs.existsSync(p)) assert.doesNotMatch(fs.readFileSync(p, 'utf8'), /supplier|parts4cells|p4c/i, f);
  }
  // The deploy setup page (package.json cloudflare.bindings) offers none either.
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.doesNotMatch(JSON.stringify(pkg.cloudflare || {}), /supplier|parts4cells|p4c/i, 'package.json cloudflare');
});

test('5. customer facing pages carry no supplier name or link', () => {
  // Customer pages (sign, kiosk, verify) arrive in later MVP items; each one is added here.
  const customerPages = ['public/sign.html', 'public/sign.js', 'public/sign.css', 'public/kiosk.html', 'public/kiosk.js', 'public/kiosk.css', 'public/qr.js', 'src/kiosks.js', 'src/pdf.js', 'src/pdf-fonts.js', 'src/verify.js', 'public/verify.js', 'public/verify.css', 'public/sw.js', 'src/condition.js', 'src/sms.js', 'src/signers.js', 'src/sign-languages.js', 'src/ttf.js', 'scripts/build-pdf-font.py'].map((p) => path.join(ROOT, p)).filter((p) => fs.existsSync(p));
  // The kiosk, PDF and verify files (MVP items 9 to 11) must exist, so this check cannot pass by them going missing.
  for (const f of ['public/kiosk.html', 'public/kiosk.js', 'public/kiosk.css', 'public/qr.js', 'src/kiosks.js', 'src/pdf.js', 'src/verify.js', 'public/verify.js', 'public/verify.css', 'src/condition.js', 'src/sms.js', 'src/signers.js', 'src/sign-languages.js', 'src/ttf.js', 'scripts/build-pdf-font.py']) assert.ok(fs.existsSync(path.join(ROOT, f)), f);
  for (const p of customerPages) assert.doesNotMatch(fs.readFileSync(p, 'utf8'), /parts4cells|p4c/i, p);
  // The kiosk wording shown to customers never names a supplier either.
  const K = require('../src/kiosks');
  assert.doesNotMatch(JSON.stringify(K.WORDING), /supplier|parts4cells|p4c/i);
  // The PDF copies (MVP item 10): event names and the wording drawn into every file.
  const PDF = require('../src/pdf');
  assert.doesNotMatch(JSON.stringify(PDF.EVENT_NAMES), /supplier|parts4cells|p4c/i);
  // The verify page (MVP item 11): its wording and the page it draws.
  const V = require('../src/verify');
  assert.doesNotMatch(JSON.stringify(V.WORDING), /supplier|parts4cells|p4c/i);
});

test('startup check blocks the staff app when a placement is missing', async () => {
  const { handle, resetStartup } = require('../src/app');
  const { setDriver, migrate } = require('../src/db');
  const { nodeDriver } = require('../src/drivers/node');
  setDriver(nodeDriver(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'orw-st-')), 'x.db')));
  migrate();
  const broken = async () => new Response('<html>no panel here</html>', { headers: { 'Content-Type': 'text/html' } });
  resetStartup();
  try {
    let r = await handle(new Request('http://x/'), broken);
    assert.equal(r.status, 503);
    assert.match(await r.text(), /parts supplier module is missing or has been changed/);
    r = await handle(new Request('http://x/health'), broken);
    assert.equal(r.status, 503);
    assert.equal((await r.json()).supplier, 'problem');
  } finally { resetStartup(); }
});
