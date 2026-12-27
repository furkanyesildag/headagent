// Full-screen flows inside the app: setting up a team run (a six-step form with a live org chart),
// the lead's questions as cards, the brief, the run itself and its result (report, changes,
// ship), a quick task with live activity, and settings. Everything here renders into App screens
// (see app.js): render(app, W, H) → lines, onKey(key, app) → true when handled.

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyLook, box, BRAND, columns, currentLook, cut, keyBar, LINES, mix, pad, PALETTE, theme, THEMES, VENDORS } from './theme.js';
import { canMake, defaultCritic, isLight } from './solo.js';
import { autoAuditor, chatLog, converse, isStale, logChat, normalizeTeam, orgChart, recoverRun, runPeople, runTeam, talkTo, teamDef, turnTasks } from './team.js';
import { postSteer, readState, updateRun } from './bus.js';
import { ACCESS, accessIds, answerApproval, normAccess, pendingAsks } from './approvals.js';
import { disableSkill, enableSkill, librarySkills, personalSkills, projectSkills, setSkillFor, skillsFrom, skillTargets, skillText } from './skills.js';
import { syncBundle } from './ops.js';
import { runBrief } from './brief.js';
import { defaultChain, delegate, manifestOf, relay } from './orchestrate.js';
import { addCustomModel, modelsByAgent } from './models.js';
import { isGitRepo } from './worktree.js';
import { loadConfig, saveConfig } from './config.js';
import { liveDashboard, snapshot } from './tui.js';
import { activityOf, EFFORTS, interactiveResume } from './runners.js';
import { findRun, hasRemote, isConversationFile, shipCount, shipRun, teamChanges } from './ship.js';
import { menuScreen, renderMarkdown, textScreen, wrap } from './app.js';

const SPIN = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const spin = (app) => SPIN[app.frame % SPIN.length];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const money = (n) => (n ? `$${n < 10 ? n.toFixed(2) : n.toFixed(1)}` : '');

// ---------------------------------------------------------------- a one-line text field

/**
 * Edit a text field { value, cursor } with one key (or a pasted chunk). → { f, submit?, cancel? }
 * With width (the wrap width fieldLines uses), ↑↓ move a line up or down in the wrapped text.
 * Ctrl+Z undoes and Ctrl+Y redoes; a word typed in one go undoes in one step.
 */
export function editText(f, key, { width = 0 } = {}) {
  const chars = [...f.value];
  let cursor = Math.min(f.cursor ?? chars.length, chars.length);
  const undo = f.undo || []; const redo = f.redo || [];
  const keep = (extra = {}) => ({ f: { value: chars.join(''), cursor, undo, redo, ...extra } });
  if (key === '\r' || key === '\n') return { f, submit: true };
  if (key === '\u001b') return { f, cancel: true };
  if (key === '\u001a' || key === '\u0019') {
    const from = key === '\u001a' ? undo : redo; const to = key === '\u001a' ? redo : undo;
    if (!from.length) return { f };
    const snap = from.pop();
    to.push({ value: f.value, cursor });
    return { f: { value: snap.value, cursor: snap.cursor, undo, redo, last: null } };
  }
  if (width > 0 && (key === '\u001b[A' || key === '\u001b[B')) {
    const to = cursor + (key === '\u001b[A' ? -width : width);
    if (to >= 0 && to <= chars.length) cursor = to;
    else cursor = key === '\u001b[A' ? 0 : chars.length;
    return keep({ last: f.last });
  }
  const before = { value: f.value, cursor };
  let op = 'edit';
  if (key === '\u007f' || key === '\b') { if (cursor > 0) { chars.splice(cursor - 1, 1); cursor--; op = 'del'; } }
  else if (key === '\u001b[3~') { chars.splice(cursor, 1); op = 'del'; }
  else if (key === '\u001b[D') { cursor = Math.max(0, cursor - 1); op = 'move'; }
  else if (key === '\u001b[C') { cursor = Math.min(chars.length, cursor + 1); op = 'move'; }
  else if (key === '\u001b[H' || key === '\u0001') { cursor = 0; op = 'move'; }
  else if (key === '\u001b[F' || key === '\u0005') { cursor = chars.length; op = 'move'; }
  else if (key === '\u0015') { chars.splice(0, cursor); cursor = 0; }
  else if (key === '\u0017') { let i = cursor; while (i > 0 && chars[i - 1] === ' ') i--; while (i > 0 && chars[i - 1] !== ' ') i--; chars.splice(i, cursor - i); cursor = i; }
  else if (key.startsWith('\u001b')) { return { f }; /* other escape sequences: ignore */ }
  else {
    // Typed text or a paste: newlines become spaces, other control characters are dropped.
    const ins = [...key.replace(/\r\n|\r|\n/g, ' ').replace(/[\x00-\x1f\x7f]/g, '')];
    if (!ins.length) return { f };
    chars.splice(cursor, 0, ...ins); cursor += ins.length;
    op = ins.length === 1 && ins[0] !== ' ' ? 'type' : 'edit';
  }
  if (op === 'move') return keep({ last: null });
  if (chars.join('') === f.value) return keep({ last: f.last });
  // One undo step per word typed, per run of deletes, and per anything else.
  if (!((op === 'type' || op === 'del') && f.last === op)) { undo.push(before); if (undo.length > 200) undo.shift(); }
  redo.length = 0;
  return keep({ last: op });
}

/** The field wrapped to width w, with a block cursor when focused. */
export function fieldLines(T, f, w, { placeholder = '', focused = true, maxLines = 6 } = {}) {
  const chars = [...f.value];
  if (!chars.length) return [`${focused ? (T.depth ? `\x1b[7m \x1b[27m` : '▏') : ''}${T.faint(placeholder)}`];
  const lines = [];
  let cur = 0;
  for (let i = 0; i <= chars.length; i += w) {
    const seg = chars.slice(i, i + w);
    let line = seg.join('');
    if (focused && f.cursor >= i && (f.cursor < i + w || (i + w > chars.length && f.cursor === chars.length))) {
      const at = f.cursor - i;
      const ch = seg[at] || ' ';
      line = `${seg.slice(0, at).join('')}${T.depth ? `\x1b[7m${ch}\x1b[27m` : `▏${ch === ' ' ? '' : ch}`}${seg.slice(at + 1).join('')}`;
      cur = lines.length;
    }
    lines.push(line);
    if (i + w >= chars.length && i + w !== chars.length) break;
  }
  const start = Math.max(0, Math.min(cur - maxLines + 1, lines.length - maxLines));
  return lines.slice(start, start + maxLines);
}

// ---------------------------------------------------------------- shared bits

const modelChoices = (models, id) => [...(models?.[id] || []).map((m) => m.id), null];
const modelLabel = (m) => m || 'default model';
/** " · high" after a model when a thinking level is set. */
const effortTag = (T, e) => (e ? T.yellow(` · ${e}`) : '');
/** The next thinking level for an agent's CLI, or an error when it has no setting for it. */
function nextEffort(agentId, cur, label) {
  const list = EFFORTS[agentId];
  if (!list) return { error: `${label} has no thinking setting headagent can pass: it thinks at its own default.` };
  return { effort: cycle(list, cur ?? null, 1) };
}
/** A model you type, for an agent: kept for next time and put first in its list. */
function typedModel(st, agentId, id) {
  addCustomModel(agentId, id);
  st.models = { ...(st.models || {}), [agentId]: [{ id, label: 'yours' }, ...((st.models || {})[agentId] || []).filter((m) => m.id !== id)] };
}
const cycle = (list, cur, dir) => { const i = Math.max(0, list.indexOf(cur)); return list[(i + dir + list.length) % list.length]; };
/** A muted paragraph wrapped to w. */
const para = (T, text, w) => renderMarkdown(T, text, w).map((l) => T.muted(l));
const vend = (T, id, s) => T.fg(VENDORS[id] || PALETTE.text)(s);
const statusOf = (app, id) => {
  const r = app.data.readiness?.[id];
  if (!r) return '';
  return r.status === 'ready' ? app.T.green('✓ ready') : r.status === 'missing' ? app.T.faint('✗ not installed') : app.T.yellow(r.status === 'signin' ? '! needs sign-in' : '? unconfirmed');
};

/** "‹ claude-fable-5-2 ›" when the row is picked, plain otherwise. */
const chooser = (T, value, on) => (on ? `${T.accent('‹')} ${T.bold(value)} ${T.accent('›')}` : T.muted(value));

/** Two panels: the steps on the left, the editor on the right (or one panel on narrow screens). */
function frame(app, W, H, { leftTitle, left, title, right, lines, selectRow = -1, keysNote }) {
  const { T } = app;
  if (W < 96) {
    const head = left.slice(0, 1);
    return box(T, { title: T.bold(title), right, lines: [...head, '', ...lines], width: W, height: H, selectRow: selectRow >= 0 ? selectRow + head.length + 1 : -1, active: true });
  }
  const LW = Math.min(40, Math.max(32, Math.floor(W * 0.32)));
  const l = box(T, { title: T.bold(leftTitle), lines: left, width: LW, height: H });
  const r = box(T, { title: T.bold(title), right, lines: keysNote ? [...lines] : lines, width: W - LW - 1, height: H, selectRow, active: true });
  return columns(l, r, LW);
}

// ---------------------------------------------------------------- 1. the new team run form

const STEPS = ['Goal', 'Lead', 'Team', 'Auditor', 'Options', 'Review'];
// For a narrow org chart: a member with several models shows its default and how many more.
const compactModels = (n) => ({ ...n, ...(n.models ? { model: `${n.model} +${n.models.length - 1}`, models: undefined } : {}), members: n.members.map(compactModels) });
const AFTER = [['ask', 'ask me'], ['branch', 'commit to a branch'], ['pr', 'branch + draft PR'], ['none', 'leave it uncommitted']];

export function newRunScreen(app) {
  const cfg = loadConfig() || {};
  const all = (app.data.agents() || []).filter((a) => a.installed);
  // Every agent on this machine; your saved defaults first (and switched on as members).
  const preferred = (a) => (cfg.agents?.length ? cfg.agents.includes(a.id) : a.id !== 'gemini' || !all.some((x) => x.id === 'antigravity'));
  const agents = [...all.filter(preferred), ...all.filter((a) => !preferred(a))];
  const saved = agents.filter(preferred);
  const leadId = cfg.lead?.agent && agents.some((a) => a.id === cfg.lead.agent) ? cfg.lead.agent : (agents.find((a) => a.id === 'claude') || agents[0])?.id;
  // Read once: the org chart is drawn on every paint, and the bundle is several files.
  const manifest = manifestOf(app.cwd);
  // A light model saved as lead before one maker was the default was never meant to do all the work.
  const leadModel = cfg.team === undefined && isLight(cfg.lead?.model) ? undefined : cfg.lead?.model;
  const st = {
    step: 0, row: 0, goal: { value: '', cursor: 0 }, models: null, roleEdit: null, modelPick: null, typeModel: null,
    lead: { agent: leadId, model: leadModel ?? null, effort: cfg.lead?.effort || null },
    // A member's models: the first is its default; with more than one, the lead picks per task.
    // parallel: how many of its tasks it may work on at once.
    members: Object.fromEntries(agents.map((a) => [a.id, { on: cfg.team === true && (cfg.members ? cfg.members.includes(a.id) : a.id !== leadId && saved.includes(a)), model: undefined, models: Array.isArray(cfg.models?.[a.id]) ? [...cfg.models[a.id]] : [], role: '', effort: cfg.efforts?.[a.id] || null, parallel: Number(cfg.parallel?.[a.id]) || 1 }])),
    audit: { kind: 'auto', agent: null, model: null, effort: null },
    worktrees: true, grill: null, approve: false, after: 'ask', access: normAccess(cfg.access),
    git: isGitRepo(app.cwd), error: '',
  };
  modelsByAgent(agents.map((a) => a.id)).then((m) => {
    st.models = m;
    for (const a of agents) {
      const mem = st.members[a.id];
      if (mem.models.length) mem.model = mem.models[0];
      else if (mem.model === undefined) { mem.model = modelChoices(m, a.id)[0]; mem.models = mem.model ? [mem.model] : []; }
    }
    if (st.lead.model === null && leadModel === undefined) st.lead.model = modelChoices(m, st.lead.agent)[0];
    app.paint();
  }).catch(() => { st.models = {}; app.paint(); });

  const writers = () => Object.values(st.members).filter((m) => m.on).length;
  // Nobody else on the team: one agent does the whole job itself (see solo.js). The default.
  const solo = () => writers() === 0;
  // A team's lead asks first; a maker starts right away, as it would in its own CLI. You can switch either.
  const grill = () => st.grill ?? !solo();
  const stepNames = () => (solo() ? ['Goal', 'Maker', 'Helpers', 'Critic', 'Options', 'Review'] : STEPS);
  const buildTeam = () => {
    const members = agents.filter((a) => st.members[a.id].on).map((a) => {
      const m = st.members[a.id];
      const role = m.role.trim();
      return { agent: a.id, model: m.models[0] || undefined, models: m.models.length > 1 ? m.models : undefined, effort: m.effort || undefined, parallel: m.parallel > 1 ? m.parallel : undefined, role: role || undefined, name: role && !/\s/.test(role) ? role : undefined };
    });
    const def = { ...(members.length ? {} : { solo: true }), lead: { agent: st.lead.agent, model: st.lead.model || undefined, effort: st.lead.effort || undefined }, members };
    let team = normalizeTeam(def);
    if (st.audit.kind === 'auto') team = normalizeTeam({ ...def, auditor: (team.solo ? defaultCritic : autoAuditor)(manifest, team) });
    else if (st.audit.kind === 'agent') team = normalizeTeam({ ...def, auditor: { agent: st.audit.agent, model: st.audit.model || undefined, effort: st.audit.effort || undefined } });
    return team;
  };
  const summary = (i) => {
    const T = app.T;
    if (i === 0) return st.goal.value ? cut(st.goal.value, 30) : '';
    if (i === 1) return `${vend(T, st.lead.agent, agents.find((a) => a.id === st.lead.agent)?.label || '')}${st.lead.model ? T.muted(` · ${st.lead.model}`) : ''}${effortTag(T, st.lead.effort)}`;
    if (i === 2) { const on = agents.filter((a) => st.members[a.id].on); return on.length ? on.map((a) => `${vend(T, a.id, a.label.split(' ')[0])}${st.members[a.id].models.length > 1 ? T.muted(` (${st.members[a.id].models.length} models)`) : ''}`).join(T.faint(', ')) : T.muted('none: one maker'); }
    if (i === 3) return st.audit.kind === 'none' ? T.muted('none') : st.audit.kind === 'auto' ? T.muted(solo() ? 'one look at the end' : 'another vendor') : vend(T, st.audit.agent, agents.find((a) => a.id === st.audit.agent)?.label || '');
    if (i === 4) return T.muted([st.access === 'full' ? 'full access' : st.access === 'safe' ? 'safe' : 'asks me', st.worktrees && st.git && writers() > 1 ? 'worktrees' : '', grill() ? 'questions first' : '', st.approve && !solo() ? 'I approve the plan' : '', AFTER.find(([k]) => k === st.after)[1]].filter(Boolean).join(' · '));
    return '';
  };
  const stepOk = (i) => (i === 0 ? Boolean(st.goal.value.trim()) : i === 1 ? !solo() || canMake(st.lead.agent) : true);
  const go = (to) => {
    for (let i = 0; i < Math.min(to, STEPS.length); i++) if (!stepOk(i)) { st.step = i; st.error = i === 0 ? 'Type a goal first.' : 'This agent cannot do a job alone: pick another, or add helpers (3).'; return; }
    st.step = Math.max(0, Math.min(STEPS.length - 1, to)); st.error = '';
    // Put the cursor on what is chosen now.
    st.row = st.step === 1 ? Math.max(0, agents.findIndex((a) => a.id === st.lead.agent))
      : st.step === 3 ? (st.audit.kind === 'none' ? 0 : st.audit.kind === 'auto' ? 1 : 2 + Math.max(0, agents.findIndex((a) => a.id === st.audit.agent))) : 0;
  };
  // The models a member can pick from: the ones its CLI lists, plus any saved earlier that it no longer lists.
  const pickList = (id) => [...new Set([...(st.models?.[id] || []).map((m) => m.id), ...st.members[id].models])];
  const optRows = () => [
    'access', ...(st.git && writers() > 1 ? ['worktrees'] : []), 'grill', ...(solo() ? [] : ['approve']), 'after', 'skills',
  ];

  const screen = {
    title: 'New run',
    live: true,
    get typing() { return st.step === 0 || Boolean(st.roleEdit) || Boolean(st.typeModel); },
    keys: () => {
      if (st.step === 0) return [['enter', 'next'], ['↑↓', 'lines'], ['ctrl+z', 'undo'], ['esc', 'back']];
      if (st.roleEdit) return [['enter', 'save role'], ['esc', 'cancel']];
      if (st.typeModel) return [['enter', 'use this model'], ['esc', 'cancel']];
      if (st.modelPick) return [['↑↓', 'move'], ['space', 'add / remove'], ['d', 'make default'], ['+', 'type a model'], ['enter', 'done']];
      const base = [['↑↓', 'move'], ['tab', 'next step'], ['1–6', 'jump'], ['esc', 'back']];
      if (st.step === 1) return [['↑↓', 'agent'], ['←→', 'model'], ['t', 'thinking'], ['+', 'type a model'], ['enter', 'next'], ['esc', 'back']];
      if (st.step === 2) return [['space', 'on/off'], ['←→', 'model'], ['t', 'thinking'], ['m', 'several models'], ['+', 'type a model'], ['p', 'tasks at once'], ['e', 'role'], ['enter', 'next']];
      if (st.step === 3) return [['↑↓', 'choose'], ['←→', 'model'], ['t', 'thinking'], ['+', 'type a model'], ['enter', 'next'], ['esc', 'back']];
      if (st.step === 4) return [['space', 'toggle'], ['←→', 'change'], ['enter', 'next'], ['esc', 'back']];
      return [['enter', 'start'], ['s', 'save as my default'], ['esc', 'back']];
    },
    onKey(key, a) {
      st.error = '';
      if (st.typeModel) {
        const r = editText(st.typeModel.f, key);
        if (r.cancel) st.typeModel = null;
        else if (r.submit) {
          const id = r.f.value.trim(); const { target, agent } = st.typeModel;
          st.typeModel = null;
          if (id) {
            typedModel(st, agent, id);
            if (target === 'lead') st.lead.model = id;
            else if (target === 'audit') st.audit.model = id;
            else {
              const mem = st.members[agent];
              mem.models = st.modelPick ? [...mem.models.filter((x) => x !== id), id] : [id];
              mem.model = mem.models[0]; mem.on = true;
              if (st.modelPick) st.modelPick.row = Math.max(0, pickList(agent).indexOf(id));
            }
          }
        } else st.typeModel.f = r.f;
        return true;
      }
      if (st.roleEdit) {
        const r = editText(st.roleEdit.f, key);
        if (r.submit) { st.members[st.roleEdit.id].role = r.f.value; st.roleEdit = null; }
        else if (r.cancel) st.roleEdit = null;
        else st.roleEdit.f = r.f;
        return true;
      }
      if (st.modelPick) {
        const p = st.modelPick; const mem = st.members[p.id];
        const list = pickList(p.id);
        if (key === '\u001b[A' || key === 'k') p.row = (p.row - 1 + list.length) % Math.max(1, list.length);
        else if (key === '\u001b[B' || key === 'j') p.row = (p.row + 1) % Math.max(1, list.length);
        else if ((key === ' ' || key === 'x') && list[p.row]) {
          const id = list[p.row];
          mem.models = mem.models.includes(id) ? mem.models.filter((x) => x !== id) : [...mem.models, id];
          mem.model = mem.models[0] || null;
          if (mem.models.length) mem.on = true;
        } else if (key === 'd' && list[p.row]) {
          const id = list[p.row];
          mem.models = [id, ...mem.models.filter((x) => x !== id)]; mem.model = id; mem.on = true;
        } else if (key === '+') st.typeModel = { target: 'member', agent: p.id, f: { value: '', cursor: 0 } };
        else if (key === '\r' || key === '\u001b' || key === 'm') st.modelPick = null;
        return true;
      }
      if (st.step === 0) {
        if (key === '\t' || key === '\r') { go(1); return true; }
        if (key === '\u001b') return false; // back to Home
        st.goal = editText(st.goal, key, { width: st.goalWidth }).f;
        return true;
      }
      if (key === '\t') { go(st.step + 1); return true; }
      if (key === '\u001b[Z') { go(st.step - 1); return true; }
      if (key === '\u001b' || key === '\u007f') { go(st.step - 1); return true; }
      if (/^[1-6]$/.test(key)) { go(Number(key) - 1); return true; }
      const up = key === '\u001b[A' || key === 'k'; const down = key === '\u001b[B' || key === 'j';
      const lr = key === '\u001b[D' ? -1 : key === '\u001b[C' ? 1 : 0;
      const label = (id) => agents.find((x) => x.id === id)?.label || id;
      const effortOf = (target, id, cur, set) => { const n = nextEffort(id, cur, label(id)); if (n.error) st.error = n.error; else set(n.effort); };
      if (key === '+' && [1, 2, 3].includes(st.step)) {
        const agent = st.step === 1 ? st.lead.agent : st.step === 2 ? agents[st.row]?.id : st.audit.kind === 'agent' ? st.audit.agent : null;
        if (!agent) { st.error = 'Pick an auditor first: then + types its model.'; return true; }
        st.typeModel = { target: st.step === 1 ? 'lead' : st.step === 2 ? 'member' : 'audit', agent, f: { value: '', cursor: 0 } };
        return true;
      }
      if (st.step === 1) {
        if (up || down) { st.row = (st.row + (down ? 1 : -1) + agents.length) % agents.length; st.lead = { agent: agents[st.row].id, model: modelChoices(st.models, agents[st.row].id)[0], effort: null }; }
        else if (key === 't') effortOf('lead', st.lead.agent, st.lead.effort, (e) => { st.lead.effort = e; });
        else if (lr) st.lead.model = cycle(modelChoices(st.models, st.lead.agent), st.lead.model, lr);
        else if (key === '\r') go(2);
        return true;
      }
      if (st.step === 2) {
        const id = agents[st.row]?.id;
        if (up || down) st.row = (st.row + (down ? 1 : -1) + agents.length) % agents.length;
        else if (key === ' ') st.members[id].on = !st.members[id].on;
        else if (lr) { const mem = st.members[id]; mem.model = cycle(modelChoices(st.models, id), mem.models[0] ?? mem.model ?? null, lr); mem.models = mem.model ? [mem.model] : []; mem.on = true; }
        else if (key === 'm' && st.models) {
          if (!pickList(id).length) st.error = `${agents[st.row].label} lists no models here: it runs on its default.`;
          else { st.modelPick = { id, row: Math.max(0, pickList(id).indexOf(st.members[id].models[0])) }; st.members[id].on = true; }
        }
        else if (key === 'e') st.roleEdit = { id, f: { value: st.members[id].role, cursor: [...st.members[id].role].length } };
        else if (key === 't') effortOf('member', id, st.members[id].effort, (e) => { st.members[id].effort = e; st.members[id].on = true; });
        else if (key === 'p') { const m = st.members[id]; m.parallel = m.parallel >= 4 ? 1 : m.parallel + 1; m.on = true; }
        else if (key === 'a') { const allOn = agents.every((x) => st.members[x.id].on); for (const x of agents) st.members[x.id].on = !allOn; }
        else if (key === '\r') go(3);
        return true;
      }
      if (st.step === 3) {
        const n = 2 + agents.length;
        if (up || down) {
          st.row = (st.row + (down ? 1 : -1) + n) % n;
          st.audit = st.row === 0 ? { kind: 'none' } : st.row === 1 ? { kind: 'auto' } : { kind: 'agent', agent: agents[st.row - 2].id, model: modelChoices(st.models, agents[st.row - 2].id)[0] };
        } else if (lr && st.audit.kind === 'agent') st.audit.model = cycle(modelChoices(st.models, st.audit.agent), st.audit.model, lr);
        else if (key === 't') { if (st.audit.kind === 'agent') effortOf('audit', st.audit.agent, st.audit.effort, (e) => { st.audit.effort = e; }); else st.error = 'Pick an auditor below first: then t sets how hard it thinks.'; }
        else if (key === '\r') go(4);
        return true;
      }
      if (st.step === 4) {
        const rows = optRows();
        if (up || down) st.row = (st.row + (down ? 1 : -1) + rows.length) % rows.length;
        else if (key === ' ' || lr) {
          const r = rows[st.row];
          if (r === 'worktrees') st.worktrees = !st.worktrees;
          if (r === 'grill') st.grill = !grill();
          if (r === 'approve') st.approve = !st.approve;
          if (r === 'after') st.after = cycle(AFTER.map(([k]) => k), st.after, lr || 1);
          if (r === 'access') st.access = cycle(accessIds, st.access, lr || 1);
          if (r === 'skills' && key === ' ') a.push(skillsScreen(a));
        } else if (key === '\r' && rows[st.row] === 'skills') a.push(skillsScreen(a));
        else if (key === '\r') go(5);
        return true;
      }
      if (st.step === 5) {
        if (key === 's') {
          const on = agents.filter((x) => st.members[x.id].on);
          saveConfig({
            ...(on.length ? { agents: [...new Set([st.lead.agent, ...on.map((x) => x.id)])] } : {}), lead: { agent: st.lead.agent, model: st.lead.model, effort: st.lead.effort || undefined },
            models: Object.fromEntries(on.filter((x) => st.members[x.id].models.length).map((x) => [x.id, st.members[x.id].models])),
            efforts: Object.fromEntries(on.filter((x) => st.members[x.id].effort).map((x) => [x.id, st.members[x.id].effort])),
            parallel: Object.fromEntries(on.filter((x) => st.members[x.id].parallel > 1).map((x) => [x.id, st.members[x.id].parallel])),
            access: st.access, team: !solo(), members: on.map((x) => x.id),
          });
          a.say(a.T.green('✓ saved as your default (~/.config/headagent/config.json)'));
          return true;
        }
        if (key === '\r') {
          const team = buildTeam();
          const params = { goal: st.goal.value.trim(), team, worktrees: st.worktrees && st.git && writers() > 1, approvePlan: st.approve && !solo(), after: st.after, access: st.access };
          if (grill()) a.push(interviewScreen(a, params));
          else startRun(a, params);
          return true;
        }
      }
      return false;
    },
    render(a, W, H) {
      const T = a.T;
      const left = [
        `${T.muted('step')} ${T.accent(T.bold(`${st.step + 1}`))}${T.faint('/6')}  ${T.accent('●'.repeat(st.step + 1))}${T.faint('○'.repeat(5 - st.step))}`,
        '',
        ...stepNames().flatMap((name, i) => {
          const mark = i === st.step ? T.accent('❯') : i < st.step || stepOk(i) && i !== 0 && st.step > i ? T.green('✓') : T.faint('○');
          const label = i === st.step ? T.bold(T.accent(`${i + 1} ${name}`)) : i < st.step ? `${i + 1} ${name}` : T.muted(`${i + 1} ${name}`);
          const sum = summary(i);
          return [`${mark} ${label}`, sum ? `    ${sum}` : ''].filter((x, j) => j === 0 || x);
        }),
      ];
      let team = null;
      try { team = buildTeam(); } catch { /* incomplete */ }
      if (team && W >= 96) left.push('', T.bold(team.solo ? 'Who does it' : 'Your team'), ...orgChart(compactModels(team), manifest, T).split('\n').map((l) => cut(l, 36)));
      const { lines, row, title, note } = editor(a, W >= 96 ? W - Math.min(40, Math.max(32, Math.floor(W * 0.32))) - 5 : W - 4);
      return frame(a, W, H, { leftTitle: 'New run', left, title, right: note || T.muted(`step ${st.step + 1} of 6`), lines: [...lines, ...(st.error ? ['', T.red(st.error)] : [])], selectRow: row });
    },
  };

  /** The box where you type a model that is not in the list. */
  function typeModelLines(T, w) {
    if (!st.typeModel) return [];
    const label = agents.find((x) => x.id === st.typeModel.agent)?.label || st.typeModel.agent;
    return ['', ...box(T, { width: Math.max(20, w - 2), active: true, title: T.muted(`a model for ${label} (its CLI must know the name)`), lines: fieldLines(T, st.typeModel.f, Math.max(10, w - 6), { placeholder: st.typeModel.agent === 'claude' ? 'e.g. opus, or claude-opus-5-6' : 'the model name, as its CLI takes it', maxLines: 1 }) })];
  }

  function editor(a, w) {
    const T = a.T;
    const loading = !st.models;
    if (st.step === 0) {
      const examples = ['Add rate limiting to the public API, with tests and docs', 'Find and fix the flaky test in the auth suite', 'Add a dark mode toggle to the settings page'];
      return {
        title: 'What do you want done?', row: -1,
        lines: [
          ...para(T, 'In your own words. One agent does the whole job from them, or a team, if you add helpers.', w),
          '',
          ...box(T, { width: w, active: true, lines: fieldLines(T, st.goal, (st.goalWidth = w - 4), { placeholder: 'e.g. Add rate limiting to the public API, with tests and docs' }) }),
          '',
          T.faint('for example'),
          ...examples.map((e) => `  ${T.faint('·')} ${T.muted(e)}`),
        ],
      };
    }
    if (st.step === 1) {
      const lines = [...para(T, solo() ? 'One agent does the whole job itself, from your words, in one session, just as it would in its own CLI. Give it your strongest model.' : 'The lead plans, assigns, reviews every diff and runs your tests. Give it your strongest model.', w), ''];
      const start = lines.length;
      agents.forEach((ag, i) => {
        const on = st.lead.agent === ag.id;
        const model = on ? `${chooser(T, loading ? `${spin(a)} models…` : modelLabel(st.lead.model), true)}${effortTag(T, st.lead.effort)}` : T.faint(modelLabel(modelChoices(st.models, ag.id)[0]));
        lines.push(`${on ? T.accent('◉') : T.faint('○')} ${pad(vend(T, ag.id, T.bold(ag.label)), 16)} ${pad(model, Math.max(20, w - 34))} ${statusOf(a, ag.id)}`);
      });
      lines.push('', T.faint(`t sets how hard it thinks${EFFORTS[st.lead.agent] ? ` (${EFFORTS[st.lead.agent].filter(Boolean).join(' · ')})` : ''} · + types a model that is not listed`));
      if (solo() && isLight(st.lead.model)) lines.push('', ...wrap(`${st.lead.model} is a light model: fast and cheap, but it shows in the result. ← → picks another.`, w).map((l) => T.yellow(l)));
      return { title: solo() ? 'Who does it?' : 'Who leads?', row: start + agents.findIndex((x) => x.id === st.lead.agent), lines: [...lines, ...typeModelLines(T, w)] };
    }
    if (st.step === 2) {
      const lines = [...para(T, solo() ? 'Nobody is needed here: enter goes on with one maker, which is best for an app, a design or a feature that should feel made by one hand. Switch someone on (space) only for work that splits into independent parts; then your maker leads a team instead.' : 'The members do the work. Cheaper or local models are fine here: the lead checks everything.', w), ''];
      const start = lines.length;
      let row = start;
      agents.forEach((ag, i) => {
        const m = st.members[ag.id];
        const picked = i === st.row;
        const box_ = m.on ? T.green('◉') : T.faint('○');
        const name = modelLabel(m.models[0] ?? m.model);
        const more = m.models.length > 1 ? ` +${m.models.length - 1}` : '';
        const model = `${picked && !st.modelPick ? chooser(T, loading ? `${spin(a)} models…` : `${cut(name, 24 - more.length)}${more}`, true) : `${T.muted(cut(name, 26 - more.length))}${T.accent(more)}`}${effortTag(T, m.effort)}${m.parallel > 1 ? T.cyan(` ×${m.parallel}`) : ''}`;
        const role = st.roleEdit?.id === ag.id ? `${T.muted('role')} ${fieldLines(T, st.roleEdit.f, 24, { placeholder: 'e.g. backend', maxLines: 1 })[0]}` : m.role ? T.cyan(`· ${m.role}`) : picked ? T.faint('e: add a role') : '';
        if (picked) row = lines.length;
        lines.push(`${box_} ${pad(vend(T, ag.id, m.on ? T.bold(ag.label) : ag.label), 16)} ${pad(model, 30)} ${role}${ag.id === st.lead.agent && !solo() ? T.faint('  (also leads)') : ''}`);
        if (st.modelPick?.id === ag.id) {
          // Several models for this member: the lead picks one per task (strong for hard work, cheap for the rest).
          const list = pickList(ag.id);
          const room = 8;
          const from = Math.max(0, Math.min(st.modelPick.row - Math.floor(room / 2), list.length - room));
          lines.push(`  ${T.faint('│')} ${T.muted(`Pick the models ${ag.label} may use. The lead chooses one per task; the first is the default.`)}`);
          if (from > 0) lines.push(`  ${T.faint('│')} ${T.faint(`↑ ${from} more`)}`);
          list.slice(from, from + room).forEach((id, j) => {
            const k = from + j;
            const at = m.models.indexOf(id);
            const label = (st.models?.[ag.id] || []).find((x) => x.id === id)?.label;
            if (k === st.modelPick.row) row = lines.length;
            lines.push(`  ${T.faint('│')} ${at > -1 ? T.green('☑') : T.faint('☐')} ${pad(at > -1 ? T.bold(id) : id, 36)} ${at === 0 ? T.accent('default') : at > 0 ? T.muted(`#${at + 1}`) : ''}${label ? T.faint(`  ${label}`) : ''}`);
          });
          if (from + room < list.length) lines.push(`  ${T.faint('│')} ${T.faint(`↓ ${list.length - from - room} more`)}`);
          lines.push(`  ${T.faint('╰')} ${T.faint(m.models.length > 1 ? `${m.models.length} models: the lead routes each task to one of them` : m.models.length ? 'one model: add more to let the lead choose' : 'none picked: it runs on its default model')}`);
        }
      });
      lines.push('', T.faint(`${writers()} member${writers() === 1 ? '' : 's'} · space on/off · m several models · t thinking · p how many tasks at once (×2 = two side by side) · + type a model · a all`));
      return { title: solo() ? 'Any helpers?' : 'Who is on the team?', row, lines: [...lines, ...typeModelLines(T, w)] };
    }
    if (st.step === 3) {
      const lines = [...para(T, solo() ? 'When it is done, a second agent that took no part opens the result, looks at it once and says what is weak. The maker fixes it, and that is it. Small changes skip this.' : 'After the lead signs off, an auditor from another vendor checks the result and can send it back.', w), ''];
      const start = lines.length;
      const sel = st.audit.kind === 'none' ? 0 : st.audit.kind === 'auto' ? 1 : 2 + agents.findIndex((x) => x.id === st.audit.agent);
      lines.push(`${sel === 0 ? T.accent('◉') : T.faint('○')} ${T.bold(solo() ? 'No second look' : 'No auditor')}${solo() ? T.muted('  costs the same as the agent alone') : ''}`);
      lines.push(`${sel === 1 ? T.accent('◉') : T.faint('○')} ${T.bold(solo() ? 'Pick one for me' : 'Pick one from another vendor for me')}  ${T.faint(solo() ? 'recommended · a cheaper model' : 'recommended')}`);
      agents.forEach((ag, i) => {
        const on = sel === 2 + i;
        lines.push(`${on ? T.accent('◉') : T.faint('○')} ${pad(vend(T, ag.id, T.bold(ag.label)), 16)} ${on ? `${chooser(T, modelLabel(st.audit.model), true)}${effortTag(T, st.audit.effort)}` : ''}`);
      });
      return { title: solo() ? 'A second look at the end?' : 'An auditor?', row: start + sel, lines: [...lines, ...typeModelLines(T, w)] };
    }
    if (st.step === 4) {
      const rows = optRows();
      const lines = [...para(T, solo() ? 'How it works, and what happens when it is done.' : 'How the team works, and what happens when it is done.', w), ''];
      const start = lines.length;
      for (const r of rows) {
        if (r === 'access') {
          const [, name, what] = ACCESS.find(([k]) => k === st.access);
          lines.push(`${T.accent('▸')} ${T.bold('What agents may do')}  ${chooser(T, name, st.row === rows.indexOf('access'))}  ${T.muted(what)}`);
          if (st.row === rows.indexOf('access')) lines.push(...para(T, st.access === 'ask' ? 'Claude Code asks you on the dashboard and in the conversation (y allow, a always, n no). Codex and the other CLIs cannot ask while they work: give the run full access if they need more than tests, builds and edits.' : st.access === 'full' ? 'Writers run with their CLI\'s full autonomy (Claude Code bypassPermissions, Codex without its sandbox, …), so they can open apps like Safari, install things and use the network. You can switch it back with /models while the team works.' : 'Like before: anything outside tests, builds and file edits is refused without asking.', w).map((l) => `   ${T.faint(l)}`));
        }
        if (r === 'worktrees') lines.push(`${st.worktrees ? T.green('◉') : T.faint('○')} ${T.bold('Writers work at the same time')}  ${T.muted('each in its own git worktree; changes merge back')}`);
        if (r === 'grill') lines.push(`${grill() ? T.green('◉') : T.faint('○')} ${T.bold(solo() ? 'It asks me first' : 'The lead asks me first')}  ${T.muted('decisions only, each with its recommended answer')}`);
        if (r === 'approve') lines.push(`${st.approve ? T.green('◉') : T.faint('○')} ${T.bold('I approve the plan before anyone works')}  ${T.muted('a approves it on the dashboard, e asks the lead for a change')}`);
        if (r === 'after') lines.push(`${T.accent('▸')} ${T.bold('When it is done')}  ${chooser(T, AFTER.find(([k]) => k === st.after)[1], st.row === rows.indexOf('after'))}`);
        if (r === 'skills') { const on = projectSkills(a.cwd); lines.push(`${T.accent('▸')} ${T.bold('Skills')}  ${on.length ? T.green(`${on.length} on`) : T.muted('none on')} ${T.muted(on.length ? cut(on.map((x) => x.name).join(', '), Math.max(10, w - 30)) : 'the lead can point members at them')}  ${T.faint('enter')}`); }
      }
      if (!st.git) lines.push('', T.faint('Not a git repository: writers run one at a time, and nothing can be committed.'));
      else if (writers() === 1) lines.push('', T.faint('One writer: worktrees are not needed.'));
      return { title: solo() ? 'How should it work?' : 'How should they work?', row: start + st.row, lines };
    }
    let team = null; let err = '';
    try { team = buildTeam(); } catch (e) { err = e.message; }
    const lines = [
      ...renderMarkdown(T, `**Goal:** ${st.goal.value}`, w),
      '',
      ...(team ? orgChart(compactModels(team), manifest, T).split('\n') : [T.red(err)]),
      '',
      ...(team?.members.some((m) => m.models) ? [
        T.bold('The lead picks a model per task'),
        ...team.members.filter((m) => m.models).flatMap((m) => wrap(`${m.name}: ${m.models.map((x, i) => `${x}${i ? '' : ' (default)'}`).join(' · ')}`, w - 2).map((l, i) => `${i ? '  ' : T.faint('· ')}${T.muted(l)}`)),
        '',
      ] : []),
      `${solo() ? '' : `${T.muted('worktrees')} ${st.worktrees && st.git && writers() > 1 ? T.green('on') : 'off'}   `}${T.muted('questions first')} ${grill() ? T.green('yes') : 'no'}   ${solo() ? '' : `${T.muted('I approve the plan')} ${st.approve ? T.green('yes') : 'no'}   `}${T.muted('when done')} ${AFTER.find(([k]) => k === st.after)[1]}`,
      '',
      `${T.accent('▶')} ${T.bold('Press enter to start')}${grill() ? T.muted(` — ${solo() ? 'it' : 'the lead'} reads the repo and asks you first`) : ''}`,
    ];
    return { title: 'Ready', row: -1, lines };
  }
  return screen;
}

// ---------------------------------------------------------------- 2. the lead's questions

function optionsFor(q) {
  const same = (a, b) => a.trim().toLowerCase() === String(b || '').trim().toLowerCase();
  const opts = q.options.map((o) => ({ label: o, value: o, rec: same(o, q.recommended) }));
  if (q.recommended && !opts.some((o) => o.rec)) opts.unshift({ label: q.recommended, value: q.recommended, rec: true });
  opts.push({ label: 'My own answer…', custom: true }, { label: 'Let the lead decide', value: LEADS_CALL });
  return opts;
}
const LEADS_CALL = 'your call (use your recommendation)';

/** Where the cursor starts on a question: on its earlier answer when there is one, else on the recommendation. */
export function choiceFor(q, answer) {
  const opts = optionsFor(q);
  if (answer !== undefined && answer !== null) {
    const i = opts.findIndex((o) => !o.custom && o.value === answer);
    if (i > -1) return { choice: i, custom: null };
    return { choice: opts.findIndex((o) => o.custom), custom: { value: String(answer), cursor: [...String(answer)].length } };
  }
  return { choice: Math.max(0, opts.findIndex((o) => o.rec)), custom: null };
}

export function interviewScreen(app, params) {
  const { team, goal } = params;
  const st = { phase: 'thinking', raw: '', started: Date.now(), round: 1, max: 3, qs: [], qi: 0, answers: [], preset: null, canGoBack: false, leaveArmed: 0, choice: 0, custom: null, resolve: null, brief: null, history: [], error: '', scroll: 0, change: null, cancelled: false, usage: { costUsd: 0, inputTokens: 0, outputTokens: 0 } };
  const manifest = manifestOf(app.cwd);
  // Put the cursor (and a typed answer) where question qi was answered before, if it was.
  const land = (prev) => { const c = choiceFor(st.qs[st.qi], prev); st.choice = c.choice; st.custom = null; st.prefill = c.custom; };
  const ask = (qs, meta) => new Promise((resolve) => {
    Object.assign(st, { phase: 'question', qs, qi: 0, answers: [], round: meta.round, max: meta.maxRounds, resolve, preset: meta.answers || null, canGoBack: Boolean(meta.canGoBack), leaveArmed: 0 });
    land(st.preset?.[0]);
    app.paint();
  });
  const think = () => {
    Object.assign(st, { phase: 'thinking', raw: '', started: Date.now() });
    runBrief(app.cwd, { goal, lead: team, manifest, history: st.history, ask, onOutput: (c) => { st.raw += c; } })
      .then((b) => { if (st.cancelled) return; for (const k of Object.keys(st.usage)) st.usage[k] += b.usage[k] || 0; Object.assign(st, { phase: 'brief', brief: b, history: b.history, scroll: 0 }); app.paint(); })
      .catch((e) => { if (!st.cancelled) { st.phase = 'error'; st.error = e.message; app.paint(); } });
  };
  think();
  const answer = (value) => {
    st.answers.push(value);
    if (st.qi + 1 < st.qs.length) { st.qi++; land(st.preset?.[st.qi]); }
    else { const r = st.resolve; st.resolve = null; Object.assign(st, { phase: 'thinking', raw: '', started: Date.now() }); r(st.answers); }
  };
  // Back one question; from a round's first question back to the round before (no new call to the
  // lead: runBrief asks that round again with its answers). From the very first one, leaving the
  // interview takes a second press, so one stray key does not throw the answers away.
  const back = (a) => {
    if (st.qi > 0) { st.qi--; land(st.answers.pop()); return; }
    if (st.canGoBack) { const r = st.resolve; st.resolve = null; r({ back: true }); return; }
    if (Date.now() - st.leaveArmed < 4000) { st.cancelled = true; st.resolve?.(null); a.pop(); return; }
    st.leaveArmed = Date.now();
    a.say(a.T.yellow('This is the first question: esc again leaves the questions (nothing has started).'));
  };
  return {
    title: 'The lead asks',
    live: true,
    get typing() { return Boolean(st.custom || st.change); },
    keys: () => (st.phase === 'question' ? (st.custom ? [['enter', 'answer'], ['esc', 'cancel']] : [['↑↓', 'choose'], ['enter', 'answer'], ['←/esc', st.qi > 0 || st.canGoBack ? 'previous question' : 'leave'], ['d', 'done: the lead decides the rest']])
      : st.phase === 'brief' ? (st.change ? [['enter', 'send'], ['esc', 'cancel']] : [['enter', 'accept and start'], ['c', 'ask for a change'], ['↑↓', 'scroll'], ['esc', 'cancel']])
        : [['esc', 'cancel']]),
    onKey(key, a) {
      if (st.phase === 'thinking' || st.phase === 'error') {
        if (key === '\u001b') { st.cancelled = true; st.resolve?.(null); a.pop(); return true; }
        return true;
      }
      if (st.phase === 'question') {
        const opts = optionsFor(st.qs[st.qi]);
        if (st.custom) {
          const r = editText(st.custom, key);
          if (r.submit && r.f.value.trim()) { st.custom = null; answer(r.f.value.trim()); }
          else if (r.cancel) st.custom = null;
          else st.custom = r.f;
          return true;
        }
        if (key === '\u001b[A' || key === 'k') st.choice = (st.choice - 1 + opts.length) % opts.length;
        else if (key === '\u001b[B' || key === 'j') st.choice = (st.choice + 1) % opts.length;
        else if (/^[1-9]$/.test(key) && opts[Number(key) - 1]) st.choice = Number(key) - 1;
        else if (key === '\r' || key === '\u001b[C') { const o = opts[st.choice]; if (o.custom) st.custom = st.prefill || { value: '', cursor: 0 }; else answer(o.value); }
        else if (key === 'd') { const r = st.resolve; st.resolve = null; Object.assign(st, { phase: 'thinking', raw: '', started: Date.now() }); r(st.answers.length ? [...st.answers, ...st.qs.slice(st.answers.length).map(() => LEADS_CALL)] : null); }
        else if (key === '\u001b' || key === '\u001b[D' || key === '\u007f') back(a);
        return true;
      }
      if (st.phase === 'brief') {
        if (st.change) {
          const r = editText(st.change, key);
          if (r.submit && r.f.value.trim()) {
            st.history = [...st.history, [{ id: 'change', title: 'Change to the brief', question: 'The human read your brief and wants this changed', recommended: '', answer: r.f.value.trim() }]];
            st.change = null; think();
          } else if (r.cancel) st.change = null; else st.change = r.f;
          return true;
        }
        if (key === '\r') { a.pop(); startRun(a, { ...params, brief: st.brief.brief, briefQa: st.history, briefUsage: st.usage, leadSession: st.brief.session || null }); return true; }
        if (key === 'c') { st.change = { value: '', cursor: 0 }; return true; }
        if (key === '\u001b[A' || key === 'k') st.scroll = Math.max(0, st.scroll - 1);
        else if (key === '\u001b[B' || key === 'j') st.scroll++;
        else if (key === ' ') st.scroll += 10;
        else if (key === '\u001b') { st.cancelled = true; a.pop(); }
        return true;
      }
      return false;
    },
    render(a, W, H) {
      const T = a.T;
      const leadLabel = `${team.name} ${T.muted(`(${team.agent}${team.model ? ` · ${team.model}` : ''})`)}`;
      const w = Math.min(W, 104);
      const padL = ' '.repeat(Math.max(0, Math.floor((W - w) / 2)));
      const center = (lines) => lines.map((l) => padL + l);
      if (st.phase === 'thinking' || st.phase === 'error') {
        const steps = activityOf(team.agent, st.raw).slice(-(H - 12));
        const secs = Math.round((Date.now() - st.started) / 1000);
        const lines = st.phase === 'error'
          ? [T.red(`The lead could not prepare the brief: ${st.error}`), '', T.muted('esc goes back.')]
          : [
            `${T.accent(spin(a))} ${T.bold(leadLabel)} ${st.answers.length ? 'is thinking about your answers' : 'is reading the repo and your goal'}  ${T.faint(`${secs}s`)}`,
            '',
            T.muted('It looks up facts itself and will only ask you the decisions, each with its recommended answer.'),
            '',
            ...steps.map((s) => (s.startsWith('$') ? T.yellow(s) : s.startsWith('›') ? T.muted(s) : s)),
          ];
        return center(box(T, { title: T.bold('The lead is getting ready'), right: T.muted(cut(goal, 40)), lines, width: w, height: H, active: true }));
      }
      if (st.phase === 'question') {
        const q = st.qs[st.qi];
        const opts = optionsFor(q);
        const dots = st.qs.map((_, i) => (i < st.qi ? T.green('●') : i === st.qi ? T.accent('●') : T.faint('○'))).join(' ');
        const lines = [
          `${T.pill(`ROUND ${st.round}/${st.max}`)}  ${dots}  ${T.muted(`question ${st.qi + 1} of ${st.qs.length}`)}`,
          '',
          T.bold(T.accent(q.title)),
          ...renderMarkdown(T, q.question !== q.title ? q.question : '', w - 6),
          '',
        ];
        let selRow = -1;
        opts.forEach((o, i) => {
          const on = i === st.choice;
          // Long answers wrap under their number instead of being cut off at the edge.
          const text = o.custom && st.prefill && !st.custom ? `${o.label} ${st.prefill.value}` : o.label;
          const parts = wrap(text, Math.max(10, w - 6 - 5 - (o.rec ? 15 : 0)));
          if (on) selRow = lines.length;
          parts.forEach((p, j) => {
            const body = o.custom ? T.cyan(p) : on ? T.bold(p) : p;
            lines.push(j === 0 ? `${on ? T.accent('❯') : ' '} ${T.faint(`${i + 1}`)}  ${body}${o.rec && parts.length === 1 ? `  ${T.green('★ recommended')}` : ''}` : `     ${body}${o.rec && j === parts.length - 1 ? `  ${T.green('★ recommended')}` : ''}`);
          });
        });
        if (st.qi === 0 && st.canGoBack && !st.custom) lines.push('', T.faint('← goes back to the previous round, with your answers kept.'));
        if (st.custom) lines.push('', ...box(T, { width: w - 6, active: true, title: T.muted('your answer'), lines: fieldLines(T, st.custom, w - 10) }));
        if (st.answers.length) lines.push('', T.faint('answered: ') + st.answers.map((x, i) => `${T.muted(`Q${i + 1}`)} ${cut(x, 30)}`).join(T.faint(' · ')));
        if (st.round < st.max) lines.push('', ...wrap(`After this round the lead may ask up to ${st.max - st.round} more (only what your answers leave open), then writes the brief for you to accept.`, w - 6).map((l) => T.faint(l)));
        if (Date.now() - st.leaveArmed < 4000) lines.push('', T.yellow('This is the first question: esc again leaves the questions (nothing has started).'));
        return center(box(T, { title: `${T.bold('The lead asks')} ${T.muted('·')} ${leadLabel}`, lines, width: w, height: H, active: true, selectRow: st.custom ? -1 : selRow }));
      }
      // brief
      const body = renderMarkdown(T, st.brief.brief, w - 6);
      const room = H - 6 - (st.change ? 4 : 0);
      st.scroll = Math.max(0, Math.min(st.scroll, Math.max(0, body.length - room)));
      const lines = [...body.slice(st.scroll, st.scroll + room)];
      while (lines.length < room) lines.push('');
      lines.push(T.faint('─'.repeat(w - 4)));
      if (st.change) lines.push(...box(T, { width: w - 4, active: true, title: T.muted('what should change?'), lines: fieldLines(T, st.change, w - 8, { maxLines: 2 }) }));
      else lines.push(`${T.accent('▶')} ${T.bold('enter')} accept and start the team   ${T.accent('c')} ${T.muted('ask the lead to change it')}${st.usage.costUsd ? T.faint(`   brief cost ${money(st.usage.costUsd)}`) : ''}`);
      return center(box(T, { title: `${T.bold('The brief')} ${T.muted('· what the team will be held to')}`, right: body.length > room ? T.muted(`${st.scroll + 1}–${Math.min(body.length, st.scroll + room)} of ${body.length}`) : '', lines, width: w, height: H, active: true }));
    },
  };
}

// ---------------------------------------------------------------- 3. the run, its result, follow-ups and talking to the team

/** A team run (or a follow-up) going on in the background while you look around the app. */
function startJob(app, fn) {
  const job = { id: null, finished: false, res: null, error: null };
  // The app knows a team works in this window, so quitting asks first (see App.onKey).
  (app.jobs ||= new Set()).add(job);
  // Started on the next tick, so whoever keeps the job has it before the work reports anything.
  Promise.resolve().then(() => fn((e) => { if (e.type === 'start') job.id = e.runId; }))
    .then((r) => { job.res = r; job.id ||= r?.runId; }, (e) => { job.error = e; })
    .finally(() => { job.finished = true; app.jobs?.delete(job); app.paint(); });
  return job;
}

/** The live dashboard for a run, until it ends (or you leave with q). */
const watchRun = (app, getId, done, { stay = false } = {}) => app.suspend(async () => {
  const t = Date.now();
  while (!getId() && !done() && Date.now() - t < 30_000) await sleep(50);
  // Watching a team at work, the dashboard closes when it is done, and the conversation shows what
  // the team did. Opened on a finished run, it stays until you leave it.
  if (getId()) await liveDashboard(() => snapshot(app.cwd, { runId: getId() }), { done, holdMs: 2500, steer: true, from: 'human', stay, quitLabel: 'back' });
}, { pauseAfter: false });

/** Run the team on the live dashboard, then show the result screen in the app. */
export function startRun(app, { goal, team, worktrees, approvePlan = false, brief = null, briefQa = [], briefUsage = null, leadSession = null, after = 'ask', access = 'ask' }) {
  const job = startJob(app, (onEvent) => runTeam(app.cwd, { goal, team, worktrees, approvePlan, brief, briefQa, briefUsage, leadSession, access, from: 'human', onEvent }));
  // Replace the form with the conversation (the run's menu behind it), then open the dashboard.
  while (app.stack.length > 1) app.stack.pop();
  const { ctl } = openConversation(app, { job, after, title: cut(goal, 40) });
  ctl.watch(app);
}

function shipLines(T, out) {
  const lines = [`${T.green('✓')} Committed ${shipCount(out.files)} to ${T.bold(out.branch)} ${T.muted(`(${out.commit.slice(0, 7)} ${out.subject})`)}`];
  lines.push(out.switched ? `  You are on ${T.cyan(out.branch)} now${out.from ? T.muted(` (was ${out.from})`) : ''}.` : `  You are still on ${T.cyan(out.from || 'HEAD')}, with the changes uncommitted.`);
  if (out.preexisting?.length) lines.push(T.muted(`  Left out (uncommitted before the run): ${out.preexisting.slice(0, 5).join(', ')}`));
  if (out.pushed) lines.push(`${T.cyan('↑')} Pushed to ${T.bold(`${out.remote}/${out.branch}`)}`);
  if (out.pr) lines.push(`${T.cyan('◆')} ${out.pr.draft ? 'Draft pull request' : 'Pull request'}: ${out.pr.url}`);
  for (const n of out.notes || []) lines.push(`${T.yellow('!')} ${n}`);
  if (!out.pr && out.compareUrl) lines.push(`  Open the pull request here: ${out.compareUrl}`);
  return lines;
}

const STATUS_PILL = { approved: 'green', done: 'green', failed: 'red', 'audit-rejected': 'red', 'changes-requested': 'yellow', interrupted: 'yellow' };
const runPillOf = (T, status) => T.pill(String(status || 'running').toUpperCase(), PALETTE[STATUS_PILL[status] || 'muted']);

/**
 * Everything a run's screens share: the run record, the job working on it (the run itself, or a
 * turn of the conversation), shipping, and the files the team changed. The conversation (a chat
 * with the lead) and the run's menu are two views of it.
 */
function runController(app, { runId = null, job = null, after = 'ask', record = null } = {}) {
  const c = { A: app, job, shipped: null, autoShipDone: !job, changed: undefined, changedFor: null, cache: { at: 0, rec: null } };
  c.id = () => c.job?.id || runId;
  c.rec = () => {
    if (!c.id() || !c.A) return null;
    // One controller per run in this window: opened again from Home, it still has its job and its turn.
    if (c.A.ctls?.get?.(c.id()) !== c && (c.job || !c.A.ctls?.has?.(c.id()))) (c.A.ctls ??= new Map()).set(c.id(), c);
    if (Date.now() - c.cache.at > 400) {
      let rec = readState(c.A.cwd).runs?.[c.id()] || null;
      // A run whose app or terminal was closed mid-way: close it, so the conversation can go on.
      if (rec && isStale(rec) && !(c.job && !c.job.finished)) { try { rec = recoverRun(c.A.cwd, rec.id) || rec; } catch { /* shown as it is */ } }
      c.cache = { at: Date.now(), rec: rec || (record?.id === c.id() ? record : null) };
    }
    return c.cache.rec;
  };
  // Busy while the job runs, or while the run is going (a follow-up started from the dashboard, say).
  c.busy = () => (c.job && !c.job.finished) || Boolean(c.rec() && !c.rec().ended);
  c.fresh = () => { c.cache.at = 0; };
  // Opened while the team works, the dashboard closes by itself when it is done (unless you are
  // looking inside a task); opened on a finished run, it stays until you leave it.
  c.watch = (a) => watchRun(a, c.id, () => !c.busy(), { stay: !c.busy() });
  c.ship = (a, opts) => {
    const r = c.rec();
    try {
      const prior = r?.shippedBefore?.at(-1);
      c.shipped = shipRun(a.cwd, { runId: c.id(), ...(prior && !opts.branch ? { branch: `${prior.branch}-${(r.followUps?.length || 0) + 1}` } : {}), ...opts });
      c.fresh();
      a.push(textScreen('Shipped', () => shipLines(a.T, c.shipped)));
    } catch (e) { a.say(a.T.red(`Not shipped: ${e.message}`)); }
  };
  /** The files the team changed, worked out once per finished turn (null: not a git repo, or no snapshot). */
  c.files = (a) => {
    const r = c.rec();
    if (!r?.ended) return null;
    if (c.changedFor !== r.ended) { c.changedFor = r.ended; c.changed = null; try { c.changed = teamChanges(a.cwd, findRun(a.cwd, r.id)).files.filter((f) => !isConversationFile(f)); } catch { /* not a git repo, or no snapshot */ } }
    return c.changed;
  };
  /** The form's "when it is done" choice, once, for the run it started. */
  c.tick = (a) => {
    const r = c.rec();
    if (c.job && !c.autoShipDone && !c.busy() && r && ['branch', 'pr'].includes(after) && ['approved', 'done'].includes(r.status)) { c.autoShipDone = true; setTimeout(() => c.ship(a, { push: after === 'pr', pr: after === 'pr' }), 0); }
  };
  /** Start a new turn on this run (the job's id is the run's). */
  c.start = (a, fn) => {
    const id = c.id();
    c.job = startJob(a, fn);
    c.job.id ||= id;
    c.changed = undefined; c.changedFor = null; c.shipped = null; c.autoShipDone = true; c.fresh();
    return c.job;
  };
  return c;
}

/**
 * One run as a menu: while it works, watch it or message an agent; when it is done, continue the
 * conversation with the lead, talk to any agent about its work, read the report, see the changes
 * and ship them. The conversation opens on top of it (see openConversation); Esc there comes here.
 */
export function runResultScreen(app, opts = {}) {
  const ctl = (opts.runId && !opts.job && app.ctls?.get?.(opts.runId)) || runController(app, opts);
  const screen = menuScreen({
    title: 'Run',
    intro: (a, w) => {
      ctl.A = a;
      const T = a.T;
      const r = ctl.rec();
      if (ctl.job?.error) return wrap(`The run stopped: ${ctl.job.error.message}`, w).map((l) => T.red(l));
      if (!r) return [`${T.accent(spin(a))} ${T.bold('Starting…')}`];
      const tasks = r.tasks || [];
      const head = [
        T.bold(cut(r.goal, w)),
        `${ctl.busy() ? `${T.accent(spin(a))} ${T.pill(String(r.status || 'running').toUpperCase(), PALETTE.accent)}` : runPillOf(T, r.status)} ${T.muted(`${tasks.filter((t) => t.status === 'done').length}/${tasks.length} tasks done`)}${r.costUsd ? T.muted(` · ${money(r.costUsd)}`) : ''}${r.audit?.status && r.audit.status !== 'pending' ? T.muted(` · audit ${r.audit.status}`) : ''}${r.followUps?.length ? T.muted(` · ${r.followUps.length} follow-up${r.followUps.length > 1 ? 's' : ''}`) : ''}${r.shipped ? T.green(` · on ${r.shipped.branch}`) : ''}`,
      ];
      if (ctl.busy()) return [...head, ...askLines(T, r, w), ...wrap(r.team?.solo ? `${r.team.name} is working. Watch it (1), or message it (3): it takes the message in without starting over.` : 'The team is working. Watch it (1), or message an agent and it takes the message in without starting over.', w).map((l) => T.muted(l))];
      // Things worth a second look: failed tasks (a model that stopped at its step limit, say).
      const failed = tasks.filter((t) => t.status === 'failed');
      for (const t of failed.slice(-3)) head.push(T.yellow(cut(`! ${t.id} ${t.assignee}: ${String(t.result || '').replace(/^FAILED:\s*/, '').split('\n')[0]}`, w)));
      if (failed.length) head.push(...wrap(r.team?.solo ? 'Continue (2) to have it try again.' : 'Continue (2) to have the lead hand it to someone else, or talk to the agent (3).', w).map((l) => T.muted(l)));
      head.push(...continuityLines(T, r, w));
      return head;
    },
    items: (a) => {
      ctl.A = a;
      ctl.tick(a);
      const r = ctl.rec();
      const home = { key: '0', label: 'Back home', run: (x) => { while (x.stack.length > 1) x.stack.pop(); x.paint(); } };
      const talk = { key: '2', label: 'The conversation', hint: r?.team?.solo ? 'Say what is next, the way you would in its own CLI: it carries on in the same session. What it did is there too.' : 'Talk with the lead the way you would in its own CLI: it answers, or takes what you ask for to the team. What the team did is there too.', run: (x) => x.push(conversationScreen(x, ctl)) };
      if (ctl.job?.error || (!r && !ctl.busy())) return [home];
      if (ctl.busy()) {
        const ask = pendingAsks(r)[0];
        return [
          ...(ask ? [
            { key: 'y', label: `Allow: ${ask.node} may ${ask.title}`, hint: cut(ask.detail, 200), run: (x) => answerAsk(x, ctl, { allow: true }) },
            { key: 'a', label: 'Always allow that for this run', hint: `${ask.keys.map((k) => k.replace(/^Bash:/, '')).join(', ')}: no more questions about it until the run ends.`, run: (x) => answerAsk(x, ctl, { allow: true, always: true }) },
            { key: 'n', label: 'Say no', hint: 'It carries on without it (or reports what it needed).', run: (x) => answerAsk(x, ctl, { allow: false }) },
          ] : []),
          { key: '1', label: r?.team?.solo ? 'Watch it work' : 'Watch the team', hint: 'The live dashboard: who is doing what, each agent\'s instructions, activity and diff. There, m messages an agent and r sends a task back.', run: ctl.watch },
          talk,
          { key: '3', label: 'Message an agent', hint: 'It stops, takes your message in and carries on in the same session.', preview: (x, w) => peoplePreview(x, r, w), run: (x) => x.push(peopleScreen(x, () => (ctl.fresh(), ctl.rec()), { live: true })) },
          { ...home, hint: 'The work goes on; open it again from Conversations.' },
        ];
      }
      const files = ctl.files(a);
      const canShip = files?.length && !r.shipped;
      const review = String(r.review || '').replace(/^VERDICT:.*\n?/, '');
      return [
        { key: '1', label: r.team?.solo ? 'What it says' : 'What the lead said', hint: r.team?.solo ? 'What it did, how it checked, and what is open.' : 'The lead\'s review of the work.', preview: (x, w) => renderMarkdown(x.T, review || '(no review)', w).slice(0, 60), run: (x) => x.push(textScreen(r.team?.solo ? 'What it says' : 'The lead\'s review', (y, w) => renderMarkdown(y.T, r.review || '(none)', w))) },
        { ...talk, label: 'Continue the conversation', badge: a.T.muted(`${(r.followUps?.length || 0) + 1} turn(s)`) },
        { key: '3', label: r.team?.solo ? 'Ask one of them' : 'Talk to the team', badge: a.T.muted(`${Object.keys(r.nodes || {}).length} agents`), hint: 'Ask any agent about its work, or give feedback on its feedback. Each one continues the session it worked in, so it remembers.', preview: (x, w) => peoplePreview(x, r, w), run: (x) => x.push(peopleScreen(x, ctl.rec)) },
        { key: '4', label: 'Read the report', hint: 'The brief, follow-ups, every task, the review, the audit and each member\'s answer.', run: (x) => x.push(reportScreen(x, r)) },
        { key: '5', label: 'See the changes', badge: files ? a.T.muted(`${files.length} file(s)`) : '', hint: files ? 'Everything that changed, as one diff.' : 'The diff each writing task made.', preview: (x) => (files || []).slice(0, 40).map((f) => `  ${x.T.green('•')} ${f}`), run: (x) => x.push(textScreen('Changes', (y) => diffOf(y, r))) },
        ...(canShip ? [
          { key: '6', label: 'Commit to a new branch', hint: 'Only this run\'s changes; anything you had uncommitted before stays out. You end up on the new branch.', run: (x) => ctl.ship(x, {}) },
          ...(hasRemote(a.cwd) ? [{ key: '7', label: 'Commit, push and open a draft PR', hint: 'The same, then git push and a draft pull request with gh (or a link to open one).', run: (x) => ctl.ship(x, { push: true, pr: true }) }] : []),
        ] : []),
        ...(openLead(r) ? [{ key: 'o', label: `Open ${r.team.solo ? 'the' : 'the lead\'s'} session in ${agentLabelOf(r.nodes[r.team.name].agent)}`, hint: 'Carry on by hand, in its own CLI, in the very conversation it had. Come back here and continue: it picks up from where you left it.', run: (x) => openLead(r)(x) }] : []),
        { key: '8', label: 'Open the dashboard', hint: 'The final state: every agent\'s instructions, activity and diff.', run: ctl.watch },
        { key: '9', label: 'Replay it', hint: 'Play the run back from its recorded timeline.', run: (x) => x.suspend(() => x.commands.top?.({ _: [], replay: r.id }, x.cwd), { pauseAfter: false }) },
        home,
      ];
    },
  });
  screen.ctl = ctl;
  screen.watch = ctl.watch;
  return screen;
}

/** Open a run the way you left it: its conversation with the lead, with the run's menu behind it. */
export function openConversation(app, { title = null, ...opts } = {}) {
  const menu = runResultScreen(app, opts);
  const rec = menu.ctl.rec();
  app.push({ ...menu, title: title || (rec?.goal ? cut(rec.goal, 40) : 'Run') });
  const chat = conversationScreen(app, menu.ctl);
  app.push(chat);
  return { menu, chat, ctl: menu.ctl };
}

function continuityLines(T, r, w) {
  const out = [];
  const leadNode = r.team ? r.nodes?.[r.team.name] : null;
  if (r.leadSession && leadNode) out.push(T.faint(cut(r.leadContinuity === 'summary'
    ? `${r.adopted ? 'This conversation came with the repository' : "The lead's earlier session was gone"}, so it started a new ${agentLabelOf(leadNode.agent)} session from the recap; that one continues now.`
    : `${r.team?.solo ? 'It' : 'The lead'} remembers this conversation (its ${agentLabelOf(leadNode.agent)} session continues).`, w)));
  else if (r.recap) out.push(T.faint(cut(`${r.team?.solo ? 'It' : 'The lead'} starts from its recap of this conversation${r.adopted ? ' (it came with the repository)' : ''}.`, w)));
  if (r.conversationFile) out.push(T.faint(cut(`Written down in ${r.conversationFile}: commit it and continue on any machine.`, w)));
  if (r.learned?.length) out.push(T.faint(cut(`Added to the project memory: ${r.learned.at(-1)}${r.learned.length > 1 ? ` (+${r.learned.length - 1})` : ''}`, w)));
  return out;
}

const reportScreen = (app, r) => textScreen('Report', (y, w) => renderMarkdown(y.T, readFileSyncSafe(join(y.cwd, '.headagent', 'runs', `${r.id}-team.md`)) || '(no report yet)', w));

// ---------------------------------------------------------------- the conversation

/**
 * What the conversation shows, in order: your messages, the lead's answers, and each turn's
 * outcome (its verdict, what was done and by whom, the lead's review). Pure, for tests.
 */
export function conversationEntries(root, rec) {
  if (!rec) return [];
  const ms = (iso, d = 0) => { const t = Date.parse(iso || ''); return Number.isFinite(t) ? t : d; };
  const t0 = ms(rec.started);
  const fus = rec.followUps || [];
  const results = rec.turnResults || [];
  const out = [{ type: 'you', text: rec.goal, at: t0, goal: true }];
  const turns = [0, ...fus.map((f) => f.n)];
  turns.forEach((n, i) => {
    const fu = n ? fus.find((f) => f.n === n) : null;
    const at = n ? ms(fu?.at, t0) : t0;
    if (fu) out.push(fu.via === 'chat' ? { type: 'note', text: 'The lead took it to the team.', at } : { type: 'you', text: fu.text, at, from: fu.from });
    const last = i === turns.length - 1;
    if (last && !rec.ended) return; // still working: the screen shows it live
    const res = results.find((x) => x.n === n);
    const end = res?.ended ? ms(res.ended) : last ? ms(rec.ended, at) : ms(fus[i]?.at, at) - 1;
    out.push({
      type: 'turn', n, last, at: end, solo: Boolean(rec.team?.solo),
      status: res?.status || (last ? rec.status : fus[i]?.after) || 'done',
      review: res ? res.review : last ? rec.review || '' : '',
      audit: res ? res.audit : last ? rec.audit?.status || null : null,
      tasks: turnTasks(rec, n),
    });
  });
  const lead = rec.team?.name;
  if (lead) {
    for (const m of chatLog(root, rec.id, lead)) {
      out.push(m.who === 'you'
        ? { type: 'you', text: m.text, at: ms(m.at), steer: Boolean(m.steer), mode: m.mode }
        : { type: 'lead', text: m.text, at: ms(m.at), ok: m.ok !== false, costUsd: m.costUsd || 0, work: m.work || null });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

const TASK_ICON = { done: ['green', '✓'], failed: ['red', '✗'], skipped: ['faint', '–'] };
const SOLO_DOING = { running: 'Working on it', auditing: 'A second pair of eyes is looking at the result' };
const RUN_DOING = { planning: 'The lead is planning', supervising: 'The team is working', running: 'The team is working', reviewing: 'The lead is reviewing the work', auditing: 'The auditor is checking the lead\'s result' };
const SLASH = [
  ['/watch', 'the live dashboard'],
  ['/allow', 'yes to what an agent asks (/always: that kind of thing for the rest of the run)'],
  ['/always', 'yes, and to that kind of command for the rest of the run'],
  ['/deny', 'no to what an agent asks; add why after it'],
  ['/changes', 'what the team changed, as one diff'],
  ['/review', 'the lead\'s last review in full'],
  ['/report', 'the whole report'],
  ['/ship', 'commit the team\'s changes to a new branch'],
  ['/pr', 'commit, push and open a draft pull request'],
  ['/team', 'talk to one of the members'],
  ['/models', 'change a model, how hard someone thinks, or who is on the team'],
  ['/open', 'open the lead\'s session in its own CLI'],
  ['/menu', 'the run\'s menu: replay, back home'],
];
const TALK_MODES = [['auto', 'the lead decides'], ['talk', 'just talk'], ['work', 'the team does it']];
const SOLO_MODES = [['auto', 'same session'], ['talk', 'just talk, no edits']];
const modesOf = (r) => (r?.team?.solo ? SOLO_MODES : TALK_MODES);

function taskLine(T, t, w) {
  const [color, icon] = TASK_ICON[t.status] || ['accent', '•'];
  const who = `${t.assignee || ''}${t.model ? ` · ${t.model}` : ''}`;
  return `  ${T[color](icon)} ${cut(`${t.id} ${t.title}`, Math.max(10, w - who.length - 6))} ${T.muted(who)}`;
}

/** One entry of the conversation as lines. */
function entryLines(T, e, w, { lead, leadAgent, files }) {
  if (e.type === 'you') {
    const tag = e.goal ? T.faint(' the goal') : e.steer ? T.faint(' while the team worked') : e.mode === 'work' ? T.faint(' for the team') : '';
    const lines = wrap(e.text, w - 2);
    return [`${T.accent(T.bold('you'))}${tag}`, ...(e.goal && lines.length > 8 ? [...lines.slice(0, 8), '…'] : lines).map((l) => `  ${l}`), ''];
  }
  if (e.type === 'note') return [`  ${T.faint(`↳ ${e.text}`)}`, ''];
  if (e.type === 'lead') {
    return [`${vend(T, leadAgent, T.bold(lead))}${e.ok ? '' : T.red(' failed')}${e.costUsd ? T.faint(` ${money(e.costUsd)}`) : ''}`, ...renderMarkdown(T, e.text || '', w - 2).map((l) => `  ${l}`), ...(e.work ? [`  ${T.faint('↳ for the team:')} ${T.muted(cut(e.work.replace(/\s+/g, ' '), w - 20))}`] : []), ''];
  }
  // A turn's outcome.
  const done = e.tasks.filter((t) => t.status === 'done').length;
  const head = `${vend(T, leadAgent, T.bold(lead))} ${runPillOf(T, e.status)} ${T.muted(`${e.n ? `follow-up ${e.n}` : 'the goal'} · ${done}/${e.tasks.length} tasks done${e.audit && e.audit !== 'pending' ? ` · ${e.solo ? 'second look' : 'audit'} ${e.audit}` : ''}`)}`;
  const lines = [head];
  if (e.tasks.length) {
    lines.push(`  ${T.bold('What was done')}`);
    for (const t of e.tasks) {
      lines.push(taskLine(T, t, w));
      if (t.status === 'failed') lines.push(`      ${T.yellow(cut(String(t.result || '').replace(/^FAILED:\s*/, '').split('\n')[0], w - 8))}`);
    }
  } else lines.push(`  ${T.faint('No tasks: the lead had nothing to hand out.')}`);
  if (e.last && files?.length) lines.push(`  ${T.bold(`Changed ${files.length} file${files.length > 1 ? 's' : ''}`)} ${T.muted(cut(files.join(', '), w - 20))}`);
  const review = renderMarkdown(T, String(e.review || '').replace(/^VERDICT:.*\n?/, '').trim(), w - 2);
  if (review.length) {
    lines.push(`  ${T.bold(e.solo ? 'What it says' : e.last ? 'The lead\'s review' : 'Review')}`);
    const cap = e.last ? review : review.slice(0, 8);
    lines.push(...cap.map((l) => `  ${l}`), ...(cap.length < review.length ? [`  ${T.faint('…')}`] : []));
  }
  return [...lines, ''];
}

/**
 * The conversation with the lead, after (and during) a run: what the team did, then a chat like the
 * one in the lead's own CLI. Each message goes to the lead, who answers, or says what it will have
 * the team do and the team does it right here (tab: let the lead decide, just talk, or send it
 * straight to the team). / opens the rest: the dashboard, the changes, shipping, the report.
 */
export function conversationScreen(app, ctl) {
  // What you type and how far you scrolled belong to this screen; the turn going on (the lead
  // answering, then the team) belongs to the run, so leaving and coming back keeps it.
  const st = { f: { value: '', cursor: 0 }, mode: ctl.mode || 'auto', scroll: 0 };
  ctl.turn ||= { phase: null, raw: '', started: 0, pending: null };
  const tn = ctl.turn;
  const clear = () => { st.f = { value: '', cursor: 0 }; };
  const slash = (a, cmd) => {
    const r = ctl.rec();
    const name = cmd.split(/\s+/)[0].toLowerCase();
    const hit = SLASH.find(([c]) => c === name) || SLASH.find(([c]) => c.startsWith(name));
    if (!hit) return a.say(a.T.yellow(`No ${name}. Type / to see the commands.`));
    if (hit[0] === '/menu') return a.pop();
    if (hit[0] === '/watch') return ctl.watch(a);
    if (!r) return a.say(a.T.yellow('The run has not started yet.'));
    if (['/allow', '/always', '/deny'].includes(hit[0])) return answerAsk(a, ctl, { allow: hit[0] !== '/deny', always: hit[0] === '/always', note: cmd.split(/\s+/).slice(1).join(' ') });
    if (hit[0] === '/review') return a.push(textScreen('The lead\'s review', (y, w) => renderMarkdown(y.T, r.review || '(none yet)', w)));
    if (hit[0] === '/report') return a.push(reportScreen(a, r));
    if (hit[0] === '/team') return a.push(peopleScreen(a, ctl.busy() ? () => (ctl.fresh(), ctl.rec()) : ctl.rec, { live: ctl.busy() }));
    if (hit[0] === '/models') return r.team ? a.push(teamEditScreen(a, ctl)) : a.say(a.T.yellow('This run has no team record to change.'));
    if (ctl.busy()) return a.say(a.T.yellow('The team is still working: try that when it is done.'));
    if (hit[0] === '/changes') return a.push(textScreen('Changes', (y) => diffOf(y, r)));
    if (hit[0] === '/open') return openLead(r) ? openLead(r)(a) : a.say(a.T.yellow('The lead\'s CLI cannot resume its session.'));
    if (hit[0] === '/ship' || hit[0] === '/pr') {
      if (r.shipped) return a.say(a.T.yellow(`Already on ${r.shipped.branch}. Continue the conversation and ship the next turn.`));
      if (!ctl.files(a)?.length) return a.say(a.T.yellow('Nothing the team changed to commit.'));
      return ctl.ship(a, hit[0] === '/pr' ? { push: true, pr: true } : {});
    }
    return undefined;
  };
  // The turn's phase only counts while its job runs (a follow-up from the dashboard has none).
  const settle = () => { if (tn.phase && (!ctl.job || ctl.job.finished)) Object.assign(tn, { phase: null, pending: null }); };
  const send = (a) => {
    settle();
    const text = st.f.value.trim();
    if (!text) return;
    if (text.startsWith('/')) { clear(); slash(a, text); return; }
    const r = ctl.rec();
    if (!r) return;
    if (ctl.busy()) {
      if (tn.phase === 'lead') { a.say(a.T.yellow(`${r.team?.name || 'The lead'} is answering: wait for it.`)); return; }
      // The team is working: the lead gets the message while it works.
      try {
        postSteer(a.cwd, { to: r.team.name, text, runId: r.id });
        logChat(a.cwd, r.id, r.team.name, { who: 'you', text, steer: true });
        clear(); st.scroll = 0;
        a.say(a.T.green(`✓ ${r.team.name} gets it while the team works`));
      } catch (e) { a.say(a.T.red(e.message)); }
      return;
    }
    clear();
    Object.assign(tn, { phase: st.mode === 'work' ? 'team' : 'lead', raw: '', started: Date.now(), pending: { text, at: Date.now(), mode: st.mode } });
    st.scroll = 0;
    const job = ctl.start(a, (onEvent) => converse(a.cwd, {
      runId: r.id, text, mode: st.mode, onEvent, record: r,
      onOutput: (c) => { tn.raw += c; },
      onPhase: (p) => { tn.phase = p; tn.started = Date.now(); tn.raw = ''; ctl.fresh(); a.paint(); },
    }));
    job.id = r.id;
  };
  return {
    title: 'Conversation',
    live: true,
    typing: true,
    keys: () => [['enter', 'send'], ['tab', `mode: ${(modesOf(ctl.rec()).find(([m]) => m === st.mode) || modesOf(ctl.rec())[0])[1]}`], ['/', 'commands'], ['pgup/pgdn', 'scroll'], ['esc', st.f.value ? 'clear' : 'menu']],
    onKey(key, a) {
      ctl.A = a;
      if (key === '\t') { const modes = modesOf(ctl.rec()); const i = modes.findIndex(([m]) => m === st.mode); st.mode = modes[(i + 1) % modes.length][0]; ctl.mode = st.mode; return true; }
      if (key === '\u001b[5~' || (key === '\u001b[A' && !st.f.value)) { st.scroll += key === '\u001b[A' ? 1 : 10; return true; }
      if (key === '\u001b[6~' || (key === '\u001b[B' && !st.f.value)) { st.scroll = Math.max(0, st.scroll - (key === '\u001b[B' ? 1 : 10)); return true; }
      if (key === '\u001b' && st.f.value) { clear(); return true; }
      const r = editText(st.f, key, { width: st.width });
      if (r.cancel) return false;
      if (r.submit) { send(a); return true; }
      st.f = r.f;
      return true;
    },
    render(a, W, H) {
      ctl.A = a;
      ctl.tick(a);
      settle();
      const T = a.T;
      const w = W - 6;
      const r = ctl.rec();
      const busy = ctl.busy();
      const lead = r?.team?.name || 'lead';
      const leadAgent = r?.team ? r.nodes?.[r.team.name]?.agent || r.team.agent : null;
      const solo = Boolean(r?.team?.solo);
      const body = [];
      if (!r) body.push(ctl.job?.error ? T.red(`The run stopped: ${ctl.job.error.message}`) : `${T.accent(spin(a))} ${T.bold('Starting…')}`);
      const entries = conversationEntries(a.cwd, r);
      // Your message shows at once, before the lead's record of it is written.
      if (tn.pending && busy && !entries.some((e) => e.type === 'you' && e.text === tn.pending.text && e.at >= tn.pending.at - 2000)) entries.push({ type: 'you', text: tn.pending.text, at: tn.pending.at, mode: tn.pending.mode });
      const files = busy ? null : ctl.files(a);
      for (const e of entries) body.push(...entryLines(T, e, w, { lead, leadAgent, files }));
      if (ctl.job?.finished && ctl.job.error && r) body.push(T.red(cut(`✗ ${ctl.job.error.message}`, w)), '');
      if (busy && r) {
        if (tn.phase === 'lead' && r.ended) {
          body.push(`${vend(T, leadAgent, T.bold(lead))} ${T.accent(spin(a))} ${T.muted(`${Math.round((Date.now() - tn.started) / 1000)}s`)}`);
          body.push(...activityOf(leadAgent, tn.raw).slice(-6).map((s) => `  ${s.startsWith('$') ? T.yellow(s) : T.muted(s)}`), '');
        } else if (!r.ended) {
          const n = r.followUps?.length || 0;
          const tasks = turnTasks(r, n);
          body.push(`${T.accent(spin(a))} ${T.bold(r.team?.solo ? SOLO_DOING[r.status] || 'Working on it' : RUN_DOING[r.status] || 'The team is working')}${T.muted(` · ${tasks.filter((t) => t.status === 'done').length}/${tasks.length} tasks done${r.costUsd ? ` · ${money(r.costUsd)}` : ''}`)}`);
          for (const t of tasks) body.push(TASK_ICON[t.status] ? taskLine(T, t, w) : `  ${['claimed', 'running'].includes(t.status) ? T.accent(spin(a)) : T.faint('·')} ${cut(`${t.id} ${t.title}`, w - 30)} ${T.muted(t.assignee || '')}`);
          body.push(T.faint('  /watch opens the live dashboard. A message now goes to ' + (solo ? `${lead} while it works.` : 'the lead while the team works.')), '');
        } else body.push(`${T.accent(spin(a))} ${T.muted(solo ? `${lead} is starting…` : `${lead} is handing it to the team…`)}`, '');
      }
      if (!busy && r) {
        body.push(...continuityLines(T, r, w));
        const stopped = ['interrupted', 'failed'].includes(r.status);
        if (stopped) body.push(...wrap(r.status === 'interrupted' ? `The run stopped before it finished${r.stopReason ? ` (${r.stopReason})` : ''}. Say "carry on" and ${lead} ${solo ? 'does' : 'hands out'} what was left, or tell it what to do instead.` : `The run failed. Tell ${lead} what to do: ${solo ? 'try again, or go about it another way' : 'try again, hand a task to someone else, or change the plan'}.`, w).map((l) => T.yellow(l)));
        else if (r.status === 'audit-rejected') body.push(...wrap(`The auditor rejected the result. Say "fix what the auditor found", or ask ${lead} what it thinks.`, w).map((l) => T.yellow(l)));
        body.push(T.muted(cut(r.shipped ? `Committed to ${r.shipped.branch}. Type what is next, or / for the commands.` : `Type what is next: ${lead} ${r.team?.solo ? 'carries on in the same session' : 'answers, or takes it to the team'}. /changes to look, /ship or /pr to commit.`, w)));
      }
      const askBox = r ? askLines(T, r, W - 4) : [];
      const typed = st.f.value;
      const hints = typed.startsWith('/') && !typed.includes(' ') ? SLASH.filter(([c]) => c.startsWith(typed.toLowerCase())) : [];
      const hintLines = hints.map(([c, d]) => `  ${T.accent(c.padEnd(9))} ${T.muted(d)}`);
      const canType = !(busy && tn.phase === 'lead');
      const modeTitle = busy ? T.muted(`to ${lead}, while ${solo ? 'it' : 'the team'} works`) : st.mode === 'auto' || (solo && st.mode === 'work') ? T.muted(solo ? `to ${lead} · in the same session` : `to ${lead} · it decides: answer, or the team does it`) : st.mode === 'talk' ? T.muted(`to ${lead} · just talk`) : T.yellow('straight to the team');
      const input = box(T, { width: W - 4, active: canType, title: modeTitle, lines: fieldLines(T, st.f, (st.width = W - 8), { placeholder: canType ? (busy ? `message ${lead}` : 'what next?') : `${lead} is answering…`, maxLines: 3, focused: canType }) });
      const room = H - 2 - input.length - hintLines.length - askBox.length;
      st.scroll = Math.min(st.scroll, Math.max(0, body.length - room));
      const end = body.length - st.scroll;
      const view = body.slice(Math.max(0, end - room), end);
      while (view.length < room) view.unshift('');
      const status = r ? `${busy ? T.pill(String(r.status || 'running').toUpperCase(), PALETTE.accent) : runPillOf(T, r.status)}${r.costUsd ? T.muted(` ${money(r.costUsd)}`) : ''}` : '';
      return box(T, { title: `${T.bold('Conversation with')} ${r?.team ? personLabel(T, { name: lead, agent: leadAgent, model: r.team.model }) : T.bold(lead)}`, right: status, lines: [...view, ...askBox, ...hintLines, ...input], width: W, height: H, active: true });
    },
  };
}

/** Answer the oldest question an agent of this run asks (from the conversation or the run's menu). */
function answerAsk(a, ctl, { allow, always = false, note = '' }) {
  const r = ctl.rec();
  const ask = pendingAsks(r)[0];
  if (!ask) return a.say(a.T.yellow('Nobody is asking anything right now.'));
  try {
    answerApproval(a.cwd, { runId: r.id, id: ask.id, allow, always, note });
    ctl.fresh();
    const more = pendingAsks(ctl.rec()).length;
    a.say(allow ? a.T.green(`✓ ${ask.node} may ${ask.title}${always ? ` (always: ${ask.keys.map((k) => k.replace(/^Bash:/, '')).join(', ')})` : ''}${more ? ` · ${more} more waiting` : ''}`) : a.T.yellow(`✗ told ${ask.node} no${more ? ` · ${more} more waiting` : ''}`));
  } catch (e) { a.say(a.T.red(e.message)); }
  return undefined;
}

/** What an agent waits for you to allow, as a box: who, what, the command, why, and how to answer. */
export function askLines(T, r, w) {
  const asks = pendingAsks(r);
  if (!asks.length) return [];
  const q = asks[0];
  const iw = w - 4;
  const detail = wrap(q.detail || '', iw - 2).slice(0, 4);
  const lines = [
    `${T.bold(q.node)} ${T.muted(`wants to ${q.title}${q.task ? ` (${q.task})` : ''}`)}`,
    ...detail.map((l) => `  ${T.cyan(l)}`),
    ...(q.why ? wrap(q.why, iw - 2).slice(0, 2).map((l) => `  ${T.muted(l)}`) : []),
    `${T.accent(T.bold('/allow'))} ${T.muted('yes')}  ${T.accent(T.bold('/always'))} ${T.muted(`yes to ${cut(q.keys.map((k) => k.replace(/^Bash:/, '')).join(', '), 30)} for this run`)}  ${T.accent(T.bold('/deny'))} ${T.muted('no (add why)')}`,
  ];
  return box(T, { width: w, active: true, title: T.yellow(T.bold(`⚠ Waiting for you${asks.length > 1 ? ` · ${asks.length} questions` : ''}`)), right: T.faint('/models: full access stops the questions'), lines });
}

/**
 * Change the team of a conversation, also while it works: a model, how hard someone thinks, how
 * many tasks a member takes at once, someone added or taken off. A changed model or thinking level
 * is used from that person's next run (even in the turn going on); who is on the team changes
 * from the next turn, because the plan of this one is already handed out.
 */
function teamEditScreen(app, ctl) {
  const rec0 = ctl.rec();
  const def = teamDef(rec0.team);
  const orig = new Map([def.lead, ...def.members, ...(def.auditor ? [def.auditor] : [])].map((n) => [n.name, { model: n.model || null, effort: n.effort || null }]));
  const all = (app.data.agents() || []).filter((x) => x.installed);
  const label = (id) => all.find((x) => x.id === id)?.label || agentLabelOf(id);
  const st = { row: 1, models: null, typeModel: null, dirty: false }; // row 0: what agents may do
  const ids = [...new Set([def.lead.agent, ...def.members.map((m) => m.agent), def.auditor?.agent, ...all.map((x) => x.id)].filter(Boolean))];
  modelsByAgent(ids).then((m) => { st.models = m; app.paint(); }).catch(() => { st.models = {}; app.paint(); });
  const rows = () => [
    { kind: 'access' },
    { kind: 'lead', node: def.lead },
    ...def.members.map((node) => ({ kind: 'member', node })),
    ...(def.auditor ? [{ kind: 'auditor', node: def.auditor }] : []),
    ...all.map((x) => ({ kind: 'add', agent: x.id })),
  ];
  const setModel = (node, id) => {
    node.model = id || undefined;
    if (node.models) node.models = id ? [id, ...node.models.filter((x) => x !== id)] : undefined;
    st.dirty = true;
  };
  const save = (a) => {
    if (!st.dirty) return true;
    let team;
    try { team = normalizeTeam(def); } catch (e) { a.say(a.T.red(e.message)); return false; }
    const busy = ctl.busy();
    const overrides = {};
    for (const n of [def.lead, ...def.members, ...(def.auditor ? [def.auditor] : [])]) {
      const o = orig.get(n.name);
      if (o && (o.model !== (n.model || null) || o.effort !== (n.effort || null))) overrides[n.name] = { model: n.model || null, effort: n.effort || '' };
    }
    updateRun(a.cwd, rec0.id, (r) => { r.team = team; if (busy && Object.keys(overrides).length) r.overrides = { ...(r.overrides || {}), ...overrides }; });
    ctl.fresh?.();
    a.say(a.T.green(busy ? '✓ Saved. A new model or thinking level is used from each one\'s next run; someone added or taken off joins from the next turn.' : '✓ Saved: the next turn works with this team.'));
    return true;
  };
  return {
    title: 'Team',
    live: true,
    get typing() { return Boolean(st.typeModel); },
    keys: () => (st.typeModel ? [['enter', 'use this model'], ['esc', 'cancel']]
      : rows()[st.row]?.kind === 'add' ? [['↑↓', 'move'], ['enter', 'add to the team'], ['esc', 'save and go back']]
        : rows()[st.row]?.kind === 'access' ? [['↑↓', 'move'], ['←→', 'change (at once)'], ['esc', 'save and go back']]
        : [['↑↓', 'move'], ['←→', 'model'], ['t', 'thinking'], ['+', 'type a model'], ...(rows()[st.row]?.kind === 'member' ? [['p', 'tasks at once'], ['x', 'take off']] : []), ['esc', 'save and go back']]),
    onKey(key, a) {
      const list = rows();
      const cur = list[st.row];
      if (st.typeModel) {
        const r = editText(st.typeModel.f, key);
        if (r.cancel) st.typeModel = null;
        else if (r.submit) {
          const id = r.f.value.trim(); const node = st.typeModel.node; st.typeModel = null;
          if (id) { typedModel(st, node.agent, id); setModel(node, id); }
        } else st.typeModel.f = r.f;
        return true;
      }
      if (key === '\u001b' || key === 'q') { if (save(a)) a.pop(); return true; }
      if (key === '\u001b[A' || key === 'k') st.row = (st.row - 1 + list.length) % list.length;
      else if (key === '\u001b[B' || key === 'j') st.row = (st.row + 1) % list.length;
      else if (cur?.kind === 'access') {
        const lr = key === '\u001b[D' ? -1 : key === '\u001b[C' || key === ' ' || key === '\r' ? 1 : 0;
        if (lr) {
          // Takes effect at once: a question waiting now is allowed when you give full access.
          const next = cycle(accessIds, normAccess(ctl.rec()?.access), lr);
          updateRun(a.cwd, rec0.id, (r) => { r.access = next; });
          ctl.fresh?.();
          a.say(a.T.green(`✓ ${ACCESS.find(([k]) => k === next)[1]}: ${ACCESS.find(([k]) => k === next)[2]}`));
        }
      } else if (cur?.kind === 'add') {
        if (key === '\r' || key === ' ') {
          const model = modelChoices(st.models, cur.agent)[0] || undefined;
          def.members.push({ agent: cur.agent, model, mode: 'write', members: [] });
          // Its name now (claude-2), as the team will call it, so you see who you added.
          try { const named = teamDef(normalizeTeam(def)); def.members.at(-1).name = named.members.at(-1).name; } catch { /* named on save */ }
          st.dirty = true;
          st.row = 1 + def.members.length; // on the new member (row 0 is what agents may do, 1 the lead)
          a.say(a.T.green(`✓ ${def.members.at(-1).name || label(cur.agent)} joins the team from the next turn. x takes them off again.`));
        }
      } else if (cur) {
        const node = cur.node;
        const lr = key === '\u001b[D' ? -1 : key === '\u001b[C' ? 1 : 0;
        if (lr) setModel(node, cycle(modelChoices(st.models, node.agent), node.model ?? null, lr));
        else if (key === 't') { const n = nextEffort(node.agent, node.effort, label(node.agent)); if (n.error) a.say(a.T.yellow(n.error)); else { node.effort = n.effort || undefined; st.dirty = true; } }
        else if (key === '+') st.typeModel = { node, agent: node.agent, f: { value: '', cursor: 0 } };
        else if (key === 'p' && cur.kind === 'member') { node.parallel = (node.parallel || 1) >= 4 ? undefined : (node.parallel || 1) + 1; st.dirty = true; }
        else if (key === 'x' && cur.kind === 'member') {
          if (def.members.length < 2 && !canMake(def.lead.agent)) a.say(a.T.yellow('A team needs at least one member besides the lead.'));
          else { def.members.splice(def.members.indexOf(node), 1); if (!def.members.length) def.solo = true; st.dirty = true; st.row = Math.min(st.row, rows().length - 1); a.say(a.T.yellow(`${node.name} leaves the team from the next turn.`)); }
        }
      }
      return true;
    },
    render(a, W, H) {
      const T = a.T;
      const w = W - 6;
      const busy = ctl.busy();
      const lines = [
        ...para(T, busy ? 'The team is working. A new model or thinking level is used from that person\'s next run, even in this turn; someone you add or take off joins or leaves from the next turn.' : 'The next turn works with this team. Changes are saved when you go back.', w),
        '',
      ];
      let sel = -1;
      let addHead = false;
      rows().forEach((row, i) => {
        if (row.kind === 'add' && !addHead) { addHead = true; lines.push('', T.bold('Add someone')); }
        if (i === st.row) sel = lines.length;
        const on = i === st.row;
        if (row.kind === 'add') { lines.push(`${T.accent('+')} ${vend(T, row.agent, label(row.agent))}`); return; }
        if (row.kind === 'access') {
          const [, name, what] = ACCESS.find(([k]) => k === normAccess(ctl.rec()?.access));
          lines.push(`${T.accent('▸')} ${pad(T.bold('What agents may do'), 22)} ${chooser(T, name, on)}  ${T.muted(cut(what, Math.max(10, w - 44)))}`, '');
          return;
        }
        const n = row.node;
        const mark = row.kind === 'lead' ? T.accent('★') : row.kind === 'auditor' ? T.magenta('◎') : T.faint('·');
        const name = modelLabel(n.model) + (n.models?.length > 1 ? ` +${n.models.length - 1}` : '');
        const model = on ? chooser(T, st.models ? name : `${spin(a)} models…`, true) : T.muted(name);
        lines.push(`${mark} ${pad(T.bold(cut(n.name, 14)), 15)} ${pad(vend(T, n.agent, label(n.agent)), 14)} ${model}${effortTag(T, n.effort)}${n.parallel > 1 ? T.cyan(` ×${n.parallel}`) : ''}${row.kind === 'lead' ? T.faint(def.solo && !def.members.length ? '  does it all' : '  lead') : row.kind === 'auditor' ? T.faint(def.solo && !def.members.length ? '  one look' : '  auditor') : ''}`);
      });
      if (st.typeModel) lines.push('', ...box(T, { width: Math.max(20, w - 2), active: true, title: T.muted(`a model for ${label(st.typeModel.agent)} (its CLI must know the name)`), lines: fieldLines(T, st.typeModel.f, Math.max(10, w - 6), { placeholder: st.typeModel.agent === 'claude' ? 'e.g. opus, or claude-opus-5-6' : 'the model name, as its CLI takes it', maxLines: 1 }) }));
      lines.push('', T.faint('←→ model · t thinking · + type a model · p tasks at once · x take a member off'));
      return box(T, { title: `${T.bold('The team')} ${T.muted(`· ${cut(rec0.goal || '', 40)}`)}`, right: st.dirty ? T.yellow('changed') : '', lines, width: W, height: H, active: true, selectRow: sel });
    },
  };
}

const readFileSyncSafe = (p) => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };
const agentLabelOf = (id) => ({ claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', antigravity: 'Antigravity', gemini: 'Gemini CLI', copilot: 'Copilot CLI', grok: 'Grok Build', qwen: 'Qwen Code', kiro: 'Kiro CLI', cline: 'Cline', goose: 'Goose' }[id] || id);

/** Open the lead's session in its own interactive CLI (claude --resume, codex resume…), or null. */
function openLead(r) {
  const node = r?.team ? r.nodes?.[r.team.name] : null;
  const cmd = node && interactiveResume(node.agent, r.leadSession);
  if (!cmd) return null;
  return (x) => x.suspend(() => {
    const res = spawnSync(cmd[0], cmd[1], { stdio: 'inherit', cwd: x.cwd });
    if (res.error) throw new Error(`Could not start ${cmd[0]}: ${res.error.message}`);
  }, { pauseAfter: false });
}

function diffOf(app, r) {
  const T = app.T;
  let text = '';
  try { text = teamChanges(app.cwd, findRun(app.cwd, r.id)).patch; } catch { /* fall back to the per-task patches */ }
  if (!text) {
    const dir = join(app.cwd, '.headagent', 'runs', r.id);
    const patches = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.patch')).sort() : [];
    text = patches.map((f) => readFileSyncSafe(join(dir, f))).join('\n');
  }
  if (!text.trim()) return [T.muted('No recorded changes.')];
  return text.split('\n').map((l) => (l.startsWith('diff --git') ? T.bold(T.accent(l)) : /^(index |--- |\+\+\+ )/.test(l) ? T.faint(l) : l.startsWith('@@') ? T.cyan(l) : l.startsWith('+') ? T.green(l) : l.startsWith('-') ? T.red(l) : l));
}

const personLabel = (T, p) => `${vend(T, p.agent, T.bold(p.name))} ${T.muted(`${p.agent}${p.model ? ` · ${p.model}` : ''}`)}`;

function peoplePreview(app, r, w) {
  const T = app.T;
  if (!r) return [];
  return runPeople(r).flatMap((p) => [`${p.role === 'lead' ? T.accent('★') : p.role === 'auditor' ? T.cyan('◎') : T.faint('•')} ${personLabel(T, p)}`, ...(p.task ? [T.muted(cut(`   ${p.task.id} ${p.task.title}`, w))] : [])]);
}

/** Pick someone from the run to talk to (or, while it runs, to message). */
function peopleScreen(app, getRec, { live = false } = {}) {
  return menuScreen({
    title: live ? 'Message an agent' : 'Talk to the team',
    intro: (a, w) => wrap(live ? 'Your message reaches the agent at once: it stops, reads it and carries on in the same session.' : 'Each agent continues the session it worked in, so it remembers its task. It can look and answer; press tab in the chat to let it change files too.', w).map((l) => a.T.muted(l)),
    items: (a) => {
      const r = getRec();
      if (!r) return [];
      return runPeople(r).map((p, i) => ({
        key: String(i + 1),
        label: p.name,
        badge: `${a.T.muted(`${p.role} · ${p.agent}`)}${!live && chatLog(a.cwd, r.id, p.name).length ? a.T.cyan(' · chatted') : ''}`,
        hint: p.task ? `Last task: ${p.task.id} ${p.task.title} (${p.task.status}).` : p.role === 'lead' ? 'Planned the work, assigned it and reviewed every diff.' : p.role === 'auditor' ? 'Checked the lead\'s result independently.' : 'No task in this run.',
        preview: (x, w) => (p.task?.result ? renderMarkdown(x.T, String(p.task.result), w).slice(0, 30) : p.role === 'lead' && r.review ? renderMarkdown(x.T, r.review, w).slice(0, 30) : []),
        run: (x) => x.push(live ? inputScreen({
          title: `Message ${p.name}`,
          prompt: `${p.name} (${p.agent}) gets this while it works and carries on with it in mind.`,
          placeholder: 'e.g. Keep the public API unchanged',
          onSubmit: (text, y) => { try { postSteer(y.cwd, { to: p.name, text, runId: r.id }); y.pop(); y.say(y.T.green(`✓ sent to ${p.name}`)); } catch (e) { y.say(y.T.red(e.message)); } },
        }) : chatScreen(x, r.id, p)),
      }));
    },
  });
}

/** A conversation with one agent of a finished run. */
function chatScreen(app, runId, person) {
  const st = { f: { value: '', cursor: 0 }, mode: 'read', busy: null, scroll: 0, log: chatLog(app.cwd, runId, person.name) };
  const send = (a) => {
    const text = st.f.value.trim();
    if (!text || st.busy) return;
    st.f = { value: '', cursor: 0 };
    st.busy = { raw: '', started: Date.now() };
    st.log = [...st.log, { who: 'you', text, mode: st.mode }];
    st.scroll = 0;
    talkTo(a.cwd, { runId, name: person.name, text, mode: st.mode, onOutput: (c) => { if (st.busy) st.busy.raw += c; } })
      .catch((e) => a.say(a.T.red(e.message)))
      .finally(() => { st.busy = null; st.log = chatLog(a.cwd, runId, person.name); a.paint(); });
  };
  return {
    title: person.name,
    live: true,
    typing: true,
    keys: () => [['enter', 'send'], ['tab', st.mode === 'read' ? 'let it edit files' : 'read-only again'], ['pgup/pgdn', 'scroll'], ['esc', 'back']],
    onKey(key, a) {
      if (key === '\t') { st.mode = st.mode === 'read' ? 'write' : 'read'; return true; }
      if (key === '\u001b[5~') { st.scroll += 5; return true; }
      if (key === '\u001b[6~') { st.scroll = Math.max(0, st.scroll - 5); return true; }
      const r = editText(st.f, key, { width: st.width });
      if (r.cancel) return false;
      if (r.submit) { send(a); return true; }
      st.f = r.f;
      return true;
    },
    render(a, W, H) {
      const T = a.T;
      const w = W - 6;
      const body = [];
      if (!st.log.length && !st.busy) {
        body.push(T.muted(`Say something to ${person.name}.`), '');
        if (person.task) body.push(T.faint(`Its last task: ${person.task.id} ${person.task.title} (${person.task.status})`));
        body.push(T.faint(person.session ? 'It continues the session it worked in, so it remembers what it did.' : 'Its CLI starts fresh, with its task and report as context.'));
      }
      for (const m of st.log) {
        if (m.who === 'you') body.push(`${T.accent(T.bold('you'))}${m.mode === 'write' ? T.yellow(' (may edit)') : ''}`, ...wrap(m.text, w - 2).map((l) => `  ${l}`), '');
        else body.push(`${vend(T, person.agent, T.bold(person.name))}${m.ok === false ? T.red(' failed') : ''}${m.costUsd ? T.faint(` ${money(m.costUsd)}`) : ''}`, ...renderMarkdown(T, m.text, w - 2).map((l) => `  ${l}`), '');
      }
      if (st.busy) {
        body.push(`${vend(T, person.agent, T.bold(person.name))} ${T.accent(spin(a))} ${T.muted(`${Math.round((Date.now() - st.busy.started) / 1000)}s`)}`);
        body.push(...activityOf(person.agent, st.busy.raw).slice(-6).map((s) => `  ${s.startsWith('$') ? T.yellow(s) : T.muted(s)}`));
      }
      const input = box(T, { width: W - 4, active: !st.busy, title: st.mode === 'write' ? T.yellow('may edit files') : T.muted('read-only'), lines: fieldLines(T, st.f, (st.width = W - 8), { placeholder: st.busy ? 'waiting for the answer…' : `message ${person.name}`, maxLines: 3, focused: !st.busy }) });
      const room = H - 2 - input.length;
      st.scroll = Math.min(st.scroll, Math.max(0, body.length - room));
      const end = body.length - st.scroll;
      const view = body.slice(Math.max(0, end - room), end);
      while (view.length < room) view.unshift('');
      return box(T, { title: `${T.bold('Talking to')} ${personLabel(T, person)}`, right: T.muted(person.role), lines: [...view, ...input], width: W, height: H, active: true });
    },
  };
}

// ---------------------------------------------------------------- 4. a quick task

export function quickTaskScreen(app, { multi = false, agent = null } = {}) {
  const agents = (app.data.agents() || []).filter((a) => a.installed && a.id !== 'gemini');
  const st = { focus: 'task', row: 0, task: { value: '', cursor: 0 }, mode: 'read', picked: new Set(agent ? [agent] : multi ? agents.slice(0, 2).map((a) => a.id) : [agents[0]?.id]), models: {}, loaded: null, runs: null };
  modelsByAgent(agents.map((a) => a.id)).then((m) => { st.loaded = m; for (const a of agents) st.models[a.id] = modelChoices(m, a.id)[0]; app.paint(); }).catch(() => { st.loaded = {}; });
  const MODES = [['read', 'look and answer'], ['check', 'also run tests and linters'], ['write', 'may edit files']];
  const start = (a) => {
    const task = st.task.value.trim();
    if (!task) { a.say(a.T.yellow('Type the task first.')); return; }
    const chosen = agents.filter((x) => st.picked.has(x.id));
    if (!chosen.length) { a.say(a.T.yellow('Pick an agent.')); return; }
    st.runs = chosen.map((x) => ({ agent: x, raw: '', done: false, r: null, started: Date.now() }));
    for (const run of st.runs) {
      delegate(a.cwd, { agent: run.agent.id, model: st.models[run.agent.id] || undefined, task, mode: st.mode, onOutput: (c) => { run.raw += c; } })
        .then((r) => { run.r = r; }, (e) => { run.r = { ok: false, error: e.message, output: '' }; })
        .finally(() => { run.done = true; a.paint(); });
    }
    a.push(quickRunScreen(st, task));
  };
  return {
    title: multi ? 'Ask several agents' : 'Ask one agent',
    live: true,
    get typing() { return st.focus === 'task'; },
    keys: () => (st.focus === 'task' ? [['enter', 'run'], ['tab', 'agents'], ['esc', 'back']] : [['↑↓', 'move'], ['space', multi ? 'pick' : 'choose'], ['←→', 'model'], ['m', 'mode'], ['tab', 'task'], ['enter', 'run'], ['esc', 'back']]),
    onKey(key, a) {
      if (key === '\t') { st.focus = st.focus === 'task' ? 'agents' : 'task'; return true; }
      if (st.focus === 'task') {
        if (key === '\r') { start(a); return true; }
        if (key === '\u001b') return false;
        st.task = editText(st.task, key).f;
        return true;
      }
      const id = agents[st.row]?.id;
      if (key === '\u001b[A' || key === 'k') st.row = (st.row - 1 + agents.length) % agents.length;
      else if (key === '\u001b[B' || key === 'j') st.row = (st.row + 1) % agents.length;
      else if (key === ' ') { if (multi) { if (st.picked.has(id)) st.picked.delete(id); else st.picked.add(id); } else st.picked = new Set([id]); }
      else if (key === '\u001b[D' || key === '\u001b[C') st.models[id] = cycle(modelChoices(st.loaded, id), st.models[id], key === '\u001b[C' ? 1 : -1);
      else if (key === 'm') st.mode = cycle(MODES.map(([k]) => k), st.mode, 1);
      else if (key === '\r') start(a);
      else if (key === '\u001b') return false;
      return true;
    },
    render(a, W, H) {
      const T = a.T;
      const w = W - 4;
      const lines = [
        T.bold(multi ? 'The question' : 'The task'),
        ...box(T, { width: w, active: st.focus === 'task', lines: fieldLines(T, st.task, w - 4, { placeholder: multi ? 'e.g. Is there a race condition in src/queue.ts?' : 'e.g. Explain how authentication works in this repo', focused: st.focus === 'task', maxLines: 3 }) }),
        '',
        `${T.bold('Allowed to')}  ${MODES.map(([k, d]) => (k === st.mode ? `${T.accent('◉')} ${T.bold(k)} ${T.muted(d)}` : `${T.faint('○')} ${T.muted(k)}`)).join('   ')}  ${T.faint('(m)')}`,
        '',
        T.bold(multi ? 'Agents' : 'Agent'),
      ];
      const first = lines.length;
      agents.forEach((ag, i) => {
        const on = st.picked.has(ag.id);
        lines.push(`${on ? T.green('◉') : T.faint('○')} ${pad(vend(T, ag.id, T.bold(ag.label)), 16)} ${st.focus === 'agents' && i === st.row ? chooser(T, modelLabel(st.models[ag.id]), true) : T.muted(modelLabel(st.models[ag.id]))}  ${statusOf(a, ag.id)}`);
      });
      return box(T, { title: T.bold(multi ? 'Ask several agents' : 'Ask one agent'), right: T.muted(multi ? 'the same question to each, in parallel' : 'one task, one answer'), lines, width: W, height: H, active: true, selectRow: st.focus === 'agents' ? first + st.row : -1 });
    },
  };
}

function quickRunScreen(st, task) {
  return {
    title: 'Answers',
    live: true,
    keys: () => [['↑↓', 'scroll'], ['esc', 'back'], ['q', 'quit']],
    render(a, W, H) {
      const T = a.T;
      const n = st.runs.length;
      const cols = W >= 120 && n > 1 ? Math.min(n, 3) : 1;
      const cw = Math.floor((W - (cols - 1)) / cols);
      const ph = cols === 1 ? Math.max(6, Math.floor(H / n)) : H;
      const panels = st.runs.map((run) => {
        const steps = activityOf(run.agent.id, run.raw);
        const secs = Math.round(((run.done ? Date.now() : Date.now()) - run.started) / 1000);
        const head = run.done ? (run.r?.ok ? T.green('✓ answered') : T.red('✗ failed')) : `${T.accent(spin(a))} ${T.muted(`working ${secs}s`)}`;
        const body = run.done
          ? (run.r?.ok ? renderMarkdown(T, run.r.output, cw - 6) : [T.red(run.r?.error || 'failed')])
          : steps.slice(-(ph - 4)).map((s) => (s.startsWith('$') ? T.yellow(s) : s.startsWith('›') ? T.muted(s) : s));
        const scroll = Math.max(0, Math.min(this.scroll || 0, Math.max(0, body.length - (ph - 2))));
        return box(T, { title: vend(T, run.agent.id, T.bold(run.agent.label)), right: head, lines: body.slice(scroll, scroll + ph - 2), width: cw, height: ph, active: !run.done });
      });
      if (cols === 1) return panels.flat();
      const out = [];
      for (let i = 0; i < H; i++) out.push(panels.map((p) => pad(p[i] || '', cw)).join(' '));
      return out;
    },
  };
}

// ---------------------------------------------------------------- 5. settings

export function settingsScreen(app) {
  const all = (app.data.agents() || []).filter((a) => a.installed);
  const st = { row: 0, cfg: loadConfig() || { agents: all.map((a) => a.id) }, models: null };
  modelsByAgent(all.map((a) => a.id)).then((m) => { st.models = m; app.paint(); }).catch(() => { st.models = {}; });
  const rows = () => [{ kind: 'look' }, { kind: 'skills' }, ...all.map((a) => ({ kind: 'agent', a })), { kind: 'lead' }, { kind: 'model' }, { kind: 'anim' }, { kind: 'check' }];
  const save = (a, patch, msg) => { st.cfg = { ...st.cfg, ...patch }; saveConfig(patch); a.say(a.T.green(`✓ ${msg}`)); };
  return {
    title: 'Settings',
    live: true,
    keys: () => [['↑↓', 'move'], ['space', 'toggle'], ['←→', 'change'], ['enter', 'open'], ['esc', 'back']],
    onKey(key, a) {
      const list = rows();
      const r = list[st.row];
      const lr = key === '\u001b[D' ? -1 : key === '\u001b[C' ? 1 : 0;
      if (key === '\u001b[A' || key === 'k') st.row = (st.row - 1 + list.length) % list.length;
      else if (key === '\u001b[B' || key === 'j') st.row = (st.row + 1) % list.length;
      else if (r.kind === 'agent' && (key === ' ' || key === '\r')) {
        const set = new Set(st.cfg.agents || []);
        if (set.has(r.a.id)) set.delete(r.a.id); else set.add(r.a.id);
        save(a, { agents: all.filter((x) => set.has(x.id)).map((x) => x.id) }, 'default agents saved');
      } else if (r.kind === 'lead' && (lr || key === ' ')) {
        const ids = all.map((x) => x.id);
        const agent = cycle(ids, st.cfg.lead?.agent || ids[0], lr || 1);
        save(a, { lead: { agent, model: modelChoices(st.models, agent)[0] } }, 'default lead saved');
      } else if (r.kind === 'model' && (lr || key === ' ')) {
        const agent = st.cfg.lead?.agent || all[0]?.id;
        save(a, { lead: { agent, model: cycle(modelChoices(st.models, agent), st.cfg.lead?.model ?? null, lr || 1) } }, 'default model saved');
      } else if (r.kind === 'anim' && (key === ' ' || key === '\r' || lr)) save(a, { animation: st.cfg.animation === false }, `intro animation ${st.cfg.animation === false ? 'on' : 'off'}`);
      else if (r.kind === 'check' && key === '\r') a.suspend(() => a.commands.onboard?.({ _: [] }, a.cwd));
      else if (r.kind === 'look' && (key === '\r' || key === ' ')) a.push(lookScreen(a));
      else if (r.kind === 'skills' && (key === '\r' || key === ' ')) a.push(skillsScreen(a, { defaults: true }));
      else if (key === '\u001b') return false;
      return true;
    },
    render(a, W, H) {
      const T = a.T;
      const list = rows();
      const lines = [T.muted('Your defaults, saved as you change them.'), ''];
      const idx = [];
      for (const r of list) {
        if (r.kind === 'look') lines.push(T.bold('Look and skills'));
        if (r.kind === 'agent' && r.a === all[0]) lines.push('', T.bold('Agents headagent uses by default'));
        if (r.kind === 'lead') lines.push('', T.bold('Default lead'));
        if (r.kind === 'anim') lines.push('', T.bold('Other'));
        idx.push(lines.length);
        const on = list[st.row] === r;
        if (r.kind === 'look') { const lk = currentLook(); lines.push(`${T.accent('▸')} ${pad(T.bold('Look'), 16)} ${T.muted(`${THEMES[lk.theme].label} · ${LINES[lk.lines].label.toLowerCase()} lines`)}  ${T.faint('enter')}`); }
        if (r.kind === 'skills') { const n = (loadConfig()?.skills || []).length; lines.push(`${T.accent('▸')} ${pad(T.bold('Default skills'), 16)} ${T.muted(n ? `${n} picked` : 'none')}  ${T.faint('enter')}`); }
        if (r.kind === 'agent') lines.push(`${(st.cfg.agents || []).includes(r.a.id) ? T.green('◉') : T.faint('○')} ${pad(vend(T, r.a.id, T.bold(r.a.label)), 16)} ${statusOf(a, r.a.id)}`);
        if (r.kind === 'lead') { const id = st.cfg.lead?.agent || all[0]?.id; lines.push(`${T.accent('▸')} ${pad('agent', 8)} ${chooser(T, all.find((x) => x.id === id)?.label || id, on)}`); }
        if (r.kind === 'model') lines.push(`${T.accent('▸')} ${pad('model', 8)} ${chooser(T, st.models ? modelLabel(st.cfg.lead?.model ?? null) : `${spin(a)} models…`, on)}`);
        if (r.kind === 'anim') lines.push(`${st.cfg.animation === false ? T.faint('○') : T.green('◉')} ${T.bold('Intro animation')} ${T.muted('when headagent starts')}`);
        if (r.kind === 'check') lines.push(`${T.accent('↻')} ${T.bold('Check which agents are ready again')} ${T.muted('and connect them over MCP')}`);
      }
      return box(T, { title: T.bold('Settings'), lines, width: W, height: H, active: true, selectRow: idx[st.row] });
    },
  };
}

// ---------------------------------------------------------------- 6. one text field

/** A small screen with one text field; onSubmit(value, app) runs on Enter. */
export function inputScreen({ title, prompt, placeholder = '', onSubmit, lines = 4 }) {
  const st = { f: { value: '', cursor: 0 } };
  return {
    title,
    typing: true,
    keys: () => [['enter', 'save'], ['esc', 'back']],
    onKey(key, a) {
      const r = editText(st.f, key, { width: st.width });
      if (r.cancel) return false;
      if (r.submit) { if (st.f.value.trim()) onSubmit(st.f.value.trim(), a); return true; }
      st.f = r.f;
      return true;
    },
    render(a, W, H) {
      const T = a.T;
      return box(T, { title: T.bold(title), lines: [...para(T, prompt, W - 4), '', ...box(T, { width: W - 4, active: true, lines: fieldLines(T, st.f, (st.width = W - 8), { placeholder, maxLines: lines }) })], width: W, height: H, active: true });
    },
  };
}

// ---------------------------------------------------------------- 7. a relay

const RELAY_ROLES = ['plan', 'implement', 'review', 'test', 'docs'];
const ROLE_TEXT = { plan: 'writes a plan, edits nothing', implement: 'builds it, runs the tests', review: 'reviews the diff: APPROVE or CHANGES', test: 'writes and runs tests', docs: 'updates the docs' };

/** plan → build → review (or any chain): each agent gets the goal and everything said before it. */
export function relayScreen(app) {
  const agents = (app.data.agents() || []).filter((a) => a.installed && a.id !== 'gemini');
  let chain = [];
  try { chain = defaultChain(app.cwd).map((s) => ({ ...s })); } catch { /* no agents */ }
  const st = { focus: 'goal', row: 0, goal: { value: '', cursor: 0 }, rounds: 1, models: null, steps: null, res: null };
  modelsByAgent(agents.map((a) => a.id)).then((m) => { st.models = m; app.paint(); }).catch(() => { st.models = {}; });
  const start = (a) => {
    const goal = st.goal.value.trim();
    if (!goal) { st.focus = 'goal'; return a.say(a.T.yellow('Type the goal first.')); }
    if (!chain.length) return a.say(a.T.yellow('Add an agent to the chain (a).'));
    st.steps = []; st.res = null;
    relay(a.cwd, {
      goal, chain, rounds: st.rounds, from: 'human',
      onStep: (e) => { if (e.phase === 'start') st.steps[e.index] = { agent: e.agent, role: e.role, raw: '', started: Date.now() }; else Object.assign(st.steps[e.index], { done: true, ok: e.ok, output: e.output, error: e.error, verdict: e.verdict }); a.paint(); },
      onOutput: (i, c) => { if (st.steps[i]) st.steps[i].raw += c; },
    }).then((r) => { st.res = r; }, (e) => { st.res = { status: 'failed', error: e.message }; }).finally(() => a.paint());
    a.push(relayRunScreen(st, goal));
  };
  return {
    title: 'Relay',
    live: true,
    get typing() { return st.focus === 'goal'; },
    keys: () => (st.focus === 'goal' ? [['enter', 'run'], ['tab', 'the chain'], ['esc', 'back']]
      : [['↑↓', 'move'], ['←→', 'agent'], ['r', 'role'], ['m', 'model'], ['a', 'add'], ['x', 'remove'], ['+/-', 'fix rounds'], ['tab', 'goal'], ['enter', 'run'], ['esc', 'back']]),
    onKey(key, a) {
      if (key === '\t') { st.focus = st.focus === 'goal' ? 'chain' : 'goal'; return true; }
      if (st.focus === 'goal') {
        if (key === '\r') { start(a); return true; }
        if (key === '\u001b') return false;
        st.goal = editText(st.goal, key).f;
        return true;
      }
      const s = chain[st.row];
      const ids = agents.map((x) => x.id);
      if (key === '\u001b[A' || key === 'k') st.row = Math.max(0, st.row - 1);
      else if (key === '\u001b[B' || key === 'j') st.row = Math.min(chain.length - 1, st.row + 1);
      else if (s && (key === '\u001b[D' || key === '\u001b[C')) { s.agent = cycle(ids, s.agent, key === '\u001b[C' ? 1 : -1); s.model = undefined; }
      else if (s && key === 'r') s.role = cycle(RELAY_ROLES, s.role, 1);
      else if (s && key === 'm') s.model = cycle(modelChoices(st.models, s.agent), s.model ?? null, 1) || undefined;
      else if (key === 'a') { chain.splice(st.row + 1, 0, { agent: s?.agent || ids[0], role: 'review' }); st.row = Math.min(chain.length - 1, st.row + 1); }
      else if (key === 'x' && s) { chain.splice(st.row, 1); st.row = Math.max(0, Math.min(st.row, chain.length - 1)); }
      else if (key === '+' || key === '=') st.rounds = Math.min(3, st.rounds + 1);
      else if (key === '-') st.rounds = Math.max(0, st.rounds - 1);
      else if (key === '\r') start(a);
      else if (key === '\u001b') return false;
      return true;
    },
    render(a, W, H) {
      const T = a.T;
      const w = W - 4;
      const lines = [
        ...para(T, 'A chain of agents on one goal: each one gets the goal and everything the ones before it said. If the last step is a review that asks for changes, the builder fixes and the reviewer looks again.', w),
        '',
        T.bold('The goal'),
        ...box(T, { width: w, active: st.focus === 'goal', lines: fieldLines(T, st.goal, w - 4, { placeholder: 'e.g. Add retry with backoff to the HTTP client', focused: st.focus === 'goal', maxLines: 3 }) }),
        '',
        `${T.bold('The chain')}  ${T.faint(`fix rounds after a review: ${st.rounds} (+/-)`)}`,
      ];
      const first = lines.length;
      chain.forEach((s, i) => {
        const ag = agents.find((x) => x.id === s.agent);
        const on = st.focus === 'chain' && i === st.row;
        lines.push(`${T.faint(`${i + 1}.`)} ${pad(on ? chooser(T, ag?.label || s.agent, true) : vend(T, s.agent, T.bold(ag?.label || s.agent)), 22)} ${pad(T.cyan(s.role), 10)} ${pad(T.muted(modelLabel(s.model)), 26)} ${T.faint(ROLE_TEXT[s.role] || '')}`);
        if (i < chain.length - 1) lines.push(`   ${T.faint('↓')}`);
      });
      if (!chain.length) lines.push(T.faint('Empty: press tab, then a to add an agent.'));
      const rowOf = (i) => first + i * 2;
      return box(T, { title: T.bold('Relay'), right: T.muted('plan → build → review'), lines, width: W, height: H, active: true, selectRow: st.focus === 'chain' && chain.length ? rowOf(st.row) : -1 });
    },
  };
}

function relayRunScreen(st, goal) {
  return {
    title: 'Relay run',
    live: true,
    keys: () => [['↑↓', 'scroll'], ['esc', 'back'], ['q', 'quit']],
    onKey(key) {
      if (key === '\u001b[A' || key === 'k') { this.scroll = (this.scroll || 0) + 3; return true; }
      if (key === '\u001b[B' || key === 'j') { this.scroll = Math.max(0, (this.scroll || 0) - 3); return true; }
      return false;
    },
    render(a, W, H) {
      const T = a.T;
      const w = W - 4;
      const body = [T.bold(cut(goal, w)), ''];
      st.steps.forEach((s, i) => {
        const head = s.done ? (s.ok ? T.green('✓') : T.red('✗')) : T.accent(spin(a));
        const verdict = s.verdict ? `  ${s.verdict === 'APPROVE' ? T.green('APPROVE') : T.yellow('CHANGES')}` : '';
        body.push(`${head} ${T.faint(`${i + 1}.`)} ${vend(T, s.agent, T.bold(s.agent))} ${T.cyan(s.role)}${s.done ? '' : T.muted(` ${Math.round((Date.now() - s.started) / 1000)}s`)}${verdict}`);
        if (s.done) body.push(...renderMarkdown(T, s.ok ? s.output : s.error || 'failed', w - 4).slice(0, s === st.steps.at(-1) ? 60 : 8).map((l) => `    ${l}`));
        else body.push(...activityOf(s.agent, s.raw).slice(-8).map((l) => `    ${l.startsWith('$') ? T.yellow(l) : T.muted(l)}`));
        body.push('');
      });
      if (st.res) body.push(`${runPillOf(T, st.res.status)} ${st.res.error ? T.red(st.res.error) : T.muted(st.res.report ? `report: ${st.res.report.replace(`${a.cwd}/`, '')}` : '')}`);
      const room = H - 2;
      const scroll = Math.min(this.scroll || 0, Math.max(0, body.length - room));
      const end = body.length - scroll;
      return box(T, { title: T.bold('Relay'), right: st.res ? T.muted('done') : `${T.accent(spin(a))} ${T.muted('working')}`, lines: body.slice(Math.max(0, end - room), end), width: W, height: H, active: true });
    },
  };
}

// ---------------------------------------------------------------- 8. your look

/**
 * Pick a color theme and a line style. The whole app changes as you move, so you see the real
 * thing; enter keeps it (saved to your config), esc puts the old one back.
 */
export function lookScreen(app, { first = false, onDone = null } = {}) {
  const before = currentLook();
  const themes = Object.keys(THEMES);
  const lines = Object.keys(LINES);
  const st = { section: 'theme', look: { ...before } };
  const use = (a, look) => { st.look = applyLook(look); a.T = theme(a.T.depth ? true : false); };
  const done = (a, keep) => {
    if (keep) { saveConfig({ look: st.look }); a.say(a.T.green(`✓ ${THEMES[st.look.theme].label}, ${LINES[st.look.lines].label.toLowerCase()} lines`)); }
    else use(a, before);
    if (onDone) onDone(a, keep); else a.pop();
  };
  return {
    title: first ? 'Your look' : 'Look',
    live: true,
    keys: () => [['↑↓', st.section === 'theme' ? 'theme' : 'lines'], ['tab', st.section === 'theme' ? 'line style' : 'color theme'], ['enter', first ? 'keep it, next' : 'keep it'], ['esc', first ? 'skip' : 'cancel']],
    onKey(key, a) {
      if (key === '\t' || key === '\u001b[C' || key === '\u001b[D') { st.section = st.section === 'theme' ? 'lines' : 'theme'; return true; }
      const list = st.section === 'theme' ? themes : lines;
      const cur = st.look[st.section];
      if (key === '\u001b[A' || key === 'k') use(a, { ...st.look, [st.section]: list[(list.indexOf(cur) - 1 + list.length) % list.length] });
      else if (key === '\u001b[B' || key === 'j') use(a, { ...st.look, [st.section]: list[(list.indexOf(cur) + 1) % list.length] });
      else if (/^[1-9]$/.test(key) && list[Number(key) - 1]) use(a, { ...st.look, [st.section]: list[Number(key) - 1] });
      else if (key === '\r') done(a, true);
      else if (key === '\u001b') done(a, false);
      return true;
    },
    render(a, W, H) {
      const T = a.T;
      const LW = W >= 100 ? Math.min(46, Math.floor(W * 0.4)) : W;
      const swatch = (th) => {
        const c = THEMES[th];
        const glow = Array.isArray(c.active) ? [0, 0.25, 0.5, 0.75, 1].map((t) => T.fg(mix(c.active[0], c.active[1], t))('█')).join('') : T.fg(c.active)('█████');
        return `${T.fg(BRAND)('●')} ${glow} ${T.fg(c.accent)('▲')}`;
      };
      const left = [
        ...para(T, first ? 'Make it yours. The logo keeps its orange; the panels, the borders and the highlights are up to you. Everything here changes as you move.' : 'The whole app changes as you move. The logo keeps its orange.', LW - 4),
        '',
        `${st.section === 'theme' ? T.accent('❯') : ' '} ${T.bold('Color theme')}`,
      ];
      const tRow = left.length;
      themes.forEach((th, i) => {
        const on = st.look.theme === th;
        left.push(`  ${on ? T.accent('◉') : T.faint('○')} ${T.faint(`${i + 1}`)} ${pad(on ? T.bold(THEMES[th].label) : THEMES[th].label, 10)} ${swatch(th)}`);
      });
      left.push('', `${st.section === 'lines' ? T.accent('❯') : ' '} ${T.bold('Lines')}`);
      const lRow = left.length;
      lines.forEach((ln, i) => {
        const on = st.look.lines === ln;
        const L = LINES[ln];
        left.push(`  ${on ? T.accent('◉') : T.faint('○')} ${T.faint(`${i + 1}`)} ${pad(on ? T.bold(L.label) : L.label, 14)} ${T.muted(`${L.tl}${L.h}${L.h}${L.tr} ${L.v}  ${L.v}`)}`);
      });
      left.push('', ...para(T, THEMES[st.look.theme].note, LW - 4));
      const selectRow = st.section === 'theme' ? tRow + themes.indexOf(st.look.theme) : lRow + lines.indexOf(st.look.lines);
      const leftBox = box(T, { title: T.bold(first ? 'Your look' : 'Look'), right: T.muted(first ? 'step 2 of 3' : ''), lines: left, width: LW, height: H, active: true, selectRow });
      if (W < 100) return leftBox;
      // A preview: an idle panel, a pick, pills, the agents' colors and a key bar.
      const pw = W - LW - 1;
      const iw = pw - 4; // the sample panels sit inside the preview panel
      const sample = [
        ...box(T, { title: `${T.bold('Organization')}`, right: T.muted('2 vendors'), width: iw, active: false, lines: [
          `${T.accent('★')} lead     ${T.vendor('claude', 'Claude Code')} ${T.muted('· claude-fable-5-2')}  ${T.yellow('◇ supervising')}`,
          `${T.faint('├─')} backend ${T.vendor('codex', 'Codex CLI')}   ${T.accent('⠙')} ${T.muted('working 0:42')}`,
          `${T.faint('└─')} ui      ${T.vendor('opencode', 'OpenCode')}    ${T.green('✓ done')}`,
        ] }),
        ...box(T, { title: `${T.bold('Result')}`, right: T.muted('the panel you are in'), width: iw, active: true, selectRow: 2, lines: [
          `${T.pill('APPROVED', PALETTE.green)} ${T.muted('3/3 tasks done · $0.41')}   ${T.pill('RUNNING')}`,
          '',
          `${T.accent(T.bold('2'))}  ${T.bold('Continue')}`,
          `${T.accent(T.bold('3'))}  ${T.bold('Talk to the team')} ${T.muted('3 agents')}`,
          `${T.accent(T.bold('5'))}  ${T.bold('See the changes')} ${T.muted('4 file(s)')}`,
          '',
          `${T.green('+ export function pad(text, width) {')}`,
          `${T.red('- // TODO')}`,
        ] }),
        keyBar(T, [['↑↓', 'move'], ['enter', 'open'], ['esc', 'back']], T.muted('the key bar'), iw),
      ];
      return columns(leftBox, box(T, { title: T.bold('Preview'), width: pw, height: H, lines: ['', ...sample] }), LW);
    },
  };
}

// ---------------------------------------------------------------- 9. skills

const SOURCE_LABEL = { project: 'on here', headagent: 'headagent' };

/**
 * Skills for this project: what is on, headagent's library, and the ones you already have; space
 * turns one on or off here, a adds more from a folder or a git repo. With defaults: true (first run,
 * or Settings) you pick the skills to suggest for every new project instead.
 */
export function skillsScreen(app, { defaults = false, first = false, onDone = null } = {}) {
  const cfg0 = loadConfig() || {};
  const st = { row: 0, scroll: 0, list: [], extra: [], cfg: new Set(cfg0.skills || []), cfgFor: { ...(cfg0.skillsFor || {}) }, view: null, who: null };
  // The agents a skill can be for: the ones on this machine, your saved team first.
  const installed = (app.data.agents?.() || []).filter((x) => x.installed);
  const agents = [...installed.filter((x) => cfg0.agents?.includes(x.id)), ...installed.filter((x) => !cfg0.agents?.includes(x.id))];
  const labelOf = (id) => agents.find((x) => x.id === id)?.label || id;
  const forOf = (s) => ((defaults ? st.cfgFor : skillTargets(app.cwd))[s.name] || null);
  const refresh = () => {
    const proj = new Set(projectSkills(app.cwd).map((s) => s.name));
    const seen = new Set();
    const all = [...(defaults ? [] : projectSkills(app.cwd)), ...librarySkills(), ...personalSkills(), ...st.extra];
    st.list = all.filter((s) => (seen.has(s.name) ? false : seen.add(s.name))).map((s) => ({ ...s, on: defaults ? st.cfg.has(s.name) : proj.has(s.name) }));
    st.row = Math.min(st.row, Math.max(0, st.list.length - 1));
  };
  // Who uses it: row 0 is every agent, then one row per agent (pick any number of them).
  const askWho = (s) => {
    if (agents.length < 2) return;
    const cur = forOf(s);
    st.who = { name: s.name, row: 0, sel: new Set(cur || []) };
  };
  const saveWho = (a) => {
    const w = st.who;
    const list = w.sel.size && w.sel.size < agents.length ? agents.map((x) => x.id).filter((id) => w.sel.has(id)) : null;
    st.who = null;
    if (defaults) {
      if (list) st.cfgFor[w.name] = list; else delete st.cfgFor[w.name];
      saveConfig({ skillsFor: st.cfgFor });
    } else {
      try { setSkillFor(a.cwd, w.name, list); resync(a); } catch (e) { return a.say(a.T.red(e.message)); }
    }
    a.say(a.T.green(`✓ ${w.name} is for ${list ? list.map(labelOf).join(', ') : 'every agent'}`));
  };
  refresh();
  const resync = (a) => { try { syncBundle(a.cwd); a.data.bundle?.reset?.(); } catch { /* no .headagent/ yet: the skills are still where the agents look */ } };
  const toggle = (a, s) => {
    const keepPick = () => { st.row = Math.max(0, st.list.findIndex((x) => x.name === s.name)); };
    if (defaults) {
      if (st.cfg.has(s.name)) { st.cfg.delete(s.name); delete st.cfgFor[s.name]; } else st.cfg.add(s.name);
      saveConfig({ skills: [...st.cfg], skillsFor: st.cfgFor });
      refresh(); keepPick();
      if (st.cfg.has(s.name)) askWho(s);
      return;
    }
    let turnedOn = false;
    try {
      if (s.on) { const r = disableSkill(a.cwd, s.name); a.say(r.kept.length ? a.T.yellow(`${s.name} off; left ${r.kept.join(', ')} (edited by hand)`) : a.T.green(`✓ ${s.name} is off here`)); }
      else { const r = enableSkill(a.cwd, s); turnedOn = true; a.say(r.skipped.length ? a.T.yellow(`${s.name} on; ${r.skipped.join(', ')} already exists and was left alone`) : a.T.green(`✓ ${s.name} is on: ${r.written.join(', ')}`)); }
      resync(a);
    } catch (e) { a.say(a.T.red(e.message)); }
    refresh(); keepPick(); // the pick follows the skill as it moves between groups
    if (turnedOn) askWho(st.list[st.row]); // and then: which agents use it?
  };
  const addFrom = (a) => a.push(inputScreen({
    title: 'Add skills',
    prompt: 'A folder with a SKILL.md (or with skill folders inside it), or a git repository: a URL, or owner/repo on GitHub. Nothing runs: headagent only copies the files, so read a skill before you turn it on.',
    placeholder: 'e.g. ~/my-skills   or   someone/their-skills',
    onSubmit: (where, x) => {
      x.say(x.T.muted('looking…'));
      setTimeout(() => {
        try {
          const { skills, cleanup } = skillsFrom(where);
          if (!skills.length) { cleanup(); return x.say(x.T.yellow('No SKILL.md found there.')); }
          // Keep a copy, so they can be turned on after the temporary clone is gone.
          const keep = mkdtempSync(join(tmpdir(), 'headagent-found-'));
          for (const s of skills) cpSync(s.dir, join(keep, s.name), { recursive: true, filter: (p) => !p.endsWith('/.git') });
          cleanup();
          const found = skills.map((s) => ({ ...s, dir: join(keep, s.name), source: where }));
          st.extra = [...found, ...st.extra.filter((e) => !found.some((f) => f.name === e.name))];
          refresh();
          st.row = Math.max(0, st.list.findIndex((s) => s.name === found[0].name));
          x.pop();
          x.say(x.T.green(`found ${skills.length} skill(s): ${skills.map((s) => s.name).join(', ')}. Read one, then space turns it on.`));
        } catch (e) { x.say(x.T.red(e.message)); }
      }, 10);
    },
  }));
  const groupOf = (s) => (s.on && !defaults ? 'On in this project' : s.source === 'headagent' ? 'headagent\'s library' : st.extra.some((e) => e.name === s.name) ? 'Just added' : 'Yours');
  return {
    title: defaults ? (first ? 'Your skills' : 'Default skills') : 'Skills',
    live: false,
    keys: () => (st.who ? [['↑↓', 'move'], ['space', 'pick'], ['enter', 'done'], ['esc', 'every agent']]
      : st.view ? [['↑↓', 'scroll'], ['space', st.list[st.row]?.on ? 'turn off' : 'turn on'], ['esc', 'back']]
        : [['↑↓', 'move'], ['space', 'on/off'], ...(st.list[st.row]?.on && agents.length > 1 ? [['f', 'for which agents']] : []), ['enter', 'read it'], ['a', 'add from a folder or git'], ...(defaults ? [] : [['d', 'add my defaults']]), ['esc', first ? 'next' : 'back']]),
    onKey(key, a) {
      const s = st.list[st.row];
      if (st.who) {
        const w = st.who; const n = agents.length + 1;
        if (key === '\u001b[A' || key === 'k') w.row = (w.row - 1 + n) % n;
        else if (key === '\u001b[B' || key === 'j') w.row = (w.row + 1) % n;
        else if (key === ' ' || key === '\u001b[C' || key === '\u001b[D') {
          if (w.row === 0) w.sel.clear();
          else { const id = agents[w.row - 1].id; if (w.sel.has(id)) w.sel.delete(id); else w.sel.add(id); }
        } else if (key === '\r') saveWho(a);
        else if (key === '\u001b') { w.sel.clear(); saveWho(a); }
        return true;
      }
      if (st.view) {
        if (key === '\u001b' || key === '\r' || key === 'q') st.view = null;
        else if (key === '\u001b[A' || key === 'k') st.scroll = Math.max(0, st.scroll - 1);
        else if (key === '\u001b[B' || key === 'j') st.scroll++;
        else if (key === ' ' && s) { toggle(a, s); }
        return true;
      }
      if (key === '\u001b[A' || key === 'k') st.row = (st.row - 1 + st.list.length) % Math.max(1, st.list.length);
      else if (key === '\u001b[B' || key === 'j') st.row = (st.row + 1) % Math.max(1, st.list.length);
      else if (key === ' ' && s) toggle(a, s);
      else if ((key === 'f' || key === '\u001b[C') && s?.on) askWho(s);
      else if (key === '\r' && s) { st.view = s; st.scroll = 0; }
      else if (key === 'a') addFrom(a);
      else if (key === 'd' && !defaults) {
        const want = st.list.filter((x) => st.cfg.has(x.name) && !x.on);
        if (!want.length) return a.say(a.T.muted(st.cfg.size ? 'Your default skills are already on.' : 'No default skills yet: pick them in Settings → Default skills.')), true;
        for (const x of want) { try { enableSkill(a.cwd, x, { agents: st.cfgFor[x.name] || null }); } catch { /* skip */ } }
        resync(a); refresh();
        a.say(a.T.green(`✓ turned on ${want.map((x) => x.name).join(', ')}`));
      } else if (key === '\u001b') { if (onDone) onDone(a); else a.pop(); }
      return true;
    },
    render(a, W, H) {
      const T = a.T;
      const LW = W >= 100 ? Math.min(60, Math.floor(W * 0.5)) : W;
      const on = st.list.filter((s) => s.on).length;
      const intro = defaults
        ? (first ? 'Skills teach an agent one kind of job: a review checklist, test-first, a debugging routine. Pick the ones you want suggested in every project. You can skip this; nothing is used unless you turn it on.' : 'The skills suggested for every new project (press d in a project\'s Skills to add them).')
        : 'Skills teach the agents in this project one kind of job. On means: copied where its agents look (.claude/skills for Claude Code, .agents/skills for Codex, OpenCode and the rest), listed in the agent files, and the lead tells the members it is for to follow it.';
      const lines = [...para(T, intro, LW - 4), ''];
      const rowAt = [];
      let group = null;
      st.list.forEach((s, i) => {
        const g = groupOf(s);
        if (g !== group) { if (group) lines.push(''); lines.push(T.bold(g)); group = g; }
        rowAt[i] = lines.length;
        const src = s.source === 'headagent' || s.source === 'project' ? '' : T.faint(` ${s.source}`);
        const who = s.on && agents.length > 1 ? forOf(s) : null;
        const chip = who ? ` ${who.map((id) => vend(T, id, '●')).join('')}` : '';
        const chipW = who ? who.length + 1 : 0;
        lines.push(`${s.on ? T.green('◉') : T.faint('○')} ${pad(s.on ? T.bold(s.name) : s.name, 22)}${chip} ${T.muted(cut(s.description, Math.max(10, LW - 32 - chipW)))}${src}`);
      });
      if (!st.list.length) lines.push(T.faint('No skills found. Press a to add some.'));
      // Keep the pick in view.
      const room = H - 2;
      const pickLine = rowAt[st.row] ?? 0;
      const start = lines.length > room ? Math.max(0, Math.min(pickLine - Math.floor(room / 2), lines.length - room)) : 0;
      const leftBox = box(T, { title: T.bold(defaults ? (first ? 'Your skills' : 'Default skills') : 'Skills'), right: T.muted(first ? 'step 3 of 3' : `${on} on`), lines: lines.slice(start, start + room), width: LW, height: H, active: !st.view, selectRow: pickLine - start });
      const s = st.view || st.list[st.row];
      if (st.who) {
        const w = st.who;
        const PW = W >= 100 ? W - LW - 1 : W;
        const every = !w.sel.size || w.sel.size === agents.length;
        const wl = [
          ...para(T, `Which agents should use ${w.name}? Pick any of them. Members on other agents won't be pointed at it, and it is copied only where these agents look.`, PW - 4),
          '',
          `${every ? T.accent('◉') : T.faint('○')} ${T.bold('Every agent')}  ${T.faint('recommended')}`,
          '',
          ...agents.map((ag) => `${w.sel.has(ag.id) ? T.green('☑') : T.faint('☐')} ${pad(vend(T, ag.id, T.bold(ag.label)), 18)} ${T.faint(ag.id === 'claude' ? '.claude/skills' : '.agents/skills')}`),
          '',
          T.faint(every ? 'Every agent on this machine uses it.' : `Only ${agents.filter((x) => w.sel.has(x.id)).map((x) => x.label).join(', ')}.`),
        ];
        const pickRow = w.row === 0 ? wl.indexOf(wl.find((l) => l.includes('Every agent'))) : wl.length - agents.length - 2 + (w.row - 1);
        const whoBox = box(T, { title: T.bold(`Who uses ${w.name}?`), right: T.muted(every ? 'every agent' : `${w.sel.size} of ${agents.length}`), lines: wl, width: PW, height: H, active: true, selectRow: pickRow });
        if (W < 100) return whoBox;
        return columns(box(T, { title: T.bold(defaults ? (first ? 'Your skills' : 'Default skills') : 'Skills'), right: T.muted(first ? 'step 3 of 3' : `${on} on`), lines: lines.slice(start, start + room), width: LW, height: H, selectRow: pickLine - start }), whoBox, LW);
      }
      const body = s ? renderMarkdown(T, skillText(s).replace(/^---[\s\S]*?---\n/, ''), (W >= 100 ? W - LW - 1 : W) - 4) : [];
      const who = s?.on && agents.length > 1 ? forOf(s) : null;
      const forLine = s?.on && agents.length > 1 ? [`${T.muted('for')} ${who ? who.map((id) => vend(T, id, labelOf(id))).join(T.faint(', ')) : T.muted('every agent')}  ${T.faint('f to change')}`] : [];
      const head = s ? [`${s.on ? T.green('◉ on') : T.faint('○ off')}  ${T.muted(s.source === 'headagent' ? 'from headagent\'s library' : s.source === 'project' ? 'in .headagent/skills' : `from ${s.source}`)}${s.files > 1 ? T.muted(` · ${s.files} files`) : ''}`, ...forLine, ''] : [];
      if (st.view) {
        const room2 = H - 2 - head.length;
        st.scroll = Math.min(st.scroll, Math.max(0, body.length - room2));
        return box(T, { title: T.bold(s.name), right: T.muted(`${st.scroll + 1}–${Math.min(body.length, st.scroll + room2)} of ${body.length}`), lines: [...head, ...body.slice(st.scroll, st.scroll + room2)], width: W, height: H, active: true });
      }
      if (W < 100) return leftBox;
      return columns(leftBox, box(T, { title: s ? T.bold(s.name) : '', lines: [...head, ...body], width: W - LW - 1, height: H }), LW);
    },
  };
}
