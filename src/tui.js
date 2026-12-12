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
import { activityOf } from './runners.js';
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

function msgLine(m, T, nodes, width) {
  const who = (name) => T.vendor(nodes?.[name]?.agent, name);
  const to = m.to === '*' || m.to === 'all' ? T.muted('all') : who(m.to);
  const kind = {
    task: T.cyan('assign'), result: m.data?.status === 'failed' || /FAILED/.test(m.text) ? T.red('result') : T.green('result'),
    plan: T.magenta('plan'), review: T.magenta('review'), audit: T.magenta('audit'), lease: T.yellow('lease'), status: m.data?.steer ? T.accent('steer') : T.muted('status'), message: T.bold('msg'),
    steer: T.accent('✉ steer'),
  }[m.kind] || T.muted(m.kind || 'msg');
  const t = new Date(m.ts).toLocaleTimeString([], { hour12: false });
  const route = pad(`${who(m.from)} ${T.faint('→')} ${to}`, width > 70 ? 22 : 16);
  return `${width > 70 ? `${T.faint(t)}  ` : ''}${route} ${pad(kind, 7)} ${msgText(m)}`;
}

/** Rows you can pick in the dashboard: the org chart's agents, then the tasks. */
export function selectables(snap) {
  const run = snap.run;
  if (!run) return [];
  return [...(run.order || Object.keys(run.nodes || {})).map((id) => ({ type: 'node', id })), ...(run.tasks || []).map((t) => ({ type: 'task', id: t.id }))];
}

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

function stepsFor(snap, agent, logName, readLog) {
  if (!logName) return [];
  if (snap.steps) return snap.steps[logName] || [];
  const raw = readLog(logName);
  if (!raw?.trim()) return [];
  const steps = activityOf(agent, raw);
  return steps.length ? steps : null; // null: output so far, but nothing step-by-step (the CLI reports at the end)
}

const stepStyle = (T, st) => (st.startsWith('✉') ? T.accent(st) : st.startsWith('$') ? T.yellow(st) : /^(edit|create|delete) /.test(st) ? T.green(st) : st.startsWith('›') ? T.muted(st) : st);

const BUSY = new Set(['working', 'planning', 'reviewing']);

/** Whom `m` would message for this pick: a member on a running task, or a lead / auditor at work. Else null. */
/** A live run whose lead waits for you to approve its plan: { lead }, else null. */
export function approvalTarget(snap) {
  const run = snap?.run;
  if (!run || run.ended || snap.demo || run.planApproval?.status !== 'pending') return null;
  const lead = Object.entries(run.nodes || {}).find(([, n]) => n.depth === 0 && !n.auditor)?.[0] || 'lead';
  return { lead };
}

export function steerTarget(snap, sel) {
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
  const head = compose.planChange ? ` ${T.accent('↻')} ${T.muted('change the plan of')} ${T.bold(compose.to)} ${T.accent('›')} `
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
  const sel = selected >= 0 ? selectables(snap)[selected] : null;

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

  // ---- organization
  if (run) {
    const order = run.order || Object.keys(run.nodes || {});
    const IW = LW - 4;
    const nameW = Math.min(24, Math.max(12, ...order.map((k) => run.nodes[k].prefix.length + k.length + 4)));
    // Narrow panels shrink the vendor/model column first, so status and cost always fit.
    const labelW = Math.max(12, Math.min(32, Math.max(16, ...order.map((k) => run.nodes[k].label.length + 1)), IW - nameW - 16 - 8));
    const statW = 16;
    const costW = 8;
    const taskW = IW - nameW - labelW - statW - costW;
    const rows = order.map((k) => {
      const n = run.nodes[k];
      const branch = n.auditor ? T.magenta('◎ ') : n.depth === 0 ? T.accent('★ ') : T.faint(`${n.prefix}${n.last ? '└─ ' : '├─ '}`);
      const name = n.depth === 0 || order.some((o) => run.nodes[o].parent === k) ? T.bold(k) : k;
      const task = taskW >= 8 && n.task ? (n.status === 'working' || n.status === 'waiting' || n.depth === 0 ? n.task : T.muted(n.task)) : '';
      const cost = n.costUsd ? T.muted(money(n.costUsd)) : n.tokens ? T.faint(tok(n.tokens)) : '';
      return `${pad(branch + name, nameW - 1)} ${pad(T.vendor(n.agent, n.label), labelW - 1)} ${pad(statusCell(n, T, now, frame), statW - 1)} ${taskW >= 8 ? `${pad(task, taskW - 1)} ` : ''}${padLeft(cost, costW)}`;
    });
    const vendors = new Set(order.map((k) => run.nodes[k].agent)).size;
    const selRow = sel?.type === 'node' ? order.indexOf(sel.id) : -1;
    left.push(...box(T, { title: T.bold('Organization'), right: T.muted(`${order.length} agents · ${vendors} vendor${vendors === 1 ? '' : 's'}`), lines: rows, width: LW, selectRow: selRow, active: selRow >= 0 }));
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

  // ---- activity (wide only): what the focused agent is doing
  const msgs = (snap.messages || []).filter((m) => !(m.kind === 'status' && / claimed T\d+/.test(m.text)));
  if (wide) {
    const focus = focusOf(snap, sel);
    const actH = bodyH; // the live activity runs down the whole right side
    const IW = RW - 4;
    let title = T.bold('Activity');
    let sub = '';
    const lines = [];
    if (focus?.type === 'node' && run.nodes[focus.id]) {
      const n = run.nodes[focus.id];
      title = `${T.bold('Activity')} ${T.faint('·')} ${T.vendor(n.agent, focus.id)}`;
      sub = statusCell(n, T, now, frame);
      if (n.task) lines.push(T.muted(cut(n.task, IW)));
      const st = stepsFor(snap, n.agent, n.log, readLog);
      if (st === null) lines.push(T.faint('(this CLI reports only when it finishes)'));
      else if (!st.length) lines.push(T.faint(n.status === 'idle' || n.status === 'waiting' ? '(not started)' : '(nothing yet)'));
      else lines.push(...st.slice(-(actH - 3 - lines.length)).map((s) => stepStyle(T, s)));
      if (['working', 'planning', 'reviewing'].includes(n.status)) lines.push(T.yellow(SPIN[frame % SPIN.length]));
    } else if (focus?.type === 'task') {
      const t = (run.tasks || []).find((x) => x.id === focus.id);
      if (t) {
        const n = run.nodes[t.assignee] || {};
        title = `${T.bold('Activity')} ${T.faint('·')} ${T.bold(t.id)} ${T.vendor(n.agent, t.assignee)}`;
        sub = (ICON(T, frame)[t.status] || '') + ' ' + T.muted(t.status);
        if (t.prompt) lines.push(...wrapText(t.prompt, IW, '').slice(0, 2).map((l) => T.muted(l)), T.faint('─'.repeat(Math.min(IW, 30))));
        const st = stepsFor(snap, n.agent, t.log, readLog);
        if (st === null) lines.push(T.faint('(this CLI reports only when it finishes)'));
        else if (!st.length) lines.push(T.faint(t.status === 'waiting' ? '(waiting for its turn)' : '(nothing yet)'));
        else lines.push(...st.slice(-(actH - 3 - lines.length)).map((s) => stepStyle(T, s)));
        if (t.status === 'running') lines.push(T.yellow(SPIN[frame % SPIN.length]));
      }
    }
    rightCol.push(...box(T, { title, right: sub, lines, width: RW, height: actH, active: Boolean(sel) }));
    const mH = Math.max(4, bodyH - left.length);
    const shownMsgs = msgs.slice(-(mH - 2));
    left.push(...box(T, { title: T.bold('Messages'), right: T.muted('the team bus'), lines: shownMsgs.length ? shownMsgs.map((m) => msgLine(m, T, run?.nodes, LW - 4)) : [T.faint('(quiet)')], width: LW, height: mH }));
  } else {
    const mH = Math.max(4, bodyH - left.length);
    const shownMsgs = msgs.slice(-(mH - 2));
    left.push(...box(T, { title: T.bold('Messages'), right: T.muted('the team bus — every agent reads and writes it'), lines: shownMsgs.length ? shownMsgs.map((m) => msgLine(m, T, run?.nodes, W - 4)) : [T.faint('(quiet)')], width: W, height: mH }));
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
    ? [...(canApprove ? [['a', 'approve plan'], ['e', 'change it']] : []), ['↑↓', 'select'], ['⏎', 'open'], ...(canSteer ? [['m', 'message']] : []), ...(canRevise ? [['r', 'revise']] : []), ...(canFollow ? [['c', 'continue']] : []), ...(canChat ? [['m', `talk to ${canChat.to}`]] : []), ...(run.brief ? [['b', 'brief']] : []), ['q', quitLabel]]
    : [['q', 'quit'], ...(run ? [] : [['headagent', 'start a team']])];
  const waiting = run?.planApproval?.status === 'pending' && !run.ended ? T.yellow(`The lead's plan (${run.planApproval.tasks} task(s), in Messages) waits for your OK.`) : '';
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
    return msg ? { ...s, compose: null, send: { to: s.compose.to, task: s.compose.task, text: msg, ...(s.compose.revise ? { revise: true } : {}), ...(s.compose.chat ? { chat: true } : {}), ...(s.compose.followUp ? { followUp: true } : {}), ...(s.compose.planChange ? { planChange: true } : {}) } } : { ...s, compose: null };
  }
  const up = key === '\u001b[A' || key === 'k';
  const down = key === '\u001b[B' || key === 'j';
  if (key === 'q' || key === '\u0003') return { ...s, quit: true };
  // A plan waiting for approval: a approves it, e writes the change the lead should make.
  if (approval && key === 'a') return { ...s, send: { approve: true } };
  if (approval && key === 'e') return { ...s, compose: { to: approval.lead, text: '', planChange: true } };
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
  const activity = (agent, logName, live) => {
    const st = stepsFor(snap, agent, logName, readLog);
    if (snap.demo && st?.length) body.push(T.faint('(simulated)'));
    if (st === null) body.push(T.faint('This CLI reports only when it finishes; its answer is under Overview.'));
    else if (!st.length) body.push(T.faint('(nothing yet)'));
    else body.push(...st.map((s) => stepStyle(T, s)));
    if (live) body.push(T.yellow(SPIN[frame % SPIN.length]));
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
      } else if (which === 'Activity') activity(n.agent, t.log, t.status === 'running');
      else {
        const patch = t.patch ? readLog(t.patch) : null;
        if (patch?.trim()) body.push(...diffLines(T, patch));
        else body.push(T.muted(t.status === 'running' || t.status === 'waiting' ? 'The diff appears when the task finishes.' : t.mode === 'read' ? 'A read-only task changes no files.' : 'No changes recorded for this task.'));
      }
    }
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
  const onKey = (k) => {
    const sel = current && ui.selected >= 0 ? selectables(current)[ui.selected] : null;
    // steer: a live run you can message (m); never a replay or the demo.
    const target = steer && current?.root && ui.view !== 'brief' ? steerTarget(current, sel) : null;
    const revise = steer && current?.root && ui.view !== 'brief' ? reviseTarget(current, sel) : null;
    const chat = steer && current?.root ? (ui.view === 'text' && ui.page?.to ? { to: ui.page.to, chat: true } : ui.view !== 'brief' ? chatTarget(current, sel) : null) : null;
    const follow = steer && current?.root && ui.view === 'main' ? followUpTarget(current) : null;
    const approval = steer && current?.root ? approvalTarget(current) : null;
    ui = dashKey(ui, String(k), current ? selectables(current).length : 0, detailTabs(sel, ui.view).length, target, revise, chat, follow, approval);
    if (ui.send?.approve || ui.send?.planChange) {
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
      const sel = ui.selected >= 0 ? selectables(current)[ui.selected] : null;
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
    for (;;) {
      const snap = getSnap();
      current = snap;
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
    review: N('review', 'claude', 'claude-sonnet-5-5', 'Claude Code · claude-sonnet-5-5', 1, 'lead', true, '', 'security review', 'read'),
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
      return { run, messages, leases: run.leases, demo: true, steps };
    },
  };
}
