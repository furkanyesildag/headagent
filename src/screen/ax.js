// The accessibility tree of an app, so the screen agent can (a) aim at elements by name instead of
// guessing pixels, and (b) act in background mode: press, focus and set text inside an app through
// its accessibility API, without moving the pointer and without the app being in front.
//
//   macOS    JavaScript for Automation (osascript) → System Events UI elements   needs Accessibility
//   Windows  PowerShell → UI Automation (UIAutomationClient), DPI-aware like drivers.js, no install
//   Linux    python3 + gi → AT-SPI                                                python3-gi, gir1.2-atspi-2.0
//
// One script a call. plan*() builds it and parse*() reads its JSON, both pure, so the tests cover
// every OS without a desktop. The scripts are tolerant: an element that fails to read is skipped, a
// time budget and depth / count caps keep a huge tree (a browser page) from hanging, and stdout
// carries JSON only (diagnostics go to stderr).

import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { execTool, hasBin } from './drivers.js';

export const AX_ROLES = ['button', 'link', 'textfield', 'checkbox', 'radio', 'menuitem', 'tab', 'listitem', 'combobox', 'slider', 'text', 'image', 'other'];
export const AX_ACTIONS = ['press', 'focus', 'setValue'];
const INTERACTIVE = new Set(AX_ROLES.slice(0, 10));
const VALUE_ROLES = new Set(['textfield', 'combobox', 'slider']);
const BACKENDS = { darwin: 'macos-ax', win32: 'windows-uia', linux: 'linux-atspi' };

// Caps for the scripts: the walk stops at whichever comes first.
export const AX_LIMITS = { budgetMs: 3000, maxDepth: 40, maxVisit: 6000, maxEmit: 1500 };

const MAC_FIX = 'System Settings → Privacy & Security → Accessibility: allow the terminal (or app) that runs headagent (it reads and presses UI elements through System Events)';
const WIN_FIX = 'PowerShell ships with Windows; make sure powershell.exe is on PATH. Apps running as administrator cannot be read from a headagent that is not.';
const LINUX_FIX = 'sudo apt install python3-gi gir1.2-atspi-2.0 (Fedora: sudo dnf install python3-gobject at-spi2-core · Arch: sudo pacman -S python-gobject at-spi2-core). '
  + 'Apps must expose accessibility: on GNOME run `gsettings set org.gnome.desktop.interface toolkit-accessibility true` and restart the app; start Chrome / Electron apps with --force-renderer-accessibility.';
const FIX = { 'macos-ax': MAC_FIX, 'windows-uia': WIN_FIX, 'linux-atspi': LINUX_FIX };

// Where distributions put GObject typelibs; AT-SPI from python needs Atspi-2.0.typelib.
const TYPELIB_DIRS = ['/usr/lib/x86_64-linux-gnu/girepository-1.0', '/usr/lib/aarch64-linux-gnu/girepository-1.0', '/usr/lib/arm-linux-gnueabihf/girepository-1.0',
  '/usr/lib64/girepository-1.0', '/usr/lib/girepository-1.0', '/usr/local/lib/girepository-1.0', '/run/current-system/sw/lib/girepository-1.0'];

/** Can this machine read the accessibility tree? Checks the tools only; permissions show up on the first snapshot. */
export function axSupport({ platform = process.platform, env = process.env, has, exists = existsSync } = {}) {
  const have = has || ((b) => hasBin(b, env, platform));
  const backend = BACKENDS[platform] || 'none';
  if (backend === 'macos-ax') {
    const missing = have('osascript') ? [] : ['osascript'];
    return { ok: !missing.length, backend, missing, fix: MAC_FIX };
  }
  if (backend === 'windows-uia') {
    const missing = have('powershell') ? [] : ['powershell'];
    return { ok: !missing.length, backend, missing, fix: WIN_FIX };
  }
  if (backend === 'linux-atspi') {
    const missing = [];
    if (!have('python3')) missing.push('python3');
    const dirs = [...(env.GI_TYPELIB_PATH || '').split(delimiter).filter(Boolean), ...TYPELIB_DIRS];
    if (!dirs.some((d) => exists(join(d, 'Atspi-2.0.typelib')))) missing.push('AT-SPI for python (gir1.2-atspi-2.0)');
    // AT-SPI works on Wayland too, but apps there do not know where their windows are on screen.
    const wayland = env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === 'wayland';
    return { ok: !missing.length, backend, missing, fix: LINUX_FIX + (wayland ? ' On Wayland, element positions can be window-relative: act by element (background) rather than by its coordinates.' : '') };
  }
  return { ok: false, backend: 'none', missing: ['an accessibility API'], fix: `No accessibility backend for ${platform} (macOS, Windows and Linux are supported).` };
}

/** The `app` option → { pid, name }: a pid (number or digits), else a name / bundle id; nothing = the frontmost app. */
export function axTarget(app) {
  if (app == null || String(app).trim() === '') return { pid: null, name: null };
  if (typeof app === 'number' || /^\d+$/.test(String(app).trim())) return { pid: Number(app), name: null };
  return { pid: null, name: String(app).trim() };
}

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
// JSON is JavaScript, except U+2028/2029 inside strings for older engines (JavaScriptCore in osascript).
const jsLiteral = (v) => JSON.stringify(v).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

// ------------------------------------------------------------------ macOS (JXA → System Events)

const MAC_COMMON = String.raw`
function g(f, d) { try { var v = f(); return (v === undefined || v === null) ? d : v; } catch (e) { return d; } }
function scalar(v) { return (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') ? v : null; }
function first() { for (var i = 0; i < arguments.length; i++) { var v = arguments[i]; if (typeof v === 'string' && v) return v; } return ''; }
function nameOf(k) { return first(g(function () { return k.name(); }, ''), g(function () { return k.title(); }, ''), g(function () { return k.description(); }, '')); }
function denied(e) { return /assistive|not allowed|-1719|-25211|-10827/i.test(String(e)); }
var se = Application('System Events');`;

const MAC_SNAPSHOT = String.raw`
var TEXTISH = ['AXTextField', 'AXTextArea', 'AXComboBox', 'AXSearchField', 'AXSlider'];
// Leaves for our purpose: what is inside them repeats their label.
var NODESC = ['AXButton', 'AXCheckBox', 'AXRadioButton', 'AXTextField', 'AXTextArea', 'AXStaticText', 'AXImage', 'AXSlider', 'AXLink', 'AXMenuButton', 'AXPopUpButton', 'AXScrollBar', 'AXValueIndicator', 'AXIncrementor', 'AXDisclosureTriangle'];
var t0 = Date.now(), visited = 0, trunc = false, out = [], wins = [];
function over() { if (visited >= P.maxVisit || Date.now() - t0 > P.budgetMs) { trunc = true; return true; } return false; }
function pick(arr, i, k, prop) { return arr ? arr[i] : g(function () { return k[prop](); }, null); }
function walk(el, path, depth, wi) {
  if (over()) return;
  var ks = el.uiElements;
  // One Apple event per property for all children at once; when one child spoils the batch, ask each.
  var roles = g(function () { return ks.role(); }, null);
  if (!roles || !roles.length) return;
  var n = roles.length;
  function col(prop) { var a = g(function () { return ks[prop](); }, null); return (a && a.length === n) ? a : null; }
  var subs = col('subrole'), names = col('name'), titles = col('title'), descs = col('description'), vals = col('value');
  var poss = col('position'), sizes = col('size'), ens = col('enabled'), focs = col('focused');
  var acts = g(function () { var a = ks.actions.name(); return a.length === n ? a : null; }, null);
  for (var i = 0; i < n; i++) {
    if (over()) return;
    visited++;
    var k = ks[i];
    var role = roles[i] || '';
    var sub = pick(subs, i, k, 'subrole') || '';
    var name = first(pick(names, i, k, 'name'), pick(titles, i, k, 'title'), pick(descs, i, k, 'description'));
    var v = scalar(pick(vals, i, k, 'value'));
    var pos = pick(poss, i, k, 'position'), sz = pick(sizes, i, k, 'size');
    var a = acts ? acts[i] : g(function () { return k.actions.name(); }, []);
    var textish = TEXTISH.indexOf(role) >= 0;
    var settable = textish && g(function () { return k.attributes.byName('AXValue').settable(); }, false);
    var focusable = textish && g(function () { return k.attributes.byName('AXFocused').settable(); }, false);
    var p = path.concat([i]);
    if (pos && sz && out.length < P.maxEmit && (name || v !== null || (a && a.length) || settable)) {
      out.push({ role: role, sub: sub, name: name, value: (v === null || sub === 'AXSecureTextField') ? null : String(v).slice(0, 200),
        rect: [pos[0], pos[1], sz[0], sz[1]], acts: a || [], settable: !!settable, focusable: !!focusable,
        enabled: pick(ens, i, k, 'enabled') !== false, focused: pick(focs, i, k, 'focused') === true, win: wi, ref: p });
    }
    if (depth < P.maxDepth && NODESC.indexOf(role) < 0) walk(k, p, depth + 1, wi);
  }
}
function findProcess() {
  var procs = se.processes;
  var names = procs.name();
  var pids = g(function () { return procs.unixId(); }, []), bids = g(function () { return procs.bundleIdentifier(); }, []);
  var front = g(function () { return procs.frontmost(); }, []), bg = g(function () { return procs.backgroundOnly(); }, []);
  var m = [], i;
  if (P.pid) { for (i = 0; i < pids.length; i++) if (pids[i] === P.pid) m.push(i); }
  else if (P.name) {
    var t = P.name.toLowerCase();
    for (i = 0; i < names.length; i++) if (String(names[i]).toLowerCase() === t || String(bids[i] || '').toLowerCase() === t) m.push(i);
    if (!m.length) for (i = 0; i < names.length; i++) if (!bg[i] && String(names[i]).toLowerCase().indexOf(t) >= 0) m.push(i);
  } else { for (i = 0; i < front.length; i++) if (front[i]) m.push(i); }
  m.sort(function (x, y) { return (front[y] ? 1 : 0) - (front[x] ? 1 : 0); });
  var apps = []; for (i = 0; i < names.length; i++) if (!bg[i]) apps.push(names[i]);
  return m.length ? { i: m[0], name: names[m[0]], pid: pids[m[0]] } : { apps: apps };
}
function main() {
  var f;
  try { f = findProcess(); } catch (e) { return { error: String(e), code: denied(e) ? 'permission' : 'error' }; }
  if (f.i === undefined) return { error: 'no matching app', code: P.pid || P.name ? 'not-found' : 'no-front', apps: f.apps };
  var p = se.processes[f.i];
  // Reading windows is where a missing Accessibility permission shows.
  var nw;
  try { nw = Math.min(p.windows.length, 6); } catch (e) { if (denied(e)) return { error: String(e), code: 'permission' }; nw = 0; }
  var wpos = g(function () { return p.windows.position(); }, []), wsz = g(function () { return p.windows.size(); }, []);
  for (var w = 0; w < nw; w++) {
    wins.push(wpos[w] && wsz[w] ? [wpos[w][0], wpos[w][1], wsz[w][0], wsz[w][1]] : [0, 0, 0, 0]);
    walk(p.windows[w], [w], 1, w);
    if (trunc) break;
  }
  return { app: { name: f.name, pid: f.pid }, windows: wins, elements: out, truncated: trunc, visited: visited };
}
var R; try { R = main(); } catch (e) { R = { error: String(e), code: denied(e) ? 'permission' : 'error' }; }
JSON.stringify(R);`;

const MAC_ACT = String.raw`
var PRESS = ['AXPress', 'AXConfirm', 'AXPick', 'AXOpen', 'AXShowMenu'];
function main() {
  var p = se.processes.whose({ unixId: P.pid })[0];
  if (!g(function () { return p.name(); }, null)) return { error: 'gone', code: 'gone' };
  var el = p.windows[P.ref[0]];
  for (var k = 1; k < P.ref.length; k++) el = el.uiElements[P.ref[k]];
  var role = g(function () { return el.role(); }, null), nm = nameOf(el);
  if (role !== P.role || (P.name && nm && nm !== P.name)) return { error: 'stale', code: 'stale' };
  if (P.action === 'press') {
    var names = g(function () { return el.actions.name(); }, []);
    for (var i = 0; i < PRESS.length; i++) if (names.indexOf(PRESS[i]) >= 0) { el.actions.byName(PRESS[i]).perform(); return { ok: true, how: PRESS[i] }; }
    return { error: 'no press action (it has: ' + names.join(', ') + ')', code: 'no-action' };
  }
  if (P.action === 'focus') {
    try { el.focused = true; return { ok: true, how: 'AXFocused' }; } catch (e) {
      try { el.actions.byName('AXRaise').perform(); return { ok: true, how: 'AXRaise' }; } catch (e2) { return { error: String(e), code: 'failed' }; }
    }
  }
  if (P.action === 'setValue') { el.value = P.value; return { ok: true, how: 'AXValue' }; }
  return { error: 'unknown action', code: 'no-action' };
}
var R; try { R = main(); } catch (e) { R = { error: String(e), code: denied(e) ? 'permission' : 'failed' }; }
JSON.stringify(R);`;

const macStep = (params, body, what) => ({
  cmd: 'osascript', args: ['-l', 'JavaScript', '-'], input: `var P = ${jsLiteral(params)};\n${MAC_COMMON}\n${body}\n`, what, timeoutMs: (params.budgetMs || 0) + 20_000,
});

export function planMacSnapshot({ app, budgetMs = AX_LIMITS.budgetMs } = {}) {
  return macStep({ ...axTarget(app), ...AX_LIMITS, budgetMs }, MAC_SNAPSHOT, 'osascript (System Events)');
}

export function planMacAct({ pid, ref, role, name, action, value }) {
  return macStep({ pid, ref, role, name, action, value }, MAC_ACT, 'osascript (System Events)');
}

// ------------------------------------------------------------------ Windows (PowerShell → UI Automation)

const WIN_COMMON = String.raw`[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class HAX {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
}
'@
[void][HAX]::SetProcessDPIAware()
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$A = [System.Windows.Automation.AutomationElement]
function Emit($o) { [Console]::Out.Write((ConvertTo-Json -InputObject $o -Depth 6 -Compress)) }
function Windows-Of($procId) {
  $cond = New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, [int]$procId)
  return @($A::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $cond))
}
$fg = [HAX]::GetForegroundWindow()
[uint32]$fgPid = 0
[void][HAX]::GetWindowThreadProcessId($fg, [ref]$fgPid)`;

const WIN_SNAPSHOT = String.raw`
function Find-Target {
  if ($P.pid) { $p = Get-Process -Id $P.pid -ErrorAction SilentlyContinue; if (-not $p) { return $null }; return @{ pid = [int]$p.Id; name = $p.ProcessName } }
  if (-not $P.name) { $p = Get-Process -Id $fgPid -ErrorAction SilentlyContinue; if (-not $p) { return $null }; return @{ pid = [int]$fgPid; name = $p.ProcessName } }
  $procs = @(Get-Process | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero })
  $t = $P.name.ToLower() -replace '\.exe$', ''
  $m = @($procs | Where-Object { $_.ProcessName.ToLower() -eq $t })
  if (-not $m.Count) { $m = @($procs | Where-Object { $_.ProcessName.ToLower().Contains($t) -or ($_.MainWindowTitle -and $_.MainWindowTitle.ToLower().Contains($t)) }) }
  if (-not $m.Count) { return $null }
  $front = @($m | Where-Object { $_.Id -eq $fgPid })
  $p = if ($front.Count) { $front[0] } else { $m[0] }
  return @{ pid = [int]$p.Id; name = $p.ProcessName }
}
$pName = $A::NameProperty; $pType = $A::ControlTypeProperty; $pRect = $A::BoundingRectangleProperty; $pEnabled = $A::IsEnabledProperty
$pFocus = $A::HasKeyboardFocusProperty; $pFocusable = $A::IsKeyboardFocusableProperty; $pOff = $A::IsOffscreenProperty; $pSecret = $A::IsPasswordProperty
$pRid = $A::RuntimeIdProperty; $pInvoke = $A::IsInvokePatternAvailableProperty; $pValue = $A::IsValuePatternAvailableProperty
$pToggle = $A::IsTogglePatternAvailableProperty; $pSelect = $A::IsSelectionItemPatternAvailableProperty; $pExpand = $A::IsExpandCollapsePatternAvailableProperty
$pVal = [System.Windows.Automation.ValuePattern]::ValueProperty; $pRO = [System.Windows.Automation.ValuePattern]::IsReadOnlyProperty
# One cross-process round trip per element: every property we read comes with it.
$cr = New-Object System.Windows.Automation.CacheRequest
foreach ($p in @($pName, $pType, $pRect, $pEnabled, $pFocus, $pFocusable, $pOff, $pSecret, $pRid, $pInvoke, $pValue, $pToggle, $pSelect, $pExpand, $pVal, $pRO)) { $cr.Add($p) }
$cr.TreeFilter = [System.Windows.Automation.Automation]::ControlViewCondition
$W = [System.Windows.Automation.TreeWalker]::ControlViewWalker
function C($e, $p) { try { $v = $e.GetCachedPropertyValue($p); if ([object]::ReferenceEquals($v, $A::NotSupported)) { return $null }; return $v } catch { return $null } }
$NODESC = @('Button', 'CheckBox', 'RadioButton', 'Edit', 'Hyperlink', 'Text', 'Image', 'Slider', 'ProgressBar', 'Thumb', 'Separator')
$S = @{ visited = 0; n = 0; trunc = $false; wi = 0 }
$els = New-Object System.Collections.ArrayList
$wins = New-Object System.Collections.ArrayList
$sw = [Diagnostics.Stopwatch]::StartNew()
function Visit($e) {
  $ct = C $e $pType
  $type = if ($ct) { $ct.ProgrammaticName -replace '^ControlType\.', '' } else { 'Custom' }
  if ($type -eq 'ScrollBar' -or (C $e $pOff)) { return $false }
  $r = C $e $pRect
  $name = [string](C $e $pName)
  $acts = @()
  if (C $e $pInvoke) { $acts += 'invoke' }
  if (C $e $pToggle) { $acts += 'toggle' }
  if (C $e $pSelect) { $acts += 'select' }
  if (C $e $pExpand) { $acts += 'expand' }
  $hasVal = [bool](C $e $pValue)
  $secret = [bool](C $e $pSecret)
  $focusable = [bool](C $e $pFocusable)
  $val = $null
  if ($hasVal -and -not $secret) { $v = C $e $pVal; if ($v -is [string]) { $val = if ($v.Length -gt 200) { $v.Substring(0, 200) } else { $v } } }
  if (($name -or $acts.Count -or $hasVal -or $focusable) -and $r -and -not $r.IsEmpty -and $S.n -lt $P.maxEmit) {
    $rid = C $e $pRid
    [void]$els.Add(@{ role = $type; name = $name; value = $val; rect = @([math]::Round($r.X), [math]::Round($r.Y), [math]::Round($r.Width), [math]::Round($r.Height));
      acts = $acts; settable = ($hasVal -and (C $e $pRO) -eq $false); enabled = [bool](C $e $pEnabled); focused = [bool](C $e $pFocus);
      focusable = $focusable; secret = $secret; win = $S.wi; ref = (@($rid) -join '.') })
    $S.n++
  }
  return -not ($NODESC -contains $type)
}
function Walk($e, $d) {
  $c = $null
  try { $c = $W.GetFirstChild($e, $cr) } catch { return }
  while ($c -ne $null) {
    if ($S.visited -ge $P.maxVisit -or $sw.ElapsedMilliseconds -gt $P.budgetMs) { $S.trunc = $true; return }
    $S.visited++
    $down = $false
    try { $down = Visit $c } catch { }
    if ($down -and $d -lt $P.maxDepth) { Walk $c ($d + 1) }
    try { $c = $W.GetNextSibling($c, $cr) } catch { $c = $null }
  }
}
try {
  $tg = Find-Target
  if (-not $tg) {
    $apps = @(Get-Process | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } | ForEach-Object { $_.ProcessName } | Sort-Object -Unique)
    Emit @{ error = 'no matching app'; code = $(if ($P.pid -or $P.name) { 'not-found' } else { 'no-front' }); apps = $apps }
  } else {
    $list = @(Windows-Of $tg.pid | Sort-Object { if ($_.Current.NativeWindowHandle -eq $fg.ToInt64()) { 0 } else { 1 } } | Select-Object -First 6)
    foreach ($w in $list) {
      $root = $null
      try { $root = $w.GetUpdatedCache($cr) } catch { }
      $r = if ($root) { C $root $pRect } else { $null }
      if ($r -and -not $r.IsEmpty) { [void]$wins.Add(@([math]::Round($r.X), [math]::Round($r.Y), [math]::Round($r.Width), [math]::Round($r.Height))) } else { [void]$wins.Add(@(0, 0, 0, 0)) }
      if ($root) { Walk $root 1 }
      $S.wi++
      if ($S.trunc) { break }
    }
    Emit @{ app = @{ name = $tg.name; pid = $tg.pid }; windows = $wins; elements = $els; truncated = $S.trunc; visited = $S.visited }
  }
} catch { Emit @{ error = $_.Exception.Message; code = 'error' } }`;

const WIN_ACT = String.raw`
function Pat($e, $pat) { $o = $null; if ($e.TryGetCurrentPattern($pat, [ref]$o)) { return $o }; return $null }
try {
  $rid = [int[]]@($P.ref -split '\.' | ForEach-Object { [int]$_ })
  $cond = New-Object System.Windows.Automation.PropertyCondition($A::RuntimeIdProperty, $rid)
  $wins = @(Windows-Of $P.pid)
  $el = $null
  foreach ($w in $wins) { try { $el = $w.FindFirst([System.Windows.Automation.TreeScope]::Subtree, $cond) } catch { }; if ($el) { break } }
  if (-not $wins.Count) { Emit @{ error = 'gone'; code = 'gone' } }
  elseif (-not $el) { Emit @{ error = 'stale'; code = 'stale' } }
  else {
    $how = $null
    switch ($P.action) {
      'press' {
        if ($p = Pat $el ([System.Windows.Automation.InvokePattern]::Pattern)) { $p.Invoke(); $how = 'Invoke' }
        elseif ($p = Pat $el ([System.Windows.Automation.TogglePattern]::Pattern)) { $p.Toggle(); $how = 'Toggle' }
        elseif ($p = Pat $el ([System.Windows.Automation.SelectionItemPattern]::Pattern)) { $p.Select(); $how = 'Select' }
        elseif ($p = Pat $el ([System.Windows.Automation.ExpandCollapsePattern]::Pattern)) {
          if ($p.Current.ExpandCollapseState -eq [System.Windows.Automation.ExpandCollapseState]::Collapsed) { $p.Expand(); $how = 'Expand' } else { $p.Collapse(); $how = 'Collapse' }
        }
      }
      'focus' { $el.SetFocus(); $how = 'SetFocus' }
      'setValue' { if ($p = Pat $el ([System.Windows.Automation.ValuePattern]::Pattern)) { $p.SetValue([string]$P.value); $how = 'SetValue' } }
    }
    if ($how) { Emit @{ ok = $true; how = $how } } else { Emit @{ error = 'the element has no pattern for ' + $P.action; code = 'no-action' } }
  }
} catch { Emit @{ error = $_.Exception.Message; code = 'failed' } }`;

/**
 * PowerShell reads `-Command -` line by line, and multi-line blocks on stdin are fragile there; so
 * stdin is one line that decodes the whole script and runs it, parsed as a unit.
 */
export function winStep(params, body, what) {
  const script = `$ErrorActionPreference = 'Stop'\n$P = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(JSON.stringify(params))}')))\n${WIN_COMMON}\n${body}\n`;
  return {
    cmd: 'powershell',
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'],
    input: `iex ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(script)}')))\n`,
    script, // what runs, for tests and logs
    what,
    timeoutMs: (params.budgetMs || 0) + 30_000,
  };
}

export function planWinSnapshot({ app, budgetMs = AX_LIMITS.budgetMs } = {}) {
  return winStep({ ...axTarget(app), ...AX_LIMITS, budgetMs }, WIN_SNAPSHOT, 'PowerShell (UI Automation)');
}

export function planWinAct({ pid, ref, role, name, action, value }) {
  return winStep({ pid, ref, role, name, action, value }, WIN_ACT, 'PowerShell (UI Automation)');
}

// ------------------------------------------------------------------ Linux (python3 → AT-SPI)

const PY_COMMON = String.raw`
import sys
def out(o):
    sys.stdout.write(json.dumps(o))
    sys.stdout.flush()
    sys.exit(0)
try:
    import gi
    gi.require_version('Atspi', '2.0')
    from gi.repository import Atspi
except Exception as e:
    out({'error': 'python3 cannot load AT-SPI (%s)' % e, 'code': 'no-atspi'})
S = Atspi.StateType
# Desktop furniture: never "the frontmost app" (gnome-shell always has an active window).
SHELLS = ('gnome-shell', 'mutter-x11-frames', 'plasmashell', 'kwin_x11', 'xfce4-panel', 'xfdesktop', 'cinnamon', 'budgie-panel', 'mate-panel', 'lxpanel', 'ibus-x11', 'ibus-extension-gtk3')
PRESS = ['click', 'press', 'activate', 'toggle', 'jump', 'open', 'select', 'invoke']
def safe(f, d=None):
    try:
        v = f()
    except Exception:
        return d
    return d if v is None else v
def child(o, i):
    return safe(lambda: o.get_child_at_index(i))
def nkids(o):
    return safe(o.get_child_count, 0)
def states(o):
    return safe(o.get_state_set)
def has(ss, st):
    return bool(ss) and ss.contains(st)
def role(o):
    return safe(o.get_role_name, '')
def name(o):
    return safe(o.get_name, '') or ''
CT = [Atspi.CoordType.SCREEN]
def rect(o):
    e = safe(lambda: Atspi.Component.get_extents(o, CT[0]))
    return [e.x, e.y, e.width, e.height] if e is not None else None
def action_names(o):
    if safe(o.get_action_iface) is None:
        return []
    n = min(safe(lambda: Atspi.Action.get_n_actions(o), 0), 12)
    return [(safe(lambda: Atspi.Action.get_action_name(o, i), '') or '').lower() for i in range(n)]
def comm(pid):
    try:
        with open('/proc/%d/comm' % pid) as f:
            return f.read().strip()
    except Exception:
        return ''
def apps():
    d = Atspi.get_desktop(0)
    r = []
    for i in range(nkids(d)):
        a = child(d, i)
        if a is None:
            continue
        pid = safe(a.get_process_id, 0)
        r.append({'o': a, 'name': name(a), 'pid': pid, 'comm': comm(pid) if pid else ''})
    return r
def windows(a):
    r = []
    for i in range(min(nkids(a['o']), 50)):
        w = child(a['o'], i)
        ss = states(w) if w is not None else None
        if ss is not None:
            r.append({'o': w, 'i': i, 'active': has(ss, S.ACTIVE), 'showing': has(ss, S.SHOWING) and not has(ss, S.ICONIFIED)})
    return r`;

const PY_SNAPSHOT = String.raw`
import time
t0 = time.time()
budget = P['budgetMs'] / 1000.0
# Leaves for our purpose: what is inside them repeats their label.
NODESC = set(['push button', 'toggle button', 'check box', 'radio button', 'entry', 'password text', 'spin button', 'slider', 'label', 'static', 'link', 'image', 'icon', 'scroll bar', 'separator', 'progress bar'])
SKIP = set(['scroll bar', 'separator'])
def find_app(al):
    shell = lambda a: a['name'] in SHELLS or a['comm'] in SHELLS
    if P.get('pid'):
        m = [a for a in al if a['pid'] == P['pid']]
    elif P.get('name'):
        t = P['name'].lower()
        m = [a for a in al if t in (a['name'].lower(), a['comm'].lower())]
        if not m:
            m = [a for a in al if not shell(a) and (t in a['name'].lower() or t in a['comm'].lower())]
    else:
        m = [a for a in al if not shell(a) and any(w['active'] for w in windows(a))]
    def score(a):
        ws = windows(a)
        return (any(w['active'] for w in ws), sum(1 for w in ws if w['showing']))
    m.sort(key=score, reverse=True)
    return m[0] if m else None
def read(o, r, ss, path, wi):
    nm = name(o)
    acts = action_names(o)
    editable = has(ss, S.EDITABLE) and safe(o.get_editable_text_iface) is not None
    ranged = r in ('slider', 'spin button') and safe(o.get_value_iface) is not None
    focusable = has(ss, S.FOCUSABLE)
    if not (nm or acts or editable or focusable):
        return None
    b = rect(o)
    if b is None:
        return None
    v = None
    if r != 'password text':
        if editable:
            n = safe(lambda: Atspi.Text.get_character_count(o), 0)
            v = safe(lambda: Atspi.Text.get_text(o, 0, min(n, 200)), '')
        elif ranged:
            v = safe(lambda: Atspi.Value.get_current_value(o))
    return {'role': r, 'name': nm, 'value': v, 'rect': b, 'acts': acts, 'settable': editable or ranged,
            'enabled': has(ss, S.ENABLED) or has(ss, S.SENSITIVE), 'focused': has(ss, S.FOCUSED), 'focusable': focusable, 'win': wi, 'ref': path}
al = apps()
app = find_app(al)
if app is None:
    names = sorted(set(a['name'] for a in al if a['name'] and a['name'] not in SHELLS and any(w['showing'] for w in windows(a))))
    out({'error': 'no matching app', 'code': 'not-found' if (P.get('pid') or P.get('name')) else 'no-front', 'apps': names})
tk = ('%s %s' % (safe(app['o'].get_toolkit_name, ''), safe(app['o'].get_toolkit_version, ''))).strip()
# GTK 4 gets screen positions wrong (it does not know where its window is) but window-relative ones
# right; the caller places the window (placeGtk4Windows).
if tk.lower().startswith('gtk 4'):
    CT[0] = Atspi.CoordType.WINDOW
ws = [w for w in windows(app) if w['showing']]
ws.sort(key=lambda w: not w['active'])
els, wins, visited, trunc = [], [], 0, False
for wi, w in enumerate(ws[:6]):
    wins.append(rect(w['o']) or [0, 0, 0, 0])
    stack = [(w['o'], [w['i']], 0)]
    while stack:
        if visited >= P['maxVisit'] or time.time() - t0 > budget:
            trunc = True
            break
        o, path, d = stack.pop()
        visited += 1
        ss = states(o)
        r = role(o)
        if d > 0:
            # Hidden: so is everything inside it.
            if r in SKIP or not (has(ss, S.SHOWING) and has(ss, S.VISIBLE)):
                continue
            if len(els) < P['maxEmit']:
                rec = read(o, r, ss, path, wi)
                if rec:
                    els.append(rec)
        if d < P['maxDepth'] and r not in NODESC:
            for i in range(min(nkids(o), 400) - 1, -1, -1):
                c = child(o, i)
                if c is not None:
                    stack.append((c, path + [i], d + 1))
    if trunc:
        break
out({'app': {'name': app['name'] or app['comm'], 'pid': app['pid']}, 'toolkit': tk, 'windows': wins, 'elements': els, 'truncated': trunc, 'visited': visited})`;

const PY_ACT = String.raw`
cands = [a for a in apps() if a['pid'] == P['pid']]
if not cands:
    out({'error': 'gone', 'code': 'gone'})
o = None
for a in cands:
    x = a['o']
    for i in P['ref']:
        x = child(x, i) if x is not None else None
    if x is not None and role(x) == P['role'] and (not P.get('name') or not name(x) or name(x) == P['name']):
        o = x
        break
if o is None:
    out({'error': 'stale', 'code': 'stale'})
act = P['action']
try:
    if act == 'press':
        names = action_names(o)
        for want in PRESS:
            if want in names:
                out({'ok': bool(Atspi.Action.do_action(o, names.index(want))), 'how': want})
        out({'error': 'no press action (it has: %s)' % ', '.join(names), 'code': 'no-action'})
    elif act == 'focus':
        out({'ok': bool(Atspi.Component.grab_focus(o)), 'how': 'grab_focus'})
    elif act == 'setValue':
        if safe(o.get_editable_text_iface) is not None:
            out({'ok': bool(Atspi.EditableText.set_text_contents(o, P['value'])), 'how': 'set_text_contents'})
        if safe(o.get_value_iface) is not None:
            out({'ok': bool(Atspi.Value.set_current_value(o, float(P['value']))), 'how': 'set_current_value'})
        out({'error': 'not editable', 'code': 'no-action'})
    out({'error': 'unknown action', 'code': 'no-action'})
except Exception as e:
    out({'error': str(e), 'code': 'failed'})`;

const pyStep = (params, body, what) => ({
  cmd: 'python3',
  args: ['-W', 'ignore', '-'],
  input: `import base64, json\nP = json.loads(base64.b64decode('${b64(JSON.stringify(params))}').decode('utf-8'))\n${PY_COMMON}\n${body}\n`,
  what,
  timeoutMs: (params.budgetMs || 0) + 20_000,
});

export function planLinuxSnapshot({ app, budgetMs = AX_LIMITS.budgetMs } = {}) {
  return pyStep({ ...axTarget(app), ...AX_LIMITS, budgetMs }, PY_SNAPSHOT, 'python3 (AT-SPI)');
}

export function planLinuxAct({ pid, ref, role, name, action, value }) {
  return pyStep({ pid, ref, role, name, action, value }, PY_ACT, 'python3 (AT-SPI)');
}

// ------------------------------------------------------------------ normalizing what the scripts saw

const MAC_ROLES = {
  AXButton: 'button', AXMenuButton: 'button', AXDisclosureTriangle: 'button', AXColorWell: 'button', AXLink: 'link',
  AXTextField: 'textfield', AXTextArea: 'textfield', AXComboBox: 'combobox', AXPopUpButton: 'combobox', AXCheckBox: 'checkbox', AXRadioButton: 'radio',
  AXMenuItem: 'menuitem', AXMenuBarItem: 'menuitem', AXTab: 'tab', AXRow: 'listitem', AXSlider: 'slider', AXIncrementor: 'slider',
  AXStaticText: 'text', AXHeading: 'text', AXImage: 'image',
};
const MAC_SUBROLES = { AXTabButton: 'tab', AXSwitch: 'checkbox', AXToggle: 'checkbox', AXSearchField: 'textfield', AXSecureTextField: 'textfield', AXOutlineRow: 'listitem', AXTableRow: 'listitem' };
const MAC_PRESS = new Set(['AXPress', 'AXConfirm', 'AXPick', 'AXOpen', 'AXShowMenu']);

const WIN_ROLES = {
  Button: 'button', SplitButton: 'button', Hyperlink: 'link', Edit: 'textfield', CheckBox: 'checkbox', RadioButton: 'radio', MenuItem: 'menuitem',
  TabItem: 'tab', ListItem: 'listitem', TreeItem: 'listitem', DataItem: 'listitem', ComboBox: 'combobox', Slider: 'slider', Spinner: 'slider', Text: 'text', Image: 'image',
};
const WIN_PRESS = new Set(['invoke', 'toggle', 'select', 'expand']);

const LINUX_ROLES = {
  'push button': 'button', 'toggle button': 'button', button: 'button', 'push button menu': 'button', link: 'link',
  entry: 'textfield', 'password text': 'textfield', 'spin button': 'textfield', editbar: 'textfield', 'search box': 'textfield',
  'check box': 'checkbox', switch: 'checkbox', 'radio button': 'radio',
  'menu item': 'menuitem', 'check menu item': 'menuitem', 'radio menu item': 'menuitem', menu: 'menuitem', 'tearoff menu item': 'menuitem',
  'page tab': 'tab', 'list item': 'listitem', 'tree item': 'listitem', 'table cell': 'listitem', 'combo box': 'combobox', slider: 'slider',
  label: 'text', static: 'text', heading: 'text', caption: 'text', 'text leaf': 'text',
  image: 'image', icon: 'image', 'image map': 'image',
};
const LINUX_PRESS = new Set(['click', 'press', 'activate', 'toggle', 'jump', 'open', 'select', 'invoke']);

const common = (r, press) => [
  ...(press ? ['press'] : []),
  ...(r.focusable || r.focused ? ['focus'] : []),
  ...(r.settable ? ['setValue'] : []),
];

// Each backend's raw element → { role, actions, secret, name?, value? } in our vocabulary.
const NORMALIZE = {
  'macos-ax': (r) => {
    const role = MAC_SUBROLES[r.sub] || MAC_ROLES[r.role] || 'other';
    // A static text's words are its value; a password field's value never leaves the script.
    const name = r.name || (role === 'text' ? r.value : '') || '';
    return { role, actions: common(r, (r.acts || []).some((a) => MAC_PRESS.has(a))), secret: r.sub === 'AXSecureTextField', name, value: role === 'text' ? null : r.value };
  },
  'windows-uia': (r) => {
    const role = WIN_ROLES[r.role] || (r.role === 'Document' && r.settable ? 'textfield' : 'other');
    return { role, actions: common(r, (r.acts || []).some((a) => WIN_PRESS.has(String(a).toLowerCase()))), secret: !!r.secret, name: r.name, value: r.value };
  },
  'linux-atspi': (r) => {
    const raw = String(r.role || '').toLowerCase();
    const role = raw === 'text' || raw === 'paragraph' ? (r.settable ? 'textfield' : 'text') : (LINUX_ROLES[raw] || 'other');
    return { role, actions: common(r, (r.acts || []).some((a) => LINUX_PRESS.has(String(a).toLowerCase()))), secret: raw === 'password text', name: r.name, value: r.value };
  },
};

const clean = (s, n = 200) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const overlaps = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
const inside = (e, x, y) => x >= e.x && x <= e.x + e.w && y >= e.y && y <= e.y + e.h;

/**
 * A script's raw JSON → the snapshot: roles in our vocabulary, hidden / zero-size / scrolled-away
 * elements dropped, labels that repeat their control dropped, capped at `max` (the focused element,
 * then the interactive ones, then text), numbered 1..n in tree order (labels next to their fields).
 */
export function buildSnapshot(raw, { backend, max = 150 } = {}) {
  const norm = NORMALIZE[backend];
  if (!norm) throw new Error(`Unknown accessibility backend "${backend}".`);
  const windows = Array.isArray(raw?.windows) ? raw.windows : [];
  const seen = new Set();
  const all = [];
  (Array.isArray(raw?.elements) ? raw.elements : []).forEach((r, order) => {
    if (!r || typeof r !== 'object') return;
    const rect = Array.isArray(r.rect) ? r.rect.map(Number) : [];
    if (rect.length !== 4 || !rect.every(Number.isFinite)) return;
    const [x, y, w, h] = rect.map(Math.round);
    // AT-SPI reports -2^31 for what is not laid out; anything that far away is not on a screen.
    if (w < 1 || h < 1 || Math.abs(x) > 100_000 || Math.abs(y) > 100_000) return;
    const win = windows[r.win];
    if (Array.isArray(win) && win[2] > 0 && win[3] > 0 && !overlaps([x, y, w, h], win)) return; // scrolled out of its window
    const n = norm(r);
    const name = clean(n.name);
    const value = n.secret || n.value == null || !VALUE_ROLES.has(n.role) ? undefined : clean(n.value);
    const interactive = INTERACTIVE.has(n.role) ? n.actions.length > 0 || !!name || !!r.focused : n.role === 'other' && n.actions.includes('press');
    if (!interactive && !((n.role === 'text' || n.role === 'image') && name)) return;
    const key = `${n.role}|${name}|${x},${y},${w},${h}`;
    if (seen.has(key)) return;
    seen.add(key);
    const el = { role: n.role, name, ...(value !== undefined ? { value } : {}), x, y, w, h, actions: n.actions, enabled: r.enabled !== false, focused: !!r.focused };
    all.push({ order, interactive, el, item: { ref: r.ref, role: r.role, name: r.name || '' } });
  });
  const controls = all.filter((e) => e.interactive && e.el.name);
  const kept = all.filter((e) => e.interactive || !controls.some((c) => c.el.name === e.el.name && inside(c.el, e.el.x + e.el.w / 2, e.el.y + e.el.h / 2)));
  // A file list or a long page can hold hundreds of rows: controls come before rows, rows before text.
  const rank = (e) => (e.el.focused ? 0 : !e.interactive ? 3 : e.el.role === 'listitem' ? 2 : 1);
  const picked = [...kept].sort((a, b) => rank(a) - rank(b) || a.order - b.order).slice(0, Math.max(0, max)).sort((a, b) => a.order - b.order);
  const elements = []; const items = {};
  picked.forEach((p, i) => { elements.push({ id: i + 1, ...p.el }); items[i + 1] = p.item; });
  const app = { name: String(raw?.app?.name || ''), pid: Number(raw?.app?.pid) || null };
  return { app, elements, ref: { backend, app, items }, truncated: !!raw?.truncated || kept.length > picked.length };
}

const parser = (backend) => (stdout, { max = 150 } = {}) => {
  const raw = parseJson(stdout);
  if (!raw) throw new Error('The accessibility script did not answer with JSON.');
  if (raw.error) throw scriptError(raw, backend);
  return buildSnapshot(raw, { backend, max });
};
export const parseMacSnapshot = parser('macos-ax');
export const parseWinSnapshot = parser('windows-uia');
export const parseLinuxSnapshot = parser('linux-atspi');

function parseJson(stdout) {
  const s = String(stdout || '');
  const i = s.indexOf('{');
  if (i < 0) return null;
  try { return JSON.parse(s.slice(i)); } catch { return null; }
}

function scriptError(data, backend, { app, id } = {}) {
  const fix = FIX[backend] || '';
  const apps = Array.isArray(data.apps) && data.apps.length ? ` Apps with windows: ${data.apps.slice(0, 20).join(', ')}.` : '';
  let msg;
  switch (data.code) {
    case 'permission': msg = `Not allowed to read other apps' UI (${data.error}). ${MAC_FIX}.`; break;
    case 'no-atspi': msg = `${data.error}. Fix: ${LINUX_FIX}`; break;
    case 'not-found': msg = `No running app matches ${app != null ? JSON.stringify(String(app)) : 'that'}.${apps}`; break;
    case 'no-front': msg = `No focused app found; name the app to read.${apps}`; break;
    case 'gone': msg = 'The app of that snapshot is not running any more.'; break;
    case 'stale': msg = `Element #${id} is no longer where the snapshot found it (the app changed): take a new snapshot.`; break;
    case 'no-action': msg = `Element #${id}: ${data.error}.`; break;
    default: msg = `${data.error || 'unknown error'}${fix && /denied|access|permission/i.test(data.error || '') ? ` ${fix}` : ''}`;
  }
  const e = new Error(msg);
  e.code = data.code;
  return e;
}

const PLAN = {
  'macos-ax': { snapshot: planMacSnapshot, act: planMacAct },
  'windows-uia': { snapshot: planWinSnapshot, act: planWinAct },
  'linux-atspi': { snapshot: planLinuxSnapshot, act: planLinuxAct },
};

async function runStep(step, { exec, signal, backend }) {
  if (signal?.aborted) throw new Error('Stopped.');
  let r;
  try { r = await exec(step.cmd, step.args, { input: step.input, timeoutMs: step.timeoutMs, signal }); } catch (e) { throw new Error(`${e.message} ${FIX[backend]}`); }
  if (signal?.aborted) throw new Error('Stopped.');
  const data = parseJson(r.stdout);
  if (data) return data;
  const err = String(r.stderr || '').trim();
  if (backend === 'macos-ax' && /assistive|not allowed|-1719|-25211/i.test(err)) throw scriptError({ code: 'permission', error: err.split('\n').pop() }, backend);
  throw new Error(`${step.what} failed${err ? `: ${err.split('\n').slice(-3).join(' ')}` : ` (exit code ${r.code})`}`);
}

/**
 * GTK 4 apps are read with window-relative positions (their screen positions are wrong). On X11 the
 * window's place is known to xdotool: find the app's X window of the same size and shift by it.
 * Returns 'screen' when positions are screen coordinates (now), 'window' when they could not be placed.
 */
export async function placeGtk4Windows(raw, { exec = execTool, env = process.env } = {}) {
  if (!/^gtk\s*4/i.test(String(raw?.toolkit || ''))) return 'screen';
  if (!env.DISPLAY || env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === 'wayland' || !raw?.app?.pid) return 'window';
  try {
    const ids = String((await exec('xdotool', ['search', '--pid', String(raw.app.pid)])).stdout).split(/\s+/).filter(Boolean).slice(0, 12);
    const geos = [];
    for (const id of ids) {
      const out = String((await exec('xdotool', ['getwindowgeometry', '--shell', id])).stdout);
      const v = (k) => Number(out.match(new RegExp(`^${k}=(-?\\d+)`, 'm'))?.[1]);
      if (v('WIDTH') > 1 && v('HEIGHT') > 1) geos.push({ x: v('X'), y: v('Y'), w: v('WIDTH'), h: v('HEIGHT') });
    }
    let placed = true;
    (raw.windows || []).forEach((r, wi) => {
      const g = geos.find((q) => q.w === r[2] && q.h === r[3]);
      if (!g) { placed = false; return; }
      const dx = g.x - r[0]; const dy = g.y - r[1];
      raw.windows[wi] = [g.x, g.y, r[2], r[3]];
      for (const e of raw.elements || []) if (e.win === wi && Array.isArray(e.rect)) e.rect = [e.rect[0] + dx, e.rect[1] + dy, e.rect[2], e.rect[3]];
    });
    return placed ? 'screen' : 'window';
  } catch { return 'window'; }
}

/**
 * The accessibility tree of one app (by name, bundle id, process name or pid; nothing = the
 * frontmost app): { app: { name, pid }, elements: [{ id, role, name, value?, x, y, w, h, actions,
 * enabled, focused }], ref, truncated }. x, y, w, h are in the input driver's screen coordinates.
 */
export async function axSnapshot({ app, platform = process.platform, env = process.env, exec = execTool, has, max = 150, signal, budgetMs } = {}) {
  void has; // the same options as axSupport
  const backend = BACKENDS[platform];
  if (!backend) throw new Error(axSupport({ platform, env, has: () => false }).fix);
  const step = PLAN[backend].snapshot({ app, budgetMs });
  const data = await runStep(step, { exec, signal, backend });
  if (data.error) throw scriptError(data, backend, { app });
  // On Wayland no app knows where its windows are; GTK 4 does not on X11 either, unless placed.
  const wayland = !!(env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === 'wayland');
  const coords = backend !== 'linux-atspi' ? 'screen' : wayland ? 'window' : await placeGtk4Windows(data, { exec, env });
  const snap = buildSnapshot(data, { backend, max });
  snap.coords = coords;
  if (coords === 'window') snap.note = 'Element positions are relative to their window here (Wayland, or GTK 4 without xdotool): act on elements by id, not by their coordinates.';
  if (!snap.elements.length && backend === 'linux-atspi') snap.note = `No elements could be read from ${snap.app.name || 'this app'}. ${LINUX_FIX.split('. ').slice(-1)[0]}`;
  return snap;
}

/** Press, focus or set the value of element `id` of a snapshot, through the accessibility API (no pointer, no keyboard). */
export async function axAct({ snapshot, id, action, value, platform = process.platform, env = process.env, exec = execTool, signal } = {}) {
  void env;
  if (!snapshot?.ref?.items || !Array.isArray(snapshot.elements)) throw new Error('axAct needs a snapshot from axSnapshot().');
  const { backend } = snapshot.ref;
  if (!PLAN[backend]) throw new Error(`Unknown accessibility backend "${backend}".`);
  if (BACKENDS[platform] && BACKENDS[platform] !== backend) throw new Error(`That snapshot was taken through ${backend}, not on this machine (${BACKENDS[platform]}).`);
  if (!AX_ACTIONS.includes(action)) throw new Error(`Unknown action "${action}": use ${AX_ACTIONS.join(', ')}.`);
  const n = Number(String(id ?? '').replace(/^#/, ''));
  const el = snapshot.elements.find((e) => e.id === n);
  const item = snapshot.ref.items[n];
  if (!el || !item) throw new Error(`No element #${id} in this snapshot (it has #1-#${snapshot.elements.length}).`);
  const label = `#${n} ${el.role}${el.name ? ` "${el.name}"` : ''}`;
  if (!el.actions.includes(action)) throw new Error(`${label} cannot ${action}${el.actions.length ? ` (it can: ${el.actions.join(', ')})` : ' (it offers no actions)'}.`);
  if (action === 'setValue' && (value == null || typeof value === 'object')) throw new Error(`setValue on ${label} needs a value.`);
  if (el.enabled === false) throw new Error(`${label} is disabled.`);
  const step = PLAN[backend].act({ pid: snapshot.app.pid, ref: item.ref, role: item.role, name: item.name, action, value: value == null ? null : String(value) });
  const data = await runStep(step, { exec, signal, backend });
  if (data.error) throw scriptError(data, backend, { id: n });
  if (data.ok === false) throw new Error(`${label}: the app did not accept ${action}.`);
  return { ok: true, id: n, action, how: data.how || action };
}

// ------------------------------------------------------------------ for the model

const short = (s, n = 60) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const xy = (p) => (Array.isArray(p) ? { x: p[0], y: p[1] } : { x: p.x, y: p.y });

/**
 * The elements as compact lines for the model's prompt, in screenshot pixels:
 *   #12 button "Search" (450,232 80×24)     #3 textfield "To" = "jev" (300,120 400×28) focused
 * The point is the element's center (`at: 'topleft'` for its corner), so a click can aim at it as is.
 */
export function formatElements(snapshot, { toImage = (x, y) => ({ x, y }), at = 'center' } = {}) {
  return (snapshot?.elements || []).map((e) => {
    const a = xy(toImage(e.x, e.y));
    const b = xy(toImage(e.x + e.w, e.y + e.h));
    const px = at === 'center' ? (a.x + b.x) / 2 : a.x;
    const py = at === 'center' ? (a.y + b.y) / 2 : a.y;
    let s = `#${e.id} ${e.role}`;
    if (e.name) s += ` ${JSON.stringify(short(e.name))}`;
    if (e.value !== undefined) s += ` = ${JSON.stringify(short(String(e.value)))}`;
    s += ` (${Math.round(px)},${Math.round(py)} ${Math.round(b.x - a.x)}×${Math.round(b.y - a.y)})`;
    if (e.focused) s += ' focused';
    if (e.enabled === false) s += ' disabled';
    return s;
  }).join('\n');
}
