// Connectors (MVP items 13, 14 and 16): webhooks, the customer's signed copy by email, and a note
// on the OpenRepairPOS ticket. Every one of them is set up by the shop; with nothing set up, the
// app sends nothing anywhere.
//
// Each outgoing delivery is one row in outbox, written in the same transaction as the step it
// follows, so a crash cannot lose it. runDue() sends what is due: on Cloudflare from the Durable
// Object alarm, on Node.js every 30 seconds and right after a response. A signing response never
// waits for a delivery.
//
// Webhooks follow the Standard Webhooks shape: a fixed id per event (X-OpenRepair-Waivers-Id), the
// time of this try (X-OpenRepair-Waivers-Timestamp) and X-OpenRepair-Waivers-Signature, which is
// sha256= plus the HMAC SHA-256 hex of "id.timestamp.body" with the endpoint's secret. Eight tries
// over about 45 hours, redirects not followed, a 10 second timeout, 410 Gone pauses the endpoint.
//
// No connector can add, change or hide a parts supplier, and no payload carries one.
const crypto = require('node:crypto');
const { all, get, run, tx } = require('./db');
const { AppError } = require('./errors');
const { now } = require('./clock');
const { canonical } = require('./canonical');
const random = require('./random');
const audit = require('./audit');
const settings = require('./settings');

const iso = (t = now()) => new Date(t).toISOString();

const EVENTS = Object.freeze(['signing.created', 'signing.sent', 'signing.opened', 'signing.completed', 'signing.voided', 'signing.expired', 'template.published']);

// Wait before each try, in ms. Try 1 goes right away. From try 2 on, up to 10 percent extra.
const WEBHOOK_WAITS = Object.freeze([0, 60e3, 5 * 60e3, 30 * 60e3, 2 * 3600e3, 6 * 3600e3, 12 * 3600e3, 24 * 3600e3]);
const OTHER_WAITS = Object.freeze([0, 60e3, 10 * 60e3, 60 * 60e3]);
const TIMEOUT_MS = 10e3;
const LEASE_MS = 2 * 60e3;
const PAUSE_AFTER = 3;
const LOG_DAYS = 30;
const MAX_WEBHOOKS = 20;

const waitsOf = (kind) => (kind === 'webhook' ? WEBHOOK_WAITS : OTHER_WAITS);
function jitter(ms) {
  if (!ms) return 0;
  const r = random.bytes(2).readUInt16BE(0) / 65536;
  return Math.floor(ms * 0.1 * r);
}

const { privateHost, checkUrl } = require('./outbound');

// ---------- webhooks

function webhookOut(w) {
  return {
    id: w.id, url: w.url, events: JSON.parse(w.events), active: !!w.active, paused_reason: w.paused_reason,
    created_at: w.created_at,
    failed: get("SELECT COUNT(*) AS n FROM outbox WHERE kind = 'webhook' AND target_id = ? AND state = 'failed'", w.id).n,
  };
}
function findWebhook(id) {
  const w = get('SELECT * FROM webhooks WHERE id = ? AND deleted_at IS NULL', Number(id));
  if (!w) throw new AppError('Webhook not found', 404);
  return w;
}
function cleanEvents(list) {
  if (list === undefined) return [...EVENTS];
  if (!Array.isArray(list) || !list.length) throw new AppError('Pick at least one event');
  for (const e of list) if (!EVENTS.includes(e)) throw new AppError(`Unknown event ${e}. Events: ${EVENTS.join(', ')}`);
  return [...new Set(list)];
}

const listWebhooks = () => all('SELECT * FROM webhooks WHERE deleted_at IS NULL ORDER BY id').map(webhookOut);

// The secret is shown once, here. It is needed to sign each delivery, so it is kept, but no route
// returns it again.
function createWebhook(body, who) {
  const url = checkUrl(body.url, 'Webhook address');
  const events = cleanEvents(body.events);
  if (get('SELECT COUNT(*) AS n FROM webhooks WHERE deleted_at IS NULL').n >= MAX_WEBHOOKS) throw new AppError(`At most ${MAX_WEBHOOKS} webhooks`);
  const secret = `whsec_${random.bytes(24).toString('base64url')}`;
  const r = run('INSERT INTO webhooks (url, events, secret, created_by, created_at) VALUES (?, ?, ?, ?, ?)', url, JSON.stringify(events), secret, audit.actorOf(who), iso());
  return { webhook: webhookOut(findWebhook(r.lastInsertRowid)), secret };
}

function updateWebhook(id, body) {
  const w = findWebhook(id);
  return tx(() => {
    if (body.url !== undefined) run('UPDATE webhooks SET url = ? WHERE id = ?', checkUrl(body.url, 'Webhook address'), w.id);
    if (body.events !== undefined) run('UPDATE webhooks SET events = ? WHERE id = ?', JSON.stringify(cleanEvents(body.events)), w.id);
    if (body.active !== undefined) {
      if (typeof body.active !== 'boolean') throw new AppError('active must be true or false');
      run('UPDATE webhooks SET active = ?, paused_reason = ?, fail_streak = 0 WHERE id = ?', body.active ? 1 : 0, body.active ? null : 'Paused by staff', w.id);
    }
    return webhookOut(findWebhook(w.id));
  });
}

function deleteWebhook(id) {
  const w = findWebhook(id);
  return tx(() => {
    run('UPDATE webhooks SET deleted_at = ?, active = 0 WHERE id = ?', iso(), w.id);
    run("UPDATE outbox SET state = 'cancelled', done_at = ? WHERE kind = 'webhook' AND target_id = ? AND state = 'pending'", iso(), w.id);
    return { ok: true };
  });
}

// A test delivery, so the shop can check its endpoint.
function pingWebhook(id) {
  const w = findWebhook(id);
  return tx(() => ({ delivery: queueOne('webhook', w.id, 'ping', null, { message: 'Test delivery from OpenRepair Waivers' }) }));
}

function queueOne(kind, targetId, event, signingId, data) {
  const deliveryId = `dlv_${random.hex(12)}`;
  const created = iso();
  const payload = kind === 'webhook' ? { id: deliveryId, type: event, created_at: created, data } : data;
  const r = run(`INSERT INTO outbox (kind, target_id, delivery_id, event, signing_id, payload, next_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, kind, targetId, deliveryId, event, signingId, canonical(payload), created, created);
  return { id: Number(r.lastInsertRowid), delivery_id: deliveryId };
}

// What a webhook says about a signing: ids, status, template and ticket number. No customer name,
// phone, email or signature: an endpoint that needs them reads the record with an API key.
function signingData(s, extra = {}) {
  return {
    signing: {
      id: s.id, status: s.status, channel: s.channel, ticket_number: s.ticket_number ?? null,
      template: { slug: s.template_slug, version: s.version, version_hash: s.version_hash },
      created_at: s.created_at, completed_at: s.completed_at ?? null,
    },
    ...extra,
  };
}

// Queue one delivery per active webhook that listens to this event. Runs inside the caller's
// transaction, next to the audit event.
function emit(event, { signing = null, extra = {} } = {}) {
  if (!EVENTS.includes(event)) throw new Error(`Unknown webhook event ${event}`);
  const hooks = all('SELECT id, events FROM webhooks WHERE active = 1 AND deleted_at IS NULL');
  for (const w of hooks) {
    if (!JSON.parse(w.events).includes(event)) continue;
    queueOne('webhook', w.id, event, signing ? signing.id : null, signing ? signingData(signing, extra) : extra);
  }
}

// After a record is sealed: the customer's copy by email, and the OpenRepairPOS ticket note.
function afterSeal(s, rec, origin) {
  const verifyUrl = `${origin || ''}/verify/${rec.verify_code}`;
  if (s.customer_email && settings.emailReady() && settings.onOff('email_send_copy', true)) {
    queueOne('email', null, 'copy', s.id, { record_id: rec.id, verify_url: verifyUrl });
  }
  if (s.ticket_number && settings.posReady()) {
    queueOne('pos', null, 'ticket_note', s.id, { record_id: rec.id, ticket_number: s.ticket_number, verify_url: verifyUrl, record_hash: rec.hash, verify_code: rec.verify_code });
  }
}

// ---------- sending

function sign(secret, id, ts, body) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(`${id}.${ts}.${body}`).digest('hex');
}

async function send(fetchImpl, url, init) {
  const t0 = now();
  let res;
  try {
    res = await fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    const timeout = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    return { code: null, error: timeout ? 'Timed out after 10 seconds' : 'Could not connect', ms: now() - t0 };
  }
  let text = '';
  try { text = await res.text(); } catch { text = ''; }
  return { code: res.status, ok: res.status >= 200 && res.status < 300, text, ms: now() - t0, redirect: res.status >= 300 && res.status < 400 };
}

const resendUrl = () => (typeof process !== 'undefined' && process.env && process.env.RESEND_API_URL) || 'https://api.resend.com/emails';

async function deliverWebhook(row, fetchImpl) {
  const w = get('SELECT * FROM webhooks WHERE id = ?', row.target_id);
  if (!w || w.deleted_at) return { cancel: true, error: 'Webhook removed' };
  if (!w.active) return { cancel: true, error: 'Webhook paused' };
  const ts = Math.floor(now() / 1000);
  const r = await send(fetchImpl, w.url, {
    method: 'POST', body: row.payload,
    headers: {
      'Content-Type': 'application/json', 'User-Agent': 'OpenRepair-Waivers-Webhooks',
      'X-OpenRepair-Waivers-Id': row.delivery_id, 'X-OpenRepair-Waivers-Timestamp': String(ts),
      'X-OpenRepair-Waivers-Event': row.event, 'X-OpenRepair-Waivers-Signature': sign(w.secret, row.delivery_id, ts, row.payload),
    },
  });
  if (r.code === 410) return { ...r, cancel: true, pause: 'The endpoint answered 410 Gone' };
  if (r.redirect) return { ...r, ok: false, error: 'Redirects are not followed' };
  return r;
}

// Lazy, so this file and src/signings.js can load each other.
const signingsModule = () => require('./signings');

async function deliverEmail(row, fetchImpl) {
  const key = settings.secret('resend_api_key');
  const from = settings.get('SELECT value FROM settings WHERE key = ?', 'email_from')?.value;
  if (!key || !from) return { cancel: true, error: 'Email is not set up' };
  const p = JSON.parse(row.payload);
  const SG = signingsModule();
  let message;
  if (row.event === 'copy') {
    const rec = get('SELECT * FROM records WHERE id = ?', p.record_id);
    const s = rec && get('SELECT * FROM signings WHERE id = ?', rec.signing_id);
    if (!rec || !s || !s.customer_email) return { cancel: true, error: 'Nothing to send' };
    const pdf = SG.copyFor(rec, s);
    const shop = SG.shopNameOf();
    message = {
      to: [s.customer_email],
      subject: `Your signed copy from ${shop}`,
      text: `Hello ${s.customer_name},\n\nThank you for signing with ${shop}. Your signed copy is attached as a PDF.\n\nVerify code: ${rec.verify_code}\nCheck it any time at ${p.verify_url}\n\n${shop}`,
      attachments: [{ filename: `signed-copy-${rec.verify_code}.pdf`, content: Buffer.from(pdf.bytes).toString('base64') }],
    };
  } else return { cancel: true, error: 'Unknown email' };
  const reply = settings.get('SELECT value FROM settings WHERE key = ?', 'email_reply_to')?.value;
  const body = JSON.stringify({ from, ...message, ...(reply ? { reply_to: reply } : {}) });
  const r = await send(fetchImpl, resendUrl(), { method: 'POST', body, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` } });
  if (r.ok) r.after = () => audit.append('copy.sent', { signing_id: row.signing_id, data: { record_id: p.record_id, via: 'email' } });
  if (r.code === 401 || r.code === 403) { r.error = 'The email provider refused the key. Check it in Settings, Email.'; r.cancel = true; }
  return r;
}

// OpenRepairPOS: find the ticket by its number, then add an internal note with the verify link and
// the record hash (POST /api/tickets/:id/notes, the attachment point OpenRepairPOS has today).
async function deliverPos(row, fetchImpl) {
  const base = settings.get('SELECT value FROM settings WHERE key = ?', 'pos_url')?.value;
  const key = settings.secret('pos_api_key');
  if (!base || !key) return { cancel: true, error: 'OpenRepairPOS is not linked' };
  const p = JSON.parse(row.payload);
  const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'User-Agent': 'OpenRepair-Waivers' };
  const found = await send(fetchImpl, `${base}/api/tickets?q=${encodeURIComponent(p.ticket_number)}&limit=20`, { method: 'GET', headers });
  if (!found.ok) return { ...found, error: found.error || `OpenRepairPOS answered ${found.code} to the ticket search` };
  let list = [];
  try { const j = JSON.parse(found.text); list = Array.isArray(j) ? j : (j.tickets || j.items || []); } catch { list = []; }
  const want = String(p.ticket_number).trim().toLowerCase();
  const ticket = list.find((t) => String(t.number ?? '').trim().toLowerCase() === want);
  if (!ticket) return { ...found, ok: false, error: `Ticket ${p.ticket_number} was not found in OpenRepairPOS` };
  const note = `Signed document: verify code ${p.verify_code}. Check it at ${p.verify_url} . Record hash ${p.record_hash}. Added by OpenRepair Waivers.`;
  const r = await send(fetchImpl, `${base}/api/tickets/${encodeURIComponent(ticket.id)}/notes`, { method: 'POST', headers, body: JSON.stringify({ type: 'internal', body: note }) });
  if (!r.ok && !r.error) r.error = `OpenRepairPOS answered ${r.code} to the note`;
  if (r.ok) r.after = () => audit.append('pos.attached', { signing_id: row.signing_id, data: { record_id: p.record_id, ticket_id: Number(ticket.id) || null } });
  return r;
}

const DELIVER = { webhook: deliverWebhook, email: deliverEmail, pos: deliverPos };

let running = null;
// Send what is due. Returns how many rows were tried. Never throws.
async function runDue({ fetch: fetchImpl = globalThis.fetch, max = 20 } = {}) {
  if (running) return running;
  running = (async () => {
    let n = 0;
    try {
      housekeeping();
      const rows = all("SELECT * FROM outbox WHERE state = 'pending' AND next_at <= ? ORDER BY next_at, id LIMIT ?", iso(), max);
      for (const row of rows) {
        // Claim the row first, so a second runner (or a crash) cannot send it twice right away.
        const claimed = run("UPDATE outbox SET tries = tries + 1, next_at = ? WHERE id = ? AND state = 'pending' AND tries = ?", iso(now() + LEASE_MS), row.id, row.tries);
        if (!claimed.changes) continue;
        const tryNo = row.tries + 1;
        let r;
        try { r = await DELIVER[row.kind](row, fetchImpl); } catch (e) { r = { error: 'Failed: ' + String(e && e.message || e).slice(0, 150) }; }
        finish(row, tryNo, r);
        n++;
      }
    } catch (e) {
      console.error('Outbox run failed:', e && e.message);
    }
    return n;
  })();
  try { return await running; } finally { running = null; }
}

function finish(row, tryNo, r) {
  const at = iso();
  const error = r.ok ? null : String(r.error || (r.code ? `Answered ${r.code}` : 'Failed')).slice(0, 200);
  tx(() => {
    run('INSERT INTO delivery_log (outbox_id, try, at, code, error, ms) VALUES (?, ?, ?, ?, ?, ?)', row.id, tryNo, at, r.code ?? null, error, r.ms ?? null);
    if (r.ok) {
      run("UPDATE outbox SET state = 'sent', done_at = ?, last_code = ?, last_error = NULL, last_ms = ? WHERE id = ?", at, r.code ?? null, r.ms ?? null, row.id);
      if (row.kind === 'webhook') run('UPDATE webhooks SET fail_streak = 0 WHERE id = ?', row.target_id);
      if (r.after) r.after();
      return;
    }
    const waits = waitsOf(row.kind);
    if (r.cancel || tryNo >= waits.length) {
      run(`UPDATE outbox SET state = ?, done_at = ?, last_code = ?, last_error = ?, last_ms = ? WHERE id = ?`, r.cancel && !r.pause ? 'cancelled' : 'failed', at, r.code ?? null, error, r.ms ?? null, row.id);
      if (row.kind === 'webhook') {
        if (r.pause) run('UPDATE webhooks SET active = 0, paused_reason = ? WHERE id = ?', r.pause, row.target_id);
        else if (!r.cancel) {
          run('UPDATE webhooks SET fail_streak = fail_streak + 1 WHERE id = ?', row.target_id);
          run("UPDATE webhooks SET active = 0, paused_reason = ? WHERE id = ? AND fail_streak >= ?", `${PAUSE_AFTER} events in a row failed every try`, row.target_id, PAUSE_AFTER);
        }
      }
      return;
    }
    const wait = waits[tryNo] + jitter(waits[tryNo]);
    run('UPDATE outbox SET next_at = ?, last_code = ?, last_error = ?, last_ms = ? WHERE id = ?', iso(now() + wait), r.code ?? null, error, r.ms ?? null, row.id);
  });
}

// Old delivery log rows go after 30 days; client details are blanked when the shop set a period.
let lastTrimDay = null;
function housekeeping() {
  run('DELETE FROM delivery_log WHERE at < ?', iso(now() - LOG_DAYS * 86400e3));
  const days = Number(settings.get('SELECT value FROM settings WHERE key = ?', 'client_details_days')?.value) || 0;
  const today = iso().slice(0, 10);
  if (days > 0 && lastTrimDay !== today) {
    lastTrimDay = today;
    const cut = iso(now() - days * 86400e3);
    if (get('SELECT 1 AS x FROM events WHERE at < ? AND (ip IS NOT NULL OR user_agent IS NOT NULL) LIMIT 1', cut)) audit.trimClientDetails(cut);
  }
}

// The earliest time something is due, for the Durable Object alarm. null when nothing waits.
function nextDue() {
  return get("SELECT MIN(next_at) AS t FROM outbox WHERE state = 'pending'")?.t || null;
}

// ---------- delivery log for staff

function deliveries({ signing_id, state, kind, limit } = {}) {
  const where = []; const vals = [];
  if (signing_id) { where.push('signing_id = ?'); vals.push(Number(signing_id)); }
  if (state) { where.push('state = ?'); vals.push(String(state)); }
  if (kind) { where.push('kind = ?'); vals.push(String(kind)); }
  const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const rows = all(`SELECT id, kind, target_id, delivery_id, event, signing_id, state, tries, next_at, last_code, last_error, last_ms, created_at, done_at
    FROM outbox ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`, ...vals, n);
  return {
    deliveries: rows.map((r) => ({ ...r, tries_log: all('SELECT try, at, code, error, ms FROM delivery_log WHERE outbox_id = ? ORDER BY id', r.id) })),
    failed: get("SELECT COUNT(*) AS n FROM outbox WHERE state = 'failed'").n,
  };
}

// Retry now: a fresh run of tries for a failed delivery.
function retry(id) {
  const r = get('SELECT * FROM outbox WHERE id = ?', Number(id));
  if (!r) throw new AppError('Delivery not found', 404);
  if (r.state !== 'failed' && r.state !== 'cancelled') throw new AppError('Only a failed delivery can be retried', 409);
  if (r.kind === 'webhook') {
    const w = get('SELECT * FROM webhooks WHERE id = ?', r.target_id);
    if (!w || w.deleted_at) throw new AppError('That webhook was removed', 409);
    if (!w.active) run('UPDATE webhooks SET active = 1, paused_reason = NULL, fail_streak = 0 WHERE id = ?', w.id);
  }
  run("UPDATE outbox SET state = 'pending', tries = 0, next_at = ?, done_at = NULL WHERE id = ?", iso(), r.id);
  return { ok: true };
}

module.exports = {
  EVENTS, WEBHOOK_WAITS, OTHER_WAITS, TIMEOUT_MS, privateHost, checkUrl, sign,
  listWebhooks, createWebhook, updateWebhook, deleteWebhook, pingWebhook,
  emit, afterSeal, runDue, nextDue, deliveries, retry, signingData,
};
