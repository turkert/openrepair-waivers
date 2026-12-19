// Search for the signings archive (MVP item 7).
//
// Each signing gets a few short search terms in signing_search: the words of the customer name,
// the words of the email address, the words of the names of other signers, the phone digits, the serial or IMEI, the ticket number and the
// device make and model. A search looks each word up as a prefix of a term, through the primary key
// of signing_search, so a search reads only the matching rows and never the whole table.
//
// Terms are folded the same way as queries: Unicode NFKD, accents removed, lower case, and the
// Turkish dotless i read as i. So "Gul" finds "Gül" and "SAM" finds "Sam". For phone numbers and
// serials the endings of 4 digits or more are stored too, so "0100" finds "555 0100".
const { all, run, tx, kvGet, kvSet } = require('./db');
const { now } = require('./clock');

const MIN_SUFFIX = 4;
const MAX_TERM = 64;
const MAX_WORDS = 8;

function fold(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/ı/g, 'i')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const words = (text) => fold(text).split(' ').filter(Boolean).map((w) => w.slice(0, MAX_TERM));

// Endings of a run of letters and digits: "5550100" gives 5550100, 550100, 50100, 0100.
function endings(compact) {
  const out = [];
  for (let i = 0; i <= compact.length - MIN_SUFFIX; i++) out.push(compact.slice(i, i + MAX_TERM));
  return out;
}

// Every term for one signing row.
function termsOf(s) {
  const t = new Set();
  for (const w of words(s.customer_name)) t.add(w);
  for (const w of words(s.customer_email)) t.add(w);
  // Other people signing (phase 4): their names find the signing too.
  if (s.cosigners) for (const x of JSON.parse(s.cosigners)) for (const w of words(x.name)) t.add(w);
  const phone = String(s.customer_phone ?? '').replace(/\D/g, '');
  if (phone) { t.add(phone.slice(0, MAX_TERM)); for (const e of endings(phone)) t.add(e); }
  const serial = fold(s.device_serial).replace(/ /g, '');
  if (serial) { t.add(serial.slice(0, MAX_TERM)); for (const e of endings(serial)) t.add(e); }
  for (const w of words(s.device_serial)) t.add(w);
  const ticket = fold(s.ticket_number).replace(/ /g, '');
  if (ticket) t.add(ticket.slice(0, MAX_TERM));
  for (const w of words(s.ticket_number)) t.add(w);
  for (const w of words(s.device_make)) t.add(w);
  for (const w of words(s.device_model)) t.add(w);
  const model = fold(s.device_model).replace(/ /g, '');
  if (model) t.add(model.slice(0, MAX_TERM));
  return [...t];
}

function indexSigning(s) {
  for (const term of termsOf(s)) run('INSERT OR IGNORE INTO signing_search (term, signing_id) VALUES (?, ?)', term, s.id);
}

// The words of a query. A query made only of digits and phone punctuation is one word, so
// "555 0100" and "(555) 0100" both look up 5550100.
function queryWords(q) {
  const text = String(q ?? '').slice(0, 200);
  if (/^[\d\s+().-]+$/.test(text) && /\d/.test(text)) return [text.replace(/\D/g, '').slice(0, MAX_TERM)];
  return [...new Set(words(text))].slice(0, MAX_WORDS);
}

// Index signings made before the search table existed. Runs once, in pages.
function backfill() {
  if (kvGet('search_indexed_v1')) return 0;
  let n = 0;
  tx(() => {
    if (kvGet('search_indexed_v1')) return;
    let after = 0;
    for (;;) {
      const rows = all('SELECT * FROM signings WHERE id > ? ORDER BY id LIMIT 200', after);
      if (!rows.length) break;
      for (const s of rows) indexSigning(s);
      n += rows.length;
      after = rows[rows.length - 1].id;
    }
    kvSet('search_indexed_v1', new Date(now()).toISOString());
  });
  return n;
}

module.exports = { fold, termsOf, indexSigning, queryWords, backfill };
