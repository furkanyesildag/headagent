import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crop, decodePng, encodePng, fillRect, maskOutside } from '../src/screen/png.js';
import {
  fakeDriver, FAKE_WINDOWS, findDisplay, findWindows, parseMacDisplays, parseMacWindows, parseWaylandOutputs, parseWinDisplays, parseWinWindows,
  parseXdoShell, parseXprop, parseXrandrMonitors, pickDriver, planMacCapture, planMacTo, planMacWindows, planMacDisplays, planWaylandCapture,
  planWaylandDisplays, planWaylandTo, planWindowsCapture, planWindowsDisplays, planWindowsTo, planWindowsWindows, planX11Capture, planX11Displays,
  planX11To, planX11WindowInfo, planX11Windows, x11Window,
} from '../src/screen/drivers.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'headagent-drivers-test-'));

/** An image whose pixel (x, y) is [x, y, 7, 255], so crops and masks can be checked by position. */
function gradient(width, height) {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set([x, y, 7, 255], (y * width + x) * 4);
  return { width, height, data };
}
const px = (img, x, y) => [...img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 4)];

/** A stand-in for execTool: answers by command, records every call. */
function fakeExec(answer) {
  const calls = [];
  const exec = async (cmd, args = [], opts = {}) => {
    calls.push({ cmd, args, input: opts.input });
    const r = await answer(cmd, args, opts);
    return typeof r === 'string' ? { code: 0, stdout: r, stderr: '' } : r || { code: 1, stdout: '', stderr: `no answer for ${cmd}` };
  };
  return { exec, calls };
}

// ------------------------------------------------------------------ png: crop, fill, mask

test('png: crop, fillRect and maskOutside keep the right pixels and copy the image', () => {
  const img = gradient(10, 8);
  const c = crop(img, { x: 2, y: 3, width: 4, height: 2 });
  assert.deepEqual([c.width, c.height], [4, 2]);
  assert.deepEqual(px(c, 0, 0), [2, 3, 7, 255]);
  assert.deepEqual(px(c, 3, 1), [5, 4, 7, 255]);
  assert.deepEqual([crop(img, { x: -5, y: 6, width: 100, height: 100 }).width, crop(img, { x: -5, y: 6, width: 100, height: 100 }).height], [10, 2], 'clipped to the image');
  assert.throws(() => crop(img, { x: 20, y: 0, width: 5, height: 5 }), /outside the image/);

  const f = fillRect(img, { x: 1, y: 1, width: 2, height: 2 }, [255, 0, 0]);
  assert.deepEqual(px(f, 1, 1), [255, 0, 0, 255]);
  assert.deepEqual(px(f, 2, 2), [255, 0, 0, 255]);
  assert.deepEqual(px(f, 3, 1), [3, 1, 7, 255]);
  assert.deepEqual(px(img, 1, 1), [1, 1, 7, 255], 'the original is untouched');
  assert.deepEqual(px(fillRect(img, [{ x: 0, y: 0, width: 1, height: 1 }, { x: 9, y: 7, width: 5, height: 5 }]), 9, 7), [0, 0, 0, 255], 'several rects, clipped');

  // Two overlapping windows stay; everything else goes black (or the color asked for).
  const m = maskOutside(img, [{ x: 1, y: 1, width: 3, height: 3 }, { x: 3, y: 2, width: 4, height: 4 }]);
  assert.deepEqual(px(m, 0, 0), [0, 0, 0, 255]);
  assert.deepEqual(px(m, 1, 1), [1, 1, 7, 255]);
  assert.deepEqual(px(m, 6, 5), [6, 5, 7, 255]);
  assert.deepEqual(px(m, 6, 1), [0, 0, 0, 255], 'outside the union');
  assert.deepEqual(px(m, 9, 7), [0, 0, 0, 255]);
  assert.deepEqual(px(maskOutside(img, { x: 2.5, y: 2.5, width: 1, height: 1 }, [9, 9, 9]), 0, 0), [9, 9, 9, 255], 'one rect, a color');
  assert.deepEqual(px(maskOutside(img, { x: 2.5, y: 2.5, width: 1, height: 1 }), 3, 3), [3, 3, 7, 255], 'fractions widen to whole pixels');
  assert.equal(maskOutside(img, []).data.every((v, i) => (i % 4 === 3 ? v === 255 : v === 0)), true, 'no rects: all masked');

  // Fast enough for every frame: a 4K screen in well under a second.
  const big = { width: 3840, height: 2160, data: new Uint8Array(3840 * 2160 * 4) };
  const t = Date.now();
  maskOutside(big, [{ x: 100, y: 100, width: 1600, height: 1000 }]);
  assert.ok(Date.now() - t < 1000);
});

// ------------------------------------------------------------------ pure helpers

test('findDisplay and findWindows: by id, name, primary; by app, title, pid; best match first', () => {
  const ds = [{ id: 1, name: 'HDMI-1', primary: false, x: 0, y: 0, width: 10, height: 10 }, { id: 2, name: 'DP-1', primary: true, x: 10, y: 0, width: 20, height: 10 }];
  assert.equal(findDisplay(ds, 2).name, 'DP-1');
  assert.equal(findDisplay(ds, '1').name, 'HDMI-1');
  assert.equal(findDisplay(ds, 'dp-1').id, 2);
  assert.equal(findDisplay(ds, 'primary').id, 2);
  assert.equal(findDisplay(ds, { id: 1 }).name, 'HDMI-1');
  assert.equal(findDisplay(ds, 9), null);
  assert.equal(findDisplay(ds, null), null);

  const ws = [
    { id: 1, app: 'firefox', pid: 10, title: 'Notes – Mozilla Firefox', focused: false },
    { id: 2, app: 'Code.exe', pid: 20, title: 'drivers.js — headagent', focused: false },
    { id: 3, app: 'Notes', pid: 30, title: 'Groceries', focused: false },
    { id: 4, app: 'Notes', pid: 30, title: 'Ideas', focused: true },
  ];
  assert.deepEqual(findWindows(ws, 'notes').map((w) => w.id), [4, 3, 1], 'exact app (focused first), then title');
  assert.deepEqual(findWindows(ws, 'CODE').map((w) => w.id), [2], '.exe ignored');
  assert.deepEqual(findWindows(ws, 'fire').map((w) => w.id), [1]);
  assert.deepEqual(findWindows(ws, 'headagent').map((w) => w.id), [2], 'by title');
  assert.deepEqual(findWindows(ws, 20).map((w) => w.id), [2], 'by pid');
  assert.deepEqual(findWindows(ws, { windowId: 3 }).map((w) => w.id), [3]);
  assert.deepEqual(findWindows(ws, { pid: 30 }).map((w) => w.id), [3, 4]);
  assert.deepEqual(findWindows(ws, 'slack'), []);
  assert.deepEqual(findWindows(ws, ''), []);
});

// ------------------------------------------------------------------ X11

const XRANDR = 'Monitors: 2\n 0: +HDMI-1 1000/300x1000/200+0+0  HDMI-1\n 1: +*DP-1 2000/500x1000/300+1000+0  DP-1\n';
const XROOT = [
  '_NET_CLIENT_LIST_STACKING(WINDOW): window id # 0x400001, 0x400002, 0x400003, 0x400004',
  '_NET_CLIENT_LIST(WINDOW): window id # 0x400001, 0x400002, 0x400003, 0x400004',
  '_NET_ACTIVE_WINDOW(WINDOW): window id # 0x400003',
  '_NET_CURRENT_DESKTOP(CARDINAL) = 0',
].join('\n');
const XPROPS = {
  4194305: '_NET_WM_PID(CARDINAL) = 5\nWM_CLASS(STRING) = "panel", "Panel"\n_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_DOCK\n_NET_WM_DESKTOP(CARDINAL) = 4294967295',
  4194306: '_NET_WM_NAME(UTF8_STRING) = "elsewhere"\n_NET_WM_PID(CARDINAL) = 6\n_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_NORMAL\n_NET_WM_DESKTOP(CARDINAL) = 1',
  4194307: [
    '_NET_WM_NAME(UTF8_STRING) = "Notizen \\342\\200\\223 \\303\\274 \\"x\\""', 'WM_NAME(STRING) = "old"', '_NET_WM_PID(CARDINAL) = 77',
    'WM_CLASS(STRING) = "gedit", "Gedit"', '_NET_WM_STATE(ATOM) = ', '_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_NORMAL', '_NET_WM_DESKTOP(CARDINAL) = 0',
    '_GTK_FRAME_EXTENTS(CARDINAL) = 26, 26, 23, 29', '_NET_FRAME_EXTENTS:  not found.',
  ].join('\n'),
  4194308: 'WM_NAME(STRING) = "Docs 😀"\n_NET_WM_PID(CARDINAL) = 88\nWM_CLASS(STRING) = "Navigator", "firefox"\n_NET_WM_STATE(ATOM) = _NET_WM_STATE_MAXIMIZED_VERT\n_GTK_FRAME_EXTENTS:  not found.',
};
const XGEOM = {
  4194305: 'WINDOW=4194305\nX=0\nY=0\nWIDTH=1000\nHEIGHT=32\nSCREEN=0\n',
  4194306: 'WINDOW=4194306\nX=5\nY=5\nWIDTH=100\nHEIGHT=100\nSCREEN=0\n',
  4194307: 'WINDOW=4194307\nX=10\nY=40\nWIDTH=852\nHEIGHT=652\nSCREEN=0\n',
  4194308: 'WINDOW=4194308\nX=1000\nY=32\nWIDTH=2000\nHEIGHT=968\nSCREEN=0\n',
};

test('X11: parsers for xrandr, xdotool --shell and xprop (escapes, window lists)', () => {
  assert.deepEqual(parseXrandrMonitors(XRANDR), [
    { id: 1, name: 'HDMI-1', x: 0, y: 0, width: 1000, height: 1000, primary: false, scale: 1 },
    { id: 2, name: 'DP-1', x: 1000, y: 0, width: 2000, height: 1000, primary: true, scale: 1 },
  ]);
  assert.equal(parseXrandrMonitors('Monitors: 1\n 0: +eDP-1 1920/344x1080/194+0+0  eDP-1')[0].primary, true, 'none marked: the first');
  assert.deepEqual(parseXrandrMonitors('Can\'t open display'), []);
  assert.deepEqual(parseXdoShell(XGEOM[4194307]), { window: 4194307, x: 10, y: 40, width: 852, height: 652, screen: 0 });

  const root = parseXprop(XROOT);
  assert.deepEqual(root._NET_CLIENT_LIST_STACKING.ids, [0x400001, 0x400002, 0x400003, 0x400004]);
  assert.deepEqual(root._NET_ACTIVE_WINDOW.ids, [0x400003]);
  assert.deepEqual(root._NET_CURRENT_DESKTOP.numbers, [0]);
  const p = parseXprop(XPROPS[4194307]);
  assert.equal(p._NET_WM_NAME.strings[0], 'Notizen – ü "x"', 'octal UTF-8 bytes and quotes');
  assert.deepEqual(p.WM_CLASS.strings, ['gedit', 'Gedit']);
  assert.deepEqual(p._GTK_FRAME_EXTENTS.numbers, [26, 26, 23, 29]);
  assert.deepEqual(p._NET_WM_STATE.atoms, []);
  assert.equal(p._NET_FRAME_EXTENTS, undefined, 'not found = absent');
  assert.equal(parseXprop(XPROPS[4194308]).WM_NAME.strings[0], 'Docs 😀', 'UTF-8 as printed in a UTF-8 locale');

  // One window: GTK shadow taken off; minimized, docks and other workspaces left out.
  assert.deepEqual(x11Window(4194307, XPROPS[4194307], XGEOM[4194307], { current: 0, active: 4194307, comm: 'gedit' }),
    { id: 4194307, app: 'gedit', pid: 77, title: 'Notizen – ü "x"', x: 36, y: 63, width: 800, height: 600, focused: true });
  assert.equal(x11Window(1, XPROPS[4194305], XGEOM[4194305], { current: 0 }), null, 'dock');
  assert.equal(x11Window(1, XPROPS[4194306], XGEOM[4194306], { current: 0 }), null, 'another workspace');
  assert.equal(x11Window(1, '_NET_WM_STATE(ATOM) = _NET_WM_STATE_HIDDEN', XGEOM[4194306]), null, 'minimized');
  assert.equal(x11Window(4194308, XPROPS[4194308], XGEOM[4194308]).app, 'firefox', 'no comm: WM_CLASS');
});

test('X11: plans for displays, windows, capture per display, keys to one window', () => {
  assert.deepEqual(planX11Displays()[0].args, ['--listmonitors']);
  assert.equal(planX11Windows()[0].cmd, 'xprop');
  assert.deepEqual(planX11Windows()[0].args.slice(0, 2), ['-root', '_NET_CLIENT_LIST_STACKING']);
  assert.deepEqual(planX11WindowInfo(42).map((s) => [s.cmd, s.args[0], s.args[1]]), [['xprop', '-id', '42'], ['xdotool', 'getwindowgeometry', '--shell']]);

  const d = { x: 1000, y: 0, width: 2000, height: 1000 };
  assert.deepEqual(planX11Capture('maim', '/t/a.png', d).args, ['-g', '2000x1000+1000+0', '/t/a.png']);
  assert.deepEqual(planX11Capture('import', '/t/a.png', d).args, ['-window', 'root', '-crop', '2000x1000+1000+0', '+repage', '/t/a.png']);
  assert.equal(planX11Capture('scrot', '/t/a.png', d), null, 'captured whole, cropped here');
  assert.equal(planX11Capture('gnome-screenshot', '/t/a.png', d), null);

  const steps = planX11To({ windowId: 4194307 }, [{ op: 'type', text: 'hi' }, { op: 'press', keys: ['ctrl', 's'] }, { op: 'wait', ms: 20 }]);
  assert.deepEqual(steps[0].args, ['type', '--window', '4194307', '--delay', '12', '--', 'hi']);
  assert.deepEqual(steps[1].args, ['key', '--window', '4194307', 'ctrl+s'], 'no --clearmodifiers: that would touch your keyboard');
  assert.deepEqual(steps[2], { sleep: 20 });
  assert.deepEqual(planX11To({ id: 7 }, [{ op: 'press', keys: ['enter'] }])[0].args, ['key', '--window', '7', 'Return'], 'a window from listWindows() works as a target');
  for (const op of [{ op: 'click', x: 1, y: 1, button: 'left', count: 1 }, { op: 'scroll', x: 1, y: 1, dx: 0, dy: 1 }, { op: 'move', x: 1, y: 1 }]) {
    assert.throws(() => planX11To({ windowId: 1 }, [{ op: 'type', text: 'a' }, op]), /without moving your pointer/);
  }
  assert.throws(() => planX11To({}, [{ op: 'type', text: 'a' }]), /needs a window id/);
});

test('X11 driver: displays, windows, per-display capture (maim -g, or capture whole and crop) on canned output', async () => {
  const dir = tmp();
  const { exec, calls } = fakeExec((cmd, args) => {
    if (cmd === 'xrandr') return XRANDR;
    if (cmd === 'xprop' && args[0] === '-root') return XROOT;
    if (cmd === 'xprop') return XPROPS[args[1]];
    if (cmd === 'xdotool' && args[0] === 'getwindowgeometry') return XGEOM[args[2]];
    if (cmd === 'xdotool' && args[0] === 'getdisplaygeometry') return '3000 1000\n';
    if (cmd === 'xdotool' && args[0] === 'type') return '';
    if (cmd === 'maim' || cmd === 'scrot') {
      // The whole 3000×1000 desktop: the left monitor red, the right one blue.
      const img = gradient(3000, 1000);
      for (let i = 0; i < 3000 * 1000; i++) img.data.set((i % 3000) < 1000 ? [255, 0, 0, 255] : [0, 0, 255, 255], i * 4);
      writeFileSync(args.at(-1), encodePng(img));
      return '';
    }
    return null;
  });
  const has = (b) => ['maim', 'xdotool', 'xrandr', 'xprop'].includes(b);
  const readText = (p) => (p === '/proc/77/comm' ? 'gedit\n' : null);
  const d = pickDriver({ platform: 'linux', env: { DISPLAY: ':0' }, has, exec, readText });

  assert.deepEqual(d.backgroundInput.keys && !d.backgroundInput.mouse, true);
  assert.deepEqual((await d.displays()).map((x) => x.name), ['HDMI-1', 'DP-1']);
  assert.deepEqual(await d.size(), { x: 0, y: 0, width: 3000, height: 1000 }, 'default: as before, with x/y');
  assert.deepEqual(await d.size({ display: 2 }), { x: 1000, y: 0, width: 2000, height: 1000 });
  await assert.rejects(d.size({ display: 5 }), /No display "5" here \(displays: 1 HDMI-1, 2 DP-1\)/);

  const wins = await d.listWindows();
  assert.deepEqual(wins.map((w) => [w.id, w.app, w.pid, w.focused]), [[4194308, 'firefox', 88, false], [4194307, 'gedit', 77, true]], 'front to back; dock and other workspace left out');
  assert.deepEqual(findWindows(wins, 'notizen').map((w) => w.id), [4194307]);

  const file = join(dir, 'a.png');
  await d.capture(file, { display: 'DP-1' });
  assert.deepEqual(calls.at(-1).args, ['-g', '2000x1000+1000+0', file]);
  await d.capture(file);
  assert.deepEqual(calls.at(-1).args, [file], 'default capture unchanged');

  // scrot cannot take a region on every version: the whole screen is captured and cropped here.
  const s = pickDriver({ platform: 'linux', env: { DISPLAY: ':0' }, has: (b) => b !== 'maim', exec, readText });
  assert.equal(s.capturer, 'scrot');
  await s.capture(file, { display: 2 });
  const img = decodePng(readFileSync(file));
  assert.deepEqual([img.width, img.height], [2000, 1000]);
  assert.deepEqual([px(img, 0, 0), px(img, 1999, 999)], [[0, 0, 255, 255], [0, 0, 255, 255]], 'only the blue monitor');

  // No xrandr answer: the whole screen as one display.
  const one = pickDriver({ platform: 'linux', env: { DISPLAY: ':0' }, has: (b) => b !== 'xrandr', exec });
  assert.deepEqual(await one.displays(), [{ id: 1, name: 'screen', x: 0, y: 0, width: 3000, height: 1000, primary: true, scale: 1 }]);

  // Background keys run as xdotool --window; clicks are refused before anything runs.
  const before = calls.length;
  await d.performTo(wins[1], [{ op: 'type', text: 'x' }]);
  assert.deepEqual(calls.slice(before).map((c) => c.args.slice(0, 3)), [['type', '--window', '4194307']]);
  await assert.rejects(d.performTo(wins[1], [{ op: 'type', text: 'x' }, { op: 'click', x: 1, y: 1, button: 'left', count: 1 }]), /without moving your pointer/);
  assert.equal(calls.length, before + 1);
});

test('X11 driver: no window manager list falls back to xdotool search', async () => {
  const { exec } = fakeExec((cmd, args) => {
    if (cmd === 'xdotool' && args[0] === 'search') return '11\n12\n';
    if (args[0] === 'getwindowgeometry') return args[2] === '11' ? 'WINDOW=11\nX=1\nY=2\nWIDTH=300\nHEIGHT=200\nSCREEN=0\n' : 'WINDOW=12\nX=0\nY=0\nWIDTH=1\nHEIGHT=1\nSCREEN=0\n';
    if (args[0] === 'getwindowname') return 'Terminal\n';
    if (args[0] === 'getwindowpid') return '99\n';
    return null;
  });
  const d = pickDriver({ platform: 'linux', env: { DISPLAY: ':0' }, has: (b) => b !== 'xprop', exec, readText: () => 'bash\n' });
  assert.deepEqual(await d.listWindows(), [{ id: 11, app: 'bash', pid: 99, title: 'Terminal', x: 1, y: 2, width: 300, height: 200, focused: false }]);
});

// ------------------------------------------------------------------ Wayland

test('Wayland: outputs from sway or wlr-randr, grim per output, no window list, no background input', async () => {
  assert.equal(planWaylandDisplays((b) => b === 'swaymsg')[0].cmd, 'swaymsg');
  assert.deepEqual(planWaylandDisplays((b) => b === 'wlr-randr')[0].args, ['--json']);
  assert.deepEqual(planWaylandDisplays(() => false), []);
  const sway = JSON.stringify([
    { name: 'eDP-1', active: true, focused: false, scale: 2, rect: { x: 0, y: 0, width: 1280, height: 800 } },
    { name: 'HDMI-A-1', active: true, focused: true, scale: 1, rect: { x: 1280, y: 0, width: 1920, height: 1080 } },
    { name: 'DP-2', active: false, rect: { x: 0, y: 0, width: 0, height: 0 } },
  ]);
  assert.deepEqual(parseWaylandOutputs(sway), [
    { id: 1, name: 'eDP-1', x: 0, y: 0, width: 1280, height: 800, primary: false, scale: 2 },
    { id: 2, name: 'HDMI-A-1', x: 1280, y: 0, width: 1920, height: 1080, primary: true, scale: 1 },
  ]);
  const wlr = JSON.stringify([{ name: 'DP-1', enabled: true, position: { x: 0, y: 0 }, scale: 1.5, transform: 'normal', modes: [{ width: 3840, height: 2160, current: true }] },
    { name: 'DP-2', enabled: true, position: { x: 2560, y: 0 }, scale: 1, transform: '90', modes: [{ width: 1920, height: 1080, current: true }] }]);
  assert.deepEqual(parseWaylandOutputs(wlr).map((d) => [d.name, d.x, d.width, d.height, d.primary]), [['DP-1', 0, 2560, 1440, true], ['DP-2', 2560, 1080, 1920, false]]);
  assert.deepEqual(parseWaylandOutputs('not json'), []);

  assert.deepEqual(planWaylandCapture('grim', '/t/a.png', { name: 'DP-1' }).args, ['-o', 'DP-1', '/t/a.png']);
  assert.deepEqual(planWaylandCapture('grim', '/t/a.png', { x: 5, y: 6, width: 7, height: 8 }).args, ['-g', '5,6 7x8', '/t/a.png']);
  assert.equal(planWaylandCapture('gnome-screenshot', '/t/a.png', { name: 'DP-1' }), null);
  assert.throws(() => planWaylandTo({ windowId: 1 }, []), /Wayland does not let/);

  const { exec, calls } = fakeExec((cmd) => (cmd === 'swaymsg' ? sway : cmd === 'grim' ? '' : null));
  const d = pickDriver({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0' }, has: (b) => ['grim', 'ydotool', 'swaymsg'].includes(b), exec });
  assert.deepEqual(d.backgroundInput, { keys: false, mouse: false, note: d.backgroundInput.note });
  assert.deepEqual(await d.listWindows(), []);
  assert.ok(d.notes.some((n) => /listWindows\(\) is empty/.test(n)));
  assert.equal(await d.size(), null, 'default: the screenshot\'s own size, as before');
  assert.deepEqual(await d.size({ display: 'HDMI-A-1' }), { x: 1280, y: 0, width: 1920, height: 1080 });
  await d.capture('/t/b.png', { display: 1 });
  assert.deepEqual(calls.at(-1), { cmd: 'grim', args: ['-o', 'eDP-1', '/t/b.png'], input: undefined });
  await assert.rejects(d.performTo({ windowId: 1 }, [{ op: 'type', text: 'a' }]), /Wayland does not let/);
});

// ------------------------------------------------------------------ macOS

const MAC_WINDOWS = JSON.stringify({
  front: 501,
  windows: [
    { id: 1, pid: 90, app: 'Window Server', title: 'Menubar', layer: 24, alpha: 1, bounds: { X: 0, Y: 0, Width: 1512, Height: 24 } },
    { id: 812, pid: 501, app: 'Safari', title: 'Apple', layer: 0, alpha: 1, bounds: { X: 100, Y: 60.5, Width: 1200, Height: 800 } },
    { id: 813, pid: 501, app: 'Safari', title: '', layer: 0, alpha: 1, bounds: { X: 140, Y: 90, Width: 900, Height: 700 } },
    { id: 900, pid: 602, app: 'Notes', title: 'Notes', layer: 0, alpha: 1, bounds: { X: -1200, Y: 100, Width: 800, Height: 600 } },
    { id: 901, pid: 602, app: 'Notes', title: '', layer: 0, alpha: 0, bounds: { X: 0, Y: 0, Width: 10, Height: 10 } },
  ],
});
const MAC_DISPLAYS = JSON.stringify([
  { cg: 1, name: 'Built-in Retina Display', x: 0, y: 0, width: 1512, height: 982, scale: 2, main: true },
  { cg: 3, name: 'LG UltraFine', x: -1920, y: -98, width: 1920, height: 1080, scale: 1, main: false },
]);

test('macOS: scripts and parsers for displays and windows, screencapture -D, input posted to one app', async () => {
  assert.match(planMacWindows()[0].input, /CGWindowListCopyWindowInfo\(17, 0\)/);
  assert.match(planMacWindows()[0].input, /frontmostApplication\.processIdentifier/);
  assert.match(planMacDisplays()[0].input, /NSScreen\.screens/);
  assert.match(planMacDisplays()[0].input, /CGDisplayBounds/);

  assert.deepEqual(parseMacWindows(MAC_WINDOWS), [
    { id: 812, app: 'Safari', pid: 501, title: 'Apple', x: 100, y: 61, width: 1200, height: 800, focused: true },
    { id: 813, app: 'Safari', pid: 501, title: '', x: 140, y: 90, width: 900, height: 700, focused: false },
    { id: 900, app: 'Notes', pid: 602, title: 'Notes', x: -1200, y: 100, width: 800, height: 600, focused: false },
  ], 'layer 0 and visible only; the front app\'s first window is focused');
  assert.deepEqual(parseMacDisplays(MAC_DISPLAYS)[1], { id: 2, name: 'LG UltraFine', cgId: 3, x: -1920, y: -98, width: 1920, height: 1080, primary: false, scale: 1 });

  assert.deepEqual(planMacCapture('/t/a.png', null).args, ['-x', '-m', '-t', 'png', '/t/a.png'], 'default unchanged');
  assert.deepEqual(planMacCapture('/t/a.png', { id: 2 }).args, ['-x', '-D', '2', '-t', 'png', '/t/a.png']);

  const [step] = planMacTo({ windowId: 812, pid: 501 }, [
    { op: 'press', keys: ['cmd', 's'] }, { op: 'type', text: 'hi\nthere' }, { op: 'click', x: 10, y: 20, button: 'left', count: 2 },
    { op: 'press', keys: ['enter'] }, { op: 'scroll', x: 5, y: 6, dx: 0, dy: 3 }, { op: 'press', keys: ['shift', 'é'] },
  ]);
  assert.equal(step.cmd, 'osascript');
  assert.match(step.input, /^var PID = 501, WIN = 812;/);
  assert.match(step.input, /CGEventPostToPid\(PID, e\)/);
  assert.doesNotMatch(step.input, /CGEventPost\(0/, 'never the system-wide tap: the pointer stays put');
  assert.match(step.input, /K\(1, 1048576\);/, 'cmd+s: the s key code with the command flag');
  assert.match(step.input, /T\("hi\\nthere"\);/);
  assert.match(step.input, /M\(1, 10, 20, 0, 2\); M\(2, 10, 20, 0, 2\);/);
  assert.match(step.input, /K\(36, 0\);/);
  assert.match(step.input, /W\(5, 6, -3, 0\);/);
  assert.match(step.input, /T\("é"\);/, 'no key code: typed as a character');
  assert.match(step.input, /SetIntegerValueField\(e, 91, WIN\)/, 'clicks carry the window number');
  assert.throws(() => planMacTo({ windowId: 812 }, []), /needs the window's pid/);

  const { exec, calls } = fakeExec((cmd, args, { input }) => {
    if (cmd === 'osascript' && /NSScreen/.test(input)) return MAC_DISPLAYS;
    if (cmd === 'osascript' && /CGWindowList/.test(input)) return MAC_WINDOWS;
    if (cmd === 'osascript' || cmd === 'screencapture') return '';
    return null;
  });
  const d = pickDriver({ platform: 'darwin', env: {}, has: () => true, exec });
  assert.equal(d.backgroundInput.keys, true);
  assert.equal((await d.listWindows()).length, 3);
  assert.deepEqual(await d.size({ display: 'lg ultrafine' }), { x: -1920, y: -98, width: 1920, height: 1080 });
  await d.capture('/t/a.png', { display: 'primary' });
  assert.deepEqual(calls.at(-1).args, ['-x', '-D', '1', '-t', 'png', '/t/a.png']);
  const [w] = findWindows(await d.listWindows(), 'safari');
  await d.performTo(w, [{ op: 'type', text: 'a' }]);
  assert.match(calls.at(-1).input, /var PID = 501, WIN = 812;/);
});

// ------------------------------------------------------------------ Windows

test('Windows: scripts and parsers for monitors and windows, a monitor\'s rectangle, PostMessage input', async () => {
  const disp = planWindowsDisplays()[0];
  assert.equal(disp.cmd, 'powershell');
  assert.match(disp.input, /SetProcessDpiAwarenessContext\(\[IntPtr\]\(-4\)\)/, 'per-monitor DPI aware: physical pixels everywhere');
  assert.match(disp.input, /EnumDisplayMonitors/);
  assert.match(disp.input, /GetDpiForMonitor/);
  assert.match(disp.input, /CultureInfo\.InvariantCulture/, 'no "1,5" from a Turkish locale');
  assert.match(disp.input, /\[HB\]::Displays\(\)$/);
  const wins = planWindowsWindows()[0].input;
  assert.match(wins, /EnumWindows/);
  assert.match(wins, /IsWindowVisible/);
  assert.match(wins, /GetForegroundWindow/);
  assert.match(wins, /DwmGetWindowAttribute\(h, 9/, 'the visible frame');
  assert.match(wins, /\[HB\]::Windows\(\)$/);

  const DISPLAYS = '[{"name":"\\\\\\\\.\\\\DISPLAY1","x":0,"y":0,"width":2560,"height":1440,"primary":true,"scale":1.5},{"name":"\\\\\\\\.\\\\DISPLAY2","x":-1920,"y":0,"width":1920,"height":1080,"primary":false,"scale":1}]';
  assert.deepEqual(parseWinDisplays(DISPLAYS), [
    { id: 1, name: '\\\\.\\DISPLAY1', x: 0, y: 0, width: 2560, height: 1440, primary: true, scale: 1.5 },
    { id: 2, name: '\\\\.\\DISPLAY2', x: -1920, y: 0, width: 1920, height: 1080, primary: false, scale: 1 },
  ]);
  const WINDOWS = '[{"id":132456,"pid":4120,"app":"notepad","title":"notes.txt - Notepad","x":200,"y":100,"width":900,"height":600,"focused":true},{"id":65900,"pid":800,"app":"Code","title":"x \\"y\\"","x":-1900,"y":10,"width":1800,"height":1000,"focused":false}]';
  assert.deepEqual(parseWinWindows(WINDOWS)[1], { id: 65900, app: 'Code', pid: 800, title: 'x "y"', x: -1900, y: 10, width: 1800, height: 1000, focused: false });

  const full = planWindowsCapture('C:\\t\\a.png', null).input;
  assert.match(full, /Bitmap \$w, \$h/);
  assert.match(full, /CopyFromScreen\(0, 0, 0, 0, \$b\.Size\)/, 'default unchanged');
  const one = planWindowsCapture('C:\\t\\a.png', { x: -1920, y: 0, width: 1920, height: 1080 }).input;
  assert.match(one, /Bitmap 1920, 1080/);
  assert.match(one, /CopyFromScreen\(-1920, 0, 0, 0, \$b\.Size\)/);

  const [step] = planWindowsTo({ windowId: 132456, pid: 4120 }, [
    { op: 'click', x: 300, y: 200, button: 'right', count: 1 }, { op: 'type', text: "it's\nok" }, { op: 'press', keys: ['ctrl', 's'] },
    { op: 'scroll', x: 5, y: 6, dx: 1, dy: 3 }, { op: 'drag', x: 1, y: 2, x2: 30, y2: 40 }, { op: 'move', x: 9, y: 9 },
  ]);
  assert.match(step.input, /\[HB\]::Use\(132456\)/);
  assert.match(step.input, /\[HB\]::Click\(300, 200, 1, 1\)/);
  assert.match(step.input, /\[HB\]::Text\('it''s\nok'\)/);
  assert.match(step.input, /\[HB\]::Key\(17, \$true, \$false\); \[HB\]::Key\(83, \$true, \$false\); \[HB\]::Key\(83, \$false, \$false\); \[HB\]::Key\(17, \$false, \$false\)/);
  assert.match(step.input, /\[HB\]::Wheel\(5, 6, -360, \$false\)\n\[HB\]::Wheel\(5, 6, 120, \$true\)/);
  assert.match(step.input, /\[HB\]::Drag\(1, 2, 30, 40\)/);
  assert.match(step.input, /PostMessage/);
  assert.match(step.input, /ScreenToClient/);
  assert.doesNotMatch(step.input.split('[HB]::Use')[1], /SetCursorPos|\[HA\]::Btn|SendInput/, 'the real pointer and keyboard are not used');
  assert.throws(() => planWindowsTo({ pid: 1 }, []), /needs a window id/);

  const { exec, calls } = fakeExec((cmd, args, { input }) => (/\[HB\]::Displays\(\)$/.test(input) ? DISPLAYS : /\[HB\]::Windows\(\)$/.test(input) ? WINDOWS : ''));
  const d = pickDriver({ platform: 'win32', env: {}, has: () => true, exec });
  assert.deepEqual(await d.size({ display: 2 }), { x: -1920, y: 0, width: 1920, height: 1080 });
  await d.capture('C:\\t\\a.png', { display: 2 });
  assert.match(calls.at(-1).input, /CopyFromScreen\(-1920, 0, 0, 0/);
  const [np] = findWindows(await d.listWindows(), 'notepad');
  await d.performTo(np, [{ op: 'press', keys: ['enter'] }]);
  assert.match(calls.at(-1).input, /\[HB\]::Use\(132456\)\n\[HB\]::Key\(13, \$true, \$false\)/);
});

// ------------------------------------------------------------------ fake and none

test('fake driver: one 1600×1000 display, windows (configurable), performTo recorded with its target', async () => {
  const dir = tmp();
  const log = join(dir, 'log.jsonl');
  const d = fakeDriver({ env: { HEADAGENT_SCREEN_FAKE_LOG: log } });
  assert.deepEqual(await d.displays(), [{ id: 1, name: 'fake', x: 0, y: 0, width: 1600, height: 1000, primary: true, scale: 1 }]);
  assert.deepEqual(await d.size(), { x: 0, y: 0, width: 1600, height: 1000 });
  assert.deepEqual(await d.size({ display: 1 }), { x: 0, y: 0, width: 1600, height: 1000 });
  await assert.rejects(d.size({ display: 2 }), /No display "2"/);
  const file = join(dir, 'a.png');
  await d.capture(file, { display: 'primary' });
  assert.equal(decodePng(readFileSync(file)).width, 1600);

  const wins = await d.listWindows();
  assert.deepEqual(wins, FAKE_WINDOWS);
  wins[0].title = 'changed';
  assert.notEqual((await d.listWindows())[0].title, 'changed', 'copies');
  assert.deepEqual(d.backgroundInput, { keys: true, mouse: true, note: 'recorded, not performed' });

  const [notes] = findWindows(wins, 'notes');
  await d.performTo(notes, [{ op: 'click', x: 150, y: 120, button: 'left', count: 1 }, { op: 'type', text: 'milk' }]);
  assert.deepEqual(d.performed, [
    { op: 'click', x: 150, y: 120, button: 'left', count: 1, target: { windowId: 101, pid: 4242 } },
    { op: 'type', text: 'milk', target: { windowId: 101, pid: 4242 } },
  ]);
  assert.deepEqual(await d.cursor(), { x: 0, y: 0 }, 'the pointer did not move');
  assert.equal(readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l).target.windowId).join(','), '101,101');
  await assert.rejects(d.performTo({ windowId: 999 }, [{ op: 'type', text: 'x' }]), /That window is gone/);

  const custom = fakeDriver({ env: {}, windows: [{ id: 7, app: 'Mail', pid: 70, title: 'Inbox', x: 0, y: 0, width: 10, height: 10, focused: true }] });
  assert.deepEqual((await custom.listWindows()).map((w) => w.app), ['Mail']);
  await custom.performTo({ pid: 70 }, [{ op: 'press', keys: ['enter'] }]);
  assert.deepEqual(custom.performed[0].target, { windowId: null, pid: 70 });
});

test('no screen: empty displays and windows, performTo refuses', async () => {
  const d = pickDriver({ platform: 'linux', env: {} });
  assert.deepEqual(await d.displays(), []);
  assert.deepEqual(await d.listWindows(), []);
  assert.deepEqual(d.backgroundInput.keys || d.backgroundInput.mouse, false);
  await assert.rejects(d.performTo({ windowId: 1 }, []), /No screen/);
});
