// Where the popover opens: next to the tray icon when the OS tells us where it is (macOS, Windows),
// else in the corner of the work area where trays usually live (Linux reports no tray bounds).

const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));

/**
 * popoverPosition({ trayBounds, workArea, size, platform }) → { x, y }
 *   trayBounds: { x, y, width, height } or null/zero-sized
 *   workArea:   the work area of the display holding the tray (or the cursor)
 *   size:       { width, height } of the popover
 */
export function popoverPosition({ trayBounds, workArea, size, platform = process.platform, margin = 8 }) {
  const wa = workArea;
  const maxX = wa.x + wa.width - size.width - margin;
  const maxY = wa.y + wa.height - size.height - margin;
  const hasTray = trayBounds && trayBounds.width > 0 && trayBounds.height > 0;
  if (!hasTray) {
    // Linux panels are mostly on top; Windows' taskbar mostly at the bottom.
    const x = maxX;
    const y = platform === 'win32' ? maxY : wa.y + margin;
    return { x: Math.round(x), y: Math.round(y) };
  }
  const cx = trayBounds.x + trayBounds.width / 2;
  const cy = trayBounds.y + trayBounds.height / 2;
  let x = cx - size.width / 2;
  let y;
  const nearTop = cy < wa.y + wa.height / 2;
  if (nearTop) y = trayBounds.y + trayBounds.height + margin / 2;
  else y = trayBounds.y - size.height - margin / 2;
  // A taskbar on the left or right side: open beside it.
  const besideLeft = trayBounds.x + trayBounds.width <= wa.x + 2;
  const besideRight = trayBounds.x >= wa.x + wa.width - 2;
  if (besideLeft) { x = wa.x + margin; y = cy - size.height / 2; }
  if (besideRight) { x = maxX; y = cy - size.height / 2; }
  return { x: Math.round(clamp(x, wa.x + margin, maxX)), y: Math.round(clamp(y, wa.y + margin, maxY)) };
}
