// `headagent top`: a live terminal dashboard of the agent team. Zero dependencies, plain ANSI.
//
//   ORG chart (who leads whom, vendor · model, status, current task)
//   TASKS (progress, who is on what, what waits on what)
//   MESSAGES (assignments, results, member-to-member chatter, file leases)
//
// renderDashboard() is a pure function of a snapshot, so it is unit-tested and also used to
// render the README animation from a real run's timeline.

import { latestRun, listAgents, listLeases, postSteer, readLog, readState, timelinePath } from './bus.js';
import { readText } from './util/fs.js';
import { join } from 'node:path';
import { activityTree } from './runners.js';
import { answerApproval, pendingAsks } from './approvals.js';
import { box, columns, cut, keyBar, pad, padLeft, PALETTE, stripAnsi, theme, vlen } from './theme.js';

const ESC = '\x1b[';
const SPIN = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
export { stripAnsi };

export function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}

const money = (n) => (n ? `$${n < 10 ? n.toFixed(2) : n.toFixed(1)}` : '');
const tok = (n) => (n ? `${n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1000)}k`} tok` : '');
const themeFor = (color) => theme(color === false ? false : color === 'truecolor' || color === '256' ? color : true);

function statusCell(n, T, now, frame) {
  const since = n.since ? fmtDuration(now - Date.parse(n.since)) : '';
  if (n.left) return T.faint('– left the team');
  switch (n.status) {
    case 'planning': return T.magenta(`◆ planning ${since}`);
    case 'reviewing': return T.magenta(`◆ reviewing ${since}`);
    case 'supervising': return T.cyan('◇ supervising');
    case 'working': return T.yellow(`${SPIN[frame % SPIN.length]} working ${since}`);
    case 'waiting': return T.muted('○ waiting');
    case 'done': return T.green('✓ done');
    case 'failed': return T.red('✗ failed');
    default: return T.faint('· idle');
  }
}

const RUN_STATUS = {
  planning: ['magenta', 'PLANNING'], running: ['yellow', 'RUNNING'], supervising: ['yellow', 'RUNNING'],
  reviewing: ['magenta', 'REVIEWING'], approved: ['green', 'APPROVED'], done: ['green', 'DONE'],
  'changes-requested': ['yellow', 'CHANGES REQUESTED'], failed: ['red', 'FAILED'],
  auditing: ['magenta', 'AUDITING'], 'audit-rejected': ['red', 'AUDIT REJECTED'],
};

const ICON = (T, frame) => ({ done: T.green('✓'), failed: T.red('✗'), skipped: T.red('–'), running: T.yellow(SPIN[frame % SPIN.length]), waiting: T.muted('○') });

function msgText(m) {
  let first = String(m.text || '').split('\n')[0];
  const body = () => String(m.text).split('\n').slice(1).map((l) => l.replace(/^\s*#{1,6}\s+/, '').replace(/[*`]/g, '').trim()).find((l) => l && !/^VERDICT:/i.test(l) && !/^[-_=]{3,}$/.test(l));
  if (m.kind === 'result') { const head = first.match(/^(T\d+ \w+)/)?.[1]; const b = body(); if (head && b) first = `${head}: ${b}`; }
  if (m.kind === 'review' || m.kind === 'audit') { const b = body(); if (b) first = `${first} — ${b}`; }
  if (m.kind === 'plan' && first.endsWith(':')) first = `${first} ${String(m.text).split('\n').slice(1).filter(Boolean).map((l) => l.replace(/^\S+ → /, '→ ')).join(' · ')}`;
  if (m.kind === 'task') first = first.replace(/^New task /, '').replace(/ \(for [^)]+\)$/, '');
  return first;
}

/** A member telling the lead it cannot go on (a refused command, a missing tool): worth seeing first. */
const isBlocker = (m) => m.kind === 'message' && /\b(blocker|blocked|refused|cannot continue|can't continue|stuck)\b/i.test(String(m.text || ''));

function msgLine(m, T, nodes, width) {
  const who = (name) => T.vendor(nodes?.[name]?.agent, name);
  const to = m.to === '*' || m.to === 'all' ? T.muted('all') : who(m.to);
  const kind = {
    task: T.cyan('assign'), result: m.data?.status === 'failed' || /FAILED/.test(m.text) ? T.red('result') : T.green('result'),
    plan: T.magenta('plan'), review: T.magenta('review'), audit: T.magenta('audit'), lease: T.yellow('lease'), status: m.data?.steer ? T.accent('steer') : T.muted('status'), message: isBlocker(m) ? T.yellow('blocked') : T.bold('msg'),
    steer: T.accent('✉ steer'), ask: T.yellow('asks'),
  }[m.kind] || T.muted(m.kind || 'msg');
  const t = new Date(m.ts).toLocaleTimeString([], { hour12: false });
  const route = pad(`${who(m.from)} ${T.faint('→')} ${to}`, width > 70 ? 22 : 16);
  return `${width > 70 ? `${T.faint(t)}  ` : ''}${route} ${pad(kind, 7)} ${msgText(m)}`;
}

/** The messages the dashboard lists (claims are noise: the task list shows them). */
export const dashMessages = (snap) => (snap.messages || []).filter((m) => !(m.kind === 'status' && / claimed T\d+/.test(m.text)));

/** An agent's activity tree from its log (see activityTree), or null when the CLI only reports at the end. */
export function treeFor(snap, agent, logName, readLog = () => null) {
  if (!logName) return { items: [] };
  if (snap.trees) return snap.trees[logName] || { items: [] };
  if (snap.steps) return { items: (snap.steps[logName] || []).map((text) => ({ kind: 'step', text })) };
  const raw = readLog(logName);
  if (!raw?.trim()) return { items: [] };
  // The dashboard redraws four times a second: parse a log again only when it has grown.
  const key = `${snap.root || ''}|${snap.run?.id || ''}|${logName}`;
  const hit = TREES.get(key);
  if (hit && hit.len === raw.length && hit.tail === raw.slice(-64)) return hit.tree;
  const parsed = activityTree(agent, raw);
  const tree = parsed.items.length || parsed.now ? parsed : null; // null: output so far, but nothing step-by-step (the CLI reports at the end)
  TREES.set(key, { len: raw.length, tail: raw.slice(-64), tree });
  if (TREES.size > 64) TREES.delete(TREES.keys().next().value);
  return tree;
}
const TREES = new Map();

/** The sub-agents an agent at work has started, for its rows in the org chart: the running ones and the latest finished. */
export function visibleSubs(snap, name, readTree) {
  const n = snap.run?.nodes?.[name];
  if (!n?.log || !BUSY.has(n.status) || !readTree) return { shown: [], total: 0 };
  const subs = (readTree(n.agent, n.log)?.items || []).filter((x) => x.kind === 'sub');
  const running = subs.filter((x) => x.status === 'running');
  const done = subs.filter((x) => x.status !== 'running');
  return { shown: [...running.slice(-4), ...done.slice(-Math.max(0, 3 - running.length))].sort((a, b) => subs.indexOf(a) - subs.indexOf(b)), total: subs.length };
}

/** A sub-agent anywhere in a tree, by id. */
function findSub(items, id) {
  for (const it of items || []) {
    if (it.kind !== 'sub') continue;
    if (it.id === id) return it;
    const inner = findSub(it.items, id);
    if (inner) return inner;
  }
  return null;
}

/**
 * Rows you can pick in the dashboard, in the order they are drawn: each agent and under it the
 * sub-agents it runs now, then the tasks, then the messages.
 */
export function selectables(snap, { readTree = null } = {}) {
  const run = snap.run;
  if (!run) return [];
  const rows = [];
  for (const id of run.order || Object.keys(run.nodes || {})) {
    rows.push({ type: 'node', id });
    for (const sub of visibleSubs(snap, id, readTree).shown) rows.push({ type: 'sub', node: id, id: sub.id, log: run.nodes[id].log });
  }
  return [...rows, ...(run.tasks || []).map((t) => ({ type: 'task', id: t.id })), ...dashMessages(snap).map((m) => ({ type: 'msg', id: m.seq }))];
}

/** A pick, as a key that survives new rows appearing (see liveDashboard). */
export const selKey = (x) => (x ? `${x.type}:${x.node || ''}:${x.id}` : '');

/** What the activity panel follows: your pick, else whoever is busy right now, else the lead. */
function focusOf(snap, sel) {
  if (sel) return sel;
  const run = snap.run;
  if (!run) return null;
  const busy = Object.values(run.nodes || {}).filter((n) => ['working', 'planning', 'reviewing'].includes(n.status)).sort((a, b) => Date.parse(b.since || 0) - Date.parse(a.since || 0))[0];
  if (busy) return { type: 'node', id: busy.name };
  const lead = Object.values(run.nodes || {}).find((n) => n.depth === 0 && !n.auditor);
  return lead ? { type: 'node', id: lead.name } : null;
}

const stepStyle = (T, st) => (st.startsWith('✉') ? T.accent(st) : st.startsWith('$') ? T.yellow(st) : /^(edit|create|delete) /.test(st) ? T.green(st) : st.startsWith('›') ? T.muted(st) : st);

const BUSY = new Set(['working', 'planning', 'reviewing']);

/** What a running sub-agent does now, unless its last step already says so. */
const nowOf = (sub) => {
  if (sub.status !== 'running' || !sub.now) return null;
  const last = [...(sub.items || [])].reverse().find((x) => x.kind === 'step')?.text;
  return last && last.replace(/…$/, '').trim() === sub.now.replace(/…$/, '').trim() ? null : sub.now;
};
const subIcon = (T, sub, frame) => (sub.status === 'running' ? T.yellow(SPIN[frame % SPIN.length]) : sub.status === 'failed' ? T.red('✗') : T.green('✓'));
const subMeta = (sub) => [sub.type && sub.type !== 'general-purpose' ? sub.type : '', sub.tools ? `${sub.tools} tool${sub.tools === 1 ? '' : 's'}` : '', sub.tokens ? tok(sub.tokens) : '', sub.ms ? fmtDuration(sub.ms) : ''].filter(Boolean).join(' · ');

/**
 * An activity tree as lines: steps, and each sub-agent as a branch with its state, what it is
 * doing now or its summary. Collapsed (the live panel), a finished branch shows its summary and a
 * running one its last steps; expanded (the detail view), every step.
 */
export function treeLines(T, items, { frame = 0, expand = false } = {}) {
  const out = [];
  for (const it of items || []) {
    if (it.kind === 'step') { out.push(stepStyle(T, it.text)); continue; }
    const meta = subMeta(it);
    out.push(`${subIcon(T, it, frame)} ${T.magenta('⑂')} ${T.bold(it.title)}${meta ? `  ${T.faint(meta)}` : ''}`);
    const kids = expand || it.status === 'running' ? treeLines(T, it.items, { frame, expand }) : [];
    const shown = !expand && kids.length > 4 ? [T.faint(`… ${kids.length - 4} earlier step${kids.length - 4 === 1 ? '' : 's'}`), ...kids.slice(-4)] : kids;
    const tail = it.status === 'running' ? (nowOf(it) ? [T.muted(`${nowOf(it)}…`)] : []) : it.summary ? [it.status === 'failed' ? T.red(it.summary) : T.muted(it.summary)] : [];
    const body = [...shown, ...tail];
    body.forEach((l, i) => out.push(`${T.faint(i === body.length - 1 && it.status !== 'running' ? '╰ ' : '│ ')}${l}`));
  }
  return out;
}

const timeOf = (m) => new Date(m.ts).toLocaleTimeString([], { hour12: false });

/** A message in full: who, what kind, when, its text, and for a task's result the whole report. */
function messageLines(T, snap, m, width) {
  const nodes = snap.run?.nodes;
  const who = (name) => (name === '*' || name === 'all' ? T.muted('everyone') : T.vendor(nodes?.[name]?.agent, name));
  const out = [`${who(m.from)} ${T.faint('→')} ${who(m.to)}  ${T.muted(`${m.kind || 'msg'} · ${timeOf(m)}`)}`, ''];
  out.push(...wrapText(m.text, width, '').map((l) => md(T, l)));
  const id = String(m.text || '').match(/^(T\d+)\b/)?.[1] || m.data?.task;
  const t = id && (snap.run?.tasks || []).find((x) => x.id === id);
  if (t?.result && m.kind === 'result' && !String(m.text).includes(t.result.slice(0, 200))) {
    out.push('', `${T.bold('Report')}  ${T.muted(`${t.assignee}'s answer on ${t.id}`)}`, ...wrapText(t.result, width, '').map((l) => md(T, l)));
  }
  return out;
}

/** Whom `m` would message for this pick: a member on a running task, or a lead / auditor at work. Else null. */
/** A live run whose lead waits for you to approve its plan: { lead }, else null. */
export function approvalTarget(snap) {
  const run = snap?.run;
  if (!run || run.ended || snap.demo) return null;
  // An agent's question comes first: it is waiting with its work half done.
  const ask = pendingAsks(run)[0];
  if (ask) return { ask, more: pendingAsks(run).length - 1 };
  if (run.planApproval?.status !== 'pending') return null;
  const lead = Object.entries(run.nodes || {}).find(([, n]) => n.depth === 0 && !n.auditor)?.[0] || 'lead';
  return { lead };
}

/** A sub-agent stands for the agent that runs it, a message for the agent that sent it. */
function asAgent(snap, sel) {
  if (sel?.type === 'sub') return { type: 'node', id: sel.node };
  if (sel?.type === 'msg') {
    const from = (snap?.messages || []).find((m) => m.seq === sel.id)?.from;
    return from && snap?.run?.nodes?.[from] ? { type: 'node', id: from } : null;
  }
  return sel;
}

export function steerTarget(snap, sel) {
  sel = asAgent(snap, sel);
  const run = snap?.run;
  if (!run || run.ended || !sel || snap.demo) return null;
  if (sel.type === 'node') {
    const n = run.nodes?.[sel.id];
    if (!n || !BUSY.has(n.status)) return null;
    const t = (run.tasks || []).find((x) => x.assignee === sel.id && x.status === 'running');
    return { to: sel.id, task: t?.id || null };
  }
  const t = (run.tasks || []).find((x) => x.id === sel.id);
  if (!t || t.status !== 'running' || !BUSY.has(run.nodes?.[t.assignee]?.status)) return null;
  return { to: t.assignee, task: t.id };
}

/** Whom `r` would re-queue for this pick: a task (running, waiting, done or failed) or its assignee. Else null. */
export function reviseTarget(snap, sel) {
  sel = asAgent(snap, sel);
  const run = snap?.run;
  if (!run || run.ended || !sel || snap.demo) return null;
  if (sel.type === 'node') {
    const mine = (run.tasks || []).filter((x) => x.assignee === sel.id);
    if (!mine.length) return null;
    const t = mine.find((x) => x.status === 'running') || mine.find((x) => x.status === 'waiting') || mine[mine.length - 1]; // else its latest task
    return { to: sel.id, task: t.id };
  }
  if (sel.type === 'task') {
    const t = (run.tasks || []).find((x) => x.id === sel.id);
    if (!t) return null;
    return { to: t.assignee, task: t.id };
  }
  return null;
}

/** The lead of a run (the top node that is not the auditor). */
const leadOf = (run) => (run?.order || Object.keys(run?.nodes || {})).find((n) => run.nodes[n]?.depth === 0 && !run.nodes[n]?.auditor) || null;

/** After a run: whom `m` talks to (the picked agent, or the picked task's agent; the lead if nothing is picked). */
export function chatTarget(snap, sel) {
  sel = asAgent(snap, sel);
  const run = snap?.run;
  if (!run?.ended || snap.demo || !snap.root) return null;
  if (sel?.type === 'node' && run.nodes?.[sel.id]) return { to: sel.id, chat: true };
  if (sel?.type === 'task') { const t = (run.tasks || []).find((x) => x.id === sel.id); if (t) return { to: t.assignee, task: t.id, chat: true }; }
  const lead = leadOf(run);
  return lead ? { to: lead, chat: true } : null;
}

/** After a run: `c` asks the lead for changes (a follow-up in the same run). */
export function followUpTarget(snap) {
  const run = snap?.run;
  if (!run?.ended || snap.demo || !snap.root || run.kind !== 'team') return null;
  const lead = leadOf(run);
  return lead ? { to: lead, followUp: true } : null;
}

/** The one-line message input that replaces the key bar while you write to an agent. */
function composeBar(T, compose, W) {
  const head = compose.deny ? ` ${T.yellow('✗')} ${T.muted('no to')} ${T.bold(compose.to)}${T.muted(', and why (optional)')} ${T.accent('›')} `
    : compose.planChange ? ` ${T.accent('↻')} ${T.muted('change the plan of')} ${T.bold(compose.to)} ${T.accent('›')} `
    : compose.followUp ? ` ${T.accent('↻')} ${T.muted('ask')} ${T.bold(compose.to)} ${T.muted('for changes')} ${T.accent('›')} `
    : ` ${T.accent(compose.revise ? '↺' : '✉')} ${T.muted(compose.revise ? 'revise' : compose.chat ? 'talk to' : 'to')} ${T.bold(compose.to)}${compose.task ? T.muted(` ${compose.chat ? 'about' : 'on'} ${compose.task}`) : ''} ${T.accent('›')} `;
  const keys = `${T.accent(T.bold('⏎'))} ${T.muted('send')}${T.faint('  ·  ')}${T.accent(T.bold('esc'))} ${T.muted('cancel')} `;
  const room = Math.max(8, W - vlen(head) - vlen(keys) - 2);
  const chars = [...compose.text];
  const shown = chars.length >= room ? `…${chars.slice(-(room - 2)).join('')}` : compose.text;
  return `${head}${pad(`${shown}${T.accent('▏')}`, room)} ${keys}`;
}

/**
 * Render one frame of the dashboard.
 * @param {{run?, agents?, tasks?, messages?, leases?, demo?, source?, steps?}} snap
 */
export function renderDashboard(snap, { width = 100, height = 34, color = true, now = Date.now(), frame = 0, selected = -1, interactive = false, readLog = () => null, steer = false, compose = null, notice = '', quitLabel = 'quit' } = {}) {
  const W = Math.max(60, width);
  const H = Math.max(18, height);
  const T = themeFor(color);
  const run = snap.run;
  const readTree = (agent, logName) => treeFor(snap, agent, logName, readLog);
  const sel = selected >= 0 ? selectables(snap, { readTree })[selected] || null : null;
  const selK = selKey(sel);

  // ---- header: brand, what it is, the goal · status pill, audit, time, cost
  const brand = `${T.depth ? T.pill('headagent', PALETTE.brand) : 'headagent'}${T.muted(' ▸ ')}${T.bold(run ? 'team' : 'top')}${snap.demo ? ` ${T.pill('SIMULATED', PALETTE.muted)}` : ''}${snap.source ? ` ${T.muted(snap.source)}` : ''}`;
  let right = '';
  if (run) {
    const leadNode = Object.values(run.nodes || {}).find((n) => n.depth === 0 && !n.auditor);
    const live = !run.ended && (run.status === 'auditing' ? 'auditing' : leadNode && { planning: 'planning', supervising: 'running', reviewing: 'reviewing' }[leadNode.status]);
    const [col, label] = RUN_STATUS[live || run.status] || ['muted', String(run.status || '').toUpperCase()];
    const end = run.ended ? Date.parse(run.ended) : now;
    const audit = run.audit ? (run.audit.status === 'APPROVE' ? T.green('audited ✓') : run.audit.status === 'CHANGES' ? T.yellow(`audit ✗${run.audit.round > 1 ? ` ×${run.audit.round}` : ''}`) : run.audit.status === 'reviewing' ? T.magenta('auditing') : T.muted('audit pending')) : '';
    right = [T.pill(label, PALETTE[col] || PALETTE.muted), audit, run.worktrees ? T.muted('worktrees') : '', run.rounds > 1 ? T.muted(`round ${run.round}/${run.rounds}`) : '', T.muted(fmtDuration(end - Date.parse(run.started))), money(run.costUsd) ? T.bold(money(run.costUsd)) : ''].filter(Boolean).join(T.faint(' · '));
  } else right = T.muted(new Date(now).toLocaleTimeString([], { hour12: false }));
  const goal = run ? `  ${T.muted('“')}${run.goal}${T.muted('”')}` : '';
  const leftW = W - vlen(right) - 1;
  const header = pad(brand + cut(goal, Math.max(0, leftW - vlen(brand))), leftW) + ' ' + right;

  const bodyH = H - 2;
  const wide = Boolean(run) && W >= 112;
  const LW = wide ? Math.floor(W * 0.58) : W;
  const RW = W - LW - 1;
  const left = [];
  const rightCol = [];

  // ---- an agent asking for a permission: on top, where it cannot be missed
  const asks = run && !run.ended ? pendingAsks(run) : [];
  if (asks.length) {
    const q = asks[0];
    const IW = LW - 4;
    const lines = [
      `${T.vendor(run.nodes?.[q.node]?.agent, T.bold(q.node))} ${T.muted(`wants to ${q.title}${q.task ? ` · ${q.task}` : ''}`)}  ${T.faint(`asked ${fmtDuration(now - Date.parse(q.at))} ago`)}`,
      ...wrapText(q.detail, IW - 2, '  ').slice(0, 4).map((l) => T.cyan(l)),
      ...(q.why ? wrapText(q.why, IW - 2, '  ').slice(0, 1).map((l) => T.muted(l)) : []),
      ...(interactive && steer ? [`${T.accent(T.bold('y'))} ${T.muted('allow')}   ${T.accent(T.bold('a'))} ${T.muted(`always allow ${cut(q.keys.map((k) => k.replace(/^Bash:/, '')).join(', '), 28)} in this run`)}   ${T.accent(T.bold('n'))} ${T.muted('no')}`] : []),
    ];
    left.push(...box(T, { title: T.yellow(T.bold(`⚠ Waiting for you${asks.length > 1 ? ` · ${asks.length} questions` : ''}`)), right: T.faint('full access: Conversation → /models'), lines, width: LW, active: true }));
  }

  // ---- organization
  if (run) {
    const order = run.order || Object.keys(run.nodes || {});
    const IW = LW - 4;
    const nameW = Math.min(24, Math.max(12, ...order.map((k) => run.nodes[k].prefix.length + k.length + 4)));
    // Narrow panels give up the CLI's name first (the model and its color still say who it is), so
    // what each agent is doing keeps room to be read.
    const statW = 16;
    const costW = 8;
    const fullW = Math.max(16, ...order.map((k) => run.nodes[k].label.length + 1));
    const budget = IW - nameW - statW - costW - 22;
    const short = fullW > budget;
    const labelOf = (n) => (short && n.model ? n.model : n.label);
    const labelW = Math.max(12, Math.min(32, short ? Math.max(12, ...order.map((k) => labelOf(run.nodes[k]).length + 1)) : fullW, Math.max(12, budget)));
    const taskW = IW - nameW - labelW - statW - costW;
    const rows = [];
    const keys = [];
    let subCount = 0;
    for (const k of order) {
      const n = run.nodes[k];
      const subs = n.log ? (readTree(n.agent, n.log)?.items || []).filter((x) => x.kind === 'sub') : [];
      subCount += subs.filter((x) => x.status === 'running').length;
      const branch = n.auditor ? T.magenta('◎ ') : n.depth === 0 ? T.accent('★ ') : T.faint(`${n.prefix}${n.last ? '└─ ' : '├─ '}`);
      const name = n.depth === 0 || order.some((o) => run.nodes[o].parent === k) ? T.bold(k) : k;
      const fork = subs.length ? `${T.magenta(`⑂${subs.length}`)} ` : '';
      const task = taskW >= 8 && n.task ? fork + (n.status === 'working' || n.status === 'waiting' || n.depth === 0 ? n.task : T.muted(n.task)) : fork;
      const cost = n.costUsd ? T.muted(money(n.costUsd)) : n.tokens ? T.faint(tok(n.tokens)) : '';
      rows.push(`${pad(branch + name, nameW - 1)} ${pad(T.vendor(n.agent, labelOf(n)), labelW - 1)} ${pad(statusCell(n, T, now, frame), statW - 1)} ${taskW >= 8 ? `${pad(task, taskW - 1)} ` : ''}${padLeft(cost, costW)}`);
      keys.push(selKey({ type: 'node', id: k }));
      // The sub-agents it runs right now hang under it, like members under their lead.
      const { shown, total } = visibleSubs(snap, k, readTree);
      const kid = n.depth === 0 ? '  ' : `${n.prefix}${n.last ? '   ' : '│  '}`;
      shown.forEach((sub, i) => {
        const lastKid = i === shown.length - 1 && total <= shown.length;
        const head = `${T.faint(`${kid}${lastKid ? '╰╴' : '├╴'}`)}${T.magenta('⑂')} ${sub.status === 'running' ? sub.title : T.muted(sub.title)}${sub.type && sub.type !== 'general-purpose' ? T.faint(` ${sub.type}`) : ''}`;
        const st = sub.status === 'running' ? T.yellow(`${SPIN[frame % SPIN.length]} ${sub.ms ? fmtDuration(sub.ms) : 'running'}`) : sub.status === 'failed' ? T.red('✗ failed') : T.green('✓ done');
        const what = sub.status === 'running' ? (sub.now || [...(sub.items || [])].reverse().find((x) => x.kind === 'step')?.text || 'starting…') : sub.summary || '';
        rows.push(`${pad(head, nameW + labelW - 1)} ${pad(st, statW - 1)} ${taskW >= 8 ? `${pad(T.muted(what), taskW - 1)} ` : ''}${padLeft(T.faint(tok(sub.tokens)), costW)}`);
        keys.push(selKey({ type: 'sub', node: k, id: sub.id }));
      });
      if (total > shown.length) { rows.push(T.faint(`${kid}╰╴ ${total - shown.length} more sub-agent${total - shown.length === 1 ? '' : 's'}: open ${k} to see all`)); keys.push(''); }
    }
    const vendors = new Set(order.map((k) => run.nodes[k].agent)).size;
    const selRow = selK ? keys.indexOf(selK) : -1;
    const orgRight = `${order.length} agents · ${vendors} vendor${vendors === 1 ? '' : 's'}${subCount ? ` · ⑂${subCount} at work` : ''}`;
    left.push(...box(T, { title: T.bold('Organization'), right: T.muted(orgRight), lines: rows, width: LW, selectRow: selRow, active: selRow >= 0 }));
  } else {
    const agents = snap.agents || [];
    const rows = agents.length
      ? agents.slice(0, 8).map((a) => `${a.online ? T.green('●') : T.faint('○')} ${pad(T.vendor(a.name, a.name), 16)} ${T.muted(`last seen ${fmtDuration(now - Date.parse(a.lastSeen))} ago${a.client ? ` · ${a.client}` : ''}`)}`)
      : [T.muted('Nobody yet. Start a team with `headagent`, or connect agents with `headagent setup`.')];
    left.push(...box(T, { title: T.bold('Agents on the bus'), right: T.muted(`${agents.filter((a) => a.online).length} online`), lines: rows, width: W }));
  }

  // ---- tasks
  const tasks = run ? run.tasks || [] : (snap.tasks || []).map((t) => ({ ...t, assignee: t.claimedBy || t.assignee || 'anyone', status: { open: 'waiting', claimed: 'running' }[t.status] || t.status }));
  const messagesRoom = Math.max(5, Math.floor((bodyH - left.length) * 0.4));
  if (tasks.length) {
    const done = tasks.filter((t) => t.status === 'done').length;
    const failed = tasks.filter((t) => ['failed', 'skipped'].includes(t.status)).length;
    const active = tasks.filter((t) => t.status === 'running').length;
    const barW = 14;
    const fill = Math.round((done / tasks.length) * barW);
    const failFill = Math.min(barW - fill, Math.round((failed / tasks.length) * barW));
    const bar = T.green('━'.repeat(fill)) + T.red('━'.repeat(failFill)) + T.faint('━'.repeat(Math.max(0, barW - fill - failFill)));
    const avail = Math.max(3, bodyH - left.length - messagesRoom - 2 - (snap.leases?.length ? 3 : 0));
    let shown = tasks.length > avail ? [...tasks.filter((t) => t.status === 'running'), ...tasks.filter((t) => t.status !== 'running')].slice(0, avail - 1) : tasks;
    if (sel?.type === 'task' && !shown.some((t) => t.id === sel.id)) shown = [...shown.slice(0, -1), tasks.find((t) => t.id === sel.id)].filter(Boolean);
    const IW = LW - 4;
    const icon = ICON(T, frame);
    const rows = shown.map((t) => {
      const who = T.vendor(run?.nodes?.[t.assignee]?.agent, t.assignee);
      const time = t.durationMs ? T.muted(fmtDuration(t.durationMs)) : t.status === 'running' && t.startedAt ? T.yellow(fmtDuration(now - Date.parse(t.startedAt))) : '';
      const deps = t.status === 'waiting' && t.dependsOn?.length ? T.faint(` after ${t.dependsOn.join(', ')}`) : '';
      const mode = t.mode === 'read' ? T.faint(' · read') : '';
      return `${icon[t.status] || T.faint('·')} ${pad(T.bold(t.id), 5)}${pad(who, 11)} ${pad(`${t.status === 'done' ? T.muted(t.title) : t.title}${mode}${deps}`, IW - 28)} ${padLeft(time, 7)}`;
    });
    if (shown.length < tasks.length) rows.push(T.faint(`… ${tasks.length - shown.length} more`));
    const selRow = sel?.type === 'task' ? shown.findIndex((t) => t.id === sel.id) : -1;
    left.push(...box(T, { title: `${T.bold('Tasks')}  ${bar} ${T.muted(`${done}/${tasks.length} done`)}${active ? T.yellow(` · ${active} running`) : ''}${failed ? T.red(` · ${failed} failed`) : ''}`, lines: rows, width: LW, selectRow: selRow, active: selRow >= 0 }));
  }

  else if (wide) left.push(...box(T, { title: T.bold('Tasks'), lines: [T.faint(run?.ended ? '(no tasks)' : 'waiting for the lead\'s plan…')], width: LW }));

  // ---- file leases
  const leases = snap.leases || [];
  if (leases.length) left.push(...box(T, { title: T.bold('File leases'), lines: [leases.map((l) => `${T.yellow(l.path)} ${T.faint('←')} ${T.vendor(run?.nodes?.[l.agent]?.agent || l.agent, l.agent)}`).join(T.faint('   '))], width: LW }));

  // ---- activity (wide only): what the focused agent, sub-agent, task or message says
  const msgs = dashMessages(snap);
  if (wide) {
    const focus = focusOf(snap, sel);
    const actH = bodyH; // the live activity runs down the whole right side
    const IW = RW - 4;
    const room = actH - 2;
    let title = T.bold('Activity');
    let sub = '';
    const lines = [];
    const more = (what) => T.faint(`… ${what}: ⏎ opens it whole`);
    // A list that must fit: keeps its tail (the newest steps), or its head for a report.
    const fit = (list, { head = false, what = 'more' } = {}) => {
      const free = room - lines.length;
      if (free <= 0) return;
      if (list.length <= free) { lines.push(...list); return; }
      if (free === 1) { lines.push(head ? more(what) : list.at(-1)); return; }
      lines.push(...(head ? [...list.slice(0, Math.max(0, free - 1)), more(what)] : [T.faint(`… ${list.length - free + 1} earlier`), ...list.slice(-(free - 1))]));
    };
    const busyLine = (tree) => cut(`${T.yellow(SPIN[frame % SPIN.length])} ${T.muted(tree?.now || '')}`.trimEnd(), IW);
    const steps = (agent, logName, idle) => {
      const tree = readTree(agent, logName);
      if (tree === null) return [T.faint('(this CLI reports only when it finishes)')];
      if (!tree.items.length) return [T.faint(idle)];
      return treeLines(T, tree.items, { frame });
    };
    const report = (t, label = 'Report') => [`${T.bold(label)}  ${T.muted(`${t.assignee} on ${t.id}${t.durationMs ? ` · ${fmtDuration(t.durationMs)}` : ''}`)}`, ...wrapText(t.result, IW, '').map((l) => md(T, l))];
    if (focus?.type === 'node' && run.nodes[focus.id]) {
      const n = run.nodes[focus.id];
      title = `${T.bold('Activity')} ${T.faint('·')} ${T.vendor(n.agent, focus.id)}`;
      sub = statusCell(n, T, now, frame);
      const busy = BUSY.has(n.status);
      if (n.task) lines.push(T.muted(cut(n.task, IW)));
      const latest = (run.tasks || []).filter((t) => t.assignee === focus.id && t.result).at(-1);
      if (!busy && latest) { lines.push(''); fit(report(latest, 'Last report'), { head: true, what: 'the rest of the report' }); }
      else {
        const all = steps(n.agent, n.log, n.status === 'idle' || n.status === 'waiting' ? '(not started)' : '(nothing yet)');
        fit(busy ? all.slice(-Math.max(1, room - lines.length - 1)) : all);
        if (busy && lines.length < room) lines.push(busyLine(readTree(n.agent, n.log)));
      }
    } else if (focus?.type === 'sub') {
      const n = run.nodes[focus.node] || {};
      const it = findSub(readTree(n.agent, focus.log || n.log)?.items, focus.id);
      title = `${T.bold('Sub-agent')} ${T.faint('·')} ${T.vendor(n.agent, focus.node)}`;
      if (it) {
        sub = it.status === 'running' ? T.yellow(`${SPIN[frame % SPIN.length]} running`) : it.status === 'failed' ? T.red('✗ failed') : T.green('✓ done');
        lines.push(`${T.magenta('⑂')} ${T.bold(it.title)}`);
        const meta = subMeta(it);
        if (meta) lines.push(T.faint(meta));
        if (it.prompt) lines.push(...wrapText(it.prompt, IW, '').slice(0, 3).map((l) => T.muted(l)));
        lines.push(T.faint('─'.repeat(Math.min(IW, 30))));
        if (it.status !== 'running' && (it.report || it.summary)) fit(wrapText(it.report || it.summary, IW, '').map((l) => md(T, l)), { head: true, what: 'the rest of its report' });
        else {
          fit(treeLines(T, it.items, { frame }).concat(nowOf(it) ? [T.muted(`${nowOf(it)}…`)] : []));
          if (it.status === 'running' && lines.length < room) lines.push(T.yellow(SPIN[frame % SPIN.length]));
        }
      } else lines.push(T.faint('(this sub-agent is no longer in the log)'));
    } else if (focus?.type === 'task') {
      const t = (run.tasks || []).find((x) => x.id === focus.id);
      if (t) {
        const n = run.nodes[t.assignee] || {};
        title = `${T.bold('Activity')} ${T.faint('·')} ${T.bold(t.id)} ${T.vendor(n.agent, t.assignee)}`;
        sub = (ICON(T, frame)[t.status] || '') + ' ' + T.muted(t.status);
        if (t.prompt) lines.push(...wrapText(t.prompt, IW, '').slice(0, 2).map((l) => T.muted(l)), T.faint('─'.repeat(Math.min(IW, 30))));
        if (t.result && t.status !== 'running') fit(report(t), { head: true, what: 'the rest of the report' });
        else {
          fit(steps(n.agent, t.log, t.status === 'waiting' ? '(waiting for its turn)' : '(nothing yet)'));
          if (t.status === 'running' && lines.length < room) lines.push(T.yellow(SPIN[frame % SPIN.length]));
        }
      }
    } else if (focus?.type === 'msg') {
      const m = msgs.find((x) => x.seq === focus.id);
      if (m) {
        title = `${T.bold('Message')} ${T.faint('·')} ${T.muted(m.kind || 'msg')}`;
        sub = T.muted(timeOf(m));
        fit(messageLines(T, snap, m, IW), { head: true, what: 'the rest' });
      }
    }
    rightCol.push(...box(T, { title, right: sub, lines, width: RW, height: actH, active: Boolean(sel) }));
  }

  // ---- messages: the newest at the bottom; a picked one stays in view (and opens up when there is no side panel)
  {
    const MW = wide ? LW : W;
    const mH = Math.max(4, bodyH - left.length);
    const room = mH - 2;
    const pickedSeq = sel?.type === 'msg' ? sel.id : null;
    const lines = [];
    let selAt = -1;
    let selEnd = -1;
    for (const m of msgs) {
      if (m.seq === pickedSeq) selAt = lines.length;
      const line = msgLine(m, T, run?.nodes, MW - 4);
      lines.push(line);
      if (m.seq === pickedSeq && !wide) {
        // No side panel: the picked message opens up under its line (with the task's report for a result).
        const full = messageLines(T, snap, m, MW - 8).slice(2);
        if (full.length > 1 || vlen(line) > MW - 4) {
          const cap = Math.max(1, Math.min(10, room - 2));
          const shown = full.length > cap ? [...full.slice(0, cap - 1), T.faint(`… ${full.length - cap + 1} more lines: ⏎ reads it all`)] : full;
          lines.push(...shown.map((l) => `    ${T.faint('│')} ${l}`));
        }
      }
      if (m.seq === pickedSeq) selEnd = lines.length;
    }
    let start = Math.max(0, lines.length - room);
    if (selAt >= 0 && selAt < start) start = selAt;
    if (selEnd > start + room) start = Math.max(0, selEnd - room);
    const shownLines = lines.slice(start, start + room);
    const blocked = msgs.filter(isBlocker).length;
    const rightText = [blocked ? T.yellow(`${blocked} blocked`) : '', T.muted(msgs.length ? `${msgs.length} message${msgs.length === 1 ? '' : 's'}` : 'the team bus'), interactive && msgs.length ? T.faint(pickedSeq != null ? '⏎ read' : '↑ to read') : ''].filter(Boolean).join(T.faint(' · '));
    left.push(...box(T, { title: T.bold('Messages'), right: rightText, lines: shownLines.length ? shownLines : [T.faint('(quiet)')], width: MW, height: mH, selectRow: selAt >= 0 ? selAt - start : -1, active: selAt >= 0 }));
  }

  // pad the left column to the body height so the key bar sits at the bottom
  const body = wide ? columns(left, rightCol, LW) : left;
  while (body.length < bodyH) body.push('');

  // ---- key bar
  const endMsg = run?.ended
    ? run.status === 'approved' ? T.green(run.audit?.status === 'APPROVE' ? 'Lead approved the result, and the auditor agreed.' : 'Lead approved the result.')
      : run.status === 'audit-rejected' ? T.red('The auditor rejected the result: see the report.') : T.yellow(`Run ${run.status}.`)
    : '';
  const canSteer = interactive && steer && steerTarget(snap, sel);
  const canRevise = interactive && steer && reviseTarget(snap, sel);
  const canChat = interactive && steer && chatTarget(snap, sel);
  const canFollow = interactive && steer && followUpTarget(snap);
  const canApprove = interactive && steer && approvalTarget(snap);
  const keys = interactive && run
    ? [...(canApprove?.ask ? [['y', 'allow'], ['a', 'always'], ['n', 'no']] : canApprove ? [['a', 'approve plan'], ['e', 'change it']] : []), ['↑↓', 'select'], ['⏎', sel?.type === 'msg' ? 'read' : 'open'], ...(canSteer ? [['m', 'message']] : []), ...(canRevise ? [['r', 'revise']] : []), ...(canFollow ? [['c', 'continue']] : []), ...(canChat ? [['m', `talk to ${canChat.to}`]] : []), ...(run.brief ? [['b', 'brief']] : []), ['q', quitLabel]]
    : [['q', 'quit'], ...(run ? [] : [['headagent', 'start a team']])];
  const asking = run && !run.ended ? pendingAsks(run) : [];
  const waiting = asking.length ? T.yellow(`${asking[0].node} waits for your answer${asking.length > 1 ? ` (+${asking.length - 1})` : ''}`) : run?.planApproval?.status === 'pending' && !run.ended ? T.yellow(`Plan waits for your OK (${run.planApproval.tasks} tasks)`) : '';
  const bar = compose ? composeBar(T, compose, W) : keyBar(T, keys, notice || waiting || endMsg || (run ? T.faint(run.ended ? 'report in .headagent/runs/' : 'headagent log -f for every message') : ''), W);
  return [header, ...body.slice(0, bodyH), bar].map((l) => cut(l, W)).join('\n');
}

/** Keys in the live dashboard → next view state. Pure, for tests. */
export function dashKey(state, key, count, tabs = 1, target = null, revise = null, chat = null, follow = null, approval = null) {
  const s = { tab: 0, ...state };
  delete s.send;
  // Writing a message to an agent (m) or a revision (r): the keys are text until Enter sends it or Esc cancels.
  if (s.compose) {
    if (key === '\u001b' || key === '\u0003') return { ...s, compose: null };
    if (key.startsWith('\u001b')) return s; // arrows and other escape sequences
    let text = s.compose.text;
    // A chunk of several characters is a paste: its line breaks become spaces, a trailing one sends.
    const submit = /[\r\n]$/.test(key);
    for (const ch of key.replace(/[\r\n]+$/, '')) {
      if (ch === '\u007f' || ch === '\b') text = [...text].slice(0, -1).join('');
      else if (ch === '\u0015') text = ''; // Ctrl+U clears the line
      else if (ch === '\r' || ch === '\n' || ch === '\t') text += ' ';
      else if (ch >= ' ') text += ch;
    }
    if (!submit) return { ...s, compose: { ...s.compose, text } };
    const msg = text.trim();
    // Saying no to a question: the reason is optional, Enter with nothing typed just says no.
    if (s.compose.deny) return { ...s, compose: null, send: { ask: s.compose.deny, allow: false, note: msg } };
    return msg ? { ...s, compose: null, send: { to: s.compose.to, task: s.compose.task, text: msg, ...(s.compose.revise ? { revise: true } : {}), ...(s.compose.chat ? { chat: true } : {}), ...(s.compose.followUp ? { followUp: true } : {}), ...(s.compose.planChange ? { planChange: true } : {}) } } : { ...s, compose: null };
  }
  const up = key === '\u001b[A' || key === 'k';
  const down = key === '\u001b[B' || key === 'j';
  if (key === 'q' || key === '\u0003') return { ...s, quit: true };
  // A plan waiting for approval: a approves it, e writes the change the lead should make.
  if (approval?.ask) {
    if (key === 'y') return { ...s, send: { ask: approval.ask.id, allow: true } };
    if (key === 'a') return { ...s, send: { ask: approval.ask.id, allow: true, always: true } };
    if (key === 'n') return { ...s, compose: { to: approval.ask.node, text: '', deny: approval.ask.id } };
  }
  if (approval?.lead && key === 'a') return { ...s, send: { approve: true } };
  if (approval?.lead && key === 'e') return { ...s, compose: { to: approval.lead, text: '', planChange: true } };
  if (key === 'm' && target) return { ...s, compose: { to: target.to, task: target.task || null, text: '' } };
  if (key === 'r' && revise) return { ...s, compose: { to: revise.to, task: revise.task || null, text: '', revise: true } };
  if (key === 'm' && chat && s.view !== 'text') return { ...s, compose: { to: chat.to, task: chat.task || null, text: '', chat: true } };
  if (key === 'c' && follow && s.view !== 'text') return { ...s, compose: { to: follow.to, text: '', followUp: true } };
  if (s.view === 'main') {
    if (key === '\u001b') return { ...s, quit: true };
    if (!count) return s;
    if (up) s.selected = s.selected <= 0 ? count - 1 : s.selected - 1;
    else if (down) s.selected = s.selected < 0 || s.selected >= count - 1 ? 0 : s.selected + 1;
    else if ((key === '\r' || key === '\n' || key === 'l') && s.selected >= 0) { s.view = 'detail'; s.scroll = 0; s.tab = 0; }
    else if (key === 'b') { s.view = 'brief'; s.scroll = 0; }
    return s;
  }
  if (key === '\u001b' || key === 'h' || key === '\u007f' || key === '\r' || key === '\n') return { ...s, view: 'main', scroll: 0 };
  if (key === '\t' || key === '\u001b[C') { s.tab = (s.tab + 1) % tabs; s.scroll = 0; }
  else if (key === '\u001b[Z' || key === '\u001b[D') { s.tab = (s.tab - 1 + tabs) % tabs; s.scroll = 0; }
  else if (up) s.scroll = Math.max(0, s.scroll - 1);
  else if (down) s.scroll += 1;
  else if (key === ' ' || key === '\u001b[6~') s.scroll += 10;
  else if (key === '\u001b[5~') s.scroll = Math.max(0, s.scroll - 10);
  return s;
}

function wrapText(text, width, indent = '  ') {
  const w = Math.max(20, width - indent.length);
  const out = [];
  for (const raw of String(text || '').replace(/\r/g, '').split('\n')) {
    const lead = raw.match(/^\s*/)[0];
    let line = '';
    for (const word of raw.trim().split(/\s+/)) {
      if (!word) continue;
      if (line && vlen(lead + line + ' ' + word) > w) { out.push(indent + lead + line); line = word; } else line = line ? `${line} ${word}` : word;
    }
    out.push(indent + lead + line);
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out;
}

const md = (T, l) => {
  const h = stripAnsi(l).match(/^(\s*)#{1,6}\s+(.*)$/);
  if (h) return `${h[1]}${T.bold(T.accent(h[2]))}`;
  return l.replace(/\*\*([^*]+)\*\*/g, (_, x) => T.bold(x)).replace(/`([^`]+)`/g, (_, x) => T.cyan(x)).replace(/^(\s*)- \[ \]/, (_, s) => `${s}${T.muted('☐')}`).replace(/^(\s*)- \[x\]/i, (_, s) => `${s}${T.green('☑')}`);
};

function diffLines(T, patch) {
  return String(patch).split('\n').map((l) => (
    l.startsWith('diff --git') ? T.bold(T.accent(l.replace(/^diff --git a\/(\S+) b\/\S+$/, '$1')))
      : /^(index |--- |\+\+\+ |new file|deleted file|similarity|rename )/.test(l) ? T.faint(l)
        : l.startsWith('@@') ? T.cyan(l)
          : l.startsWith('+') ? T.green(l)
            : l.startsWith('-') ? T.red(l)
              : T.muted(l)));
}

/** Tabs of the detail view for a pick. */
export function detailTabs(sel, view = 'detail') {
  if (view === 'brief') return ['Brief'];
  if (sel?.type === 'msg') return ['Message'];
  if (sel?.type === 'sub') return ['Sub-agent'];
  return sel?.type === 'task' ? ['Overview', 'Activity', 'Diff'] : ['Overview', 'Activity'];
}

/**
 * The detail view: for a task, the lead's instructions and the report, the live activity and its
 * diff; for an agent, its state and tasks and its activity; or the agreed brief.
 * readLog(name) → contents of a file in the run's folder (or null).
 */
export function renderDetail(snap, sel, { width = 100, height = 34, color = true, now = Date.now(), frame = 0, scroll = 0, readLog = () => null, view = 'detail', tab = 0, steer = false, compose = null, notice = '' } = {}) {
  const W = Math.max(60, width);
  const H = Math.max(14, height);
  const T = themeFor(color);
  const run = snap.run || {};
  const tabs = detailTabs(sel, view);
  const which = tabs[Math.min(tab, tabs.length - 1)];
  const IW = W - 4;
  const body = [];
  const heading = (t, extra = '') => { if (body.length) body.push(''); body.push(`${T.bold(t)}${extra ? `  ${T.muted(extra)}` : ''}`); };
  const readTree = (agent, logName) => treeFor(snap, agent, logName, readLog);
  const activity = (agent, logName, live) => {
    const tree = readTree(agent, logName);
    if (snap.demo && tree?.items.length) body.push(T.faint('(simulated)'));
    if (tree === null) body.push(T.faint('This CLI reports only when it finishes; its answer is under Overview.'));
    else if (!tree.items.length) body.push(T.faint('(nothing yet)'));
    else body.push(...treeLines(T, tree.items, { frame, expand: true }));
    if (live) body.push(`${T.yellow(SPIN[frame % SPIN.length])} ${T.muted(tree?.now || '')}`.trimEnd());
  };
  const subList = (agent, logName) => {
    const subs = (readTree(agent, logName)?.items || []).filter((x) => x.kind === 'sub');
    if (!subs.length) return;
    heading('Sub-agents', `${subs.length} started by this agent · the Activity tab shows what each did`);
    for (const it of subs) {
      const meta = subMeta(it);
      body.push(`${subIcon(T, it, frame)} ${T.magenta('⑂')} ${T.bold(it.title)}${meta ? `  ${T.faint(meta)}` : ''}`);
      const line = it.status === 'running' ? it.now && `${it.now}…` : it.summary;
      if (line) body.push(...wrapText(line, IW, '    ').map((l) => T.muted(l)));
    }
  };
  let title = '';
  let right = '';

  if (view === 'brief') {
    title = `${T.bold('Brief')} ${T.muted('· agreed with the human before the team started')}`;
    body.push(...(run.brief ? wrapText(run.brief, IW, '').map((l) => md(T, l)) : [T.muted('This run had no brief: it started without the lead\'s questions.')]));
  } else if (sel?.type === 'node') {
    const n = run.nodes?.[sel.id];
    if (n) {
      title = `${n.auditor ? T.magenta('◎') : n.depth === 0 ? T.accent('★') : T.faint('•')} ${T.bold(sel.id)}  ${T.vendor(n.agent, n.label)}`;
      right = statusCell(n, T, now, frame);
      if (which === 'Overview') {
        body.push(`${T.muted('role')} ${n.role || '—'}    ${T.muted('mode')} ${n.mode}${n.parent ? `    ${T.muted('reports to')} ${n.parent}` : ''}`);
        body.push(`${T.muted('cost')} ${money(n.costUsd) || '—'}    ${T.muted('tokens')} ${n.tokens ? tok(n.tokens).replace(' tok', '') : '—'}    ${T.muted('runs')} ${n.runs || 0}`);
        if (n.task) body.push(`${T.muted('now')}  ${n.task}`);
        const mine = (run.tasks || []).filter((t) => t.assignee === sel.id);
        if (mine.length) {
          heading('Tasks');
          const icon = ICON(T, frame);
          for (const t of mine) body.push(`${icon[t.status] || T.faint('○')} ${T.bold(t.id)} ${t.title}${t.durationMs ? T.muted(`  ${fmtDuration(t.durationMs)}`) : ''}`);
        }
        subList(n.agent, n.log);
        const latest = mine.filter((t) => t.result).at(-1);
        if (latest) { heading('Last report', `${latest.id} · ${latest.title}`); body.push(...wrapText(latest.result, IW, '').map((l) => md(T, l))); }
      } else activity(n.agent, n.log, ['working', 'planning', 'reviewing'].includes(n.status));
    }
  } else if (sel?.type === 'task') {
    const t = (run.tasks || []).find((x) => x.id === sel.id);
    if (t) {
      const n = run.nodes?.[t.assignee] || {};
      title = `${T.bold(t.id)}  ${t.title}`;
      right = `${(ICON(T, frame)[t.status] || '')} ${T.muted(t.status)}`;
      const time = t.durationMs ? fmtDuration(t.durationMs) : t.startedAt ? fmtDuration(now - Date.parse(t.startedAt)) : '';
      if (which === 'Overview') {
        body.push(`${T.vendor(n.agent, t.assignee)} ${T.muted(`(${t.model ? `${n.agent} · ${t.model}` : n.label || n.agent || ''})`)}    ${T.muted('mode')} ${t.mode}${time ? `    ${T.muted('time')} ${time}` : ''}${t.dependsOn?.length ? `    ${T.muted('after')} ${t.dependsOn.join(', ')}` : ''}`);
        heading('Instructions', `what ${t.lead || 'the lead'} told ${t.assignee}`);
        body.push(...(t.prompt ? wrapText(t.prompt, IW, '').map((l) => md(T, l)) : [T.muted('(not recorded)')]));
        if (t.steers?.length) {
          heading('Steering', `messages that reached ${t.assignee} while it worked`);
          for (const s of t.steers) body.push(...wrapText(`${s.revise ? '↺' : '✉'} ${s.from}: ${s.text}`, IW, '').map((l) => T.accent(l)), T.faint(`  ${new Date(s.at).toLocaleTimeString([], { hour12: false })} · ${s.how === 'revise' ? 're-queued for a revision' : s.how === 'resume' ? 'resumed its session' : 'restarted with it (no session to resume)'}`));
        }
        if (t.result) { heading('Report', `${t.assignee}'s answer`); body.push(...wrapText(t.result, IW, '').map((l) => md(T, l))); }
        if (t.merge) { heading('Worktree'); body.push(...wrapText(t.merge, IW, '')); }
        subList(n.agent, t.log);
      } else if (which === 'Activity') activity(n.agent, t.log, t.status === 'running');
      else {
        const patch = t.patch ? readLog(t.patch) : null;
        if (patch?.trim()) body.push(...diffLines(T, patch));
        else body.push(T.muted(t.status === 'running' || t.status === 'waiting' ? 'The diff appears when the task finishes.' : t.mode === 'read' ? 'A read-only task changes no files.' : 'No changes recorded for this task.'));
      }
    }
  } else if (sel?.type === 'sub') {
    const n = run.nodes?.[sel.node] || {};
    const it = findSub(readTree(n.agent, sel.log || n.log)?.items, sel.id);
    title = `${T.magenta('⑂')} ${T.bold(it?.title || 'sub-agent')}  ${T.muted('run by')} ${T.vendor(n.agent, sel.node)}`;
    if (!it) body.push(T.muted('This sub-agent is no longer in the log of its agent (it moved on to another task).'));
    else {
      right = it.status === 'running' ? T.yellow(`${SPIN[frame % SPIN.length]} running`) : it.status === 'failed' ? T.red('✗ failed') : T.green('✓ done');
      const meta = [it.type && `${T.muted('type')} ${it.type}`, it.tools && `${T.muted('tools')} ${it.tools}`, it.tokens && `${T.muted('tokens')} ${tok(it.tokens).replace(' tok', '')}`, it.ms && `${T.muted('time')} ${fmtDuration(it.ms)}`].filter(Boolean);
      if (meta.length) body.push(meta.join('    '));
      if (it.prompt) { heading('Asked to', `what ${sel.node} told it`); body.push(...wrapText(it.prompt, IW, '').map((l) => md(T, l))); }
      heading('Activity');
      const steps = treeLines(T, it.items, { frame, expand: true });
      body.push(...(steps.length ? steps : [T.faint('(nothing yet)')]));
      if (it.status === 'running') body.push(nowOf(it) ? T.muted(`${nowOf(it)}…`) : T.yellow(SPIN[frame % SPIN.length]));
      if (it.report || it.summary) { heading('Report', `what it told ${sel.node}`); body.push(...wrapText(it.report || it.summary, IW, '').map((l) => md(T, l))); }
    }
  } else if (sel?.type === 'msg') {
    const m = (snap.messages || []).find((x) => x.seq === sel.id);
    title = m ? `${T.bold('Message')}  ${T.muted(m.kind || 'msg')}` : T.bold('Message');
    if (m) { right = T.muted(timeOf(m)); body.push(...messageLines(T, snap, m, IW)); } else body.push(T.muted('(this message is gone from the window)'));
  }

  const tabBar = tabs.length > 1 ? tabs.map((x) => (x === which ? T.accent(T.bold(`▍${x}`)) : T.muted(` ${x}`))).join('   ') : '';
  const room = Math.max(3, H - 3 - (tabBar ? 2 : 0));
  const top = Math.max(0, Math.min(scroll, body.length - room));
  const page = body.slice(top, top + room);
  const lines = [...(tabBar ? [tabBar, T.faint('─'.repeat(IW))] : []), ...page];
  const scrollInfo = body.length > room ? T.muted(`${top + 1}–${Math.min(body.length, top + room)} of ${body.length}`) : '';
  const panel = box(T, { title, right, lines, width: W, height: H - 1, active: true });
  const keys = [['esc', 'back'], ...(tabs.length > 1 ? [['tab', 'switch tab']] : []), ['↑↓', 'scroll'], ...(steer && view === 'detail' && steerTarget(snap, sel) ? [['m', 'message']] : []), ...(steer && view === 'detail' && reviseTarget(snap, sel) ? [['r', 'revise']] : []), ['q', 'quit']];
  return [...panel, compose ? composeBar(T, compose, W) : keyBar(T, keys, notice || scrollInfo, W)].map((l) => cut(l, W)).join('\n');
}

export function snapshot(root, { runId } = {}) {
  const st = readState(root);
  const run = runId ? st.runs[runId] || null : latestRun(root);
  let messages = readLog(root, { limit: 200 });
  if (run) messages = messages.filter((m) => Date.parse(m.ts) >= Date.parse(run.started) - 1000);
  return { run, root, agents: listAgents(root), tasks: st.tasks, messages: messages.slice(-60), leases: listLeases(root) };
}

/** Frames of a recorded run: [{ t, snap }] from .headagent/runs/<id>.timeline.jsonl + the bus log. */
export function loadTimeline(root, idOrPath) {
  const path = idOrPath.endsWith('.jsonl') ? idOrPath : timelinePath(root, idOrPath);
  const raw = readText(path);
  if (!raw) throw new Error(`No timeline at ${path}.`);
  const entries = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const log = readLog(root);
  return entries.map((e) => ({
    t: e.t,
    snap: { run: e.run, root, messages: log.filter((m) => m.seq <= e.seq && Date.parse(m.ts) >= Date.parse(e.run.started) - 1000).slice(-60), leases: [] },
  }));
}

// ------------------------------------------------------------------ live loop

/**
 * Redraw `getSnap()` until `done()` is true, the signal aborts, or the user presses q.
 * Uses the alternate screen; returns the last rendered frame (without colors if !color).
 */
/** A full-screen page of text inside the dashboard (an agent's answer), scrollable. */
function renderText(T, { title, right = '', lines }, { width, height, scroll }) {
  const room = height - 3;
  const s = Math.max(0, Math.min(scroll, Math.max(0, lines.length - room)));
  const more = lines.length > room ? T.muted(`${s + 1}–${Math.min(lines.length, s + room)} of ${lines.length}`) : '';
  return [...box(T, { title, right: right || more, lines: lines.slice(s, s + room), width, height: height - 1, active: true }), keyBar(T, [['↑↓', 'scroll'], ['m', 'reply'], ['esc', 'back']], '', width)].map((l) => cut(l, width)).join('\n');
}

/**
 * stay: keep the dashboard open when the run ends (the app does: you can ask for changes with c,
 * talk to an agent with m, and q goes back to the run's screen). Otherwise it closes holdMs after done().
 */
export async function liveDashboard(getSnap, { interval = 250, signal, done, out = process.stdout, input = process.stdin, now = () => Date.now(), holdMs = 0, steer = false, from = 'human', stay = false, quitLabel = 'quit' } = {}) {
  const color = true; // the theme decides: truecolor, 256 colors, or none with NO_COLOR
  const T = themeFor(color);
  let frame = 0;
  let quit = false;
  let ui = { view: 'main', selected: -1, scroll: 0, tab: 0 };
  let current = null;
  let notice = null; // { text, until }: what happened to the last message you sent
  let talking = null; // { to, started }: an agent answering you after the run
  const readLog = (name) => (current?.root && current.run?.id ? readText(join(current.root, '.headagent', 'runs', current.run.id, name)) : null);
  let redraw = () => {};
  // What you picked is kept as the row itself, not its place: sub-agents and messages come and go,
  // and the pick must stay on the same thing (a finished sub-agent hands it back to its agent).
  const rowsOf = (snap) => (snap ? selectables(snap, { readTree: (agent, logName) => treeFor(snap, agent, logName, readLog) }) : []);
  const resync = () => {
    if (!current || ui.view !== 'main') return;
    const list = rowsOf(current);
    if (!ui.pick) { if (ui.selected >= list.length) ui.selected = -1; return; }
    let i = list.findIndex((x) => selKey(x) === selKey(ui.pick));
    if (i < 0 && ui.pick.type === 'sub') i = list.findIndex((x) => x.type === 'node' && x.id === ui.pick.node);
    if (i < 0) i = Math.min(ui.selected, list.length - 1);
    ui.selected = i;
    ui.pick = i >= 0 ? list[i] : null;
  };
  const onKey = (k) => {
    resync();
    const sel = ui.pick || null;
    // steer: a live run you can message (m); never a replay or the demo.
    const target = steer && current?.root && ui.view !== 'brief' ? steerTarget(current, sel) : null;
    const revise = steer && current?.root && ui.view !== 'brief' ? reviseTarget(current, sel) : null;
    const chat = steer && current?.root ? (ui.view === 'text' && ui.page?.to ? { to: ui.page.to, chat: true } : ui.view !== 'brief' ? chatTarget(current, sel) : null) : null;
    const follow = steer && current?.root && ui.view === 'main' ? followUpTarget(current) : null;
    const approval = steer && current?.root ? approvalTarget(current) : null;
    const wasMain = ui.view === 'main';
    ui = dashKey(ui, String(k), rowsOf(current).length, detailTabs(sel, ui.view).length, target, revise, chat, follow, approval);
    if (wasMain) ui.pick = ui.selected >= 0 ? rowsOf(current)[ui.selected] || null : null;
    if (ui.send?.ask) {
      const { ask, allow, always, note } = ui.send;
      try {
        const a = answerApproval(current.root, { runId: current.run?.id, id: ask, allow, always, note, from });
        notice = { text: allow ? T.green(`✓ ${a.node} may ${a.title}${always ? ' (always, this run)' : ''}`) : T.yellow(`✗ told ${a.node} no`), until: Date.now() + 5000 };
      } catch (e) { notice = { text: T.red(e.message), until: Date.now() + 5000 }; }
      delete ui.send;
    } else if (ui.send?.approve || ui.send?.planChange) {
      const { text, planChange } = ui.send;
      import('./team.js').then(({ answerPlan }) => {
        answerPlan(current.root, { runId: current.run?.id, ...(planChange ? { change: text } : { approve: true }), from });
        notice = { text: planChange ? T.accent('↻ sent to the lead: it writes the plan again') : T.green('✓ plan approved: the team starts'), until: Date.now() + 6000 };
      }).catch((e) => { notice = { text: T.red(e.message), until: Date.now() + 6000 }; }).finally(() => redraw());
      delete ui.send;
    } else if (ui.send?.followUp) {
      const { text } = ui.send;
      const runId = current.run?.id;
      notice = { text: T.accent('↻ asking the lead for changes: it plans them now, the team works here'), until: Date.now() + 8000 };
      import('./team.js').then(({ followUpRun }) => followUpRun(current.root, { runId, feedback: text, from }))
        .catch((e) => { notice = { text: T.red(`follow-up failed: ${e.message}`), until: Date.now() + 8000 }; });
      delete ui.send;
    } else if (ui.send?.chat) {
      const { to, text } = ui.send;
      const runId = current.run?.id;
      const root = current.root;
      talking = { to, started: Date.now() };
      Promise.all([import('./team.js'), import('./app.js')]).then(async ([{ talkTo }, { renderMarkdown }]) => {
        const r = await talkTo(root, { runId, name: to, text });
        const w = (out.columns || 101) - 5;
        ui = { ...ui, view: 'text', scroll: 0, page: { to, title: `${T.bold(to)} ${T.muted('answers')}`, lines: [T.accent(T.bold('you')), ...wrapText(text, w), '', T.bold(to), ...renderMarkdown(T, r.reply, w - 2).map((l) => `  ${l}`)] } };
      }).catch((e) => { notice = { text: T.red(`${to} could not answer: ${e.message}`), until: Date.now() + 8000 }; })
        .finally(() => { talking = null; redraw(); });
      delete ui.send;
    } else if (ui.send) {
      try {
        const r = postSteer(current.root, { to: ui.send.to, text: ui.send.text, from, runId: current.run?.id, revise: ui.send.revise });
        const label = ui.send.revise ? 're-queued' : 'sent';
        const note = ui.send.revise
          ? (r.task ? ': it re-plans and runs again with your message as the revision' : ': no task for that agent right now, nothing will change')
          : (r.busy ? ': it takes it in and carries on' : `, but it is ${r.node.status} now`);
        notice = { text: T.green(`${ui.send.revise ? '↺' : '✉'} ${label} to ${ui.send.to}${note}`), until: Date.now() + 5000 };
      } catch (e) { notice = { text: T.red(`not sent: ${e.message}`), until: Date.now() + 6000 }; }
      delete ui.send;
    }
    if (ui.quit) quit = true;
    redraw();
  };
  const raw = input?.isTTY && input.setRawMode;
  if (raw) { input.setRawMode(true); input.resume(); input.on('data', onKey); }
  out.write(`${ESC}?1049h${ESC}?25l`);
  const restore = () => out.write(`${ESC}?25h${ESC}?1049l`);
  process.once('exit', restore);
  let last = '';
  let finishedAt = null;
  try {
    const paint = (advance) => {
      const opts = { width: (out.columns || 101) - 1, height: out.rows || 34, color, now: now(), frame: advance ? frame++ : frame };
      resync();
      const sel = ui.pick || null;
      const busyNote = talking ? T.accent(`${SPIN[frame % SPIN.length]} ${talking.to} is answering… ${Math.round((Date.now() - talking.started) / 1000)}s`) : '';
      const talk = { steer: steer && Boolean(raw) && Boolean(current?.root), compose: ui.compose || null, notice: busyNote || (notice && Date.now() < notice.until ? notice.text : ''), quitLabel };
      const screen = ui.view === 'text' && ui.page
        ? (ui.compose ? `${renderText(T, ui.page, { ...opts, scroll: ui.scroll }).split('\n').slice(0, -1).join('\n')}\n${composeBar(T, ui.compose, opts.width)}` : renderText(T, ui.page, { ...opts, scroll: ui.scroll }))
        : ui.view === 'main' || (!sel && ui.view === 'detail')
        ? renderDashboard(current, { ...opts, selected: ui.selected, interactive: Boolean(raw), readLog, ...talk })
        : renderDetail(current, sel, { ...opts, scroll: ui.scroll, readLog, view: ui.view, tab: ui.tab, ...talk });
      if (ui.view === 'main') last = screen;
      out.write(`${ESC}H${screen.split('\n').map((l) => `${l}${ESC}K`).join('\n')}${ESC}J`);
    };
    redraw = () => { if (current && !quit) paint(false); };
    let rang = new Set();
    for (;;) {
      const snap = getSnap();
      current = snap;
      // A new question rings the terminal's bell once, so you hear it from another window.
      const asked = pendingAsks(snap?.run).map((a) => a.id);
      if (asked.some((id) => !rang.has(id))) out.write('\x07');
      rang = new Set(asked);
      paint(true);
      if (ui.view !== 'main') last = renderDashboard(snap, { width: (out.columns || 101) - 1, height: out.rows || 34, color, now: now(), frame, readLog });
      if (quit || signal?.aborted) break;
      // Once you start looking around, the screen stays until you press q.
      if (!(stay && raw) && done?.(snap) && (ui.selected < 0 || !raw)) { finishedAt ??= Date.now(); if (Date.now() - finishedAt >= holdMs) break; }
      await new Promise((r) => setTimeout(r, interval));
    }
  } finally {
    if (raw) { input.off('data', onKey); input.setRawMode(false); input.pause(); }
    process.off('exit', restore);
    restore();
  }
  return { frame: last, quit };
}

// ------------------------------------------------------------------ demo

/**
 * A scripted, clearly-labelled simulated run of a mixed-vendor team with a sub-team, so people
 * can see the dashboard without installing or paying for anything. Returns snapshot(tMs).
 */
const DEMO_PROMPTS = {
  T1: 'Add a token-bucket rate limiter as Express middleware in src/middleware/rateLimit.ts and mount it in src/server.ts for /api. Key by API token; anonymous requests by client IP, trusting X-Forwarded-For only from the proxies in config.trustedProxies. 100 req/min, burst 20. Over the limit: 429 with a Retry-After header in seconds. Add tests for the limit, the header and the spoofed-header case. Lease the files before you edit.',
  T2: 'Show a retry banner in the web app when the API answers 429: count down from Retry-After and retry once. Lead your sub-team: ui builds the component, a11y audits it.',
  T3: 'Review T1\'s limiter for bypasses: spoofed X-Forwarded-For, IPv6 address rotation, many tokens exhausting memory. Read-only: report findings with file and line.',
  T4: 'Build <RetryBanner/> in web/src/components: listen for 429 from the API client, read Retry-After, show a countdown, retry once. Add a story and tests.',
  T5: 'Audit <RetryBanner/> for accessibility: it must be announced (aria-live) without stealing focus, and meet contrast. Read-only: list issues.',
};

const DEMO_STEPS = {
  'lead-plan': [[1, 'read README.md'], [2, 'search app.use('], [3, 'read src/server.ts'], [4, 'read web/src/api/client.ts'], [5, '› Plan: 3 tasks, backend first, banner and review after it']],
  T1: [[6, 'read src/server.ts'], [7, 'search trustedProxies'], [9, 'create src/middleware/rateLimit.ts'], [11, 'edit src/server.ts'], [13, 'create test/rateLimit.test.ts'], [15, '$ npm test'], [18, '› 9 new tests pass; npm test is green']],
  T3: [[20, 'read src/middleware/rateLimit.ts'], [22, 'search x-forwarded-for'], [24, '$ npm test -- rateLimit'], [27, '› No bypass found; suggest an LRU cap on the bucket map']],
  T2: [[20, '› splitting the banner work for ui and a11y']],
  T4: [[24, 'read web/src/api/client.ts'], [26, 'create web/src/components/RetryBanner.tsx'], [29, 'create web/src/components/RetryBanner.test.tsx'], [31, '$ npm run test --workspace web'], [32, '› Banner with countdown, 3 tests pass']],
  T5: [[34, 'read web/src/components/RetryBanner.tsx'], [36, '$ npm run lint --workspace web'], [38, '› aria-live missing; contrast OK']],
  'lead-review': [[44, '$ git diff --stat'], [45, 'read src/middleware/rateLimit.ts'], [46, 'read web/src/components/RetryBanner.tsx'], [47, '$ npm test'], [49, '› Approve: every acceptance criterion is met']],
  audit: [[51, '$ git diff'], [52, '$ npm test'], [54, 'read test/rateLimit.test.ts'], [56, '› Approve: the diff matches the reports']],
};

// Sub-agents the simulated agents start: [log, after step #, { title, type, prompt, from, to, steps, summary, tokens }].
const DEMO_SUBS = [
  ['lead-plan', 1, { title: 'Map the API surface', type: 'Explore', prompt: 'List every route under /api and the middleware each one passes through.', from: 1, to: 4, steps: [[1.5, 'search router.'], [2, 'read src/routes/index.ts'], [3, 'read src/routes/keys.ts']], summary: '14 routes under /api, all behind auth(); none rate-limited yet.', tokens: 9_400 }],
  ['T3', 1, { title: 'Probe IPv6 rotation', type: 'general-purpose', prompt: 'Can a client rotate IPv6 addresses inside one /64 to get fresh buckets? Read the key function and try it in a test.', from: 21, to: 26, steps: [[21, 'read src/middleware/rateLimit.ts'], [22, 'create /tmp/ipv6-probe.test.ts'], [24, '$ npm test -- ipv6-probe'], [25, 'delete /tmp/ipv6-probe.test.ts']], summary: 'No bypass: addresses are keyed by their /64, so rotation inside it shares one bucket.', tokens: 18_200 }],
  ['T3', 2, { title: 'Spoof X-Forwarded-For', type: 'general-purpose', prompt: 'Send requests with forged X-Forwarded-For from an untrusted peer and check which bucket they land in.', from: 22, to: 27, steps: [[22, 'search trustedProxies'], [23, 'read src/config.ts'], [25, '$ npm test -- rateLimit']], summary: 'Forged headers from untrusted peers are ignored; the peer address is used.', tokens: 12_700 }],
];

function demoTree(log, steps, sec) {
  const items = steps.map((text) => ({ kind: 'step', text }));
  const subs = DEMO_SUBS.filter(([l, , d]) => l === log && d.from <= sec);
  subs.forEach(([, after, d], i) => {
    const running = sec < d.to;
    const kids = d.steps.filter(([t]) => t <= sec).map(([, text]) => ({ kind: 'step', text }));
    const sub = { kind: 'sub', id: `demo-${log}-${i}`, title: d.title, type: d.type, prompt: d.prompt, status: running ? 'running' : 'done', items: kids, tools: kids.length, tokens: Math.round(d.tokens * Math.min(1, (sec - d.from) / (d.to - d.from))), ms: Math.round((Math.min(sec, d.to) - d.from) * 1000), now: running ? kids.at(-1)?.text : null, summary: running ? null : d.summary, report: running ? null : d.summary };
    items.splice(Math.min(items.length, after + i), 0, sub);
  });
  return { items };
}

export function demoRun({ start = Date.now() } = {}) {
  const N = (name, agent, model, label, depth, parent, last, prefix, role, mode = 'write') =>
    ({ name, agent, model, label, depth, parent, last, prefix, role, mode, status: 'idle', task: null, since: null, costUsd: 0, tokens: 0, runs: 0 });
  const nodes = {
    auditor: { ...N('auditor', 'codex', 'gpt-6-luna', 'Codex CLI · gpt-6-luna', 0, null, true, '', 'independent auditor', 'read'), auditor: true },
    lead: N('lead', 'claude', 'claude-fable-5-2', 'Claude Code · claude-fable-5-2', 0, null, true, '', 'lead', 'read'),
    backend: N('backend', 'codex', 'gpt-6-luna', 'Codex CLI · gpt-6-luna', 1, 'lead', false, '', 'API & middleware'),
    frontend: N('frontend', 'antigravity', 'gemini-4-hydrogen-medium', 'Antigravity · gemini-4-hydrogen-medium', 1, 'lead', false, '', 'leads the UI sub-team'),
    ui: N('ui', 'opencode', 'ollama/qwen2.5-coder:14b', 'OpenCode · ollama/qwen2.5-coder:14b', 2, 'frontend', false, '│  ', 'components (local model)'),
    a11y: N('a11y', 'claude', 'claude-haiku-5-5', 'Claude Code · claude-haiku-5-5', 2, 'frontend', true, '│  ', 'accessibility audit', 'read'),
    review: N('review', 'claude', 'claude-sonnet-5-6', 'Claude Code · claude-sonnet-5-6', 1, 'lead', true, '', 'security review', 'read'),
  };
  const goal = 'Add rate limiting to the public API and show a friendly retry banner in the web app';
  const iso = (s) => new Date(start + s * 1000).toISOString();
  const T = (id, title, assignee, mode, dependsOn = []) => ({ id, title, assignee, mode, dependsOn, status: 'waiting', startedAt: null, durationMs: null, lead: assignee === 'ui' || assignee === 'a11y' ? 'frontend' : 'lead', prompt: DEMO_PROMPTS[id], log: id, result: null });
  const brief = '## Goal\nRate-limit the public API and tell web users when to retry.\n\n## Decisions\n- Limit per API token; anonymous calls by client IP, trusting X-Forwarded-For only from configured proxies (your answer).\n- 100 requests/minute, burst 20 (lead\'s recommendation).\n- 429 responses carry Retry-After in seconds.\n- The web banner counts down and retries once; it never blocks the page.\n\n## Acceptance criteria\n- [ ] 101st request in a minute gets 429 with Retry-After\n- [ ] Tokens and IPs have separate buckets; spoofed X-Forwarded-For is ignored\n- [ ] Banner announces itself to screen readers (aria-live) without stealing focus\n- [ ] Existing tests pass, new ones cover the limiter and the banner\n\n## Out of scope\n- Per-endpoint limits, Redis-backed buckets';
  // [second, mutate(run, say)]
  const script = [
    [0, (r, say) => { r.status = 'planning'; node(r, 'lead', 'planning', 'splitting the goal into tasks', 0); say('lead', '*', 'status', 'Team run started: ' + goal); }],
    [5, (r, say) => {
      node(r, 'lead', 'supervising', '3 task(s) assigned', 5, 0.21); r.status = 'running';
      r.tasks = [
        T('T1', 'Token-bucket limiter middleware + 429 responses', 'backend', 'write'),
        T('T2', 'Retry banner for 429s in the web app', 'frontend', 'write', ['T1']),
        T('T3', 'Security review of the limiter (bypass, IPv6, proxies)', 'review', 'read', ['T1']),
      ];
      say('lead', '*', 'plan', 'Plan (3 tasks): T1 → backend · T2 → frontend after T1 · T3 → review after T1');
      say('lead', 'backend', 'task', 'New task T1: Token-bucket limiter middleware + 429 responses');
      node(r, 'frontend', 'waiting', 'T2 Retry banner for 429s', 5); node(r, 'review', 'waiting', 'T3 Security review', 5);
    }],
    [6, (r, say) => { task(r, 'T1', 'running', 6); node(r, 'backend', 'working', 'T1 Token-bucket limiter middleware', 6); say('backend', '*', 'lease', 'backend is editing src/middleware/rateLimit.ts, src/server.ts'); r.leases = [{ path: 'src/middleware/rateLimit.ts', agent: 'backend' }, { path: 'src/server.ts', agent: 'backend' }]; }],
    [13, (r, say) => { say('backend', 'review', 'message', 'Heads-up: keys are per API token, falling back to client IP behind trusted proxies only.'); }],
    [19, (r, say) => {
      task(r, 'T1', 'done', 19, 13, 'Added src/middleware/rateLimit.ts: a token bucket per API token (client IP for anonymous calls, X-Forwarded-For only from trusted proxies). 429 responses set Retry-After. 9 new tests, all passing; npm test is green.'); node(r, 'backend', 'done', 'T1 Token-bucket limiter middleware', 19, 0.34, 48_000); r.leases = [];
      say('backend', 'lead', 'result', 'T1 done by backend: limiter + Retry-After header, 9 tests passing');
      task(r, 'T3', 'running', 19); node(r, 'review', 'working', 'T3 Security review of the limiter', 19);
      task(r, 'T2', 'running', 19); node(r, 'frontend', 'planning', 'T2 → splitting for the UI sub-team', 19);
    }],
    [23, (r, say) => {
      node(r, 'frontend', 'supervising', '2 task(s) assigned', 23, 0.05, 21_000);
      r.tasks.push(T('T4', 'RetryBanner component wired to 429 + Retry-After', 'ui', 'write'), T('T5', 'Audit banner: aria-live, focus, contrast', 'a11y', 'read', ['T4']));
      say('frontend', 'ui', 'task', 'New task T4: RetryBanner component wired to 429 + Retry-After');
      task(r, 'T4', 'running', 23); node(r, 'ui', 'working', 'T4 RetryBanner component', 23); node(r, 'a11y', 'waiting', 'T5 Audit banner', 23);
    }],
    [28, (r, say) => { task(r, 'T3', 'done', 28, 9, 'No bypass found: spoofed X-Forwarded-For from untrusted peers is ignored, IPv6 /64s share a bucket. Suggestion: cap the bucket map (LRU, 50k keys) so a flood of tokens cannot exhaust memory.'); node(r, 'review', 'done', 'T3 Security review', 28, 0.09, 31_000); say('review', 'lead', 'result', 'T3 done by review: no bypass found; suggest a cap on bucket map size'); }],
    [33, (r, say) => {
      task(r, 'T4', 'done', 33, 10, '<RetryBanner/> listens for 429s, reads Retry-After and counts down, then retries once. Story and 3 tests added.'); node(r, 'ui', 'done', 'T4 RetryBanner component', 33, 0, 26_000);
      say('ui', 'frontend', 'result', 'T4 done by ui: <RetryBanner/> with countdown from Retry-After');
      task(r, 'T5', 'running', 33); node(r, 'a11y', 'working', 'T5 Audit banner', 33);
    }],
    [37, (r, say) => { say('a11y', 'ui', 'message', 'Banner needs aria-live="polite" and should not steal focus — noted for the lead.'); }],
    [39, (r, say) => {
      task(r, 'T5', 'done', 39, 6, '1 issue: the banner must use aria-live="polite" and must not move focus. Contrast is 7.1:1, fine.'); node(r, 'a11y', 'done', 'T5 Audit banner', 39, 0.01, 12_000);
      say('a11y', 'frontend', 'result', 'T5 done by a11y: 1 issue (aria-live), contrast OK');
      node(r, 'frontend', 'reviewing', 'reviewing the sub-team round', 39);
    }],
    [43, (r, say) => {
      task(r, 'T2', 'done', 43, 24, 'Banner shipped by ui, a11y audit applied (aria-live added). Sub-team review approved.'); node(r, 'frontend', 'done', 'T2 Retry banner for 429s', 43, 0.04, 18_000);
      say('frontend', 'lead', 'result', 'T2 done by frontend: banner shipped, aria-live added after a11y audit');
      r.status = 'reviewing'; node(r, 'lead', 'reviewing', 'reviewing round 1', 43);
    }],
    [50, (r, say) => {
      node(r, 'lead', 'done', null, 50, 0.38); r.status = 'auditing';
      say('lead', '*', 'review', 'Round 1 review: APPROVE — limiter, banner and a11y fix verified; 14 tests pass');
      node(r, 'auditor', 'reviewing', "auditing lead's result", 50); r.audit = { status: 'reviewing', round: 1 };
    }],
    [57, (r, say) => {
      node(r, 'auditor', 'done', 'verdict APPROVE', 57, 0.12, 41_000); r.audit = { status: 'APPROVE', round: 1 };
      r.status = 'approved'; r.ended = iso(57);
      say('auditor', '*', 'audit', "Audit 1: APPROVE — diff matches the reports; the lead's review holds up");
    }],
  ];
  function node(r, name, status, taskText, s, cost = 0, tokens = 0) {
    const n = r.nodes[name];
    if (n.status !== status) n.since = iso(s);
    n.status = status; n.task = taskText; n.costUsd += cost; n.tokens += tokens; r.costUsd += cost;
  }
  function task(r, id, status, s, dur, result) {
    const t = r.tasks.find((x) => x.id === id);
    t.status = status;
    if (result) t.result = result;
    if (status === 'running') t.startedAt = iso(s);
    if (dur) t.durationMs = dur * 1000;
  }
  const length = 57;
  return {
    length,
    at(ms) {
      const sec = ms / 1000;
      const run = { id: 'demo', kind: 'team', goal, brief, status: 'planning', started: iso(0), ended: null, round: 1, rounds: 2, costUsd: 0, audit: { status: 'pending', round: 0 }, nodes: structuredClone(nodes), order: Object.keys(nodes), tasks: [], leases: [] };
      const messages = [];
      let seq = 0;
      for (const [s, fn] of script) {
        if (s > sec) break;
        fn(run, (from, to, kind, text) => messages.push({ seq: ++seq, ts: iso(s), from, to, kind, text }));
      }
      // Simulated live activity: which steps each agent has taken by now.
      const steps = Object.fromEntries(Object.entries(DEMO_STEPS).map(([k, list]) => [k, list.filter(([s]) => s <= sec).map(([, st]) => st)]));
      for (const n of Object.values(run.nodes)) n.log = n.name === 'lead' ? (sec >= 43 ? 'lead-review' : 'lead-plan') : n.name === 'auditor' ? 'audit' : (run.tasks.filter((t) => t.assignee === n.name && t.startedAt).at(-1)?.id || null);
      const trees = Object.fromEntries(Object.entries(steps).map(([k, list]) => [k, demoTree(k, list, sec)]));
      return { run, messages, leases: run.leases, demo: true, steps, trees };
    },
  };
}
