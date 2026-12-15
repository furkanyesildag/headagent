// Render the screen agent video (docs/assets/screen-agent.mp4, .gif and a poster) offscreen.
// The companion you see (cursor, trail, click rings, caption, the confirmation pill) is the app's
// real overlay page, driven by the same messages the app's main process sends it; the desktop
// under it (a task app and a mail draft) is made up, and no model is called. Nothing is shown on
// or captured from your screen. Needs ffmpeg.
//
// The pages run on a virtual clock (video/vclock.cjs): every frame is the pages at an exact moment,
// stepped and then painted, so the video is the same on a slow or busy machine as on a fast one.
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
// The page is laid out at 1280×800 and painted at 1.5×, so the video is a sharp 1920×1200 and the
// camera's close-ups still have pixels to spare.
const W = 1280; const H = 800; const SCALE = 1.5; const FPS = 30;
const VW = W * SCALE; const VH = H * SCALE;
const LENGTH = 24_500;
// The pages' clocks start here (video/overlay-preload.cjs uses the same moment).
const ORIGIN = Date.UTC(2026, 0, 6, 10, 24);
let clock = 0; // ms of video so far: the pages' time

registerScheme();
app.commandLine.appendSwitch('force-device-scale-factor', String(SCALE));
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
    webPreferences: { offscreen: true, preload: join(here, 'video', 'overlay-preload.cjs'), nodeIntegrationInSubFrames: true, contextIsolation: true, sandbox: false, backgroundThrottling: false },
  });
  win.webContents.setFrameRate(60);
  let latest = null;
  let painted = null;
  win.webContents.on('paint', (_e, _dirty, image) => { latest = image; if (painted) { painted(); painted = null; } });
  // A fresh paint of the page as it is now (or the last one, if nothing came).
  const paint = () => new Promise((ok) => {
    const t = setTimeout(() => { painted = null; ok(); }, 250);
    painted = () => { clearTimeout(t); ok(); };
    win.webContents.invalidate();
  });
  win.webContents.on('console-message', (e) => console.log('[page]', e.message));
  await win.loadFile(join(here, 'video', 'desktop.html'));
  const js = (code) => win.webContents.executeJavaScript(code);
  await js(`new Promise((ok) => { const f = document.getElementById('overlay'); f.onload = ok; f.src = ${JSON.stringify(pageUrl('overlay'))}; })`);
  await sleep(500);

  const at = async (id, ox = 0.5, oy = 0.5) => js(`desk.at(${JSON.stringify(id)}, ${ox}, ${oy})`);
  const ov = (msg) => js(`desk.overlay(${JSON.stringify(msg)})`);
  // `void`: some of the desktop's calls (say, type) run on for a while; they go on with the clock.
  const desk = (call) => js(`void desk.${call}`);
  const input = await at('newTask', 0.32, 0.5);
  const addBtn = await at('addBtn');
  const box1 = await at('t1', 0.048, 0.5);
  const send = await at('sendBtn');
  // While you talk the companion waits beside the push-to-talk bar, clear of what you say.
  const hudLabel = await at('hudLabel', 1, 0.5);
  const listen = { x: hudLabel.x + 110, y: hudLabel.y };
  // Where the pill lands next to Send (the overlay's own rule), and its Now button in it.
  const pill = placePill(send, { width: 320, height: 116 }, { width: W, height: H });
  const now = { x: pill.x + 320 - 12 - 30, y: pill.y + 79 };

  // [ms, action] — the same messages the app's main process sends the overlay.
  // Camera shots (stage coordinates, zoom): what the viewer should be reading at each moment.
  const SHOT = {
    wide: [W / 2, H / 2, 1],
    talk: [W / 2, 640, 1.6],
    tasks: [390, 392, 1.45],
    mail: [1000, 428, 1.42],
  };
  const cam = (shot, ms) => desk(`cam(${shot.join(', ')}, ${ms ?? 1100})`);

  // [ms, action] — the companion's lines are the same messages the app's main process sends the overlay.
  const timeline = [
    [0, () => { ov({ kind: 'init', idleMode: 'hide', phase: 'idle', platform: 'linux' }); cam(SHOT.wide, 0); }],
    [2700, () => desk('hideIntro()')],
    [3100, () => cam(SHOT.talk, 1000)],
    [3400, () => { desk('hold(true)'); ov({ kind: 'move', ...listen, how: 'jump' }); ov({ kind: 'phase', phase: 'listening' }); ov({ kind: 'caption', text: 'Listening… let go to send', ttlMs: 3100 }); }],
    [3600, () => desk(`say(${JSON.stringify('Add “Record the demo” to my launch list, tick off the PR review, then send Dana the weekly update')}, 2700)`)],
    [6700, () => { desk('hold(false)'); ov({ kind: 'phase', phase: 'thinking' }); ov({ kind: 'caption', text: 'Got it…', ttlMs: 1000 }); }],
    [7100, () => { desk('unsay()'); cam(SHOT.tasks, 1200); }],
    [7700, () => { ov({ kind: 'phase', phase: 'working' }); ov({ kind: 'caption', text: 'Adding “Record the demo”', ttlMs: 2600 }); ov({ kind: 'move', ...input, how: 'fly', phase: 'aim' }); }],
    [8500, () => { ov({ kind: 'move', ...input, how: 'fly', phase: 'click' }); desk('focusInput()'); }],
    [8700, () => desk(`type(${JSON.stringify('Record the demo')}, 750)`)],
    [9700, () => ov({ kind: 'move', ...addBtn, how: 'fly', phase: 'click' })],
    [10250, () => { desk(`press('addBtn')`); desk(`addTask(${JSON.stringify('Record the demo')})`); }],
    [11000, () => { ov({ kind: 'caption', text: 'Ticking off the PR review', ttlMs: 1600 }); ov({ kind: 'move', ...box1, how: 'fly', phase: 'click' }); }],
    [11800, () => desk(`check('t1')`)],
    [12400, () => { ov({ kind: 'phase', phase: 'thinking' }); ov({ kind: 'caption', text: 'Now the email to Dana', ttlMs: 1300 }); cam(SHOT.mail, 1300); }],
    [13200, () => { ov({ kind: 'phase', phase: 'working' }); ov({ kind: 'move', ...send, how: 'fly', phase: 'aim' }); }],
    [14000, () => {
      ov({ kind: 'phase', phase: 'waiting' });
      ov({ kind: 'confirm', id: 'c1', x: send.x, y: send.y, deadline: ORIGIN + clock + 30_000, timeoutMs: 30_000, title: 'Send the email to Dana?', detail: '“Weekly update” to dana@acme.dev' });
    }],
    [14700, () => { desk(`youJump(${W - 30}, ${H - 60})`); desk(`you(${W - 30}, ${H - 60})`); }],
    [14850, () => desk(`you(${now.x}, ${now.y})`)],
    [15750, () => desk(`youClick(${now.x}, ${now.y})`)],
    [15900, () => ov({ kind: 'confirm-update', id: 'c1', state: 'answering', countdown: 'Going ahead…' })],
    [16250, () => { ov({ kind: 'confirm-done', id: 'c1', by: 'user', allow: true }); ov({ kind: 'phase', phase: 'working' }); desk(`you(${now.x + 60}, ${now.y + 120}, false)`); }],
    [16500, () => { ov({ kind: 'move', ...send, how: 'fly', phase: 'click' }); desk(`press('sendBtn')`); }],
    [16750, () => desk('sent()')],
    // Pull back to the whole desktop: the task added and ticked off, the email sent.
    [17400, () => cam(SHOT.wide, 1300)],
    [17700, () => { ov({ kind: 'phase', phase: 'done' }); ov({ kind: 'caption', text: 'Done: added the task, ticked off the review and sent Dana the update', ttlMs: 3000, tone: 'ok' }); }],
    [20600, () => desk('showOutro()')],
  ];

  const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', `${VW}x${VH}`, '-r', String(FPS), '-i', '-',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', '-preset', 'slow', '-movflags', '+faststart', `${OUT}.mp4`], { stdio: ['pipe', 'inherit', 'inherit'] });
  const done = new Promise((ok, no) => ff.on('close', (c) => (c === 0 ? ok() : no(new Error(`ffmpeg exited ${c}`)))));

  // Both pages' clocks: the desktop and the overlay in it step together, a frame at a time.
  const overlayFrame = () => win.webContents.mainFrame.frames.find((f) => f.url.startsWith('app:'));
  const step = (ms) => Promise.all([js(`__vclock.advance(${ms})`), overlayFrame().executeJavaScript(`__vclock.advance(${ms})`)]);

  let next = 0;
  const frames = Math.round((LENGTH / 1000) * FPS);
  const started = performance.now();
  for (let i = 0; i < frames; i++) {
    const due = (i * 1000) / FPS;
    while (next < timeline.length && timeline[next][0] <= due) { await timeline[next][1](); next++; }
    await step(1000 / FPS);
    clock = due + 1000 / FPS;
    await paint();
    if (!latest) continue;
    let img = latest;
    const s = img.getSize();
    if (s.width !== VW || s.height !== VH) img = img.resize({ width: VW, height: VH });
    if (!ff.stdin.write(img.toBitmap())) await new Promise((ok) => ff.stdin.once('drain', ok));
    if (i % 150 === 0) console.log(`frame ${i}/${frames} (${Math.round((performance.now() - started) / 1000)} s)`);
    for (const t of SNAP) if (Math.abs(due - t) < 1000 / FPS / 2) {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(`${OUT}-snap-${t}.png`, img.toPNG());
    }
  }
  ff.stdin.end();
  await done;

  // The README's GIF (smaller, 12 fps: the camera moves, so every frame differs) and a poster frame.
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', `${OUT}.mp4`, '-vf',
    'fps=12,scale=820:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle',
    `${OUT}.gif`]);
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-ss', '15.2', '-i', `${OUT}.mp4`, '-frames:v', '1', '-q:v', '3', `${OUT}-poster.jpg`]);
  console.log(`wrote ${OUT}.mp4, .gif and -poster.jpg`);
  app.quit();
});
