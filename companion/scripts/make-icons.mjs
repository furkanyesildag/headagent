// Draws the app's icons (the companion's cursor mark) into assets/ as PNG, with no dependencies:
// polygon/circle coverage by supersampling, PNG via zlib. Run: npm run icons

import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const OUT = join(import.meta.dirname, '..', 'assets');
mkdirSync(OUT, { recursive: true });

const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = (buf) => { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const inPoly = (pts, x, y) => {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i]; const [xj, yj] = pts[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};
const distSeg = (px, py, [ax, ay], [bx, by]) => {
  const dx = bx - ax; const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
};
const nearEdge = (pts, x, y, w) => pts.some((p, i) => distSeg(x, y, p, pts[(i + 1) % pts.length]) <= w);

/** layers: [{ test(x, y) → bool (in a 0..1 unit square), color: [r,g,b,a] }], painted in order. */
function render(size, layers, ss = 6) {
  const buf = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0; let g = 0; let b = 0; let a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = (px + (sx + 0.5) / ss) / size; const y = (py + (sy + 0.5) / ss) / size;
          let cr = 0; let cg = 0; let cb = 0; let ca = 0;
          for (const l of layers) {
            if (!l.test(x, y)) continue;
            const [lr, lg, lb, la] = l.color; const A = (la / 255) * (l.alpha ? l.alpha(x, y) : 1);
            cr = lr * A + cr * (1 - A); cg = lg * A + cg * (1 - A); cb = lb * A + cb * (1 - A); ca = A + ca * (1 - A);
          }
          r += cr; g += cg; b += cb; a += ca;
        }
      }
      const n = ss * ss; const i = (py * size + px) * 4;
      const A = a / n;
      buf[i] = A ? Math.round(r / n / A) : 0; buf[i + 1] = A ? Math.round(g / n / A) : 0; buf[i + 2] = A ? Math.round(b / n / A) : 0; buf[i + 3] = Math.round(A * 255);
    }
  }
  return buf;
}

// The companion's arrow, in a unit square (the same shape as the overlay's SVG, 30×30 box).
const ARROW = [[4, 3], [25, 13.2], [15.4, 15.6], [11.2, 25.6]].map(([x, y]) => [x / 30, y / 30]);
const fit = (pts, s, ox, oy) => pts.map(([x, y]) => [x * s + ox, y * s + oy]);
const arrowIcon = fit(ARROW, 1.12, -0.02, 0.02);

const ACCENT = [232, 121, 79, 255];
const BLACK = [0, 0, 0, 255];
const WHITE = [255, 255, 255, 255];

function tray(size, { template, active }) {
  const dot = (x, y) => Math.hypot(x - 0.8, y - 0.78) < 0.17;
  const layers = template
    ? [{ test: (x, y) => inPoly(arrowIcon, x, y), color: BLACK }, ...(active ? [{ test: dot, color: BLACK }] : [])]
    : [
      { test: (x, y) => inPoly(arrowIcon, x, y) || nearEdge(arrowIcon, x, y, 0.06), color: [255, 255, 255, 235] },
      { test: (x, y) => inPoly(arrowIcon, x, y), color: ACCENT },
      ...(active ? [{ test: (x, y) => Math.hypot(x - 0.8, y - 0.78) < 0.2, color: WHITE }, { test: dot, color: [47, 160, 100, 255] }] : []),
    ];
  return png(size, size, render(size, layers));
}

function appIcon(size) {
  const r = 0.22; const m = 0.06;
  const rounded = (x, y) => {
    const cx = Math.min(Math.max(x, m + r), 1 - m - r); const cy = Math.min(Math.max(y, m + r), 1 - m - r);
    return Math.hypot(x - cx, y - cy) <= r;
  };
  const big = fit(ARROW, 0.84, 0.16, 0.14);
  // A soft glow around the tip.
  const glow = [{ test: rounded, color: [232, 121, 79, 90], alpha: (x, y) => Math.max(0, 1 - Math.hypot(x - 0.3, y - 0.27) / 0.45) ** 2 }];
  return png(size, size, render(size, [
    { test: rounded, color: [27, 25, 30, 255] },
    ...glow,
    { test: (x, y) => nearEdge(big, x, y, 0.025), color: [255, 255, 255, 240] },
    { test: (x, y) => inPoly(big, x, y), color: ACCENT },
  ], 4));
}

const files = {
  'trayTemplate.png': tray(16, { template: true }),
  'trayTemplate@2x.png': tray(32, { template: true }),
  'trayActiveTemplate.png': tray(16, { template: true, active: true }),
  'trayActiveTemplate@2x.png': tray(32, { template: true, active: true }),
  'tray.png': tray(32, { template: false }),
  'tray-active.png': tray(32, { template: false, active: true }),
  'icon.png': appIcon(512),
};
for (const [name, data] of Object.entries(files)) { writeFileSync(join(OUT, name), data); console.log(`assets/${name}  ${data.length} bytes`); }
