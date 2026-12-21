// The public verify page (MVP item 11). Anyone with a verify code can see that a signed record
// exists, when it was signed, which template version it used, its record hash, the types and
// times of its audit events and whether the audit trail is intact. It shows no personal data:
// no name, phone, email, device, serial, ticket number, IP address, signature or void reason.
//
// A wrong code and an unknown code get the same answer, so the page tells nobody which codes
// exist. Every lookup is rate limited per address (src/limits.js: verify_ip, verify_unknown_ip,
// verify_pdf_ip).
//
// The PDF check: a customer drops their copy on the page. The file matches when it is byte for
// byte a copy this shop issued for that code (PDFs are drawn the same way every time, see
// src/pdf.js). When it does not, the page still says whether the sealed record attached inside
// the file (record.json) is the stored record, which helps when a viewer saved the file again.
//
// No parts supplier is named anywhere on this page; test/supplier.test.js checks that.
'use strict';
const crypto = require('node:crypto');
const { get, settingGet } = require('./db');
const { sha256 } = require('./canonical');
const { AppError } = require('./errors');
const limits = require('./limits');
const audit = require('./audit');
const SG = require('./signings');
const { EVENT_NAMES } = require('./pdf');

const MAX_PDF = 5 * 1024 * 1024;
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_RE = new RegExp(`^[${CODE_ALPHABET}]{4}-[${CODE_ALPHABET}]{4}-[${CODE_ALPHABET}]{4}$`);

const WORDING = Object.freeze({
  title: 'Check a signed document',
  intro: 'Enter the verify code printed on a signed copy. This page shows when the document was signed and whether it has been changed since. It shows no personal details.',
  code_label: 'Verify code',
  code_hint: 'It looks like ABCD-EFGH-JKMN.',
  check_button: 'Check',
  not_found: 'We could not find a signed document with this code. Check the code and try again.',
  too_many: 'Too many checks from this connection. Please try again in a few minutes.',
  signed: 'This document was signed on {{time}}. The record kept by the shop matches its record hash, so it has not been changed since it was signed.',
  voided: 'The shop voided this signing on {{time}}. The record below is kept exactly as it was signed.',
  record_bad: 'Warning: the record kept by the shop does not match its record hash. Please contact the shop.',
  chain_ok: 'The shop\'s audit trail is intact, and this record is linked into it.',
  chain_bad: 'Warning: a problem was found in the shop\'s audit trail. Please contact the shop.',
  pdf_title: 'Check a PDF copy',
  pdf_intro: 'Choose or drop the PDF copy you were given. It is checked against the record kept by the shop. Files up to 5 MB.',
  pdf_label: 'PDF copy',
  pdf_noscript: 'Checking a PDF file needs JavaScript. You can also compare the record hash above with the record hash printed on the last page of your copy.',
  pdf_match: 'This file is a copy of the signed document issued by the shop. It has not been changed.',
  pdf_record_only: 'This file is not the exact copy the shop issued. Its pages may have been changed, or a PDF viewer may have saved it again. The signed record attached inside it is unchanged and matches the record hash above.',
  pdf_no_match: 'This file does not match. The record attached inside it is different from the record kept by the shop.',
  pdf_no_record: 'This file does not match. It holds no signed record for this code.',
  pdf_empty: 'Choose a PDF file to check.',
  pdf_too_large: 'This file is larger than 5 MB, so it cannot be a copy from this shop.',
  notice: 'This page checks that a record has not been changed. It does not say whether the document is legally binding.',
});

const fill = (text, time) => text.replace('{{time}}', time);
const showTime = (t) => (t ? String(t).replace('T', ' ').replace(/\.\d+Z$|Z$/, ' UTC') : null);
const shopName = () => settingGet('shop_name') || '';

// ABCD-EFGH-JKMN from any case, with or without dashes and spaces. null when it cannot be a code.
function normalise(input) {
  const s = String(input ?? '').toUpperCase().replace(/[\s-]/g, '').slice(0, 40);
  if (s.length !== 12) return null;
  const code = `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
  return CODE_RE.test(code) ? code : null;
}

// Every answer has these keys, found or not, so a wrong code and an unknown one look the same.
const EMPTY = Object.freeze({
  found: false, code: null, shop: null, status: null, voided_at: null, signed_at: null,
  record_hash: null, record_intact: null, template: null, signature_method: null, channel: null, signers: null,
  chain: null, events: [], message: null, notice: WORDING.notice,
});
const notFound = () => ({ ...EMPTY, shop: shopName(), message: WORDING.not_found });

// The record row for a code. The query runs for malformed codes too, so both take the same path.
function rowFor(code) {
  return get('SELECT id, signing_id, verify_code, body, hash, sealed_at FROM records WHERE verify_code = ?', code || '-');
}

function chainState(record, events) {
  let ok;
  try { ok = audit.quickCheck().ok; } catch { ok = false; }
  // The record holds the hash of the event before it was sealed; that event must be this signing's.
  const linked = events.some((e) => e.hash === record.last_event_hash) && events.some((e) => e.type === 'record.sealed' && e.data && e.data.record_hash);
  return { ok: !!(ok && linked), audit_trail: ok ? 'intact' : 'problem', record_linked: linked };
}

function answerFor(r) {
  const s = get('SELECT id, template_id, status, voided_at FROM signings WHERE id = ?', r.signing_id);
  const rec = JSON.parse(r.body);
  const intact = sha256(r.body) === r.hash;
  const events = SG.eventsOf(r.signing_id);
  const t = s ? get('SELECT name FROM templates WHERE id = ?', s.template_id) : null;
  const voided = s && s.status === 'voided';
  const chain = chainState(rec, events);
  let message = voided ? fill(WORDING.voided, showTime(s.voided_at)) : fill(WORDING.signed, showTime(rec.signed_at));
  if (!intact) message = WORDING.record_bad;
  return {
    ...EMPTY,
    found: true, code: r.verify_code, shop: shopName(), status: voided ? 'voided' : 'signed', voided_at: voided ? s.voided_at : null,
    signed_at: rec.signed_at, record_hash: r.hash, record_intact: intact,
    template: { name: t ? t.name : null, slug: rec.template.slug, version: rec.template.version, version_hash: rec.template.version_hash },
    signature_method: rec.signature?.method || null, channel: rec.channel || null,
    // How many people signed: a count only, never a name or a role.
    signers: 1 + (rec.other_signers?.signers?.length || 0),
    chain,
    // Types and times only: no actor, address, device or event data.
    events: events.map((e) => ({ seq: e.seq, type: e.type, name: EVENT_NAMES[e.type] || e.type, at: e.at })),
    message,
  };
}

// Counts one lookup and returns the record row, or null. Unknown codes count twice: once on
// verify_ip and once on verify_unknown_ip.
function find(input, ip, limit = 'verify_ip') {
  const key = ip || 'unknown';
  limits.check('verify_unknown_ip', key);
  limits.hit(limit, key);
  const code = normalise(input);
  const r = rowFor(code);
  if (!r || !code) { limits.add('verify_unknown_ip', key); return null; }
  return r;
}

// GET /api/verify/:code and the /verify/<code> page.
function lookup(input, ip) {
  const r = find(input, ip);
  return r ? answerFor(r) : notFound();
}

// The API answer: a 404 for a wrong or unknown code and a 429 when limited, each with every key
// of a good answer, so callers can read all three the same way.
function lookupApi(input, ip) {
  let answer;
  try { answer = lookup(input, ip); } catch (e) {
    if (e instanceof AppError && e.status === 429) throw new AppError(WORDING.too_many, 429, e.headers, { ...EMPTY, shop: shopName(), message: WORDING.too_many });
    throw e;
  }
  if (!answer.found) throw new AppError(answer.message, 404, {}, answer);
  return answer;
}

// ---------- the PDF check

const sha256Bytes = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

async function inflate(bytes, max) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  const reader = stream.getReader();
  const parts = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) { await reader.cancel(); return null; }
    parts.push(value);
  }
  const out = new Uint8Array(size); let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// The files attached inside a PDF (embedded file streams), as bytes. Reads plain streams and
// streams with /FlateDecode; anything else is left out. At most 20 files.
async function embeddedFiles(bytes) {
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString('latin1');
  const out = [];
  const re = /<<((?:(?!stream|obj)[\s\S]){0,4000}?)>>\s*stream\r?\n/g;
  let m;
  while ((m = re.exec(text)) && out.length < 20) {
    const dict = m[1];
    if (!/\/Type\s*\/EmbeddedFile\b/.test(dict)) continue;
    const start = m.index + m[0].length;
    let len = null;
    const direct = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dict);
    const ref = /\/Length\s+(\d+)\s+(\d+)\s+R/.exec(dict);
    if (direct) len = Number(direct[1]);
    else if (ref) { const o = new RegExp(`(?:^|\\s)${ref[1]}\\s+${ref[2]}\\s+obj\\s*(\\d+)\\s*endobj`).exec(text); if (o) len = Number(o[1]); }
    if (len === null || start + len > bytes.length || text.slice(start + len, start + len + 12).trim().slice(0, 9) !== 'endstream') {
      const end = text.indexOf('endstream', start);
      if (end < 0) continue;
      len = end - start;
      if (text[start + len - 1] === '\n') len -= 1;
      if (text[start + len - 1] === '\r') len -= 1;
    }
    let data = bytes.subarray(start, start + len);
    const filter = /\/Filter\s*(\[\s*)?\/(\w+)/.exec(dict);
    if (filter) {
      if (filter[2] !== 'FlateDecode') continue;
      try { data = await inflate(data, MAX_PDF * 4); } catch { data = null; }
      if (!data) continue;
    }
    out.push(data);
  }
  return out;
}

// POST /api/verify/:code/check with the PDF file as the request body.
async function checkPdf(input, bytes, ip) {
  const key = ip || 'unknown';
  const limited = (e) => (e instanceof AppError && e.status === 429 ? new AppError(WORDING.too_many, 429, e.headers, { ...EMPTY, shop: shopName(), message: WORDING.too_many, pdf: null }) : e);
  try { limits.check('verify_pdf_ip', key); } catch (e) { throw limited(e); }
  if (bytes && bytes.length > MAX_PDF) { limits.add('verify_pdf_ip', key); throw new AppError(WORDING.pdf_too_large, 413); }
  let r;
  try { r = find(input, ip, 'verify_pdf_ip'); } catch (e) { throw limited(e); }
  if (!r) { const nf = notFound(); throw new AppError(nf.message, 404, {}, { ...nf, pdf: null }); }
  const answer = answerFor(r);
  if (!bytes || !bytes.length) throw new AppError(WORDING.pdf_empty);
  const fileHash = sha256Bytes(bytes);
  // The copies this shop gives out for this record: as signed, and as voided when it was voided later.
  const s = get('SELECT * FROM signings WHERE id = ?', r.signing_id);
  const copies = [SG.copyFor(r, { ...s, status: 'completed' })];
  if (s.status === 'voided') copies.push(SG.copyFor(r, s));
  // Copies drawn before the bundled font came in (0.1.0 and the first phase 4 builds) used the
  // standard fonts for every letter. They are still copies this shop gave out, so they still match.
  for (const c of [...copies]) if (c.fonts === 'bundled') copies.push(SG.copyFor(r, { ...s, status: c === copies[0] ? 'completed' : s.status }, { fonts: 'standard' }));
  let result;
  if (copies.some((c) => sha256Bytes(c.bytes) === fileHash)) result = 'match';
  else {
    const files = await embeddedFiles(bytes);
    if (files.some((f) => sha256Bytes(f) === r.hash)) result = 'record_only';
    else result = files.length ? 'no_match' : 'no_record';
  }
  return { ...answer, pdf: { result, match: result === 'match', file_hash: fileHash, message: WORDING[`pdf_${result}`] } };
}

// ---------- the page, drawn on the server so it works with scripts blocked (apart from the PDF check)

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const METHOD = { drawn: 'Drawn signature', typed: 'Typed name with a confirm step' };
const CHANNEL = { link: 'Link', qr: 'QR code', kiosk: 'Shop tablet' };

function page({ answer = null, code = '', status = 200, limited = false } = {}) {
  const shop = answer?.shop || shopName();
  const parts = [];
  parts.push(`<h1>${esc(WORDING.title)}</h1>`);
  if (shop) parts.push(`<p class="muted">${esc(shop)}</p>`);
  parts.push(`<p>${esc(WORDING.intro)}</p>`);
  parts.push(`<form method="get" action="/verify" class="verify-form"><label for="code">${esc(WORDING.code_label)}</label><input id="code" name="code" value="${esc(code)}" autocomplete="off" autocapitalize="characters" spellcheck="false" aria-describedby="code-hint" maxlength="40"><span id="code-hint" class="muted small">${esc(WORDING.code_hint)}</span><button type="submit">${esc(WORDING.check_button)}</button></form>`);
  if (limited) parts.push(`<p class="verify-status bad" role="status">${esc(WORDING.too_many)}</p>`);
  else if (answer && !answer.found) parts.push(`<p class="verify-status bad" role="status">${esc(answer.message)}</p>`);
  else if (answer) {
    const good = answer.record_intact && answer.chain.ok && answer.status === 'signed';
    parts.push(`<p class="verify-status ${good ? 'good' : answer.record_intact ? 'warn' : 'bad'}" role="status">${esc(answer.message)}</p>`);
    const rows = [
      ['Verify code', `<code>${esc(answer.code)}</code>`],
      ['Status', answer.status === 'voided' ? `Voided on ${esc(showTime(answer.voided_at))}` : 'Signed'],
      ['Signed', esc(showTime(answer.signed_at))],
      ['Document', `${esc(answer.template.name || answer.template.slug)}, version ${esc(answer.template.version)}`],
      ['Template version hash', `<code class="hash">${esc(answer.template.version_hash)}</code>`],
      ['Record hash (SHA-256)', `<code class="hash">${esc(answer.record_hash)}</code>`],
      ['Signed with', esc(METHOD[answer.signature_method] || 'Unknown')],
      ['Signed on', esc(CHANNEL[answer.channel] || 'Unknown')],
      ...(answer.signers > 1 ? [['People who signed', esc(answer.signers)]] : []),
    ];
    parts.push(`<dl class="verify-facts">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl>`);
    parts.push(`<p class="${answer.chain.ok ? 'good-text' : 'bad-text'}">${esc(answer.chain.ok ? WORDING.chain_ok : WORDING.chain_bad)}</p>`);
    parts.push('<h2>Audit events for this document</h2>');
    parts.push(`<table class="verify-events"><thead><tr><th scope="col">No.</th><th scope="col">Time</th><th scope="col">Event</th></tr></thead><tbody>${answer.events.map((e) => `<tr><td>${esc(e.seq)}</td><td>${esc(showTime(e.at))}</td><td>${esc(e.name)}</td></tr>`).join('')}</tbody></table>`);
    parts.push(`<section class="verify-pdf" id="pdf-check" data-code="${esc(answer.code)}" aria-labelledby="pdf-title"><h2 id="pdf-title">${esc(WORDING.pdf_title)}</h2><p>${esc(WORDING.pdf_intro)}</p>`
      + `<div class="drop" id="drop" hidden><label for="pdf">${esc(WORDING.pdf_label)}</label><input type="file" id="pdf" accept="application/pdf,.pdf"></div>`
      + `<p id="pdf-result" class="verify-status" role="status" aria-live="polite" hidden></p>`
      + `<noscript><p class="muted">${esc(WORDING.pdf_noscript)}</p></noscript></section>`);
  }
  parts.push(`<p class="muted small">${esc(WORDING.notice)}</p>`);
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <meta name="referrer" content="no-referrer">
  <title>${esc(WORDING.title)}</title>
  <link rel="stylesheet" href="/app.css">
  <link rel="stylesheet" href="/verify.css">
  <script src="/verify.js" defer></script>
</head>
<body class="verify">
  <main id="main" class="verify-main">
${parts.join('\n')}
  </main>
</body>
</html>
`;
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

// The /verify and /verify/<code> pages. /verify?code=... (the form) moves to /verify/<code>.
function handlePage(request, path, ip) {
  const url = new URL(request.url);
  if (path === '/verify' || path === '/verify/') {
    const q = url.searchParams.get('code');
    if (q !== null && q.trim()) {
      const code = normalise(q);
      const to = code ? `/verify/${code}` : `/verify/${encodeURIComponent(q.trim().slice(0, 40))}`;
      return new Response(null, { status: 303, headers: { Location: to } });
    }
    return page();
  }
  let raw;
  try { raw = decodeURIComponent(path.slice('/verify/'.length)); } catch { raw = ''; }
  const shown = normalise(raw) || raw.slice(0, 40);
  try {
    const answer = lookup(raw, ip);
    return page({ answer, code: shown, status: answer.found ? 200 : 404 });
  } catch (e) {
    if (e instanceof AppError && e.status === 429) {
      const res = page({ code: shown, status: 429, limited: true });
      for (const [k, v] of Object.entries(e.headers || {})) res.headers.set(k, v);
      return res;
    }
    throw e;
  }
}

module.exports = { WORDING, EMPTY, MAX_PDF, normalise, lookup, lookupApi, checkPdf, embeddedFiles, handlePage, page };
