// Canonical JSON: the shared test vectors. The same vectors will run in the browser (offline
// signing) and on the verify page, so every hash in the app comes out the same everywhere.
const test = require('node:test');
const assert = require('node:assert');
const { canonical, hashOf } = require('../src/canonical');

const VECTORS = [
  ['key order by code point', { b: 1, a: 2, A: 3 }, '{"A":3,"a":2,"b":1}', 'e36823485c211bdf27aa7bb577fe79ba2ad122cfbb95023ae886736fd48e9b7c'],
  ['nested object, array order kept', { z: [3, 1, 2], a: { y: null, x: true } }, '{"a":{"x":true,"y":null},"z":[3,1,2]}', '9c78dbebd1ed8bbd05dd99ba7a18d83d20a4fddce49ad323258c650e9e74ed89'],
  ['decomposed input becomes composed', 'Jose\u0301 Nu\u0301n\u0303ez', '"Jos\u00e9 N\u00fa\u00f1ez"', '0131ceae0891c7f87838e9344e2c0450ddf435e17978a8dd645c7e91bc9e9531'],
  ['Turkish letters', { name: 'Ay\u015fe Y\u0131lmaz' }, '{"name":"Ay\u015fe Y\u0131lmaz"}', '917908083d56427363e64fe88f7c14d13725e4247ae81651a7ac736c12abf47f'],
  ['key above U+FFFF sorts after U+FFFD', { '\u{1F600}': 1, '\uFFFD': 2 }, '{"\uFFFD":2,"\u{1F600}":1}', '9fbfff35f05fb9c72de19e392d0a1b848acb4d6c42489709d709982d10dd883c'],
  ['empty object and array', { a: {}, b: [] }, '{"a":{},"b":[]}', 'aeeba1e56a144077f89e26c930dad7cf933e9383cfb8e33ddff618233b29be76'],
  ['escapes', { text: 'line one\nshe said "yes"\\back\tend' }, '{"text":"line one\\nshe said \\"yes\\"\\\\back\\tend"}', 'c95d98150b3dbef14491dce00d7ddcf6d17af405ab8ecc6d924458e0a762cb36'],
];

for (const [name, input, bytes, hash] of VECTORS) {
  test(`canonical JSON: ${name}`, () => {
    assert.equal(canonical(input), bytes);
    assert.equal(hashOf(input), hash);
  });
}

test('canonical JSON: composed and decomposed input give the same hash', () => {
  assert.equal(hashOf('Jos\u00e9 N\u00fa\u00f1ez'), hashOf('Jose\u0301 Nu\u0301n\u0303ez'));
});

test('canonical JSON: floats and other non JSON values are refused', () => {
  for (const bad of [{ x: 1.5 }, { x: NaN }, { x: Infinity }, { x: 2 ** 60 }, { x: () => 1 }, { x: Symbol('s') }, { x: 10n }]) {
    assert.throws(() => canonical(bad), TypeError);
  }
  // undefined properties are left out, as JSON.stringify does; -0 is written as 0.
  assert.equal(canonical({ a: undefined, b: -0 }), '{"b":0}');
});

test('canonical JSON: the plain JavaScript sort would get the emoji key wrong', () => {
  // Guards against someone "simplifying" byCodePoint to Object.keys().sort().
  const keys = ['\u{1F600}', '\uFFFD'];
  assert.deepStrictEqual([...keys].sort(), ['\u{1F600}', '\uFFFD']);
  assert.ok(canonical({ '\u{1F600}': 1, '\uFFFD': 2 }).startsWith('{"\uFFFD"'));
});
