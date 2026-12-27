import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import {
  axAct, axSnapshot, axSupport, axTarget, buildSnapshot, formatElements, parseLinuxSnapshot, parseMacSnapshot, parseWinSnapshot,
  placeGtk4Windows, planLinuxAct, planLinuxSnapshot, planMacAct, planMacSnapshot, planWinAct, planWinSnapshot,
} from '../src/screen/ax.js';
import { hasBin } from '../src/screen/drivers.js';

// The parameters each backend's script was built with.
const fromB64 = (s) => Buffer.from(s, 'base64').toString('utf8');
const pyParams = (input) => JSON.parse(fromB64(input.match(/b64decode\('([^']+)'\)/)[1]));
const macParams = (input) => JSON.parse(input.match(/^var P = (.*);$/m)[1]);
const winScript = (input) => fromB64(input.match(/FromBase64String\('([^']+)'\)/)[1]);
const winParams = (input) => JSON.parse(fromB64(winScript(input).match(/FromBase64String\('([^']+)'\)/)[1]));

/** An exec that records calls and answers from a list (a function, or { stdout, stderr, code }). */
function fakeExec(answers) {
  const calls = [];
  let i = 0;
  const exec = async (cmd, args, opts = {}) => {
    calls.push({ cmd, args, input: opts.input });
    const a = answers[Math.min(i++, answers.length - 1)];
    const r = typeof a === 'function' ? a(cmd, args, opts) : a;
    return { code: 0, stderr: '', ...r, stdout: typeof r.stdout === 'string' ? r.stdout : JSON.stringify(r.stdout) };
  };
  return { exec, calls };
}

// ------------------------------------------------------------------ support

test('axSupport: one backend per OS, what is missing and how to fix it', () => {
  const mac = axSupport({ platform: 'darwin', has: () => true });
  assert.deepEqual([mac.ok, mac.backend, mac.missing], [true, 'macos-ax', []]);
  assert.match(mac.fix, /Accessibility/);
  assert.deepEqual(axSupport({ platform: 'darwin', has: () => false }).missing, ['osascript']);

  const win = axSupport({ platform: 'win32', has: (b) => b === 'powershell' });
  assert.deepEqual([win.ok, win.backend], [true, 'windows-uia']);

  const env = { DISPLAY: ':0', PATH: '' };
  const lin = axSupport({ platform: 'linux', env, has: () => true, exists: (p) => p.replace(/\\/g, '/').endsWith('/usr/lib/x86_64-linux-gnu/girepository-1.0/Atspi-2.0.typelib') });
  assert.deepEqual([lin.ok, lin.backend, lin.missing], [true, 'linux-atspi', []]);
  const custom = axSupport({ platform: 'linux', env: { ...env, GI_TYPELIB_PATH: '/nix/gi' }, has: () => true, exists: (p) => p.replace(/\\/g, '/') === '/nix/gi/Atspi-2.0.typelib' });
  assert.equal(custom.ok, true, 'GI_TYPELIB_PATH is searched too');
  const bare = axSupport({ platform: 'linux', env, has: () => false, exists: () => false });
  assert.equal(bare.ok, false);
  assert.equal(bare.missing.length, 2);
  assert.match(bare.fix, /python3-gi gir1\.2-atspi-2\.0/);
  assert.match(bare.fix, /toolkit-accessibility true/);
  assert.match(bare.fix, /--force-renderer-accessibility/);
  assert.match(axSupport({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0' }, has: () => true, exists: () => true }).fix, /Wayland/);

  const none = axSupport({ platform: 'aix', has: () => true });
  assert.deepEqual([none.ok, none.backend], [false, 'none']);
});

test('axTarget: pid, name, or the frontmost app', () => {
  assert.deepEqual(axTarget(), { pid: null, name: null });
  assert.deepEqual(axTarget(' '), { pid: null, name: null });
  assert.deepEqual(axTarget(4242), { pid: 4242, name: null });
  assert.deepEqual(axTarget('4242'), { pid: 4242, name: null });
  assert.deepEqual(axTarget(' Firefox '), { pid: null, name: 'Firefox' });
  assert.deepEqual(axTarget('com.apple.Safari'), { pid: null, name: 'com.apple.Safari' });
});

// ------------------------------------------------------------------ scripts

test('linux: one python3 script on stdin, AT-SPI walk with caps, parameters embedded safely', () => {
  const step = planLinuxSnapshot({ app: 'Text "Editor"', budgetMs: 1500 });
  assert.equal(step.cmd, 'python3');
  assert.deepEqual(step.args.slice(-1), ['-']);
  const p = pyParams(step.input);
  assert.equal(p.name, 'Text "Editor"');
  assert.equal(p.pid, null);
  assert.equal(p.budgetMs, 1500);
  assert.ok(p.maxDepth > 0 && p.maxVisit > 0 && p.maxEmit > 0);
  for (const part of ["gi.require_version('Atspi', '2.0')", 'Atspi.get_desktop(0)', 'Atspi.CoordType.SCREEN', 'Atspi.CoordType.WINDOW', 'S.SHOWING', 'S.ACTIVE',
    'get_action_iface', 'get_editable_text_iface', "'password text'", "'code': 'no-atspi'", 'gnome-shell', 'time.time() - t0 > budget']) {
    assert.ok(step.input.includes(part), part);
  }
  assert.equal(pyParams(planLinuxSnapshot({ app: 99 }).input).pid, 99);

  const act = planLinuxAct({ pid: 7, ref: [0, 2, 1], role: 'entry', name: 'Search', action: 'setValue', value: "it's \"quoted\"\n" });
  assert.deepEqual(pyParams(act.input), { pid: 7, ref: [0, 2, 1], role: 'entry', name: 'Search', action: 'setValue', value: "it's \"quoted\"\n" });
  for (const part of ['Atspi.Action.do_action', 'Atspi.EditableText.set_text_contents', 'Atspi.Component.grab_focus', 'Atspi.Value.set_current_value', "'code': 'stale'"]) {
    assert.ok(act.input.includes(part), part);
  }
});

test('linux: the python scripts compile', { skip: !hasBin('python3') && 'python3 not on PATH' }, () => {
  for (const step of [planLinuxSnapshot({}), planLinuxAct({ pid: 1, ref: [0], role: 'push button', name: 'OK', action: 'press' })]) {
    execFileSync('python3', ['-c', 'import ast, sys; ast.parse(sys.stdin.read())'], { input: step.input });
  }
});

test('macOS: JXA through osascript on stdin, System Events walk, passwords never read', () => {
  const step = planMacSnapshot({ app: 'Safari' });
  assert.equal(step.cmd, 'osascript');
  assert.deepEqual(step.args, ['-l', 'JavaScript', '-']);
  assert.equal(macParams(step.input).name, 'Safari');
  for (const part of ["Application('System Events')", 'se.processes', 'uiElements', 'ks.role()', 'ks.actions.name()', 'frontmost', 'bundleIdentifier', 'unixId',
    "attributes.byName('AXValue').settable()", 'AXSecureTextField', "code: 'permission'", 'P.budgetMs', 'JSON.stringify(R);']) {
    assert.ok(step.input.includes(part), part);
  }
  assert.doesNotThrow(() => new Function(step.input), 'the script parses as JavaScript');
  // Line and paragraph separators are escaped (old JavaScriptCore rejects them raw inside strings).
  assert.ok(!/[\u2028\u2029]/.test(planMacSnapshot({ app: 'a\u2028b' }).input));
  assert.equal(macParams(planMacSnapshot({ app: 'a\u2028b' }).input).name, 'a\u2028b');

  const act = planMacAct({ pid: 501, ref: [0, 3, 1], role: 'AXButton', name: 'Send', action: 'press' });
  assert.deepEqual(macParams(act.input), { pid: 501, ref: [0, 3, 1], role: 'AXButton', name: 'Send', action: 'press' });
  for (const part of ['whose({ unixId: P.pid })', 'el.uiElements[P.ref[k]]', "'AXPress'", 'perform()', 'el.focused = true', 'el.value = P.value', "code: 'stale'"]) {
    assert.ok(act.input.includes(part), part);
  }
  assert.doesNotThrow(() => new Function(act.input));
});

test('windows: PowerShell gets one line that runs the whole UI Automation script, DPI-aware', () => {
  const step = planWinSnapshot({ app: 'notepad.exe' });
  assert.equal(step.cmd, 'powershell');
  assert.deepEqual(step.args, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-']);
  assert.equal(step.input.trim().split('\n').length, 1, 'stdin is a single line');
  assert.match(step.input, /^iex \(/);
  const script = winScript(step.input);
  assert.equal(script, step.script);
  assert.equal(winParams(step.input).name, 'notepad.exe');
  for (const part of ['SetProcessDPIAware()', 'Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes', 'GetForegroundWindow', 'ControlViewWalker', 'CacheRequest',
    'BoundingRectangleProperty', 'RuntimeIdProperty', 'IsInvokePatternAvailableProperty', 'IsPasswordProperty', "-replace '\\.exe$'", '[Console]::OutputEncoding']) {
    assert.ok(script.includes(part), part);
  }
  // DPI awareness comes before UI Automation loads, so rectangles are physical pixels like the input driver's.
  assert.ok(script.indexOf('SetProcessDPIAware()') < script.indexOf('UIAutomationClient'));
  assert.match(script, /^'@$/m, 'here-string terminator at column 0');

  const act = planWinAct({ pid: 1234, ref: '42.1234.5', role: 'Button', name: 'OK', action: 'setValue', value: 'a\'b' });
  assert.deepEqual(winParams(act.input), { pid: 1234, ref: '42.1234.5', role: 'Button', name: 'OK', action: 'setValue', value: "a'b" });
  for (const part of ['RuntimeIdProperty, $rid', 'InvokePattern', 'TogglePattern', 'SelectionItemPattern', 'ExpandCollapsePattern', '.SetValue(', '.SetFocus()']) {
    assert.ok(winScript(act.input).includes(part), part);
  }
});

// ------------------------------------------------------------------ parsing

const linuxRaw = () => ({
  app: { name: 'gedit', pid: 4242 },
  toolkit: 'gtk 3.24.41',
  windows: [[100, 50, 800, 600]],
  elements: [
    { role: 'push button', name: 'Open', rect: [110, 60, 80, 30], acts: ['click'], settable: false, enabled: true, focused: false, focusable: true, win: 0, ref: [0, 0, 1] },
    { role: 'label', name: 'Open', rect: [120, 65, 40, 20], acts: [], win: 0, ref: [0, 0, 1, 0] }, // repeats the button's label
    { role: 'entry', name: 'Search', value: 'jev', rect: [300, 60, 200, 30], acts: ['activate'], settable: true, focusable: true, focused: true, enabled: true, win: 0, ref: [0, 0, 2] },
    { role: 'password text', name: 'Password', value: 'hunter2', rect: [300, 100, 200, 30], acts: [], settable: true, focusable: true, win: 0, ref: [0, 0, 3] },
    { role: 'text', name: '', value: 'body', rect: [110, 150, 700, 400], acts: [], settable: true, focusable: true, win: 0, ref: [0, 1] },
    { role: 'push button', name: 'Hidden', rect: [-2147483648, -2147483648, 44, 40], acts: ['click'], win: 0, ref: [0, 2] },
    { role: 'push button', name: 'Zero', rect: [200, 200, 0, 0], acts: ['click'], win: 0, ref: [0, 3] },
    { role: 'list item', name: 'Far away', rect: [100, 5000, 800, 20], acts: ['click'], win: 0, ref: [0, 4] }, // scrolled out of the window
    { role: 'check box', name: 'Wrap', rect: [110, 560, 60, 20], acts: ['click'], enabled: false, win: 0, ref: [0, 5] },
    { role: 'link', name: 'Help', rect: [200, 560, 40, 20], acts: ['jump'], win: 0, ref: [0, 6] },
    { role: 'label', name: 'Status: saved', rect: [500, 560, 100, 20], acts: [], win: 0, ref: [0, 7] },
    { role: 'panel', name: '', rect: [100, 50, 800, 600], acts: [], win: 0, ref: [0, 8] }, // container: dropped
    { role: 'section', name: 'card', rect: [600, 300, 100, 100], acts: ['click'], win: 0, ref: [0, 9] }, // clickable "other"
    { role: 'push button', name: 'Open', rect: [110, 60, 80, 30], acts: ['click'], win: 0, ref: [0, 10] }, // exact duplicate
    { role: 'page tab', name: 'Untitled 1', rect: [110, 100, 100, 30], acts: ['click'], win: 0, ref: [0, 11] },
    { role: 'menu item', name: 'Quit', rect: [110, 30, 80, 20], acts: ['click'], win: 9, ref: [9, 0] }, // unknown window: kept
    'junk', { role: 'push button', name: 'Bad', rect: [1, 2, 'x'] },
  ],
  truncated: false,
});

test('linux parse: roles normalized, hidden / zero-size / scrolled-away / containers dropped, passwords never shown', () => {
  const snap = parseLinuxSnapshot(JSON.stringify(linuxRaw()));
  assert.deepEqual(snap.app, { name: 'gedit', pid: 4242 });
  const brief = snap.elements.map((e) => `${e.id} ${e.role} ${e.name}`);
  assert.deepEqual(brief, [
    '1 button Open', '2 textfield Search', '3 textfield Password', '4 textfield ', '5 checkbox Wrap', '6 link Help', '7 text Status: saved',
    '8 other card', '9 tab Untitled 1', '10 menuitem Quit',
  ]);
  const [open, search, pass, body, wrap] = snap.elements;
  assert.deepEqual(open, { id: 1, role: 'button', name: 'Open', x: 110, y: 60, w: 80, h: 30, actions: ['press', 'focus'], enabled: true, focused: false });
  assert.equal(search.value, 'jev');
  assert.deepEqual(search.actions, ['press', 'focus', 'setValue']);
  assert.equal(search.focused, true);
  assert.equal(pass.value, undefined, 'a password field never carries its value');
  assert.equal(body.value, 'body');
  assert.equal(wrap.enabled, false);
  assert.deepEqual(snap.elements[7].actions, ['press']);
  // ref keeps what axAct needs, by id
  assert.equal(snap.ref.backend, 'linux-atspi');
  assert.deepEqual(snap.ref.items[2], { ref: [0, 0, 2], role: 'entry', name: 'Search' });
  assert.equal(snap.truncated, false);
});

test('parse: the cap keeps the focused element, then controls, then rows, then text; ids follow tree order', () => {
  const raw = {
    app: { name: 'files', pid: 1 },
    windows: [[0, 0, 1000, 1000]],
    elements: [
      ...Array.from({ length: 5 }, (_, i) => ({ role: 'label', name: `note ${i}`, rect: [0, i * 10, 50, 10], win: 0, ref: [0, i] })),
      ...Array.from({ length: 5 }, (_, i) => ({ role: 'list item', name: `row ${i}`, rect: [100, i * 10, 50, 10], acts: ['click'], win: 0, ref: [1, i] })),
      { role: 'push button', name: 'Go', rect: [500, 0, 40, 20], acts: ['click'], win: 0, ref: [2] },
      { role: 'label', name: 'focused label', rect: [600, 0, 40, 20], focused: true, win: 0, ref: [3] },
    ],
  };
  const snap = buildSnapshot(raw, { backend: 'linux-atspi', max: 4 });
  assert.deepEqual(snap.elements.map((e) => e.name), ['row 0', 'row 1', 'Go', 'focused label']);
  assert.deepEqual(snap.elements.map((e) => e.id), [1, 2, 3, 4]);
  assert.equal(snap.truncated, true);
  assert.equal(buildSnapshot(raw, { backend: 'linux-atspi', max: 0 }).elements.length, 0);
  assert.equal(buildSnapshot({ ...raw, truncated: true }, { backend: 'linux-atspi' }).truncated, true, 'the script ran out of budget');
  assert.throws(() => buildSnapshot(raw, { backend: 'beos' }), /Unknown accessibility backend/);
});

test('mac parse: AX roles and subroles, static text named by its value, secure fields hidden', () => {
  const raw = {
    app: { name: 'Mail', pid: 501 },
    windows: [[0, 25, 1440, 875]],
    elements: [
      { role: 'AXButton', sub: '', name: 'Send', value: null, rect: [20, 40, 60, 22], acts: ['AXPress', 'AXShowMenu'], enabled: true, win: 0, ref: [0, 0] },
      { role: 'AXTextField', sub: 'AXSearchField', name: 'Search', value: 'invoice', rect: [900, 40, 200, 22], acts: ['AXConfirm'], settable: true, focusable: true, win: 0, ref: [0, 1] },
      { role: 'AXTextField', sub: 'AXSecureTextField', name: 'Password', value: '••••', rect: [900, 80, 200, 22], acts: [], settable: true, focusable: true, win: 0, ref: [0, 2] },
      { role: 'AXStaticText', sub: '', name: '', value: 'Inbox — 3 unread', rect: [20, 100, 200, 16], acts: [], win: 0, ref: [0, 3] },
      { role: 'AXRadioButton', sub: 'AXTabButton', name: 'General', rect: [300, 40, 80, 22], acts: ['AXPress'], win: 0, ref: [0, 4] },
      { role: 'AXCheckBox', sub: 'AXSwitch', name: 'Dark', value: 1, rect: [300, 80, 40, 22], acts: ['AXPress'], win: 0, ref: [0, 5] },
      { role: 'AXPopUpButton', sub: '', name: 'Account', value: 'Work', rect: [400, 80, 120, 22], acts: ['AXPress'], win: 0, ref: [0, 6] },
      { role: 'AXGroup', sub: '', name: 'group', rect: [0, 0, 100, 100], acts: [], win: 0, ref: [0, 7] },
      { role: 'AXMenuItem', sub: '', name: 'Quit Mail', rect: [0, 30, 100, 20], acts: ['AXPick', 'AXCancel'], win: 0, ref: [0, 8] },
    ],
  };
  const snap = parseMacSnapshot(JSON.stringify(raw));
  assert.deepEqual(snap.elements.map((e) => [e.role, e.name, e.value]), [
    ['button', 'Send', undefined], ['textfield', 'Search', 'invoice'], ['textfield', 'Password', undefined], ['text', 'Inbox — 3 unread', undefined],
    ['tab', 'General', undefined], ['checkbox', 'Dark', undefined], ['combobox', 'Account', 'Work'], ['menuitem', 'Quit Mail', undefined],
  ]);
  assert.deepEqual(snap.elements[1].actions, ['press', 'focus', 'setValue']);
  assert.deepEqual(snap.elements[2].actions, ['focus', 'setValue']);
  assert.deepEqual(snap.ref.items[1], { ref: [0, 0], role: 'AXButton', name: 'Send' });
});

test('windows parse: control types, patterns to actions, editable documents, runtime ids as refs', () => {
  const raw = {
    app: { name: 'notepad', pid: 1234 },
    windows: [[0, 0, 1920, 1040]],
    elements: [
      { role: 'Button', name: 'Save', value: null, rect: [10, 10, 80, 30], acts: ['invoke'], settable: false, enabled: true, focused: false, focusable: true, secret: false, win: 0, ref: '42.1.1' },
      { role: 'Document', name: 'Text editor', value: 'hello', rect: [0, 50, 1920, 900], acts: [], settable: true, focusable: true, focused: true, win: 0, ref: '42.1.2' },
      { role: 'Edit', name: 'PIN', value: null, rect: [10, 960, 100, 30], acts: [], settable: true, focusable: true, secret: true, win: 0, ref: '42.1.3' },
      { role: 'CheckBox', name: 'Word wrap', rect: [200, 10, 100, 20], acts: ['toggle'], win: 0, ref: '42.1.4' },
      { role: 'TreeItem', name: 'C:', rect: [10, 100, 100, 20], acts: ['select', 'expand'], win: 0, ref: '42.1.5' },
      { role: 'Pane', name: 'pane', rect: [0, 0, 1920, 1040], acts: [], focusable: false, win: 0, ref: '42.1.6' },
      { role: 'Hyperlink', name: 'Docs', rect: [300, 10, 40, 20], acts: ['invoke'], win: 0, ref: '42.1.7' },
    ],
  };
  const snap = parseWinSnapshot(JSON.stringify(raw));
  assert.deepEqual(snap.elements.map((e) => `${e.role}:${e.name}:${e.actions.join('+')}`), [
    'button:Save:press+focus', 'textfield:Text editor:focus+setValue', 'textfield:PIN:focus+setValue', 'checkbox:Word wrap:press', 'listitem:C::press', 'link:Docs:press',
  ]);
  assert.equal(snap.elements[1].value, 'hello');
  assert.equal(snap.elements[2].value, undefined);
  assert.equal(snap.ref.items[1].ref, '42.1.1');
});

test('parse: errors and non-JSON output', () => {
  assert.throws(() => parseLinuxSnapshot('Traceback (most recent call last):'), /did not answer with JSON/);
  assert.throws(() => parseLinuxSnapshot(JSON.stringify({ error: 'python3 cannot load AT-SPI (No module named gi)', code: 'no-atspi' })), /No module named gi.*python3-gi/);
  // tolerant of noise before the JSON
  assert.equal(parseLinuxSnapshot(`warning\n${JSON.stringify(linuxRaw())}`).app.pid, 4242);
});

// ------------------------------------------------------------------ axSnapshot / axAct with a fake exec

test('axSnapshot: runs the backend script once and returns the snapshot', async () => {
  const { exec, calls } = fakeExec([{ stdout: linuxRaw() }]);
  const snap = await axSnapshot({ app: 'gedit', platform: 'linux', env: { DISPLAY: ':0' }, exec, max: 3 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'python3');
  assert.equal(pyParams(calls[0].input).name, 'gedit');
  assert.deepEqual(snap.elements.map((e) => e.name), ['Open', 'Search', 'Password']);
  assert.equal(snap.coords, 'screen');

  const mac = fakeExec([{ stdout: { app: { name: 'Finder', pid: 300 }, windows: [], elements: [] } }]);
  const m = await axSnapshot({ platform: 'darwin', exec: mac.exec });
  assert.equal(mac.calls[0].cmd, 'osascript');
  assert.deepEqual(macParams(mac.calls[0].input).pid, null);
  assert.deepEqual(m.app, { name: 'Finder', pid: 300 });

  const win = fakeExec([{ stdout: { app: { name: 'notepad', pid: 9 }, windows: [], elements: [] } }]);
  await axSnapshot({ app: 9, platform: 'win32', exec: win.exec });
  assert.equal(win.calls[0].cmd, 'powershell');
  assert.equal(winParams(win.calls[0].input).pid, 9);
});

test('axSnapshot: clear errors', async () => {
  const notFound = fakeExec([{ stdout: { error: 'no matching app', code: 'not-found', apps: ['gedit', 'Firefox'] } }]);
  await assert.rejects(axSnapshot({ app: 'Slack', platform: 'linux', exec: notFound.exec }), /No running app matches "Slack"\. Apps with windows: gedit, Firefox/);
  const noFront = fakeExec([{ stdout: { error: 'no matching app', code: 'no-front', apps: [] } }]);
  await assert.rejects(axSnapshot({ platform: 'linux', exec: noFront.exec }), /No focused app found/);
  const noAtspi = fakeExec([{ stdout: { error: 'python3 cannot load AT-SPI (x)', code: 'no-atspi' } }]);
  await assert.rejects(axSnapshot({ platform: 'linux', exec: noAtspi.exec }), /gir1\.2-atspi-2\.0/);
  const perm = fakeExec([{ stdout: { error: 'Error: osascript is not allowed assistive access. (-1719)', code: 'permission' } }]);
  await assert.rejects(axSnapshot({ platform: 'darwin', exec: perm.exec }), /Privacy & Security → Accessibility/);
  const permStderr = fakeExec([{ stdout: '', stderr: 'execution error: System Events got an error: osascript is not allowed assistive access. (-25211)', code: 1 }]);
  await assert.rejects(axSnapshot({ platform: 'darwin', exec: permStderr.exec }), /Accessibility/);
  const crash = fakeExec([{ stdout: '', stderr: 'Segmentation fault', code: 139 }]);
  await assert.rejects(axSnapshot({ platform: 'linux', exec: crash.exec }), /python3 \(AT-SPI\) failed: Segmentation fault/);
  const missing = async () => { throw new Error('`python3` is not installed or not on PATH.'); };
  await assert.rejects(axSnapshot({ platform: 'linux', exec: missing }), /not installed.*python3-gi/);
  await assert.rejects(axSnapshot({ platform: 'aix', exec: missing }), /No accessibility backend for aix/);
  const ctl = new AbortController(); ctl.abort();
  await assert.rejects(axSnapshot({ platform: 'linux', exec: fakeExec([{ stdout: linuxRaw() }]).exec, signal: ctl.signal }), /Stopped/);
});

test('axSnapshot: GTK 4 windows are placed on screen through xdotool (X11); on Wayland positions stay window-relative', async () => {
  const raw = { app: { name: 'nautilus', pid: 77 }, toolkit: 'GTK 4.14.5', windows: [[0, 0, 1000, 700]],
    elements: [{ role: 'push button', name: 'Back', rect: [10, 5, 30, 30], acts: ['click'], win: 0, ref: [0, 1] }] };
  const geometry = { '11': 'WINDOW=11\nX=0\nY=0\nWIDTH=1\nHEIGHT=1\n', '12': 'WINDOW=12\nX=200\nY=132\nWIDTH=1000\nHEIGHT=700\n' };
  const { exec, calls } = fakeExec([
    { stdout: raw },
    (cmd, args) => { assert.deepEqual([cmd, ...args], ['xdotool', 'search', '--pid', '77']); return { stdout: '11\n12\n' }; },
    (cmd, args) => ({ stdout: geometry[args[2]] }),
    (cmd, args) => ({ stdout: geometry[args[2]] }),
  ]);
  const snap = await axSnapshot({ platform: 'linux', env: { DISPLAY: ':0' }, exec });
  assert.equal(calls.length, 4);
  assert.equal(snap.coords, 'screen');
  assert.deepEqual([snap.elements[0].x, snap.elements[0].y], [210, 137]);

  const wl = await axSnapshot({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0' }, exec: fakeExec([{ stdout: raw }]).exec });
  assert.equal(wl.coords, 'window');
  assert.match(wl.note, /relative to their window/);
  assert.equal(await placeGtk4Windows({ toolkit: 'gtk 3.24' }), 'screen');
});

const snapFor = (backend, extra = {}) => ({
  app: { name: 'app', pid: 4242 },
  elements: [
    { id: 1, role: 'button', name: 'Send', x: 10, y: 10, w: 80, h: 30, actions: ['press'], enabled: true, focused: false },
    { id: 2, role: 'textfield', name: 'To', value: '', x: 10, y: 50, w: 200, h: 30, actions: ['focus', 'setValue'], enabled: true, focused: false },
    { id: 3, role: 'button', name: 'Delete', x: 10, y: 90, w: 80, h: 30, actions: ['press'], enabled: false, focused: false },
  ],
  ref: { backend, app: { name: 'app', pid: 4242 }, items: { 1: { ref: [0, 1], role: 'push button', name: 'Send' }, 2: { ref: [0, 2], role: 'entry', name: 'To' }, 3: { ref: [0, 3], role: 'push button', name: 'Delete' } } },
  ...extra,
});

test('axAct: finds the element again from the snapshot ref and runs the action', async () => {
  const { exec, calls } = fakeExec([{ stdout: { ok: true, how: 'set_text_contents' } }]);
  const r = await axAct({ snapshot: snapFor('linux-atspi'), id: 2, action: 'setValue', value: 'jev@example.com', platform: 'linux', exec });
  assert.deepEqual(r, { ok: true, id: 2, action: 'setValue', how: 'set_text_contents' });
  assert.equal(calls[0].cmd, 'python3');
  assert.deepEqual(pyParams(calls[0].input), { pid: 4242, ref: [0, 2], role: 'entry', name: 'To', action: 'setValue', value: 'jev@example.com' });

  const mac = fakeExec([{ stdout: { ok: true, how: 'AXPress' } }]);
  assert.equal((await axAct({ snapshot: snapFor('macos-ax'), id: '#1', action: 'press', platform: 'darwin', exec: mac.exec })).how, 'AXPress');
  assert.equal(macParams(mac.calls[0].input).action, 'press');

  const win = fakeExec([{ stdout: { ok: true, how: 'Invoke' } }]);
  await axAct({ snapshot: snapFor('windows-uia'), id: 1, action: 'press', platform: 'win32', exec: win.exec });
  assert.deepEqual(winParams(win.calls[0].input).ref, [0, 1]);
});

test('axAct: clear errors, and nothing runs when the request is wrong', async () => {
  const { exec, calls } = fakeExec([{ stdout: { ok: true } }]);
  const snapshot = snapFor('linux-atspi');
  const act = (o) => axAct({ snapshot, platform: 'linux', exec, ...o });
  await assert.rejects(act({ id: 9, action: 'press' }), /No element #9 in this snapshot \(it has #1-#3\)/);
  await assert.rejects(act({ id: 1, action: 'click' }), /Unknown action "click"/);
  await assert.rejects(act({ id: 1, action: 'setValue', value: 'x' }), /#1 button "Send" cannot setValue \(it can: press\)/);
  await assert.rejects(act({ id: 2, action: 'setValue' }), /needs a value/);
  await assert.rejects(act({ id: 3, action: 'press' }), /disabled/);
  await assert.rejects(axAct({ snapshot: {}, id: 1, action: 'press', exec }), /needs a snapshot/);
  await assert.rejects(axAct({ snapshot, id: 1, action: 'press', platform: 'darwin', exec }), /taken through linux-atspi/);
  assert.equal(calls.length, 0);

  const stale = fakeExec([{ stdout: { error: 'stale', code: 'stale' } }]);
  await assert.rejects(axAct({ snapshot, id: 1, action: 'press', platform: 'linux', exec: stale.exec }), /#1 is no longer where the snapshot found it.*new snapshot/);
  const gone = fakeExec([{ stdout: { error: 'gone', code: 'gone' } }]);
  await assert.rejects(axAct({ snapshot, id: 1, action: 'press', platform: 'linux', exec: gone.exec }), /not running any more/);
  const refused = fakeExec([{ stdout: { ok: false, how: 'click' } }]);
  await assert.rejects(axAct({ snapshot, id: 1, action: 'press', platform: 'linux', exec: refused.exec }), /did not accept press/);
  const noAction = fakeExec([{ stdout: { error: 'no press action (it has: )', code: 'no-action' } }]);
  await assert.rejects(axAct({ snapshot, id: 1, action: 'press', platform: 'linux', exec: noAction.exec }), /#1: no press action/);
});

// ------------------------------------------------------------------ for the model

test('formatElements: compact lines in screenshot pixels', () => {
  const snapshot = {
    elements: [
      { id: 12, role: 'button', name: 'Search', x: 820, y: 440, w: 160, h: 48, actions: ['press'], enabled: true, focused: false },
      { id: 3, role: 'textfield', name: 'To', value: 'jev', x: 100, y: 100, w: 401, h: 31, actions: ['setValue'], enabled: true, focused: true },
      { id: 4, role: 'textfield', name: '', value: '', x: 0, y: 0, w: 10, h: 10, actions: ['setValue'], enabled: false, focused: false },
      { id: 5, role: 'text', name: 'x'.repeat(100), x: 0, y: 0, w: 10, h: 10, actions: [], enabled: true, focused: false },
      { id: 6, role: 'link', name: 'say "hi"', x: 0, y: 0, w: 10, h: 10, actions: ['press'], enabled: true, focused: false },
    ],
  };
  const half = (x, y) => ({ x: x / 2, y: y / 2 });
  const lines = formatElements(snapshot, { toImage: half }).split('\n');
  assert.equal(lines[0], '#12 button "Search" (450,232 80×24)');
  assert.equal(lines[1], '#3 textfield "To" = "jev" (150,58 201×16) focused');
  assert.equal(lines[2], '#4 textfield = "" (3,3 5×5) disabled');
  assert.equal(lines[3], `#5 text "${'x'.repeat(59)}…" (3,3 5×5)`);
  assert.equal(lines[4], '#6 link "say \\"hi\\"" (3,3 5×5)');
  assert.equal(formatElements(snapshot, { toImage: (x, y) => [x, y], at: 'topleft' }).split('\n')[0], '#12 button "Search" (820,440 160×48)');
  assert.equal(formatElements(null, {}), '');
});
