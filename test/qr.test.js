// MVP item 9: the QR code writer in public/qr.js. No server needed.
// The pinned values below were checked on 2026-12-03 against an independent QR code library
// (same version, same mask, every module equal), and every code here is read back with jsQR,
// a QR code reader used only by the tests.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const QR = require('../public/qr');
const { read, modulesFromSvg } = require('./qr-read');

const matrixHash = (m) => crypto.createHash('sha256').update(m.modules.map((r) => r.join('')).join('\n')).digest('hex');

const PINNED = [
  ['HELLO', 'M', 1, 4, 'c346c75add5698735afe3f7eb4f3e6c57ccefd9563f45f65c6d76aa518fb6f91'],
  ['https://shop.example.com/s/AbCdEfGhIjKlMnOpQrStUv', 'M', 4, 6, 'c6a70c17257643a7f3b24bcac74251752d3ee1d011dcf4345525b63d46fec962'],
  ['Gül Yılmaz, İstanbul', 'Q', 3, 3, '613d935954a4dac867c4dec786a692cd2dff0e6ede931a5a5a6b275725493403'],
  ['x'.repeat(300), 'L', 11, 0, 'd7800c87eac801b0f650884b741ba20abbe4fe844537a6fd7d779c0feb55fffb'],
];

test('QR: fixed inputs give the pinned version, mask and modules', () => {
  for (const [text, level, version, mask, hash] of PINNED) {
    const m = QR.encode(text, { level });
    assert.equal(m.version, version, text);
    assert.equal(m.mask, mask, text);
    assert.equal(m.size, version * 4 + 17);
    assert.equal(matrixHash(m), hash, text);
  }
  // Version 1, level M, "HELLO" in full, so a change is easy to see.
  assert.deepStrictEqual(QR.encode('HELLO').modules.map((r) => r.join('')), [
    '111111101101001111111', '100000100110101000001', '101110100111101011101', '101110101001001011101',
    '101110101000101011101', '100000101011001000001', '111111101010101111111', '000000001111100000000',
    '100010111111011111001', '000111001011100101111', '101100101011001110010', '111001000100011010000',
    '001011100100111000110', '000000001110111001011', '111111101100110001010', '100000100001100100010',
    '101110101001001110101', '101110100001100001011', '101110100111001111000', '100000100100011000000',
    '111111101000111110101',
  ]);
});

test('QR: a reader gets the same text back, at every level and for signing links of every length', () => {
  const texts = [
    'https://shop.example.com/s/AbCdEfGhIjKlMnOpQrStUv',
    'http://127.0.0.1:8787/s/abc_DEF-123456789012345',
    'https://a-much-longer-shop-name.workers.dev/s/Zz09_-Zz09_-Zz09_-Zz09',
    'Gül Yılmaz, José Núñez, 漢字',
    'y'.repeat(700),
  ];
  for (const text of texts) {
    for (const level of ['L', 'M', 'Q', 'H']) {
      const m = QR.encode(text, { level });
      assert.equal(read(m.modules, m.size > 100 ? 3 : 4), text, `${level} ${text.slice(0, 30)}`);
    }
  }
  // Every mask reads back, not only the one picked.
  for (let mask = 0; mask < 8; mask++) assert.equal(read(QR.encode('mask test', { mask }).modules), 'mask test');
});

test('QR: version limits, alignment positions and errors', () => {
  for (const v of [1, 2, 6, 7, 9, 10, 14, 26, 27, 40]) {
    const room = QR.dataCodewords(v, 'M') - (v <= 9 ? 2 : 3); // mode and length take 12 or 20 bits
    assert.equal(QR.encode('a'.repeat(room), { level: 'M' }).version, v, `fits ${v}`);
    if (v < 40) assert.equal(QR.encode('a'.repeat(room + 1), { level: 'M' }).version, v + 1, `next after ${v}`);
  }
  assert.deepStrictEqual(QR.alignmentPositions(1), []);
  assert.deepStrictEqual(QR.alignmentPositions(7), [6, 22, 38]);
  assert.deepStrictEqual(QR.alignmentPositions(32), [6, 34, 60, 86, 112, 138]);
  assert.deepStrictEqual(QR.alignmentPositions(40), [6, 30, 58, 86, 114, 142, 170]);
  assert.throws(() => QR.encode('a'.repeat(3000)), /too long/);
  assert.throws(() => QR.encode('HELLO', { version: 1, level: 'X' }), /level/);
  assert.throws(() => QR.encode('a'.repeat(40), { version: 1 }), /does not fit/);
  // A version 7 code carries the version blocks and still reads.
  const v7 = QR.encode('v'.repeat(120), { level: 'M' });
  assert.equal(v7.version, 7);
  assert.equal(read(v7.modules), 'v'.repeat(120));
});

test('QR: the SVG is plain shapes with no script or link, and reads back', () => {
  const url = 'https://shop.example.com/s/AbCdEfGhIjKlMnOpQrStUv';
  const svg = QR.toSvg(url);
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 41 41"/);
  const tags = [...svg.matchAll(/<\/?([a-z]+)/g)].map((m) => m[1]);
  assert.deepStrictEqual([...new Set(tags)].sort(), ['path', 'rect', 'svg']);
  assert.doesNotMatch(svg, /script|href|on[a-z]+=|parts4cells/i);
  assert.equal(read(modulesFromSvg(svg)), url);
});

