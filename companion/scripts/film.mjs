// Render the screen agent's film (docs/assets/screen-agent-film.mp4 and a poster): a longer tour of
// what the screen agent does, chapter by chapter. Like scripts/video.mjs, the companion you see
// (cursor, trail, captions, confirmation pills) is the app's real overlay page, sent the messages
// the app's main process sends it; the desktop, its apps and the titles are made up
// (scripts/film/), and no model is called. Nothing is shown on or captured from your screen.
//
// The film directs itself on the page's virtual clock (scripts/video/vclock.cjs); this steps that
// clock one frame at a time and records each frame, so any machine renders the same film.
// Needs ffmpeg (and a display, e.g. xvfb-run, on Linux).
//
//   cd companion && npx electron scripts/film.mjs [--out ../docs/assets/screen-agent-film]

import { app, BrowserWindow, nativeTheme, protocol } from 'electron';
import { spawn, execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CSP, contentType, resolveAppUrl } from '../src/lib/approute.js';
import { placePill } from '../src/lib/coords.js';
import { registerScheme, pageUrl } from '../src/main/windows.js';

const here = import.meta.dirname;
const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
const OUT = arg('--out', join(here, '..', '..', 'docs', 'assets', 'screen-agent-film'));
// Laid out at 1280×720 and painted at 1.5×: a 1920×1080 film.
// --preview: a quick, small, choppy cut to check the edit (same timing).
const PREVIEW = process.argv.includes('--preview');
const W = 1280; const H = 720; const SCALE = PREVIEW ? 0.5 : 1.5; const FPS = PREVIEW ? 10 : 30;
const VW = W * SCALE; const VH = H * SCALE;
const MAX = 180_000; // a guard: the film says when it is done

registerScheme();
app.commandLine.appendSwitch('force-device-scale-factor', String(SCALE));
app.disableHardwareAcceleration();

// The app's pages, served as the app serves them, except that the film's page may frame the
// overlay (the app itself never lets anything frame its pages: frame-ancestors 'none').
const FILM_CSP = CSP.split('; ').filter((d) => !d.startsWith('frame-ancestors')).join('; ');
function serveForFilm() {
  const dirs = { rendererDir: join(here, '..', 'src', 'renderer'), libDir: join(here, '..', 'src', 'lib') };
  protocol.handle('app', async (request) => {
    const file = resolveAppUrl(request.url, dirs);
    if (!file) return new Response('Not found', { status: 404 });
    return new Response(await readFile(file), { headers: { 'content-type': contentType(file), 'content-security-policy': FILM_CSP } });
  });
}

app.whenReady().then(async () => {
  serveForFilm();
  nativeTheme.themeSource = 'dark';
  const win = new BrowserWindow({
    width: W, height: H, show: false, frame: false, useContentSize: true, backgroundColor: '#000000',
    webPreferences: { offscreen: true, preload: join(here, 'video', 'overlay-preload.cjs'), nodeIntegrationInSubFrames: true, contextIsolation: true, sandbox: false, backgroundThrottling: false },
  });
  win.webContents.setFrameRate(60);
  let latest = null;
  let painted = null;
  win.webContents.on('paint', (_e, _dirty, image) => { latest = image; if (painted) { painted(); painted = null; } });
  const paint = () => new Promise((ok) => {
    const t = setTimeout(() => { painted = null; ok(); }, 250);
    painted = () => { clearTimeout(t); ok(); };
    win.webContents.invalidate();
  });
  win.webContents.on('console-message', (e) => console.log('[page]', e.message));
  await win.loadFile(join(here, 'film', 'film.html'));
  const js = (code) => win.webContents.executeJavaScript(code);
  await js(`new Promise((ok) => { const f = document.getElementById('overlay'); f.onload = ok; f.src = ${JSON.stringify(pageUrl('overlay'))}; })`);
  await js('document.fonts.ready.then(() => true)');

  // Where the overlay will put the pill the film's "you" answers (the overlay's own rule), and its
  // Now button in it.
  const { send } = await js('film.measure()');
  const pill = placePill(send, { width: 320, height: 116 }, { width: W, height: H });
  await js(`film.setPills(${JSON.stringify({ send: { x: pill.x + 320 - 12 - 30, y: pill.y + 79 } })})`);

  const overlayFrame = win.webContents.mainFrame.frames.find((f) => f.url.startsWith('app:'));
  const step = (ms) => Promise.all([js(`__vclock.advance(${ms})`), overlayFrame.executeJavaScript(`__vclock.advance(${ms})`)]);

  const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', `${VW}x${VH}`, '-r', String(FPS), '-i', '-',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', PREVIEW ? '28' : '17', '-preset', PREVIEW ? 'veryfast' : 'slow', '-tune', 'animation', '-movflags', '+faststart', `${OUT}.mp4`], { stdio: ['pipe', 'inherit', 'inherit'] });
  const done = new Promise((ok, no) => ff.on('close', (c) => (c === 0 ? ok() : no(new Error(`ffmpeg exited ${c}`)))));

  await js('void film.play()');
  const started = performance.now();
  const max = Math.round((MAX / 1000) * FPS);
  for (let i = 0; i < max; i++) {
    await step(1000 / FPS);
    await paint();
    if (latest) {
      let img = latest;
      const s = img.getSize();
      if (s.width !== VW || s.height !== VH) img = img.resize({ width: VW, height: VH });
      if (!ff.stdin.write(img.toBitmap())) await new Promise((ok) => ff.stdin.once('drain', ok));
    }
    if (i % (FPS * 10) === 0) console.log(`${(i / FPS).toFixed(0)} s of film (${Math.round((performance.now() - started) / 1000)} s)`);
    if (await js('film.done')) break;
  }
  ff.stdin.end();
  await done;
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-ss', '7.6', '-i', `${OUT}.mp4`, '-frames:v', '1', '-q:v', '3', `${OUT}-poster.jpg`]);
  console.log(`wrote ${OUT}.mp4 and -poster.jpg`);
  app.quit();
});
