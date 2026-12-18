// A small ZIP writer for the bulk exports (phase 4). No library: files are stored as they are
// (method 0, no compression, since PDFs are mostly drawn text and the archive is made in one go),
// each with its CRC-32, UTF-8 names and a DOS time. Works the same in Node.js and in a Worker.
//
// Limits held here: at most 65535 files and 4 GB in all (no ZIP64). The exports stay far below.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// DOS date and time, in UTC (ZIP has no time zone; the exports say so in their README).
function dosTime(date) {
  const d = new Date(date);
  const year = Math.min(Math.max(d.getUTCFullYear(), 1980), 2107);
  return {
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
  };
}

const enc = new TextEncoder();
const asBytes = (data) => (data instanceof Uint8Array ? data : enc.encode(String(data)));

// A file name inside the archive: no folders that climb out, no drive letters, no odd characters.
function safeName(name) {
  const clean = String(name).replace(/\\/g, '/').split('/').filter((p) => p && p !== '.' && p !== '..')
    .map((p) => p.replace(/[^A-Za-z0-9._ -]/g, '_')).join('/');
  if (!clean) throw new Error('Empty file name in archive');
  return clean;
}

// files: [{ name, data (Uint8Array or string), date }]. Returns the archive as one Uint8Array.
function zip(files, { comment = '' } = {}) {
  if (files.length > 65535) throw new Error('Too many files for one archive');
  const seen = new Set();
  const locals = []; const centrals = [];
  let offset = 0;
  for (const f of files) {
    const name = safeName(f.name);
    if (seen.has(name)) throw new Error(`Two files named ${name}`);
    seen.add(name);
    const nameBytes = enc.encode(name);
    const data = asBytes(f.data);
    const crc = crc32(data);
    const { time, date } = dosTime(f.date || Date.now());
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, 0x0800, true); lv.setUint16(8, 0, true);
    lv.setUint16(10, time, true); lv.setUint16(12, date, true); lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true); lv.setUint32(22, data.length, true); lv.setUint16(26, nameBytes.length, true); lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0x0800, true); cv.setUint16(10, 0, true);
    cv.setUint16(12, time, true); cv.setUint16(14, date, true); cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true); cv.setUint32(24, data.length, true); cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true); cv.setUint16(32, 0, true); cv.setUint16(34, 0, true); cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true); cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    locals.push(local, data); centrals.push(central);
    offset += local.length + data.length;
    if (offset > 0xffffffff) throw new Error('Archive too large');
  }
  const commentBytes = enc.encode(comment).slice(0, 65535);
  const centralSize = centrals.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22 + commentBytes.length);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(4, 0, true); ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true); ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true); ev.setUint32(16, offset, true); ev.setUint16(20, commentBytes.length, true);
  end.set(commentBytes, 22);
  const parts = [...locals, ...centrals, end];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// Reads an archive made by zip() (stored files only). Used by the tests and the export check.
function unzip(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let endAt = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) if (v.getUint32(i, true) === 0x06054b50) { endAt = i; break; }
  if (endAt < 0) throw new Error('Not a ZIP archive');
  const count = v.getUint16(endAt + 10, true);
  let p = v.getUint32(endAt + 16, true);
  const dec = new TextDecoder();
  const out = [];
  for (let i = 0; i < count; i++) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new Error('Broken central directory');
    const method = v.getUint16(p + 10, true); const crc = v.getUint32(p + 16, true); const size = v.getUint32(p + 20, true);
    const nameLen = v.getUint16(p + 28, true); const extra = v.getUint16(p + 30, true); const cmt = v.getUint16(p + 32, true);
    const local = v.getUint32(p + 42, true);
    const name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    if (method !== 0) throw new Error(`${name}: compressed entries are not read here`);
    const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    const data = bytes.slice(start, start + size);
    out.push({ name, data, crc_ok: crc32(data) === crc });
    p += 46 + nameLen + extra + cmt;
  }
  return out;
}

module.exports = { zip, unzip, crc32, safeName };
