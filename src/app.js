// The interactive app: `headagent` in a terminal. A home screen with numbered sections
// (1–9 jump straight there), each a full-screen view with the same header and key bar,
// Esc to go back. Anything that needs the normal terminal (the start wizard, the live
// dashboard, a launched agent) suspends the app and comes back to it afterwards.

import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { basename, join } from 'node:path';
import { hasBundle } from './bundle.js';
import { latestRun, readState } from './bus.js';
import { manifestOf } from './orchestrate.js';
import { checkBundle } from './ops.js';
import { installedAgents } from './runners.js';
import { agentLabel, listSessions } from './sessions/index.js';
import { TOPICS } from './guide.js';
import { box, columns, cut, keyBar, pad, padLeft, PALETTE, stripAnsi, theme, VENDORS, vlen } from './theme.js';
import { inputScreen, lookScreen, newRunScreen, openConversation, quickTaskScreen, relayScreen, settingsScreen, skillsScreen } from './flow.js';
import { projectSkills } from './skills.js';
import { modelsByAgent } from './models.js';
import { syncBundle } from './ops.js';
import { appendMemory } from './bundle.js';
import { doctor, setup } from './setup.js';
import { adoptConversation, isStale, recoverRun, repoConversations } from './team.js';
import { conversationRel, readConversation } from './conversation.js';
import { pendingAsks } from './approvals.js';

const safe = (fn, d) => { try { return fn(); } catch { return d; } };

const ESC = '\x1b[';
const SPIN = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';

// ---------------------------------------------------------------- data (cached, cheap)

function cached(fn, ttl = 2000) {
  let at = 0; let value;
  const get = () => { if (Date.now() - at > ttl) { try { value = fn(); } catch { value = undefined; } at = Date.now(); } return value; };
  get.reset = () => { at = 0; };
  return get;
}

function gitBranch(cwd) {
  try { return execFileSync('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
}

/** Every run we know about: live ones from the bus state, older ones from their timelines. */
export function listRuns(cwd) {
  // A run whose app or terminal was closed mid-way is closed here, so it shows (and continues) as stopped.
  const live = Object.values(readState(cwd).runs || {}).map((r) => { if (!isStale(r)) return r; try { return recoverRun(cwd, r.id) || r; } catch { return r; } });
  const dir = join(cwd, '.headagent', 'runs');
  const seen = new Set(live.map((r) => r.id));
  const old = [];
  if (existsSync(dir)) {
    for (const f of readdirSync(dir)) {
      const m = f.match(/^(.+)\.timeline\.jsonl$/);
      if (!m || seen.has(m[1])) continue;
      try {
        const lines = readFileSync(join(dir, f), 'utf8').trim().split('\n');
        const last = JSON.parse(lines[lines.length - 1]).run;
        if (last?.goal) old.push(last);
      } catch { /* skip unreadable */ }
    }
  }
  // Most recently active first: a conversation continued today comes before one started today.
  return [...live, ...old].filter((r) => r.goal).sort((a, b) => lastActive(b) - lastActive(a));
}

/** When a run (a conversation) was last active: its latest follow-up, its end, or its start. */
export const lastActive = (r) => Math.max(Date.parse(r.started || 0) || 0, Date.parse(r.ended || 0) || 0, Date.parse(r.followUps?.at(-1)?.at || 0) || 0);

const STATUS_TEXT = { ready: 'ready', signin: 'needs sign-in', missing: 'not installed', unknown: 'couldn\'t confirm sign-in' };
const statusText = (r) => [STATUS_TEXT[r.status] || r.status, r.detail].filter(Boolean).join(' · ');

const ago = (iso) => {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
};

const STATUS_PILL = { approved: ['APPROVED', 'green'], done: ['DONE', 'green'], failed: ['FAILED', 'red'], 'audit-rejected': ['REJECTED', 'red'], 'changes-requested': ['CHANGES', 'yellow'], interrupted: ['STOPPED', 'yellow'] };
const runPill = (T, r) => {
  if (!r.ended) return T.pill('RUNNING', PALETTE.yellow);
  const [label, col] = STATUS_PILL[r.status] || [String(r.status || '?').toUpperCase(), 'muted'];
  return T.pill(label, PALETTE[col] || PALETTE.muted);
};

const titles = new Map();
/** The first thing the human asked in a transcript, as its title (best effort, first 256 KB). */
export function sessionTitle(path) {
  if (titles.has(path)) return titles.get(path);
  let title = '';
  try {
    const fd = openSync(path, 'r');
    const buf = Buffer.alloc(262144);
    const n = readSync(fd, buf, 0, buf.length, 0);
    closeSync(fd);
    for (const line of buf.toString('utf8', 0, n).split('\n')) {
      let j; try { j = JSON.parse(line); } catch { continue; }
      const parts = [];
      const m = j.message || j.payload || j;
      if ((j.type === 'user' || m.role === 'user' || m.type === 'user_message') && !j.isMeta) {
        const c = m.content ?? m.message;
        if (typeof c === 'string') parts.push(c);
        else if (Array.isArray(c)) for (const x of c) if (x?.text) parts.push(x.text);
      }
      const text = parts.join(' ').trim();
      if (text && !text.startsWith('<') && !/^#?\s*(AGENTS\.md|environment_context)/i.test(text)) { title = text.replace(/\s+/g, ' ').slice(0, 200); break; }
    }
  } catch { /* unreadable */ }
  titles.set(path, title);
  return title;
}

const fromTeam = (s) => (/coordinated by headagent|INDEPENDENT AUDITOR|the LEAD of this team/.test(sessionTitle(s.path)) ? 1 : 0);

// ---------------------------------------------------------------- the app

export class App {
  constructor(cwd, { commands = {}, version = '', out = process.stdout, input = process.stdin, onboard = null } = {}) {
    this.cwd = cwd;
    this.commands = commands;
    this.version = version;
    this.out = out;
    this.input = input;
    this.onboard = onboard;
    this.T = theme(true);
    this.stack = [];
    this.frame = 0;
    this.flash = null; // a one-line message in the key bar
    this.done = false;
    this.data = {
      branch: cached(() => gitBranch(cwd), 10_000),
      runs: cached(() => listRuns(cwd)),
      agents: cached(() => installedAgents(manifestOf(cwd)), 30_000),
      readiness: null, // filled in the background when onboard.js is available
      sessions: cached(() => listSessions(cwd), 10_000),
      bundle: cached(() => (hasBundle(cwd) ? { drift: checkBundle(cwd) } : null), 5000),
    };
  }

  get width() { return Math.max(40, (this.out.columns || 100) - 1); } // one spare column: never trigger a wrap
  get height() { return Math.max(16, this.out.rows || 30); }
  get top() { return this.stack[this.stack.length - 1]; }

  push(screen) { screen.sel ??= 0; screen.scroll ??= 0; this.stack.push(screen); this.paint(); }
  pop() { if (this.stack.length > 1) { this.stack.pop(); this.paint(); } }
  say(msg) { this.flash = { msg, at: Date.now() }; this.paint(); }

  // ---- terminal handling
  enter() {
    this.out.write(`${ESC}?1049h${ESC}?25l`);
    if (this.input.isTTY && this.input.setRawMode) { this.input.setRawMode(true); this.input.resume(); this.input.on('data', this.onKey); }
  }
  leave() {
    if (this.input.isTTY && this.input.setRawMode) { this.input.off('data', this.onKey); this.input.setRawMode(false); this.input.pause(); }
    this.out.write(`${ESC}?25h${ESC}?1049l`);
  }

  /** Give the terminal back for something interactive, then come back. */
  async suspend(fn, { pauseAfter = true } = {}) {
    this.leave();
    this.out.write(`${ESC}2J${ESC}H`); // start the interactive part on a clean screen
    this.suspended = true;
    let cancelled = false;
    try { await fn(); } catch (e) { cancelled = Boolean(e?.cancelled); if (!cancelled) console.error(`${this.T.red('error')} ${e.message}`); }
    if (pauseAfter && !cancelled && this.input.isTTY) await waitKey(this.input, this.out, this.T);
    this.suspended = false;
    Object.values(this.data).forEach((d) => d?.reset?.());
    this.enter();
    this.paint();
  }

  /**
   * Keys that arrive together (a held arrow key, fast typing, a slow terminal, a paste) come in one
   * chunk: split it into keys, so none is lost, and paint once at the end. Typed text stays one
   * piece where you are typing, so a paste goes in at once.
   */
  onKey = (buf) => {
    const str = String(buf);
    // Where you type, a chunk without escape sequences is typed or pasted text: it goes in whole
    // (its line breaks become spaces), and only an Enter at its very end still sends it.
    if (this.top?.typing && str.length > 1 && /[^\x00-\x1f\x7f]/.test(str) && !/[\x1b\x7f\b]/.test(str)) {
      const body = /[^\r\n]\r$/.test(str) && !/[\r\n]/.test(str.slice(0, -1)) ? str.slice(0, -1) : str;
      this.batch = true;
      try { this.onOneKey(body); if (body !== str) this.onOneKey('\r'); } finally { this.batch = false; }
      this.paint();
      return;
    }
    const keys = str.length <= 1 ? [str] : str.match(/\x1b\[[0-9;?]*[A-Za-z~]|\x1bO[A-Za-z]|\x1b|\r\n|[\x00-\x1f\x7f]|[^\x00-\x1f\x7f\x1b]+/g) || [];
    this.batch = true;
    try {
      for (const k of keys) {
        if (this.done || this.suspended) break;
        const one = k === '\x1bOA' ? '\x1b[A' : k === '\x1bOB' ? '\x1b[B' : k === '\x1bOC' ? '\x1b[C' : k === '\x1bOD' ? '\x1b[D' : k;
        const typing = Boolean(this.top?.typing);
        for (const x of typing || one.length === 1 || one.startsWith('\x1b') ? [one] : [...one]) this.onOneKey(x);
      }
    } finally { this.batch = false; }
    this.paint();
  };

  onOneKey(key) {
    const s = this.top;
    if (!s) return;
    if (key === '\u0003' || (key === 'q' && !s.typing)) {
      // A team working in this window stops when it closes: ask first, and say how to pick it up.
      const working = [...(this.jobs || [])].some((j) => !j.finished);
      if (working && !(this.quitArmed && Date.now() - this.quitArmed < 5000)) {
        this.quitArmed = Date.now();
        this.say(this.T.yellow(`A team is working in this window: quitting stops it. ${key === 'q' ? 'q' : 'Ctrl+C'} again to quit anyway; continue it later from Conversations.`));
        return;
      }
      this.done = true; this.resolve?.(); return;
    }
    if (s.onKey?.(key, this) === true) { this.paint(); return; }
    const items = s.items ? s.items(this) : [];
    const n = items.length;
    if (key === '\u001b[A' || key === 'k') { s.sel = n ? (s.sel - 1 + n) % n : 0; s.scroll = Math.max(0, (s.scroll || 0) - (n ? 0 : 1)); }
    else if (key === '\u001b[B' || key === 'j') { s.sel = n ? (s.sel + 1) % n : 0; if (!n) s.scroll = (s.scroll || 0) + 1; }
    else if (key === '\u001b[5~') s.scroll = Math.max(0, (s.scroll || 0) - 10);
    else if (key === '\u001b[6~' || key === ' ') s.scroll = (s.scroll || 0) + 10;
    else if (key === '\r' || key === '\n' || key === '\u001b[C') { const it = items[s.sel]; if (it?.run) { it.run(this); return; } }
    else if (key === '\u001b' || key === '\u007f' || key === '\u001b[D') { if (this.stack.length > 1) { this.pop(); return; } }
    else if (key === '?') { this.push(helpScreen()); return; }
    else {
      const hit = items.find((it) => it.key && it.key === key);
      if (hit) { s.sel = items.indexOf(hit); hit.run?.(this); return; }
    }
    this.paint();
  }

  paint() {
    if (this.batch || this.suspended || this.done || !this.top) return;
    const screen = this.render();
    this.out.write(`${ESC}H${screen.split('\n').map((l) => `${l}${ESC}K`).join('\n')}${ESC}J`);
  }

  render() {
    const { T, width: W, height: H } = this;
    const s = this.top;
    const crumbs = this.stack.map((x) => x.title).filter(Boolean);
    const brand = `${T.depth ? T.pill('headagent', PALETTE.brand) : 'headagent'} ${T.faint(this.version)}`;
    const where = `${crumbs.map((c, i) => (i === crumbs.length - 1 ? T.bold(c) : T.muted(c))).join(T.faint(' › '))}`;
    const repo = `${T.muted(basename(this.cwd))}${this.data.branch() ? T.faint(` · ${this.data.branch()}`) : ''}`;
    const left = `${brand}  ${where}`;
    const header = `${pad(left, W - vlen(repo) - 1)} ${repo}`;
    const bodyH = H - 2;
    const lines = s.render(this, W, bodyH);
    while (lines.length < bodyH) lines.push('');
    const flash = this.flash && Date.now() - this.flash.at < 6000 ? this.flash.msg : '';
    const keys = s.keys ? s.keys(this) : [['↑↓', 'move'], ['enter', 'open'], ...(this.stack.length > 1 ? [['esc', 'back']] : []), ['?', 'help'], ['q', 'quit']];
    // A message wins over the key hints when both don't fit.
    const bar = flash && vlen(flash) + 40 > W ? ` ${cut(flash, W - 2)}` : keyBar(T, keys, flash, W);
    return [header, ...lines.slice(0, bodyH), bar].map((l) => cut(l, W)).join('\n');
  }

  async run(first) {
    this.enter();
    const onResize = () => this.paint();
    this.out.on?.('resize', onResize);
    const tick = setInterval(() => { this.frame++; if (this.top?.live) this.paint(); }, 500);
    const restore = () => this.leave();
    process.once('exit', restore);
    if (!this.stack.length) this.push(homeScreen());
    if (first) this.push(first);
    await new Promise((resolve) => { this.resolve = resolve; });
    clearInterval(tick);
    this.out.off?.('resize', onResize);
    process.off('exit', restore);
    this.leave();
  }
}

function waitKey(input, out, T) {
  return new Promise((resolve) => {
    out.write(`\n${T.muted('Press any key to go back to headagent…')}`);
    input.setRawMode?.(true); input.resume();
    input.once('data', () => { input.setRawMode?.(false); input.pause(); resolve(); });
  });
}

// ---------------------------------------------------------------- screen helpers

/** A numbered menu on the left, a preview of the picked item on the right. */
export function menuScreen({ title, intro, items, keys }) {
  return {
    title,
    live: true,
    items: (app) => items(app),
    keys,
    render(app, W, H) {
      const { T } = app;
      const list = this.items(app);
      const wide = W >= 100;
      const LW = wide ? Math.min(58, Math.floor(W * 0.46)) : W;
      const rows = [];
      if (intro) rows.push(...[].concat(intro(app, LW - 4)), '');
      const firstRow = rows.length;
      // Narrow terminals show each item's hint under it while there is room, and only for the pick when there isn't.
      const roomy = H - 2 - rows.length >= list.length * 2;
      let selRow = -1;
      for (const [i, it] of list.entries()) {
        const badge = it.badge ? ` ${it.badge}` : '';
        if (i === this.sel) selRow = rows.length;
        rows.push(`${T.accent(T.bold(it.key || ' '))}  ${T.bold(it.label)}${badge}`);
        if (!wide && it.hint && (roomy || i === this.sel)) rows.push(`   ${T.muted(it.hint)}`);
      }
      const room = H - 2;
      const start = rows.length > room ? Math.max(0, Math.min(selRow - Math.floor(room / 2), rows.length - room)) : 0;
      const leftBox = box(T, { title: T.bold(title === 'Home' ? 'What do you want to do?' : title), lines: rows.slice(start, start + room), width: LW, height: H, selectRow: selRow - start, active: true });
      if (!wide) return leftBox;
      const it = list[this.sel];
      const pw = W - LW - 5;
      const prev = it ? [...(it.hint ? wrap(it.hint, pw).map((l) => T.muted(l)) : []), '', ...(it.preview ? it.preview(app, pw) : [])] : [];
      const rightBox = box(T, { title: it ? T.bold(it.label) : '', lines: prev, width: W - LW - 1, height: H });
      return columns(leftBox, rightBox, LW);
    },
  };
}

/** A list of rows with an action on Enter and a preview pane. */
function listScreen({ title, empty, rows, header, onOpen, preview, keys, onKey }) {
  return {
    title,
    live: true,
    keys,
    items: (app) => rows(app).map((r) => ({ ...r, run: (a) => onOpen?.(r, a) })),
    onKey: onKey ? function (k, app) { return onKey(k, app, this.items(app)[this.sel]); } : undefined,
    render(app, W, H) {
      const { T } = app;
      const list = this.items(app);
      const wide = preview && W >= 110;
      const LW = wide ? Math.floor(W * 0.55) : W;
      const lines = list.length ? list.map((r) => r.line) : [T.muted(empty || '(nothing here yet)')];
      const room = H - 2 - (header ? 1 : 0);
      const start = Math.max(0, Math.min(this.sel - Math.floor(room / 2), list.length - room));
      const shown = lines.slice(start, start + room);
      const leftBox = box(T, { title: T.bold(title), right: T.muted(list.length ? `${list.length}` : ''), lines: [...(header ? [T.faint(header)] : []), ...shown], width: LW, height: H, selectRow: list.length ? this.sel - start + (header ? 1 : 0) : -1, active: true });
      if (!wide) return leftBox;
      const it = list[this.sel];
      return columns(leftBox, box(T, { title: it ? T.bold(it.title || '') : '', lines: it ? preview(it, app, W - LW - 5) : [], width: W - LW - 1, height: H }), LW);
    },
  };
}

/** Scrollable text (reports, diffs, help). */
export function textScreen(title, getLines) {
  return {
    title,
    keys: () => [['↑↓', 'scroll'], ['space', 'page'], ['esc', 'back'], ['q', 'quit']],
    render(app, W, H) {
      const { T } = app;
      const all = typeof getLines === 'function' ? getLines(app, W - 4) : getLines;
      const room = H - 2;
      this.scroll = Math.max(0, Math.min(this.scroll || 0, Math.max(0, all.length - room)));
      const right = all.length > room ? T.muted(`${this.scroll + 1}–${Math.min(all.length, this.scroll + room)} of ${all.length}`) : '';
      return box(T, { title: T.bold(title), right, lines: all.slice(this.scroll, this.scroll + room), width: W, height: H, active: true });
    },
  };
}

export const wrap = (text, width, measure = vlen) => {
  const out = [];
  for (const raw of String(text || '').split('\n')) {
    const lead = raw.match(/^\s*/)[0];
    let line = '';
    for (const word of raw.trim().split(/\s+/)) {
      if (!word) continue;
      if (line && measure(lead + line + ' ' + word) > width) { out.push(lead + line); line = word; } else line = line ? `${line} ${word}` : word;
    }
    out.push(lead + line);
  }
  return out;
};

// The width a line of markdown takes once styled: ** and ` markers are not shown.
const mdLen = (x) => vlen(x.replace(/\*\*|`/g, ''));

const mdStyle = (T, l) => {
  const h = l.match(/^(\s*)#{1,6}\s+(.*)$/);
  if (h) return `${h[1]}${T.bold(T.accent(h[2]))}`;
  return l.replace(/\*\*([^*]+)\*\*/g, (_, x) => T.bold(x)).replace(/(^|[\s(])\*([^*\s][^*]*?)\*(?=[\s).,;:!?]|$)/g, (_, p, x) => `${p}${T.muted(x)}`).replace(/`([^`]+)`/g, (_, x) => T.cyan(x));
};

/** Markdown for the terminal: no front matter, aligned tables, dimmed code, styled headings and bullets. */
export function renderMarkdown(T, text, width) {
  let lines = String(text || '').replace(/\r/g, '').split('\n');
  if (lines[0] === '---') { const end = lines.indexOf('---', 1); if (end > 0) lines = lines.slice(end + 1); }
  // Hard-wrapped paragraphs and list items become one line each, so they re-wrap to the width.
  const joined = [];
  let fence = false;
  const special = (x) => !x.trim() || /^\s*(#{1,6}\s|```|\||>|[-*+]\s|\d+[.)]\s|---\s*$|<)/.test(x);
  for (const l of lines) {
    if (/^\s*```/.test(l)) fence = !fence;
    const prev = joined[joined.length - 1];
    if (!fence && !/^\s*```/.test(l) && prev !== undefined && prev.trim() && !special(l) && !/^\s*(#{1,6}\s|```|\|)/.test(prev) && !/^\s*```/.test(prev)) joined[joined.length - 1] = `${prev} ${l.trim()}`;
    else joined.push(l);
  }
  lines = joined;
  const out = [];
  let code = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*```/.test(l)) { code = !code; continue; }
    if (code) { out.push(T.muted(`  ${cut(l, width - 2)}`)); continue; }
    if (/^\s*\|/.test(l)) {
      const rows = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) { rows.push(lines[i]); i++; }
      i--;
      // Cells may hold \| (a literal bar), `code` and **bold**; the last column wraps instead of being cut.
      const cells = rows.filter((r) => !/^\s*\|[\s:|-]+\|\s*$/.test(r))
        .map((r) => r.trim().replace(/\\\|/g, '\u0000').replace(/^\||\|$/g, '').split('|').map((c) => c.trim().replace(/\u0000/g, '|')));
      const n = Math.max(...cells.map((c) => c.length));
      const shown = (c) => stripAnsi(mdStyle(T, c || ''));
      const widths = Array.from({ length: n - 1 }, (_, k) => Math.min(36, Math.max(...cells.map((c) => vlen(shown(c[k]))))));
      const lastW = Math.max(16, width - widths.reduce((x, y) => x + y, 0) - 2 * (n - 1));
      cells.forEach((c, r) => {
        const style = (x) => (r === 0 ? T.bold(stripAnsi(mdStyle(T, x))) : mdStyle(T, x));
        const head = widths.map((w, k) => pad(cut(style(c[k] || ''), w), w)).join('  ');
        const tail = wrap(c[n - 1] || '', lastW);
        tail.forEach((t, j) => out.push(`${j ? ' '.repeat(vlen(stripAnsi(head))) : head}${n > 1 ? '  ' : ''}${style(t)}`));
        if (r === 0 && cells.length > 1) out.push(T.faint('─'.repeat(Math.min(width, vlen(stripAnsi(head)) + 2 + Math.min(lastW, Math.max(...cells.map((x) => vlen(shown(x[n - 1])))))))));
      });
      continue;
    }
    // List items hang: their wrapped lines line up under the text, not under the bullet.
    // **bold** and `code` spans are marked word by word first, so a span split by the wrap keeps its style.
    const perWord = (x, m) => x.split(/(\s+)/).map((w) => (w.trim() ? `${m}${w}${m}` : w)).join('');
    const l2 = l.replace(/\*\*([^*]+)\*\*/g, (_, x) => perWord(x, '**')).replace(/`([^`]+)`/g, (_, x) => perWord(x, '`'));
    const item = l2.match(/^(\s*)([-*+]|\d+[.)])\s+/);
    const parts = item ? wrap(l2.slice(item[0].length), width - item[0].length, mdLen).map((w, k) => (k ? ' '.repeat(item[0].length) : item[0]) + w) : wrap(l2, width, mdLen);
    for (const w of parts) out.push(mdStyle(T, w.replace(/^(\s*)[-*] \[ \]/, `$1${T.muted('☐')}`).replace(/^(\s*)[-*] \[x\]/i, `$1${T.green('☑')}`).replace(/^(\s*)[-*] (?!\[)/, '$1• ')));
  }
  while (out.length && !stripAnsi(out[out.length - 1]).trim()) out.pop();
  return out;
}

const diffStyle = (T, l) => (l.startsWith('diff --git') ? T.bold(T.accent(l)) : /^(index |--- |\+\+\+ )/.test(l) ? T.faint(l) : l.startsWith('@@') ? T.cyan(l) : l.startsWith('+') ? T.green(l) : l.startsWith('-') ? T.red(l) : l);

// ---------------------------------------------------------------- screens

export function homeScreen() {
  return menuScreen({
    title: 'Home',
    intro: (app) => [app.T.muted('Press a number, or ↑↓ and enter.')],
    items: (app) => {
      const { T } = app;
      const runs = app.data.runs() || [];
      const active = runs.find((r) => !r.ended);
      const agents = (app.data.agents() || []).filter((a) => a.installed);
      const bundle = app.data.bundle();
      // The conversation you were last in, one key away: the one the team works on now, else the latest.
      const last = active || runs.find((r) => r.ended && (r.kind || 'team') === 'team') || null;
      const asking = active ? pendingAsks(active).length : 0;
      return [
        ...(last ? [{
          key: 'c', label: `${active ? 'Back to' : 'Continue'}: ${cut(last.goal, 34)}`,
          badge: asking ? T.yellow(asking > 1 ? `⚠ ${asking} ask you` : '⚠ asks you') : active ? T.yellow('● working') : T.muted(ago(new Date(lastActive(last)).toISOString())),
          hint: active ? 'The run the team is working on: its conversation, with its menu behind it (esc). Answer what an agent asks, message the lead, or watch the team.' : 'Pick up where you left off: the same lead and team, and the lead remembers the conversation. Say what is next, talk to an agent, or ship it.',
          preview: (a, w) => conversationPreview(a, last, w),
          run: (a) => openConversation(a, { runId: last.id, record: last }),
        }] : []),
        { key: '1', label: 'Start something', hint: 'Say what you want. One agent does the whole job, a second one looks at the result once; or add helpers and it leads a team.', preview: previewStart, run: (a) => a.push(newRunScreen(a)) },
        { key: '2', label: 'Watch', badge: active ? T.yellow('● running') : '', hint: 'The live dashboard: org chart, tasks, what each agent is doing. ↑↓ + Enter inside to look closer.', preview: previewWatch, run: (a) => { if (active) { const { ctl } = openConversation(a, { runId: active.id, record: active }); return ctl.watch(a); } const last = listRuns(a.cwd)[0]; return last ? openConversation(a, { runId: last.id, record: last }) : a.say(a.T.yellow('No team runs here yet: start one with 1.')); } },
        { key: '3', label: 'Conversations', badge: runs.length ? T.muted(`${runs.length}`) : '', hint: 'Every team run is a conversation you can come back to: continue it with more work or changes, talk to its agents, read the report, ship it.', preview: previewRuns, run: (a) => a.push(runsScreen()) },
        { key: '4', label: 'Agents', badge: T.muted(`${agents.length} found`), hint: 'Which agent CLIs are on this machine, their models, how to sign in, connecting headagent over MCP.', preview: previewAgents, run: (a) => a.push(agentsScreen()) },
        { key: '5', label: 'Quick task', hint: 'One task for one agent, the same question to several at once, or a plan → build → review relay.', run: (a) => a.push(quickScreen()) },
        { key: '6', label: 'Hand off a session', hint: 'Continue an unfinished Claude Code, Codex or Antigravity session in another agent.', preview: previewSessions, run: (a) => a.push(sessionsScreen()) },
        { key: '7', label: 'Rules & skills', badge: bundle ? (bundle.drift?.length ? T.yellow(`${bundle.drift.length} drifted`) : T.green('in sync')) : T.muted('not set up'), hint: 'One .headagent/ folder written out as CLAUDE.md, AGENTS.md, GEMINI.md, Cursor and Copilot rules, and the skills every agent here can use.', preview: previewRules, run: (a) => a.push(rulesScreen()) },
        { key: '8', label: 'Settings', hint: 'Your look (color theme and lines), default agents and lead, default skills, the intro animation, and checking which agents are ready again.', run: (a) => a.push(settingsScreen(a)) },
        { key: '9', label: 'Try the demo', hint: 'A simulated team run on the live dashboard. No agents, no cost.', run: (a) => a.suspend(() => a.commands.team?.({ _: [], demo: true }, a.cwd), { pauseAfter: false }) },
      ];
    },
  });
}

function previewStart(app, w) {
  const { T } = app;
  const agents = (app.data.agents() || []).filter((a) => a.installed);
  const steps = [
    ['goal', 'type what you want'],
    ['maker', 'does the whole job'],
    ['helpers', 'nobody, or a team it leads'],
    ['critic', 'one look at the result'],
    ['options', 'what it may do · questions first'],
    ['go', 'it starts'],
  ];
  return [
    ...steps.map(([label, hint], i) => `  ${T.accent(`${i + 1}`)}  ${T.bold(label)}  ${T.muted(hint)}`),
    '',
    T.bold('On this machine'),
    ...agents.map((a) => `  ${T.green('●')} ${T.fg(VENDORS[a.id] || PALETTE.text)(a.label)}`),
    '',
    ...wrap('Tip: one maker on a strong model is best for an app, a design or a feature. Add helpers for work that splits into independent parts, or to mix agents from several vendors.', w).map((l) => T.muted(l)),
  ];
}

function previewWatch(app) {
  const { T } = app;
  const r = latestRun(app.cwd);
  if (!r) return [T.muted('No team run yet. Start one with 1, or try the demo with 9.')];
  const nodes = Object.values(r.nodes || {});
  return [
    `${runPill(T, r)} ${T.muted(r.ended ? ago(r.ended) : `started ${ago(r.started)}`)}`,
    '',
    ...wrap(r.goal, 50).slice(0, 3).map((l) => T.bold(l)),
    '',
    ...nodes.slice(0, 10).map((n) => `  ${n.auditor ? T.magenta('◎') : n.depth === 0 ? T.accent('★') : T.faint('•')} ${pad(n.name, 12)} ${T.vendor(n.agent, n.label)}`),
  ];
}

function previewRuns(app) {
  const { T } = app;
  const runs = (app.data.runs() || []).slice(0, 8);
  if (!runs.length) return [T.muted('No runs yet.')];
  return runs.flatMap((r) => [`${runPill(T, r)} ${T.muted(ago(r.started))}${r.costUsd ? T.muted(` · $${r.costUsd.toFixed(2)}`) : ''}`, `  ${cut(r.goal, 50)}`, '']);
}

function previewAgents(app) {
  const { T } = app;
  const ready = app.data.readiness;
  return (app.data.agents() || []).map((a) => {
    const r = ready?.[a.id];
    const mark = !a.installed ? T.faint('✗') : r ? (r.status === 'ready' ? T.green('✓') : T.yellow(r.status === 'unknown' ? '?' : '!')) : T.faint(SPIN[app.frame % SPIN.length]);
    return `${mark} ${pad(T.fg(VENDORS[a.id] || PALETTE.text)(a.label), 20)} ${T.muted(!a.installed ? 'not installed' : r ? statusText(r) : 'checking…')}`;
  });
}

function previewSessions(app) {
  const { T } = app;
  const ss = (app.data.sessions() || []).slice(0, 8);
  if (!ss.length) return [T.muted('No agent sessions recorded for this folder yet.')];
  return ss.map((s) => `${T.vendor(s.agent, pad(agentLabel(s.agent), 12))} ${pad(T.muted(s.updatedAt ? ago(new Date(s.updatedAt).toISOString()) : ''), 11)} ${cut(sessionTitle(s.path) || s.id || '', 40)}`);
}

function previewRules(app) {
  const { T } = app;
  const b = app.data.bundle();
  if (!b) return [T.muted('This repo has no .headagent/ folder yet.'), '', T.muted('Open it and choose "Set up" to import your CLAUDE.md, AGENTS.md, Cursor and Copilot rules into one place.')];
  return b.drift?.length ? [T.yellow(`${b.drift.length} agent file(s) differ from .headagent/:`), ...b.drift.map((d) => `  ${d.path} ${T.muted(d.action || '')}`)] : [T.green('Every agent file matches .headagent/.')];
}

// ---- Runs

/** A conversation at a glance: its goal, each turn and how it ended. */
function conversationPreview(app, r, w) {
  const { T } = app;
  const turns = [{ text: r.goal, at: r.started }, ...(r.followUps || [])];
  return [
    ...wrap(r.goal, w).map((l) => T.bold(l)), '',
    `${runPill(T, r)} ${T.muted(`${turns.length} turn${turns.length > 1 ? 's' : ''}${r.costUsd ? ` · $${r.costUsd.toFixed(2)}` : ''}`)}`, '',
    ...turns.slice(-6).flatMap((t, i, all) => wrap(`${i === 0 && turns.length <= 6 ? 'goal' : 'then'}: ${t.text}`, w - 2).slice(0, 2).map((l, j) => `${j ? '  ' : T.faint('· ')}${T.muted(l)}`)),
    ...(r.leadSession ? ['', T.faint('The lead remembers this conversation.')] : r.recap ? ['', T.faint('The lead starts from its recap of this conversation.')] : []),
  ];
}

function runsScreen() {
  return listScreen({
    title: 'Conversations',
    empty: 'No conversations in this repo yet. Start one from Home → 1.',
    rows: (app) => [...(app.data.runs() || []).map((r) => {
      const { T } = app;
      const agents = [...new Set(Object.values(r.nodes || {}).map((n) => n.agent))];
      return {
        rec: r, title: cut(r.goal, 60),
        line: `${pad(runPill(T, r), 12)} ${pad(T.muted(ago(new Date(lastActive(r)).toISOString())), 12)} ${pad(r.costUsd ? `$${r.costUsd.toFixed(2)}` : '', 7)} ${agents.map((a) => T.fg(VENDORS[a] || PALETTE.text)('●')).join('')} ${r.goal}`,
      };
    }),
    // Conversations that came with the repository: a teammate's, or yours from another computer.
    ...safe(() => repoConversations(app.cwd), []).map((c) => ({
      repo: c, title: cut(c.goal, 60),
      line: `${pad(app.T.muted('from repo'), 12)} ${pad(app.T.muted(c.at ? ago(c.at) : ''), 12)} ${pad('', 7)} ${app.T.faint('↓')} ${c.goal}`,
    }))],
    onOpen: (row, app) => {
      if (!row.repo) return openRun(app, row.rec);
      try { openRun(app, adoptConversation(app.cwd, row.repo.id)); } catch (e) { app.say(app.T.red(e.message)); }
    },
    preview: (row, app, w) => {
      const { T } = app;
      if (row.repo) {
        const c = readConversation(app.cwd, row.repo.id);
        return [
          ...wrap(row.repo.goal, w).map((l) => T.bold(l)), '',
          T.muted(`${row.repo.turns} turn(s) · ${row.repo.status} · in ${conversationRel(row.repo.id)}`),
          T.muted('From another machine or a teammate. Open it to continue: the lead starts from this recap.'), '',
          ...(c?.recap || '(no recap)').split('\n').slice(0, 14).flatMap((l) => wrap(l, w)),
        ];
      }
      const r = row.rec;
      const tasks = r.tasks || [];
      return [
        ...wrap(r.goal, w).map((l) => T.bold(l)), '',
        `${runPill(T, r)}${r.audit ? ` ${T.muted('audit')} ${r.audit.status}` : ''}${r.worktrees ? T.muted(' · worktrees') : ''}`,
        `${T.muted('tasks')} ${tasks.filter((t) => t.status === 'done').length}/${tasks.length} done   ${T.muted('cost')} ${r.costUsd ? `$${r.costUsd.toFixed(2)}` : '—'}`, '',
        ...Object.values(r.nodes || {}).map((n) => `${n.auditor ? T.magenta('◎') : n.depth === 0 ? T.accent('★') : T.faint('•')} ${pad(n.name, 12)} ${T.vendor(n.agent, n.label)}`),
      ];
    },
  });
}

const openRun = (app, r) => openConversation(app, { runId: r.id, record: r });

// ---- Agents

function agentsScreen() {
  return listScreen({
    title: 'Agents',
    header: 'agent                 status',
    rows: (app) => (app.data.agents() || []).map((a) => {
      const { T } = app;
      const r = app.data.readiness?.[a.id];
      const state = !a.installed ? T.faint('✗ not installed') : r ? (r.status === 'ready' ? T.green(`✓ ${statusText(r)}`) : T.yellow(`${r.status === 'unknown' ? '?' : '!'} ${statusText(r)}`)) : T.faint(`${SPIN[app.frame % SPIN.length]} checking…`);
      return { agent: a, title: a.label, line: `${pad(T.fg(VENDORS[a.id] || PALETTE.text)(a.label), 22)}${state}` };
    }),
    onOpen: (row, app) => app.push(agentScreen(app, row.agent)),
    preview: (row, app, w) => agentDetail(app, row.agent, w),
    keys: () => [['↑↓', 'move'], ['enter', 'details'], ['s', 'connect MCP'], ['d', 'doctor'], ['esc', 'back'], ['q', 'quit']],
    onKey: (k, app) => {
      if (k === 's') { app.push(setupScreen()); return true; }
      if (k === 'd') { const d = doctor(app.cwd); app.push(textScreen('Doctor', (x, w) => doctorLines(x, w, d))); return true; }
      return false;
    },
  });
}

/** One agent: ask it something, its models, how it is signed in and how to fix it. */
function agentScreen(app, a) {
  let models = null;
  if (a.installed) modelsByAgent([a.id]).then((m) => { models = m[a.id] || []; app.paint(); }).catch(() => { models = []; });
  return menuScreen({
    title: a.label,
    intro: (x, w) => agentDetail(x, a, w).slice(2),
    items: (x) => [
      ...(a.installed && a.id !== 'gemini' ? [{ key: '1', label: `Ask ${a.label} something`, hint: 'One task for this agent; watch it work, its answer appears when it is done.', run: (y) => y.push(quickTaskScreen(y, { agent: a.id })) }] : []),
      { key: '2', label: 'Models', badge: models ? x.T.muted(`${models.length}`) : x.T.faint('…'), hint: 'The models this CLI offers, as it lists them itself. Use them as agent@model in a team.', preview: (y, w) => (models === null ? [y.T.faint('asking the CLI…')] : models.length ? models.slice(0, 40).map((m) => `  ${y.T.vendor(a.id, '•')} ${cut(m.id, w - 4)}${m.label ? y.T.faint(`  ${cut(m.label, 50)}`) : ''}`) : [y.T.muted('Its default model only (it does not list them).')]), run: (y) => y.push(textScreen(`${a.label} models`, (z) => (models || []).map((m) => `  ${z.T.vendor(a.id, '•')} ${m.id}${m.label ? z.T.faint(`  ${m.label}`) : ''}`))) },
      { key: '3', label: 'Check again', hint: 'Ask the CLI whether it is installed and signed in, now.', run: async (y) => { y.say(y.T.muted(`checking ${a.label}…`)); try { const { checkAgent } = await import('./onboard.js'); const r = await checkAgent(a.id); y.data.readiness = { ...(y.data.readiness || {}), [a.id]: r }; y.say(r.status === 'ready' ? y.T.green(`✓ ${a.label} is ready`) : y.T.yellow(`${a.label}: ${statusText(r)}`)); } catch (e) { y.say(y.T.red(e.message)); } } },
    ],
  });
}

function agentDetail(app, a, w) {
  const { T } = app;
  const r = app.data.readiness?.[a.id];
  const lines = [T.vendor(a.id, T.bold(a.label)), ''];
  lines.push(`${T.muted('command')} ${a.bin}   ${T.muted('installed')} ${a.installed ? T.green('yes') : T.red('no')}`);
  if (r?.version) lines.push(`${T.muted('version')} ${r.version}`);
  if (r) lines.push(`${T.muted('status')} ${statusText(r)}`);
  if (r?.fix) lines.push('', T.bold('To fix'), ...wrap(r.fix, w).map((l) => T.cyan(l)));
  if (a.id === 'gemini') lines.push('', ...wrap('Google no longer signs personal accounts into Gemini CLI. Use Antigravity for Gemini models; Gemini CLI still works with an API key.', w).map((l) => T.muted(l)));
  if (!a.installed) lines.push('', T.muted(`Install it, sign in, then come back: headagent finds it on PATH as \`${a.bin}\`.`));
  return lines;
}

const ACTION_TEXT = { create: ['created', 'green'], update: ['updated', 'green'], adopt: ['adopted', 'green'], overwrite: ['overwrote', 'yellow'], unchanged: ['unchanged', 'muted'], 'skip-edited': ['skipped: you edited it by hand', 'yellow'], 'skip-foreign': ['skipped: not written by headagent', 'yellow'], remove: ['removed (stale)', 'muted'], absorbed: ['absorbed into .headagent/', 'muted'] };
function syncLines(T, results, dry = false) {
  const w = Math.max(10, ...results.map((r) => r.path.length));
  const lines = results.map((r) => { const [t, c] = ACTION_TEXT[r.action] || [r.action, 'muted']; return `  ${pad(r.path, w)}  ${T[c](dry && r.action !== 'unchanged' ? `would be ${t}` : t)}`; });
  const changed = results.filter((r) => r.action !== 'unchanged').length;
  return [dry ? (changed ? T.yellow(`${changed} file(s) differ from .headagent/`) : T.green('✓ every agent file matches .headagent/')) : T.green(`✓ ${results.length} file(s) checked, ${changed} written`), '', ...lines, '', ...(results.some((r) => r.action.startsWith('skip')) ? [T.muted('Files you edited by hand were left alone. Pull their edits in with: headagent import <file>, or overwrite with headagent sync --force.')] : [])];
}

function doctorLines(app, w, d) {
  const { T } = app;
  const lines = [T.bold('Agents'), ...d.agents.map((a) => `  ${a.cli ? T.green('●') : T.faint('○')} ${pad(a.label, 14)} ${a.cli ? T.muted(a.cli) : T.faint('not installed')}  ${a.wired ? T.green('MCP connected') : a.detected ? T.yellow('MCP not connected (s on the Agents screen)') : ''}`)];
  if (d.codexSandbox) lines.push('', T.red('Codex can\'t run commands here: its sandbox (bubblewrap) is blocked.'), ...wrap(d.codexSandbox.fix, w).map((l) => T.muted(l)));
  lines.push('', T.bold('This repo'), `  ${d.repo.git ? T.green('✓') : T.red('✗')} git repository`, `  ${d.repo.bundle ? T.green('✓') : T.faint('○')} .headagent/ ${d.repo.bundle ? '' : T.muted('(Project rules → Set up)')}`);
  if (d.repo.bundle) lines.push(`  ${d.repo.drift === 0 ? T.green('✓') : T.yellow('!')} agent files ${d.repo.drift === 0 ? 'in sync' : `${d.repo.drift} drifted`}`);
  lines.push('', `${T.bold('Bus')}  ${d.bus.agents} agent(s) seen · ${d.bus.open} open / ${d.bus.claimed} claimed task(s)`, '', T.muted(`node ${d.node} · MCP server: ${d.server.command} ${d.server.args.join(' ')}`));
  return lines;
}

function setupScreen() {
  return menuScreen({
    title: 'Connect over MCP',
    intro: (app, w) => [...wrap('headagent\'s MCP server lets your agents message each other, share one task board, run teams and steer each other from inside their own sessions. This adds it to each agent\'s config (a backup is kept).', w).map((l) => app.T.muted(l))],
    items: (app) => [
      { key: '1', label: 'Show what would change', hint: 'A dry run: which config files would get headagent, nothing is written.', run: (a) => { const r = setup({ dryRun: true }); a.push(textScreen('Dry run', (x) => setupLines(x.T, r))); } },
      { key: '2', label: 'Connect every agent on this machine', hint: 'Writes the configs now; restart the agents to load it.', run: (a) => { try { const r = setup({}); a.push(textScreen('Connected', (x) => setupLines(x.T, r))); } catch (e) { a.say(a.T.red(e.message)); } } },
    ],
  });
}
function setupLines(T, { command, results }) {
  const mark = { added: T.green('✓'), ok: T.green('✓'), planned: T.cyan('→'), skipped: T.faint('·'), error: T.red('✗') };
  return [T.muted(`server: ${command.command} ${command.args.join(' ')}`), '', ...results.map((r) => `  ${mark[r.status] || '·'} ${pad(r.label, 14)} ${r.status === 'error' ? T.red(r.detail) : T.muted(r.detail || '')}`)];
}

// ---- Quick task

function quickScreen() {
  return menuScreen({
    title: 'Quick task',
    intro: (app) => [app.T.muted('Smaller than a team run.')],
    items: () => [
      { key: '1', label: 'Ask one agent', hint: 'Hand one task to one agent and watch it work; its answer appears when it is done.', run: (a) => a.push(quickTaskScreen(a)) },
      { key: '2', label: 'Ask several at once', hint: 'The same question to several agents in parallel, side by side: second opinions, best of N.', run: (a) => a.push(quickTaskScreen(a, { multi: true })) },
      { key: '3', label: 'Relay', hint: 'Plan → implement → review ⟲ fix, each step by a different agent, each seeing what the ones before it said.', run: (a) => a.push(relayScreen(a)) },
    ],
  });
}

async function pickAgent(app, title, { multi = false } = {}) {
  const { select } = await import('./prompt.js');
  const agents = (app.data.agents() || []).filter((a) => a.installed && a.id !== 'gemini');
  return select(title, agents.map((a) => ({ label: a.label, value: a.id })), { multi, picked: multi ? agents.slice(0, 2).map((_, i) => i) : [] });
}

// ---- Sessions / handoff

function sessionsScreen() {
  return listScreen({
    title: 'Hand off a session',
    empty: 'No Claude Code, Codex or Antigravity sessions for this folder yet.',
    // Your own sessions first; the ones headagent started for its team runs after them, dimmed.
    rows: (app) => [...(app.data.sessions() || [])].sort((a, b) => fromTeam(a) - fromTeam(b)).map((s) => {
      const { T } = app;
      const when = s.updatedAt ? ago(new Date(s.updatedAt).toISOString()) : '';
      const t = sessionTitle(s.path);
      return { session: s, title: agentLabel(s.agent), line: `${pad(T.vendor(s.agent, agentLabel(s.agent)), 13)} ${pad(T.muted(when), 11)} ${fromTeam(s) ? T.faint(`team run · ${t}`) : t || T.faint(s.id || '')}` };
    }),
    onOpen: (row, app) => {
      const targets = (app.data.agents() || []).filter((a) => a.installed && a.id !== row.session.agent);
      app.push(menuScreen({
        title: 'Continue in…',
        intro: (x, w) => [x.T.muted(`This ${agentLabel(row.session.agent)} session started with:`), ...wrap(sessionTitle(row.session.path) || row.session.id || '', w).slice(0, 3).map((l) => x.T.bold(l)), '', ...wrap('headagent writes a handoff (goal, plan, files, failing commands, git state) and opens the agent with it as its first message.', w).map((l) => x.T.muted(l))],
        items: () => targets.map((t, i) => ({ key: String(i + 1), label: t.label, hint: `Open ${t.label} here with the handoff as its first message.`, run: (x) => x.suspend(() => x.commands.switch?.({ _: [t.id], session: row.session.path, from: row.session.agent }, x.cwd)) })),
      }));
    },
    preview: (row, app, w) => {
      const { T } = app;
      const s = row.session;
      return [`${T.muted('agent')} ${agentLabel(s.agent)}`, s.updatedAt ? `${T.muted('last active')} ${ago(new Date(s.updatedAt).toISOString())}` : '', `${T.muted('session')} ${s.id || ''}`, '', T.bold('It started with'), ...wrap(sessionTitle(s.path) || '(no prompt found)', w).slice(0, 14), '', T.muted('Enter: pick an agent to continue it in.')];
    },
  });
}

// ---- Project rules

function skillsItem(app, key) {
  const on = projectSkills(app.cwd);
  return {
    key, label: 'Skills', badge: on.length ? app.T.green(`${on.length} on`) : app.T.muted('none on'),
    hint: 'Teach every agent here one kind of job: code review, test-first, debugging… headagent\'s own, yours, or any from a folder or git repo.',
    preview: (x, w) => (on.length ? on.map((s) => `  ${x.T.green('◉')} ${pad(x.T.bold(s.name), 22)} ${x.T.muted(cut(s.description, w - 28))}`) : [x.T.muted('None on yet.')]),
    run: (a) => a.push(skillsScreen(a)),
  };
}

function rulesScreen() {
  return menuScreen({
    title: 'Rules & skills',
    intro: (app) => {
      const b = app.data.bundle();
      return [b ? (b.drift?.length ? app.T.yellow(`${b.drift.length} agent file(s) drifted from .headagent/`) : app.T.green('Every agent file matches .headagent/')) : app.T.muted('No .headagent/ folder in this repo yet.')];
    },
    items: (app) => {
      const has = Boolean(app.data.bundle());
      return has ? [
        { key: '1', label: 'Sync agent files', hint: 'Write .headagent/ out to every agent\'s file. Files you edited by hand are left alone.', run: (a) => { try { const res = syncBundle(a.cwd); a.data.bundle.reset(); a.push(textScreen('Synced', (x) => syncLines(x.T, res))); } catch (e) { a.say(a.T.red(e.message)); } } },
        { key: '2', label: 'Check', hint: 'Which agent files differ from .headagent/ (what CI would flag).', run: (a) => { try { const res = syncBundle(a.cwd, { dryRun: true }); a.push(textScreen('Check', (x) => syncLines(x.T, res, true))); } catch (e) { a.say(a.T.red(e.message)); } } },
        { key: '3', label: 'Read the shared context', hint: 'What every agent is told about this project.', run: (a) => a.push(textScreen('Context', (x, w) => { try { return renderMarkdown(x.T, readFileSync(join(x.cwd, '.headagent', 'context.md'), 'utf8').replace(/<!--[\s\S]*?-->/g, ''), w); } catch { return ['(empty)']; } })) },
        { key: '4', label: 'Remember something', hint: 'Add a fact to shared memory, for every agent.', run: (a) => a.push(inputScreen({ title: 'Remember something', prompt: 'A fact every agent should know about this project, e.g. "tests run with node --test". It goes into .headagent/memory.md and every agent\'s file on the next sync.', placeholder: 'e.g. Use pnpm, not npm', onSubmit: (fact, x) => { try { appendMemory(x.cwd, fact); x.pop(); x.say(x.T.green('✓ remembered; sync to share it with every agent')); } catch (e) { x.say(x.T.red(e.message)); } } })) },
        skillsItem(app, '5'),
      ] : [
        { key: '1', label: 'Set up', hint: 'Import CLAUDE.md, AGENTS.md, GEMINI.md, Cursor/Copilot/Windsurf/Antigravity rules into one .headagent/ folder.', run: (a) => a.suspend(() => a.commands.init?.({ _: [] }, a.cwd)) },
        skillsItem(app, '2'),
      ];
    },
  });
}

// ---- Help

function helpScreen() {
  const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', 'a', 'b', 'c', 'd', 'e', 'f'];
  const page = (t) => textScreen(t.title, (app, w) => renderMarkdown(app.T, t.body, w));
  return menuScreen({
    title: 'Guide',
    intro: (app, w) => [
      ...renderMarkdown(app.T, 'Everything headagent does, one page per topic. Enter reads a page, Esc comes back. `?` opens this guide from any screen, and `headagent help <topic>` prints a page in your terminal.', w).map((l) => app.T.muted(l)),
    ],
    items: () => TOPICS.map((t, i) => ({
      key: KEYS[i], label: t.title, hint: t.summary, run: (a) => a.push(page(t)),
      preview: (app, w) => [...renderMarkdown(app.T, t.body, w), '', app.T.faint(`headagent help ${t.id}`)],
    })),
  });
}

/** Start the app (interactive terminal only). */
export async function runApp(cwd, opts = {}) {
  const app = new App(cwd, opts);
  // First run: after the agents are set up, pick a look, then your skills, then home.
  if (opts.firstRun) {
    app.push(homeScreen());
    app.push(lookScreen(app, { first: true, onDone: (a) => { a.pop(); a.push(skillsScreen(a, { defaults: true, first: true, onDone: (b) => { b.pop(); b.say(b.T.green('✓ all set. Press 1 to start.')); } })); } }));
  }
  // `headagent continue`: straight into that conversation, with Home behind it.
  if (opts.openRun && !opts.firstRun) {
    const r = listRuns(cwd).find((x) => x.id === opts.openRun);
    if (r) { app.push(homeScreen()); openConversation(app, { runId: r.id, record: r }); }
  }
  if (opts.readiness) opts.readiness().then((r) => { app.data.readiness = r; app.paint(); }).catch(() => {});
  await app.run();
}
