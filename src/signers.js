// Other people signing the same document (phase 4, 2026-12-19). For example a parent or guardian
// signing with a young customer, or the owner of a device that someone else brings in.
//
// Staff add up to three other signers when they start a signing: a role from a fixed list and a
// name. The list is stored on the signing and cannot change once the customer agrees to sign on
// screen (the app has no route to change it, and a database trigger refuses it). On the sign page
// the document is shown once; under the customer's signature each other signer gets a section with
// their role and name, a box to type their name, a signature (drawn, or typed when the shop allows
// it) and one tick. Everyone signs on the same screen, so one record holds every signature: the
// record gets an other_signers section only when there are other signers, so other records keep
// their exact shape.
//
// Event data holds roles and counts only, never a name. No parts supplier is named here, on the
// customer side or in the record.
'use strict';
const { AppError } = require('./errors');
const { canonical, sha256 } = require('./canonical');
const W = require('./sign-wording');

const ROLES = Object.freeze(Object.keys(W.COSIGN.roles));
const MAX = 3;
const NAME_MAX = 100;

function cleanName(value, what) {
  if (value === undefined || value === null || value === '') throw new AppError(`${what} is missing`);
  if (typeof value !== 'string') throw new AppError(`${what} must be text`);
  const t = value.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!t) throw new AppError(`${what} is missing`);
  if (t.length > NAME_MAX) throw new AppError(`${what} is longer than ${NAME_MAX} characters`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(t)) throw new AppError(`${what} holds a control character`);
  return t;
}

// What staff sent, as stored: [{ role, name }] in the order given, or null for nobody else.
function clean(input) {
  if (input === undefined || input === null) return null;
  if (!Array.isArray(input)) throw new AppError('other_signers must be a list of { role, name }');
  if (!input.length) return null;
  if (input.length > MAX) throw new AppError(`Up to ${MAX} other people can sign one document`);
  return input.map((x, i) => {
    if (!x || typeof x !== 'object' || Array.isArray(x)) throw new AppError('other_signers must be a list of { role, name }');
    for (const k of Object.keys(x)) if (!['role', 'name'].includes(k)) throw new AppError(`Other signer ${i + 1}: unknown key "${k}"`);
    if (!ROLES.includes(x.role)) throw new AppError(`Other signer ${i + 1}: role must be one of ${ROLES.join(', ')}`);
    return { role: x.role, name: cleanName(x.name, `Other signer ${i + 1} name`) };
  });
}

const of = (s) => (s && s.cosigners ? JSON.parse(s.cosigners) : null);
const has = (s) => !!of(s);

// The fingerprint the sign page sends back, so a list changed while signing is refused.
const versionHash = (s, L = W) => sha256(canonical({ wording: L.cosignHash(), signers: of(s) || [] }));

const fill = (text, n, extra = {}) => Object.entries({ n, ...extra }).reduce((t, [k, v]) => t.split(`{{${k}}}`).join(String(v)), text);

// For staff screens and the API: role, role label and name, in order. Numbered from 2, since the
// customer is signer 1.
const forStaff = (s) => (of(s) || []).map((x, i) => ({ n: i + 2, role: x.role, role_label: W.COSIGN.roles[x.role], name: x.name }));

// The sign page section, or null when nobody else signs.
// L: the sign page wording of the signing (src/sign-wording.js wordingFor), English by default.
function forSignPage(s, L = W) {
  const list = of(s);
  if (!list) return null;
  const C = L.COSIGN;
  return {
    title: C.title, intro: C.intro, wording: C, hash: versionHash(s, L),
    signers: list.map((x, i) => ({ n: i + 2, role: x.role, role_label: C.roles[x.role], heading: fill(C.heading, i + 2, { role: C.roles[x.role], name: x.name }) })),
  };
}

// The other signers part of a submit, checked before anything is written. checkSignature and
// allowTyped come from src/signings.js, so every signature follows the same rules as the customer's.
// Returns null when nobody else signs.
function check(s, body, checkSignature, L = W) {
  const C = L.COSIGN;
  const list = of(s);
  if (!list) {
    if (body.other_signers !== undefined || body.other_signers_hash !== undefined) throw new AppError(C.changed, 409);
    return null;
  }
  if (body.other_signers_hash !== versionHash(s, L)) throw new AppError(C.changed, 409);
  const given = body.other_signers;
  if (!Array.isArray(given) || given.length !== list.length) throw new AppError(C.changed, 409);
  return list.map((x, i) => {
    const n = i + 2;
    const g = given[i];
    if (!g || typeof g !== 'object' || Array.isArray(g)) throw new AppError(fill(C.name_missing, n));
    let typed;
    try { typed = cleanName(g.typed_name, 'name'); } catch { throw new AppError(fill(C.name_missing, n)); }
    if (g.confirmed !== true) throw new AppError(fill(C.confirm_missing, n));
    let signature;
    try { signature = checkSignature(g.signature); } catch (e) {
      if (!(e instanceof AppError)) throw e;
      throw new AppError(e.message === L.SIGN.empty_pad ? fill(C.empty_pad, n) : `Signer ${n}: ${e.message}`, e.status);
    }
    return { n, role: x.role, role_label: C.roles[x.role], name: x.name, typed_name: typed, signature, confirm_label: C.confirm };
  });
}

// The record section: the wording hash once, then each signer with the time the record was sealed.
function recordPart(signers, signedAt, L = W) {
  return {
    wording_version: L.COSIGN.version, wording_hash: L.cosignHash(), title: L.COSIGN.title,
    signers: signers.map((x) => ({ ...x, signed_at: signedAt })),
  };
}

// Roles only, for audit events and webhooks.
const roles = (s) => (of(s) || []).map((x) => x.role);

module.exports = { ROLES, MAX, clean, of, has, versionHash, forStaff, forSignPage, check, recordPart, roles };
