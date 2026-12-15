#!/usr/bin/env node
// Render the promo video (docs/assets/promo.mp4 + promo.gif) from headagent's own screens:
// the intro, the home screen, the start screen, the lead's questions, the live dashboard
// (the simulated demo team), steering, a task's detail view, shipping, and an end card.
// Needs Chrome/Chromium (CHROME=/path) and ffmpeg.
//
//   node scripts/promo.mjs [--out docs/assets/promo]

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { App, homeScreen } from '../src/app.js';
import { frameLines } from '../src/intro.js';
import { box, cut, PALETTE, theme, VENDORS } from '../src/theme.js';
import { demoRun, renderDashboard, renderDetail, selectables } from '../src/tui.js';
import { VERSION } from '../src/version.js';

const COLS = 118;
const ROWS = 32;
const T = theme('truecolor');
const outBase = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : fileURLToPath(new URL('../docs/assets/promo', import.meta.url));
const frames = []; // { text, ms }
const add = (text, ms) => frames.push({ text, ms });
const pad = (lines) => { const l = [...lines]; while (l.length < ROWS) l.push(''); return l.slice(0, ROWS).join('\n'); };
const prompt = (s, cursor = true) => `${T.green('~/my-app')} ${T.muted('$')} ${s}${cursor ? T.accent('▌') : ''}`;

// 1. typing `headagent`
for (let i = 0; i <= 9; i++) add(pad(['', prompt('headagent'.slice(0, i))]), 70);
add(pad(['', prompt('headagent', false)]), 300);

// 2. the intro, agents checking in
const agents = [
  { id: 'claude', label: 'Claude Code', status: 'ready', version: '2.1', detail: 'Claude account', at: 700 },
  { id: 'codex', label: 'Codex CLI', status: 'ready', version: '0.175', detail: 'signed in with ChatGPT', at: 850 },
  { id: 'antigravity', label: 'Antigravity', status: 'ready', version: '1.5', detail: '80% of weekly quota left', at: 1150 },
  { id: 'opencode', label: 'OpenCode', status: 'ready', version: '1.18', detail: 'local model via vLLM', at: 1000 },
  { id: 'copilot', label: 'Copilot CLI', status: 'ready', version: '1.0', detail: 'GitHub account', at: 1250 },
];
for (let t = 0; t <= 1500; t += 50) add(pad(['', ...frameLines(t, { first: true, agents, version: VERSION, width: COLS, T })]), 50);
add(pad(['', ...frameLines(1600, { first: true, agents, version: VERSION, width: COLS, T })]), 900);

// 3. the home screen
const out = { columns: COLS + 1, rows: ROWS, write() {}, on() {}, off() {} };
const app = new App('/home/you/my-app', { version: VERSION, out, input: { isTTY: false } });
app.data.runs = () => [];
app.data.branch = () => 'main';
app.data.agents = () => agents.map((a) => ({ ...a, installed: true }));
app.data.sessions = () => [];
app.data.bundle = () => ({ drift: [] });
app.data.readiness = Object.fromEntries(agents.map((a) => [a.id, a]));
app.push(homeScreen());
add(app.render(), 1400);
for (const k of ['\u001b[B', '\u001b[B', '\u001b[A', '\u001b[A']) { app.onKey(k); add(app.render(), 260); }
add(app.render(), 500);

// 4. the start screen (as the real one prints it)
const step = (n, title) => `${T.muted(`STEP ${n}/6`)}  ${T.accent('●'.repeat(n))}${T.faint('○'.repeat(6 - n))}  ${T.bold(title)}`;
const goal = 'Add rate limiting to the public API and a retry banner in the web app';
const wiz = [];
const show = (ms) => add(pad(['', ...wiz]), ms);
wiz.push(step(1, 'What should the team do?'), `${T.accent('›')} `);
for (let i = 0; i <= goal.length; i += 4) { wiz[wiz.length - 1] = `${T.accent('›')} ${goal.slice(0, i)}${T.accent('▌')}`; show(40); }
wiz[wiz.length - 1] = `${T.accent('›')} ${goal}`;
wiz.push('', `${step(2, 'Who leads?')} ${T.muted('it plans, assigns and reviews')}  ${T.accent('Claude Code · claude-fable-5-2')}`); show(700);
wiz.push('', `${step(3, 'Who is on the team?')}  ${T.accent('Codex CLI · gpt-6-luna, Antigravity · gemini-4-hydrogen-medium, OpenCode · ollama/qwen2.5-coder:14b')}`); show(800);
wiz.push('', `${step(4, 'An auditor?')} ${T.muted('a second opinion on the lead\'s result')}  ${T.accent('Codex CLI · gpt-6-luna')}`); show(600);
wiz.push('', step(5, 'How should they work?'), `${T.accent('?')} ${T.bold('Let the writers work at the same time, each in its own git worktree?')} ${T.faint('Y/n')} y`, `${T.accent('?')} ${T.bold('Let the lead ask you about the goal first, so nothing is guessed?')} ${T.faint('Y/n')} y`, `${T.accent('?')} ${T.bold('Do you approve the lead\'s plan before anyone works?')} ${T.faint('y/N')} y`); show(1000);
const org = [
  `${T.magenta('◎')} ${T.bold('auditor')}  ${T.vendor('codex', 'Codex CLI · gpt-6-luna')}  ${T.muted('— audits the lead\'s final result')}`,
  `${T.accent('★')} ${T.bold('lead')}  ${T.vendor('claude', 'Claude Code · claude-fable-5-2')}`,
  `${T.faint('├─')} backend  ${T.vendor('codex', 'Codex CLI · gpt-6-luna')}  ${T.faint('[write]')}`,
  `${T.faint('├─')} frontend  ${T.vendor('antigravity', 'Antigravity · gemini-4-hydrogen-medium')}  ${T.faint('[write]')}`,
  `${T.faint('└─')} docs  ${T.vendor('opencode', 'OpenCode · ollama/qwen2.5-coder:14b')}  ${T.muted('— local model')}  ${T.faint('[write]')}`,
  '', `${T.muted('worktrees')} ${T.green('on')}  ${T.faint('·')}  ${T.muted('questions first')} ${T.green('yes')}  ${T.faint('·')}  ${T.muted('I approve the plan')} ${T.green('yes')}  ${T.faint('·')}  ${T.muted('gate')} ${T.green('npm test')}`,
];
wiz.push('', step(6, 'Your team'), ...box(T, { width: 92, title: T.muted(cut(goal, 80)), lines: org }));
show(1800);

// 5. the lead's questions
const bar = T.accent('┃');
const q = [
  '', `${T.accent('◆')} ${T.bold('lead')} ${T.muted('(claude · claude-fable-5-2)')} is reading the repo and your goal before it plans…`, '',
  `${T.pill('ROUND 1/3')} ${T.bold('The lead has 2 questions')}`, T.faint('  ⏎ accepts the recommendation · a number picks an option · ? leaves it to the lead'), '',
  `${bar} ${T.accent(T.bold('Q1'))}  ${T.bold('How should anonymous calls be limited?')}`,
  `${bar} There is no API token on public routes. Key anonymous traffic by client IP?`,
  `${bar}   ${T.accent('1')} client IP, trusting X-Forwarded-For only from configured proxies`,
  `${bar}   ${T.accent('2')} client IP from the socket only`,
  `${bar} ${T.green('★ recommended')} client IP, trusting X-Forwarded-For only from configured proxies`,
  `${bar} ${T.accent('›')} `,
];
add(pad(q), 2200);
q[q.length - 1] = `${bar} ${T.accent('›')} ${T.muted('(enter)')}`;
q.push('', `${bar} ${T.accent(T.bold('Q2'))}  ${T.bold('What limit?')}`, `${bar} ${T.green('★ recommended')} 100 requests a minute, bursts of 20`, `${bar} ${T.accent('›')} ${T.muted('(enter)')}`);
add(pad(q), 1500);
add(pad(['', `${T.bold('Brief')} ${T.muted('· agreed with lead · $0.17')}`, '', `  ${T.bold(T.accent('Acceptance criteria'))}`, `  ${T.muted('☐')} 101st request in a minute gets 429 with Retry-After`, `  ${T.muted('☐')} tokens and IPs have separate buckets; spoofed X-Forwarded-For is ignored`, `  ${T.muted('☐')} the banner is announced to screen readers without stealing focus`, `  ${T.muted('☐')} existing tests pass; new ones cover the limiter and the banner`, '', `${T.accent('?')} ${T.bold('Go with this brief?')} ${T.faint('Y/n')} y`]), 2000);

// 6. the live dashboard (the simulated demo team), steering, a detail view
const demo = demoRun({ start: 0 });
const dash = (sec, o = {}) => renderDashboard(demo.at(sec * 1000), { width: COLS, height: ROWS, color: 'truecolor', now: sec * 1000, frame: Math.round(sec * 4), interactive: true, ...o });
// 5b. the plan waits for your OK (--approve-plan): a approves it
{
  const at = demo.at(5000);
  const nodes = Object.fromEntries(Object.entries(at.run.nodes).map(([k, n]) => [k, k === 'lead' ? { ...n, status: 'waiting', task: 'waiting for you to approve the plan' } : { ...n, status: n.auditor ? n.status : 'idle', task: null }]));
  const waiting = { ...at, demo: false, root: '/home/you/my-app', run: { ...at.run, status: 'awaiting-approval', planApproval: { status: 'pending', tasks: 3 }, nodes, tasks: (at.run.tasks || []).map((t) => ({ ...t, status: 'waiting' })) }, messages: (at.messages || []).filter((m) => m.kind === 'status' || m.kind === 'plan') };
  const render = (o = {}) => renderDashboard(waiting, { width: COLS, height: ROWS, color: 'truecolor', now: 5000, frame: 20, interactive: true, steer: true, ...o });
  add(render(), 2600);
  add(render({ notice: T.green('✓ plan approved: the team starts') }), 1100);
}
for (let s = 0; s <= 12; s += 0.5) add(dash(s), 140);
const pick = selectables(demo.at(13000)).findIndex((x) => x.type === 'task' && x.id === 'T1');
add(dash(13, { selected: pick }), 900);
const msg = 'keys are per API token; fall back to client IP behind trusted proxies only';
for (let i = 0; i <= msg.length; i += 6) add(dash(13.5, { selected: pick, steer: true, compose: { to: 'backend', task: 'T1', text: msg.slice(0, i) } }), 45);
add(dash(14, { selected: pick, steer: true, notice: T.green('✉ sent to backend: it takes it in and carries on') }), 1600);
for (let s = 14; s <= 33; s += 0.5) add(dash(s, { selected: pick }), 120);
const snap = demo.at(34000);
add(renderDetail(snap, { type: 'task', id: 'T1' }, { width: COLS, height: ROWS, color: 'truecolor', now: 34000, frame: 3, tab: 0 }), 2600);
add(renderDetail(snap, { type: 'task', id: 'T1' }, { width: COLS, height: ROWS, color: 'truecolor', now: 34000, frame: 3, tab: 1 }), 1800);
for (let s = 34; s <= 57; s += 0.5) add(dash(s), 110);
add(dash(57), 1800);

// 7. approve and ship
const ship = ['', `${T.green('✓')} every writing task passed its gate ${T.muted('(npm test)')}`, `${T.bold('Result:')} ${T.green('approved')} ${T.muted('· audit by auditor: APPROVE · $1.24')}`, '',
  `${T.accent('?')} ${T.bold('The run is approved. Approve this output?')} ${T.faint('Y/n')} y`,
  `${T.accent('?')} ${T.bold('Commit this to a new branch?')} ${T.muted('(9 file(s) the team changed)')} ${T.faint('Y/n')} y`,
  `${T.accent('?')} ${T.bold('Push it and open a draft pull request?')} ${T.faint('y/N')} y`, '',
  `${T.green('✓')} committed to ${T.bold('headagent/add-rate-limiting')} ${T.muted('(only the team\'s changes)')}`,
  `${T.green('✓')} pushed · draft pull request opened`];
add(pad(ship), 2600);

// 8. end card
const cardW = 76;
const card = box(T, { width: cardW, active: true, lines: [
  '', `   ${T.pill('headagent')} ${T.muted(VERSION)}   ${T.bold('Your AI coding agents, working as one team.')}`, '',
  `   ${['claude', 'codex', 'antigravity', 'opencode', 'copilot'].map((a) => T.fg(VENDORS[a])(({ claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', opencode: 'OpenCode', copilot: 'Copilot CLI' })[a])).join(T.faint(' · '))}`,
  `   ${['grok', 'qwen', 'kiro', 'cline', 'goose'].map((a) => T.fg(VENDORS[a])(({ grok: 'Grok Build', qwen: 'Qwen Code', kiro: 'Kiro', cline: 'Cline', goose: 'Goose' })[a])).join(T.faint(' · '))}`, '',
  `   ${T.muted('try it, no agents needed:')}`, `   ${T.fg(PALETTE.text)('npx headagent team --demo')}`, '',
  `   ${T.muted('github.com/furkanyesildag/headagent')}`, ''] });
add(pad(['', '', '', '', '', '', '', ...card.map((l) => `                    ${l}`)]), 3500);

// ---- render: ANSI → SVG → PNG (Chrome) → MP4/GIF (ffmpeg)
const xterm = (n) => { if (n >= 232) { const v = 8 + 10 * (n - 232); return `rgb(${v},${v},${v})`; } const i = n - 16; const lv = [0, 95, 135, 175, 215, 255]; return n < 16 ? '#ccc' : `rgb(${lv[Math.floor(i / 36)]},${lv[Math.floor(i / 6) % 6]},${lv[i % 6]})`; };
const CW = 9; const LH = 19; const PX = 24; const PY = 22;
const W = Math.round(COLS * CW + PX * 2) + (Math.round(COLS * CW + PX * 2) % 2); const H = PY * 2 + ROWS * LH + (ROWS * LH) % 2;
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
function svg(text) {
  const o = [];
  text.split('\n').slice(0, ROWS).forEach((line, r) => {
    let st = { fg: null, bg: null, bold: false, dim: false }; let col = 0; const y = PY + r * LH + 14;
    for (const part of line.split(/(\x1b\[[0-9;]*m)/)) {
      if (!part) continue;
      const m = part.match(/^\x1b\[([0-9;]*)m$/);
      if (m) {
        const c = m[1].split(';').map(Number);
        for (let i = 0; i < c.length; i++) {
          const k = c[i];
          if (k === 0) st = { fg: null, bg: null, bold: false, dim: false };
          else if (k === 1) st = { ...st, bold: true }; else if (k === 2) st = { ...st, dim: true };
          else if (k === 22) st = { ...st, bold: false, dim: false }; else if (k === 39) st = { ...st, fg: null }; else if (k === 49) st = { ...st, bg: null };
          else if ((k === 38 || k === 48) && c[i + 1] === 2) { st = { ...st, [k === 38 ? 'fg' : 'bg']: `rgb(${c[i + 2]},${c[i + 3]},${c[i + 4]})` }; i += 4; }
          else if ((k === 38 || k === 48) && c[i + 1] === 5) { st = { ...st, [k === 38 ? 'fg' : 'bg']: xterm(c[i + 2]) }; i += 2; }
        }
        continue;
      }
      const n = [...part].length; const x = PX + col * CW;
      if (st.bg) o.push(`<rect x="${x}" y="${y - 14}" width="${n * CW + 0.5}" height="${LH}" fill="${st.bg}"/>`);
      if (part.trim()) o.push(`<text x="${x}" y="${y}" fill="${st.fg || '#d8dee9'}"${st.bold ? ' font-weight="700"' : ''}${st.dim ? ' opacity="0.55"' : ''} xml:space="preserve">${esc(part)}</text>`);
      col += n;
    }
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><style>text{font-family:'DejaVu Sans Mono',Menlo,monospace;font-size:15px}</style><rect width="${W}" height="${H}" fill="#14171f"/>${o.join('')}</svg>`;
}

const chrome = process.env.CHROME || ['google-chrome', 'chromium', 'chromium-browser'].find((b) => { try { execFileSync('which', [b], { stdio: 'ignore' }); return true; } catch { return false; } });
if (!chrome) { console.error('Chrome/Chromium not found: set CHROME=/path/to/chrome'); process.exit(1); }
const dir = mkdtempSync(join(tmpdir(), 'headagent-promo-'));
// Identical consecutive frames are merged so Chrome renders each picture once.
const merged = [];
for (const f of frames) { const last = merged[merged.length - 1]; if (last && last.text === f.text) last.ms += f.ms; else merged.push({ ...f }); }
const list = [];
merged.forEach((f, i) => {
  const s = join(dir, `f${String(i).padStart(4, '0')}.svg`); const p = s.replace('.svg', '.png');
  writeFileSync(s, svg(f.text));
  execFileSync(chrome, ['--headless=new', '--disable-gpu', '--hide-scrollbars', `--window-size=${W},${H}`, `--screenshot=${p}`, `file://${s}`], { stdio: 'ignore' });
  list.push(`file '${p}'\nduration ${(f.ms / 1000).toFixed(3)}`);
  if (i % 20 === 0) process.stderr.write(`frame ${i + 1}/${merged.length}\n`);
});
list.push(`file '${join(dir, `f${String(merged.length - 1).padStart(4, '0')}.png`)}'`);
writeFileSync(join(dir, 'list.txt'), list.join('\n'));
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', join(dir, 'list.txt'), '-vf', 'fps=30,format=yuv420p', '-c:v', 'libx264', '-crf', '20', '-movflags', '+faststart', `${outBase}.mp4`]);
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', `${outBase}.mp4`, '-vf', 'fps=12,scale=900:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=bayer:bayer_scale=4', `${outBase}.gif`]);
rmSync(dir, { recursive: true, force: true });
console.log(`wrote ${outBase}.mp4 and ${outBase}.gif (${merged.length} pictures, ${(frames.reduce((a, f) => a + f.ms, 0) / 1000).toFixed(1)} s)`);
