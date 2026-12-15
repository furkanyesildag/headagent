// Just enough PNG for screenshots, with no dependencies: decode what screen capture tools write
// (8 or 16 bits, gray / RGB / palette / with alpha, not interlaced), shrink it, encode it again.

import { deflateSync, inflateSync } from 'node:zlib';

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export const isPng = (buf) => Buffer.isBuffer(buf) && buf.length > 8 && buf.subarray(0, 8).equals(SIG);

/** PNG bytes → { width, height, data } with data as RGBA, 4 bytes a pixel. */
export function decodePng(buf) {
  if (!isPng(buf)) throw new Error('Not a PNG image.');
  let pos = 8;
  let width = 0; let height = 0; let depth = 8; let type = 6; let interlace = 0;
  let palette = null; let trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const kind = buf.toString('latin1', pos + 4, pos + 8);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (kind === 'IHDR') {
      width = body.readUInt32BE(0); height = body.readUInt32BE(4);
      depth = body[8]; type = body[9]; interlace = body[12];
    } else if (kind === 'PLTE') palette = body;
    else if (kind === 'tRNS') trns = body;
    else if (kind === 'IDAT') idat.push(body);
    else if (kind === 'IEND') break;
  }
  if (!width || !height) throw new Error('PNG without a header.');
  if (interlace) throw new Error('Interlaced PNG is not supported.');
  if (depth !== 8 && depth !== 16) throw new Error(`PNG bit depth ${depth} is not supported.`);
  const ch = CHANNELS[type];
  if (!ch) throw new Error(`PNG color type ${type} is not supported.`);
  const bpp = ch * (depth / 8); // bytes a pixel
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  if (raw.length < (stride + 1) * height) throw new Error('PNG data is truncated.');
  const cur = Buffer.alloc(stride);
  const prev = Buffer.alloc(stride);
  const out = new Uint8Array(width * height * 4);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[p++];
    for (let i = 0; i < stride; i++) {
      const x = raw[p++];
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v;
      switch (filter) {
        case 0: v = x; break;
        case 1: v = x + a; break;
        case 2: v = x + b; break;
        case 3: v = x + ((a + b) >> 1); break;
        case 4: { const pa = Math.abs(b - c); const pb = Math.abs(a - c); const pc = Math.abs(a + b - 2 * c); v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); break; }
        default: throw new Error(`Bad PNG filter ${filter}.`);
      }
      cur[i] = v & 0xff;
    }
    for (let x = 0; x < width; x++) {
      const s = (i) => cur[x * bpp + i * (depth / 8)]; // the high byte of a 16-bit sample
      const o = (y * width + x) * 4;
      if (type === 3) {
        const k = s(0);
        out[o] = palette?.[k * 3] ?? 0; out[o + 1] = palette?.[k * 3 + 1] ?? 0; out[o + 2] = palette?.[k * 3 + 2] ?? 0;
        out[o + 3] = trns && k < trns.length ? trns[k] : 255;
      } else if (type === 0 || type === 4) {
        out[o] = out[o + 1] = out[o + 2] = s(0);
        out[o + 3] = type === 4 ? s(1) : 255;
      } else {
        out[o] = s(0); out[o + 1] = s(1); out[o + 2] = s(2);
        out[o + 3] = type === 6 ? s(3) : 255;
      }
    }
    prev.set(cur);
  }
  return { width, height, data: out };
}

function chunk(kind, body) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(kind, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, crc]);
}

/** { width, height, data (RGBA) } → PNG bytes (RGB: a screen has no transparency worth sending). */
export function encodePng({ width, height, data }, { alpha = false } = {}) {
  const ch = alpha ? 4 : 3;
  const stride = width * ch;
  const raw = Buffer.alloc((stride + 1) * height);
  let p = 0;
  for (let y = 0; y < height; y++) {
    raw[p++] = 1; // Sub: neighbouring pixels on a screen are mostly equal, so this compresses well
    const row = p;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      for (let i = 0; i < ch; i++) {
        const v = data[o + i];
        const left = x ? data[o - 4 + i] : 0;
        raw[row + x * ch + i] = (v - left) & 0xff;
      }
    }
    p += stride;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = alpha ? 6 : 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([SIG, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

/** Shrink to exactly width × height by averaging each source area (text stays readable). */
export function resize(img, width, height) {
  if (width === img.width && height === img.height) return img;
  const out = new Uint8Array(width * height * 4);
  const sx = img.width / width;
  const sy = img.height / height;
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor(y * sy); const y1 = Math.max(y0 + 1, Math.min(img.height, Math.floor((y + 1) * sy)));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor(x * sx); const x1 = Math.max(x0 + 1, Math.min(img.width, Math.floor((x + 1) * sx)));
      let r = 0; let g = 0; let b = 0; let a = 0; let n = 0;
      for (let yy = y0; yy < y1; yy++) {
        let i = (yy * img.width + x0) * 4;
        for (let xx = x0; xx < x1; xx++, i += 4) { r += img.data[i]; g += img.data[i + 1]; b += img.data[i + 2]; a += img.data[i + 3]; n++; }
      }
      const o = (y * width + x) * 4;
      out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = a / n;
    }
  }
  return { width, height, data: out };
}

// Vision models resize big images themselves, and then the coordinates they answer in no longer
// match what we sent. So we send an image they take as it is: per Anthropic's vision docs, Claude
// fits an image within a long edge and a budget of 28×28-pixel tiles; other vendors accept these sizes too.
export const TIERS = {
  standard: { maxEdge: 1568, maxTiles: 1568 },
  high: { maxEdge: 2576, maxTiles: 4784 }, // Claude 4.7 and later
};

/** Python's round(): exact halves go to the even neighbour (as the API does). */
const roundHalfEven = (v) => { const f = Math.floor(v); const d = v - f; return d > 0.5 || (d === 0.5 && f % 2 === 1) ? f + 1 : f; };

/** The largest aspect-preserving size within the tier's limits. */
export function fitSize(width, height, { maxEdge, maxTiles } = TIERS.standard) {
  const fits = (w, h) => Math.ceil(w / 28) * 28 <= maxEdge && Math.ceil(h / 28) * 28 <= maxEdge && Math.ceil(w / 28) * Math.ceil(h / 28) <= maxTiles;
  if (fits(width, height)) return { width, height };
  if (height > width) { const r = fitSize(height, width, { maxEdge, maxTiles }); return { width: r.height, height: r.width }; }
  const aspect = width / height;
  let lo = 1; let hi = width;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fits(mid, Math.max(roundHalfEven(mid / aspect), 1))) lo = mid; else hi = mid;
  }
  return { width: lo, height: Math.max(roundHalfEven(lo / aspect), 1) };
}

// ------------------------------------------------------------------ cropping and masking
// Rects are { x, y, width, height } in image pixels; fractions widen to whole pixels and
// anything outside the image is clipped, so callers can pass window bounds as they come.

function clipRect(img, r) {
  if (!r) return null;
  const x0 = Math.max(0, Math.floor(r.x || 0)); const y0 = Math.max(0, Math.floor(r.y || 0));
  const x1 = Math.min(img.width, Math.ceil((r.x || 0) + (r.width || 0))); const y1 = Math.min(img.height, Math.ceil((r.y || 0) + (r.height || 0)));
  return x1 > x0 && y1 > y0 ? { x0, y0, x1, y1 } : null;
}
const rectList = (img, rects) => (Array.isArray(rects) ? rects : [rects]).map((r) => clipRect(img, r)).filter(Boolean);
const pixel = (rgb) => new Uint8Array([rgb?.[0] ?? 0, rgb?.[1] ?? 0, rgb?.[2] ?? 0, 255]);
function solidRow(n, px) {
  const row = new Uint8Array(n * 4);
  for (let i = 0; i < row.length; i += 4) row.set(px, i);
  return row;
}

/** The part of the image inside `rect` (clipped to the image). */
export function crop(img, rect) {
  const c = clipRect(img, rect);
  if (!c) throw new Error('The crop area is outside the image.');
  const width = c.x1 - c.x0; const height = c.y1 - c.y0;
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const s = ((c.y0 + y) * img.width + c.x0) * 4;
    out.set(img.data.subarray(s, s + width * 4), y * width * 4);
  }
  return { width, height, data: out };
}

/** A copy of the image with `rect` (or several) painted `rgb`. */
export function fillRect(img, rect, rgb = [0, 0, 0]) {
  const data = new Uint8Array(img.data);
  for (const c of rectList(img, rect)) {
    const row = solidRow(c.x1 - c.x0, pixel(rgb));
    for (let y = c.y0; y < c.y1; y++) data.set(row, (y * img.width + c.x0) * 4);
  }
  return { width: img.width, height: img.height, data };
}

/**
 * A copy of the image where only the union of `rects` is left and everything else is painted
 * `rgb` (privacy: the model sees the target window, not the rest of the person's screen).
 * Whole rows are copied at once, so a 4K frame takes milliseconds.
 */
export function maskOutside(img, rects, rgb = [0, 0, 0]) {
  const { width, height } = img;
  const out = new Uint8Array(width * height * 4);
  const row = solidRow(width, pixel(rgb));
  for (let y = 0; y < height; y++) out.set(row, y * width * 4);
  for (const c of rectList(img, rects)) {
    for (let y = c.y0; y < c.y1; y++) {
      const s = (y * width + c.x0) * 4;
      out.set(img.data.subarray(s, (y * width + c.x1) * 4), s);
    }
  }
  return { width, height, data: out };
}
