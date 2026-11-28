// Canonical JSON, used for every hash in the app: template versions, sealed records and audit
// events. The same bytes come out on Node.js, in the Worker and (later) in the browser.
//
// Rules: object keys sorted by Unicode code point at every level, no whitespace, strings in
// Unicode NFC, integers only (a float, NaN or Infinity is refused), null kept, array order kept.
// Strings are escaped the way JSON.stringify does it: quote, backslash and control characters
// only, every other character as raw UTF-8. The hash is SHA-256 of the UTF-8 bytes, lowercase hex.
//
// This is close to RFC 8785 but not the same: that standard sorts keys by UTF-16 code units and
// allows floats. Do not describe this function as RFC 8785.
const crypto = require('node:crypto');

// Compare two strings by code point, not by UTF-16 code unit (plain sort() gets U+1F600 wrong).
function byCodePoint(a, b) {
  const x = [...a]; const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i].codePointAt(0) - y[i].codePointAt(0);
    if (d) return d;
  }
  return x.length - y.length;
}

function canonical(value) {
  if (value === null) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new TypeError('Canonical JSON allows whole numbers only');
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (typeof value === 'string') return JSON.stringify(value.normalize('NFC'));
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).map((k) => [k.normalize('NFC'), k]);
    keys.sort((a, b) => byCodePoint(a[0], b[0]));
    for (let i = 1; i < keys.length; i++) if (keys[i][0] === keys[i - 1][0]) throw new TypeError('Two keys are the same after NFC');
    return '{' + keys.map(([n, k]) => JSON.stringify(n) + ':' + canonical(value[k])).join(',') + '}';
  }
  throw new TypeError(`Canonical JSON cannot hold a value of type ${typeof value}`);
}

const sha256 = (text) => crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
const hashOf = (value) => sha256(canonical(value));

module.exports = { canonical, hashOf, sha256, byCodePoint };
