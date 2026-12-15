// Hotkeys: parse an accelerator ("Ctrl+Space"), turn it into an Electron accelerator for the
// globalShortcut fallback, and match it against key events from the listen-only global hook
// (uiohook-napi), including key-up so that push to talk can be held.

// libuiohook virtual key codes (VC_*), the ones uiohook-napi reports as `keycode`.
export const KEYCODES = {
  Escape: 0x0001, Space: 0x0039, Enter: 0x001C, Tab: 0x000F, Backspace: 0x000E,
  A: 0x001E, B: 0x0030, C: 0x002E, D: 0x0020, E: 0x0012, F: 0x0021, G: 0x0022, H: 0x0023, I: 0x0017,
  J: 0x0024, K: 0x0025, L: 0x0026, M: 0x0032, N: 0x0031, O: 0x0018, P: 0x0019, Q: 0x0010, R: 0x0013,
  S: 0x001F, T: 0x0014, U: 0x0016, V: 0x002F, W: 0x0011, X: 0x002D, Y: 0x0015, Z: 0x002C,
  1: 0x0002, 2: 0x0003, 3: 0x0004, 4: 0x0005, 5: 0x0006, 6: 0x0007, 7: 0x0008, 8: 0x0009, 9: 0x000A, 0: 0x000B,
  F1: 0x003B, F2: 0x003C, F3: 0x003D, F4: 0x003E, F5: 0x003F, F6: 0x0040, F7: 0x0041, F8: 0x0042,
  F9: 0x0043, F10: 0x0044, F11: 0x0057, F12: 0x0058,
  Period: 0x0034, Comma: 0x0033, Slash: 0x0035, Semicolon: 0x0027, Quote: 0x0028, Backquote: 0x0029,
  Minus: 0x000C, Equal: 0x000D,
};

export const MODIFIER_CODES = {
  ctrl: [0x001D, 0x0E1D],
  alt: [0x0038, 0x0E38],
  shift: [0x002A, 0x0036],
  meta: [0x0E5B, 0x0E5C],
};

const ALL_MODIFIER_CODES = new Set(Object.values(MODIFIER_CODES).flat());

const KEY_ALIASES = {
  space: 'Space', esc: 'Escape', escape: 'Escape', enter: 'Enter', return: 'Enter', tab: 'Tab',
  backspace: 'Backspace', '.': 'Period', period: 'Period', ',': 'Comma', comma: 'Comma', '/': 'Slash',
  slash: 'Slash', ';': 'Semicolon', "'": 'Quote', '`': 'Backquote', '-': 'Minus', '=': 'Equal', plus: 'Equal',
};

/**
 * "Ctrl+Space" → { ctrl, alt, shift, meta, key: 'Space' }. CmdOrCtrl means Cmd on macOS.
 * Throws on something it cannot hold (no key, two keys, unknown key).
 */
export function parseAccelerator(accel, platform = process.platform) {
  const parts = String(accel || '').split('+').map((p) => p.trim()).filter(Boolean);
  const out = { ctrl: false, alt: false, shift: false, meta: false, key: null };
  for (const raw of parts) {
    const p = raw.toLowerCase();
    if (['ctrl', 'control'].includes(p)) out.ctrl = true;
    else if (['cmdorctrl', 'commandorcontrol'].includes(p)) { if (platform === 'darwin') out.meta = true; else out.ctrl = true; }
    else if (['cmd', 'command', 'meta', 'super', 'win', 'windows'].includes(p)) out.meta = true;
    else if (['alt', 'option', 'opt', 'altgr'].includes(p)) out.alt = true;
    else if (p === 'shift') out.shift = true;
    else {
      if (out.key) throw new Error(`"${accel}" has two keys; use modifiers plus one key.`);
      const name = KEY_ALIASES[p] || (raw.length === 1 ? raw.toUpperCase() : raw[0].toUpperCase() + raw.slice(1).toLowerCase());
      const fixed = /^F\d+$/i.test(raw) ? raw.toUpperCase() : name;
      if (!(fixed in KEYCODES)) throw new Error(`Unknown key "${raw}" in "${accel}".`);
      out.key = fixed;
    }
  }
  if (!out.key) throw new Error(`"${accel}" needs a key, e.g. Ctrl+Space.`);
  return out;
}

const ELECTRON_KEY = { Period: '.', Comma: ',', Slash: '/', Semicolon: ';', Quote: "'", Backquote: '`', Minus: '-', Equal: '=', Enter: 'Return' };

/** For globalShortcut: { ctrl, key: 'Space' } → "Control+Space". */
export function toElectronAccelerator(h) {
  const parts = [];
  if (h.ctrl) parts.push('Control');
  if (h.alt) parts.push('Alt');
  if (h.shift) parts.push('Shift');
  if (h.meta) parts.push('Super');
  parts.push(ELECTRON_KEY[h.key] || h.key);
  return parts.join('+');
}

/** Human label: "Ctrl+Space", "⌃Space" style is left to the UI. */
export function describeHotkey(h, platform = process.platform) {
  const mac = platform === 'darwin';
  const parts = [];
  if (h.ctrl) parts.push(mac ? '⌃' : 'Ctrl');
  if (h.alt) parts.push(mac ? '⌥' : 'Alt');
  if (h.shift) parts.push(mac ? '⇧' : 'Shift');
  if (h.meta) parts.push(mac ? '⌘' : 'Super');
  parts.push(h.key);
  return mac ? parts.join('') : parts.join('+');
}

export const isModifierCode = (code) => ALL_MODIFIER_CODES.has(code);

/**
 * Hold matcher for hook events ({ keycode, ctrlKey, altKey, shiftKey, metaKey }).
 * keydown(e) → 'press' once when the combination goes down (key repeat is ignored);
 * keyup(e)   → 'release' when the key or one of its modifiers comes up while held.
 * Extra modifiers do not match (Ctrl+Shift+Space is not Ctrl+Space).
 */
export function createHoldMatcher(h, codes = KEYCODES) {
  const keyCode = codes[h.key] ?? KEYCODES[h.key];
  const required = ['ctrl', 'alt', 'shift', 'meta'].filter((m) => h[m]);
  const requiredCodes = new Set(required.flatMap((m) => MODIFIER_CODES[m]));
  let held = false;

  const modsMatch = (e) => Boolean(e.ctrlKey) === h.ctrl && Boolean(e.altKey) === h.alt
    && Boolean(e.shiftKey) === h.shift && Boolean(e.metaKey) === h.meta;

  return {
    get held() { return held; },
    keydown(e) {
      if (held) return null;
      if (e.keycode === keyCode && modsMatch(e)) { held = true; return 'press'; }
      return null;
    },
    keyup(e) {
      if (!held) return null;
      if (e.keycode === keyCode || requiredCodes.has(e.keycode)) { held = false; return 'release'; }
      return null;
    },
    /** Part of this hotkey (so it is not taken for the human taking over). */
    involves(code) { return code === keyCode || requiredCodes.has(code); },
    reset() { held = false; },
  };
}
