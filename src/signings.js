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
const CN = require('./connectors');
const COND = require('./condition');
const VAL = require('./validity');
const CONDITIONS = require('./conditions');
const SIGNERS = require('./signers');

const RECORD_FORMAT = 'openrepair-waivers-record';
const RECORD_FORMAT_VERSION = 1;
const DEFAULT_LINK_HOURS = 48;
const CHANNELS = ['link', 'qr', 'kiosk'];
// How a signing left draft. 'email' is the email connector (MVP item 13), 'sms' the text message
// connector (phase 4).
const SENT_VIA = ['link_copied', 'qr_shown', 'kiosk', 'email', 'sms'];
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

// Values for the fields filled by filledBy, read in block order with the template's conditions
// applied (phase 4): a field hidden by its show_if is never required, and a value sent for it is
// dropped, so it is stored as null. known: values already set by others (staff values, when the
// customer signs).
function readValues(blocks, input, filledBy, who, known = {}) {
  const fields = blocks.filter((b) => b.type === 'field' && b.filled_by === filledBy);
  const given = input === undefined || input === null ? {} : input;
  if (typeof given !== 'object' || Array.isArray(given)) throw new AppError('fields must be an object of field id and value');
  for (const k of Object.keys(given)) {
    if (!fields.some((f) => f.id === k)) throw new AppError(`"${k}" is not a field ${filledBy === 'staff' ? 'staff fill in' : 'you fill in'} on this template`);
  }
  const out = {};
  CONDITIONS.visibility(blocks, (f) => {
    if (f.filled_by === filledBy) { out[f.id] = fieldValue(f, given[f.id], who); return out[f.id]; }
    if (f.filled_by === 'shop') return f.value;
    return known[f.id] ?? null;
  });
  for (const f of fields) if (!(f.id in out)) out[f.id] = null;
  return out;
}

// A point the customer can mark: a clause with a tick box or initials that staff answers have not
// hidden. One that depends on a customer answer can be marked; the record keeps it only if shown.
function markable(s, blocks, id) {
  const i = blocks.findIndex((b) => b.type === 'clause' && b.id === id);
  const clause = blocks[i];
  if (!clause || clause.ack === 'none') throw new AppError('Unknown point');
  if (clause.show_if) {
    const staff = JSON.parse(s.staff_values || '{}');
    const flags = CONDITIONS.staffVisibility(blocks, (f) => (f.filled_by === 'shop' ? f.value : (staff[f.id] ?? null)));
    if (flags[i] === false) throw new AppError('Unknown point');
  }
  return clause;
}

// Which blocks a signing shows, once every value is known (phase 4). One true or false per block.
function shownFlags(s, blocks, customer) {
  const staff = JSON.parse(s.staff_values || '{}');
  return CONDITIONS.visibility(blocks, (f) => (f.filled_by === 'shop' ? f.value : f.filled_by === 'staff' ? (staff[f.id] ?? null) : (customer[f.id] ?? null)));
}

// The sign page wording for a signing: the language of the template version it signs (phase 4,
// 2026-12-20). A language without wording in src/sign-languages.js gets English.
function wordsOf(s) {
  const v = get('SELECT language FROM template_versions WHERE template_id = ? AND version = ?', s.template_id, s.version);
  return W.wordingFor(v && v.language);
}

const fillIn = (text, values) => Object.entries(values).reduce((t, [k, v]) => t.split(`{{${k}}}`).join(String(v)), text);

// Fill every placeholder. customer is the customer's field values, or null before they sign, in
// which case a customer field shows its label in square brackets.
function filler(s, blocks, customer) {
  const none = wordsOf(s).SIGN.empty_value;
  const valueText = (v) => (v === null || v === undefined || v === '' ? none : String(v));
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
//
// Conditions (phase 4): when the customer's answers are known (customer given), hidden blocks are
// left out. Before that, blocks hidden by staff answers are left out, and blocks that depend on a
// customer answer keep their show_if, so the sign page shows or hides them as the customer answers.
// A template without conditions gives exactly the same blocks as before.
function shownBlocks(s, blocks, customer) {
  const fill = filler(s, blocks, customer);
  const staff = JSON.parse(s.staff_values || '{}');
  const flags = !CONDITIONS.hasConditions(blocks) ? blocks.map(() => true)
    : customer ? shownFlags(s, blocks, customer)
      : CONDITIONS.staffVisibility(blocks, (f) => (f.filled_by === 'shop' ? f.value : (staff[f.id] ?? null)));
  const out = blocks.map((b, i) => {
    if (flags[i] === false) return null;
    const shown = shown1(b);
    return flags[i] === 'customer' && shown ? { ...shown, show_if: b.show_if } : shown;
  });
  return out.filter((b) => b !== null);

  function shown1(b) {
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
  }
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
    other_signers: SIGNERS.forStaff(s),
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
  CN.emit('signing.sent', { signing: findSigning(s.id), extra: { via } });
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
  const condition = COND.clean(body.condition);
  const cosigners = SIGNERS.clean(body.other_signers);
  if (body.draft !== undefined && typeof body.draft !== 'boolean') throw new AppError('draft must be true or false');
  const kiosk = K.activeKiosk(body.kiosk);
  if (kiosk && channel !== 'kiosk') throw new AppError('kiosk can only be given with channel kiosk');
  if (kiosk && body.draft) throw new AppError('A signing sent to a kiosk cannot be a draft');

  return tx(() => {
    const r = run(`INSERT INTO signings (template_id, template_slug, version, version_hash, status, channel, customer_name, customer_phone,
      customer_email, device_make, device_model, device_serial, ticket_number, staff_values, created_by, created_at, condition, email_key, phone_key, cosigners)
      VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    template.id, template.slug, version.version, version.hash, channel, name, phone, email, make, model, serial, ticket,
    canonical(staff), audit.actorOf(who), iso(), condition ? canonical(condition) : null, VAL.emailKey(email), VAL.phoneKey(phone),
    cosigners ? canonical(cosigners) : null);
    const id = Number(r.lastInsertRowid);
    search.indexSigning(findSigning(id));
    // Roles only, never names, and only when there are other signers, so other events keep their shape.
    audit.append('signing.created', { who, signing_id: id, data: { template: template.slug, version: version.version, version_hash: version.hash, channel, ...(cosigners ? { other_signers: cosigners.map((x) => x.role) } : {}) } });
    if (condition) conditionEvent(findSigning(id), condition, who);
    CN.emit('signing.created', { signing: findSigning(id) });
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
    if (r.changes) {
      audit.append('signing.expired', { signing_id: s.id, data: { expires_at: s.expires_at } });
      CN.emit('signing.expired', { signing: findSigning(s.id) });
    }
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
    running_out_soon: VAL.soonCount(nowMs),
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
  const rec = r ? { id: r.id, verify_code: r.verify_code, hash: r.hash, sealed_at: r.sealed_at, signature_method: JSON.parse(r.body).signature?.method || null, offline: !!JSON.parse(r.body).offline } : null;
  const t = get('SELECT name FROM templates WHERE id = ?', s.template_id);
  const out = signingOut(s);
  out.template.name = t ? t.name : s.template_slug;
  if (s.kiosk_id) out.kiosk = { id: s.kiosk_id, name: K.kioskNames()[s.kiosk_id] || null };
  const deliveries = all('SELECT id, kind, event, state, tries, last_error, created_at, done_at FROM outbox WHERE signing_id = ? AND kind IN (\'email\', \'pos\') ORDER BY id', s.id);
  out.condition = COND.forStaff(s);
  out.validity = VAL.forSigning(s);
  return { signing: { ...out, voided_by: s.voided_by ? actorName(s.voided_by) : null }, marks, events, notes: notesOf(s.id), record: rec, deliveries };
}

function voidSigning(id, body, who) {
  const reason = cleanText(body.reason, 'A reason', LIMITS.reason, { required: true });
  return tx(() => {
    const s = findSigning(id);
    if (s.status === 'voided') throw new AppError('This signing is already void', 409);
    run("UPDATE signings SET status = 'voided', voided_at = ?, voided_by = ?, void_reason = ? WHERE id = ?", iso(), audit.actorOf(who), reason, s.id);
    run('DELETE FROM kiosk_queue WHERE signing_id = ?', s.id);
    audit.append('signing.voided', { who, signing_id: s.id, data: { reason, was: s.status } });
    CN.emit('signing.voided', { signing: findSigning(id) });
    return { signing: signingOut(findSigning(id)) };
  });
}

function getRecord(id) {
  const r = get('SELECT * FROM records WHERE id = ?', String(id));
  if (!r) throw new AppError('Record not found', 404);
  return { id: r.id, signing_id: r.signing_id, verify_code: r.verify_code, hash: r.hash, sealed_at: r.sealed_at, record: JSON.parse(r.body) };
}

// ---------- device condition (phase 4): staff side. See src/condition.js.

function conditionEvent(s, c, who) {
  const data = c
    ? { power_on: c.power_on, damage: c.damage.map((d) => d.area), untested: c.untested.length, notes: !!c.notes, condition_hash: COND.versionHash(s) }
    : { cleared: true, condition_hash: COND.versionHash(s) };
  audit.append('condition.recorded', { who, signing_id: s.id, data });
}

// PUT /api/signings/:id/condition. { condition: {...} } sets it, { condition: null } clears it.
function setCondition(id, body, who) {
  if (!body || !('condition' in body)) throw new AppError('Send condition, or condition null to clear it');
  const c = COND.clean(body.condition);
  return tx(() => {
    const s = findSigning(id);
    COND.assertEditable(s);
    run('UPDATE signings SET condition = ? WHERE id = ?', c ? canonical(c) : null, s.id);
    const cur = findSigning(s.id);
    conditionEvent(cur, c, who);
    return { condition: COND.forStaff(cur) };
  });
}

function addConditionPhoto(id, bytes, who) {
  return tx(() => {
    const s = findSigning(id);
    const p = COND.addPhoto(s, bytes, audit.actorOf(who));
    audit.append('photo.added', { who, signing_id: s.id, data: { photo_id: p.id, sha256: p.sha256, bytes: p.bytes } });
    return { photo: p, condition: COND.forStaff(findSigning(s.id)) };
  });
}

function removeConditionPhoto(id, photoId, who) {
  return tx(() => {
    const s = findSigning(id);
    const p = COND.removePhoto(s, photoId);
    audit.append('photo.removed', { who, signing_id: s.id, data: { photo_id: p.id, sha256: p.sha256 } });
    return { condition: COND.forStaff(findSigning(s.id)) };
  });
}

const staffPhoto = (id, photoId) => COND.photoFile(COND.findPhoto(findSigning(id).id, photoId));

// GET /api/sign/:token/photos/:photo: the customer sees the photos once they agreed to sign on screen.
function customerPhoto(token, photoId) {
  const s = live(token);
  if (!s.consent_at) throw new AppError('Photo not found', 404);
  return COND.photoFile(COND.findPhoto(s.id, photoId));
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

// fonts: see src/pdf.js signedCopy. The default picks the bundled font only when a letter needs it.
function copyFor(r, s, { fonts } = {}) {
  const voided = s.status === 'voided' ? { at: s.voided_at, reason: s.void_reason } : null;
  return PDF.signedCopy(r, { events: eventsOf(s.id), voided, fonts });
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

// The audit report of one record with a chain result worked out once by the caller, for the bulk
// archive (phase 4), which would otherwise walk the whole chain once per record.
function auditReportFor(r, s, chain, at = iso()) {
  const events = eventsOf(s.id);
  const names = Object.fromEntries([...new Set(events.map((e) => e.actor))].map((a) => [a, actorName(a)]));
  return PDF.auditReport(r, events, { made: { at, chain }, shopName: shopName(), names });
}

// GET /api/sign/:token/pdf. The customer's own copy, from the same link, until the link's expiry
// time. Not on a shop tablet: the next customer must not be able to open it there.
function customerPdf(token, client) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw gone();
  const s = get('SELECT * FROM signings WHERE token_hash = ?', tokenHash(token));
  if (!s || s.status !== 'completed' || !s.record_id || !s.expires_at || s.expires_at <= iso()) throw gone(s);
  if (s.channel === 'kiosk') throw new AppError(wordsOf(s).SIGN.copy_kiosk, 403);
  const r = recordRow(s.record_id);
  const out = copyFor(r, s);
  tx(() => audit.append('copy.downloaded', { ...customerWho(client), signing_id: s.id, data: { record_id: r.id, file: 'signed_copy', by: 'customer' } }));
  return pdfFile(out.bytes, `signed-copy-${r.verify_code}.pdf`);
}

// ---------- customer side (public, by token)

// s: the signing behind the link when there is one, so the message is in its language.
function gone(s = null) {
  const L = s ? wordsOf(s) : W;
  return new AppError(L.SIGN.expired.replace('{{shop.name}}', shopName()), 410);
}

// The signing behind a token, if it can still be signed. Unknown, used, void and expired links
// all get the same answer, so the page tells nobody which tokens exist.
function live(token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw gone();
  const s = get('SELECT * FROM signings WHERE token_hash = ?', tokenHash(token));
  if (!s || !LIVE.includes(s.status)) throw gone(s);
  if (s.expires_at <= iso()) { expire(s); throw gone(s); }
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
  const L = wordsOf(s);
  const out = {
    stage: s.consent_at ? 'document' : 'consent', visit, shop_name: name, kiosk: s.channel === 'kiosk', language: L.code,
    footer: (s.ticket_number ? L.SIGN.footer : L.SIGN.footer_no_ticket).replace('{{shop.name}}', name).replace('{{ticket.number}}', s.ticket_number || ''),
    consent: { ...L.CONSENT, body: L.CONSENT.body.replace('{{shop.name}}', name), hash: L.consentHash() },
    wording: L.SIGN, allow_typed: allowTyped(), typed_confirm_hash: L.typedConfirmHash(),
  };
  if (s.consent_at) {
    out.document = { title: t.name, version: s.version, version_hash: s.version_hash, blocks: shownBlocks(s, blocks, null) };
    out.marks = Object.fromEntries(all('SELECT clause_id, mark FROM signing_marks WHERE signing_id = ?', s.id).map((m) => [m.clause_id, m.mark]));
    const cond = COND.section(s, null, L);
    if (cond) {
      const ids = COND.photosOf(s.id).map((p) => p.id);
      out.condition = { ...cond, title: L.CONDITION.title, intro: L.CONDITION.intro, wording: L.CONDITION, hash: COND.versionHash(s), photos: cond.photos.map((p, i) => ({ ...p, id: ids[i] })) };
    }
    const others = SIGNERS.forSignPage(s, L);
    if (others) out.other_signers = others;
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
    if (!s.opened_at) CN.emit('signing.opened', { signing: findSigning(s.id) });
    if (s.consent_at) audit.append('document.shown', { ...c, signing_id: s.id, data: { version_hash: s.version_hash } });
    else { const L = wordsOf(s); audit.append('consent.shown', { ...c, signing_id: s.id, data: { consent_hash: L.consentHash(), consent_version: L.CONSENT.version } }); }
    return view(findSigning(s.id), v);
  });
}

// POST /api/sign/:token/events: consent accepted or declined, and clause marks.
function customerEvent(token, body, client) {
  const s0 = live(token);
  const c = customerWho(client);
  return tx(() => {
    const s = findSigning(s0.id);
    const L = wordsOf(s);
    switch (body.type) {
      case 'consent.accepted': {
        if (body.agree !== true) throw new AppError(L.SIGN.agree_missing);
        if (s.consent_at) return view(s, s.visit_id);
        const hash = L.consentHash();
        run('UPDATE signings SET consent_at = ?, consent_hash = ? WHERE id = ?', iso(), hash, s.id);
        audit.append('consent.accepted', { ...c, signing_id: s.id, data: { consent_hash: hash, consent_version: L.CONSENT.version } });
        audit.append('document.shown', { ...c, signing_id: s.id, data: { version_hash: s.version_hash } });
        return view(findSigning(s.id), s.visit_id);
      }
      case 'consent.declined': {
        // Declining does not close the link: the customer can still change their mind.
        if (s.consent_at) throw new AppError('You have already agreed to sign on screen. Ask a member of staff if you would rather sign on paper.', 409);
        audit.append('consent.declined', { ...c, signing_id: s.id, data: { consent_hash: L.consentHash() } });
        return { declined: true, message: L.CONSENT.declined };
      }
      case 'clause.marked': {
        if (!s.consent_at) throw new AppError('Please agree to sign on screen first.', 409);
        const clause = markable(s, blocksOf(s), body.clause);
        let mark = 'ticked';
        if (clause.ack === 'initials') {
          mark = cleanText(body.initials, L.SIGN.initials_label, LIMITS.initials, { required: true });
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

// L: the sign page wording of the signing (src/sign-wording.js wordingFor).
function checkSignature(sig, L = W) {
  if (!sig || typeof sig !== 'object' || Array.isArray(sig)) throw new AppError(L.SIGN.empty_pad);
  if (sig.method === 'drawn') {
    const { width, height, strokes } = sig;
    if (!isInt(width, LIMITS.pad_min_width, LIMITS.pad_max) || !isInt(height, LIMITS.pad_min_height, LIMITS.pad_max)) throw new AppError('The signature box is too small. Turn the device or use a bigger screen.');
    if (!Array.isArray(strokes) || !strokes.length) throw new AppError(L.SIGN.empty_pad);
    if (strokes.length > LIMITS.strokes) throw new AppError('The signature has too many lines. Press Clear and sign again.');
    let points = 0;
    const clean = strokes.map((st) => {
      if (!Array.isArray(st) || !st.length) throw new AppError(L.SIGN.empty_pad);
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
    if (sig.confirm_label !== L.SIGN.typed_confirm) throw new AppError(L.SIGN.reload);
    return { method: 'typed', text, confirm_label: L.SIGN.typed_confirm, confirm_hash: L.typedConfirmHash() };
  }
  throw new AppError(L.SIGN.empty_pad);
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
function buildRecord(s, blocks, { customer, signature, typedName, buttonLabel, lastEventHash, recordId, code, signedAt, offline = null, condition = null, cosigners = null, words = W }) {
  const staff = JSON.parse(s.staff_values || '{}');
  const conditional = CONDITIONS.hasConditions(blocks);
  const flags = conditional ? shownFlags(s, blocks, customer) : blocks.map(() => true);
  const hiddenIds = new Set(blocks.filter((b, i) => !flags[i] && b.id).map((b) => b.id));
  const fields = {};
  for (const f of blocks.filter((b) => b.type === 'field')) {
    fields[f.id] = hiddenIds.has(f.id) ? null : f.filled_by === 'shop' ? f.value : f.filled_by === 'staff' ? (staff[f.id] ?? null) : (customer[f.id] ?? null);
  }
  // A point the customer marked and that a later answer hid stays out of the record.
  const marks = all('SELECT clause_id, mark, at FROM signing_marks WHERE signing_id = ?', s.id).filter((m) => !hiddenIds.has(m.clause_id));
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
    consent: { version: words.CONSENT.version, text: words.CONSENT.body.replace('{{shop.name}}', name), checkbox: words.CONSENT.checkbox, hash: s.consent_hash, accepted_at: s.consent_at },
    // Only when the sign page was not in English (phase 4), so English records keep their exact shape.
    ...(words.code && words.code !== 'en' ? { language: words.code } : {}),
    created_at: s.created_at, opened_at: s.opened_at, signed_at: signedAt,
    offline: !!offline, last_event_hash: lastEventHash,
    // Only on a record signed offline on a kiosk tablet, so online records keep their exact shape.
    ...(offline ? { offline_details: offline } : {}),
    // Only when staff recorded the device condition, so other records keep their exact shape.
    ...(condition ? { condition } : {}),
    // Only when other people signed too (phase 4), so other records keep their exact shape.
    ...(cosigners ? { other_signers: SIGNERS.recordPart(cosigners, signedAt, words) } : {}),
    // Only for a template with conditions: the block numbers (from 1) left out for this signing.
    ...(conditional ? { hidden_blocks: flags.map((f, i) => (f ? null : i + 1)).filter((n) => n !== null) } : {}),
  };
}

// Every check of a submit, before anything is written. Throws an AppError when the submit cannot be
// accepted. marked: the clause ids marked so far (online from signing_marks, offline from the sync).
function prepareSubmit(s, body, marked) {
  if (!s.consent_at) throw new AppError('Please agree to sign on screen first.', 409);
  const L = wordsOf(s);
  const blocks = blocksOf(s);
  const customer = readValues(blocks, body.fields, 'customer', 'customer', JSON.parse(s.staff_values || '{}'));
  // Only the points shown to this customer count, numbered as the sign page numbers them.
  const flags = shownFlags(s, blocks, customer);
  blocks.filter((b, i) => b.type === 'clause' && flags[i]).forEach((b, i) => {
    if (b.required && !marked.has(b.id)) throw new AppError(`${fillIn(L.SIGN.point, { n: i + 1 })}: ${L.SIGN.clause_not_marked}`);
  });
  const sigBlock = blocks.find((b) => b.type === 'signature');
  const typedName = cleanText(body.typed_name, 'Your full name', LIMITS.name, { required: sigBlock.typed_name_required });
  const signature = checkSignature(body.signature, L);
  if (body.button_label !== L.SIGN.sign_button) throw new AppError(L.SIGN.reload);
  let condition = null;
  if (COND.has(s)) {
    if (body.condition_hash !== COND.versionHash(s)) throw new AppError(L.CONDITION.changed, 409);
    if (body.condition_ack !== true) throw new AppError(L.CONDITION.ack_missing);
    condition = COND.section(s, null, L);
  } else if (body.condition_ack !== undefined || body.condition_hash !== undefined) {
    throw new AppError(L.CONDITION.changed, 409);
  }
  const cosigners = SIGNERS.check(s, body, (sig) => checkSignature(sig, L), L);
  return { blocks, customer, typedName, signature, condition, cosigners, words: L };
}

// Seal the record. Runs inside the caller's transaction. offline: details of a kiosk sync.
function seal(cur, prepared, c, { origin, offline = null } = {}) {
  const signedAt = iso();
  const captured = audit.append('signature.captured', { ...c, signing_id: cur.id, data: { method: prepared.signature.method, button_label: prepared.words.SIGN.sign_button, ...(offline ? { offline: true } : {}), ...(prepared.condition ? { condition_acknowledged: true } : {}), ...(prepared.cosigners ? { other_signers: prepared.cosigners.map((x) => ({ role: x.role, method: x.signature.method })) } : {}) } });
  const recordId = `rec_${random.hex(10)}`;
  const code = newCode();
  const record = buildRecord(cur, prepared.blocks, {
    customer: prepared.customer, signature: prepared.signature, typedName: prepared.typedName,
    buttonLabel: prepared.words.SIGN.sign_button, lastEventHash: captured.hash, recordId, code, signedAt, offline, condition: prepared.condition, cosigners: prepared.cosigners, words: prepared.words,
  });
  const body2 = canonical(record);
  const hash = sha256(body2);
  run('INSERT INTO records (id, signing_id, verify_code, body, hash, sealed_at) VALUES (?, ?, ?, ?, ?, ?)', recordId, cur.id, code, body2, hash, signedAt);
  run("UPDATE signings SET status = 'completed', completed_at = ?, record_id = ? WHERE id = ?", signedAt, recordId, cur.id);
  audit.append('record.sealed', { ...c, signing_id: cur.id, data: { record_id: recordId, record_hash: hash, version_hash: cur.version_hash, verify_code: code } });
  const done = findSigning(cur.id);
  CN.emit('signing.completed', { signing: done, extra: { record: { id: recordId, verify_code: code, record_hash: hash } } });
  CN.afterSeal(done, { id: recordId, verify_code: code, hash }, origin);
  return { recordId, code, hash };
}

// POST /api/sign/:token/complete. Every check runs before anything is written: a refused submit
// writes no event, and counts towards the refused submit limit for that link.
function complete(token, body, client, origin) {
  const th = typeof token === 'string' ? tokenHash(token.slice(0, 64)) : 'none';
  limits.check('sign_submit_refused_token', th);
  const s = live(token);
  let prepared;
  try {
    const marked = new Set(all('SELECT clause_id FROM signing_marks WHERE signing_id = ?', s.id).map((m) => m.clause_id));
    prepared = prepareSubmit(s, body, marked);
  } catch (e) {
    if (e instanceof AppError) limits.add('sign_submit_refused_token', th);
    throw e;
  }
  const c = customerWho(client);
  return tx(() => {
    const cur = findSigning(s.id);
    if (!LIVE.includes(cur.status)) throw gone(cur);
    const { recordId, code, hash } = seal(cur, prepared, c, { origin });
    return doneOut(cur, { recordId, code, hash });
  });
}

function doneOut(cur, { recordId, code, hash }) {
  const L = wordsOf(cur);
  return {
    done: true, record_id: recordId, verify_code: code, record_hash: hash, kiosk: cur.channel === 'kiosk',
    wording: {
      title: L.SIGN.done_title, body: L.SIGN.done_body, kiosk: L.SIGN.done_kiosk,
      copy: cur.channel === 'kiosk' ? L.SIGN.copy_kiosk : L.SIGN.copy_note, copy_kiosk: L.SIGN.copy_kiosk, download: L.SIGN.download_button, verify: L.SIGN.verify_link,
    },
    copy_until: cur.channel === 'kiosk' ? null : cur.expires_at,
  };
}

// ---------- offline signing on a kiosk tablet (MVP item 12)
//
// When the connection drops while a customer signs on a kiosk tablet, the sign page keeps going on
// the tablet: consent, clause marks and the signature are kept in the tablet's storage with the
// tablet's own clock times, and sent here in one sync when the connection is back. The server then
// writes the steps it missed, seals the record with offline: true, the tablet times and its own
// receive time, and writes offline.synced. A sync is accepted once: the same sync id again gets the
// same answer. A sync whose document fingerprint does not match the signing is not dropped: it is
// held for staff to review (offline_held). Only a link that was open on that tablet can be synced,
// and it must still be live: an expired or void signing is held too.
const SYNC_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const deviceTime = (v, what) => {
  if (typeof v !== 'string' || v.length > 40 || Number.isNaN(Date.parse(v))) throw new AppError(`${what} must be a time`);
  return new Date(v).toISOString();
};

function hold(signingId, syncId, body, reason) {
  run('INSERT OR IGNORE INTO offline_held (signing_id, sync_id, body, reason, received_at) VALUES (?, ?, ?, ?, ?)', signingId, syncId, JSON.stringify(body).slice(0, 200000), reason, iso());
  return { held: true, message: 'Kept for staff to review.' };
}

function syncOffline(token, body, client, origin) {
  const syncId = body && body.sync_id;
  if (typeof syncId !== 'string' || !SYNC_ID_RE.test(syncId)) throw new AppError('sync_id is missing');
  limits.hit('kiosk_sync_token', typeof token === 'string' ? tokenHash(token.slice(0, 64)) : 'none');
  // Replay: the same sync again gets the same answer.
  const already = get('SELECT * FROM signings WHERE offline_sync_id = ?', syncId);
  if (already && already.record_id) {
    const r = get('SELECT * FROM records WHERE id = ?', already.record_id);
    return { ...doneOut(already, { recordId: r.id, code: r.verify_code, hash: r.hash }), replay: true };
  }
  if (get('SELECT 1 AS x FROM offline_held WHERE sync_id = ?', syncId)) return { held: true, message: 'Kept for staff to review.', replay: true };
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw gone();
  const s0 = get('SELECT * FROM signings WHERE token_hash = ?', tokenHash(token));
  if (!s0) throw gone();
  if (s0.channel !== 'kiosk') throw new AppError('Only a kiosk tablet can sync a signing', 403);
  const c = customerWho(client);
  return tx(() => {
    const s = findSigning(s0.id);
    if (body.version_hash !== s.version_hash) return hold(s.id, syncId, body, 'The document on the tablet does not match this signing');
    if (!LIVE.includes(s.status)) return hold(s.id, syncId, body, `The signing was ${s.status} when the tablet synced`);
    if (s.expires_at <= iso()) return hold(s.id, syncId, body, 'The link had expired when the tablet synced');
    const consentAt = s.consent_at ? null : deviceTime(body.consent_at, 'consent_at');
    const signedAtDevice = deviceTime(body.signed_at, 'signed_at');
    const blocks = blocksOf(s);
    const L = wordsOf(s);
    const marks = Array.isArray(body.marks) ? body.marks.slice(0, 200) : [];
    const have = new Set(all('SELECT clause_id FROM signing_marks WHERE signing_id = ?', s.id).map((m) => m.clause_id));
    const newMarks = [];
    for (const m of marks) {
      const clause = markable(s, blocks, m.clause);
      if (have.has(clause.id)) continue;
      let mark = 'ticked';
      if (clause.ack === 'initials') {
        mark = cleanText(m.initials, L.SIGN.initials_label, LIMITS.initials, { required: true });
        if (!/^[\p{L}][\p{L}\p{M}. '-]*$/u.test(mark)) throw new AppError('Initials can only hold letters');
      }
      newMarks.push({ clause, mark, at: deviceTime(m.at, 'mark time') });
      have.add(clause.id);
    }
    // Check the submit as if it were online, before anything is written.
    const cur0 = consentAt ? { ...s, consent_at: consentAt, consent_hash: L.consentHash() } : s;
    const prepared = prepareSubmit(cur0, body, have);
    if (consentAt) {
      run('UPDATE signings SET consent_at = ?, consent_hash = ? WHERE id = ?', consentAt, L.consentHash(), s.id);
      audit.append('consent.accepted', { ...c, signing_id: s.id, data: { consent_hash: L.consentHash(), consent_version: L.CONSENT.version, offline: true, at_device: consentAt } });
      audit.append('document.shown', { ...c, signing_id: s.id, data: { version_hash: s.version_hash, offline: true } });
    }
    for (const m of newMarks) {
      run('INSERT INTO signing_marks (signing_id, clause_id, mark, at) VALUES (?, ?, ?, ?)', s.id, m.clause.id, m.mark, m.at);
      audit.append('clause.marked', { ...c, signing_id: s.id, data: { clause: m.clause.id, ack: m.clause.ack, offline: true, at_device: m.at } });
    }
    run('UPDATE signings SET offline_sync_id = ? WHERE id = ?', syncId, s.id);
    const receivedAt = iso();
    const offline = { sync_id: syncId, signed_at_device: signedAtDevice, consent_at_device: consentAt, received_at: receivedAt };
    const cur = findSigning(s.id);
    const out = seal(cur, prepared, c, { origin, offline });
    audit.append('offline.synced', { ...c, signing_id: s.id, data: { record_id: out.recordId, sync_id: syncId, signed_at_device: signedAtDevice, received_at: receivedAt, marks: newMarks.length } });
    return doneOut(cur, out);
  });
}

// Held syncs, for staff. Each one is kept as it came in, so nothing signed offline is lost.
function heldSyncs() {
  return all('SELECT id, signing_id, sync_id, reason, received_at FROM offline_held ORDER BY id DESC LIMIT 200');
}

// ---------- the signing link by email (MVP item 13). The link is made here and sent right away,
// never stored: only its hash is kept, as for every link. If the email fails, staff still get the
// link to copy.
// A fresh link for a waiting signing, made inside one transaction: a draft leaves draft, a sent or
// opened signing gets a new token and the older link stops working. need(s) checks the signing
// first and throws if it cannot be sent this way.
function freshLink(id, via, who, origin, need) {
  return tx(() => {
    let s = findSigning(id);
    need(s);
    if (LIVE.includes(s.status) && s.expires_at <= iso()) { expire(s); s = findSigning(id); }
    let sent;
    if (s.status === 'draft') sent = sendInternal(s, via, who);
    else if (LIVE.includes(s.status)) {
      const token = random.bytes(16).toString('base64url');
      run('UPDATE signings SET token_hash = ? WHERE id = ?', tokenHash(token), s.id);
      audit.append('signing.sent', { who, signing_id: s.id, data: { via, expires_at: s.expires_at, again: true } });
      sent = { token, expires_at: s.expires_at };
    } else throw new AppError('This signing can no longer be signed', 409);
    return { s: findSigning(id), link: linkOut(origin, sent) };
  });
}

async function emailLink(id, who, origin, fetchImpl = globalThis.fetch) {
  const S = require('./settings');
  if (!S.emailReady()) throw new AppError('Email is not set up. Add your email provider in Settings, Email.', 409);
  const made = freshLink(id, 'email', who, origin, (s) => {
    if (!s.customer_email) throw new AppError('Add the customer email to this signing first', 409);
  });
  const shop = shopName();
  const t = get('SELECT name FROM templates WHERE id = ?', made.s.template_id);
  const from = settingGet('email_from');
  const reply = settingGet('email_reply_to');
  const text = `Hello ${made.s.customer_name},\n\n${shop} asks you to read and sign "${t.name}"${made.s.ticket_number ? ` for ticket ${made.s.ticket_number}` : ''}.\n\nOpen this private link to sign: ${made.link.url}\n\nThe link works once and expires on ${new Date(made.link.expires_at).toUTCString()}.\n\n${shop}`;
  const url = (typeof process !== 'undefined' && process.env && process.env.RESEND_API_URL) || 'https://api.resend.com/emails';
  let email;
  try {
    const r = await fetchImpl(url, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10e3),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${S.secret('resend_api_key')}` },
      body: JSON.stringify({ from, to: [made.s.customer_email], subject: `Please sign: ${t.name} from ${shop}`, text, ...(reply ? { reply_to: reply } : {}) }),
    });
    await r.text().catch(() => '');
    email = r.ok ? { sent: true } : { sent: false, error: r.status === 401 || r.status === 403 ? 'The email provider refused the key. Check it in Settings, Email.' : `The email provider answered ${r.status}. Copy the link and send it another way.` };
  } catch {
    email = { sent: false, error: 'Could not reach the email provider. Copy the link and send it another way.' };
  }
  return { signing: signingOut(made.s), link: made.link, email };
}

// ---------- the signing link by text message (phase 4), through the shop's own SMS provider. The
// phone is checked before any link is made, so a number that cannot take a text changes nothing.
// If the provider fails, staff still get the link to copy. Each send counts against sms_user, since
// every text costs the shop money.
async function smsLink(id, who, origin, fetchImpl = globalThis.fetch) {
  const SMS = require('./sms');
  if (!SMS.ready()) throw new AppError('Text messages are not set up. Add your SMS provider in Settings, Text messages.', 409);
  let to;
  const made = freshLink(id, 'sms', who, origin, (s) => {
    to = SMS.toE164(s.customer_phone);
    limits.hit('sms_user', audit.actorOf(who));
  });
  const t = get('SELECT name FROM templates WHERE id = ?', made.s.template_id);
  const body = SMS.linkText({ shop: shopName(), document: t.name, ticket: made.s.ticket_number, url: made.link.url, expiresAt: made.link.expires_at });
  const sms = await SMS.send(to, body, fetchImpl);
  return { signing: signingOut(made.s), link: made.link, sms: { ...sms, to } };
}

const shopNameOf = () => shopName();

module.exports = {
  LIMITS, CHANNELS, SENT_VIA, DEFAULT_LINK_HOURS, NOTE_MAX, tokenHash, createSigning, sendSigning, sendToKiosk, renewForKiosk,
  listSignings, listQuery, getSigning,
  dashboard, addNote,
  voidSigning, getRecord, copyFor, auditReportFor, recordPdf, auditPdf, customerPdf, eventsOf, expireDue, openForCustomer, customerEvent, complete, countRequest, live,
  syncOffline, heldSyncs, emailLink, smsLink, shopNameOf, signingOut, findSigning,
  setCondition, addConditionPhoto, removeConditionPhoto, staffPhoto, customerPhoto,
};
