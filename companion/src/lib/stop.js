// Stop and take over, from the listen-only global hook.
//   Esc twice within a second            → stop (every task)
//   the human moves, clicks or types     → pause (only while a task drives the real mouse and keyboard)
// Input the app itself causes (the server acting right after a `target` `act` event) is ignored for
// a short window, so the agent's own clicks do not count as the human taking over.

import { KEYCODES } from './hotkey.js';

export const ESC = KEYCODES.Escape;

/** press() on every Esc key-down; returns true on the second press within windowMs. */
export function createDoubleEsc({ windowMs = 1000, now = Date.now } = {}) {
  let last = -Infinity;
  let down = false;
  return {
    /** Esc went down. Key repeat (down without up) does not count as a second press. */
    press() {
      if (down) return false;
      down = true;
      const t = now();
      if (t - last <= windowMs) { last = -Infinity; return true; }
      last = t;
      return false;
    },
    release() { down = false; },
    reset() { last = -Infinity; down = false; },
  };
}

/** How long after an `act` the app's own input may still arrive. Typing takes longer than a click. */
export function syntheticWindowMs(action, { base = 150, perChar = 40, max = 5000 } = {}) {
  const a = String(action || '');
  const m = /^\s*type\s+(?:"((?:[^"\\]|\\.)*)"|(.*))$/i.exec(a);
  if (!m) return base;
  const text = m[1] ?? m[2] ?? '';
  return Math.min(max, base + perChar * text.length);
}

/**
 * Takeover detector. setActive(true) while a task runs in drive input.
 *   markSynthetic(x, y, action) on every `target` event (aim and act): input in the next moments,
 *     and pointer moves or clicks landing on that point, are the agent's own
 *   mouseMove(x, y) / mouseDown(x, y) / keyDown(code) → true when that is the human taking over
 * Small jitter (under thresholdPx from where the pointer was) is not a takeover. The event and the
 * input it announces race each other (the WebSocket vs. the OS), so a move onto the announced
 * point counts as the agent's even when it arrives first, as long as the point was announced.
 */
export function createTakeover({ thresholdPx = 8, expectMs = 2000, now = Date.now, ignoreKey = () => false } = {}) {
  let active = false;
  let ignoreUntil = -Infinity;
  let anchor = null;
  let expected = null;
  let fired = false;

  const inWindow = () => now() < ignoreUntil;
  const isExpected = (x, y) => Boolean(expected && now() <= expected.until && Number.isFinite(x) && Number.isFinite(y)
    && Math.hypot(x - expected.x, y - expected.y) <= thresholdPx * 2);

  function trip() {
    if (fired) return false; // one pause per activation is enough
    fired = true;
    return true;
  }

  return {
    get active() { return active; },
    setActive(on) {
      if (on && !active) { anchor = null; fired = false; }
      active = Boolean(on);
    },
    markSynthetic(x, y, action) {
      const t = now();
      ignoreUntil = Math.max(ignoreUntil, t + syntheticWindowMs(action));
      if (Number.isFinite(x) && Number.isFinite(y)) expected = { x, y, until: t + expectMs };
    },
    mouseMove(x, y) {
      if (!active || !anchor || inWindow() || isExpected(x, y)) { anchor = { x, y }; return false; }
      const d = Math.hypot(x - anchor.x, y - anchor.y);
      if (d < thresholdPx) return false;
      anchor = { x, y };
      return trip();
    },
    mouseDown(x, y) {
      if (!active || inWindow() || isExpected(x, y)) return false;
      return trip();
    },
    keyDown(code) {
      if (!active || inWindow() || ignoreKey(code)) return false;
      return trip();
    },
    /** After a resume: arm again. */
    rearm() { fired = false; anchor = null; },
  };
}
