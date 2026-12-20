// PDF writer for the signed copy and the audit report (MVP item 10). No library: the file is built
// by hand from the PDF 1.7 rules, with the standard fonts every PDF reader has (Helvetica,
// Helvetica-Bold, Times-Italic and Courier), so no font file ships with the app.
//
// The same input always gives the same bytes, on Node.js and on Cloudflare: no clock, no random
// value and no compression. The creation date is the signing time, and the file id comes from the
// record hash.
//
// The signed copy holds the document as the customer saw it, with every clause mark and the
// signature drawn as vector lines, the details of the signing, the consent text and, on the last
// page, the record hash, the verify code and the audit summary up to the moment the record was
// sealed. The sealed record itself is attached inside the file as record.json, byte for byte the
// stored record, so anyone can check that its SHA-256 equals the record hash printed on the page.
//
// Known gap: the standard fonts cover Western European letters only (WinAnsiEncoding). Any other
// character is printed as a question mark and the copy says so. The attached record always holds
// the exact text. A bundled open font for every script is planned.
//
// No parts supplier is named in any PDF. test/supplier.test.js and test/pdf.test.js check that.
'use strict';
const { canonical, sha256 } = require('./canonical');
const { HIGH, WIDTHS } = require('./pdf-fonts');
const { wordingFor } = require('./sign-wording');

const PAGE_W = 595;
const PAGE_H = 842;
const MARGIN = 56;
const TOP = PAGE_H - 64;
const BOTTOM = 64;
const TEXT_W = PAGE_W - 2 * MARGIN;
const GREY = '0.4 g';

const FONTS = Object.freeze({ F1: 'Helvetica', F2: 'Helvetica-Bold', F3: 'Times-Italic', F4: 'Courier' });
const FONT_KEY = Object.freeze({ Helvetica: 'F1', 'Helvetica-Bold': 'F2', 'Times-Italic': 'F3', Courier: 'F4' });

// Unicode to WinAnsiEncoding. Characters outside it become '?' and are counted.
const TO_WIN = new Map();
for (let c = 32; c < 127; c++) TO_WIN.set(c, c);
HIGH.forEach((u, i) => { if (u) TO_WIN.set(u, 0x80 + i); });
for (let c = 0xa0; c <= 0xff; c++) TO_WIN.set(c, c);

// Letters with no accent free form under Unicode decomposition.
const PLAIN = Object.freeze({ '\u0131': 'i', '\u0141': 'L', '\u0142': 'l', '\u0110': 'D', '\u0111': 'd', '\u0127': 'h', '\u0126': 'H' });

function winBytes(text, stats) {
  const out = [];
  for (const ch of String(text).normalize('NFC')) {
    const cp = ch.codePointAt(0);
    if (cp === 9 || cp === 10 || cp === 13) { out.push(32); continue; }
    const b = TO_WIN.get(cp);
    if (b !== undefined) { out.push(b); continue; }
    if (stats) stats.missing++;
    // Outside the font: the letter without its accent marks when that letter exists, else '?'.
    const base = (PLAIN[ch] || ch.normalize('NFD').replace(/\p{M}+/gu, '')).normalize('NFC');
    const bb = [...base].map((x) => TO_WIN.get(x.codePointAt(0)));
    if (base && base !== ch && bb.every((x) => x !== undefined)) out.push(...bb); else out.push(63);
  }
  return out;
}

function widthOf(bytes, font, size) {
  if (font === 'Courier') return bytes.length * 600 * size / 1000;
  const t = WIDTHS[font];
  let w = 0;
  for (const b of bytes) w += t[b - 32] || 0;
  return w * size / 1000;
}

// A PDF string literal, ASCII only: bytes above 126 and the three special characters escaped.
function literal(bytes) {
  let s = '(';
  for (const b of bytes) {
    if (b === 40 || b === 41 || b === 92) s += '\\' + String.fromCharCode(b);
    else if (b < 32 || b > 126) s += '\\' + b.toString(8).padStart(3, '0');
    else s += String.fromCharCode(b);
  }
  return s + ')';
}
const asciiLiteral = (text) => literal(winBytes(text));

// Numbers with at most two decimals and no trailing zeros, the same on every runtime.
function num(n) {
  const r = Math.round(n * 100) / 100;
  if (Object.is(r, -0) || r === 0) return '0';
  return String(r.toFixed(2)).replace(/\.?0+$/, '');
}

// Split text into lines that fit width. A word longer than a line is split by characters.
function wrap(bytes, font, size, width) {
  const lines = [];
  let line = [];
  const words = [];
  let cur = [];
  for (const b of bytes) {
    if (b === 32) { if (cur.length) words.push(cur); cur = []; } else cur.push(b);
  }
  if (cur.length) words.push(cur);
  for (let word of words) {
    const tryLine = line.length ? [...line, 32, ...word] : word;
    if (widthOf(tryLine, font, size) <= width) { line = tryLine; continue; }
    if (line.length) lines.push(line);
    line = [];
    while (widthOf(word, font, size) > width) {
      let n = word.length - 1;
      while (n > 1 && widthOf(word.slice(0, n), font, size) > width) n--;
      lines.push(word.slice(0, n));
      word = word.slice(n);
    }
    line = word;
  }
  if (line.length || !lines.length) lines.push(line);
  return lines;
}

// Lays out text on A4 pages, top to bottom, and starts a new page when one is full.
class Layout {
  constructor() {
    this.pages = [];
    this.stats = { missing: 0 };
    this.newPage();
  }

  newPage() {
    this.ops = [];
    this.pages.push(this.ops);
    this.y = TOP;
  }

  need(h) { if (this.y - h < BOTTOM) this.newPage(); }

  gap(h) { this.y -= h; }

  text(text, { font = 'Helvetica', size = 10, indent = 0, lead, colour, first } = {}) {
    const lh = lead || Math.round(size * 1.4 * 10) / 10;
    const bytes = winBytes(text, this.stats);
    const lines = wrap(bytes, font, size, TEXT_W - indent - (first ? first.width : 0));
    lines.forEach((ln, i) => {
      this.need(lh);
      this.y -= lh;
      if (i === 0 && first) this.put(first.text, { font: first.font || font, size, x: MARGIN + indent, colour });
      const x = MARGIN + indent + (first ? first.width : 0);
      this.put(ln, { font, size, x, colour, raw: true });
    });
  }

  put(text, { font = 'Helvetica', size = 10, x = MARGIN, y = this.y, colour, raw = false } = {}) {
    const bytes = raw ? text : winBytes(text, this.stats);
    this.ops.push(`${colour || '0 g'} BT /${FONT_KEY[font]} ${num(size)} Tf ${num(x)} ${num(y + 2)} Td ${literal(bytes)} Tj ET`);
  }

  rule() {
    this.need(10);
    this.y -= 6;
    this.ops.push(`0.75 G 0.5 w ${num(MARGIN)} ${num(this.y)} m ${num(PAGE_W - MARGIN)} ${num(this.y)} l S 0 G`);
    this.y -= 6;
  }

  heading(text, size = 13) { this.need(40); this.gap(6); this.text(text, { font: 'Helvetica-Bold', size }); this.gap(2); }

  pair(label, value) {
    const lab = `${label}: `;
    this.text(value, { first: { text: lab, font: 'Helvetica-Bold', width: widthOf(winBytes(lab), 'Helvetica-Bold', 10) } });
  }

  // The signature mark in a box: strokes scaled to fit, or the typed name in Times Italic.
  signature(sig) {
    const boxW = 240; const boxH = 90;
    this.need(boxH + 30);
    const top = this.y - 6;
    const x0 = MARGIN; const y0 = top - boxH;
    this.ops.push(`0.75 G 0.5 w ${num(x0)} ${num(y0)} ${num(boxW)} ${num(boxH)} re S 0 G`);
    if (sig && sig.method === 'drawn' && sig.pad) {
      const pad = 8;
      const s = Math.min((boxW - 2 * pad) / sig.pad.width, (boxH - 2 * pad) / sig.pad.height);
      const ox = x0 + pad + ((boxW - 2 * pad) - sig.pad.width * s) / 2;
      const oy = top - pad - ((boxH - 2 * pad) - sig.pad.height * s) / 2;
      const parts = ['0 g 0 G 1.2 w 1 J 1 j'];
      for (const st of sig.strokes) {
        const pts = st.map(([x, y]) => `${num(ox + x * s)} ${num(oy - y * s)}`);
        parts.push(`${pts[0]} m`);
        for (const p of (pts.length > 1 ? pts.slice(1) : [pts[0]])) parts.push(`${p} l`);
        parts.push('S');
      }
      this.ops.push(parts.join(' '));
    } else if (sig && sig.method === 'typed') {
      const bytes = winBytes(sig.text, this.stats);
      let size = 24;
      while (size > 8 && widthOf(bytes, 'Times-Italic', size) > boxW - 16) size -= 1;
      this.put(bytes, { font: 'Times-Italic', size, x: x0 + 8, y: y0 + boxH / 2 - size / 3, raw: true });
    }
    this.y = y0 - 2;
    this.text(sig && sig.method === 'typed' ? 'Signed by typing' : 'Signed by drawing', { size: 9, colour: GREY });
  }
}

// One indirect object per entry; the cross reference table is built from byte offsets.
function assemble(objects, catalogRef, infoRef, id) {
  const enc = new TextEncoder();
  const parts = [];
  let size = 0;
  const push = (bytes) => { parts.push(bytes); size += bytes.length; };
  push(enc.encode('%PDF-1.7\n'));
  // The second line marks the file as binary: raw bytes above 127, not UTF-8 text.
  push(new Uint8Array([37, 200, 201, 202, 203, 10]));
  const offsets = [];
  objects.forEach((o, i) => {
    offsets.push(size);
    push(enc.encode(`${i + 1} 0 obj\n`));
    if (o.stream) {
      push(enc.encode(`<< ${o.dict} /Length ${o.stream.length} >>\nstream\n`));
      push(o.stream);
      push(enc.encode('\nendstream\nendobj\n'));
    } else push(enc.encode(`${o}\nendobj\n`));
  });
  const xref = size;
  let t = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) t += `${String(off).padStart(10, '0')} 00000 n \n`;
  t += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogRef} 0 R /Info ${infoRef} 0 R /ID [<${id}> <${id}>] >>\nstartxref\n${xref}\n%%EOF\n`;
  push(enc.encode(t));
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// D:YYYYMMDDHHmmSSZ from an ISO time in UTC.
function pdfDate(isoTime) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(String(isoTime || ''));
  return m ? `D:${m[1]}${m[2]}${m[3]}${m[4]}${m[5]}${m[6]}Z` : 'D:20000101000000Z';
}

// Builds the file from laid out pages and attachments: [{ name, bytes, mime, about }].
function build(layout, { title, date, id, attachments = [], footer }) {
  const enc = new TextEncoder();
  const objects = [];
  const add = (o) => { objects.push(o); return objects.length; };
  const catalogRef = add(null);
  const pagesRef = add(null);
  const fontRefs = {};
  for (const [key, name] of Object.entries(FONTS)) fontRefs[key] = add(`<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`);
  const fontDict = Object.entries(fontRefs).map(([k, r]) => `/${k} ${r} 0 R`).join(' ');
  const total = layout.pages.length;
  const pageRefs = [];
  layout.pages.forEach((ops, i) => {
    const foot = [
      `${GREY} BT /F1 8 Tf ${num(MARGIN)} 36 Td ${asciiLiteral(footer)} Tj ET`,
      `${GREY} BT /F1 8 Tf ${num(PAGE_W - MARGIN - widthOf(winBytes(`Page ${i + 1} of ${total}`), 'Helvetica', 8))} 36 Td ${asciiLiteral(`Page ${i + 1} of ${total}`)} Tj ET`,
    ];
    const content = enc.encode([...ops, ...foot].join('\n'));
    const cRef = add({ dict: '', stream: content });
    pageRefs.push(add(`<< /Type /Page /Parent ${pagesRef} 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << ${fontDict} >> >> /Contents ${cRef} 0 R >>`));
  });
  objects[pagesRef - 1] = `<< /Type /Pages /Kids [${pageRefs.map((r) => `${r} 0 R`).join(' ')}] /Count ${pageRefs.length} >>`;
  const specs = attachments.map((a) => {
    const fRef = add({ dict: `/Type /EmbeddedFile /Subtype /${a.mime.replace('/', '#2F')} /Params << /Size ${a.bytes.length} /ModDate (${date}) >>`, stream: a.bytes });
    return { name: a.name, ref: add(`<< /Type /Filespec /F ${asciiLiteral(a.name)} /UF ${asciiLiteral(a.name)} /Desc ${asciiLiteral(a.about)} /AFRelationship /Data /EF << /F ${fRef} 0 R /UF ${fRef} 0 R >> >>`) };
  });
  const names = specs.length ? ` /Names << /EmbeddedFiles << /Names [${specs.map((s) => `${asciiLiteral(s.name)} ${s.ref} 0 R`).join(' ')}] >> >> /AF [${specs.map((s) => `${s.ref} 0 R`).join(' ')}] /PageMode /UseAttachments` : '';
  objects[catalogRef - 1] = `<< /Type /Catalog /Pages ${pagesRef} 0 R${names} >>`;
  const infoRef = add(`<< /Title ${asciiLiteral(title)} /Producer (OpenRepair Waivers) /CreationDate (${date}) /ModDate (${date}) >>`);
  return assemble(objects, catalogRef, infoRef, id);
}

const CHANNEL_NAMES = { link: 'Link', qr: 'QR code', kiosk: 'Shop tablet' };
const showTime = (t) => (t ? String(t).replace('T', ' ').replace(/\.\d+Z$|Z$/, ' UTC') : 'none');
const shown = (v) => (v === null || v === undefined || v === '' ? 'none' : String(v));

const EVENT_NAMES = Object.freeze({
  'template.published': 'Template published', 'signing.created': 'Signing started', 'signing.sent': 'Sent to the customer',
  'document.opened': 'Document opened', 'consent.shown': 'Consent shown', 'consent.accepted': 'Consent accepted',
  'consent.declined': 'Consent declined', 'document.shown': 'Document shown', 'clause.marked': 'Point marked',
  'signature.captured': 'Signature captured', 'record.sealed': 'Record sealed', 'copy.sent': 'Copy sent',
  'copy.downloaded': 'Copy downloaded', 'offline.synced': 'Synced after offline signing', 'signing.voided': 'Signing voided',
  'signing.expired': 'Link expired', 'pos.attached': 'Note added to the repair ticket', 'privacy.trimmed': 'Client details trimmed',
  'note.added': 'Staff note added', 'kiosk.added': 'Tablet added', 'kiosk.revoked': 'Tablet removed',
  'user.two_factor_on': 'Two-step sign in turned on', 'user.two_factor_off': 'Two-step sign in turned off',
  'user.recovery_code_used': 'Recovery code used', 'user.recovery_codes_made': 'New recovery codes made',
  'condition.recorded': 'Device condition written down', 'photo.added': 'Device photo added', 'photo.removed': 'Device photo removed',
});
const eventName = (type) => EVENT_NAMES[type] || type;

// The signed copy. rec is the stored record row: { body (canonical JSON text), hash, verify_code }.
// events are this signing's audit events; only those up to record.sealed are printed, so the
// copy is the same whenever it is downloaded. voided: { at, reason } when staff voided it.
function signedCopy({ body, hash }, { events = [], voided = null } = {}) {
  const r = JSON.parse(body);
  if (sha256(body) !== hash) throw new Error('The record does not match its hash');
  const L = new Layout();
  const shop = shown(r.shop && r.shop.name);
  L.text(shop, { font: 'Helvetica-Bold', size: 11 });
  L.text('Signed copy', { size: 9, colour: GREY });
  if (voided) {
    L.gap(6);
    L.text(`This signing was voided by the shop on ${showTime(voided.at)}.`, { font: 'Helvetica-Bold', size: 11 });
    if (voided.reason) L.text(`Reason: ${voided.reason}`, { size: 10 });
  }
  L.rule();

  // The document, block by block, as the customer saw it.
  let point = 0;
  const marks = Object.fromEntries((r.clauses || []).map((c) => [c.id, c]));
  for (const b of r.document || []) {
    if (!b) continue;
    if (b.type === 'heading') { L.heading(b.text, 14); continue; }
    if (b.type === 'paragraph') { L.gap(3); L.text(b.text); continue; }
    if (b.type === 'field') { L.gap(2); L.pair(b.label, shown(b.value)); continue; }
    if (b.type === 'clause') {
      point += 1;
      L.gap(4);
      const label = `${point}. `;
      L.text(b.text, { first: { text: label, width: 18 } });
      const m = marks[b.id];
      if (b.ack === 'none') continue;
      let line;
      if (!m) line = b.required ? 'Not marked' : 'Not marked (optional point)';
      else if (m.mark === 'ticked') line = `Ticked at ${showTime(m.at)}`;
      else line = `Initialled ${m.mark} at ${showTime(m.at)}`;
      L.text(line, { size: 9, indent: 18, colour: GREY });
      continue;
    }
    if (b.type === 'signature') {
      L.gap(10);
      L.text(b.label, { font: 'Helvetica-Bold' });
      L.signature(r.signature);
      L.pair('Name', shown(r.typed_name));
      L.pair('Signed at', showTime(r.signed_at));
      if (r.signature && r.signature.method === 'typed' && r.signature.confirm_label) L.text(`Confirmed: ${r.signature.confirm_label}`, { size: 9, colour: GREY });
      L.text(`Button pressed: ${shown(r.button_label)}`, { size: 9, colour: GREY });
      // Other people who signed on the same screen (phase 4), each with their own signature.
      if (r.other_signers && r.other_signers.signers) {
        for (const o of r.other_signers.signers) {
          L.gap(10);
          L.text(`Signer ${o.n}: ${shown(o.role_label)}, ${shown(o.name)}`, { font: 'Helvetica-Bold' });
          L.signature(o.signature);
          L.pair('Name', shown(o.typed_name));
          L.pair('Signed at', showTime(o.signed_at));
          L.text(`Ticked: ${shown(o.confirm_label)}`, { size: 9, colour: GREY });
          if (o.signature && o.signature.method === 'typed' && o.signature.confirm_label) L.text(`Confirmed: ${o.signature.confirm_label}`, { size: 9, colour: GREY });
        }
      }
    }
  }

  // The device condition, when staff wrote it down (phase 4). Photos are listed by their SHA-256;
  // the shop keeps the image files, and each one can be checked against its hash.
  if (r.condition) {
    const c = r.condition;
    // In the language the customer saw it in (phase 4). English when the record has no language.
    const CONDITION = wordingFor(r.language).CONDITION;
    L.heading(CONDITION.title);
    L.pair(CONDITION.power_label, shown(c.power_on_label));
    if (c.damage && c.damage.length) {
      L.text(`${CONDITION.damage_label}:`, { font: 'Helvetica-Bold' });
      for (const d of c.damage) L.text(d.note ? `${d.label}: ${d.note}` : d.label, { indent: 12 });
    } else L.pair(CONDITION.damage_label, CONDITION.no_damage);
    L.pair(CONDITION.untested_label, c.untested && c.untested.length ? c.untested.map((f) => f.label).join(', ') : CONDITION.none_listed);
    if (c.notes) L.pair(CONDITION.notes_label, c.notes);
    if (c.photos && c.photos.length) {
      L.text(`${CONDITION.photos_label}: ${c.photos.length}. The shop keeps them. SHA-256 of each:`, { font: 'Helvetica-Bold' });
      c.photos.forEach((p, i) => L.text(`${i + 1}. ${p.sha256}`, { font: 'Courier', size: 8, indent: 12 }));
    }
    L.text(`Ticked: ${shown(c.ack)}`, { size: 9.5 });
  }

  L.heading('Details of this signing');
  if (r.language) L.pair('Sign page language', `${wordingFor(r.language).name} (${r.language})`);
  L.pair('Customer', shown(r.signer && r.signer.name));
  if (r.signer && r.signer.phone) L.pair('Phone', r.signer.phone);
  if (r.signer && r.signer.email) L.pair('Email', r.signer.email);
  if (r.other_signers && r.other_signers.signers) {
    for (const o of r.other_signers.signers) L.pair(`Signer ${o.n}`, `${shown(o.name)} (${shown(o.role_label)})`);
  }
  const dev = [r.device && r.device.make, r.device && r.device.model].filter(Boolean).join(' ');
  L.pair('Device', shown(dev));
  if (r.device && r.device.serial) L.pair('Serial or IMEI', r.device.serial);
  L.pair('Ticket', shown(r.ticket_number));
  L.pair('Signed by', CHANNEL_NAMES[r.channel] || shown(r.channel));
  if (r.offline) L.pair('Signed offline', 'yes, synced later');
  L.pair('Template', `${shown(r.template && r.template.slug)}, version ${shown(r.template && r.template.version)}`);

  if (r.consent) {
    L.heading('Consent to sign on screen');
    L.text(r.consent.text, { size: 9.5 });
    L.gap(2);
    L.text(`Ticked: ${shown(r.consent.checkbox)}`, { size: 9.5 });
    L.text(`Accepted at ${showTime(r.consent.accepted_at)}`, { size: 9, colour: GREY });
  }

  // The last page: how to check this copy, and what happened up to the seal.
  L.newPage();
  L.heading('Record and verification');
  L.pair('Verify code', shown(r.verify_code));
  L.pair('Record id', shown(r.record_id));
  L.gap(4);
  L.text('Record hash (SHA-256)', { font: 'Helvetica-Bold' });
  L.text(hash, { font: 'Courier', size: 9 });
  L.text('Template version hash (SHA-256)', { font: 'Helvetica-Bold' });
  L.text(shown(r.template && r.template.version_hash), { font: 'Courier', size: 9 });
  L.text('Last audit event hash before the seal', { font: 'Helvetica-Bold' });
  L.text(shown(r.last_event_hash), { font: 'Courier', size: 9 });
  L.gap(6);
  L.text('The sealed record is attached inside this file as record.json. Its SHA-256 equals the record hash above. If one character of the record changes, the hash changes. The shop keeps the same record and its audit trail. This copy shows that the document was not changed after it was signed. It is not a certified electronic signature.', { size: 9.5 });

  const sealed = [];
  for (const e of events) { sealed.push(e); if (e.type === 'record.sealed') break; }
  if (sealed.length) {
    L.heading('Audit summary', 11);
    for (const e of sealed) L.text(`${showTime(e.at)}   ${eventName(e.type)}`, { size: 9 });
  }
  if (L.stats.missing) {
    L.gap(6);
    L.text(`${L.stats.missing} character${L.stats.missing === 1 ? '' : 's'} in this record cannot be shown with the fonts in this file, so they appear without their accent marks or as a question mark. The attached record.json holds the exact text.`, { size: 9, colour: GREY });
  }

  const bodyBytes = new TextEncoder().encode(body);
  return {
    bytes: build(L, {
      title: `Signed copy ${shown(r.verify_code)}`, date: pdfDate(r.signed_at), id: hash.slice(0, 32),
      footer: `${shop}. Verify code ${shown(r.verify_code)}.`,
      attachments: [{ name: 'record.json', bytes: bodyBytes, mime: 'application/json', about: 'The sealed record. Its SHA-256 is the record hash.' }],
    }),
    missing: L.stats.missing,
  };
}

// The events a report covers, in the form that is hashed and attached.
const reportEvents = (events) => events.map((e) => ({ seq: e.seq, type: e.type, at: e.at, actor: e.actor || null, data: e.data || {}, prev_hash: e.prev_hash, hash: e.hash }));

// The audit report: every event of one signing in order, with its own hash. made: { at, chain }
// says when the report was made and what the chain check found at that moment.
function auditReport({ hash, verify_code: code, body }, events, { made, shopName, names = {} } = {}) {
  const r = body ? JSON.parse(body) : {};
  const list = reportEvents(events);
  const report = { format: 'openrepair-waivers-audit-report', format_version: 1, record_hash: hash, events: list };
  const reportJson = canonical(report);
  const reportHash = sha256(reportJson);
  const L = new Layout();
  const shop = shown(shopName || (r.shop && r.shop.name));
  L.text(shop, { font: 'Helvetica-Bold', size: 11 });
  L.text('Audit report', { size: 9, colour: GREY });
  L.rule();
  L.pair('Verify code', shown(code));
  L.pair('Record id', shown(r.record_id));
  L.pair('Signed at', showTime(r.signed_at));
  L.pair('Events', String(list.length));
  if (made) {
    L.pair('Report made at', showTime(made.at));
    L.pair('Audit chain check', made.chain && made.chain.ok ? 'intact when this report was made' : `problem found at event ${shown(made.chain && made.chain.first_bad)}`);
  }
  L.gap(4);
  L.text('Record hash (SHA-256)', { font: 'Helvetica-Bold' });
  L.text(shown(hash), { font: 'Courier', size: 9 });
  L.text('Report hash (SHA-256 of the attached events.json)', { font: 'Helvetica-Bold' });
  L.text(reportHash, { font: 'Courier', size: 9 });

  L.heading('Events in order', 11);
  for (const e of list) {
    L.need(40);
    L.text(`${e.seq}. ${eventName(e.type)}`, { font: 'Helvetica-Bold', size: 9.5 });
    L.text(`${showTime(e.at)}, by ${shown(names[e.actor] || e.actor)}`, { size: 9, indent: 14 });
    L.text(`Event hash ${e.hash}`, { font: 'Courier', size: 7.5, indent: 14, colour: GREY });
  }
  L.gap(6);
  L.text('Each event hash covers the event and the hash of the event before it, so a changed, removed or reordered event breaks every hash after it. The attached events.json holds these events with their data. Its SHA-256 is the report hash above.', { size: 9.5 });

  return {
    bytes: build(L, {
      title: `Audit report ${shown(code)}`, date: pdfDate(made ? made.at : r.signed_at), id: reportHash.slice(0, 32),
      footer: `${shop}. Audit report for verify code ${shown(code)}.`,
      attachments: [{ name: 'events.json', bytes: new TextEncoder().encode(reportJson), mime: 'application/json', about: 'The events in this report. Its SHA-256 is the report hash.' }],
    }),
    report_hash: reportHash,
  };
}

module.exports = { signedCopy, auditReport, reportEvents, winBytes, wrap, widthOf, num, pdfDate, EVENT_NAMES };
