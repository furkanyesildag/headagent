// Coordinates. The server reports `target` / `confirm` points in the input system's space (the
// same space as observe.screen):
//   macOS   — points, which are Electron's DIP already
//   Windows — physical pixels: Electron's screen.screenToDipPoint() converts them (it knows each
//             monitor's scale); without it, divide by the scale of the display that holds the point
//   Linux   — X11 pixels: divide by the display's scaleFactor (X11 has one global scale in Electron)
// Displays are Electron Display objects: { id, bounds: { x, y, width, height } (DIP), scaleFactor }.

const contains = (r, p) => p.x >= r.x && p.y >= r.y && p.x < r.x + r.width && p.y < r.y + r.height;

const scaled = (b, s) => ({ x: b.x * s, y: b.y * s, width: b.width * s, height: b.height * s });

function nearest(displays, p, rectOf) {
  let best = null; let bestD = Infinity;
  for (const d of displays) {
    const r = rectOf(d);
    const cx = Math.max(r.x, Math.min(p.x, r.x + r.width - 1));
    const cy = Math.max(r.y, Math.min(p.y, r.y + r.height - 1));
    const dist = Math.hypot(p.x - cx, p.y - cy);
    if (dist < bestD) { bestD = dist; best = d; }
  }
  return best;
}

/** The display whose physical rectangle holds a physical point (or the nearest one). */
export function displayAtPhysical(p, displays) {
  if (!displays?.length) return null;
  const rect = (d) => scaled(d.bounds, d.scaleFactor || 1);
  return displays.find((d) => contains(rect(d), p)) || nearest(displays, p, rect);
}

/** The display holding a DIP point (or the nearest one). */
export function displayAt(p, displays) {
  if (!displays?.length) return null;
  return displays.find((d) => contains(d.bounds, p)) || nearest(displays, p, (d) => d.bounds);
}

/** Input-system point → Electron DIP point. */
export function inputToDip(p, { platform = process.platform, displays = [], screenToDipPoint } = {}) {
  const x = Number(p?.x); const y = Number(p?.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (platform === 'darwin') return { x, y };
  if (platform === 'win32' && typeof screenToDipPoint === 'function') {
    const r = screenToDipPoint({ x, y });
    return { x: r.x, y: r.y };
  }
  const d = displayAtPhysical({ x, y }, displays);
  const s = d?.scaleFactor || 1;
  if (platform === 'win32' && d) {
    // Per-monitor: the display's DIP origin plus the offset inside it, scaled.
    const phys = scaled(d.bounds, s);
    return { x: d.bounds.x + (x - phys.x) / s, y: d.bounds.y + (y - phys.y) / s };
  }
  return { x: x / s, y: y / s };
}

/** Electron DIP point → { display, x, y } local to that display's overlay window. */
export function toOverlay(dip, displays) {
  if (!dip) return null;
  const d = displayAt(dip, displays);
  if (!d) return null;
  return { display: d, displayId: d.id, x: dip.x - d.bounds.x, y: dip.y - d.bounds.y };
}

/** Is a point inside any of the rectangles (with padding)? Rects: { x, y, width, height }. */
export function hitTest(p, rects, pad = 0) {
  if (!p || !rects?.length) return false;
  return rects.some((r) => p.x >= r.x - pad && p.y >= r.y - pad && p.x < r.x + r.width + pad && p.y < r.y + r.height + pad);
}

/**
 * Where to put a pill of size { width, height } near a local point, inside a display of size
 * { width, height }: to the lower right of the point, flipped when it would leave the screen.
 */
export function placePill(point, size, area, gap = 18, margin = 12) {
  let x = point.x + gap;
  let y = point.y + gap;
  if (x + size.width > area.width - margin) x = point.x - gap - size.width;
  if (y + size.height > area.height - margin) y = point.y - gap - size.height;
  x = Math.max(margin, Math.min(x, area.width - margin - size.width));
  y = Math.max(margin, Math.min(y, area.height - margin - size.height));
  return { x: Math.round(x), y: Math.round(y) };
}
