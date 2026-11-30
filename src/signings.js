// Signings and sealed records (MVP item 6: signing by link).
//
// Staff start a signing: they pick a template and enter the customer and device details. The app
// makes a link with a 128 bit random token that works for one signing and expires (48 hours by
// default). Only the SHA-256 of the token is stored. The customer opens the link, agrees to sign
// electronically, marks each clause, types their name and signs. The server then builds the
// sealed record: the document exactly as shown, with every placeholder filled in, the answers,
// the clause marks with their times, the signature, and the hash of the last audit event. The
// record hash is the SHA-256 of its canonical JSON. A sealed record is never changed.
//
// Every step writes one audit event (src/audit.js). Event data holds ids, hashes and choices only,
// never the customer's name, phone, email, initials or signature: those live in the record.
const { all, get, run, tx, settingGet } = require('./db');
const { AppError } = require('./errors');
const { now } = require('./clock');
const { canonical, sha256 } = require('./canonical');
const random = require('./random');
const audit = require('./audit');
const limits = require('./limits');
const W = require('./sign-wording');

const RECORD_FORMAT = 'openrepair-waivers-record';
const RECORD_FORMAT_VERSION = 1;
const DEFAULT_LINK_HOURS = 48;
const CHANNELS = ['link', 'qr', 'kiosk'];
// How a signing left draft. 'email' arrives with the email connector (MVP item 13).
const SENT_VIA = ['link_copied', 'qr_shown', 'kiosk'];
const DEFAULT_VIA = { link: 'link_copied', qr: 'qr_shown', kiosk: 'kiosk' };
const LIVE = ['sent', 'opened'];

const LIMITS = Object.freeze({
  name: 100, phone: 40, email: 200, device: 100, ticket: 40, value: 500, reason: 500, initials: 6,
  typed: 100, strokes: 200, points: 5000, pad_min_width: 60, pad_min_height: 40, pad_max: 4000,
  min_strokes: 2, min_points: 20,
});

const iso = (t = now()) => new Date(t).toISOString();
const tokenHash = (token) => sha256(`signing-token:${token}`);
const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // no 0, 1, I, L or O

function cleanText(value, what, max, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new AppError(`${what} is missing`);
    return null;
  }
  if (typeof value !== 'string' && typeof value !== 'number') throw new AppError(`${what} must be text`);
  const t = String(value).normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!t) { if (required) throw new AppError(`${what} is missing`); return null; }
  if (t.length > max) throw new AppError(`${what} is longer than ${max} characters`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(t)) throw new AppError(`${what} holds a control character`);
  return t;
}
function cleanEmail(value) {
  const e = cleanText(value, 'Customer email', LIMITS.email);
  if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new AppError('Customer email does not look like an email address');
  return e;
}

const shopName = () => settingGet('shop_name') || 'the shop';
const allowTyped = () => settingGet('allow_typed_signature') !== '0';
function linkHours() {
  const n = Number(settingGet('link_hours'));
  return Number.isInteger(n) && n >= 1 && n <= 24 * 30 ? n : DEFAULT_LINK_HOURS;
}

// ---------- templates as signed

function activeVersion(ref) {
  if (ref === undefined || ref === null || ref === '') throw new AppError('Pick a template');
  const t = /^\d+$/.test(String(ref))
    ? get('SELECT * FROM templates WHERE id = ?', Number(ref))
    : get('SELECT * FROM templates WHERE slug = ?', String(ref));
  if (!t) throw new AppError('Template not found', 404);
  if (t.archived) throw new AppError('This template is archived. Pick another one, or restore it first');
  const v = get('SELECT * FROM template_versions WHERE template_id = ? AND version = ?', t.id, t.active_version);
  if (!v) throw new AppError('This template has no published version yet');
  return { template: t, version: v, blocks: JSON.parse(v.body).blocks };
}

function blocksOf(s) {
  const v = get('SELECT body FROM template_versions WHERE template_id = ? AND version = ?', s.template_id, s.version);
  return JSON.parse(v.body).blocks;
}

// A value for a field filled by staff or the customer, checked against the field's kind.
function fieldValue(f, raw, who) {
  if (raw === undefined || raw === null || raw === '') {
    if (f.required) throw new AppError(who === 'customer' ? `Please fill in: ${f.label}` : `${f.label} is required for this template`);
    return null;
  }
  if (f.kind === 'number') {
    const n = typeof raw === 'number' ? raw : (/^-?\d{1,15}$/.test(String(raw).trim()) ? Number(String(raw).trim()) : NaN);
    if (!Number.isSafeInteger(n)) throw new AppError(`${f.label} must be a whole number`);
    return n;
  }
  const v = cleanText(raw, f.label, LIMITS.value);
  if (v === null) return fieldValue(f, null, who);
  if (f.kind === 'date' && (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`)))) throw new AppError(`${f.label} must be a date as YYYY-MM-DD`);
  if (f.kind === 'choice' && !f.options.includes(v)) throw new AppError(`${f.label} must be one of: ${f.options.join(', ')}`);
  return v;
}

function readValues(blocks, input, filledBy, who) {
  const fields = blocks.filter((b) => b.type === 'field' && b.filled_by === filledBy);
  const given = input === undefined || input === null ? {} : input;
  if (typeof given !== 'object' || Array.isArray(given)) throw new AppError('fields must be an object of field id and value');
  for (const k of Object.keys(given)) {
    if (!fields.some((f) => f.id === k)) throw new AppError(`"${k}" is not a field ${filledBy === 'staff' ? 'staff fill in' : 'you fill in'} on this template`);
  }
  const out = {};
  for (const f of fields) out[f.id] = fieldValue(f, given[f.id], who);
  return out;
}

const valueText = (v) => (v === null || v === undefined || v === '' ? W.SIGN.empty_value : String(v));

// Fill every placeholder. customer is the customer's field values, or null before they sign, in
// which case a customer field shows its label in square brackets.
function filler(s, blocks, customer) {
  const staff = JSON.parse(s.staff_values || '{}');
  const fields = Object.fromEntries(blocks.filter((b) => b.type === 'field').map((f) => [f.id, f]));
  const fixed = {
    'shop.name': shopName(), 'customer.name': s.customer_name, 'device.make': s.device_make, 'device.model': s.device_model,
    'device.serial': s.device_serial, 'ticket.number': s.ticket_number, date: s.created_at.slice(0, 10),
  };
  const valueOf = (id) => {
    const f = fields[id];
    if (!f) return null;
    if (f.filled_by === 'shop') return f.value;
    if (f.filled_by === 'staff') return staff[id];
    return customer ? customer[id] : undefined;
  };
  return (text) => text.replace(/\{\{\s*([^{}]*?)\s*\}\}/g, (_, name) => {
    if (name in fixed) return valueText(fixed[name]);
    if (name.startsWith('field.')) {
      const v = valueOf(name.slice(6));
      if (v === undefined) return `[${fields[name.slice(6)].label}]`;
      return valueText(v);
    }
    return valueText(null);
  });
}

// The document as the customer sees it. Staff only notes are never part of a version body.
function shownBlocks(s, blocks, customer) {
  const fill = filler(s, blocks, customer);
  const staff = JSON.parse(s.staff_values || '{}');
  return blocks.map((b) => {
    switch (b.type) {
      case 'heading': case 'paragraph': return { type: b.type, text: fill(b.text) };
      case 'clause': return { type: 'clause', id: b.id, text: fill(b.text), ack: b.ack, required: b.required };
      case 'signature': return { type: 'signature', id: b.id, label: fill(b.label), typed_name_required: b.typed_name_required };
      case 'field': {
        const base = { type: 'field', id: b.id, label: fill(b.label), kind: b.kind, filled_by: b.filled_by, required: b.required };
        if (b.filled_by === 'customer') {
          if (!customer) return { ...base, options: b.options };
          return { ...base, value: customer[b.id] ?? null };
        }
        return { ...base, value: b.filled_by === 'shop' ? b.value : (staff[b.id] ?? null) };
      }
      default: return null;
    }
  });
}

// ---------- staff side

function signingOut(s) {
  return {
    id: s.id, status: s.status, channel: s.channel,
    template: { id: s.template_id, slug: s.template_slug, version: s.version, version_hash: s.version_hash },
    customer: { name: s.customer_name, phone: s.customer_phone, email: s.customer_email },
    device: { make: s.device_make, model: s.device_model, serial: s.device_serial },
    ticket_number: s.ticket_number, fields: JSON.parse(s.staff_values || '{}'),
    created_at: s.created_at, sent_at: s.sent_at, expires_at: s.expires_at, opened_at: s.opened_at,
    consent_at: s.consent_at, completed_at: s.completed_at, record_id: s.record_id,
    voided_at: s.voided_at, void_reason: s.void_reason,
  };
}

function findSigning(id) {
  const s = get('SELECT * FROM signings WHERE id = ?', Number(id));
  if (!s) throw new AppError('Signing not found', 404);
  return s;
}

// Leave draft: make the link token and start the clock on it. The token is returned once.
function sendInternal(s, via, who) {
  const token = random.bytes(16).toString('base64url');
  const sentAt = iso();
  const expires = iso(now() + linkHours() * 3600e3);
  run("UPDATE signings SET token_hash = ?, status = 'sent', sent_at = ?, expires_at = ? WHERE id = ?", tokenHash(token), sentAt, expires, s.id);
  audit.append('signing.sent', { who, signing_id: s.id, data: { via, expires_at: expires } });
  return { token, expires_at: expires };
}

const linkOf = (origin, token) => `${origin || ''}/s/${token}`;

function createSigning(body, who, origin) {
  const { template, version, blocks } = activeVersion(body.template);
  const missing = blocks.filter((b) => b.type === 'field' && b.filled_by === 'shop' && b.required && (b.value === null || b.value === undefined));
  if (missing.length) {
    throw new AppError(`Fill in your own values in "${template.name}" before you use it: ${missing.map((f) => f.label).join(', ')}. Open the template, add them and publish a new version.`, 409);
  }
  const channel = body.channel ?? 'link';
  if (!CHANNELS.includes(channel)) throw new AppError(`channel must be one of ${CHANNELS.join(', ')}`);
  const c = body.customer && typeof body.customer === 'object' ? body.customer : {};
  const d = body.device && typeof body.device === 'object' ? body.device : {};
  const name = cleanText(c.name, 'Customer name', LIMITS.name, { required: true });
  const phone = cleanText(c.phone, 'Customer phone', LIMITS.phone);
  const email = cleanEmail(c.email);
  const make = cleanText(d.make, 'Device make', LIMITS.device);
  const model = cleanText(d.model, 'Device model', LIMITS.device);
  const serial = cleanText(d.serial, 'Serial or IMEI', LIMITS.device);
  const ticket = cleanText(body.ticket_number, 'Ticket number', LIMITS.ticket);
  const staff = readValues(blocks, body.fields, 'staff', 'staff');
  if (body.draft !== undefined && typeof body.draft !== 'boolean') throw new AppError('draft must be true or false');

  return tx(() => {
    const r = run(`INSERT INTO signings (template_id, template_slug, version, version_hash, status, channel, customer_name, customer_phone,
      customer_email, device_make, device_model, device_serial, ticket_number, staff_values, created_by, created_at)
      VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    template.id, template.slug, version.version, version.hash, channel, name, phone, email, make, model, serial, ticket,
    canonical(staff), audit.actorOf(who), iso());
    const id = Number(r.lastInsertRowid);
    audit.append('signing.created', { who, signing_id: id, data: { template: template.slug, version: version.version, version_hash: version.hash, channel } });
    let link = null;
    if (!body.draft) {
      const sent = sendInternal(findSigning(id), DEFAULT_VIA[channel], who);
      link = { token: sent.token, url: linkOf(origin, sent.token), expires_at: sent.expires_at };
    }
    return { signing: signingOut(findSigning(id)), link };
  });
}

// Send a draft. The link is shown once; a lost link means voiding and starting a new signing.
function sendSigning(id, body, who, origin) {
  return tx(() => {
    const s = findSigning(id);
    if (s.status !== 'draft') throw new AppError('This signing has already been sent', 409);
    const via = body.via ?? DEFAULT_VIA[s.channel];
    if (!SENT_VIA.includes(via)) throw new AppError(`via must be one of ${SENT_VIA.join(', ')}`);
    const sent = sendInternal(s, via, who);
    return { signing: signingOut(findSigning(id)), link: { token: sent.token, url: linkOf(origin, sent.token), expires_at: sent.expires_at } };
  });
}

function expire(s) {
  return tx(() => {
    const r = run("UPDATE signings SET status = 'expired' WHERE id = ? AND status IN ('sent', 'opened')", s.id);
    if (r.changes) audit.append('signing.expired', { signing_id: s.id, data: { expires_at: s.expires_at } });
    return r.changes;
  });
}

// Expire every live signing whose link has run out. Runs before lists, and on any use of a link.
function expireDue() {
  const due = all("SELECT id, expires_at FROM signings WHERE status IN ('sent', 'opened') AND expires_at <= ? ORDER BY id LIMIT 500", iso());
  for (const s of due) expire(s);
  return due.length;
}

function listSignings({ status, before, limit } = {}) {
  expireDue();
  const where = []; const vals = [];
  if (status) {
    if (!['draft', 'sent', 'opened', 'completed', 'voided', 'expired'].includes(status)) throw new AppError('Unknown status');
    where.push('status = ?'); vals.push(status);
  }
  if (before !== undefined && before !== '') { where.push('id < ?'); vals.push(Number(before) || 0); }
  const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const rows = all(`SELECT * FROM signings ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`, ...vals, n);
  return { signings: rows.map(signingOut), next_before: rows.length === n ? rows[rows.length - 1].id : null };
}

function getSigning(id) {
  let s = findSigning(id);
  if (LIVE.includes(s.status) && s.expires_at <= iso()) { expire(s); s = findSigning(id); }
  const events = audit.list({ signing_id: s.id, limit: 500 }).events.map((e) => ({ seq: e.seq, type: e.type, at: e.at, actor: e.actor, data: e.data }));
  const marks = all('SELECT clause_id, mark, at FROM signing_marks WHERE signing_id = ? ORDER BY at, clause_id', s.id);
  const rec = s.record_id ? get('SELECT id, verify_code, hash, sealed_at FROM records WHERE id = ?', s.record_id) : null;
  return { signing: signingOut(s), marks, events, record: rec };
}

function voidSigning(id, body, who) {
  const reason = cleanText(body.reason, 'A reason', LIMITS.reason, { required: true });
  return tx(() => {
    const s = findSigning(id);
    if (s.status === 'voided') throw new AppError('This signing is already void', 409);
    run("UPDATE signings SET status = 'voided', voided_at = ?, voided_by = ?, void_reason = ? WHERE id = ?", iso(), audit.actorOf(who), reason, s.id);
    audit.append('signing.voided', { who, signing_id: s.id, data: { reason, was: s.status } });
    return { signing: signingOut(findSigning(id)) };
  });
}

function getRecord(id) {
  const r = get('SELECT * FROM records WHERE id = ?', String(id));
  if (!r) throw new AppError('Record not found', 404);
  return { id: r.id, signing_id: r.signing_id, verify_code: r.verify_code, hash: r.hash, sealed_at: r.sealed_at, record: JSON.parse(r.body) };
}

// ---------- customer side (public, by token)

function gone() {
  return new AppError(W.SIGN.expired.replace('{{shop.name}}', shopName()), 410);
}

// The signing behind a token, if it can still be signed. Unknown, used, void and expired links
// all get the same answer, so the page tells nobody which tokens exist.
function live(token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw gone();
  const s = get('SELECT * FROM signings WHERE token_hash = ?', tokenHash(token));
  if (!s || !LIVE.includes(s.status)) throw gone();
  if (s.expires_at <= iso()) { expire(s); throw gone(); }
  return s;
}

// Every public request counts against the token and the address.
function countRequest(token, ip) {
  limits.hit('sign_ip', ip || 'unknown');
  limits.hit('sign_token', typeof token === 'string' ? tokenHash(token.slice(0, 64)) : 'none');
}

const customerWho = (client) => ({ who: 'customer', ip: client?.ip, user_agent: client?.user_agent });

function view(s, visit) {
  const blocks = blocksOf(s);
  const name = shopName();
  const t = get('SELECT name FROM templates WHERE id = ?', s.template_id);
  const out = {
    stage: s.consent_at ? 'document' : 'consent', visit, shop_name: name, kiosk: s.channel === 'kiosk',
    footer: (s.ticket_number ? W.SIGN.footer : W.SIGN.footer_no_ticket).replace('{{shop.name}}', name).replace('{{ticket.number}}', s.ticket_number || ''),
    consent: { ...W.CONSENT, body: W.CONSENT.body.replace('{{shop.name}}', name), hash: W.consentHash() },
    wording: W.SIGN, allow_typed: allowTyped(), typed_confirm_hash: W.typedConfirmHash(),
  };
  if (s.consent_at) {
    out.document = { title: t.name, version: s.version, version_hash: s.version_hash, blocks: shownBlocks(s, blocks, null) };
    out.marks = Object.fromEntries(all('SELECT clause_id, mark FROM signing_marks WHERE signing_id = ?', s.id).map((m) => [m.clause_id, m.mark]));
  }
  return out;
}

// GET /api/sign/:token. One document.opened per visit: the page sends back the visit id it was
// given, so a reload in the same tab is not a new visit.
function openForCustomer(token, visit, client) {
  const s0 = live(token);
  return tx(() => {
    const s = findSigning(s0.id);
    if (visit && visit === s.visit_id) return view(s, s.visit_id);
    const v = random.hex(8);
    const c = customerWho(client);
    run("UPDATE signings SET visit_id = ?, status = 'opened', opened_at = COALESCE(opened_at, ?) WHERE id = ?", v, iso(), s.id);
    audit.append('document.opened', { ...c, signing_id: s.id, data: {} });
    if (s.consent_at) audit.append('document.shown', { ...c, signing_id: s.id, data: { version_hash: s.version_hash } });
    else audit.append('consent.shown', { ...c, signing_id: s.id, data: { consent_hash: W.consentHash(), consent_version: W.CONSENT.version } });
    return view(findSigning(s.id), v);
  });
}

// POST /api/sign/:token/events: consent accepted or declined, and clause marks.
function customerEvent(token, body, client) {
  const s0 = live(token);
  const c = customerWho(client);
  return tx(() => {
    const s = findSigning(s0.id);
    switch (body.type) {
      case 'consent.accepted': {
        if (body.agree !== true) throw new AppError('Please tick the box to agree before you continue.');
        if (s.consent_at) return view(s, s.visit_id);
        const hash = W.consentHash();
        run('UPDATE signings SET consent_at = ?, consent_hash = ? WHERE id = ?', iso(), hash, s.id);
        audit.append('consent.accepted', { ...c, signing_id: s.id, data: { consent_hash: hash, consent_version: W.CONSENT.version } });
        audit.append('document.shown', { ...c, signing_id: s.id, data: { version_hash: s.version_hash } });
        return view(findSigning(s.id), s.visit_id);
      }
      case 'consent.declined': {
        // Declining does not close the link: the customer can still change their mind.
        if (s.consent_at) throw new AppError('You have already agreed to sign on screen. Ask a member of staff if you would rather sign on paper.', 409);
        audit.append('consent.declined', { ...c, signing_id: s.id, data: { consent_hash: W.consentHash() } });
        return { declined: true, message: W.CONSENT.declined };
      }
      case 'clause.marked': {
        if (!s.consent_at) throw new AppError('Please agree to sign on screen first.', 409);
        const clause = blocksOf(s).find((b) => b.type === 'clause' && b.id === body.clause);
        if (!clause || clause.ack === 'none') throw new AppError('Unknown point');
        let mark = 'ticked';
        if (clause.ack === 'initials') {
          mark = cleanText(body.initials, W.SIGN.initials_label, LIMITS.initials, { required: true });
          if (!/^[\p{L}][\p{L}\p{M}. '-]*$/u.test(mark)) throw new AppError('Initials can only hold letters');
        } else if (body.initials !== undefined) throw new AppError('This point is ticked, not initialled');
        const had = get('SELECT mark FROM signing_marks WHERE signing_id = ? AND clause_id = ?', s.id, clause.id);
        if (!had) {
          run('INSERT INTO signing_marks (signing_id, clause_id, mark, at) VALUES (?, ?, ?, ?)', s.id, clause.id, mark, iso());
          audit.append('clause.marked', { ...c, signing_id: s.id, data: { clause: clause.id, ack: clause.ack } });
        }
        return { ok: true, marks: Object.fromEntries(all('SELECT clause_id, mark FROM signing_marks WHERE signing_id = ?', s.id).map((m) => [m.clause_id, m.mark])) };
      }
      default:
        throw new AppError('Unknown step');
    }
  });
}

const isInt = (n, lo, hi) => Number.isSafeInteger(n) && n >= lo && n <= hi;

function checkSignature(sig) {
  if (!sig || typeof sig !== 'object' || Array.isArray(sig)) throw new AppError(W.SIGN.empty_pad);
  if (sig.method === 'drawn') {
    const { width, height, strokes } = sig;
    if (!isInt(width, LIMITS.pad_min_width, LIMITS.pad_max) || !isInt(height, LIMITS.pad_min_height, LIMITS.pad_max)) throw new AppError('The signature box is too small. Turn the device or use a bigger screen.');
    if (!Array.isArray(strokes) || !strokes.length) throw new AppError(W.SIGN.empty_pad);
    if (strokes.length > LIMITS.strokes) throw new AppError('The signature has too many lines. Press Clear and sign again.');
    let points = 0;
    const clean = strokes.map((st) => {
      if (!Array.isArray(st) || !st.length) throw new AppError(W.SIGN.empty_pad);
      return st.map((p) => {
        // Whole numbers only, so the record hashes the same everywhere: x, y in pad pixels, t in
        // milliseconds since the first touch.
        if (!Array.isArray(p) || p.length !== 3 || !isInt(p[0], 0, width) || !isInt(p[1], 0, height) || !isInt(p[2], 0, 36e5)) throw new AppError('The signature could not be read. Press Clear and sign again.');
        points++;
        return [p[0], p[1], p[2]];
      });
    });
    if (points > LIMITS.points) throw new AppError('The signature has too many points. Press Clear and sign again.');
    if (clean.length < LIMITS.min_strokes && points < LIMITS.min_points) throw new AppError('That looks too short to be a signature. Please sign your name in the box.');
    return { method: 'drawn', pad: { width, height }, strokes: clean };
  }
  if (sig.method === 'typed') {
    if (!allowTyped()) throw new AppError('This shop asks for a drawn signature. Please draw your signature in the box.');
    const text = cleanText(sig.text, 'Your typed signature', LIMITS.typed, { required: true });
    if (sig.confirmed !== true) throw new AppError('Please tick the box to confirm the typed name is your signature.');
    if (sig.confirm_label !== W.SIGN.typed_confirm) throw new AppError('Please reload the page and sign again.');
    return { method: 'typed', text, confirm_label: W.SIGN.typed_confirm, confirm_hash: W.typedConfirmHash() };
  }
  throw new AppError(W.SIGN.empty_pad);
}

function newCode() {
  for (;;) {
    const b = random.bytes(12);
    const chars = [...b].map((x) => CODE_ALPHABET[x % CODE_ALPHABET.length]).join('');
    const code = `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
    if (!get('SELECT 1 AS x FROM records WHERE verify_code = ?', code)) return code;
  }
}

// The object that is hashed and stored as the sealed record.
function buildRecord(s, blocks, { customer, signature, typedName, buttonLabel, lastEventHash, recordId, code, signedAt }) {
  const staff = JSON.parse(s.staff_values || '{}');
  const fields = {};
  for (const f of blocks.filter((b) => b.type === 'field')) {
    fields[f.id] = f.filled_by === 'shop' ? f.value : f.filled_by === 'staff' ? (staff[f.id] ?? null) : (customer[f.id] ?? null);
  }
  const marks = all('SELECT clause_id, mark, at FROM signing_marks WHERE signing_id = ?', s.id);
  const order = blocks.filter((b) => b.type === 'clause').map((b) => b.id);
  const clauses = marks.sort((a, b) => order.indexOf(a.clause_id) - order.indexOf(b.clause_id))
    .map((m) => ({ id: m.clause_id, ack: blocks.find((b) => b.id === m.clause_id).ack, mark: m.mark, at: m.at }));
  const name = shopName();
  return {
    format: RECORD_FORMAT, format_version: RECORD_FORMAT_VERSION, record_id: recordId, verify_code: code,
    shop: { name },
    template: { slug: s.template_slug, version: s.version, version_hash: s.version_hash },
    document: shownBlocks(s, blocks, customer), fields, clauses,
    signature, typed_name: typedName, button_label: buttonLabel,
    signer: { name: s.customer_name, phone: s.customer_phone, email: s.customer_email },
    device: { make: s.device_make, model: s.device_model, serial: s.device_serial },
    ticket_number: s.ticket_number, channel: s.channel,
    consent: { version: W.CONSENT.version, text: W.CONSENT.body.replace('{{shop.name}}', name), checkbox: W.CONSENT.checkbox, hash: s.consent_hash, accepted_at: s.consent_at },
    created_at: s.created_at, opened_at: s.opened_at, signed_at: signedAt,
    offline: false, last_event_hash: lastEventHash,
  };
}

// POST /api/sign/:token/complete. Every check runs before anything is written: a refused submit
// writes no event, and counts towards the refused submit limit for that link.
function complete(token, body, client) {
  const th = typeof token === 'string' ? tokenHash(token.slice(0, 64)) : 'none';
  limits.check('sign_submit_refused_token', th);
  const s = live(token);
  let prepared;
  try {
    if (!s.consent_at) throw new AppError('Please agree to sign on screen first.', 409);
    const blocks = blocksOf(s);
    const marked = new Set(all('SELECT clause_id FROM signing_marks WHERE signing_id = ?', s.id).map((m) => m.clause_id));
    blocks.filter((b) => b.type === 'clause').forEach((b, i) => {
      if (b.required && !marked.has(b.id)) throw new AppError(`Point ${i + 1}: ${W.SIGN.clause_not_marked}`);
    });
    const customer = readValues(blocks, body.fields, 'customer', 'customer');
    const sigBlock = blocks.find((b) => b.type === 'signature');
    const typedName = cleanText(body.typed_name, 'Your full name', LIMITS.name, { required: sigBlock.typed_name_required });
    const signature = checkSignature(body.signature);
    if (body.button_label !== W.SIGN.sign_button) throw new AppError('Please reload the page and sign again.');
    prepared = { blocks, customer, typedName, signature };
  } catch (e) {
    if (e instanceof AppError) limits.add('sign_submit_refused_token', th);
    throw e;
  }
  const c = customerWho(client);
  return tx(() => {
    const cur = findSigning(s.id);
    if (!LIVE.includes(cur.status)) throw gone();
    const signedAt = iso();
    const captured = audit.append('signature.captured', { ...c, signing_id: s.id, data: { method: prepared.signature.method, button_label: W.SIGN.sign_button } });
    const recordId = `rec_${random.hex(10)}`;
    const code = newCode();
    const record = buildRecord(cur, prepared.blocks, {
      customer: prepared.customer, signature: prepared.signature, typedName: prepared.typedName,
      buttonLabel: W.SIGN.sign_button, lastEventHash: captured.hash, recordId, code, signedAt,
    });
    const body2 = canonical(record);
    const hash = sha256(body2);
    run('INSERT INTO records (id, signing_id, verify_code, body, hash, sealed_at) VALUES (?, ?, ?, ?, ?, ?)', recordId, s.id, code, body2, hash, signedAt);
    run("UPDATE signings SET status = 'completed', completed_at = ?, record_id = ? WHERE id = ?", signedAt, recordId, s.id);
    audit.append('record.sealed', { ...c, signing_id: s.id, data: { record_id: recordId, record_hash: hash, version_hash: cur.version_hash, verify_code: code } });
    return {
      done: true, record_id: recordId, verify_code: code, record_hash: hash, kiosk: cur.channel === 'kiosk',
      wording: { title: W.SIGN.done_title, body: W.SIGN.done_body, kiosk: W.SIGN.done_kiosk, copy: W.SIGN.copy_soon },
    };
  });
}

module.exports = {
  LIMITS, CHANNELS, SENT_VIA, DEFAULT_LINK_HOURS, tokenHash, createSigning, sendSigning, listSignings, getSigning,
  voidSigning, getRecord, expireDue, openForCustomer, customerEvent, complete, countRequest, live,
};
