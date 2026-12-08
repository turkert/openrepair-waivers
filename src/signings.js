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
const search = require('./search');
const supplier = require('./supplier');
const K = require('./kiosks');
const QR = require('../public/qr');
const PDF = require('./pdf');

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
    voided_at: s.voided_at, void_reason: s.void_reason, kiosk_id: s.kiosk_id ?? null,
  };
}

function findSigning(id) {
  const s = get('SELECT * FROM signings WHERE id = ?', Number(id));
  if (!s) throw new AppError('Signing not found', 404);
  return s;
}

// Leave draft: make the link token and start the clock on it. The token is returned once.
function sendInternal(s, via, who, kiosk = null) {
  const token = random.bytes(16).toString('base64url');
  const sentAt = iso();
  const expires = iso(now() + linkHours() * 3600e3);
  run("UPDATE signings SET token_hash = ?, status = 'sent', sent_at = ?, expires_at = ? WHERE id = ?", tokenHash(token), sentAt, expires, s.id);
  const data = { via, expires_at: expires };
  if (kiosk) { data.kiosk_id = kiosk.id; K.queue(s.id, kiosk.id); }
  audit.append('signing.sent', { who, signing_id: s.id, data });
  return { token, expires_at: expires };
}

const linkOf = (origin, token) => `${origin || ''}/s/${token}`;
// The link as returned to staff and integrations: the address, its expiry and a QR code as SVG.
// The QR code is made here, with no outside service (public/qr.js).
function linkOut(origin, sent) {
  const url = linkOf(origin, sent.token);
  return { token: sent.token, url, expires_at: sent.expires_at, qr_svg: QR.toSvg(url) };
}
// A signing sent to a kiosk tablet: no link is returned, since the tablet gets its own fresh token.
const kioskOut = (k) => ({ id: k.id, name: k.name });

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
  const kiosk = K.activeKiosk(body.kiosk);
  if (kiosk && channel !== 'kiosk') throw new AppError('kiosk can only be given with channel kiosk');
  if (kiosk && body.draft) throw new AppError('A signing sent to a kiosk cannot be a draft');

  return tx(() => {
    const r = run(`INSERT INTO signings (template_id, template_slug, version, version_hash, status, channel, customer_name, customer_phone,
      customer_email, device_make, device_model, device_serial, ticket_number, staff_values, created_by, created_at)
      VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    template.id, template.slug, version.version, version.hash, channel, name, phone, email, make, model, serial, ticket,
    canonical(staff), audit.actorOf(who), iso());
    const id = Number(r.lastInsertRowid);
    search.indexSigning(findSigning(id));
    audit.append('signing.created', { who, signing_id: id, data: { template: template.slug, version: version.version, version_hash: version.hash, channel } });
    if (kiosk) {
      sendInternal(findSigning(id), 'kiosk', who, kiosk);
      return { signing: signingOut(findSigning(id)), link: null, kiosk: kioskOut(kiosk) };
    }
    let link = null;
    if (!body.draft) link = linkOut(origin, sendInternal(findSigning(id), DEFAULT_VIA[channel], who));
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
    return { signing: signingOut(findSigning(id)), link: linkOut(origin, sent) };
  });
}

// Send a signing to a kiosk tablet: a draft leaves draft, and a waiting signing moves to the
// tablet (for example when the customer walked away and comes back, or the tablet was restarted).
// The tablet gets a fresh link token when it picks the signing up, so any older link stops working.
function sendToKiosk(id, body, who) {
  const kiosk = K.activeKiosk(body.kiosk);
  if (!kiosk) throw new AppError('Pick a kiosk tablet');
  return tx(() => {
    let s = findSigning(id);
    if (LIVE.includes(s.status) && s.expires_at <= iso()) { expire(s); s = findSigning(id); }
    if (s.status === 'draft') sendInternal(s, 'kiosk', who, kiosk);
    else if (LIVE.includes(s.status)) {
      K.queue(s.id, kiosk.id);
      audit.append('signing.sent', { who, signing_id: s.id, data: { via: 'kiosk', expires_at: s.expires_at, kiosk_id: kiosk.id, again: true } });
    } else throw new AppError('This signing can no longer be signed', 409);
    return { signing: signingOut(findSigning(id)), kiosk: kioskOut(kiosk) };
  });
}

// For the kiosk pick up (src/kiosks.js): a fresh link token for a waiting signing, or null when it
// can no longer be signed. The expiry stays as it was.
function renewForKiosk(signingId) {
  const s = get('SELECT * FROM signings WHERE id = ?', signingId);
  if (!s || !LIVE.includes(s.status)) return null;
  if (s.expires_at <= iso()) { expire(s); return null; }
  const token = random.bytes(16).toString('base64url');
  run('UPDATE signings SET token_hash = ? WHERE id = ?', tokenHash(token), s.id);
  return { token, expires_at: s.expires_at };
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

// Status words used by the archive screen, on top of the stored statuses.
const STATUS_FILTER = {
  waiting: ['draft', 'sent', 'opened'], signed: ['completed'], void: ['voided'],
  draft: ['draft'], sent: ['sent'], opened: ['opened'], completed: ['completed'], voided: ['voided'], expired: ['expired'],
};
const MAX_PAGE = 200;

function dayStart(value, what) {
  if (value === undefined || value === null || value === '') return null;
  const v = String(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) throw new AppError(`${what} must be a date as YYYY-MM-DD`);
  return `${v}T00:00:00.000Z`;
}
const nextDay = (start) => new Date(Date.parse(start) + 86400e3).toISOString();

// The SQL for one page of the archive. Kept apart so a test can check its query plan.
function listQuery({ q, status, template, from, to, before, limit } = {}) {
  const where = []; const vals = [];
  for (const w of search.queryWords(q)) {
    where.push('id IN (SELECT signing_id FROM signing_search WHERE term >= ? AND term < ?)');
    vals.push(w, `${w}￿`);
  }
  if (status !== undefined && status !== '' && status !== 'all') {
    const list = STATUS_FILTER[status];
    if (!list) throw new AppError('Unknown status');
    where.push(`status IN (${list.map(() => '?').join(', ')})`); vals.push(...list);
  }
  if (template !== undefined && template !== '') {
    const t = /^\d+$/.test(String(template)) ? get('SELECT id FROM templates WHERE id = ?', Number(template)) : get('SELECT id FROM templates WHERE slug = ?', String(template));
    if (!t) throw new AppError('Template not found', 404);
    where.push('template_id = ?'); vals.push(t.id);
  }
  const f = dayStart(from, 'From'); const t = dayStart(to, 'To');
  if (f) { where.push('created_at >= ?'); vals.push(f); }
  if (t) { where.push('created_at < ?'); vals.push(nextDay(t)); }
  if (f && t && f > t) throw new AppError('From is after To');
  if (before !== undefined && before !== '') {
    if (!/^\d+$/.test(String(before))) throw new AppError('before must be a signing id');
    where.push('id < ?'); vals.push(Number(before));
  }
  const n = Math.min(Math.max(Number(limit) || 50, 1), MAX_PAGE);
  const sql = `SELECT * FROM signings ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`;
  return { sql, vals: [...vals, n], n };
}

const templateNames = () => Object.fromEntries(all('SELECT id, name FROM templates').map((t) => [t.id, t.name]));

// GET /api/signings: search and filters, newest first, paged with before (the last id seen).
function listSignings(params = {}) {
  search.backfill();
  expireDue();
  const { sql, vals, n } = listQuery(params);
  const rows = all(sql, ...vals);
  const names = templateNames();
  return {
    signings: rows.map((r) => ({ ...signingOut(r), template_name: names[r.template_id] || r.template_slug })),
    next_before: rows.length === n ? rows[rows.length - 1].id : null,
  };
}

// GET /api/dashboard. dayStart is the start of today where the shop is, sent by the staff app
// (the server does not know the shop's time zone); it must be within the last 36 hours.
function dashboard({ day_start } = {}) {
  search.backfill();
  expireDue();
  const nowMs = now();
  let start;
  if (day_start) {
    const t = Date.parse(String(day_start));
    if (Number.isNaN(t) || t > nowMs || t < nowMs - 36 * 3600e3) throw new AppError('day_start must be the start of today');
    start = new Date(t).toISOString();
  } else start = `${new Date(nowMs).toISOString().slice(0, 10)}T00:00:00.000Z`;
  const weekAgo = new Date(nowMs - 7 * 86400e3).toISOString();
  const count = (sql, ...p) => get(sql, ...p).n;
  const waitingRows = all("SELECT * FROM signings WHERE status IN ('draft', 'sent', 'opened') ORDER BY id DESC LIMIT 10");
  const names = templateNames();
  return {
    signed_today: count("SELECT COUNT(*) AS n FROM signings WHERE completed_at >= ? AND status = 'completed'", start),
    waiting: count("SELECT COUNT(*) AS n FROM signings WHERE status IN ('draft', 'sent', 'opened')"),
    expired_this_week: count("SELECT COUNT(*) AS n FROM signings WHERE status = 'expired' AND expires_at >= ?", weekAgo),
    waiting_list: waitingRows.map((r) => ({ ...signingOut(r), template_name: names[r.template_id] || r.template_slug })),
    day_start: start,
    // The built-in parts supplier panel. Fixed data from src/supplier.js; nothing here is a setting.
    supplier: supplier.placementData(),
  };
}

// Who an actor string names, for staff screens only.
function actorName(actor) {
  if (!actor) return null;
  const [kind, id] = String(actor).split(':');
  if (kind === 'user') return get('SELECT name FROM users WHERE id = ?', Number(id))?.name || 'A former staff member';
  if (kind === 'key') return `API key: ${get('SELECT name FROM api_keys WHERE id = ?', Number(id))?.name || 'removed key'}`;
  if (kind === 'customer') return 'Customer';
  return 'The app';
}

const NOTE_MAX = 2000;

// POST /api/signings/:id/notes. A staff note never changes the signing or its sealed record. The
// note text stays in signing_notes; the audit event holds only its id and hash.
function addNote(id, body, who) {
  const raw = typeof body.text === 'string' ? body.text.normalize('NFC').replace(/\r\n?/g, '\n').trim() : body.text;
  if (raw === undefined || raw === null || raw === '') throw new AppError('Write a note first');
  if (typeof raw !== 'string') throw new AppError('A note must be text');
  if (raw.length > NOTE_MAX) throw new AppError(`A note can be up to ${NOTE_MAX} characters`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(raw)) throw new AppError('A note cannot hold control characters');
  return tx(() => {
    const s = findSigning(id);
    const at = iso();
    const hash = sha256(raw);
    const r = run('INSERT INTO signing_notes (signing_id, body, body_hash, author, at) VALUES (?, ?, ?, ?, ?)', s.id, raw, hash, audit.actorOf(who), at);
    const noteId = Number(r.lastInsertRowid);
    audit.append('note.added', { who, signing_id: s.id, data: { note_id: noteId, note_hash: hash } });
    return { note: { id: noteId, text: raw, hash, at, by: actorName(audit.actorOf(who)) } };
  });
}

function notesOf(signingId) {
  return all('SELECT id, body, body_hash, author, at FROM signing_notes WHERE signing_id = ? ORDER BY id DESC LIMIT 200', signingId)
    .map((n) => ({ id: n.id, text: n.body, hash: n.body_hash, at: n.at, by: actorName(n.author) }));
}

function getSigning(id) {
  let s = findSigning(id);
  if (LIVE.includes(s.status) && s.expires_at <= iso()) { expire(s); s = findSigning(id); }
  const events = audit.list({ signing_id: s.id, limit: 500 }).events.map((e) => ({ seq: e.seq, type: e.type, at: e.at, actor: e.actor, by: actorName(e.actor), data: e.data }));
  const marks = all('SELECT clause_id, mark, at FROM signing_marks WHERE signing_id = ? ORDER BY at, clause_id', s.id);
  const r = s.record_id ? get('SELECT id, verify_code, hash, sealed_at, body FROM records WHERE id = ?', s.record_id) : null;
  const rec = r ? { id: r.id, verify_code: r.verify_code, hash: r.hash, sealed_at: r.sealed_at, signature_method: JSON.parse(r.body).signature?.method || null } : null;
  const t = get('SELECT name FROM templates WHERE id = ?', s.template_id);
  const out = signingOut(s);
  out.template.name = t ? t.name : s.template_slug;
  if (s.kiosk_id) out.kiosk = { id: s.kiosk_id, name: K.kioskNames()[s.kiosk_id] || null };
  return { signing: { ...out, voided_by: s.voided_by ? actorName(s.voided_by) : null }, marks, events, notes: notesOf(s.id), record: rec };
}

function voidSigning(id, body, who) {
  const reason = cleanText(body.reason, 'A reason', LIMITS.reason, { required: true });
  return tx(() => {
    const s = findSigning(id);
    if (s.status === 'voided') throw new AppError('This signing is already void', 409);
    run("UPDATE signings SET status = 'voided', voided_at = ?, voided_by = ?, void_reason = ? WHERE id = ?", iso(), audit.actorOf(who), reason, s.id);
    run('DELETE FROM kiosk_queue WHERE signing_id = ?', s.id);
    audit.append('signing.voided', { who, signing_id: s.id, data: { reason, was: s.status } });
    return { signing: signingOut(findSigning(id)) };
  });
}

function getRecord(id) {
  const r = get('SELECT * FROM records WHERE id = ?', String(id));
  if (!r) throw new AppError('Record not found', 404);
  return { id: r.id, signing_id: r.signing_id, verify_code: r.verify_code, hash: r.hash, sealed_at: r.sealed_at, record: JSON.parse(r.body) };
}

// ---------- PDF copies (MVP item 10). Nothing is stored: each PDF is drawn from the sealed record
// on request, and comes out byte for byte the same each time for the same record and state.

// Every event of one signing, in order, past the 500 rows of one list page.
function eventsOf(signingId) {
  const out = [];
  let after;
  for (;;) {
    const page = audit.list({ signing_id: signingId, after, limit: 500 });
    out.push(...page.events);
    if (page.next_after === null) return out;
    after = page.next_after;
  }
}

function recordRow(id) {
  const r = get('SELECT * FROM records WHERE id = ?', String(id));
  if (!r) throw new AppError('Record not found', 404);
  return r;
}

const pdfFile = (bytes, name) => ({ pdf: bytes, filename: name });

function copyFor(r, s) {
  const voided = s.status === 'voided' ? { at: s.voided_at, reason: s.void_reason } : null;
  return PDF.signedCopy(r, { events: eventsOf(s.id), voided });
}

// GET /api/records/:id/pdf. The download is written to the audit trail.
function recordPdf(id, who) {
  const r = recordRow(id);
  const s = findSigning(r.signing_id);
  const out = copyFor(r, s);
  tx(() => audit.append('copy.downloaded', { who, signing_id: s.id, data: { record_id: r.id, file: 'signed_copy', by: 'staff' } }));
  return pdfFile(out.bytes, `signed-copy-${r.verify_code}.pdf`);
}

// GET /api/records/:id/audit.pdf. Every event of the signing so far, with the chain check result
// at this moment. The download itself is written after the report is made.
function auditPdf(id, who) {
  const r = recordRow(id);
  const s = findSigning(r.signing_id);
  const events = eventsOf(s.id);
  const names = Object.fromEntries([...new Set(events.map((e) => e.actor))].map((a) => [a, actorName(a)]));
  let chain;
  try { chain = audit.verify(); } catch { chain = { ok: false, first_bad: null }; }
  const out = PDF.auditReport(r, events, { made: { at: iso(), chain }, shopName: shopName(), names });
  tx(() => audit.append('copy.downloaded', { who, signing_id: s.id, data: { record_id: r.id, file: 'audit_report', by: 'staff', report_hash: out.report_hash } }));
  return pdfFile(out.bytes, `audit-report-${r.verify_code}.pdf`);
}

// GET /api/sign/:token/pdf. The customer's own copy, from the same link, until the link's expiry
// time. Not on a shop tablet: the next customer must not be able to open it there.
function customerPdf(token, client) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw gone();
  const s = get('SELECT * FROM signings WHERE token_hash = ?', tokenHash(token));
  if (!s || s.status !== 'completed' || !s.record_id || !s.expires_at || s.expires_at <= iso()) throw gone();
  if (s.channel === 'kiosk') throw new AppError(W.SIGN.copy_kiosk, 403);
  const r = recordRow(s.record_id);
  const out = copyFor(r, s);
  tx(() => audit.append('copy.downloaded', { ...customerWho(client), signing_id: s.id, data: { record_id: r.id, file: 'signed_copy', by: 'customer' } }));
  return pdfFile(out.bytes, `signed-copy-${r.verify_code}.pdf`);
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
      wording: {
        title: W.SIGN.done_title, body: W.SIGN.done_body, kiosk: W.SIGN.done_kiosk,
        copy: cur.channel === 'kiosk' ? W.SIGN.copy_kiosk : W.SIGN.copy_note, copy_kiosk: W.SIGN.copy_kiosk, download: W.SIGN.download_button, verify: W.SIGN.verify_link,
      },
      copy_until: cur.channel === 'kiosk' ? null : cur.expires_at,
    };
  });
}

module.exports = {
  LIMITS, CHANNELS, SENT_VIA, DEFAULT_LINK_HOURS, NOTE_MAX, tokenHash, createSigning, sendSigning, sendToKiosk, renewForKiosk,
  listSignings, listQuery, getSigning,
  dashboard, addNote,
  voidSigning, getRecord, copyFor, recordPdf, auditPdf, customerPdf, eventsOf, expireDue, openForCustomer, customerEvent, complete, countRequest, live,
};
