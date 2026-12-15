// Screen capture and mouse / keyboard input on each OS, through tools the OS already has (or one
// small package), so headagent stays dependency-free:
//
//   Linux X11      capture: maim | scrot | import (ImageMagick) | gnome-screenshot    input: xdotool
//   Linux Wayland  capture: grim | gnome-screenshot | spectacle                       input: ydotool (+ ydotoold)
//   macOS          capture: screencapture       input: JavaScript for Automation (osascript), no install
//   Windows        capture and input: PowerShell with user32 (SendInput), no install
//
// A driver turns actions (already in its own input coordinates) into steps: commands to run, a
// script, or pauses. plan() is pure, so the tests check every OS without moving anything.

import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { crop, decodePng, encodePng } from './png.js';

/** Is `bin` on PATH? (no shell; .exe / .cmd on Windows) */
export function hasBin(bin, env = process.env, platform = process.platform) {
  const exts = platform === 'win32' ? ['', '.exe', '.cmd'] : [''];
  return (env.PATH || '').split(delimiter).some((d) => d && exts.some((e) => existsSync(join(d, bin + e))));
}

/** Run a command; resolves { code, stdout, stderr }, rejects only when it cannot start. */
export function execTool(cmd, args = [], { input, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    let out = ''; let err = '';
    let child;
    try { child = spawn(cmd, args, { stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true }); } catch (e) { reject(e); return; }
    const t = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; if (err.length > 20_000) err = err.slice(-10_000); });
    child.on('error', (e) => { clearTimeout(t); reject(e.code === 'ENOENT' ? new Error(`\`${cmd}\` is not installed or not on PATH.`) : e); });
    child.on('close', (code) => { clearTimeout(t); resolve({ code, stdout: out, stderr: err.trim() }); });
    if (input != null) child.stdin.end(input);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MOD_ORDER = ['ctrl', 'alt', 'shift', 'cmd'];
const splitKeys = (keys) => ({ mods: MOD_ORDER.filter((m) => keys.includes(m)), main: keys.filter((k) => !MOD_ORDER.includes(k))[0] || null });

async function ok(p, what) {
  const r = await p;
  if (r.code !== 0) throw new Error(`${what} failed${r.stderr ? `: ${r.stderr.split('\n').slice(-3).join(' ')}` : ` (exit code ${r.code})`}`);
  return r;
}

const numbers = (s) => (String(s).match(/-?\d+(\.\d+)?/g) || []).map(Number);

/** Run planned steps one after another. */
async function runSteps(steps, exec) {
  for (const s of steps) {
    if (s.sleep != null) { await sleep(s.sleep); continue; }
    await ok(exec(s.cmd, s.args || [], { input: s.input }), s.what || s.cmd);
  }
}

// ------------------------------------------------------------------ Linux / X11 (xdotool)

const XDO_KEYS = {
  ctrl: 'ctrl', shift: 'shift', alt: 'alt', cmd: 'super', enter: 'Return', esc: 'Escape', tab: 'Tab', backspace: 'BackSpace', delete: 'Delete', insert: 'Insert',
  up: 'Up', down: 'Down', left: 'Left', right: 'Right', home: 'Home', end: 'End', pageup: 'Prior', pagedown: 'Next', space: 'space',
  '-': 'minus', '=': 'equal', '[': 'bracketleft', ']': 'bracketright', '\\': 'backslash', ';': 'semicolon', "'": 'apostrophe', ',': 'comma', '.': 'period', '/': 'slash', '`': 'grave',
};
const xdoKey = (k) => XDO_KEYS[k] || (/^f\d+$/.test(k) ? k.toUpperCase() : k);
const XDO_BUTTON = { left: 1, middle: 2, right: 3 };

export function planX11(actions) {
  const steps = [];
  const xdo = (...args) => steps.push({ cmd: 'xdotool', args: args.map(String), what: 'xdotool' });
  for (const a of actions) {
    switch (a.op) {
      case 'move': xdo('mousemove', a.x, a.y); break;
      case 'click': xdo('mousemove', a.x, a.y, 'click', '--repeat', a.count || 1, '--delay', 90, XDO_BUTTON[a.button] || 1); break;
      case 'drag': xdo('mousemove', a.x, a.y, 'mousedown', 1, 'sleep', 0.15, 'mousemove', Math.round((a.x + a.x2) / 2), Math.round((a.y + a.y2) / 2), 'sleep', 0.1, 'mousemove', a.x2, a.y2, 'sleep', 0.15, 'mouseup', 1); break;
      case 'scroll': {
        const args = ['mousemove', a.x, a.y];
        if (a.dy) args.push('click', '--repeat', Math.abs(a.dy), '--delay', 30, a.dy > 0 ? 5 : 4);
        if (a.dx) args.push('click', '--repeat', Math.abs(a.dx), '--delay', 30, a.dx > 0 ? 7 : 6);
        xdo(...args);
        break;
      }
      case 'type': xdo('type', '--delay', 12, '--', a.text); break;
      case 'press': xdo('key', '--clearmodifiers', a.keys.map(xdoKey).join('+')); break;
      case 'wait': steps.push({ sleep: a.ms }); break;
      default: break;
    }
  }
  return steps;
}

// ------------------------------------------------------------------ Linux / Wayland (ydotool)

// Linux input event codes (linux/input-event-codes.h): ydotool presses keys by code.
const EV = { esc: 1, '-': 12, '=': 13, backspace: 14, tab: 15, '[': 26, ']': 27, enter: 28, ctrl: 29, ';': 39, "'": 40, '`': 41, shift: 42, '\\': 43, ',': 51, '.': 52, '/': 53, alt: 56, space: 57, home: 102, up: 103, pageup: 104, left: 105, right: 106, end: 107, down: 108, pagedown: 109, insert: 110, delete: 111, cmd: 125 };
'1234567890'.split('').forEach((d, i) => { EV[d] = 2 + i; });
'qwertyuiop'.split('').forEach((c, i) => { EV[c] = 16 + i; });
'asdfghjkl'.split('').forEach((c, i) => { EV[c] = 30 + i; });
'zxcvbnm'.split('').forEach((c, i) => { EV[c] = 44 + i; });
for (let i = 1; i <= 10; i++) EV[`f${i}`] = 58 + i;
EV.f11 = 87; EV.f12 = 88;
const YDO_BUTTON = { left: 0, right: 1, middle: 2 };

export function planWayland(actions) {
  const steps = [];
  const ydo = (...args) => steps.push({ cmd: 'ydotool', args: args.map(String), what: 'ydotool' });
  const moveTo = (x, y) => ydo('mousemove', '--absolute', '-x', x, '-y', y);
  for (const a of actions) {
    switch (a.op) {
      case 'move': moveTo(a.x, a.y); break;
      case 'click': moveTo(a.x, a.y); ydo('click', '--repeat', a.count || 1, '--next-delay', 90, `0x${(0xc0 | YDO_BUTTON[a.button]).toString(16).toUpperCase()}`); break;
      case 'drag': moveTo(a.x, a.y); ydo('click', '0x40'); steps.push({ sleep: 150 }); moveTo(a.x2, a.y2); steps.push({ sleep: 150 }); ydo('click', '0x80'); break;
      case 'scroll': moveTo(a.x, a.y); ydo('mousemove', '--wheel', '-x', a.dx, '-y', -a.dy); break;
      case 'type': ydo('type', '--key-delay', 12, '--', a.text); break;
      case 'press': {
        const codes = a.keys.map((k) => EV[k]).filter((c) => c != null);
        ydo('key', ...codes.map((c) => `${c}:1`), ...[...codes].reverse().map((c) => `${c}:0`));
        break;
      }
      case 'wait': steps.push({ sleep: a.ms }); break;
      default: break;
    }
  }
  return steps;
}

// ------------------------------------------------------------------ macOS (JavaScript for Automation)

// Mouse through Quartz events; text and keys through System Events (needs Accessibility for the terminal).
const MAC_CODES = {
  enter: 36, tab: 48, space: 49, backspace: 51, esc: 53, delete: 117, home: 115, end: 119, pageup: 116, pagedown: 121, left: 123, right: 124, down: 125, up: 126,
  cmd: 55, shift: 56, alt: 58, ctrl: 59, insert: 114,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
};
const MAC_USING = { cmd: 'command down', ctrl: 'control down', alt: 'option down', shift: 'shift down' };
// Quartz mouse event types and buttons: [down, up, button]
const MAC_BUTTON = { left: [1, 2, 0], right: [3, 4, 1], middle: [25, 26, 2] };

const MAC_PRELUDE = `ObjC.import('CoreGraphics');
function M(t, x, y, b, n) { var e = $.CGEventCreateMouseEvent(null, t, $.CGPointMake(x, y), b); if (n) $.CGEventSetIntegerValueField(e, 1, n); $.CGEventPost(0, e); }
var SE = null; function se() { if (!SE) SE = Application('System Events'); return SE; }
function W(dy, dx) { var e = null; try { e = $.CGEventCreateScrollWheelEvent2(null, 1, 2, dy, dx, 0); } catch (_) { e = null; }
  if (e) { $.CGEventPost(0, e); return; }
  for (var i = 0; i < Math.abs(dy) * 3; i++) se().keyCode(dy < 0 ? 125 : 126); }`;

export function planMac(actions) {
  const lines = [MAC_PRELUDE];
  for (const a of actions) {
    switch (a.op) {
      case 'move': lines.push(`M(5, ${a.x}, ${a.y}, 0);`); break;
      case 'click': {
        const [down, up, b] = MAC_BUTTON[a.button] || MAC_BUTTON.left;
        lines.push(`M(5, ${a.x}, ${a.y}, 0); delay(0.05);`);
        for (let i = 1; i <= (a.count || 1); i++) lines.push(`M(${down}, ${a.x}, ${a.y}, ${b}, ${i}); M(${up}, ${a.x}, ${a.y}, ${b}, ${i}); delay(0.06);`);
        break;
      }
      case 'drag': {
        lines.push(`M(5, ${a.x}, ${a.y}, 0); M(1, ${a.x}, ${a.y}, 0, 1); delay(0.12);`);
        for (let i = 1; i <= 8; i++) lines.push(`M(6, ${Math.round(a.x + ((a.x2 - a.x) * i) / 8)}, ${Math.round(a.y + ((a.y2 - a.y) * i) / 8)}, 0); delay(0.02);`);
        lines.push(`M(2, ${a.x2}, ${a.y2}, 0, 1);`);
        break;
      }
      case 'scroll': lines.push(`M(5, ${a.x}, ${a.y}, 0); delay(0.05); W(${-a.dy}, ${-a.dx});`); break;
      case 'type': {
        const parts = a.text.split('\n');
        parts.forEach((p, i) => {
          if (p) lines.push(`se().keystroke(${JSON.stringify(p)});`);
          if (i < parts.length - 1) lines.push('se().keyCode(36);');
        });
        break;
      }
      case 'press': {
        const { mods, main } = splitKeys(a.keys);
        const using = mods.length ? `, { using: ${JSON.stringify(mods.map((m) => MAC_USING[m]))} }` : '';
        if (!main) lines.push(`se().keyCode(${MAC_CODES[mods[0]]});`);
        else if (MAC_CODES[main] != null) lines.push(`se().keyCode(${MAC_CODES[main]}${using});`);
        else lines.push(`se().keystroke(${JSON.stringify(main)}${using});`);
        break;
      }
      case 'wait': lines.push(`delay(${a.ms / 1000});`); break;
      default: break;
    }
  }
  lines.push("'ok'");
  return [{ cmd: 'osascript', args: ['-l', 'JavaScript', '-'], input: lines.join('\n'), what: 'osascript (allow Accessibility for your terminal in System Settings → Privacy & Security)' }];
}

// ------------------------------------------------------------------ Windows (PowerShell + user32)

const WIN_HELPER = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class HA {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
  [DllImport("user32.dll")] static extern void mouse_event(uint f, int dx, int dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }
  public static void Key(byte vk, bool down, bool ext) { keybd_event(vk, 0, (down ? 0u : 2u) | (ext ? 1u : 0u), UIntPtr.Zero); }
  public static void Btn(uint f) { mouse_event(f, 0, 0, 0, UIntPtr.Zero); }
  public static void Wheel(int v, bool h) { mouse_event(h ? 0x1000u : 0x0800u, 0, 0, v, UIntPtr.Zero); }
  public static void Text(string s) {
    foreach (char c in s) {
      if (c == '\\n') { Key(0x0D, true, false); Key(0x0D, false, false); continue; }
      INPUT[] a = new INPUT[2];
      a[0].type = 1; a[0].u.ki.wScan = c; a[0].u.ki.dwFlags = 4;
      a[1].type = 1; a[1].u.ki.wScan = c; a[1].u.ki.dwFlags = 6;
      SendInput(2, a, Marshal.SizeOf(typeof(INPUT)));
      System.Threading.Thread.Sleep(8);
    }
  }
}
'@
# Per-monitor aware (Windows 10 1703+), so every monitor is in physical pixels; older Windows: system aware.
try { if (-not [HA]::SetProcessDpiAwarenessContext([IntPtr](-4))) { [void][HA]::SetProcessDPIAware() } } catch { [void][HA]::SetProcessDPIAware() }`;

const VK = {
  enter: 0x0d, esc: 0x1b, tab: 0x09, backspace: 0x08, space: 0x20, ctrl: 0x11, shift: 0x10, alt: 0x12, cmd: 0x5b,
  delete: 0x2e, insert: 0x2d, up: 0x26, down: 0x28, left: 0x25, right: 0x27, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22,
  '-': 0xbd, '=': 0xbb, '[': 0xdb, ']': 0xdd, '\\': 0xdc, ';': 0xba, "'": 0xde, ',': 0xbc, '.': 0xbe, '/': 0xbf, '`': 0xc0,
};
for (let i = 1; i <= 12; i++) VK[`f${i}`] = 0x6f + i;
const EXTENDED = new Set(['delete', 'insert', 'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown', 'cmd']);
const vkOf = (k) => VK[k] ?? (/^[a-z0-9]$/.test(k) ? k.toUpperCase().charCodeAt(0) : null);
const WIN_BUTTON = { left: [0x02, 0x04], right: [0x08, 0x10], middle: [0x20, 0x40] };
const psStr = (s) => `'${String(s).replace(/'/g, "''")}'`;

export function planWindows(actions) {
  const lines = [WIN_HELPER];
  for (const a of actions) {
    switch (a.op) {
      case 'move': lines.push(`[void][HA]::SetCursorPos(${a.x}, ${a.y})`); break;
      case 'click': {
        const [down, up] = WIN_BUTTON[a.button] || WIN_BUTTON.left;
        lines.push(`[void][HA]::SetCursorPos(${a.x}, ${a.y}); Start-Sleep -Milliseconds 40`);
        for (let i = 0; i < (a.count || 1); i++) lines.push(`[HA]::Btn(${down}); [HA]::Btn(${up}); Start-Sleep -Milliseconds 60`);
        break;
      }
      case 'drag':
        lines.push(`[void][HA]::SetCursorPos(${a.x}, ${a.y}); [HA]::Btn(2); Start-Sleep -Milliseconds 120`);
        for (let i = 1; i <= 8; i++) lines.push(`[void][HA]::SetCursorPos(${Math.round(a.x + ((a.x2 - a.x) * i) / 8)}, ${Math.round(a.y + ((a.y2 - a.y) * i) / 8)}); Start-Sleep -Milliseconds 20`);
        lines.push('[HA]::Btn(4)');
        break;
      case 'scroll':
        lines.push(`[void][HA]::SetCursorPos(${a.x}, ${a.y}); Start-Sleep -Milliseconds 40`);
        if (a.dy) lines.push(`[HA]::Wheel(${-a.dy * 120}, $false)`);
        if (a.dx) lines.push(`[HA]::Wheel(${a.dx * 120}, $true)`);
        break;
      case 'type': lines.push(`[HA]::Text(${psStr(a.text)})`); break;
      case 'press': {
        const keys = a.keys.map((k) => [vkOf(k), EXTENDED.has(k)]).filter(([v]) => v != null);
        const ext = (e) => (e ? '$true' : '$false');
        lines.push([...keys.map(([v, e]) => `[HA]::Key(${v}, $true, ${ext(e)})`), ...[...keys].reverse().map(([v, e]) => `[HA]::Key(${v}, $false, ${ext(e)})`)].join('; '));
        break;
      }
      case 'wait': lines.push(`Start-Sleep -Milliseconds ${a.ms}`); break;
      default: break;
    }
  }
  return [powershell(lines.join('\n'), 'PowerShell input')];
}

const powershell = (script, what) => ({ cmd: 'powershell', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'], input: script, what });

// ------------------------------------------------------------------ displays, app windows, background input
//
// Coordinates everywhere below are the driver's input coordinates, the same space perform() takes:
//   X11      pixels, origin at the root window's top-left (never negative)
//   Wayland  compositor layout coordinates (logical pixels)
//   macOS    points, global Quartz space: origin at the main display's top-left, y down (others can be negative)
//   Windows  physical pixels of the virtual screen (per-monitor DPI aware), origin at the primary's top-left
// A display is { id, name, x, y, width, height, primary, scale }: `id` counts from 1 in the OS's order
// (on macOS the same number `screencapture -D` takes), `scale` is pixels per input unit.
// A window is { id, app, pid, title, x, y, width, height, focused }, front to back.

/** The display `display` names: its id, its name, 'primary' / 'main', or a display object. */
export function findDisplay(displays, display) {
  if (display == null || display === '') return null;
  if (typeof display === 'object') return displays.find((d) => d.id === display.id) || (Number.isFinite(display.width) ? { x: 0, y: 0, ...display } : null);
  const s = String(display).trim().toLowerCase();
  if (s === 'primary' || s === 'main') return displays.find((d) => d.primary) || displays[0] || null;
  return displays.find((d) => String(d.id) === s) || displays.find((d) => String(d.name || '').toLowerCase() === s) || null;
}

/**
 * The windows that `app` names, best match first: a pid or window id, then the app's name (exact,
 * then part of it), then part of the title; case-insensitive, ".exe" / ".app" ignored. The focused
 * window comes first among equal matches. `app` may also be { windowId | id, pid }.
 */
export function findWindows(windows, app) {
  if (app == null || app === '') return [];
  if (typeof app === 'object') {
    const id = app.windowId ?? app.id;
    return windows.filter((w) => (id != null ? String(w.id) === String(id) : app.pid != null && w.pid === app.pid));
  }
  const bare = (s) => String(s || '').trim().toLowerCase().replace(/\.(exe|app)$/, '');
  const q = bare(app);
  const num = /^\d+$/.test(q) ? Number(q) : null;
  const rank = (w) => {
    const name = bare(w.app);
    if (num != null && (w.pid === num || String(w.id) === q)) return 0;
    if (name === q) return 1;
    if (q && name.includes(q)) return 2;
    if (q && String(w.title || '').toLowerCase().includes(q)) return 3;
    return -1;
  };
  return windows.map((w, i) => ({ w, i, r: rank(w) })).filter((m) => m.r >= 0)
    .sort((a, b) => a.r - b.r || Number(!!b.w.focused) - Number(!!a.w.focused) || a.i - b.i).map((m) => m.w);
}

const targetOf = (t = {}) => ({ windowId: t.windowId ?? t.id ?? null, pid: t.pid ?? null });
const MOUSE_OPS = new Set(['move', 'click', 'drag', 'scroll']);

// ------------------------------------------------------------------ X11: displays, windows, capture, background keys

export const planX11Displays = () => [{ cmd: 'xrandr', args: ['--listmonitors'], what: 'xrandr' }];

/** `xrandr --listmonitors`:  " 0: +*DP-5 2048/600x1152/340+0+0  DP-5" (* marks the primary). */
export function parseXrandrMonitors(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\s*(\d+):\s+([+*]*)(\S+)\s+(\d+)\/\d+x(\d+)\/\d+([+-]\d+)([+-]\d+)(?:\s+(\S+))?/);
    if (!m) continue;
    out.push({ id: Number(m[1]) + 1, name: m[8] || m[3], x: Number(m[6]), y: Number(m[7]), width: Number(m[4]), height: Number(m[5]), primary: m[2].includes('*'), scale: 1 });
  }
  if (out.length && !out.some((d) => d.primary)) out[0].primary = true;
  return out;
}

/** `xdotool getwindowgeometry --shell` (or getmouselocation --shell) → { window, x, y, width, height, screen } */
export function parseXdoShell(text) {
  const out = {};
  for (const m of String(text).matchAll(/^([A-Z]+)=(-?\d+)\s*$/gm)) out[m[1].toLowerCase()] = Number(m[2]);
  return out;
}

// xprop prints strings in C escapes: \" \\ and, outside a UTF-8 locale, octal bytes (\303\274).
function unescapeXprop(s) {
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && /^[0-7]{3}$/.test(s.slice(i + 1, i + 4))) { bytes.push(parseInt(s.slice(i + 1, i + 4), 8)); i += 3; continue; }
    const escaped = s[i] === '\\' && i + 1 < s.length;
    if (escaped) i++;
    let ch = String.fromCodePoint(s.codePointAt(i));
    if (ch.length === 2) i++; // a character outside the BMP is two UTF-16 units
    if (escaped && ch === 'n') ch = '\n';
    bytes.push(...Buffer.from(ch, 'utf8'));
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * xprop output → { NAME: { strings, numbers, atoms, ids } } for each property that was found.
 *   WM_CLASS(STRING) = "code", "Code"      _NET_WM_PID(CARDINAL) = 4242
 *   _NET_WM_STATE(ATOM) = _NET_WM_STATE_HIDDEN, …    _NET_CLIENT_LIST_STACKING(WINDOW): window id # 0x1800004, …
 */
export function parseXprop(text) {
  const out = {};
  for (const line of String(text).split('\n')) {
    const m = line.match(/^([A-Za-z0-9_]+)\(([A-Z0-9_]+)\)(?: = |: window id # )(.*)$/);
    if (!m) continue;
    const v = m[3];
    out[m[1]] = {
      type: m[2],
      strings: [...v.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((s) => unescapeXprop(s[1])),
      numbers: m[2] === 'CARDINAL' || m[2] === 'INTEGER' ? numbers(v) : [],
      atoms: m[2] === 'ATOM' ? v.split(',').map((s) => s.trim()).filter(Boolean) : [],
      ids: m[2] === 'WINDOW' ? (v.match(/0x[0-9a-f]+/gi) || []).map((h) => parseInt(h, 16)) : [],
    };
  }
  return out;
}

export const X11_WINDOW_PROPS = ['_NET_WM_NAME', 'WM_NAME', '_NET_WM_PID', 'WM_CLASS', '_NET_WM_STATE', '_NET_WM_WINDOW_TYPE', '_NET_WM_DESKTOP', '_GTK_FRAME_EXTENTS'];

/** Steps that list app windows: the window manager's stacking list, then two reads per window. */
export const planX11Windows = () => [{ cmd: 'xprop', args: ['-root', '_NET_CLIENT_LIST_STACKING', '_NET_CLIENT_LIST', '_NET_ACTIVE_WINDOW', '_NET_CURRENT_DESKTOP'], what: 'xprop' }];
export const planX11WindowInfo = (id) => [
  { cmd: 'xprop', args: ['-id', String(id), ...X11_WINDOW_PROPS], what: 'xprop' },
  { cmd: 'xdotool', args: ['getwindowgeometry', '--shell', String(id)], what: 'xdotool' },
];

/**
 * One X11 window from its xprop and geometry output, or null when it is not a visible app window
 * (minimized, on another workspace, a dock or the desktop). GTK client-side decorations draw a
 * shadow inside the window, so _GTK_FRAME_EXTENTS is taken off to get the visible frame.
 */
export function x11Window(id, propsText, geomText, { current = null, active = 0, comm = null } = {}) {
  const p = parseXprop(propsText);
  const g = parseXdoShell(geomText);
  if (!Number.isFinite(g.width) || g.width < 2 || g.height < 2) return null;
  const atoms = (k) => p[k]?.atoms || [];
  if (atoms('_NET_WM_STATE').includes('_NET_WM_STATE_HIDDEN')) return null;
  if (atoms('_NET_WM_WINDOW_TYPE').some((t) => /_(DESKTOP|DOCK)$/.test(t))) return null;
  const desk = p._NET_WM_DESKTOP?.numbers[0];
  if (current != null && desk != null && desk !== 0xffffffff && desk !== -1 && desk !== current) return null;
  const [l = 0, r = 0, t = 0, b = 0] = p._GTK_FRAME_EXTENTS?.numbers || [];
  const pid = p._NET_WM_PID?.numbers[0] ?? null;
  const cls = p.WM_CLASS?.strings || [];
  return {
    id, app: comm || cls[1] || cls[0] || '', pid, title: p._NET_WM_NAME?.strings[0] ?? p.WM_NAME?.strings[0] ?? '',
    x: g.x + l, y: g.y + t, width: Math.max(1, g.width - l - r), height: Math.max(1, g.height - t - b), focused: id === active,
  };
}

/** Capture one display: maim and import crop on their own; null means capture the screen and crop it here. */
export function planX11Capture(capturer, file, rect) {
  const geom = `${rect.width}x${rect.height}+${rect.x}+${rect.y}`;
  if (capturer === 'maim') return { cmd: 'maim', args: ['-g', geom, file], what: 'maim' };
  if (capturer === 'import') return { cmd: 'import', args: ['-window', 'root', '-crop', geom, '+repage', file], what: 'import' };
  return null; // scrot's region flag is not in older versions; gnome-screenshot has none
}

/**
 * Keys and text to one X11 window without focusing it: xdotool --window sends them with XSendEvent.
 * Many apps ignore such synthetic events (xterm by default, some games and toolkits), and there is no
 * way to click a background window on X11 without moving the pointer, so mouse actions are refused.
 */
export function planX11To(target, actions) {
  const { windowId } = targetOf(target);
  if (windowId == null) throw new Error('Background input on X11 needs a window id (from listWindows()).');
  const bad = actions.find((a) => MOUSE_OPS.has(a.op));
  if (bad) throw new Error(`On X11 a background window cannot get "${bad.op}" without moving your pointer; use keys and text, or drive the real mouse.`);
  const steps = [];
  for (const a of actions) {
    if (a.op === 'type') steps.push({ cmd: 'xdotool', args: ['type', '--window', String(windowId), '--delay', '12', '--', a.text], what: 'xdotool' });
    else if (a.op === 'press') steps.push({ cmd: 'xdotool', args: ['key', '--window', String(windowId), a.keys.map(xdoKey).join('+')], what: 'xdotool' });
    else if (a.op === 'wait') steps.push({ sleep: a.ms });
  }
  return steps;
}

// ------------------------------------------------------------------ Wayland: displays (where the compositor tells), capture

/** sway / wlroots compositors can list outputs; GNOME and KDE have no command for it. */
export function planWaylandDisplays(has) {
  if (has('swaymsg')) return [{ cmd: 'swaymsg', args: ['-t', 'get_outputs', '-r'], what: 'swaymsg' }];
  if (has('wlr-randr')) return [{ cmd: 'wlr-randr', args: ['--json'], what: 'wlr-randr' }];
  return [];
}

/** `swaymsg -t get_outputs -r` or `wlr-randr --json` → displays in layout coordinates. */
export function parseWaylandOutputs(json) {
  let list;
  try { list = JSON.parse(json); } catch { return []; }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const o of list) {
    if (o.active === false || o.enabled === false) continue;
    const scale = Number(o.scale) || 1;
    let rect = o.rect;
    if (!rect) { // wlr-randr: position + the current mode in pixels
      const mode = (o.modes || []).find((m) => m.current) || {};
      const turned = /90|270/.test(String(o.transform || ''));
      const w = Math.round((turned ? mode.height : mode.width) / scale); const h = Math.round((turned ? mode.width : mode.height) / scale);
      rect = { x: o.position?.x ?? 0, y: o.position?.y ?? 0, width: w, height: h };
    }
    if (!(rect.width > 0 && rect.height > 0)) continue;
    out.push({ id: out.length + 1, name: o.name, x: rect.x, y: rect.y, width: rect.width, height: rect.height, primary: false, scale, focused: !!o.focused });
  }
  // Wayland has no primary output: take the focused one (sway), else the first.
  if (out.length) (out.find((d) => d.focused) || out[0]).primary = true;
  return out.map(({ focused, ...d }) => d);
}

export function planWaylandCapture(capturer, file, display) {
  if (capturer !== 'grim') return null;
  if (display.name) return { cmd: 'grim', args: ['-o', display.name, file], what: 'grim' };
  return { cmd: 'grim', args: ['-g', `${display.x},${display.y} ${display.width}x${display.height}`, file], what: 'grim' };
}

/** Wayland gives one client no way to send input to another app's window. */
export function planWaylandTo() {
  throw new Error('Wayland does not let one app send input to another app\'s window; use drive input (ydotool) instead.');
}

// ------------------------------------------------------------------ macOS: displays, windows, capture, input to one app

const jxaStep = (script, what) => ({ cmd: 'osascript', args: ['-l', 'JavaScript', '-'], input: script, what });

// NSScreen gives each display's CGDirectDisplayID and scale; CGDisplayBounds gives its rect in global points.
export const planMacDisplays = () => [jxaStep(`ObjC.import('AppKit'); ObjC.import('CoreGraphics');
var s = $.NSScreen.screens, out = [];
for (var i = 0; i < s.count; i++) {
  var sc = s.objectAtIndex(i), cg = ObjC.unwrap(sc.deviceDescription.objectForKey('NSScreenNumber')), b = $.CGDisplayBounds(cg), name = '';
  try { name = ObjC.unwrap(sc.localizedName) || ''; } catch (e) { name = ''; }
  out.push({ cg: cg, name: name, x: b.origin.x, y: b.origin.y, width: b.size.width, height: b.size.height, scale: sc.backingScaleFactor, main: !!$.CGDisplayIsMain(cg) });
}
JSON.stringify(out)`, 'osascript (displays)')];

export function parseMacDisplays(json) {
  const list = JSON.parse(json);
  return list.map((d, i) => ({ id: i + 1, name: d.name || `display ${d.cg}`, cgId: d.cg, x: Math.round(d.x), y: Math.round(d.y), width: Math.round(d.width), height: Math.round(d.height), primary: !!d.main, scale: Number(d.scale) || 1 }));
}

// kCGWindowListOptionOnScreenOnly (1) | kCGWindowListExcludeDesktopElements (16); front to back.
// Titles (kCGWindowName) are only there when the terminal has Screen Recording permission.
export const planMacWindows = () => [jxaStep(`ObjC.import('AppKit'); ObjC.import('CoreGraphics');
var raw = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17, 0))) || [], front = 0;
try { front = $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier; } catch (e) { front = 0; }
JSON.stringify({ front: front, windows: raw.map(function (w) { return { id: w.kCGWindowNumber, pid: w.kCGWindowOwnerPID, app: w.kCGWindowOwnerName || '', title: w.kCGWindowName || '', layer: w.kCGWindowLayer, alpha: w.kCGWindowAlpha, bounds: w.kCGWindowBounds }; }) })`, 'osascript (windows)')];

/** The CGWindowList JSON above → app windows (layer 0, not transparent); the front app's first window is focused. */
export function parseMacWindows(json) {
  const { front = 0, windows = [] } = JSON.parse(json);
  let focusedSeen = false;
  const out = [];
  for (const w of windows) {
    const b = w.bounds || {};
    if (w.layer !== 0 || w.alpha === 0 || !(b.Width > 1 && b.Height > 1)) continue;
    const focused = !focusedSeen && front !== 0 && w.pid === front;
    if (focused) focusedSeen = true;
    out.push({ id: w.id, app: w.app || '', pid: w.pid, title: w.title || '', x: Math.round(b.X), y: Math.round(b.Y), width: Math.round(b.Width), height: Math.round(b.Height), focused });
  }
  return out;
}

export function planMacCapture(file, display) {
  if (!display) return { cmd: 'screencapture', args: ['-x', '-m', '-t', 'png', file], what: 'screencapture (allow Screen Recording for your terminal)' };
  return { cmd: 'screencapture', args: ['-x', '-D', String(display.id), '-t', 'png', file], what: 'screencapture (allow Screen Recording for your terminal)' };
}

// Virtual key codes of an ANSI keyboard, for keys pressed to one app (System Events cannot aim at one).
const MAC_ANSI = { a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17, 1: 18, 2: 19, 3: 20, 4: 21, 6: 22, 5: 23, '=': 24, 9: 25, 7: 26, '-': 27, 8: 28, 0: 29, ']': 30, o: 31, u: 32, '[': 33, i: 34, p: 35, l: 37, j: 38, "'": 39, k: 40, ';': 41, '\\': 42, ',': 43, '/': 44, n: 45, m: 46, '.': 47, '`': 50 };
const MAC_FLAGS = { shift: 0x20000, ctrl: 0x40000, alt: 0x80000, cmd: 0x100000 };

// CGEventPostToPid puts events in that app's queue: the pointer does not move and the app need not be
// in front. Keys are reliable. Clicks carry the window number (fields 91/92, "window under the
// pointer") so the app hit-tests the right window, but apps that ignore clicks while inactive still do.
// Text goes as NSEvents with the characters set, so any character (é, emoji) arrives without a key map.
const MAC_TO_PRELUDE = `ObjC.import('CoreGraphics'); ObjC.import('AppKit');
function P(e) { $.CGEventPostToPid(PID, e); }
function K(code, flags) { [true, false].forEach(function (d) { var e = $.CGEventCreateKeyboardEvent(null, code, d); $.CGEventSetFlags(e, flags || 0); P(e); }); delay(0.01); }
function T(s) { Array.from(s).forEach(function (c) {
  if (c === '\\n') { K(36, 0); return; }
  [10, 11].forEach(function (t) { var ev = $.NSEvent.keyEventWithTypeLocationModifierFlagsTimestampWindowNumberContextCharactersCharactersIgnoringModifiersIsARepeatKeyCode(t, $.NSMakePoint(0, 0), 0, 0, WIN, null, c, c, false, 0); if (ev && ev.CGEvent) P(ev.CGEvent); });
  delay(0.008); }); }
function A(e) { if (WIN) { $.CGEventSetIntegerValueField(e, 91, WIN); $.CGEventSetIntegerValueField(e, 92, WIN); } P(e); }
function M(t, x, y, b, n) { var e = $.CGEventCreateMouseEvent(null, t, $.CGPointMake(x, y), b); if (n) $.CGEventSetIntegerValueField(e, 1, n); A(e); }
function W(x, y, dy, dx) { var e = null; try { e = $.CGEventCreateScrollWheelEvent2(null, 1, 2, dy, dx, 0); } catch (_) { e = null; }
  if (e) { $.CGEventSetLocation(e, $.CGPointMake(x, y)); A(e); } }`;

export function planMacTo(target, actions) {
  const { windowId, pid } = targetOf(target);
  if (!pid) throw new Error('Background input on macOS needs the window\'s pid (from listWindows()).');
  const lines = [`var PID = ${Number(pid)}, WIN = ${Number(windowId) || 0};`, MAC_TO_PRELUDE];
  for (const a of actions) {
    switch (a.op) {
      case 'move': lines.push(`M(5, ${a.x}, ${a.y}, 0);`); break;
      case 'click': {
        const [down, up, b] = MAC_BUTTON[a.button] || MAC_BUTTON.left;
        for (let i = 1; i <= (a.count || 1); i++) lines.push(`M(${down}, ${a.x}, ${a.y}, ${b}, ${i}); M(${up}, ${a.x}, ${a.y}, ${b}, ${i}); delay(0.06);`);
        break;
      }
      case 'drag':
        lines.push(`M(1, ${a.x}, ${a.y}, 0, 1); delay(0.12);`);
        for (let i = 1; i <= 8; i++) lines.push(`M(6, ${Math.round(a.x + ((a.x2 - a.x) * i) / 8)}, ${Math.round(a.y + ((a.y2 - a.y) * i) / 8)}, 0); delay(0.02);`);
        lines.push(`M(2, ${a.x2}, ${a.y2}, 0, 1);`);
        break;
      case 'scroll': lines.push(`W(${a.x}, ${a.y}, ${-a.dy}, ${-a.dx});`); break;
      case 'type': lines.push(`T(${JSON.stringify(a.text)});`); break;
      case 'press': {
        const { mods, main } = splitKeys(a.keys);
        const flags = mods.reduce((f, m) => f | MAC_FLAGS[m], 0);
        const code = main ? MAC_CODES[main] ?? MAC_ANSI[main] : MAC_CODES[mods[0]];
        if (code != null) lines.push(`K(${code}, ${flags});`);
        else if (main) lines.push(`T(${JSON.stringify(main)});`);
        break;
      }
      case 'wait': lines.push(`delay(${a.ms / 1000});`); break;
      default: break;
    }
  }
  lines.push("'ok'");
  return [jxaStep(lines.join('\n'), 'osascript (allow Accessibility for your terminal in System Settings → Privacy & Security)')];
}

// ------------------------------------------------------------------ Windows: displays, windows, capture, input to one window

// Monitors and windows are listed in C# and written out as JSON there: PowerShell 5's ConvertTo-Json
// flattens one-item arrays, and numbers must not take the user's locale (a Turkish "1,5").
// Input to one window is PostMessage: it goes to that window's queue, the pointer and the
// foreground window stay as they are.
const WIN_EXTRA = String.raw`Add-Type -TypeDefinition @'
using System; using System.Text; using System.Diagnostics; using System.Globalization; using System.Runtime.InteropServices;
public static class HB {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  public delegate bool MonProc(IntPtr m, IntPtr dc, ref RECT r, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] public struct PT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct MONITORINFOEX { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szDevice; }
  [StructLayout(LayoutKind.Sequential)] public struct GUITHREADINFO { public int cbSize; public uint flags; public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret; public RECT rcCaret; }
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, MonProc f, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfo(IntPtr m, ref MONITORINFOEX i);
  [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr m, int t, out uint x, out uint y);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT r, int size);
  [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")] static extern int DwmGetInt(IntPtr h, int a, out int v, int size);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr h, ref PT p);
  [DllImport("user32.dll")] static extern IntPtr ChildWindowFromPointEx(IntPtr h, PT p, uint f);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint tid, ref GUITHREADINFO g);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
  static string J(string s) {
    var b = new StringBuilder("\"");
    foreach (char c in s ?? "") { if (c == '"' || c == '\\') { b.Append('\\'); b.Append(c); } else if (c < 32) b.Append("\\u" + ((int)c).ToString("x4")); else b.Append(c); }
    return b.Append('"').ToString();
  }
  static string N(double v) { return v.ToString(CultureInfo.InvariantCulture); }
  public static string Displays() {
    var sb = new StringBuilder("["); bool first = true;
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr m, IntPtr dc, ref RECT rc, IntPtr l) => {
      var i = new MONITORINFOEX(); i.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
      if (!GetMonitorInfo(m, ref i)) return true;
      double scale = 1; try { uint dx, dy; if (GetDpiForMonitor(m, 0, out dx, out dy) == 0) scale = dx / 96.0; } catch { }
      sb.Append(first ? "" : ",").Append("{\"name\":").Append(J(i.szDevice)).Append(",\"x\":").Append(i.rcMonitor.L).Append(",\"y\":").Append(i.rcMonitor.T)
        .Append(",\"width\":").Append(i.rcMonitor.R - i.rcMonitor.L).Append(",\"height\":").Append(i.rcMonitor.B - i.rcMonitor.T)
        .Append(",\"primary\":").Append((i.dwFlags & 1) != 0 ? "true" : "false").Append(",\"scale\":").Append(N(scale)).Append("}");
      first = false; return true;
    }, IntPtr.Zero);
    return sb.Append("]").ToString();
  }
  public static string Windows() {
    var sb = new StringBuilder("["); bool first = true; IntPtr fg = GetForegroundWindow();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h) || IsIconic(h) || (GetWindowLong(h, -20) & 0x80) != 0) return true; // hidden, minimized, tool windows
      int cloaked = 0; try { DwmGetInt(h, 14, out cloaked, 4); } catch { } if (cloaked != 0) return true; // suspended UWP apps, other desktops
      int n = GetWindowTextLength(h); if (n == 0) return true;
      var t = new StringBuilder(n + 1); GetWindowText(h, t, n + 1);
      RECT r; if (DwmGetWindowAttribute(h, 9, out r, 16) != 0) GetWindowRect(h, out r); // the visible frame, without the invisible resize border
      if (r.R - r.L < 2 || r.B - r.T < 2) return true;
      uint pid; GetWindowThreadProcessId(h, out pid); string app = ""; try { app = Process.GetProcessById((int)pid).ProcessName; } catch { }
      sb.Append(first ? "" : ",").Append("{\"id\":").Append(h.ToInt64()).Append(",\"pid\":").Append(pid).Append(",\"app\":").Append(J(app)).Append(",\"title\":").Append(J(t.ToString()))
        .Append(",\"x\":").Append(r.L).Append(",\"y\":").Append(r.T).Append(",\"width\":").Append(r.R - r.L).Append(",\"height\":").Append(r.B - r.T)
        .Append(",\"focused\":").Append(h == fg ? "true" : "false").Append("}");
      first = false; return true;
    }, IntPtr.Zero);
    return sb.Append("]").ToString();
  }
  static IntPtr Target = IntPtr.Zero;
  static bool Alt = false;
  public static void Use(long hwnd) { Target = new IntPtr(hwnd); if (!IsWindow(Target)) throw new Exception("That window is gone; list the windows again."); }
  static PT Pt(int x, int y) { PT p; p.X = x; p.Y = y; return p; }
  static IntPtr LP(int x, int y) { return (IntPtr)(((y & 0xFFFF) << 16) | (x & 0xFFFF)); }
  // The deepest child control under a screen point, walking down from the target (not WindowFromPoint:
  // that would find whatever window covers the target).
  static IntPtr At(int x, int y) {
    IntPtr h = Target;
    for (int i = 0; i < 32; i++) { PT c = Pt(x, y); ScreenToClient(h, ref c); IntPtr ch = ChildWindowFromPointEx(h, c, 5); if (ch == IntPtr.Zero || ch == h) break; h = ch; }
    return h;
  }
  static IntPtr Client(IntPtr h, int x, int y) { PT c = Pt(x, y); ScreenToClient(h, ref c); return LP(c.X, c.Y); }
  public static void Move(int x, int y) { IntPtr h = At(x, y); PostMessage(h, 0x200, IntPtr.Zero, Client(h, x, y)); }
  public static void Click(int x, int y, int button, int count) {
    IntPtr h = At(x, y); IntPtr lp = Client(h, x, y);
    uint down = button == 1 ? 0x204u : button == 2 ? 0x207u : 0x201u; IntPtr mk = (IntPtr)(button == 1 ? 2 : button == 2 ? 0x10 : 1);
    PostMessage(h, 0x200, IntPtr.Zero, lp);
    for (int i = 0; i < count; i++) { PostMessage(h, i == 1 ? down + 2 : down, mk, lp); PostMessage(h, down + 1, IntPtr.Zero, lp); System.Threading.Thread.Sleep(30); }
  }
  public static void Drag(int x, int y, int x2, int y2) {
    IntPtr h = At(x, y);
    PostMessage(h, 0x201, (IntPtr)1, Client(h, x, y));
    for (int i = 1; i <= 8; i++) { PostMessage(h, 0x200, (IntPtr)1, Client(h, x + (x2 - x) * i / 8, y + (y2 - y) * i / 8)); System.Threading.Thread.Sleep(15); }
    PostMessage(h, 0x202, IntPtr.Zero, Client(h, x2, y2));
  }
  // WM_MOUSEWHEEL / WM_MOUSEHWHEEL carry screen coordinates, not client ones.
  public static void Wheel(int x, int y, int delta, bool horizontal) { PostMessage(At(x, y), horizontal ? 0x20Eu : 0x20Au, (IntPtr)(delta << 16), LP(x, y)); }
  // Keys go to the control that has the focus inside the target's thread, which it keeps in the background.
  static IntPtr Focus() {
    uint pid; uint tid = GetWindowThreadProcessId(Target, out pid);
    var g = new GUITHREADINFO(); g.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
    return GetGUIThreadInfo(tid, ref g) && g.hwndFocus != IntPtr.Zero ? g.hwndFocus : Target;
  }
  public static void Key(int vk, bool down, bool ext) {
    if (vk == 0x12) Alt = down;
    uint lp = 1u | (MapVirtualKey((uint)vk, 0) << 16) | (ext ? 1u << 24 : 0) | (Alt ? 1u << 29 : 0) | (down ? 0 : 3u << 30);
    uint msg = Alt || vk == 0x12 ? (down ? 0x104u : 0x105u) : (down ? 0x100u : 0x101u);
    PostMessage(Focus(), msg, (IntPtr)vk, new IntPtr(unchecked((int)lp)));
  }
  public static void Text(string s) {
    IntPtr f = Focus();
    foreach (char c in s) {
      if (c == '\n') { Key(0x0D, true, false); Key(0x0D, false, false); continue; } // the app's TranslateMessage makes the '\r'
      PostMessage(f, 0x102, (IntPtr)c, (IntPtr)1);
    }
  }
}
'@`;

export const planWindowsDisplays = () => [powershell(`${WIN_HELPER}\n${WIN_EXTRA}\n[HB]::Displays()`, 'PowerShell (displays)')];
export const planWindowsWindows = () => [powershell(`${WIN_HELPER}\n${WIN_EXTRA}\n[HB]::Windows()`, 'PowerShell (windows)')];

export function parseWinDisplays(json) {
  return JSON.parse(json).map((d, i) => ({ id: i + 1, name: d.name, x: d.x, y: d.y, width: d.width, height: d.height, primary: !!d.primary, scale: Number(d.scale) || 1 }));
}
export function parseWinWindows(json) {
  return JSON.parse(json).map((w) => ({ id: w.id, app: w.app || '', pid: w.pid, title: w.title || '', x: w.x, y: w.y, width: w.width, height: w.height, focused: !!w.focused }));
}

/** The whole primary screen (as before), or one rectangle of the virtual screen (a display). */
export function planWindowsCapture(file, rect) {
  const size = rect ? `${rect.width}, ${rect.height}` : '$w, $h';
  const from = rect ? `${rect.x}, ${rect.y}` : '0, 0';
  return powershell(`${WIN_HELPER}\nAdd-Type -AssemblyName System.Drawing
$w = [HA]::GetSystemMetrics(0); $h = [HA]::GetSystemMetrics(1)
$b = New-Object System.Drawing.Bitmap ${size}
$g = [System.Drawing.Graphics]::FromImage($b); $g.CopyFromScreen(${from}, 0, 0, $b.Size)
$b.Save(${psStr(file)}, [System.Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $b.Dispose()`, 'screen capture');
}

/**
 * Input to one window with PostMessage: clicks at client coordinates of the control under the point,
 * text as WM_CHAR, keys as WM_KEYDOWN/UP. Actions are in screen coordinates, like perform().
 * Limits: posted modifiers do not change the app's keyboard state (ctrl+s may arrive as plain s in
 * apps that ask GetKeyState), and apps that read raw input (games, some custom-drawn UIs) ignore it.
 */
export function planWindowsTo(target, actions) {
  const { windowId } = targetOf(target);
  if (windowId == null) throw new Error('Background input on Windows needs a window id (from listWindows()).');
  const lines = [WIN_HELPER, WIN_EXTRA, `[HB]::Use(${Number(windowId)})`];
  const BTN = { left: 0, right: 1, middle: 2 };
  for (const a of actions) {
    switch (a.op) {
      case 'move': lines.push(`[HB]::Move(${a.x}, ${a.y})`); break;
      case 'click': lines.push(`[HB]::Click(${a.x}, ${a.y}, ${BTN[a.button] ?? 0}, ${a.count || 1})`); break;
      case 'drag': lines.push(`[HB]::Drag(${a.x}, ${a.y}, ${a.x2}, ${a.y2})`); break;
      case 'scroll':
        if (a.dy) lines.push(`[HB]::Wheel(${a.x}, ${a.y}, ${-a.dy * 120}, $false)`);
        if (a.dx) lines.push(`[HB]::Wheel(${a.x}, ${a.y}, ${a.dx * 120}, $true)`);
        break;
      case 'type': lines.push(`[HB]::Text(${psStr(a.text)})`); break;
      case 'press': {
        const keys = a.keys.map((k) => [vkOf(k), EXTENDED.has(k)]).filter(([v]) => v != null);
        const ext = (e) => (e ? '$true' : '$false');
        lines.push([...keys.map(([v, e]) => `[HB]::Key(${v}, $true, ${ext(e)})`), ...[...keys].reverse().map(([v, e]) => `[HB]::Key(${v}, $false, ${ext(e)})`)].join('; '));
        break;
      }
      case 'wait': lines.push(`Start-Sleep -Milliseconds ${a.ms}`); break;
      default: break;
    }
  }
  return [powershell(lines.join('\n'), 'PowerShell input to a window')];
}

// ------------------------------------------------------------------ drivers
//
// Every driver also has:
//   displays()                  → [{ id, name, x, y, width, height, primary, scale }]
//   capture(file, { display })  → that display only (default: as before)
//   size({ display })          → { x, y, width, height } of that display (default: the main screen, x = y = 0)
//   listWindows()               → [{ id, app, pid, title, x, y, width, height, focused }], front to back
//   performTo(target, actions)  → input to one window ({ windowId, pid } or a window from listWindows()),
//                                 actions in the same screen coordinates as perform(); the pointer is not moved
//   backgroundInput             → { keys, mouse, note }: what performTo can do on this OS
//   notes                       → limits worth telling the user

const LINUX_CAPTURE = {
  x11: [['maim', (f) => [f]], ['scrot', (f) => ['-o', f]], ['import', (f) => ['-window', 'root', f]], ['gnome-screenshot', (f) => ['-f', f]]],
  wayland: [['grim', (f) => [f]], ['gnome-screenshot', (f) => ['-f', f]], ['spectacle', (f) => ['-b', '-n', '-f', '-o', f]]],
};

/** Run one step and return its stdout. */
async function stdoutOf(step, exec) {
  return (await ok(exec(step.cmd, step.args || [], { input: step.input }), step.what || step.cmd)).stdout;
}

/** Cut one display out of a whole-screen capture, for tools that cannot capture a region. */
function cropFile(file, display, displays) {
  const img = decodePng(readFileSync(file));
  const minX = Math.min(...displays.map((d) => d.x)); const minY = Math.min(...displays.map((d) => d.y));
  const maxX = Math.max(...displays.map((d) => d.x + d.width));
  const ratio = img.width / (maxX - minX || img.width); // image pixels per input unit (1 on X11)
  const rect = { x: (display.x - minX) * ratio, y: (display.y - minY) * ratio, width: display.width * ratio, height: display.height * ratio };
  writeFileSync(file, encodePng(crop(img, rect)));
}

const noDisplay = (display, displays) => new Error(`No display "${display}" here (displays: ${displays.map((d) => `${d.id} ${d.name || ''}`.trim()).join(', ') || 'none found'}).`);

async function mapLimit(items, n, fn) {
  const out = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } }));
  return out;
}

const readProcText = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };

function linuxDriver(kind, { env, has, exec, readText = readProcText }) {
  const capturer = LINUX_CAPTURE[kind].find(([bin]) => has(bin));
  const input = kind === 'x11' ? 'xdotool' : 'ydotool';
  const missing = [...(capturer ? [] : [`a screenshot tool (${LINUX_CAPTURE[kind].map(([b]) => b).join(' or ')})`]), ...(has(input) ? [] : [input])];
  const fix = kind === 'x11'
    ? 'sudo apt install xdotool maim   (Fedora: sudo dnf install xdotool maim · Arch: sudo pacman -S xdotool maim)'
    : 'sudo apt install ydotool grim, then start ydotoold (systemctl --user enable --now ydotool) — GNOME: gnome-screenshot instead of grim';

  async function displays() {
    if (kind === 'wayland') {
      const [step] = planWaylandDisplays(has);
      if (!step) return []; // GNOME / KDE: no command lists outputs; capture() takes the whole screen
      return parseWaylandOutputs(await stdoutOf(step, exec));
    }
    if (has('xrandr')) {
      const r = await exec('xrandr', ['--listmonitors']).catch(() => null);
      const list = r?.code === 0 ? parseXrandrMonitors(r.stdout) : [];
      if (list.length) return list;
    }
    const [w, h] = numbers((await ok(exec('xdotool', ['getdisplaygeometry']), 'xdotool')).stdout);
    return w && h ? [{ id: 1, name: 'screen', x: 0, y: 0, width: w, height: h, primary: true, scale: 1 }] : [];
  }

  async function x11Windows() {
    let ids = []; let active = 0; let current = null;
    if (has('xprop')) {
      const r = await exec('xprop', planX11Windows()[0].args).catch(() => null);
      if (r?.code === 0) {
        const p = parseXprop(r.stdout);
        // Stacking order is bottom to top; we list front to back, like macOS and Windows do.
        ids = [...(p._NET_CLIENT_LIST_STACKING?.ids.length ? p._NET_CLIENT_LIST_STACKING.ids : p._NET_CLIENT_LIST?.ids || [])].reverse();
        active = p._NET_ACTIVE_WINDOW?.ids[0] || 0;
        current = p._NET_CURRENT_DESKTOP?.numbers[0] ?? null;
      }
    }
    if (ids.length) {
      const wins = await mapLimit(ids, 6, async (id) => {
        const [props, geom] = planX11WindowInfo(id);
        const [pr, gr] = await Promise.all([exec(props.cmd, props.args).catch(() => null), exec(geom.cmd, geom.args).catch(() => null)]);
        if (pr?.code !== 0 || gr?.code !== 0) return null; // closed while we looked
        const pid = parseXprop(pr.stdout)._NET_WM_PID?.numbers[0];
        const comm = pid ? readText(`/proc/${pid}/comm`)?.trim() || null : null;
        return x11Window(id, pr.stdout, gr.stdout, { current, active, comm });
      });
      return wins.filter(Boolean);
    }
    // No window manager list (or no xprop): every visible window with a name, as xdotool sees them.
    const r = await exec('xdotool', ['search', '--onlyvisible', '--name', '.']).catch(() => null);
    const found = r?.code === 0 ? numbers(r.stdout) : [];
    const wins = await mapLimit(found, 6, async (id) => {
      const [g, n, p] = await Promise.all([['getwindowgeometry', '--shell'], ['getwindowname'], ['getwindowpid']].map((a) => exec('xdotool', [...a, String(id)]).catch(() => null)));
      const geo = g?.code === 0 ? parseXdoShell(g.stdout) : {};
      const title = n?.code === 0 ? n.stdout.replace(/\n$/, '') : '';
      if (!title || !(geo.width > 1 && geo.height > 1)) return null;
      const pid = p?.code === 0 ? numbers(p.stdout)[0] ?? null : null;
      return { id, app: (pid && readText(`/proc/${pid}/comm`)?.trim()) || '', pid, title, x: geo.x, y: geo.y, width: geo.width, height: geo.height, focused: false };
    });
    return wins.filter(Boolean);
  }

  return {
    id: kind,
    label: kind === 'x11' ? 'Linux (X11): xdotool' : 'Linux (Wayland): ydotool',
    capturer: capturer?.[0] || null,
    missing,
    fix,
    // ydotool cannot read the pointer, so on Wayland there is no "you moved the mouse" check.
    canTrackCursor: kind === 'x11',
    backgroundInput: kind === 'x11'
      ? { keys: true, mouse: false, note: 'keys and text go to the window as synthetic X events (xdotool --window); many apps ignore them, and a click would move your pointer' }
      : { keys: false, mouse: false, note: 'Wayland does not let one app send input to another app\'s window' },
    notes: kind === 'x11' ? [] : ['Wayland: apps cannot list other apps\' windows, so listWindows() is empty; displays are known on sway / wlroots only'],
    async capture(file, { display } = {}) {
      if (!capturer) throw new Error(`No screenshot tool found. Install one: ${fix}`);
      if (display == null) { await ok(exec(capturer[0], capturer[1](file)), capturer[0]); return; }
      const all = await displays();
      const d = findDisplay(all, display);
      if (!d) throw noDisplay(display, all);
      const direct = kind === 'x11' ? planX11Capture(capturer[0], file, d) : planWaylandCapture(capturer[0], file, d);
      if (direct) { await ok(exec(direct.cmd, direct.args), direct.what); return; }
      await ok(exec(capturer[0], capturer[1](file)), capturer[0]);
      cropFile(file, d, all);
    },
    async size({ display } = {}) {
      if (display != null) {
        const all = await displays();
        const d = findDisplay(all, display);
        if (!d) throw noDisplay(display, all);
        return { x: d.x, y: d.y, width: d.width, height: d.height };
      }
      if (kind !== 'x11') return null; // the screenshot's own size
      const [w, h] = numbers((await ok(exec('xdotool', ['getdisplaygeometry']), 'xdotool')).stdout);
      return w && h ? { x: 0, y: 0, width: w, height: h } : null;
    },
    async cursor() {
      if (kind !== 'x11') return null;
      const out = (await ok(exec('xdotool', ['getmouselocation', '--shell']), 'xdotool')).stdout;
      const x = Number(out.match(/X=(-?\d+)/)?.[1]); const y = Number(out.match(/Y=(-?\d+)/)?.[1]);
      return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
    },
    displays,
    async listWindows() { return kind === 'x11' ? x11Windows() : []; },
    plan: kind === 'x11' ? planX11 : planWayland,
    planTo: kind === 'x11' ? planX11To : planWaylandTo,
    perform(actions) { return runSteps(this.plan(actions), exec); },
    async performTo(target, actions) { return runSteps(kind === 'x11' ? planX11To(target, actions) : planWaylandTo(target, actions), exec); },
    env,
  };
}

function macDriver({ has, exec }) {
  const jxa = async (script) => (await ok(exec('osascript', ['-l', 'JavaScript', '-'], { input: script }), 'osascript')).stdout;
  const displays = async () => parseMacDisplays(await stdoutOf(planMacDisplays()[0], exec));
  return {
    id: 'macos',
    label: 'macOS: screencapture + Quartz events',
    capturer: 'screencapture',
    missing: [...(has('screencapture') ? [] : ['screencapture']), ...(has('osascript') ? [] : ['osascript'])],
    fix: 'System Settings → Privacy & Security: allow Screen Recording and Accessibility for the terminal (or app) that runs headagent',
    canTrackCursor: true,
    backgroundInput: { keys: true, mouse: true, note: 'events posted to the app (CGEventPostToPid): keys and text are reliable; clicks are best-effort, apps that ignore clicks while inactive still do' },
    notes: ['window titles need Screen Recording permission; without it listWindows() has app names only'],
    async capture(file, { display } = {}) {
      let d = null;
      if (display != null) { const all = await displays(); d = findDisplay(all, display); if (!d) throw noDisplay(display, all); }
      const step = planMacCapture(file, d);
      await ok(exec(step.cmd, step.args), step.what);
    },
    async size({ display } = {}) {
      if (display != null) {
        const all = await displays();
        const d = findDisplay(all, display);
        if (!d) throw noDisplay(display, all);
        return { x: d.x, y: d.y, width: d.width, height: d.height };
      }
      const [w, h] = numbers(await jxa("ObjC.import('CoreGraphics'); var b = $.CGDisplayBounds($.CGMainDisplayID()); b.size.width + ' ' + b.size.height"));
      return w && h ? { x: 0, y: 0, width: Math.round(w), height: Math.round(h) } : null;
    },
    async cursor() {
      const [x, y] = numbers(await jxa("ObjC.import('CoreGraphics'); var p = $.CGEventGetLocation($.CGEventCreate(null)); p.x + ' ' + p.y"));
      return Number.isFinite(x) && Number.isFinite(y) ? { x: Math.round(x), y: Math.round(y) } : null;
    },
    displays,
    async listWindows() { return parseMacWindows(await stdoutOf(planMacWindows()[0], exec)); },
    plan: planMac,
    planTo: planMacTo,
    perform(actions) { return runSteps(planMac(actions), exec); },
    performTo(target, actions) { return runSteps(planMacTo(target, actions), exec); },
  };
}

function windowsDriver({ has, exec }) {
  const ps = async (script, what) => (await ok(exec('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'], { input: `${WIN_HELPER}\n${script}` }), what)).stdout;
  const displays = async () => parseWinDisplays(await stdoutOf(planWindowsDisplays()[0], exec));
  return {
    id: 'windows',
    label: 'Windows: PowerShell + user32',
    capturer: 'powershell',
    missing: has('powershell') ? [] : ['powershell'],
    fix: 'PowerShell ships with Windows; make sure powershell.exe is on PATH',
    canTrackCursor: true,
    backgroundInput: { keys: true, mouse: true, note: 'window messages (PostMessage): most classic and WinUI apps take them; modifier combos and apps that read raw input may not' },
    notes: [],
    async capture(file, { display } = {}) {
      let d = null;
      if (display != null) { const all = await displays(); d = findDisplay(all, display); if (!d) throw noDisplay(display, all); }
      await stdoutOf(planWindowsCapture(file, d), exec);
    },
    async size({ display } = {}) {
      if (display != null) {
        const all = await displays();
        const d = findDisplay(all, display);
        if (!d) throw noDisplay(display, all);
        return { x: d.x, y: d.y, width: d.width, height: d.height };
      }
      const [w, h] = numbers(await ps('"$([HA]::GetSystemMetrics(0)) $([HA]::GetSystemMetrics(1))"', 'screen size'));
      return w && h ? { x: 0, y: 0, width: w, height: h } : null;
    },
    async cursor() {
      const [x, y] = numbers(await ps('$p = New-Object HA+POINT; [void][HA]::GetCursorPos([ref]$p); "$($p.X) $($p.Y)"', 'pointer position'));
      return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
    },
    displays,
    async listWindows() { return parseWinWindows(await stdoutOf(planWindowsWindows()[0], exec)); },
    plan: planWindows,
    planTo: planWindowsTo,
    perform(actions) { return runSteps(planWindows(actions), exec); },
    performTo(target, actions) { return runSteps(planWindowsTo(target, actions), exec); },
  };
}

export const FAKE_WINDOWS = [
  { id: 101, app: 'Notes', pid: 4242, title: 'Shopping list', x: 100, y: 80, width: 900, height: 700, focused: true },
  { id: 102, app: 'Browser', pid: 4343, title: 'Example Domain', x: 500, y: 200, width: 1000, height: 760, focused: false },
];

/**
 * A stand-in screen for tests and demos (HEADAGENT_SCREEN_DRIVER=fake): a gray 1600×1000 screen,
 * actions appended as JSON lines to $HEADAGENT_SCREEN_FAKE_LOG (performTo's with their `target`).
 */
export function fakeDriver({ env = process.env, width = 1600, height = 1000, cursor: cursorFn, windows = FAKE_WINDOWS } = {}) {
  let pos = { x: 0, y: 0 };
  const log = env.HEADAGENT_SCREEN_FAKE_LOG;
  const performed = [];
  const screens = [{ id: 1, name: 'fake', x: 0, y: 0, width, height, primary: true, scale: 1 }];
  const record = (a) => { performed.push(a); if (log) appendFileSync(log, `${JSON.stringify(a)}\n`); };
  return {
    id: 'fake',
    label: 'fake screen (tests)',
    capturer: 'fake',
    missing: [],
    fix: '',
    canTrackCursor: true,
    backgroundInput: { keys: true, mouse: true, note: 'recorded, not performed' },
    notes: [],
    performed,
    async capture(file, { display } = {}) {
      if (display != null && !findDisplay(screens, display)) throw noDisplay(display, screens);
      const data = new Uint8Array(width * height * 4).fill(200);
      writeFileSync(file, encodePng({ width, height, data }));
    },
    async size({ display } = {}) {
      if (display != null && !findDisplay(screens, display)) throw noDisplay(display, screens);
      return { x: 0, y: 0, width, height };
    },
    async cursor() { return cursorFn ? cursorFn(pos) : { ...pos }; },
    async displays() { return screens.map((d) => ({ ...d })); },
    async listWindows() { return windows.map((w) => ({ ...w })); },
    plan: (actions) => actions,
    planTo: (target, actions) => actions.map((a) => ({ ...a, target: targetOf(target) })),
    async perform(actions) {
      for (const a of actions) {
        record(a);
        if (typeof a.x2 === 'number') pos = { x: a.x2, y: a.y2 };
        else if (typeof a.x === 'number') pos = { x: a.x, y: a.y };
      }
    },
    // The pointer stays where it is: only the record says where the input went.
    async performTo(target, actions) {
      const t = targetOf(target);
      if (!windows.some((w) => (t.windowId != null ? String(w.id) === String(t.windowId) : w.pid === t.pid))) throw new Error('That window is gone; list the windows again.');
      for (const a of actions) record({ ...a, target: t });
    },
  };
}

/** Which driver this machine uses: HEADAGENT_SCREEN_DRIVER, else from the OS and the session type. */
export function driverKind({ platform = process.platform, env = process.env } = {}) {
  const forced = env.HEADAGENT_SCREEN_DRIVER;
  if (forced) return forced;
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  if (env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === 'wayland') return 'wayland';
  if (env.DISPLAY) return 'x11';
  return 'none';
}

export function pickDriver({ platform = process.platform, env = process.env, has = (b) => hasBin(b, env, platform), exec = execTool, readText } = {}) {
  const kind = driverKind({ platform, env });
  switch (kind) {
    case 'macos': return macDriver({ has, exec });
    case 'windows': return windowsDriver({ has, exec });
    case 'x11': case 'wayland': return linuxDriver(kind, { env, has, exec, readText });
    case 'fake': return fakeDriver({ env });
    default:
      return {
        id: 'none', label: 'no screen', capturer: null, missing: ['a graphical session'], canTrackCursor: false,
        backgroundInput: { keys: false, mouse: false, note: 'no screen here' }, notes: [],
        fix: kind === 'none' ? 'Run headagent inside a desktop session (no DISPLAY or WAYLAND_DISPLAY is set here).' : `Unknown HEADAGENT_SCREEN_DRIVER "${kind}" (x11 | wayland | macos | windows | fake).`,
        capture: async () => { throw new Error('No screen to capture here.'); },
        size: async () => null, cursor: async () => null, plan: () => [], perform: async () => { throw new Error('No screen to control here.'); },
        displays: async () => [], listWindows: async () => [], planTo: () => [], performTo: async () => { throw new Error('No screen to control here.'); },
      };
  }
}
