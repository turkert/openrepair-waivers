// The whole app as one fetch style handler: (Request) to Response.
// server.js (Node.js) and worker.mjs (Cloudflare) are thin wrappers around this.
const supplier = require('./supplier');
const { schemaVersion } = require('./db');
const { handleApi } = require('./api');
const audit = require('./audit');
const verify = require('./verify');

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'SAMEORIGIN',
  // Only our own scripts may run; blocks injected <script> and inline event handlers.
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'; object-src 'none'",
};

const { VERSION } = require('./version');

// Startup check of the built-in supplier module. It runs once, before the first request is
// answered. A failure blocks the staff app only; customer signing pages (added later) keep
// working so no customer is stopped mid signing.
let startup = null;
async function startupCheck(serveAsset) {
  if (startup) return startup;
  let html = '';
  try { const r = await serveAsset('/index.html'); html = r.ok ? await r.text() : ''; } catch { html = ''; }
  startup = supplier.selfCheck(html);
  if (startup.length) console.error('Startup check failed:', startup.join('; '));
  return startup;
}

const STARTUP_ERROR = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Cannot start</title></head>
<body style="font-family:system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem">
<h1>This copy of OpenRepair Waivers cannot start</h1>
<p>The built-in parts supplier module is missing or has been changed. Deploy again from the official repository to fix it.</p>
</body></html>`;

const isStaffPath = (p) => p === '/' || p === '/index.html' || p.startsWith('/api/') || p === '/mcp' || p.startsWith('/mcp/');

// serveAsset(pathname) returns a Response for a file in public/.
// ip is the client address, used for login throttling and rate limits.
async function handle(request, serveAsset, ip = '') {
  const url = new URL(request.url);
  const path = url.pathname;
  const problems = await startupCheck(serveAsset);

  let res;
  if (path === '/health') {
    // Fresh check each time, so the health page shows the current state of the served files.
    let html = '';
    try { const r = await serveAsset('/index.html'); html = r.ok ? await r.text() : ''; } catch { html = ''; }
    const now = supplier.selfCheck(html);
    // The audit chain: new rows since the last good walk, plus the stored head. Length and hashes
    // stay off this public page; staff see them at GET /api/events/verify.
    let chain;
    try { chain = audit.quickCheck(); } catch { chain = { ok: false, problem: 'unreadable' }; }
    if (!chain.ok) now.push(`Audit trail: ${chain.problem}${chain.first_bad ? ` at event ${chain.first_bad}` : ''}`);
    res = Response.json({ ok: now.length === 0, version: VERSION, schema: schemaVersion(), supplier: now.some((p) => !p.startsWith('Audit trail')) ? 'problem' : 'ok', audit: chain.ok ? 'ok' : 'problem', problems: now }, { status: now.length ? 503 : 200 });
  } else if (problems.length && isStaffPath(path)) {
    res = path.startsWith('/api/') || path.startsWith('/mcp')
      ? Response.json({ error: 'startup_check_failed', problems }, { status: 503 })
      : new Response(STARTUP_ERROR, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  } else if (path === '/api/supplier' && request.method === 'GET') {
    res = Response.json(supplier.placementData());
  } else if (path === '/api/supplier') {
    res = Response.json({ error: 'The parts supplier is built in and cannot be changed.' }, { status: 405, headers: { Allow: 'GET' } });
  } else if (path === '/mcp') {
    // The MCP server for ChatGPT, Claude and other MCP clients (MVP item 15). API key only.
    res = await require('./mcp').handleMcp(request, ip);
  } else if (path.startsWith('/api/')) {
    res = await handleApi(request, path.slice(4), ip);
  } else if (/^\/s\/[^/]+$/.test(path) && ['GET', 'HEAD'].includes(request.method)) {
    // The customer sign page. The token stays in the address; the page reads it from there.
    res = await serveAsset('/sign.html');
  } else if ((path === '/verify' || path.startsWith('/verify/')) && ['GET', 'HEAD'].includes(request.method)) {
    // The public verify page (MVP item 11), drawn here so it works with scripts blocked. Like the
    // sign page, it keeps working when the startup check fails.
    res = verify.handlePage(request, path, ip);
  } else if (path === '/kiosk' && ['GET', 'HEAD'].includes(request.method)) {
    // The kiosk screen for a shop tablet (MVP item 9). It holds no staff session; it signs in with
    // its own kiosk token. Like the sign page, it keeps working when the startup check fails.
    res = await serveAsset('/kiosk.html');
  } else {
    res = await serveAsset(path === '/' ? '/index.html' : path);
  }

  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
  if (path.startsWith('/api/') || path.startsWith('/mcp') || path === '/health') out.headers.set('Cache-Control', 'no-store');
  if (path === '/verify' || path.startsWith('/verify/') || path.startsWith('/api/verify/')) {
    // A verify code is not secret, but its page is not for search engines or other sites' logs.
    out.headers.set('Cache-Control', 'no-store');
    out.headers.set('Referrer-Policy', 'no-referrer');
    out.headers.set('X-Robots-Tag', 'noindex, nofollow');
  }
  if (path.startsWith('/s/') || path.startsWith('/api/sign/') || path === '/kiosk' || path.startsWith('/api/kiosk/')) {
    // A signing link and the kiosk screen are private: never cached, never indexed, never sent on as a referrer.
    out.headers.set('Cache-Control', 'no-store');
    out.headers.set('Referrer-Policy', 'no-referrer');
    out.headers.set('X-Robots-Tag', 'noindex, nofollow');
  }
  return out;
}

// For tests: forget the cached startup result.
function resetStartup() { startup = null; }

module.exports = { handle, resetStartup, VERSION };
