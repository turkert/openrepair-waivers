// One source of random bytes, so tests can make every id, token and salt repeatable.
// The app only ever reads bytes here; only test code in the same process seeds it.
// Seeded mode: draw number n is SHA-256 of the text "<seed>:<n>", the rule from the shared test
// fixtures, so the same bytes come out on Node.js and in the Worker.
const crypto = require('node:crypto');

let seed = null;
let draws = 0;

function bytes(n) {
  if (seed === null) return crypto.randomBytes(n);
  const out = [];
  let have = 0;
  while (have < n) {
    const d = crypto.createHash('sha256').update(`${seed}:${draws++}`).digest();
    out.push(d); have += d.length;
  }
  return Buffer.concat(out).subarray(0, n);
}
const hex = (n) => bytes(n).toString('hex');

function seedForTests(text) { seed = String(text); draws = 0; }
function resetForTests() { seed = null; draws = 0; }

module.exports = { bytes, hex, seedForTests, resetForTests };
