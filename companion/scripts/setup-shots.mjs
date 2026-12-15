// Pictures of the companion's setup for the README (docs/assets/companion-setup.jpg): the real
// setup page, rendered offscreen with made-up answers (scripts/video/setup-preload.cjs), three of
// its steps side by side. Nothing is shown on or captured from your screen. Needs ffmpeg.
//
//   cd companion && npx electron scripts/setup-shots.mjs [--out ../docs/assets/companion-setup.jpg]

import { app, BrowserWindow, nativeTheme } from 'electron';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerScheme, serveApp, pageUrl } from '../src/main/windows.js';

const here = import.meta.dirname;
const i = process.argv.indexOf('--out');
const OUT = i > 0 ? process.argv[i + 1] : join(here, '..', '..', 'docs', 'assets', 'companion-setup.jpg');
const STEPS = [0, 2, 4]; // welcome, model, try it
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

registerScheme();
app.commandLine.appendSwitch('force-device-scale-factor', '1');

app.whenReady().then(async () => {
  serveApp();
  nativeTheme.themeSource = 'dark';
  const win = new BrowserWindow({ width: 900, height: 640, show: false, frame: false, useContentSize: true,
    webPreferences: { offscreen: true, preload: join(here, 'video', 'setup-preload.cjs'), contextIsolation: true, sandbox: false } });
  await win.loadURL(pageUrl('onboarding'));
  const dir = mkdtempSync(join(tmpdir(), 'headagent-shots-'));
  try {
    const files = [];
    for (const s of STEPS) {
      await win.webContents.executeJavaScript(`document.querySelectorAll('#nav li')[${s}].click()`);
      await sleep(s === 0 ? 3600 : 1700); // the welcome film: catch the pill
      if (s === 4) { await win.webContents.executeJavaScript(`document.getElementById('tryBtn').click()`); await sleep(1200); }
      const f = join(dir, `s${s}.png`);
      writeFileSync(f, (await win.webContents.capturePage()).toPNG());
      files.push(f);
    }
    // Side by side on the same dark stage, with a gap.
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...files.flatMap((f) => ['-i', f]), '-filter_complex',
      '[0]pad=iw+24:ih:0:0:color=0x07080c[a];[1]pad=iw+24:ih:0:0:color=0x07080c[b];[a][b][2]hstack=inputs=3,pad=iw+48:ih+48:24:24:color=0x07080c', '-q:v', '2', OUT]);
    console.log(`wrote ${OUT}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    app.quit();
  }
});
