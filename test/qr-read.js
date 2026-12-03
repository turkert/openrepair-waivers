// Test helper: read a QR code back with jsQR, a QR code reader used only by the tests.
const jsQR = require('jsqr');

// Draw the modules as a black and white image with a quiet zone, the way a phone camera would see
// it, and read it back.
function read(modules, scale = 4) {
  const q = 4; const n = (modules.length + 2 * q) * scale;
  const px = new Uint8ClampedArray(n * n * 4).fill(255);
  modules.forEach((row, y) => row.forEach((on, x) => {
    if (!on) return;
    for (let dy = 0; dy < scale; dy++) {
      for (let dx = 0; dx < scale; dx++) {
        const i = (((y + q) * scale + dy) * n + (x + q) * scale + dx) * 4;
        px[i] = 0; px[i + 1] = 0; px[i + 2] = 0;
      }
    }
  }));
  const r = jsQR(px, n, n);
  return r ? r.data : null;
}

// Rebuild the modules from the SVG the API returns: one "M x y h len v1 h -len z" run per row piece.
function modulesFromSvg(svg) {
  const view = Number(svg.match(/viewBox="0 0 (\d+) \1"/)[1]);
  const size = view - 8;
  const m = Array.from({ length: size }, () => new Array(size).fill(0));
  for (const [, x, y, len] of svg.matchAll(/M(\d+) (\d+)h(\d+)v1h-\3z/g)) {
    for (let i = 0; i < Number(len); i++) m[Number(y) - 4][Number(x) - 4 + i] = 1;
  }
  return m;
}

module.exports = { read, modulesFromSvg };
