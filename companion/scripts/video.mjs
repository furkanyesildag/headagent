// Render the screen agent video (docs/assets/screen-agent.mp4, .gif and a poster) offscreen.
// The companion you see (cursor, trail, click rings, caption, the confirmation pill) is the app's
// real overlay page, driven by the same messages the app's main process sends it; the desktop
// under it (a task app and a mail draft) is made up, and no model is called. Nothing is shown on
// or captured from your screen. Needs ffmpeg.
//
//   cd companion && npx electron scripts/video.mjs [--out ../docs/assets/screen-agent] [--snap 7400,13500]

import { app, BrowserWindow, nativeTheme, protocol } from 'electron';
import { spawn, execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CSP, contentType, resolveAppUrl } from '../src/lib/approute.js';
import { placePill } from '../src/lib/coords.js';
import { registerScheme, pageUrl } from '../src/main/windows.js';

const here = import.meta.dirname;
const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
const OUT = arg('--out', join(here, '..', '..', 'docs', 'assets', 'screen-agent'));
const SNAP = (arg('--snap', '') || '').split(',').filter(Boolean).map(Number);
const W = 1280; const H = 800; const FPS = 30;
const LENGTH = 25_000;

registerScheme();
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.disableHardwareAcceleration();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The app's pages, served as the app serves them, except that the video's desktop page may frame
// the overlay (the app itself never lets anything frame its pages: frame-ancestors 'none').
const VIDEO_CSP = CSP.split('; ').filter((d) => !d.startsWith('frame-ancestors')).join('; ');
function serveForVideo() {
  const dirs = { rendererDir: join(here, '..', 'src', 'renderer'), libDir: join(here, '..', 'src', 'lib') };
  protocol.handle('app', async (request) => {
    const file = resolveAppUrl(request.url, dirs);
    if (!file) return new Response('Not found', { status: 404 });
    return new Response(await readFile(file), { headers: { 'content-type': contentType(file), 'content-security-policy': VIDEO_CSP } });
  });
}

app.whenReady().then(async () => {
  serveForVideo();
  nativeTheme.themeSource = 'dark';
  const win = new BrowserWindow({
    width: W, height: H, show: false, frame: false, useContentSize: true,
    webPreferences: { offscreen: true, preload: join(here, 'video', 'overlay-preload.cjs'), nodeIntegrationInSubFrames: true, contextIsolation: true, sandbox: false },
  });
  win.webContents.setFrameRate(FPS);
  let latest = null;
  win.webContents.on('paint', (_e, _dirty, image) => { latest = image; });
  win.webContents.on('console-message', (e) => console.log('[page]', e.message));
  await win.loadFile(join(here, 'video', 'desktop.html'));
  const js = (code) => win.webContents.executeJavaScript(code);
  await js(`new Promise((ok) => { const f = document.getElementById('overlay'); f.onload = ok; f.src = ${JSON.stringify(pageUrl('overlay'))}; })`);
  await sleep(500);

  const at = async (id, ox = 0.5, oy = 0.5) => js(`desk.at(${JSON.stringify(id)}, ${ox}, ${oy})`);
  const ov = (msg) => js(`desk.overlay(${JSON.stringify(msg)})`);
  const desk = (call) => js(`desk.${call}`);
  const input = await at('newTask', 0.32, 0.5);
  const addBtn = await at('addBtn');
  const box1 = await at('t1', 0.048, 0.5);
  const send = await at('sendBtn');
  const hud = await at('hud', 0.5, 0);
  // Where the pill lands next to Send (the overlay's own rule), and its Now button in it.
  const pill = placePill(send, { width: 320, height: 116 }, { width: W, height: H });
  const now = { x: pill.x + 320 - 12 - 30, y: pill.y + 79 };

  // [ms, action] — the same messages the app's main process sends the overlay.
  const timeline = [
    [0, () => ov({ kind: 'init', idleMode: 'hide', phase: 'idle', platform: 'linux' })],
    [2700, () => desk('hideIntro()')],
    [3300, () => { desk('hold(true)'); ov({ kind: 'move', x: hud.x + 150, y: hud.y - 40, how: 'jump' }); ov({ kind: 'phase', phase: 'listening' }); ov({ kind: 'caption', text: 'Listening… let go to send', ttlMs: 3200 }); }],
    [3450, () => desk(`say(${JSON.stringify('Add “Record the demo” to my launch list, tick off the PR review, then send Dana the weekly update')}, 2700)`)],
    [6500, () => { desk('hold(false)'); ov({ kind: 'phase', phase: 'thinking' }); ov({ kind: 'caption', text: 'Got it…', ttlMs: 1000 }); }],
    [7400, () => { desk('unsay()'); ov({ kind: 'phase', phase: 'working' }); ov({ kind: 'caption', text: 'Adding “Record the demo”', ttlMs: 2600 }); ov({ kind: 'move', ...input, how: 'fly', phase: 'aim' }); }],
    [8200, () => { ov({ kind: 'move', ...input, how: 'fly', phase: 'click' }); desk('focusInput()'); }],
    [8400, () => desk(`type(${JSON.stringify('Record the demo')}, 750)`)],
    [9400, () => ov({ kind: 'move', ...addBtn, how: 'fly', phase: 'click' })],
    [9950, () => { desk(`press('addBtn')`); desk(`addTask(${JSON.stringify('Record the demo')})`); }],
    [10700, () => { ov({ kind: 'caption', text: 'Ticking off the PR review', ttlMs: 1600 }); ov({ kind: 'move', ...box1, how: 'fly', phase: 'click' }); }],
    [11500, () => desk(`check('t1')`)],
    [12200, () => { ov({ kind: 'phase', phase: 'thinking' }); ov({ kind: 'caption', text: 'Now the email to Dana', ttlMs: 1200 }); }],
    [12900, () => { ov({ kind: 'phase', phase: 'working' }); ov({ kind: 'move', ...send, how: 'fly', phase: 'aim' }); }],
    [13700, () => {
      ov({ kind: 'phase', phase: 'waiting' });
      ov({ kind: 'confirm', id: 'c1', x: send.x, y: send.y, deadline: Date.now() + 30_000, timeoutMs: 30_000, title: 'Send the email to Dana?', detail: '“Weekly update” to dana@acme.dev' });
    }],
    [14300, () => { desk(`youJump(${W - 120}, ${H - 40})`); desk(`you(${W - 120}, ${H - 40})`); }],
    [14450, () => desk(`you(${now.x}, ${now.y})`)],
    [15700, () => ov({ kind: 'confirm-update', id: 'c1', state: 'answering', countdown: 'Going ahead…' })],
    [16050, () => { ov({ kind: 'confirm-done', id: 'c1', by: 'user', allow: true }); ov({ kind: 'phase', phase: 'working' }); desk(`you(${now.x + 60}, ${now.y + 120}, false)`); }],
    [16300, () => { ov({ kind: 'move', ...send, how: 'fly', phase: 'click' }); desk(`press('sendBtn')`); }],
    [16550, () => desk('sent()')],
    [17500, () => { ov({ kind: 'phase', phase: 'done' }); ov({ kind: 'caption', text: 'Done: added the task, ticked off the review and sent Dana the update', ttlMs: 3800, tone: 'ok' }); }],
    [18300, () => desk('closeMail()')],
    [21200, () => desk('showOutro()')],
  ];

  const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', `${W}x${H}`, '-r', String(FPS), '-i', '-',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', '-preset', 'slow', '-movflags', '+faststart', `${OUT}.mp4`], { stdio: ['pipe', 'inherit', 'inherit'] });
  const done = new Promise((ok, no) => ff.on('close', (c) => (c === 0 ? ok() : no(new Error(`ffmpeg exited ${c}`)))));

  const t0 = performance.now();
  let next = 0;
  const frames = Math.round((LENGTH / 1000) * FPS);
  for (let i = 0; i < frames; i++) {
    const due = (i * 1000) / FPS;
    const wait = t0 + due - performance.now();
    if (wait > 0) await sleep(wait);
    while (next < timeline.length && timeline[next][0] <= due) { timeline[next][1](); next++; }
    if (!latest) continue;
    let img = latest;
    const s = img.getSize();
    if (s.width !== W || s.height !== H) img = img.resize({ width: W, height: H });
    ff.stdin.write(img.toBitmap());
    for (const t of SNAP) if (Math.abs(due - t) < 1000 / FPS / 2) {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(`${OUT}-snap-${t}.png`, img.toPNG());
    }
  }
  ff.stdin.end();
  await done;

  // The README's GIF (smaller, 15 fps) and a poster frame.
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', `${OUT}.mp4`, '-vf',
    'fps=15,scale=820:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=160:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle',
    `${OUT}.gif`]);
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-ss', '14.9', '-i', `${OUT}.mp4`, '-frames:v', '1', '-q:v', '3', `${OUT}-poster.jpg`]);
  console.log(`wrote ${OUT}.mp4, .gif and -poster.jpg`);
  app.quit();
});
