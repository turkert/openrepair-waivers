// How long a signed document counts, and the re-sign prompt for returning customers (phase 4).
//
// Each template can have a validity rule, set by a manager in the template editor:
// - valid_days: a signature counts for this many days after it was signed (1 to 3650), or null;
// - valid_from: a cut off date (YYYY-MM-DD, start of the day in UTC). Signatures made before it
//   need a new one, for example after the shop changed its terms;
// - resign_on_new_version: a signature on an older version of the template needs a new one.
// With no rule set, the app only shows when the customer last signed and leaves it to staff.
//
// The rule is a shop setting on the template, not part of the text the customer signs, so it can
// change without publishing a new version. Each change is an audit event. A sealed record is never
// changed: whether it still counts is worked out from the rule each time it is asked.
//
// Returning customers are found by email or phone, never by name. Each signing keeps an email key
// (the email in lower case) and a phone key (the last 9 digits once spaces, dashes, dots, brackets,
// slashes and the plus sign are taken out, so +44 7700 900123 and 07700 900123 match). The keys
// are made the same way in JavaScript and in migration 13, which filled them for older signings.
// A match is a hint for staff: the result shows the name on the signed record so they can check it
// is the same person.
const { all, get, run, tx } = require('./db');
const { AppError } = require('./errors');
const { now } = require('./clock');
const audit = require('./audit');
const T = require('./templates');

const DAY = 86400e3;
const LIMITS = Object.freeze({ days_min: 1, days_max: 3650, phone_digits_min: 7, phone_key_digits: 9, lookups: 200, soon_days: 14,
  ahead_max: 365, ahead_default: 30, past_max: 365, list_max: 500, list_default: 200 });
const iso = (t = now()) => new Date(t).toISOString();

// The same steps as the SQL in migration 13 (src/db.js). Change both together, or not at all.
function emailKey(value) {
  if (value === null || value === undefined) return null;
  const t = String(value).trim().replace(/[A-Z]/g, (c) => c.toLowerCase());
  return t || null;
}
function phoneKey(value) {
  if (value === null || value === undefined) return null;
  const t = String(value).replace(/[ \-().+/]/g, '');
  if (t.length < LIMITS.phone_digits_min || /[^0-9]/.test(t)) return null;
  return t.slice(-LIMITS.phone_key_digits);
}

function ruleOf(t) {
  return { valid_days: t.valid_days ?? null, valid_from: t.valid_from ?? null, resign_on_new_version: !!t.resign_on_new_version };
}
const hasRule = (r) => r.valid_days !== null || r.valid_from !== null || r.resign_on_new_version;

function cleanDays(v) {
  if (v === null || v === '') return null;
  const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v;
  if (!Number.isInteger(n) || n < LIMITS.days_min || n > LIMITS.days_max) {
    throw new AppError(`valid_days must be a whole number of days from ${LIMITS.days_min} to ${LIMITS.days_max}, or null for no time limit`);
  }
  return n;
}
function cleanDate(v) {
  if (v === null || v === '') return null;
  const s = String(v);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`)) || new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) !== s) {
    throw new AppError('valid_from must be a date as YYYY-MM-DD, or null for no cut off date');
  }
  return s;
}

// PUT /api/templates/:id/validity (managers and admins).
function setRule(ref, body, who) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const keys = ['valid_days', 'valid_from', 'resign_on_new_version'];
  for (const k of Object.keys(b)) if (!keys.includes(k)) throw new AppError(`Only ${keys.join(', ')} can be set here`);
  return tx(() => {
    const t = T.findTemplate(ref);
    const cur = ruleOf(t);
    const next = {
      valid_days: b.valid_days === undefined ? cur.valid_days : cleanDays(b.valid_days),
      valid_from: b.valid_from === undefined ? cur.valid_from : cleanDate(b.valid_from),
      resign_on_new_version: cur.resign_on_new_version,
    };
    if (b.resign_on_new_version !== undefined) {
      if (typeof b.resign_on_new_version !== 'boolean') throw new AppError('resign_on_new_version must be true or false');
      next.resign_on_new_version = b.resign_on_new_version;
    }
    run('UPDATE templates SET valid_days = ?, valid_from = ?, resign_on_new_version = ? WHERE id = ?',
      next.valid_days, next.valid_from, next.resign_on_new_version ? 1 : 0, t.id);
    if (JSON.stringify(next) !== JSON.stringify(cur)) audit.append('template.validity_set', { who, data: { template: t.slug, ...next } });
    return { template: t.slug, validity: next };
  });
}

// Whether one signed signing still counts under its template's rule, at time `at`.
// state: valid, resign (a new signature is needed, see reason) or no_rule.
function statusOf(s, t, at = now()) {
  const rule = ruleOf(t);
  const signed = Date.parse(s.completed_at);
  const until = rule.valid_days !== null ? signed + rule.valid_days * DAY : null;
  const out = { state: 'valid', reason: null, signed_at: s.completed_at, valid_until: until === null ? null : iso(until), days_left: null };
  if (!hasRule(rule)) return { ...out, state: 'no_rule' };
  if (rule.valid_from !== null && signed < Date.parse(`${rule.valid_from}T00:00:00Z`)) return { ...out, state: 'resign', reason: 'cut_off' };
  if (rule.resign_on_new_version && t.active_version && s.version < t.active_version) return { ...out, state: 'resign', reason: 'new_version' };
  if (until !== null && at >= until) return { ...out, state: 'resign', reason: 'expired' };
  if (until !== null) out.days_left = Math.floor((until - at) / DAY);
  return out;
}

// Plain words for staff, used by the staff app, the API and MCP. No dashes, no legal claims.
function message(st, templateName) {
  const day = (x) => (x ? x.slice(0, 10) : '');
  if (st.state === 'none') return `No signed ${templateName} on file for this customer.`;
  if (st.state === 'no_rule') return `Last signed ${templateName} on ${day(st.signed_at)}. This template has no validity rule, so decide if a new signature is needed.`;
  if (st.state === 'resign') {
    if (st.reason === 'expired') return `The signed ${templateName} from ${day(st.signed_at)} ran out on ${day(st.valid_until)}. Ask the customer to sign again.`;
    if (st.reason === 'new_version') return `The signed ${templateName} from ${day(st.signed_at)} is on an older version. Ask the customer to sign the current one.`;
    return `The signed ${templateName} from ${day(st.signed_at)} is from before your cut off date. Ask the customer to sign again.`;
  }
  if (st.valid_until) return `The customer signed ${templateName} on ${day(st.signed_at)}. It counts until ${day(st.valid_until)} under your rule.`;
  return `The customer signed ${templateName} on ${day(st.signed_at)}. It still counts under your rule.`;
}

function entry(s, t, at) {
  const st = statusOf(s, t, at);
  return {
    template: { id: t.id, slug: t.slug, name: t.name, active_version: t.active_version },
    rule: ruleOf(t), ...st, expiring_soon: st.state === 'valid' && st.days_left !== null && st.days_left < LIMITS.soon_days,
    signing_id: s.id, record_id: s.record_id, version: s.version, customer_name: s.customer_name,
    matched_by: s.matched_by, message: message(st, t.name),
  };
}

// The SQL for a lookup by one key. Kept apart so a test can check that it uses the index.
// +status keeps SQLite on the key index (status alone would pick the status index and read every
// signed row).
function lookupQuery(column, templateId) {
  if (!['email_key', 'phone_key'].includes(column)) throw new Error('bad column');
  return `SELECT * FROM signings WHERE ${column} = ?${templateId ? ' AND template_id = ?' : ''} AND +status = 'completed' ORDER BY completed_at DESC LIMIT ${LIMITS.lookups}`;
}

// GET /api/waivers/check?email=&phone=&template= : the newest signed document per template for a
// returning customer, and whether each still counts. With template, `for_template` answers for
// that one template, with state none when there is no signed copy on file.
function check({ email, phone, template } = {}, at = now()) {
  const ek = emailKey(email);
  const pk = phoneKey(phone);
  if (!ek && !pk) throw new AppError('Enter the customer email or a phone number with at least 7 digits to look them up');
  const t = template ? T.findTemplate(template) : null;
  const found = new Map();
  for (const [column, key, by] of [['email_key', ek, 'email'], ['phone_key', pk, 'phone']]) {
    if (!key) continue;
    for (const s of all(lookupQuery(column, t?.id), ...(t ? [key, t.id] : [key]))) {
      const had = found.get(s.id);
      if (had) had.matched_by.push(by); else found.set(s.id, { ...s, matched_by: [by] });
    }
  }
  const newest = new Map();
  for (const s of [...found.values()].sort((a, b) => (a.completed_at < b.completed_at ? 1 : a.completed_at > b.completed_at ? -1 : b.id - a.id))) {
    if (!newest.has(s.template_id)) newest.set(s.template_id, s);
  }
  const results = [];
  for (const s of newest.values()) {
    const tt = t && t.id === s.template_id ? t : get('SELECT * FROM templates WHERE id = ?', s.template_id);
    if (!tt || (!t && tt.archived)) continue;
    results.push(entry(s, tt, at));
  }
  const out = { results };
  if (t) {
    out.for_template = results[0] || {
      template: { id: t.id, slug: t.slug, name: t.name, active_version: t.active_version }, rule: ruleOf(t),
      state: 'none', reason: null, message: message({ state: 'none' }, t.name),
    };
  }
  return out;
}

// For the staff record view: whether this signed signing still counts, or null.
function forSigning(s, at = now()) {
  if (s.status !== 'completed' || !s.completed_at) return null;
  const t = get('SELECT * FROM templates WHERE id = ?', s.template_id);
  if (!t) return null;
  const st = statusOf(s, t, at);
  const newer = get(`SELECT id, completed_at FROM signings WHERE template_id = ? AND status = 'completed' AND completed_at > ?
    AND ((email_key IS NOT NULL AND email_key = ?) OR (phone_key IS NOT NULL AND phone_key = ?)) ORDER BY completed_at DESC LIMIT 1`,
  s.template_id, s.completed_at, s.email_key, s.phone_key);
  return { ...st, rule: ruleOf(t), message: message(st, t.name), newer_signing_id: newer ? newer.id : null };
}

// The SQL for the signings of one template signed inside a time window. Kept apart so a test can
// check that it reads through an index. +status keeps SQLite on the time index.
function windowQuery() {
  return "SELECT * FROM signings WHERE template_id = ? AND completed_at >= ? AND completed_at < ? AND +status = 'completed' ORDER BY completed_at";
}

function wholeDays(v, name, min, max, dflt) {
  if (v === undefined || v === null || v === '') return dflt;
  const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v;
  if (!Number.isInteger(n) || n < min || n > max) throw new AppError(`${name} must be a whole number of days from ${min} to ${max}`);
  return n;
}

// A newer signed copy of the same template for the same customer (same email key or phone key).
function newerFor(s) {
  for (const column of ['email_key', 'phone_key']) {
    if (!s[column]) continue;
    const n = get(`SELECT id FROM signings WHERE ${column} = ? AND template_id = ? AND completed_at > ? AND +status = 'completed' LIMIT 1`, s[column], s.template_id, s.completed_at);
    if (n) return n.id;
  }
  return null;
}

// GET /api/waivers/expiring?days=&ran_out_days=&template=&limit= : signed documents that run out
// in the next `days` days (default 30) under their template's time limit, and with ran_out_days
// also those that ran out in that many past days. Only templates with a time limit (valid_days)
// take part; a cut off date or a new version asks for a new signature at once, which the returning
// customer check already shows. A copy is left out when the same customer (same email or phone)
// signed the same document again later, or when another rule of the template already asks for a
// new signature. Voided, waiting and expired link signings never count. Soonest first.
function expiring(q = {}, at = now()) {
  const days = wholeDays(q.days, 'days', 1, LIMITS.ahead_max, LIMITS.ahead_default);
  const past = wholeDays(q.ran_out_days, 'ran_out_days', 0, LIMITS.past_max, 0);
  const limit = wholeDays(q.limit, 'limit', 1, LIMITS.list_max, LIMITS.list_default);
  let templates;
  if (q.template) templates = [T.findTemplate(q.template)];
  else templates = all('SELECT * FROM templates WHERE valid_days IS NOT NULL AND archived = 0 ORDER BY id');
  const items = [];
  for (const t of templates) {
    if (t.valid_days === null || t.valid_days === undefined) continue;
    // Runs out between (at - past days) and (at + days): signed valid_days before that.
    const from = iso(at - (past + t.valid_days) * DAY);
    const to = iso(at + (days - t.valid_days) * DAY);
    for (const s of all(windowQuery(), t.id, from, to)) {
      const st = statusOf(s, t, at);
      const keep = (st.state === 'valid' && st.valid_until) || (st.state === 'resign' && st.reason === 'expired');
      if (!keep || newerFor(s)) continue;
      items.push({
        signing_id: s.id, record_id: s.record_id, version: s.version,
        template: { id: t.id, slug: t.slug, name: t.name },
        customer: { name: s.customer_name, phone: s.customer_phone, email: s.customer_email },
        ticket_number: s.ticket_number,
        state: st.state === 'valid' ? 'running_out' : 'ran_out',
        signed_at: st.signed_at, valid_until: st.valid_until, days_left: st.state === 'valid' ? st.days_left : 0,
        message: message(st, t.name),
      });
    }
  }
  items.sort((a, b) => (a.valid_until < b.valid_until ? -1 : a.valid_until > b.valid_until ? 1 : a.signing_id - b.signing_id));
  return {
    days, ran_out_days: past, total: items.length, truncated: items.length > limit,
    running_out: items.filter((x) => x.state === 'running_out').length,
    ran_out: items.filter((x) => x.state === 'ran_out').length,
    templates_with_time_limit: templates.filter((t) => t.valid_days !== null && t.valid_days !== undefined).length,
    items: items.slice(0, limit),
  };
}

// The dashboard count: signed documents that run out in the next 14 days.
function soonCount(at = now()) {
  return expiring({ days: LIMITS.soon_days, limit: LIMITS.list_max }, at).running_out;
}

module.exports = { LIMITS, emailKey, phoneKey, ruleOf, setRule, statusOf, check, forSigning, lookupQuery, message, expiring, soonCount, windowQuery };
