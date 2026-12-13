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

module.exports = { CSV_COLUMNS, TABLES, signingsCsv, fullJson, checkExport, cell, counts };
