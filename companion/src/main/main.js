// headagent Companion — main process.
//
// All traffic with `headagent screen serve` stays here: the token is read here and never reaches a
// renderer. Renderers get a computed view over IPC and ask for actions through a small preload
// API; every IPC call is checked against the page that sent it.

import { app, Tray, Menu, nativeImage, ipcMain, shell, dialog, screen, systemPreferences, nativeTheme } from 'electron';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ScreenClient } from '../lib/protocol.js';
import { readToken } from '../lib/token.js';
import { createConfirms, pillText } from '../lib/confirm.js';
import { initialPtt, pttReduce } from '../lib/ptt.js';
import { createDoubleEsc, createTakeover } from '../lib/stop.js';
import { buildView, companionPhase, statusLabel, INPUT_MODES } from '../lib/view.js';
import { popoverPosition } from '../lib/position.js';
import { VENDORS, vendorById, modelId, parseModel } from '../lib/models.js';
import { parseAccelerator } from '../lib/hotkey.js';
import { createStore, encryptionStatus } from './store.js';
import { ServerManager } from './server.js';
import { createInput } from './input.js';
import { OverlayManager } from './overlay.js';
import { registerScheme, serveApp, lockDownSession, guardContents, createPopover, createOnboarding, isAppUrl, SRC } from './windows.js';

const APP_DIR = join(SRC, '..');
const ASSETS = join(APP_DIR, 'assets');
const MAX_AUDIO = 25 * 1024 * 1024;
const MAX_TEXT = 4000;
const DRY_RUN_TASK = 'Find the search field on this screen and point at it. Do not click or type anything.';
const ENDED = new Set(['done', 'failed', 'took-over', 'out-of-steps', 'stopped', 'error']);

registerScheme();

// ------------------------------------------------------------------ logging (never the token or keys)

let logFile = null;
function log(...parts) {
  const line = `${new Date().toISOString()} ${parts.map((p) => (p instanceof Error ? p.message : typeof p === 'string' ? p : JSON.stringify(p))).join(' ')}\n`;
  if (!app.isPackaged) process.stdout.write(line);
  if (logFile) { try { appendFileSync(logFile, line); } catch { /* disk full or gone */ } }
}

// ------------------------------------------------------------------ state

let store; let client; let server; let input; let overlay; let tray; let trayMenu = null;
let popover = null; let onboarding = null;
let ptt = initialPtt();
let pttTimer = null;
let confirmTimer = null;
let viewTimer = null;
let lastPopoverHide = 0;
let popoverPinned = false; // a dialog of ours is open over it: do not hide on blur
let lastEnsure = 0;
let quitting = false;
let readyToQuit = false;
let lastTaskStatus = new Map();
const confirms = createConfirms();
const doubleEsc = createDoubleEsc();
const takeover = createTakeover({ ignoreKey: (code) => Boolean(input?.isPttKey(code)) });

const getToken = () => readToken().token;

// ------------------------------------------------------------------ view

function connectionView() {
  const s = client.status || {};
  if (s.state === 'connected') return { ...s, ownServer: server.owned };
  if (['starting', 'missing', 'failed', 'unauthorized'].includes(server.state)) {
    return { state: server.state, error: server.lastError, ownServer: server.owned };
  }
  return { ...s, ownServer: server.owned };
}

function view() {
  return buildView({
    connection: connectionView(),
    mirror: client.mirror,
    confirms: confirms.list(),
    ptt,
    app: {
      hotkeyLabel: input?.hotkeyLabel || store.get('hotkey'),
      hookAvailable: input?.mode === 'hook',
      inputWhy: input?.why || '',
      stopShortcutLabel: input?.stopLabel || '',
      keysStored: store.storedKeys(),
      onboarded: Boolean(store.get('onboarded')),
      platform: process.platform,
    },
  });
}

function pushView() {
  viewTimer = null;
  const v = view();
  for (const w of [popover, onboarding]) if (w && !w.isDestroyed()) w.webContents.send('view', v);
  updateTray(v);
}

function scheduleView() {
  if (!viewTimer) viewTimer = setTimeout(pushView, 40);
}

// ------------------------------------------------------------------ server events

function updateTakeover() {
  const t = client.mirror.tasks.find((x) => x.status === 'running');
  const driving = Boolean(t && t.input === 'drive' && !t.downgraded && client.mirror.settings?.live);
  takeover.setActive(driving);
}

function syncPhase() {
  overlay.setPhase(companionPhase(client.mirror, ptt), client.mirror.message);
}

function onServerEvent(msg) {
  switch (msg.type) {
    case 'hello': {
      const open = new Set(client.mirror.confirms.map((c) => c.id));
      for (const c of confirms.list()) if (!open.has(c.id)) { confirms.resolve(c.id); overlay.removeConfirm(c.id); }
      for (const c of client.mirror.confirms) if (!confirms.get(c.id)) showConfirm(c);
      lastTaskStatus = new Map(client.mirror.tasks.map((t) => [t.id, t.status]));
      updateTakeover();
      syncPhase();
      break;
    }
    case 'state':
      syncPhase();
      if (msg.phase === 'error' && msg.message) overlay.caption(msg.message, { tone: 'error', ttlMs: 6000 });
      break;
    case 'target':
      overlay.moveToInput(msg.x, msg.y, { action: msg.action, phase: msg.phase });
      takeover.markSynthetic(msg.x, msg.y, msg.action); // aim and act: the agent's own input follows
      break;
    case 'confirm':
      showConfirm(msg);
      break;
    case 'confirm-resolved': {
      confirms.resolve(msg.id);
      overlay.removeConfirm(msg.id, { by: msg.by, allow: msg.allow });
      if (msg.by === 'timeout') overlay.caption('No answer in time: cancelled', { tone: 'warn' });
      break;
    }
    case 'task': {
      const t = msg.task || {};
      const before = lastTaskStatus.get(t.id);
      if (t.id && t.status) lastTaskStatus.set(t.id, t.status);
      if (before !== t.status && ENDED.has(t.status)) {
        const tone = t.status === 'done' ? 'ok' : t.status === 'stopped' || t.status === 'took-over' ? 'warn' : 'error';
        overlay.caption(t.status === 'done' && t.output ? String(t.output).slice(0, 160) : statusLabel(t.status), { tone, ttlMs: 5000 });
      }
      if (t.downgraded && before === undefined) overlay.caption('Live input is off: running as a dry run', { tone: 'warn' });
      updateTakeover();
      break;
    }
    case 'transcript':
      if (msg.text) overlay.caption(`“${msg.text}”`, { ttlMs: 4000 });
      break;
    case 'settings':
      updateTakeover();
      break;
    default:
      break;
  }
  scheduleView();
}

// ------------------------------------------------------------------ confirmations

function showConfirm(evt) {
  const e = confirms.add(evt);
  if (!e) return;
  overlay.showConfirm(e, pillText({ ...e, remainingMs: e.timeoutMs }));
  if (!confirmTimer) {
    confirmTimer = setInterval(() => {
      for (const id of confirms.tick()) {
        const entry = confirms.get(id);
        if (entry) overlay.updateConfirm(id, pillText(entry, 0));
        else overlay.removeConfirm(id, { by: 'timeout', allow: false });
      }
      if (!confirms.size) { clearInterval(confirmTimer); confirmTimer = null; }
      scheduleView();
    }, 250);
  }
  scheduleView();
}

async function answerConfirm(id, allow) {
  const msg = confirms.answer(id, allow);
  if (!msg) return { ok: false, error: 'This confirmation is no longer open.' };
  overlay.updateConfirm(id, pillText(confirms.get(id)));
  scheduleView();
  try {
    await client.answerConfirm(id, allow);
    return { ok: true };
  } catch (e) {
    log('confirm failed:', e.message);
    return { ok: false, error: e.message };
  }
}

// ------------------------------------------------------------------ stop and take over

async function stopAll(reason) {
  log('stop:', reason);
  if (ptt.state === 'recording') dispatchPtt({ type: 'cancel' });
  overlay.caption('Stopped', { tone: 'warn' });
  try { await client.stop(); } catch (e) { log('stop failed:', e.message); return { ok: false, error: e.message }; }
  return { ok: true };
}

function onActivity(e) {
  if (!takeover.active) return;
  let tripped = false;
  if (e.kind === 'move') tripped = takeover.mouseMove(e.x, e.y);
  else if (e.kind === 'down' || e.kind === 'wheel') tripped = takeover.mouseDown(e.x, e.y);
  else if (e.kind === 'key') tripped = takeover.keyDown(e.code);
  if (tripped) {
    log('the human took over:', e.kind);
    if (client.pause()) overlay.caption('You took over: it stopped', { tone: 'warn' });
    else stopAll('takeover without a socket');
  }
}

// ------------------------------------------------------------------ push to talk

function recorder(cmd) {
  if (popover && !popover.isDestroyed()) popover.webContents.send('recorder', { cmd });
}

async function micAllowed() {
  if (process.platform !== 'darwin') return true;
  const status = systemPreferences.getMediaAccessStatus('microphone');
  if (status === 'granted') return true;
  if (status === 'not-determined') return systemPreferences.askForMediaAccess('microphone');
  return false;
}

function dispatchPtt(ev) {
  const r = pttReduce(ptt, { at: Date.now(), ...ev });
  const before = ptt.state;
  ptt = r.state;
  for (const fx of r.effects) {
    if (fx === 'start') {
      micAllowed().then((ok) => {
        if (!ok) { dispatchPtt({ type: 'recorder-error', error: 'Microphone access is off for headagent Companion. Allow it in your system settings.' }); return; }
        if (ptt.state === 'recording') recorder('start');
      });
    } else if (fx === 'stop') recorder('stop');
    else if (fx === 'cancel') recorder('cancel');
    else if (fx === 'upload') upload(ev.bytes, ev.mime);
  }
  if (ptt.state === 'recording' && !pttTimer) pttTimer = setInterval(() => dispatchPtt({ type: 'tick' }), 1000);
  if (ptt.state !== 'recording' && pttTimer) { clearInterval(pttTimer); pttTimer = null; }
  if (before !== ptt.state) {
    if (ptt.state === 'recording') overlay.caption(ptt.mode === 'toggle' ? `Listening… press ${input.hotkeyLabel} again to send` : 'Listening… let go to send', { ttlMs: 60_000 });
    else if (ptt.state === 'sending') overlay.caption('Got it…', { ttlMs: 30_000 });
    else if (ptt.state === 'idle' && ptt.error) overlay.caption(ptt.error, { tone: 'error', ttlMs: 5000 });
    else if (ptt.state === 'idle' && before === 'recording') overlay.caption('', { ttlMs: 0 });
  }
  syncPhase();
  scheduleView();
}

async function upload(bytes, mime) {
  const inputMode = client.mirror.settings?.input || 'dry-run';
  try {
    const r = await client.voice(bytes, { mime, run: true, input: inputMode });
    dispatchPtt({ type: 'uploaded', text: r?.text || '' });
    if (r?.text) overlay.caption(`“${r.text}”`, { ttlMs: 4500 });
    else overlay.caption('I did not catch that.', { tone: 'warn' });
  } catch (e) {
    dispatchPtt({ type: 'failed', error: e.message });
  }
}

// While setup is in front, the push-to-talk key is practice: setup lights its keys, nothing records.
let practiceHeld = false;
const practicing = () => Boolean(onboarding && !onboarding.isDestroyed() && onboarding.isFocused());
function practice(held) {
  practiceHeld = held;
  if (onboarding && !onboarding.isDestroyed()) onboarding.webContents.send('ptt-practice', held);
}

function pttStart(type) {
  if (!client.connected) { overlay.caption('headagent is not connected', { tone: 'error' }); return; }
  dispatchPtt({ type });
}

// ------------------------------------------------------------------ windows

function showPopover() {
  if (!popover || popover.isDestroyed()) popover = makePopover();
  const trayBounds = tray?.getBounds?.() || null;
  const anchor = trayBounds && trayBounds.width ? { x: trayBounds.x, y: trayBounds.y } : screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(anchor);
  const [width, height] = popover.getSize();
  const pos = popoverPosition({ trayBounds, workArea: display.workArea, size: { width, height }, platform: process.platform });
  popover.setPosition(pos.x, pos.y, false);
  popover.show();
  popover.focus();
  popover.webContents.send('focus-ask');
}

function togglePopover() {
  if (popover && !popover.isDestroyed() && popover.isVisible()) { popover.hide(); return; }
  if (Date.now() - lastPopoverHide < 250) return; // the click that blurred it
  showPopover();
}

function makePopover() {
  const w = createPopover();
  w.on('blur', () => {
    if (popoverPinned || w.webContents.isDevToolsOpened()) return;
    lastPopoverHide = Date.now();
    w.hide();
  });
  w.webContents.on('did-finish-load', scheduleView);
  w.on('closed', () => { if (popover === w) popover = null; });
  return w;
}

function openOnboarding() {
  if (onboarding && !onboarding.isDestroyed()) { onboarding.show(); onboarding.focus(); return; }
  onboarding = createOnboarding();
  onboarding.webContents.on('did-finish-load', scheduleView);
  onboarding.on('closed', () => { onboarding = null; });
}

// ------------------------------------------------------------------ tray

function trayImage(active) {
  const mac = process.platform === 'darwin';
  const name = mac ? (active ? 'trayActiveTemplate.png' : 'trayTemplate.png') : (active ? 'tray-active.png' : 'tray.png');
  const img = nativeImage.createFromPath(join(ASSETS, name));
  if (mac) img.setTemplateImage(true);
  return img;
}

let trayKey = '';
function updateTray(v = view()) {
  if (!tray || tray.isDestroyed()) return;
  const active = v.busy || v.ptt.state !== 'idle';
  const key = JSON.stringify([active, v.live, v.busy, v.connection.state]);
  if (key === trayKey) return;
  trayKey = key;
  tray.setImage(trayImage(active));
  tray.setToolTip(`headagent · ${v.connection.label}${v.task?.active ? ` · ${v.task.statusLabel}` : ''}`);
  const menu = Menu.buildFromTemplate([
    { label: 'Open headagent', click: showPopover },
    { label: `Talk (${input?.hotkeyLabel || 'Ctrl+Space'})`, enabled: v.connection.state === 'connected', click: () => pttStart('toggle') },
    { type: 'separator' },
    { label: 'Stop everything', enabled: v.busy, click: () => stopAll('tray') },
    { label: 'Live input', type: 'checkbox', checked: v.live, click: (item) => setLive(item.checked, { ask: true }).catch((e) => { log('live:', e.message); trayKey = ''; scheduleView(); }) },
    { type: 'separator' },
    { label: 'Setup…', click: openOnboarding },
    { label: 'Open logs folder', click: () => shell.openPath(app.getPath('logs')) },
    { type: 'separator' },
    { label: 'Quit headagent Companion', click: () => app.quit() },
  ]);
  trayMenu = menu;
  if (process.platform === 'linux') tray.setContextMenu(menu); // Linux trays often only show a menu
}

function makeTray() {
  tray = new Tray(trayImage(false));
  tray.setToolTip('headagent');
  tray.on('click', togglePopover);
  tray.on('right-click', () => { if (trayMenu) tray.popUpContextMenu(trayMenu); });
  updateTray();
}

// ------------------------------------------------------------------ settings

async function setLive(on, { ask = false } = {}) {
  if (on && ask) {
    const parent = popover && !popover.isDestroyed() && popover.isVisible() ? popover : null;
    popoverPinned = Boolean(parent);
    const opts = {
      type: 'warning',
      buttons: ['Allow live input', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      message: 'Let headagent use your mouse and keyboard?',
      detail: 'In Drive it moves the real pointer and types; in Background it acts inside one app. Move the mouse or press Esc twice to take over. Sends, deletes and purchases still wait for you.',
    };
    let r;
    try { r = parent ? await dialog.showMessageBox(parent, opts) : await dialog.showMessageBox(opts); } finally { popoverPinned = false; }
    if (r.response !== 0) { scheduleView(); trayKey = ''; return { ok: false, cancelled: true }; }
  }
  const patch = { live: Boolean(on) };
  if (!on && client.mirror.settings?.input && client.mirror.settings.input !== 'dry-run') patch.input = 'dry-run';
  await client.setSettings(patch);
  return { ok: true };
}

async function applySettings(arg, { fromPopover = false } = {}) {
  const patch = {};
  if ('input' in arg) {
    if (!INPUT_MODES.some((m) => m.id === arg.input)) throw new Error('Unknown input mode.');
    if (arg.input !== 'dry-run' && !client.mirror.settings?.live) throw new Error('Turn on live input first.');
    patch.input = arg.input;
  }
  if ('targetApp' in arg) patch.targetApp = String(arg.targetApp || '').slice(0, 200);
  if ('model' in arg) {
    const m = String(arg.model || '').trim().slice(0, 200);
    if (m && !parseModel(m)) throw new Error('Unknown model.');
    patch.model = m;
  }
  if ('live' in arg) {
    const r = await setLive(Boolean(arg.live), { ask: fromPopover });
    if (!r.ok) return r;
  }
  if (Object.keys(patch).length) await client.setSettings(patch);
  return { ok: true };
}

// ------------------------------------------------------------------ macOS permissions

const PANES = {
  darwin: {
    screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
    accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
    microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
    input: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent',
  },
  win32: {
    microphone: 'ms-settings:privacy-microphone',
  },
};

function localPermissions() {
  if (process.platform !== 'darwin') return null;
  const safe = (f) => { try { return f(); } catch { return 'unknown'; } };
  return {
    screen: safe(() => systemPreferences.getMediaAccessStatus('screen')),
    microphone: safe(() => systemPreferences.getMediaAccessStatus('microphone')),
    accessibility: safe(() => (systemPreferences.isTrustedAccessibilityClient(false) ? 'granted' : 'denied')),
  };
}

// ------------------------------------------------------------------ IPC

function pageOf(event) {
  const url = event.senderFrame?.url || '';
  if (!isAppUrl(url)) return null;
  try { return new URL(url).pathname.split('/')[1] || null; } catch { return null; }
}

function handle(channel, pages, fn) {
  ipcMain.handle(channel, async (event, arg) => {
    const page = pageOf(event);
    if (!pages.includes(page)) return { ok: false, error: 'Not allowed.' };
    try {
      const r = await fn(arg && typeof arg === 'object' ? arg : {}, event, page);
      return r && typeof r === 'object' && 'ok' in r ? r : { ok: true, ...(r && typeof r === 'object' ? r : {}) };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
}

const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');

function registerIpc() {
  const UI = ['popover', 'onboarding'];

  handle('view:get', UI, () => ({ view: view() }));

  handle('task:start', UI, async (a) => {
    const text = str(a.text, MAX_TEXT).trim();
    if (!text) throw new Error('Say what to do.');
    const inputMode = INPUT_MODES.some((m) => m.id === a.input) ? a.input : (client.mirror.settings?.input || 'dry-run');
    const targetApp = str(a.targetApp).trim();
    if (inputMode === 'background' && !targetApp) throw new Error('Background needs a target app.');
    const r = await client.startTask({ text, input: inputMode, targetApp: inputMode === 'background' ? targetApp : undefined });
    return { id: r?.id };
  });
  handle('task:stop', UI, (a) => (a.taskId ? client.stop(str(a.taskId)) : stopAll('popover')));
  handle('task:stop-all', UI, () => stopAll('popover'));
  handle('task:resume', ['popover'], () => { takeover.rearm(); return { ok: client.resume() }; });
  handle('confirm:answer', ['popover', 'overlay'], (a) => answerConfirm(str(a.id), a.allow === true));
  handle('settings:set', UI, (a, _e, page) => applySettings(a, { fromPopover: page === 'popover' }));
  handle('server:retry', UI, async () => { lastEnsure = Date.now(); const s = await server.ensure({ start: true }); client.reconnectNow(); return { state: s }; });
  handle('app:open-setup', ['popover'], () => { popover?.hide(); openOnboarding(); });
  handle('app:hide', ['popover'], () => { popover?.hide(); });
  handle('app:quit', ['popover'], () => { app.quit(); });
  handle('app:open-logs', UI, () => shell.openPath(app.getPath('logs')));
  handle('app:settings', ['onboarding'], () => ({ settings: { ...store.settings }, inputMode: input?.mode, inputWhy: input?.why || '' }));
  handle('app:set', ['onboarding'], (a) => {
    const patch = {};
    if (typeof a.hotkey === 'string') { parseAccelerator(a.hotkey); patch.hotkey = a.hotkey; }
    if (typeof a.headagentPath === 'string') patch.headagentPath = a.headagentPath.trim().slice(0, 1000);
    if (a.companionIdle === 'follow' || a.companionIdle === 'hide') patch.companionIdle = a.companionIdle;
    if (typeof a.autoStart === 'boolean') patch.autoStart = a.autoStart;
    store.set(patch);
    if (patch.hotkey) input.setHotkey(patch.hotkey);
    if (patch.companionIdle) overlay.setIdleMode(patch.companionIdle);
    scheduleView();
  });

  // Push to talk: the popover page hosts the recorder.
  handle('ptt:toggle', ['popover'], () => { pttStart('toggle'); });
  handle('recorder:audio', ['popover'], (a) => {
    const buf = a.bytes instanceof ArrayBuffer ? Buffer.from(a.bytes) : ArrayBuffer.isView(a.bytes) ? Buffer.from(a.bytes.buffer, a.bytes.byteOffset, a.bytes.byteLength) : null;
    if (!buf) throw new Error('No audio.');
    if (buf.length > MAX_AUDIO) { dispatchPtt({ type: 'failed', error: 'That recording is too long.' }); return; }
    dispatchPtt({ type: 'audio', bytes: buf, size: buf.length, mime: str(a.mime, 100) || 'audio/webm' });
  });
  handle('recorder:error', ['popover'], (a) => { dispatchPtt({ type: 'recorder-error', error: str(a.error, 300) }); });

  // Overlay
  handle('overlay:ready', ['overlay'], (_a, e) => { overlay.ready(e.sender); });
  handle('overlay:rects', ['overlay'], (a, e) => { overlay.setRects(e.sender, a.rects); });
  handle('overlay:hover', ['overlay'], (a, e) => { overlay.hover(e.sender, a.over === true); });

  // Onboarding
  handle('onb:doctor', ['onboarding'], async () => {
    let doctor = null; let error = null;
    try { doctor = await client.doctor(); } catch (e) { error = e.message; }
    return { doctor, error, local: localPermissions(), platform: process.platform, panes: Object.keys(PANES[process.platform] || {}) };
  });
  handle('onb:models', ['onboarding'], () => ({
    vendors: VENDORS,
    current: client.mirror.settings?.model || '',
    stored: store.storedKeys(),
    envKeys: VENDORS.filter((v) => v.env && process.env[v.env]).map((v) => v.id),
    encryption: encryptionStatus(),
    ownServer: server.owned,
  }));
  handle('onb:save-model', ['onboarding'], async (a) => {
    const vendor = vendorById(str(a.vendor));
    if (!vendor) throw new Error('Pick a model provider.');
    const id = modelId(vendor.id, str(a.model));
    const key = str(a.key, 500).trim();
    let restarted = false;
    if (key) {
      if (!vendor.env) throw new Error(`${vendor.label} needs no key.`);
      store.setKey(vendor.id, key);
      restarted = await server.restartForKeys();
      if (restarted) client.reconnectNow();
    }
    await client.setSettings({ model: id });
    let note = '';
    if (key && !restarted && server.state === 'running') note = 'Saved. headagent was started outside this app, so it does not have the key yet: restart it from a terminal with the key set, or quit it and let this app start it.';
    scheduleView();
    return { model: id, restarted, note };
  });
  handle('onb:delete-key', ['onboarding'], (a) => { store.deleteKey(str(a.vendor)); scheduleView(); });
  handle('onb:open-pane', ['onboarding'], (a) => {
    const url = PANES[process.platform]?.[str(a.pane)];
    if (!url) throw new Error('No settings page for that here.');
    return shell.openExternal(url);
  });
  handle('onb:open-key-page', ['onboarding'], (a) => {
    const url = vendorById(str(a.vendor))?.keyUrl;
    if (!url || !url.startsWith('https://')) throw new Error('No key page for that provider.');
    return shell.openExternal(url);
  });
  handle('onb:mic', ['onboarding'], async () => ({ granted: await micAllowed() }));
  handle('onb:accessibility', ['onboarding'], () => {
    if (process.platform !== 'darwin') return { granted: true };
    return { granted: systemPreferences.isTrustedAccessibilityClient(true) };
  });
  handle('onb:dry-run', ['onboarding'], async () => {
    const r = await client.startTask({ text: DRY_RUN_TASK, input: 'dry-run' });
    return { id: r?.id };
  });
  handle('onb:connect-agents', ['onboarding'], async (a) => {
    const ids = (Array.isArray(a.agents) ? a.agents : []).map((x) => str(x)).filter((x) => x === 'claude' || x === 'codex');
    return client.connectAgents(ids);
  });
  handle('onb:window', ['onboarding'], (a) => {
    if (!onboarding || onboarding.isDestroyed()) return;
    if (a.action === 'minimize') onboarding.minimize();
    else if (a.action === 'close') onboarding.close();
  });
  handle('onb:finish', ['onboarding'], () => {
    store.set({ onboarded: true });
    onboarding?.close();
    setTimeout(showPopover, 150);
  });
}

// ------------------------------------------------------------------ boot

async function boot() {
  app.setAppLogsPath();
  try { mkdirSync(app.getPath('logs'), { recursive: true }); logFile = join(app.getPath('logs'), 'companion.log'); } catch { logFile = null; }
  log(`headagent Companion ${app.getVersion()} on ${process.platform}, Electron ${process.versions.electron}`);
  if (process.platform === 'darwin') app.dock?.hide();

  lockDownSession();
  serveApp();
  app.on('web-contents-created', (_e, contents) => guardContents(contents));

  store = createStore(app.getPath('userData'));
  client = new ScreenClient({ host: store.get('host'), port: Number(store.get('port')) || 8765, getToken });
  server = new ServerManager({
    store,
    client,
    logDir: app.getPath('logs'),
    repoBin: app.isPackaged ? null : join(APP_DIR, '..', 'bin', 'headagent.js'),
    log,
  });

  client.on('status', (s) => {
    if (s.state === 'connected') log(`connected to headagent ${s.version || ''}`);
    if (s.state === 'offline' && store.get('autoStart') && !server.child && Date.now() - lastEnsure > 10_000) {
      lastEnsure = Date.now();
      server.ensure().then((st) => { if (st === 'running') client.reconnectNow(); });
    }
    if (s.state !== 'connected') takeover.setActive(false);
    scheduleView();
  });
  client.on('event', onServerEvent);
  client.on('warning', (w) => log('warning:', w));
  server.on('state', (s) => { log('server:', s.state, s.error || ''); scheduleView(); });

  overlay = new OverlayManager({ log, idleMode: store.get('companionIdle') });
  overlay.start();
  popover = makePopover();
  makeTray();

  input = createInput({
    hotkey: store.get('hotkey'),
    stopShortcut: store.get('stopShortcut'),
    log,
    handlers: {
      pttDown: () => { if (practicing()) practice(true); else pttStart('down'); },
      pttUp: () => { if (practiceHeld) practice(false); else dispatchPtt({ type: 'up' }); },
      pttToggle: () => { if (practicing()) practice(!practiceHeld); else pttStart('toggle'); },
      escDown: () => {
        if (ptt.state === 'recording') dispatchPtt({ type: 'cancel' });
        if (doubleEsc.press()) stopAll('Esc twice');
      },
      escUp: () => doubleEsc.release(),
      stopAll: () => stopAll('shortcut'),
      activity: onActivity,
    },
  });
  log(`input: ${input.mode}${input.why ? ` (${input.why})` : ''}`);

  registerIpc();
  nativeTheme.on('updated', () => scheduleView());

  lastEnsure = Date.now();
  const st = await server.ensure();
  client.connect();
  if (st === 'running') client.reconnectNow();

  if (!store.get('onboarded')) openOnboarding();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (store) showPopover(); });
  app.whenReady().then(boot).catch((e) => { log('boot failed:', e.stack || e.message); dialog.showErrorBox('headagent Companion', e.message); app.exit(1); });
}

// A tray app: closing every window does not quit it.
app.on('window-all-closed', () => {});

app.on('before-quit', (e) => {
  if (readyToQuit) return;
  e.preventDefault();
  if (quitting) return;
  quitting = true;
  (async () => {
    log('quitting');
    try { input?.dispose(); } catch { /* fine */ }
    try { client?.close(); } catch { /* fine */ }
    try { overlay?.destroy(); } catch { /* fine */ }
    if (server) { server.quitting = true; await server.stop(); }
    readyToQuit = true;
    app.quit();
  })();
});
