// Global input. With uiohook-napi (an optional dependency) the app gets a listen-only hook: it
// sees key-down and key-up (so push to talk can be held), Esc presses and the human's mouse and
// keyboard activity, and never swallows anything. Without it (not installed, or no permission on
// macOS), push to talk falls back to a globalShortcut used as a toggle, and a second shortcut stops
// everything.

import { createRequire } from 'node:module';
import { globalShortcut, systemPreferences } from 'electron';
import { parseAccelerator, toElectronAccelerator, describeHotkey, createHoldMatcher, KEYCODES } from '../lib/hotkey.js';
import { ESC } from '../lib/stop.js';

const require = createRequire(import.meta.url);

function loadHook(log) {
  try {
    const mod = require('uiohook-napi');
    if (!mod?.uIOhook) return null;
    return mod;
  } catch (e) {
    log?.('uiohook-napi is not available:', e.message);
    return null;
  }
}

/**
 * createInput({ hotkey, stopShortcut, handlers, log })
 * handlers: { pttDown, pttUp, pttToggle, escDown, escUp, stopAll, activity({ kind, x, y, code }) }
 * Returns { mode: 'hook' | 'shortcut' | 'none', hotkeyLabel, stopLabel, isPttKey(code), setHotkey(accel), dispose(), why }
 */
export function createInput({ hotkey = 'Ctrl+Space', stopShortcut = 'CommandOrControl+Alt+.', handlers, log }) {
  const platform = process.platform;
  let parsed = parseAccelerator(hotkey, platform);
  let matcher = null;
  let codes = KEYCODES;
  let hook = null;
  let mode = 'none';
  let why = '';
  const registered = [];

  const canHook = () => {
    if (platform !== 'darwin') return true;
    // The hook needs Accessibility on macOS; asking without a prompt here, onboarding prompts.
    try { return systemPreferences.isTrustedAccessibilityClient(false); } catch { return false; }
  };

  function startHook() {
    const mod = loadHook(log);
    if (!mod) { why = 'Install the optional uiohook-napi module to hold the hotkey and to stop with Esc twice.'; return false; }
    if (!canHook()) { why = 'Allow Accessibility (and Input Monitoring) for headagent Companion to hold the hotkey and to stop with Esc twice.'; return false; }
    const { uIOhook, UiohookKey } = mod;
    codes = { ...KEYCODES, ...(UiohookKey || {}) };
    matcher = createHoldMatcher(parsed, codes);
    const escCode = UiohookKey?.Escape ?? ESC;
    uIOhook.on('keydown', (e) => {
      if (e.keycode === escCode) handlers.escDown?.();
      if (matcher.keydown(e) === 'press') { handlers.pttDown?.(); return; }
      if (!matcher.held) handlers.activity?.({ kind: 'key', code: e.keycode });
    });
    uIOhook.on('keyup', (e) => {
      if (e.keycode === escCode) handlers.escUp?.();
      if (matcher.keyup(e) === 'release') handlers.pttUp?.();
    });
    uIOhook.on('mousemove', (e) => handlers.activity?.({ kind: 'move', x: e.x, y: e.y }));
    uIOhook.on('mousedown', (e) => handlers.activity?.({ kind: 'down', x: e.x, y: e.y }));
    uIOhook.on('wheel', (e) => handlers.activity?.({ kind: 'wheel', x: e.x, y: e.y }));
    try {
      uIOhook.start();
    } catch (e) {
      log?.('the global hook did not start:', e.message);
      uIOhook.removeAllListeners?.();
      why = `The global input hook did not start (${e.message}).`;
      return false;
    }
    hook = uIOhook;
    return true;
  }

  function register(accel, fn) {
    try {
      if (globalShortcut.register(accel, fn)) { registered.push(accel); return true; }
    } catch (e) { log?.(`shortcut ${accel}:`, e.message); }
    return false;
  }

  function startShortcuts() {
    const ok = register(toElectronAccelerator(parsed), () => handlers.pttToggle?.());
    if (!ok) why = `${describeHotkey(parsed, platform)} is taken by another app; pick another hotkey in Setup.`;
    if (stopShortcut) register(stopShortcut, () => handlers.stopAll?.());
    return ok;
  }

  if (startHook()) mode = 'hook';
  else if (startShortcuts()) mode = 'shortcut';

  return {
    get mode() { return mode; },
    get why() { return mode === 'hook' ? '' : why; },
    get hotkeyLabel() { return describeHotkey(parsed, platform); },
    get stopLabel() { return mode === 'shortcut' ? stopShortcut.replace('CommandOrControl', platform === 'darwin' ? 'Cmd' : 'Ctrl') : ''; },
    isPttKey(code) { return matcher ? matcher.involves(code) : false; },
    setHotkey(accel) {
      const next = parseAccelerator(accel, platform); // throws on a bad one
      parsed = next;
      if (mode === 'hook') { matcher = createHoldMatcher(parsed, codes); return; }
      for (const a of registered.splice(0)) globalShortcut.unregister(a);
      startShortcuts();
    },
    dispose() {
      if (hook) { try { hook.stop(); } catch { /* already stopped */ } hook.removeAllListeners?.(); hook = null; }
      for (const a of registered.splice(0)) { try { globalShortcut.unregister(a); } catch { /* gone */ } }
    },
  };
}
