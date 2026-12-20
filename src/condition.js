// Device condition record (phase 4, 2026-12-13): what staff write down about a device when it comes
// in. Whether it turns on, visible damage by area with a short note, the functions that could not
// be checked, staff notes for the customer, and photos.
//
// Staff can change it until the customer agrees to sign on screen. From then on it is locked. The
// customer sees it above the document and ticks one box to say they checked it. On sealing, the
// record gets a condition section: every value with the label the customer saw, the hash of the
// wording, and the SHA-256 of each photo, so the photos are bound to the sealed record without
// putting the image bytes into it.
//
// Photos are JPEG only (the staff app turns any camera photo into a JPEG before upload), stored as
// base64 in condition_photos, at most 8 per signing and 600 KB each. A photo is never removed once
// its signing is locked. Event data holds ids, counts and hashes only.
//
// No parts supplier is named here, on the customer side or in the record.
'use strict';
const crypto = require('node:crypto');
const { get, all, run } = require('./db');
const { AppError } = require('./errors');
const { now } = require('./clock');
const { canonical, sha256 } = require('./canonical');
const W = require('./sign-wording');

const POWER = Object.freeze(Object.keys(W.CONDITION.power));
const AREAS = Object.freeze(Object.keys(W.CONDITION.areas));
const FUNCTIONS = Object.freeze(Object.keys(W.CONDITION.functions));
const LIMITS = Object.freeze({ note: 200, notes: 1000, photos: 8, photo_bytes: 600 * 1024, photo_side: 8000 });
const EDITABLE = ['draft', 'sent', 'opened'];

const iso = () => new Date(now()).toISOString();

function cleanLine(value, what, max) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new AppError(`${what} must be text`);
  const multi = max === LIMITS.notes;
  let t = value.normalize('NFC');
  t = multi ? t.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim() : t.replace(/\s+/g, ' ').trim();
  if (!t) return null;
  if (t.length > max) throw new AppError(`${what} is longer than ${max} characters`);
  // eslint-disable-next-line no-control-regex
  if ((multi ? /[\u0000-\u0009\u000b-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/).test(t)) throw new AppError(`${what} holds a control character`);
  return t;
}

// Checks what staff sent and returns the stored form, or null for no condition. Order is fixed by
// the area and function lists, so the same choices always give the same stored text.
function clean(input) {
  if (input === undefined || input === null) return null;
  if (typeof input !== 'object' || Array.isArray(input)) throw new AppError('condition must be an object');
  for (const k of Object.keys(input)) {
    if (!['power_on', 'damage', 'untested', 'notes'].includes(k)) throw new AppError(`condition.${k} is not a condition field`);
  }
  const power = input.power_on ?? 'not_tested';
  if (!POWER.includes(power)) throw new AppError(`condition.power_on must be one of ${POWER.join(', ')}`);
  const damageIn = input.damage ?? [];
  if (!Array.isArray(damageIn)) throw new AppError('condition.damage must be a list');
  const byArea = new Map();
  for (const d of damageIn) {
    const area = typeof d === 'string' ? d : d && d.area;
    if (!AREAS.includes(area)) throw new AppError(`Unknown damage area. Use one of ${AREAS.join(', ')}`);
    if (byArea.has(area)) throw new AppError(`Damage area ${area} is listed twice`);
    byArea.set(area, cleanLine(typeof d === 'string' ? null : d.note, `The note for ${W.CONDITION.areas[area]}`, LIMITS.note));
  }
  if (byArea.has('other') && !byArea.get('other')) throw new AppError('Add a short note for the damage marked Other');
  const untestedIn = input.untested ?? [];
  if (!Array.isArray(untestedIn)) throw new AppError('condition.untested must be a list');
  for (const f of untestedIn) if (!FUNCTIONS.includes(f)) throw new AppError(`Unknown function. Use one of ${FUNCTIONS.join(', ')}`);
  if (new Set(untestedIn).size !== untestedIn.length) throw new AppError('A function is listed twice');
  return {
    power_on: power,
    damage: AREAS.filter((a) => byArea.has(a)).map((a) => ({ area: a, note: byArea.get(a) })),
    untested: FUNCTIONS.filter((f) => untestedIn.includes(f)),
    notes: cleanLine(input.notes, 'Staff notes on the condition', LIMITS.notes),
  };
}

const photosOf = (signingId) => all('SELECT id, sha256, type, width, height, bytes, added_at FROM condition_photos WHERE signing_id = ? ORDER BY id', signingId);
const stored = (s) => (s.condition ? JSON.parse(s.condition) : null);
const has = (s) => !!s.condition || photosOf(s.id).length > 0;

// Changes are allowed while the customer has not agreed to sign on screen yet.
function assertEditable(s) {
  if (!EDITABLE.includes(s.status) || s.consent_at) {
    throw new AppError('The device condition is locked: the customer has already started signing. Add a staff note instead.', 409);
  }
}

// What staff see, and what the API returns: the stored values plus photo details without bytes.
function forStaff(s) {
  return { ...(stored(s) || {}), set: !!s.condition, photos: photosOf(s.id).map((p) => ({ id: p.id, sha256: p.sha256, width: p.width, height: p.height, bytes: p.bytes, added_at: p.added_at })), locked: !EDITABLE.includes(s.status) || !!s.consent_at };
}

// The section as shown to the customer and sealed into the record. photoUrl(id) gives the address
// a photo is shown at, or null when it is for the record.
// L: the sign page wording of the signing (src/sign-wording.js wordingFor), English by default.
function section(s, photoUrl = null, L = W) {
  if (!has(s)) return null;
  const C = L.CONDITION;
  const c = stored(s) || { power_on: 'not_tested', damage: [], untested: [], notes: null };
  const photos = photosOf(s.id);
  const out = {
    wording_version: C.version, wording_hash: L.conditionHash(),
    power_on: c.power_on, power_on_label: C.power[c.power_on],
    damage: c.damage.map((d) => ({ area: d.area, label: C.areas[d.area], note: d.note })),
    untested: c.untested.map((f) => ({ id: f, label: C.functions[f] })),
    notes: c.notes,
    photos: photos.map((p) => ({ sha256: p.sha256, type: p.type, width: p.width, height: p.height, bytes: p.bytes })),
    ack: C.ack,
  };
  if (photoUrl) out.photos = out.photos.map((p, i) => ({ ...p, url: photoUrl(photos[i].id) }));
  return out;
}

// The hash the sign page sends back, so a change made while the customer was signing is caught.
const versionHash = (s) => (has(s) ? sha256(canonical({ condition: stored(s), photos: photosOf(s.id).map((p) => p.sha256) })) : null);

// ---------- photos

// Width and height from a JPEG start of frame marker, or null when the bytes are not a JPEG.
function jpegSize(b) {
  if (!(b instanceof Uint8Array) || b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; }
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
    const len = (b[i + 2] << 8) | b[i + 3];
    if (len < 2) return null;
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      const height = (b[i + 5] << 8) | b[i + 6];
      const width = (b[i + 7] << 8) | b[i + 8];
      return width && height ? { width, height } : null;
    }
    if (m === 0xda) return null;
    i += 2 + len;
  }
  return null;
}

const toBase64 = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const hex = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function addPhoto(s, bytes, actor) {
  assertEditable(s);
  if (!bytes || !bytes.length) throw new AppError('Send the photo as the request body');
  if (bytes.length > LIMITS.photo_bytes) throw new AppError(`A photo can be at most ${LIMITS.photo_bytes / 1024} KB. The staff app makes photos smaller before it sends them.`, 413);
  const size = jpegSize(bytes);
  if (!size) throw new AppError('Send the photo as a JPEG file');
  if (size.width > LIMITS.photo_side || size.height > LIMITS.photo_side) throw new AppError(`A photo can be at most ${LIMITS.photo_side} pixels on each side`);
  if (photosOf(s.id).length >= LIMITS.photos) throw new AppError(`A signing can hold at most ${LIMITS.photos} photos`, 409);
  const digest = hex(bytes);
  if (get('SELECT 1 AS x FROM condition_photos WHERE signing_id = ? AND sha256 = ?', s.id, digest)) throw new AppError('This photo is already added', 409);
  const r = run('INSERT INTO condition_photos (signing_id, sha256, type, width, height, bytes, data, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    s.id, digest, 'image/jpeg', size.width, size.height, bytes.length, toBase64(bytes), actor, iso());
  return { id: Number(r.lastInsertRowid), sha256: digest, width: size.width, height: size.height, bytes: bytes.length };
}

function findPhoto(signingId, photoId) {
  const p = /^\d+$/.test(String(photoId)) ? get('SELECT * FROM condition_photos WHERE id = ? AND signing_id = ?', Number(photoId), signingId) : null;
  if (!p) throw new AppError('Photo not found', 404);
  return p;
}

function removePhoto(s, photoId) {
  assertEditable(s);
  const p = findPhoto(s.id, photoId);
  run('DELETE FROM condition_photos WHERE id = ?', p.id);
  return p;
}

const photoFile = (p) => ({ image: fromBase64(p.data), type: p.type });

module.exports = {
  POWER, AREAS, FUNCTIONS, LIMITS, clean, stored, has, assertEditable, forStaff, section, versionHash,
  photosOf, addPhoto, removePhoto, findPhoto, photoFile, jpegSize, fromBase64,
};
