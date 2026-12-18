// Exports (MVP item 17): the signings archive as CSV, and a full JSON export of everything the shop
// owns, so its data is never locked in. Managers and admins only; each export writes export.created.
//
// The full export holds every table except secrets: no password hashes, two-step secrets or recovery codes, API key hashes, kiosk key
// hashes, link token hashes, webhook secrets, email or OpenRepairPOS keys, and no rate limit
// counters. checkExport() (also: npm run check-export -- file.json) re-hashes every sealed record
// and walks the whole audit chain from the export alone, so anyone can check an export without the
// app or its database.
const { all, get, kvGet, schemaVersion } = require('./db');
const { now } = require('./clock');
const { canonical, sha256 } = require('./canonical');
const crypto = require('node:crypto');
const audit = require('./audit');
const { VERSION } = require('./version');
const { AppError } = require('./errors');
const ZIP = require('./zip');

const iso = (t = now()) => new Date(t).toISOString();
const FORMAT = 'openrepair-waivers-export';

// ---------- CSV

const CSV_COLUMNS = Object.freeze([
  'signing_id', 'created_at', 'status', 'document', 'version', 'version_hash', 'channel',
  'customer_name', 'customer_phone', 'customer_email', 'device_make', 'device_model', 'device_serial',
  'ticket_number', 'completed_at', 'record_id', 'verify_code', 'record_hash', 'offline', 'voided_at', 'void_reason',
]);
const STATUS = { draft: 'waiting', sent: 'waiting', opened: 'waiting', completed: 'signed', expired: 'expired', voided: 'void' };

// A cell that starts with = + - @ (or a tab or return) could run as a formula in a spreadsheet,
// so it gets a leading apostrophe. Every cell is quoted.
function cell(v) {
  if (v === null || v === undefined) return '""';
  let t = String(v);
  if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
  return `"${t.replace(/"/g, '""')}"`;
}

function signingsCsv(who) {
  const rows = all(`SELECT s.*, t.name AS template_name, r.verify_code, r.hash AS record_hash
    FROM signings s JOIN templates t ON t.id = s.template_id LEFT JOIN records r ON r.id = s.record_id ORDER BY s.id`);
  const lines = [CSV_COLUMNS.map(cell).join(',')];
  for (const s of rows) {
    const v = {
      signing_id: s.id, created_at: s.created_at, status: STATUS[s.status] || s.status, document: s.template_name, version: s.version,
      version_hash: s.version_hash, channel: s.channel, customer_name: s.customer_name, customer_phone: s.customer_phone,
      customer_email: s.customer_email, device_make: s.device_make, device_model: s.device_model, device_serial: s.device_serial,
      ticket_number: s.ticket_number, completed_at: s.completed_at, record_id: s.record_id, verify_code: s.verify_code,
      record_hash: s.record_hash, offline: s.offline_sync_id ? 'yes' : '', voided_at: s.voided_at, void_reason: s.void_reason,
    };
    lines.push(CSV_COLUMNS.map((k) => cell(v[k])).join(','));
  }
  audit.append('export.created', { who, data: { kind: 'csv', rows: rows.length } });
  // A byte order mark so spreadsheet apps read accents right.
  return { file: '﻿' + lines.join('\r\n') + '\r\n', filename: `signings-${iso().slice(0, 10)}.csv`, type: 'text/csv; charset=utf-8' };
}

// ---------- one document as CSV, with a column per field (phase 4)
//
// GET /api/export/template.csv?template=slug-or-id. One row per signing of that document. After
// the fixed columns comes one column per field (field_<short name>) and one per point the customer
// marks (point_<short name>), over every published version: the newest version's order first, then
// fields only older versions had. Signed rows read the sealed record, so the cells are exactly what
// was signed; rows still waiting show only what staff filled in. A field a condition hid is empty.

const TEMPLATE_CSV_BASE = Object.freeze([
  'signing_id', 'created_at', 'status', 'version', 'customer_name', 'customer_phone', 'customer_email',
  'device_make', 'device_model', 'device_serial', 'ticket_number', 'completed_at', 'record_id', 'verify_code', 'record_hash',
]);

function templateRow(ref) {
  if (ref === undefined || ref === null || ref === '') throw new AppError('Pick a document');
  const t = /^\d+$/.test(String(ref)) ? get('SELECT * FROM templates WHERE id = ?', Number(ref)) : get('SELECT * FROM templates WHERE slug = ?', String(ref));
  if (!t) throw new AppError('Template not found', 404);
  return t;
}

// The field and point ids of every version of a template, newest version first.
function columnsOf(templateId) {
  const versions = all('SELECT body FROM template_versions WHERE template_id = ? ORDER BY version DESC', templateId);
  const fields = []; const points = [];
  for (const v of versions) {
    for (const b of JSON.parse(v.body).blocks || []) {
      if (b.type === 'field' && b.id && !fields.includes(b.id)) fields.push(b.id);
      if (b.type === 'clause' && b.id && b.ack && b.ack !== 'none' && !points.includes(b.id)) points.push(b.id);
    }
  }
  return { fields, points };
}

const cellValue = (v) => (Array.isArray(v) ? v.join('; ') : v);

function templateCsv(ref, who) {
  const t = templateRow(ref);
  const { fields, points } = columnsOf(t.id);
  const header = [...TEMPLATE_CSV_BASE, ...fields.map((f) => `field_${f}`), ...points.map((p) => `point_${p}`)];
  const rows = all(`SELECT s.*, r.verify_code, r.hash AS record_hash, r.body AS record_body
    FROM signings s LEFT JOIN records r ON r.id = s.record_id WHERE s.template_id = ? ORDER BY s.id`, t.id);
  const lines = [header.map(cell).join(',')];
  for (const s of rows) {
    const v = {
      signing_id: s.id, created_at: s.created_at, status: STATUS[s.status] || s.status, version: s.version,
      customer_name: s.customer_name, customer_phone: s.customer_phone, customer_email: s.customer_email,
      device_make: s.device_make, device_model: s.device_model, device_serial: s.device_serial, ticket_number: s.ticket_number,
      completed_at: s.completed_at, record_id: s.record_id, verify_code: s.verify_code, record_hash: s.record_hash,
    };
    let values = {}; let marks = {};
    if (s.record_body) {
      const r = JSON.parse(s.record_body);
      values = r.fields || {};
      marks = Object.fromEntries((r.clauses || []).map((c) => [c.id, c.mark]));
    } else {
      try { values = JSON.parse(s.staff_values || '{}'); } catch { values = {}; }
    }
    const cells = [...TEMPLATE_CSV_BASE.map((k) => v[k]), ...fields.map((f) => cellValue(values[f])), ...points.map((p) => marks[p])];
    lines.push(cells.map(cell).join(','));
  }
  audit.append('export.created', { who, data: { kind: 'template_csv', template: t.slug, rows: rows.length } });
  const name = t.slug.replace(/[^A-Za-z0-9-]/g, '').slice(0, 60) || 'document';
  return { file: '\uFEFF' + lines.join('\r\n') + '\r\n', filename: `${name}-${iso().slice(0, 10)}.csv`, type: 'text/csv; charset=utf-8' };
}

// ---------- signed copies in one archive (phase 4)
//
// GET /api/export/copies.zip?from=YYYY-MM-DD&to=YYYY-MM-DD&template=slug&audit=1. Every signed copy
// whose signing was completed in the range (UTC days), drawn as the same PDF the record view gives,
// with an index.csv that names each file's SHA-256 and record hash, and a README.txt. audit=1 adds
// the audit report of each record; the chain is checked once for the whole archive. Voided records
// are included with their void stamp. At most MAX_COPIES records per archive, so a shop on the free
// Cloudflare plan stays inside its memory and time limits: a larger range is refused with the count.

const MAX_COPIES = 200;
const INDEX_COLUMNS = Object.freeze([
  'record_id', 'verify_code', 'status', 'document', 'version', 'customer_name', 'ticket_number', 'signed_at',
  'record_hash', 'signed_copy_file', 'signed_copy_sha256', 'audit_report_file', 'audit_report_sha256',
]);

function dayOf(value, what) {
  if (value === undefined || value === null || value === '') return null;
  const v = String(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) throw new AppError(`${what} must be a date as YYYY-MM-DD`);
  return v;
}

function copiesQuery({ from, to, template } = {}) {
  const where = ['s.record_id IS NOT NULL']; const vals = [];
  const f = dayOf(from, 'From'); const t = dayOf(to, 'To');
  if (f && t && f > t) throw new AppError('From is after To');
  if (f) { where.push('s.completed_at >= ?'); vals.push(`${f}T00:00:00.000Z`); }
  if (t) { where.push('s.completed_at < ?'); vals.push(new Date(Date.parse(`${t}T00:00:00Z`) + 86400e3).toISOString()); }
  let tpl = null;
  if (template !== undefined && template !== '') { tpl = templateRow(template); where.push('s.template_id = ?'); vals.push(tpl.id); }
  return { where: where.join(' AND '), vals, from: f, to: t, tpl };
}

const README = (n, withAudit, made) => [
  'OpenRepair Waivers: signed copies',
  '',
  `Made ${made} (UTC). ${n} signed ${n === 1 ? 'copy' : 'copies'}${withAudit ? ', each with its audit report' : ''}.`,
  '',
  'index.csv lists every record with its record hash and the SHA-256 of each file in this archive.',
  'Each signed copy carries a verify code. Open the verify page of the shop that made it and enter',
  'the code, or drop the PDF on that page, to check that the copy matches the sealed record.',
  'File dates inside this archive are in UTC.',
  '',
  'The document wording is the shop\'s own. It is a starting point, not legal advice.',
  '',
].join('\r\n');

function copiesZip(params, who, { max = MAX_COPIES } = {}) {
  const SG = require('./signings');
  const q = copiesQuery(params);
  const n = get(`SELECT COUNT(*) AS n FROM signings s WHERE ${q.where}`, ...q.vals).n;
  if (n === 0) throw new AppError('No signed copies in this range', 404);
  if (n > max) throw new AppError(`This range holds ${n} signed copies. One archive takes at most ${max}: pick a shorter date range or one document.`, 413);
  const withAudit = ['1', 'true', 'yes'].includes(String(params.audit || '').toLowerCase());
  const rows = all(`SELECT s.*, t.name AS template_name FROM signings s JOIN templates t ON t.id = s.template_id WHERE ${q.where} ORDER BY s.completed_at, s.id`, ...q.vals);
  const made = iso();
  let chain = null;
  if (withAudit) { try { chain = audit.verify(); } catch { chain = { ok: false, first_bad: null }; } }
  const files = []; const index = [INDEX_COLUMNS.map(cell).join(',')];
  const hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
  for (const s of rows) {
    const r = get('SELECT * FROM records WHERE id = ?', s.record_id);
    if (!r) continue;
    const day = String(s.completed_at || r.sealed_at).slice(0, 10);
    const base = `${day}-${r.verify_code}`;
    const copy = SG.copyFor(r, s).bytes;
    const copyName = `signed-copies/${base}.pdf`;
    files.push({ name: copyName, data: copy, date: s.completed_at || r.sealed_at });
    let reportName = ''; let reportHash = '';
    if (withAudit) {
      const report = SG.auditReportFor(r, s, chain, made).bytes;
      reportName = `audit-reports/${base}.pdf`; reportHash = hex(report);
      files.push({ name: reportName, data: report, date: made });
    }
    const v = {
      record_id: r.id, verify_code: r.verify_code, status: STATUS[s.status] || s.status, document: s.template_name, version: s.version,
      customer_name: s.customer_name, ticket_number: s.ticket_number, signed_at: s.completed_at || r.sealed_at, record_hash: r.hash,
      signed_copy_file: copyName, signed_copy_sha256: hex(copy), audit_report_file: reportName, audit_report_sha256: reportHash,
    };
    index.push(INDEX_COLUMNS.map((k) => cell(v[k])).join(','));
  }
  files.unshift({ name: 'README.txt', data: README(rows.length, withAudit, made), date: made },
    { name: 'index.csv', data: '\uFEFF' + index.join('\r\n') + '\r\n', date: made });
  const bytes = ZIP.zip(files);
  const data = { kind: 'copies_zip', records: rows.length, audit_reports: withAudit };
  if (q.from) data.from = q.from;
  if (q.to) data.to = q.to;
  if (q.tpl) data.template = q.tpl.slug;
  audit.append('export.created', { who, data });
  const range = q.from || q.to ? `${q.from || 'start'}-to-${q.to || made.slice(0, 10)}` : made.slice(0, 10);
  return { zip: bytes, filename: `signed-copies-${range}.zip` };
}

// ---------- full JSON

// table: columns left out (secrets).
const TABLES = Object.freeze({
  settings: [], templates: [], template_versions: [], template_drafts: [],
  signings: ['token_hash', 'visit_id'], signing_marks: [], records: [], signing_notes: [],
  events: [], users: ['password_hash', 'session_version', 'totp_secret', 'totp_pending', 'totp_last_step'], api_keys: ['key_hash'], kiosks: ['token_hash'],
  webhooks: ['secret'], offline_held: [], condition_photos: [],
});
const ORDER = { events: 'seq', settings: 'key', records: 'id' };

function fullJson(who) {
  // The export event goes in first, so the export holds it and its chain head.
  audit.append('export.created', { who, data: { kind: 'json' } });
  const tables = {};
  for (const [name, drop] of Object.entries(TABLES)) {
    tables[name] = all(`SELECT * FROM ${name} ORDER BY ${ORDER[name] || 'rowid'}`).map((r) => {
      const o = { ...r };
      for (const k of drop) delete o[k];
      return o;
    });
  }
  const head = kvGet('audit_head');
  const out = {
    format: FORMAT, format_version: 1, app_version: VERSION, schema: schemaVersion(), exported_at: iso(),
    audit_head: head ? { seq: Number(head.split(':')[0]), hash: head.split(':')[1] } : null,
    note: 'Everything this shop stored, except secrets. Record bodies and audit events are exactly as stored, so their hashes can be checked again.',
    tables,
  };
  return { file: JSON.stringify(out, null, 1), filename: `openrepair-waivers-export-${iso().slice(0, 10)}.json`, type: 'application/json; charset=utf-8' };
}

// ---------- check an export without the app

function checkExport(data) {
  const problems = [];
  if (!data || data.format !== FORMAT) return { ok: false, problems: ['Not an OpenRepair Waivers export'] };
  const t = data.tables || {};
  // Every sealed record: its hash is the SHA-256 of the stored body.
  let records = 0;
  for (const r of t.records || []) {
    records++;
    if (sha256(r.body) !== r.hash) problems.push(`Record ${r.id}: hash does not match its body`);
    else {
      try { if (sha256(canonical(JSON.parse(r.body))) !== r.hash) problems.push(`Record ${r.id}: body is not canonical`); } catch { problems.push(`Record ${r.id}: body is not JSON`); }
    }
  }
  // The audit chain, from event 1 to the exported head.
  let prev = audit.GENESIS; let expect = 1;
  for (const e of t.events || []) {
    if (e.seq !== expect) { problems.push(`Event ${expect} is missing`); break; }
    if (e.prev_hash !== prev) { problems.push(`Event ${e.seq}: broken link`); break; }
    let h;
    try { h = sha256(prev + canonical(audit.rowDocument(e))); } catch { problems.push(`Event ${e.seq}: unreadable`); break; }
    if (h !== e.hash) { problems.push(`Event ${e.seq}: changed`); break; }
    prev = e.hash; expect++;
  }
  const last = expect - 1;
  if (data.audit_head && !problems.length && (data.audit_head.seq !== last || data.audit_head.hash !== prev)) problems.push('The export does not end at the exported chain head');
  // Each record's sealing event is in the chain with the same hash.
  const sealed = new Map((t.events || []).filter((e) => e.type === 'record.sealed').map((e) => { const d = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; return [d.record_id, d.record_hash]; }));
  for (const r of t.records || []) if (sealed.get(r.id) !== r.hash) problems.push(`Record ${r.id}: no matching record.sealed event`);
  // Each device condition photo: the stored bytes still have the SHA-256 the record and events name.
  for (const p of t.condition_photos || []) {
    let ok = false;
    try { ok = crypto.createHash('sha256').update(Buffer.from(p.data, 'base64')).digest('hex') === p.sha256; } catch { ok = false; }
    if (!ok) problems.push(`Condition photo ${p.id}: bytes do not match their hash`);
  }
  return { ok: problems.length === 0, records, events: last, head: prev, problems };
}

const counts = () => ({ signings: get('SELECT COUNT(*) AS n FROM signings').n, records: get('SELECT COUNT(*) AS n FROM records').n });

module.exports = { CSV_COLUMNS, TEMPLATE_CSV_BASE, INDEX_COLUMNS, MAX_COPIES, TABLES, signingsCsv, templateCsv, copiesZip, copiesQuery, fullJson, checkExport, cell, counts };
