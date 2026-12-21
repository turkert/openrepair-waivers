// A small TrueType reader for the PDF writer (phase 4). It reads what a PDF needs from the bundled
// font (glyph numbers for each letter, glyph widths, the font box and heights) and cuts a copy of
// the font down to the glyphs one PDF uses, so a signed copy carries a few kilobytes of font and
// not the whole file.
//
// The cut keeps every glyph number as it is (the glyphs that are not used become empty), so the
// PDF can use the glyph numbers directly (Identity mapping). The tables a PDF reader needs are
// kept: head, hhea, maxp, hmtx, loca, glyf, and name for the copyright and license notice.
//
// The same input always gives the same bytes, on Node.js and on Cloudflare.
'use strict';

function reader(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    u8: (o) => dv.getUint8(o), u16: (o) => dv.getUint16(o), i16: (o) => dv.getInt16(o), u32: (o) => dv.getUint32(o),
  };
}

function tables(bytes) {
  const r = reader(bytes);
  const n = r.u16(4);
  const out = {};
  for (let i = 0; i < n; i++) {
    const at = 12 + i * 16;
    const tag = String.fromCharCode(r.u8(at), r.u8(at + 1), r.u8(at + 2), r.u8(at + 3));
    out[tag] = { offset: r.u32(at + 8), length: r.u32(at + 12) };
  }
  return out;
}

// Letter to glyph number, from a format 4 or format 12 Unicode cmap subtable.
function readCmap(bytes, t) {
  const r = reader(bytes);
  const base = t.cmap.offset;
  const count = r.u16(base + 2);
  let best = null;
  for (let i = 0; i < count; i++) {
    const pid = r.u16(base + 4 + i * 8); const eid = r.u16(base + 6 + i * 8); const off = r.u32(base + 8 + i * 8);
    const fmt = r.u16(base + off);
    const score = (pid === 3 && eid === 10 && fmt === 12) ? 3 : (pid === 0 && fmt === 12) ? 2 : (pid === 3 && eid === 1 && fmt === 4) ? 1 : (pid === 0 && fmt === 4) ? 1 : 0;
    if (score && (!best || score > best.score)) best = { score, at: base + off, fmt };
  }
  if (!best) throw new Error('The font has no Unicode character map');
  const map = new Map();
  const s = best.at;
  if (best.fmt === 12) {
    const groups = r.u32(s + 12);
    for (let g = 0; g < groups; g++) {
      const a = r.u32(s + 16 + g * 12); const b = r.u32(s + 20 + g * 12); const gid = r.u32(s + 24 + g * 12);
      for (let c = a; c <= b; c++) map.set(c, gid + c - a);
    }
    return map;
  }
  const segX2 = r.u16(s + 6);
  const ends = s + 14; const starts = ends + segX2 + 2; const deltas = starts + segX2; const ranges = deltas + segX2;
  for (let i = 0; i < segX2 / 2; i++) {
    const end = r.u16(ends + i * 2); const start = r.u16(starts + i * 2);
    const delta = r.i16(deltas + i * 2); const ro = r.u16(ranges + i * 2);
    for (let c = start; c <= end && c !== 0xffff; c++) {
      let gid;
      if (!ro) gid = (c + delta) & 0xffff;
      else {
        const gAt = ranges + i * 2 + ro + (c - start) * 2;
        gid = r.u16(gAt);
        if (gid) gid = (gid + delta) & 0xffff;
      }
      if (gid) map.set(c, gid);
    }
  }
  return map;
}

// Everything the PDF writer needs from one font file.
function parse(bytes) {
  const t = tables(bytes);
  for (const need of ['head', 'hhea', 'maxp', 'hmtx', 'loca', 'glyf']) if (!t[need]) throw new Error(`The font has no ${need} table`);
  const r = reader(bytes);
  const h = t.head.offset;
  const upm = r.u16(h + 18);
  const bbox = [r.i16(h + 36), r.i16(h + 38), r.i16(h + 40), r.i16(h + 42)];
  const longLoca = r.i16(h + 50) === 1;
  const numGlyphs = r.u16(t.maxp.offset + 4);
  const numH = r.u16(t.hhea.offset + 34);
  const ascent = r.i16(t.hhea.offset + 4); const descent = r.i16(t.hhea.offset + 6);
  const advances = new Uint16Array(numGlyphs);
  for (let g = 0; g < numGlyphs; g++) advances[g] = r.u16(t.hmtx.offset + Math.min(g, numH - 1) * 4);
  const loca = new Uint32Array(numGlyphs + 1);
  for (let g = 0; g <= numGlyphs; g++) loca[g] = longLoca ? r.u32(t.loca.offset + g * 4) : r.u16(t.loca.offset + g * 2) * 2;
  let capHeight = ascent;
  if (t['OS/2'] && t['OS/2'].length >= 90 && r.u16(t['OS/2'].offset) >= 2) capHeight = r.i16(t['OS/2'].offset + 88);
  const scale = (v) => Math.round(v * 1000 / upm);
  return {
    // A cut down copy has no character map: the PDF uses glyph numbers.
    bytes, t, upm, numGlyphs, loca, cmap: t.cmap ? readCmap(bytes, t) : new Map(),
    widths: Array.from(advances, scale),
    bbox: bbox.map(scale), ascent: scale(ascent), descent: scale(descent), capHeight: scale(capHeight),
  };
}

// The glyphs a composite glyph is built from.
function components(font, gid) {
  const r = reader(font.bytes);
  const start = font.t.glyf.offset + font.loca[gid];
  if (font.loca[gid + 1] === font.loca[gid] || r.i16(start) >= 0) return [];
  const out = [];
  let at = start + 10;
  for (;;) {
    const flags = r.u16(at); out.push(r.u16(at + 2));
    at += 4 + ((flags & 1) ? 4 : 2);
    if (flags & 8) at += 2; else if (flags & 0x40) at += 4; else if (flags & 0x80) at += 8;
    if (!(flags & 0x20)) break;
  }
  return out;
}

function checksum(bytes) {
  let sum = 0;
  const padded = new Uint8Array((bytes.length + 3) & ~3); padded.set(bytes);
  const dv = new DataView(padded.buffer);
  for (let i = 0; i < padded.length; i += 4) sum = (sum + dv.getUint32(i)) >>> 0;
  return sum;
}

// A copy of the font with only the given glyphs (and glyph 0 and the parts of composite glyphs).
function subset(font, gids) {
  const keep = new Set([0, ...gids]);
  const todo = [...keep];
  while (todo.length) for (const c of components(font, todo.pop())) if (!keep.has(c) && c < font.numGlyphs) { keep.add(c); todo.push(c); }
  const src = font.bytes; const t = font.t;
  // glyf and a long loca
  let glyfLen = 0;
  for (const g of keep) glyfLen += (font.loca[g + 1] - font.loca[g] + 3) & ~3;
  const glyf = new Uint8Array(glyfLen);
  const loca = new Uint8Array((font.numGlyphs + 1) * 4);
  const ldv = new DataView(loca.buffer);
  let at = 0;
  for (let g = 0; g < font.numGlyphs; g++) {
    ldv.setUint32(g * 4, at);
    if (!keep.has(g)) continue;
    const a = t.glyf.offset + font.loca[g]; const b = t.glyf.offset + font.loca[g + 1];
    glyf.set(src.subarray(a, b), at);
    at += (b - a + 3) & ~3;
  }
  ldv.setUint32(font.numGlyphs * 4, at);
  const copy = (tag) => src.slice(t[tag].offset, t[tag].offset + t[tag].length);
  const head = copy('head');
  const hdv = new DataView(head.buffer);
  hdv.setUint32(8, 0); // checkSumAdjustment, set below
  hdv.setInt16(50, 1); // long loca
  const list = [['glyf', glyf], ['head', head], ['hhea', copy('hhea')], ['hmtx', copy('hmtx')], ['loca', loca], ['maxp', copy('maxp')]];
  if (t.name) list.push(['name', copy('name')]);
  list.sort((x, y) => (x[0] < y[0] ? -1 : 1));
  const n = list.length;
  let es = 0; while ((1 << (es + 1)) <= n) es++;
  const headerLen = 12 + n * 16;
  let total = headerLen;
  for (const [, b] of list) total += (b.length + 3) & ~3;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000); dv.setUint16(4, n); dv.setUint16(6, (1 << es) * 16); dv.setUint16(8, es); dv.setUint16(10, n * 16 - (1 << es) * 16);
  let off = headerLen; let headAt = 0;
  list.forEach(([tag, b], i) => {
    const e = 12 + i * 16;
    for (let k = 0; k < 4; k++) out[e + k] = tag.charCodeAt(k);
    dv.setUint32(e + 4, checksum(b)); dv.setUint32(e + 8, off); dv.setUint32(e + 12, b.length);
    out.set(b, off);
    if (tag === 'head') headAt = off;
    off += (b.length + 3) & ~3;
  });
  dv.setUint32(headAt + 8, (0xB1B0AFBA - checksum(out)) >>> 0);
  return out;
}

module.exports = { parse, subset, components };
