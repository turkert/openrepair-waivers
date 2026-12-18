// REST API used by the staff app (cookie session) and by integrations (Authorization: Bearer orw_...).
// Framework free: takes a standard Request, returns a standard Response, so it runs on Node.js and
// Cloudflare. Same shape as OpenRepairPOS: add(method, path, role, handler), JSON in and out,
// errors as { error } with a status code. Role is the lowest role allowed.
const crypto = require('node:crypto');
const A = require('./auth');
const limits = require('./limits');
const T = require('./templates');
const audit = require('./audit');
const SG = require('./signings');
const K = require('./kiosks');
const V = require('./verify');
const ST = require('./settings');
const CN = require('./connectors');
const EX = require('./exports');
const TF = require('./twofactor');
const SSO = require('./sso');
const SMS = require('./sms');
const VAL = require('./validity');
const { tx, settingGet, settingSet } = require('./db');
const { AppError, friendlyError } = require('./errors');
const { VERSION } = require('./version');

const COOKIE = 'orw_session';
const routes = [];
// opts.raw: the request body is a file (bytes in c.bytes), not JSON.
const add = (method, path, access, fn, opts = {}) => {
  const keys = [];
  const re = new RegExp('^' + path.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, path, re, keys, access, fn, raw: !!opts.raw });
};

const setupCode = () => process.env.SETUP_CODE || '';
const sameText = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};

// ---- public (no login)
add('GET', '/status', 'public', () => ({
  setup_required: A.needsSetup(),
  setup_code_required: A.needsSetup() && !!setupCode(),
  shop_name: settingGet('shop_name') || '',
  version: VERSION,
  email_ready: ST.emailReady(),
  sms_ready: SMS.ready(),
  sso: SSO.ready() ? { enabled: true, label: SSO.buttonLabel(), required: SSO.required() } : { enabled: false },
}));
add('POST', '/setup', 'public', (c) => {
  limits.hit('setup_ip', c.ip);
  if (!A.needsSetup()) throw new AppError('This shop is already set up', 403);
  // Optional: set SETUP_CODE when deploying so only you can create the first account.
  if (setupCode() && !sameText(c.body.setup_code || '', setupCode())) throw new AppError('Wrong setup code', 403);
  const { shop_name, name, email, password } = c.body;
  const u = tx(() => {
    if (!A.needsSetup()) throw new AppError('This shop is already set up', 403);
    const user = A.saveUser({ name, email, password, role: 'admin' }, null, c.client);
    if (shop_name) settingSet('shop_name', String(shop_name).trim().slice(0, 100));
    return user;
  });
  c.login(u.id);
  return u;
});
// With two-step sign in on, the password step gives a short ticket, not a session.
add('POST', '/login', 'public', (c) => {
  const u = A.login(c.body.email, c.body.password, c.ip);
  if (u.two_factor) return { two_factor_required: true, ticket: TF.makeTicket(u.id) };
  c.login(u.id);
  return u;
});
add('POST', '/login/two-factor', 'public', (c) => {
  limits.check('login_ip', c.ip);
  const u = TF.readTicket(c.body.ticket);
  if (!u) { limits.add('login_ip', c.ip); throw new AppError('Your sign in timed out. Enter your email and password again.', 401); }
  TF.checkSecondStep(u, c.body.code, { id: u.id, role: u.role, ...c.client });
  c.login(u.id);
  return A.readSessionUser(u.id);
});
// Single sign-on with the shop's own identity provider (phase 4, see src/sso.js and docs/SSO.md).
// Both browser steps answer with a redirect; a failed sign in goes back to the staff app with a
// short error code in the address fragment, never the provider's own text.
const ssoFail = (e) => {
  if (e && e.ssoCode) return { redirect: `/#sso-error=${e.ssoCode}` };
  if (e && e.status === 429) return { redirect: '/#sso-error=too-many' };
  return { redirect: '/#sso-error=provider' };
};
add('GET', '/sso/start', 'public', async (c) => {
  try { limits.hit('sso_ip', c.ip); return await SSO.start(c.origin, c.secure); } catch (e) { return ssoFail(e); }
});
add('GET', '/sso/callback', 'public', async (c) => {
  try {
    limits.hit('sso_ip', c.ip);
    const out = await SSO.callback(c.query, c.cookie(SSO.COOKIE), c.origin, c.client, TF.makeTicket);
    c.clearCookie(SSO.COOKIE, '/api/sso');
    if (out.ticket) return { redirect: `/#two-factor=${encodeURIComponent(out.ticket)}` };
    c.login(out.userId);
    return { redirect: '/#/' };
  } catch (e) { c.clearCookie(SSO.COOKIE, '/api/sso'); return ssoFail(e); }
});
add('GET', '/sso/check', 'admin', () => SSO.check());
add('POST', '/users/:id/sso/unlink', 'admin', (c) => SSO.unlink(c.id, c.who));
add('POST', '/logout', 'tech', (c) => { if (c.user.id) A.endSessions(c.user.id); c.logout(); return { ok: true }; });

// ---- signed in
add('GET', '/me', 'tech', (c) => (c.user.id ? { ...c.user, two_factor_setup_required: TF.required() && !c.user.two_factor } : c.user));
// Two-step sign in for the signed in staff member (phase 4).
add('GET', '/me/two-factor', 'tech', (c) => TF.status(c.user));
add('POST', '/me/two-factor/start', 'tech', (c) => TF.start(c.user));
add('POST', '/me/two-factor/confirm', 'tech', (c) => { const out = TF.confirm(c.user, c.body.code, c.who); c.login(c.user.id); return out; });
add('POST', '/me/two-factor/disable', 'tech', (c) => { const out = TF.disable(c.user, c.body, c.who, A.checkPassword); c.login(c.user.id); return out; });
add('POST', '/me/two-factor/recovery-codes', 'tech', (c) => TF.renewRecoveryCodes(c.user, c.body.code, c.who));
add('GET', '/dashboard', 'tech', (c) => SG.dashboard(c.query));
add('GET', '/users', 'tech', () => A.listUsers());
add('POST', '/users', 'admin', (c) => A.saveUser(c.body, null, c.who));
add('PUT', '/users/:id', 'admin', (c) => { const u = A.saveUser(c.body, c.id, c.who); if (c.user.id === c.id) c.login(c.id); return u; });
add('POST', '/users/:id/two-factor/reset', 'admin', (c) => TF.adminReset(c.id, c.who));
add('GET', '/api-keys', 'admin', () => A.listApiKeys());
add('POST', '/api-keys', 'admin', (c) => A.createApiKey(c.body, c.who));
add('DELETE', '/api-keys/:id', 'admin', (c) => A.revokeApiKey(c.id, c.who));

// ---- templates (MVP item 4). Every response carries the not legal advice notice.
add('GET', '/templates', 'tech', (c) => T.listTemplates({ archived: c.query.archived === '1' }));
add('GET', '/templates/:id', 'tech', (c) => T.getTemplate(c.params.id));
add('GET', '/templates/:id/versions/:version', 'tech', (c) => T.getVersion(c.params.id, c.params.version));
add('POST', '/templates', 'manager', (c) => T.createTemplate(c.body, c.who));
add('PUT', '/templates/:id', 'manager', (c) => T.updateTemplate(c.params.id, c.body));
add('POST', '/templates/:id/versions', 'manager', (c) => T.publishVersion(c.params.id, c.body, c.who));
// Template editor (MVP item 8): one staff only draft per template, and a dry run of the save rules.
add('POST', '/templates/check', 'manager', (c) => T.checkBlocks(c.body));
add('GET', '/templates/:id/draft', 'manager', (c) => T.getDraft(c.params.id));
add('PUT', '/templates/:id/draft', 'manager', (c) => T.saveDraft(c.params.id, c.body, c.who));
add('DELETE', '/templates/:id/draft', 'manager', (c) => T.discardDraft(c.params.id));
// Waiver validity and re-sign prompts (phase 4, see src/validity.js and docs/VALIDITY.md).
add('PUT', '/templates/:id/validity', 'manager', (c) => VAL.setRule(c.params.id, c.body, c.who));
add('GET', '/waivers/check', 'tech', (c) => VAL.check(c.query));
add('GET', '/waivers/expiring', 'tech', (c) => VAL.expiring(c.query));

// ---- audit trail (MVP item 5). Reading it is for managers; blanking client details is for admins.
add('GET', '/events', 'manager', (c) => audit.list(c.query));
add('GET', '/events/verify', 'manager', (c) => audit.verify({ from: c.query.from }));
add('POST', '/events/trim', 'admin', (c) => audit.trimClientDetails(c.body.before, c.who));

// ---- signings (MVP item 6). Staff start a signing; the customer signs on the public routes below.
add('GET', '/signings', 'tech', (c) => SG.listSignings(c.query));
add('POST', '/signings', 'tech', (c) => SG.createSigning(c.body, c.who, c.origin));
add('GET', '/signings/:id', 'tech', (c) => SG.getSigning(c.id));
add('POST', '/signings/:id/send', 'tech', (c) => SG.sendSigning(c.id, c.body, c.who, c.origin));
add('POST', '/signings/:id/kiosk', 'tech', (c) => SG.sendToKiosk(c.id, c.body, c.who));
add('POST', '/signings/:id/void', 'manager', (c) => SG.voidSigning(c.id, c.body, c.who));
add('POST', '/signings/:id/notes', 'tech', (c) => SG.addNote(c.id, c.body, c.who));
// Device condition record (phase 4): editable until the customer agrees to sign on screen.
add('PUT', '/signings/:id/condition', 'tech', (c) => SG.setCondition(c.id, c.body, c.who));
add('POST', '/signings/:id/photos', 'tech', (c) => SG.addConditionPhoto(c.id, c.bytes, c.who), { raw: true });
add('GET', '/signings/:id/photos/:photo', 'tech', (c) => SG.staffPhoto(c.id, c.params.photo));
add('DELETE', '/signings/:id/photos/:photo', 'tech', (c) => SG.removeConditionPhoto(c.id, c.params.photo, c.who));
add('GET', '/records/:id', 'tech', (c) => SG.getRecord(c.params.id));
// The signing link by email (MVP item 13), with the shop's own email provider.
add('POST', '/signings/:id/email', 'tech', (c) => SG.emailLink(c.id, c.who, c.origin));
// The signing link by text message (phase 4), with the shop's own SMS provider.
add('POST', '/signings/:id/sms', 'tech', (c) => SG.smsLink(c.id, c.who, c.origin));
// Kiosk syncs that could not be matched to their document, kept for review (MVP item 12).
add('GET', '/offline-held', 'manager', () => ({ held: SG.heldSyncs() }));
// PDF copies (MVP item 10): drawn from the sealed record on request; each download is audited.
add('GET', '/records/:id/pdf', 'tech', (c) => SG.recordPdf(c.params.id, c.who));
add('GET', '/records/:id/audit.pdf', 'tech', (c) => SG.auditPdf(c.params.id, c.who));

// ---- kiosk tablets (MVP item 9). Staff list them; managers add and revoke them. Adding one with
// this_device: true also signs the staff member out of this browser, so the tablet holds no staff
// session, only its kiosk token.
add('GET', '/kiosks', 'tech', () => K.listKiosks());
add('POST', '/kiosks', 'manager', (c) => { const out = K.createKiosk(c.body, c.who); if (c.body.this_device === true && !c.user.api_key_id) c.logout(); return out; });
add('DELETE', '/kiosks/:id', 'manager', (c) => K.revokeKiosk(c.id, c.who));
// The kiosk itself, signed in with its kiosk token (Authorization: Kiosk orwk_...).
add('GET', '/kiosk/me', 'kiosk', (c) => K.me(c.kiosk));
add('GET', '/kiosk/next', 'kiosk', (c) => K.next(c.kiosk, SG.renewForKiosk));
add('POST', '/kiosk/leave', 'kiosk', (c) => {
  const u = A.login(c.body.email, c.body.password, c.ip);
  if (u.two_factor) {
    if (!c.body.code) throw new AppError('Enter the code from your authenticator app', 401, {}, { two_factor_required: true });
    TF.checkSecondStep(u, c.body.code, { ...u, ...c.client });
  }
  K.leave(c.kiosk, u, { ...u, ...c.client });
  c.login(u.id);
  return { ok: true };
});

// ---- settings (MVP items 13 to 16). Secrets are never returned, only whether they are set.
add('GET', '/settings', 'admin', () => ST.read());
add('PUT', '/settings', 'admin', (c) => {
  // Requiring two-step sign in starts with the admin who turns it on, so nobody locks the shop out.
  if (c.body.require_two_factor === true && !TF.isOn(c.user.id)) throw new AppError('Turn on two-step sign in for your own account first', 409);
  return ST.update(c.body);
});
// A test text message to a number the admin types, so the shop can check its SMS provider.
add('POST', '/settings/sms/test', 'admin', async (c) => {
  if (!SMS.ready()) throw new AppError('Text messages are not set up yet. Save your SMS provider first.', 409);
  limits.hit('sms_user', audit.actorOf(c.who));
  const to = SMS.toE164(c.body.to);
  const shop = settingGet('shop_name') || 'your shop';
  return { sms: { ...(await SMS.send(to, `Test message from OpenRepair Waivers for ${shop}. Text messages are set up.`)), to } };
});

// ---- webhooks (MVP item 14) and the delivery log for every connector
add('GET', '/webhooks', 'admin', () => ({ events: CN.EVENTS, webhooks: CN.listWebhooks() }));
add('POST', '/webhooks', 'admin', (c) => CN.createWebhook(c.body, c.who));
add('PUT', '/webhooks/:id', 'admin', (c) => CN.updateWebhook(c.id, c.body));
add('DELETE', '/webhooks/:id', 'admin', (c) => CN.deleteWebhook(c.id));
add('POST', '/webhooks/:id/test', 'admin', (c) => CN.pingWebhook(c.id));
add('GET', '/deliveries', 'manager', (c) => CN.deliveries(c.query));
add('POST', '/deliveries/:id/retry', 'manager', (c) => CN.retry(c.id));

// ---- exports (MVP item 17). Your data is yours.
add('GET', '/export/signings.csv', 'manager', (c) => EX.signingsCsv(c.who));
add('GET', '/export/full.json', 'admin', (c) => EX.fullJson(c.who));
// Phase 4: one document with a column per field, and signed copies in one archive.
add('GET', '/export/template.csv', 'manager', (c) => EX.templateCsv(c.query.template, c.who));
add('GET', '/export/copies.zip', 'manager', (c) => EX.copiesZip(c.query, c.who));

// ---- the customer sign page (public, by link token, rate limited per token and per address)
add('GET', '/sign/:token', 'public', (c) => { SG.countRequest(c.params.token, c.ip); return SG.openForCustomer(c.params.token, c.query.visit, c.client); });
add('POST', '/sign/:token/events', 'public', (c) => { SG.countRequest(c.params.token, c.ip); return SG.customerEvent(c.params.token, c.body, c.client); });
add('POST', '/sign/:token/complete', 'public', (c) => { SG.countRequest(c.params.token, c.ip); return SG.complete(c.params.token, c.body, c.client, c.origin); });
// Offline signing on a kiosk tablet (MVP item 12): the steps kept on the tablet, sent in one sync.
add('POST', '/sign/:token/sync', 'public', (c) => { SG.countRequest(c.params.token, c.ip); return SG.syncOffline(c.params.token, c.body, c.client, c.origin); });
add('GET', '/sign/:token/photos/:photo', 'public', (c) => { SG.countRequest(c.params.token, c.ip); return SG.customerPhoto(c.params.token, c.params.photo); });
add('GET', '/sign/:token/pdf', 'public', (c) => { SG.countRequest(c.params.token, c.ip); return SG.customerPdf(c.params.token, c.client); });

// ---- the public verify page (MVP item 11): no personal data, the same answer shape for any
// code, rate limited per address. The PDF check takes the file itself as the request body.
add('GET', '/verify/:code', 'public', (c) => V.lookupApi(c.params.code, c.ip));
add('POST', '/verify/:code/check', 'public', (c) => V.checkPdf(c.params.code, c.bytes, c.ip), { raw: true });

const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers });
// A handler that returns { pdf, filename } gets a file download instead of JSON.
function fileOrJson(out, headers) {
  if (out && typeof out.file === 'string' && out.filename && out.type) {
    return new Response(out.file, { status: 200, headers: { ...headers, 'Content-Type': out.type, 'Content-Disposition': `attachment; filename="${out.filename.replace(/[^A-Za-z0-9._-]/g, '')}"` } });
  }
  if (out && out.image instanceof Uint8Array && out.type === 'image/jpeg') {
    return new Response(out.image, { status: 200, headers: { ...headers, 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, no-store', 'Content-Length': String(out.image.length) } });
  }
  if (out && out.zip instanceof Uint8Array) {
    return new Response(out.zip, { status: 200, headers: { ...headers, 'Content-Type': 'application/zip', 'Cache-Control': 'private, no-store', 'Content-Disposition': `attachment; filename="${out.filename.replace(/[^A-Za-z0-9._-]/g, '')}"`, 'Content-Length': String(out.zip.length) } });
  }
  if (out && out.pdf instanceof Uint8Array) {
    return new Response(out.pdf, { status: 200, headers: { ...headers, 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${out.filename.replace(/[^A-Za-z0-9._-]/g, '')}"`, 'Content-Length': String(out.pdf.length) } });
  }
  return json(out, 200, headers);
}

// Cookie signed writes must come from our own pages (CSRF protection), as in OpenRepairPOS.
function sameOrigin(request, url) {
  const origin = request.headers.get('origin');
  if (origin) { try { return new URL(origin).host === url.host; } catch { return false; } }
  const site = request.headers.get('sec-fetch-site');
  return !site || site === 'same-origin' || site === 'none';
}
const cookieOf = (req, name) => (req.headers.get('cookie') || '').split(';').map((x) => x.trim()).find((x) => x.startsWith(name + '='))?.slice(name.length + 1);

const SET_COOKIE = 'Set-Cookie';
function withCookies(res, cookies) {
  for (const v of cookies.values()) res.headers.append(SET_COOKIE, v);
  return res;
}

async function handleApi(request, path, ip = '') {
  const url = new URL(request.url);
  const route = routes.find((r) => r.method === request.method && r.re.test(path));
  if (!route) {
    await request.arrayBuffer().catch(() => {});
    return routes.some((r) => r.re.test(path)) ? json({ error: 'method_not_allowed' }, 405) : json({ error: 'not_found' }, 404);
  }
  const headers = {};
  const cookies = new Map(); // Set-Cookie by cookie name, so a later call replaces an earlier one
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  let params;
  try { params = Object.fromEntries(route.keys.map((k, i) => [k, decodeURIComponent(path.match(route.re)[i + 1])])); } catch { return json({ error: 'Bad request' }, 400); }
  const c = {
    params, ip, body: {}, query: Object.fromEntries(url.searchParams), origin: url.origin,
    secure: !!secure,
    login: (id) => { cookies.set(COOKIE, `${COOKIE}=${encodeURIComponent(A.makeSession(id))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${14 * 86400}${secure}`); },
    logout: () => { cookies.set(COOKIE, `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`); },
    cookie: (name) => cookieOf(request, name) || '',
    clearCookie: (name, p) => { cookies.set(name, `${name}=; Path=${p}; HttpOnly; SameSite=Lax; Max-Age=0${secure}`); },
  };
  c.id = Number(params.id);
  // Where the request came from, for the audit trail. setup has no user yet, so it gets client only.
  c.client = { ip, user_agent: request.headers.get('user-agent') || '' };

  try {
    if (route.raw) {
      const buf = new Uint8Array(await request.arrayBuffer());
      if (buf.length > 6 * 1024 * 1024) throw new AppError('Request too large', 413);
      c.bytes = buf;
    } else if (!['GET', 'HEAD'].includes(request.method)) {
      const text = await request.text();
      if (text.length > 5e6) throw new AppError('Request too large', 413);
      if (text) {
        try { c.body = JSON.parse(text); } catch { throw new AppError('Invalid JSON'); }
        if (!c.body || typeof c.body !== 'object' || Array.isArray(c.body)) throw new AppError('Send a JSON object');
      }
    }
    if (route.access === 'kiosk') {
      const auth = request.headers.get('authorization') || '';
      c.kiosk = auth.startsWith('Kiosk ') ? K.check(auth.slice(6).trim(), ip) : null;
      if (!c.kiosk) return json({ error: 'This tablet is not a kiosk, or its kiosk key was revoked' }, 401);
    } else if (route.access !== 'public') {
      const auth = request.headers.get('authorization') || '';
      const bearer = auth.startsWith('Bearer ');
      let cookie = ''; try { cookie = decodeURIComponent(cookieOf(request, COOKIE) || ''); } catch { cookie = ''; }
      c.user = bearer ? A.checkApiKey(auth.slice(7).trim()) : A.readSession(cookie);
      if (!c.user) return json({ error: 'Not signed in' }, 401);
      if (c.user.read_only && request.method !== 'GET') return json({ error: 'This API key is read only' }, 403);
      if (A.RANK[c.user.role] < A.RANK[route.access]) return json({ error: `Requires ${route.access} role` }, 403);
      if (!bearer && c.user.id && !c.user.two_factor && TF.required() && !TF.ALLOWED_WHILE_MISSING.includes(`${route.method} ${route.path}`)) {
        return json({ error: 'Your shop requires two-step sign in. Turn it on from your account page first.', two_factor_setup_required: true }, 403);
      }
      if (!bearer && request.method !== 'GET' && !sameOrigin(request, url)) return json({ error: 'Cross-site request blocked' }, 403);
      c.who = { ...c.user, ...c.client };
    } else if (request.method !== 'GET' && !sameOrigin(request, url)) return json({ error: 'Cross-site request blocked' }, 403);
    const out = await route.fn(c);
    if (out && typeof out.redirect === 'string' && out.redirect) {
      for (const [k, v] of Object.entries(out.cookies || {})) cookies.set(k, v);
      return withCookies(new Response(null, { status: 302, headers: { ...headers, Location: out.redirect } }), cookies);
    }
    return withCookies(fileOrJson(out, headers), cookies);
  } catch (e) {
    const f = friendlyError(e);
    if (!f) { console.error('API error on', request.method, path, e && e.name); return json({ error: 'Server error' }, 500); }
    return json(f.body ? { ...f.body, error: f.message } : { error: f.message }, f.status || 400, f.headers || {});
  }
}

// For the route table test: every route with its lowest role.
const routeTable = () => routes.map((r) => ({ method: r.method, path: r.path, access: r.access }));

module.exports = { handleApi, routeTable, COOKIE };
