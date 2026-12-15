// Windows and the security baseline every one of them shares: context isolation, no Node in the
// renderer, the sandbox, pages served from app:// (not file://) with a strict CSP, no navigation,
// no new windows, and only the microphone as a permission (for push to talk, audio only).

import { BrowserWindow, protocol, session, app, nativeTheme } from 'electron';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveAppUrl, contentType, CSP, APP_HOST } from '../lib/approute.js';

const here = import.meta.dirname;
export const SRC = join(here, '..');
const RENDERER_DIR = join(SRC, 'renderer');
const LIB_DIR = join(SRC, 'lib');
const PRELOAD_DIR = join(SRC, 'preload');
const ICON = join(SRC, '..', 'assets', 'icon.png');

export const APP_ORIGIN = `app://${APP_HOST}`;
export const pageUrl = (page) => `${APP_ORIGIN}/${page}/index.html`;

/** Before app ready: app:// is a standard, secure scheme (so modules and 'self' work). */
export function registerScheme() {
  protocol.registerSchemesAsPrivileged([
    { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
  ]);
}

/** After app ready: serve the renderer folder (and the shared lib modules) under app://companion. */
export function serveApp() {
  protocol.handle('app', async (request) => {
    const file = resolveAppUrl(request.url, { rendererDir: RENDERER_DIR, libDir: LIB_DIR });
    if (!file) return new Response('Not found', { status: 404 });
    try {
      const body = await readFile(file);
      return new Response(body, {
        status: 200,
        headers: {
          'content-type': contentType(file),
          'content-security-policy': CSP,
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-store',
        },
      });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
}

export const isAppUrl = (url) => typeof url === 'string' && url.startsWith(`${APP_ORIGIN}/`);

/** Session-wide: only our pages, only the microphone; no downloads. */
export function lockDownSession() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const types = details?.mediaTypes || [];
    const ok = permission === 'media' && isAppUrl(details?.requestingUrl || wc.getURL())
      && types.length > 0 && types.every((t) => t === 'audio');
    callback(ok);
  });
  ses.setPermissionCheckHandler((wc, permission, origin, details) => {
    if (permission !== 'media') return false;
    if (!isAppUrl(`${origin}/`) && !isAppUrl(wc?.getURL?.() || '')) return false;
    return !details?.mediaType || details.mediaType === 'audio';
  });
  ses.on('will-download', (e) => e.preventDefault());
  // Nothing remote, ever: block every request that is not ours.
  ses.webRequest.onBeforeRequest((details, callback) => {
    const u = details.url;
    const ok = u.startsWith(`${APP_ORIGIN}/`) || u.startsWith('devtools://') || u.startsWith('blob:') || u.startsWith('data:') || u.startsWith('mediastream:');
    callback({ cancel: !ok });
  });
}

/** Every web contents: no navigation away, no window.open, no webviews. */
export function guardContents(contents) {
  contents.on('will-navigate', (e, url) => { if (!isAppUrl(url)) e.preventDefault(); });
  contents.on('will-redirect', (e, url) => { if (!isAppUrl(url)) e.preventDefault(); });
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-attach-webview', (e) => e.preventDefault());
}

function webPreferences(preload, extra = {}) {
  return {
    preload: join(PRELOAD_DIR, preload),
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    experimentalFeatures: false,
    spellcheck: false,
    devTools: !app.isPackaged,
    ...extra,
  };
}

const bg = () => (nativeTheme.shouldUseDarkColors ? '#17161a' : '#faf9f7');

export function createPopover() {
  const mac = process.platform === 'darwin';
  const win = new BrowserWindow({
    width: 380,
    height: 600,
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    title: 'headagent',
    icon: ICON,
    backgroundColor: mac ? '#00000000' : bg(),
    transparent: mac,
    vibrancy: mac ? 'popover' : undefined,
    visualEffectState: mac ? 'active' : undefined,
    roundedCorners: true,
    webPreferences: webPreferences('popover.cjs', { backgroundThrottling: false }), // it records push to talk while hidden
  });
  win.setAlwaysOnTop(true, 'pop-up-menu');
  if (mac) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  // Keep it out of the screenshots the agent takes (macOS and Windows honour this).
  win.setContentProtection(true);
  win.loadURL(pageUrl('popover'));
  return win;
}

export function createOverlay(display) {
  const { x, y, width, height } = display.bounds;
  const win = new BrowserWindow({
    x, y, width, height,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    enableLargerThanScreen: true,
    title: 'headagent overlay',
    webPreferences: webPreferences('overlay.cjs', { backgroundThrottling: false }),
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setIgnoreMouseEvents(true, { forward: true });
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setContentProtection(true); // the companion must not show up in the agent's own screenshots
  win.setBounds({ x, y, width, height });
  win.loadURL(`${pageUrl('overlay')}?display=${encodeURIComponent(display.id)}`);
  return win;
}

export function createOnboarding() {
  const mac = process.platform === 'darwin';
  const win = new BrowserWindow({
    width: 900,
    height: 640,
    minWidth: 820,
    minHeight: 580,
    show: false,
    title: 'Set up headagent',
    icon: ICON,
    backgroundColor: '#07080c', // setup is always the dark stage
    frame: mac, // macOS keeps its traffic lights over the art; elsewhere the page draws its own controls
    titleBarStyle: mac ? 'hiddenInset' : undefined,
    autoHideMenuBar: true,
    webPreferences: webPreferences('onboarding.cjs'),
  });
  win.removeMenu?.();
  win.loadURL(pageUrl('onboarding'));
  win.once('ready-to-show', () => win.show());
  return win;
}
