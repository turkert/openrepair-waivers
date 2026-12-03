// QR code writer (MVP item 9). Written for this project, with no library and no outside service:
// the staff app draws the code in the browser and the REST API returns the same code as SVG.
// It follows the QR code model 2 rules: byte mode (UTF-8), versions 1 to 40, error correction
// levels L, M, Q and H, Reed-Solomon codewords over GF(256), and the mask with the lowest penalty.
//
// The same file runs in the browser (window.QR) and on Node.js and Cloudflare (require).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.QR = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Error correction codewords per block and number of blocks, by level and version (index 0 unused).
  const ECC_PER_BLOCK = {
    L: [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
    M: [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
    Q: [0, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
    H: [0, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  };
  const BLOCKS = {
    L: [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
    M: [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
    Q: [0, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
    H: [0, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
  };
  const FORMAT_LEVEL = { L: 1, M: 0, Q: 3, H: 2 };

  // ---------- GF(256) arithmetic with the QR polynomial x^8 + x^4 + x^3 + x^2 + 1

  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  (function () {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      EXP[i] = x; LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  }());
  const mul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

  // The generator polynomial with roots a^0 .. a^(n-1), highest power first, leading 1 left out.
  function generator(n) {
    let poly = [1];
    for (let i = 0; i < n; i++) {
      const next = new Array(poly.length + 1).fill(0);
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= mul(poly[j], EXP[i]);
      }
      poly = next;
    }
    return poly.slice(1);
  }

  function remainder(data, gen) {
    const out = new Array(gen.length).fill(0);
    for (const b of data) {
      const factor = b ^ out.shift();
      out.push(0);
      for (let i = 0; i < gen.length; i++) out[i] ^= mul(gen[i], factor);
    }
    return out;
  }

  // ---------- sizes

  const sizeOf = (version) => version * 4 + 17;

  // Modules left for data and error correction after the fixed patterns.
  function rawModules(version) {
    let n = (16 * version + 128) * version + 64;
    if (version >= 2) {
      const align = Math.floor(version / 7) + 2;
      n -= (25 * align - 10) * align - 55;
      if (version >= 7) n -= 36;
    }
    return n;
  }
  const dataCodewords = (version, level) => Math.floor(rawModules(version) / 8) - ECC_PER_BLOCK[level][version] * BLOCKS[level][version];

  function alignmentPositions(version) {
    if (version === 1) return [];
    const count = Math.floor(version / 7) + 2;
    const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
    const out = [6];
    for (let pos = sizeOf(version) - 7; out.length < count; pos -= step) out.splice(1, 0, pos);
    return out;
  }

  // ---------- encoding

  function utf8(text) {
    if (typeof TextEncoder !== 'undefined') return Array.from(new TextEncoder().encode(text));
    return Array.from(Buffer.from(text, 'utf8'));
  }

  function codewords(bytes, version, level) {
    const capacity = dataCodewords(version, level);
    const bits = [];
    const put = (value, len) => { for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
    put(4, 4); // byte mode
    put(bytes.length, version <= 9 ? 8 : 16);
    for (const b of bytes) put(b, 8);
    put(0, Math.min(4, capacity * 8 - bits.length)); // terminator
    while (bits.length % 8) bits.push(0);
    const data = [];
    for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
    for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11) data.push(pad);

    // Split into blocks, add error correction to each, then interleave.
    const nBlocks = BLOCKS[level][version];
    const eccLen = ECC_PER_BLOCK[level][version];
    const total = Math.floor(rawModules(version) / 8);
    const shortLen = Math.floor(total / nBlocks);
    const nShort = nBlocks - (total % nBlocks);
    const gen = generator(eccLen);
    const blocks = [];
    for (let i = 0, k = 0; i < nBlocks; i++) {
      const len = shortLen - eccLen + (i < nShort ? 0 : 1);
      const part = data.slice(k, k + len);
      k += len;
      blocks.push({ data: part, ecc: remainder(part, gen) });
    }
    const out = [];
    for (let i = 0; i <= shortLen - eccLen; i++) for (const b of blocks) if (i < b.data.length) out.push(b.data[i]);
    for (let i = 0; i < eccLen; i++) for (const b of blocks) out.push(b.ecc[i]);
    return out;
  }

  // ---------- the matrix

  function blank(version) {
    const size = sizeOf(version);
    const dark = Array.from({ length: size }, () => new Array(size).fill(0));
    const fixed = Array.from({ length: size }, () => new Array(size).fill(false));
    const set = (x, y, on) => { dark[y][x] = on ? 1 : 0; fixed[y][x] = true; };

    for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); } // timing
    for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) { // finders with their light border
      for (let dy = -4; dy <= 4; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
          const x = cx + dx; const y = cy + dy;
          if (x < 0 || y < 0 || x >= size || y >= size) continue;
          const d = Math.max(Math.abs(dx), Math.abs(dy));
          set(x, y, d !== 2 && d !== 4);
        }
      }
    }
    const pos = alignmentPositions(version);
    for (let i = 0; i < pos.length; i++) {
      for (let j = 0; j < pos.length; j++) {
        if ((i === 0 && j === 0) || (i === 0 && j === pos.length - 1) || (i === pos.length - 1 && j === 0)) continue;
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(pos[i] + dx, pos[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
    // Reserve the format areas now; they are written once the mask is known.
    for (let i = 0; i < 9; i++) { fixed[8][i] = true; fixed[i][8] = true; }
    for (let i = 0; i < 8; i++) { fixed[8][size - 1 - i] = true; fixed[size - 1 - i][8] = true; }
    if (version >= 7) {
      let rem = version;
      for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
      const bits = (version << 12) | rem;
      for (let i = 0; i < 18; i++) {
        const on = ((bits >>> i) & 1) === 1;
        const a = size - 11 + (i % 3); const b = Math.floor(i / 3);
        set(a, b, on); set(b, a, on);
      }
    }
    return { size, dark, fixed };
  }

  function place(m, words) {
    const { size, dark, fixed } = m;
    let i = 0;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let v = 0; v < size; v++) {
        for (let j = 0; j < 2; j++) {
          const x = right - j;
          const upward = ((right + 1) & 2) === 0;
          const y = upward ? size - 1 - v : v;
          if (!fixed[y][x] && i < words.length * 8) {
            dark[y][x] = (words[i >>> 3] >>> (7 - (i & 7))) & 1;
            i++;
          }
        }
      }
    }
  }

  const MASKS = [
    (x, y) => (x + y) % 2 === 0,
    (x, y) => y % 2 === 0,
    (x) => x % 3 === 0,
    (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
    (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
    (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
  ];

  function applyMask(m, mask) {
    const f = MASKS[mask];
    for (let y = 0; y < m.size; y++) for (let x = 0; x < m.size; x++) if (!m.fixed[y][x] && f(x, y)) m.dark[y][x] ^= 1;
  }

  function writeFormat(m, level, mask) {
    const { size, dark } = m;
    const data = (FORMAT_LEVEL[level] << 3) | mask;
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits = ((data << 10) | rem) ^ 0x5412;
    const bit = (i) => (bits >>> i) & 1;
    for (let i = 0; i <= 5; i++) dark[i][8] = bit(i);
    dark[7][8] = bit(6); dark[8][8] = bit(7); dark[8][7] = bit(8);
    for (let i = 9; i < 15; i++) dark[8][14 - i] = bit(i);
    for (let i = 0; i < 8; i++) dark[8][size - 1 - i] = bit(i);
    for (let i = 8; i < 15; i++) dark[size - 15 + i][8] = bit(i);
    dark[size - 8][8] = 1; // the dark module
  }

  // The four penalty rules of the QR code standard. The mask with the lowest total is used.
  function penalty(dark) {
    const size = dark.length;
    let score = 0;
    const line = (get) => {
      let run = 1;
      for (let i = 1; i <= size; i++) {
        if (i < size && get(i) === get(i - 1)) { run++; continue; }
        if (run >= 5) score += run - 2;
        run = 1;
      }
      const A = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
      const B = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
      for (let i = 0; i + 11 <= size; i++) {
        let a = true; let b = true;
        for (let k = 0; k < 11; k++) { const v = get(i + k); if (v !== A[k]) a = false; if (v !== B[k]) b = false; }
        if (a) score += 40;
        if (b) score += 40;
      }
    };
    for (let y = 0; y < size; y++) line((x) => dark[y][x]);
    for (let x = 0; x < size; x++) line((y) => dark[y][x]);
    let darkCount = 0;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        darkCount += dark[y][x];
        if (x < size - 1 && y < size - 1) {
          const c = dark[y][x];
          if (c === dark[y][x + 1] && c === dark[y + 1][x] && c === dark[y + 1][x + 1]) score += 3;
        }
      }
    }
    const total = size * size;
    score += (Math.ceil(Math.abs(darkCount * 20 - total * 10) / total) - 1) * 10;
    return score;
  }

  // encode(text, { level: 'M', version, mask }) returns { version, level, mask, size, modules }.
  // modules[y][x] is 1 for a dark module. version and mask are picked when not given.
  function encode(text, opts) {
    const o = opts || {};
    const level = o.level || 'M';
    if (!FORMAT_LEVEL.hasOwnProperty(level)) throw new Error('level must be L, M, Q or H');
    const bytes = utf8(String(text));
    let version = o.version;
    const fits = (v) => 4 + (v <= 9 ? 8 : 16) + bytes.length * 8 <= dataCodewords(v, level) * 8;
    if (version === undefined) {
      for (version = 1; version <= 40 && !fits(version); version++) { /* next size up */ }
      if (version > 40) throw new Error('Text is too long for a QR code');
    } else if (!Number.isInteger(version) || version < 1 || version > 40 || !fits(version)) throw new Error('Text does not fit that QR code version');
    const words = codewords(bytes, version, level);
    const base = blank(version);
    place(base, words);
    let best = null;
    const masks = o.mask === undefined ? [0, 1, 2, 3, 4, 5, 6, 7] : [o.mask];
    for (const mask of masks) {
      const m = { size: base.size, fixed: base.fixed, dark: base.dark.map((row) => row.slice()) };
      applyMask(m, mask);
      writeFormat(m, level, mask);
      const p = masks.length === 1 ? 0 : penalty(m.dark);
      if (!best || p < best.p) best = { p, mask, dark: m.dark };
    }
    return { version, level, mask: best.mask, size: base.size, modules: best.dark };
  }

  // SVG path data for the dark modules, with a quiet zone of `margin` modules round the code.
  function pathData(modules, margin) {
    const q = margin === undefined ? 4 : margin;
    const parts = [];
    for (let y = 0; y < modules.length; y++) {
      for (let x = 0; x < modules.length; x++) {
        if (!modules[y][x]) continue;
        let len = 1;
        while (x + len < modules.length && modules[y][x + len]) len++;
        parts.push(`M${x + q} ${y + q}h${len}v1h-${len}z`);
        x += len - 1;
      }
    }
    return parts.join('');
  }

  // A complete SVG image: black on white, sharp edges, sized by the viewer.
  function toSvg(text, opts) {
    const code = encode(text, opts);
    const n = code.size + 8;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges" role="img" aria-label="QR code">`
      + `<rect width="${n}" height="${n}" fill="#fff"/><path fill="#000" d="${pathData(code.modules, 4)}"/></svg>`;
  }

  return { encode, pathData, toSvg, alignmentPositions, dataCodewords };
}));
