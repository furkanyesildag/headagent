// Teams: a lead agent (any vendor, any model) plans the work, assigns tasks to its members
// (other vendors / models, or sub-teams with their own lead), the members run in parallel
// waves over the shared bus, and the lead reviews the result and sends follow-ups.
//
//   lead  claude@claude-fable-5-2
//   ├─ backend  codex@gpt-5.5            (write)
//   ├─ tests    gemini@gemini-3-pro      (write)
//   └─ review   claude@claude-sonnet-5-6 (read)
//
// Every assignment, status change and result goes through .headagent/bus/ (so `headagent top`,
// `headagent log -f` and every agent's MCP tools see it), and the live org chart is kept in
// the bus state as a "run" record.

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { appendMemory, bundlePath, ensureIgnored, parseMemory } from './bundle.js';
import { conversationIds, conversationRecap, conversationRel, readConversation, writeConversation } from './conversation.js';
import { claimTask, completeTask, createTask, inbox, logOffset, readLogFrom, readState, releaseFiles, send, updateRun } from './bus.js';
import { manifestOf, verdictOf } from './orchestrate.js';
import { HARD_TIMEOUT_MS, IDLE_TIMEOUT_MS, MODES, RUNNERS, SHELL_HINT, delegatePrompt, getRunner, installedAgents, runSteerable, steerMarker, stoppedAtRefusal } from './runners.js';
import { readText, slugify, truncate, writeText } from './util/fs.js';
import { canMake, changeSize, criticPrompt, defaultCritic, fixPrompt, isSmall, makerPrompt } from './solo.js';
import { isBuildFailure, removeGateBuild, xcodeGate } from './xcode.js';
import { applyPatch, createWorktree, diffStat, rebaseSnapshot, diffSince, isGitRepo, removeWorktree, snapshotCommit, worktreePatch } from './worktree.js';
import { parseAgentSpec } from './spec.js';
import { claudePluginSkills, skillsIndex } from './skills.js';
import { modeFor, normAccess, pendingAsks } from './approvals.js';
import { spawn } from 'node:child_process';

/** Can this member take read (research / review) tasks? Goose, say, runs only in write mode. */
const canRead = (m) => !RUNNERS[m.agent]?.modes || RUNNERS[m.agent].modes.includes('check');

export { parseAgentSpec };

// ------------------------------------------------------------------ team definitions

const READ_ROLES = /\b(review|reviewer|audit|research|plan|planner|architect|analy[sz]e|explore|qa)\b/i;
const MAX_NEST = 3;

/**
 * Normalize a team definition into a tree of nodes with unique names.
 * Accepts { lead: spec|node, members: [spec|node] } where a member may itself have `members` (a sub-team).
 * { solo: true, lead: spec|node } is one maker (see solo.js): no members, and the auditor is its critic.
 * With members added, it is a team like any other.
 */
export function normalizeTeam(def) {
  const used = new Set();
  const uniq = (base) => {
    let n = slugify(base || 'agent', 24);
    for (let i = 2; used.has(n); i++) n = `${slugify(base, 21)}-${i}`;
    used.add(n);
    return n;
  };
  const toNode = (x) => (typeof x === 'string' ? parseAgentSpec(x) : { ...x });
  const build = (raw, depth, isLead) => {
    const n = toNode(raw);
    if (!n.agent) throw new Error(`Team member without an agent: ${JSON.stringify(raw)}`);
    if (depth > MAX_NEST) throw new Error(`Teams can nest at most ${MAX_NEST} levels.`);
    // A member may have several models: the first is its default, and the lead picks one per task.
    const models = [...new Set([n.model, ...(Array.isArray(n.models) ? n.models : [])].filter(Boolean).map(String))];
    const node = {
      name: uniq(n.name || (isLead && depth === 0 ? 'lead' : n.role && !/\s/.test(n.role) ? n.role : n.agent)),
      agent: n.agent,
      model: models[0] || undefined,
      ...(models.length > 1 ? { models } : {}),
      ...(n.effort ? { effort: String(n.effort) } : {}),
      // How many of its tasks a member may work on at once (each one a separate run of its CLI).
      ...(Number(n.parallel) > 1 ? { parallel: Math.min(8, Math.floor(Number(n.parallel))) } : {}),
      role: n.role || (isLead ? 'lead' : undefined),
      mode: n.mode || (n.role && READ_ROLES.test(n.role) ? 'read' : 'write'),
      members: [],
    };
    if (!MODES[node.mode]) throw new Error(`Unknown mode "${node.mode}" for ${node.name}.`);
    node.members = (n.members || []).map((m) => build(m, depth + 1, false));
    return node;
  };
  const alone = Boolean(def.solo) && !(def.members || []).length && !toNode(def.lead).members?.length;
  const first = toNode(def.lead);
  if (!alone && first.role === 'maker') first.role = undefined; // it keeps its name, and with it its session
  const lead = build(alone ? { ...first, name: first.name || 'maker', role: 'maker' } : first, 0, true);
  if (alone) {
    if (!canMake(lead.agent)) throw new Error(`${lead.agent} cannot do a whole job alone.`);
    lead.solo = true;
  }
  lead.members = [...lead.members, ...(def.members || []).map((m) => build(m, 1, false))];
  if (!lead.members.length && !lead.solo) throw new Error('A team needs at least one member besides the lead.');
  if (def.auditor) {
    const a = toNode(def.auditor);
    lead.auditor = { name: uniq((lead.solo && a.name === 'auditor' ? '' : a.name) || (lead.solo ? 'critic' : 'auditor')), agent: a.agent, model: a.model || undefined, ...(a.effort ? { effort: String(a.effort) } : {}), role: lead.solo ? 'fresh eyes' : a.role && a.role !== 'fresh eyes' ? a.role : 'independent auditor', mode: 'read', members: [] };
  }
  return lead;
}

/** Pick a team: --lead/--members flags, a named team from headagent.json, or one built from installed CLIs. */
export function resolveTeam(root, opts = {}) {
  const t = pickTeam(root, opts);
  const audit = opts.audit === true ? 'auto' : opts.audit;
  if (audit && audit !== 'none' && audit !== 'false') {
    const def = audit === 'auto' ? (t.solo ? defaultCritic : (m, l) => autoAuditor(m, l))(manifestOf(root), t) : audit;
    const withAudit = normalizeTeam({ solo: t.solo, lead: { ...t, members: [] }, members: t.members, auditor: def });
    return withAudit;
  }
  if (audit === 'none' || audit === 'false') delete t.auditor;
  return t;
}

/** An auditor from a different vendor than the lead when one is installed, else the lead's own CLI. */
export function autoAuditor(manifest, lead) {
  const have = installedAgents(manifest).filter((a) => a.installed).map((a) => a.id);
  const other = ['codex', 'gemini', 'antigravity', 'opencode', 'copilot', 'qwen', 'grok', 'kiro', 'claude'].find((a) => a !== lead.agent && have.includes(a));
  return other ? { agent: other, name: 'auditor' } : { agent: lead.agent, model: lead.model, name: 'auditor' };
}

function pickTeam(root, { team, lead, members, solo } = {}) {
  const manifest = manifestOf(root);
  if (solo) {
    const maker = normalizeTeam({ solo: true, lead: lead || autoLead(manifest) });
    return normalizeTeam({ solo: true, lead: lead || autoLead(manifest), auditor: defaultCritic(manifest, maker) });
  }
  if (lead || members) {
    const list = Array.isArray(members) ? members : String(members || '').split(',').map((s) => s.trim()).filter(Boolean);
    return normalizeTeam({ lead: lead || autoLead(manifest), members: list });
  }
  const teams = manifest.teams || {};
  const name = team || (teams.default ? 'default' : null);
  if (name) {
    if (!teams[name]) throw new Error(`No team "${name}" in .headagent/headagent.json. Teams: ${Object.keys(teams).join(', ') || 'none'}`);
    return normalizeTeam(teams[name]);
  }
  const have = installedAgents(manifest).filter((a) => a.installed).map((a) => a.id);
  if (!have.length) throw new Error('No agent CLIs found on PATH (claude, codex, agy, opencode, copilot, grok, qwen, kiro-cli, cline, goose…). Install one, or pass --lead/--members.');
  const leadId = autoLead(manifest, have);
  const others = have.filter((a) => a !== leadId);
  const auto = others.length
    ? others.map((a) => ({ agent: a, name: a }))
    : [{ agent: leadId, name: 'builder', role: 'implements changes' }, { agent: leadId, name: 'reviewer', role: 'reviewer', mode: 'read' }];
  return normalizeTeam({ lead: { agent: leadId }, members: auto });
}

function autoLead(manifest, have = installedAgents(manifest).filter((a) => a.installed).map((a) => a.id)) {
  return ['claude', 'codex', 'antigravity', 'gemini', 'opencode'].find((a) => have.includes(a)) || have.find((a) => canRead({ agent: a })) || 'claude';
}

/** Flatten a team tree in display order: [{ node, depth, parent, last, prefix }]. */
export function flattenTeam(lead) {
  const out = [];
  const walk = (node, depth, parent, last, prefix) => {
    out.push({ node, depth, parent, last, prefix });
    node.members.forEach((m, i) => walk(m, depth + 1, node.name, i === node.members.length - 1, depth === 0 ? '' : prefix + (last ? '   ' : '│  ')));
  };
  walk(lead, 0, null, true, '');
  return out;
}

export function describeNode(n, manifest = {}) {
  let label = n.agent;
  try { label = getRunner(n.agent, manifest).label; } catch { /* unknown agent: keep id */ }
  return `${label}${n.models?.length > 1 ? ` · ${n.models.join(' / ')}` : n.model ? ` · ${n.model}` : ''}${n.effort ? ` · ${n.effort} effort` : ''}${n.parallel > 1 ? ` · up to ${n.parallel} tasks at once` : ''}`;
}

/**
 * A normalized team back into the shape normalizeTeam takes, so it can be changed (a model, a
 * member more) and normalized again: names, roles and sub-teams are kept.
 */
export function teamDef(lead) {
  const strip = ({ name, agent, model, models, effort, parallel, role, mode, members }) => ({ name, agent, model, models, effort, parallel, role, mode, members: (members || []).map(strip) });
  return { ...(lead.solo ? { solo: true } : {}), lead: { name: lead.name, agent: lead.agent, model: lead.model, effort: lead.effort, role: lead.role }, members: lead.members.map(strip), ...(lead.auditor ? { auditor: { name: lead.auditor.name, agent: lead.auditor.agent, model: lead.auditor.model, effort: lead.auditor.effort } } : {}) };
}

/**
 * Changes you made to the team while it works (Conversation → /models): a different model or
 * effort for someone. Read when each of their runs starts, so the next one already uses it.
 */
export function liveOverride(root, runId, node) {
  let o = null;
  try { o = readState(root).runs?.[runId]?.overrides?.[node.name] || null; } catch { /* the bus is best-effort */ }
  return { model: o?.model || null, effort: o?.effort === undefined ? node.effort : o.effort || undefined };
}

/** Text org chart, for `headagent team --dry-run` and reports. With a theme T, in color for the terminal. */
export function orgChart(lead, manifest = {}, T = null) {
  const c = T || { accent: String, magenta: String, faint: String, muted: String, bold: String, vendor: (a, s) => s };
  const audit = lead.auditor ? [`${c.magenta('◎')} ${c.bold(lead.auditor.name)}  ${c.vendor(lead.auditor.agent, describeNode(lead.auditor, manifest))}  ${c.muted(lead.solo ? '— looks at the result once, with fresh eyes' : '— audits the lead\'s final result')}`] : [];
  return [...audit, ...flattenTeam(lead).map(({ node, depth, last, prefix }) => {
    const branch = depth === 0 ? c.accent('★ ') : c.faint(`${prefix}${last ? '└─ ' : '├─ '}`);
    const mode = depth === 0 ? '' : `  ${c.faint(`[${node.mode}]`)}`;
    return `${branch}${depth === 0 ? c.bold(node.name) : node.name}  ${c.vendor(node.agent, describeNode(node, manifest))}${node.solo ? c.muted('  — does the whole job itself') : node.role && node.role !== 'lead' ? c.muted(`  — ${node.role}`) : ''}${mode}${node.members.length && depth ? c.muted('  (sub-team lead)') : ''}`;
  })].join('\n');
}

// ------------------------------------------------------------------ prompts & plans

function rosterText(lead, manifest) {
  return lead.members.map((m) => {
    const models = m.models?.length > 1 ? ` — models: ${m.models.map((x, i) => `${x}${i ? '' : ' (default)'}`).join(', ')}` : '';
    // A runner with its own brief (the screen agent) says what it does instead of "can edit files".
    const brief = RUNNERS[m.agent]?.brief && !manifest.agents?.[m.agent]?.command ? RUNNERS[m.agent].brief : null;
    const can = brief ? (m.mode === 'read' ? `${brief} (this member only looks)` : brief) : m.mode === 'read' ? 'read-only (research / review)' : canRead(m) ? 'can edit files' : 'can edit files; write tasks only';
    return `- ${m.name}: ${describeNode({ ...m, models: undefined }, manifest)}${models}${m.role ? ` — ${m.role}` : ''} — ${can}${m.members.length ? ` — leads a sub-team of ${m.members.length}` : ''}`;
  }).join('\n');
}

// The bar every team works to: the best version of the thing, not the first one that works.
export const QUALITY = {
  plan: '- The bar is world-class, not "it works": plan what the best team in the world would ship. Cover the whole experience the goal touches, not only what it names: for something people use, that is the first run and onboarding, empty, loading and error states, accessibility, localization, performance and polish in every detail. Give every task acceptance criteria at that bar and say how the member proves them (build, tests, running it, screenshots). Nothing ships basic because nobody asked for more.',
  member: 'The bar is world-class: do the best version of this task, the one a top product team would ship, not the minimal one that passes. Handle the edge cases, states and details that version needs, follow the skills that fit in full (read the SKILL.md and the files it points to), and prove it yourself by building, running and testing it. If something keeps you from that bar, say exactly what in your report; never report a shortcut as done.',
  review: 'Judge against a world-class bar, not "it works". If any part is basic, unpolished, unverified, or misses what the best version would have (first run, empty, loading and error states, accessibility, the details), the verdict is CHANGES, with follow-up tasks that raise it.',
};

const PLAN_FORMAT = '```json\n{"tasks":[{"id":"t1","title":"Short imperative title","assignee":"<member name>","mode":"write","dependsOn":[],"prompt":"Complete, self-contained instructions with acceptance criteria and the files involved"}]}\n```';
const PLAN_FORMAT_MODELS = '```json\n{"tasks":[{"id":"t1","title":"Short imperative title","assignee":"<member name>","model":"<one of that member\'s models, or leave it out>","mode":"write","dependsOn":[],"prompt":"Complete, self-contained instructions with acceptance criteria and the files involved"}]}\n```';

/** The project memory (.headagent/memory.md) as bullet lines, newest last, for the prompts. */
export function projectMemory(root) {
  try { return parseMemory(readText(bundlePath(root, 'memory.md')) || '').slice(-40).map((m) => `- ${m.text}`).join('\n'); } catch { return ''; }
}

const memoryBlock = (memory) => (memory ? `<project-memory>\nFacts learned about this repository in earlier work (from .headagent/memory.md):\n${memory}\n</project-memory>` : '');

/** Everyone who does the work runs on one CLI: splitting then buys no other skill, only parallel time. */
export const oneCli = (lead) => {
  const workers = lead.members.filter((m) => m.agent !== 'screen');
  return workers.length > 0 && !workers.some((m) => m.members?.length) && new Set(workers.map((m) => m.agent)).size === 1;
};

export function planPrompt({ goal, lead, manifest, iso, skills = '', memory = '' }) {
  const multi = lead.members.some((m) => m.models?.length > 1);
  return [
    `You are ${lead.name}, the LEAD of a team of AI coding agents coordinated by headagent.`,
    '',
    `<goal>\n${goal.trim()}\n</goal>`,
    '',
    'Your team:',
    rosterText(lead, manifest),
    '',
    ...(memory ? [memoryBlock(memory), ''] : []),
    'Study the repository (read-only — do not modify files) and split the goal into tasks for your team.',
    SHELL_HINT,
    'If the goal comes with a <brief> agreed with the human, it is binding: every acceptance criterion in it must be met.',
    ...(oneCli(lead) ? [
      '- Split as little as you can. Your members all run on the same CLI, so another member adds no other skill, and every split loses context and consistency. Give one member a whole coherent piece from start to finish: a feature with its interface, logic and tests; all the screens that must feel designed by one hand. Never cut one piece into layers or screens for different members.',
      '- Add a task or a second member only for work that is truly independent and big enough to be worth running side by side. One task is a perfectly good plan; more than three needs a reason, which you give in the rationale.',
      '- Give the piece that decides the quality (design, architecture, the core flow) to the member with the strongest model.',
    ] : ['- Assign each task to the best-suited member by name. Play to their strengths and models; spread the work.']),
    '- Every task must be self-contained: a member sees its own prompt, the results of the tasks it depends on, its own earlier work in this conversation, and the repo. Give work that builds on a task to the member who did that task.',
    iso
      ? '- Use dependsOn for ordering. Independent tasks run in parallel, writers too: each writer works in its own git worktree and its changes are merged back when it finishes. Give parallel write tasks different files; if one task needs another\'s changes, make it depend on it.'
      : '- Use dependsOn for ordering. Independent tasks run in parallel; tasks that edit files run one at a time.',
    '- A member works on one of its tasks at a time, unless its line says it takes several at once: then give it as many independent tasks as it can take, and they run side by side.',
    '- mode is "read" for research/review/verification (the member may run tests but not edit files) and "write" for changes. Read-only members only get read tasks.',
    `- ${oneCli(lead) ? '' : 'Prefer 2–6 tasks. '}Do not add a final review task — you review everything at the end yourself.`,
    QUALITY.plan,
    timePolicy(),
    ...(lead.members.some((m) => m.agent === 'screen') ? ['- The screen agent works on this machine\'s one screen, one task at a time, after the code it checks is written (dependsOn). Its prompt must say what to open (a URL, an app), how to start it if it is not running, what to do and what to verify; it reports what it saw.'] : []),
    ...(multi ? ['- Some members can run on several models. For their tasks, set "model" to the one that fits the work: a stronger model for hard or risky changes, a cheaper or faster one for simple, mechanical work. Leave it out to use the member\'s default.'] : []),
    ...(skills ? ['', 'Skills the members can use (each a SKILL.md; Claude Code members open them with their Skill tool, the others read the file). For every task, name in its prompt each skill that fits and tell the member to follow it in full. A skill marked "for" some agents is only for members on those agents:', skills] : []),
    '',
    'Reply with a short rationale, then exactly one JSON block in this format:',
    multi ? PLAN_FORMAT_MODELS : PLAN_FORMAT,
  ].join('\n');
}

/** What the lead may tell members about time: the real limits, so it never invents tighter ones. */
export function timePolicy() {
  const idle = Math.max(1, Math.round(IDLE_TIMEOUT_MS() / 60_000));
  const hard = HARD_TIMEOUT_MS() / 3600_000;
  const h = hard >= 1 ? `${+hard.toFixed(1)} hours` : `${Math.round(hard * 60)} minutes`;
  return `- Time: a member is stopped only after ${idle} minutes with no output at all, or after ${h} in total. Long builds, full test runs and reading skills in full are fine. Never write tighter time limits, "skim only" or "skip the full tests" into a prompt to save time; ask for work done to the standard the goal needs.`;
}

/** Pull the task plan out of the lead's answer and make it valid for this roster. */
export function parsePlan(text, lead) {
  const names = new Set(lead.members.map((m) => m.name));
  const json = extractJson(text);
  const raw = Array.isArray(json?.tasks) ? json.tasks : Array.isArray(json) ? json : null;
  if (!raw?.length) return null;
  const writers = lead.members.filter((m) => m.mode !== 'read');
  const seen = new Set();
  const tasks = raw.map((t, i) => {
    let id = slugify(String(t.id || `t${i + 1}`), 12);
    while (seen.has(id)) id = `${id}x`;
    seen.add(id);
    let assignee = String(t.assignee || t.agent || t.member || '').trim();
    const member = lead.members.find((m) => m.name === assignee) || lead.members.find((m) => m.agent === assignee);
    let mode = t.mode === 'read' ? 'read' : 'write';
    if (member) assignee = member.name;
    else assignee = (mode === 'write' ? writers[0] : lead.members[0])?.name || lead.members[0].name;
    let m = lead.members.find((x) => x.name === assignee);
    if (m.mode === 'read') mode = 'read';
    if (mode === 'read' && !canRead(m)) {
      const other = lead.members.find((x) => x.mode === 'read' && canRead(x)) || lead.members.find(canRead);
      if (other) { m = other; assignee = other.name; }
    }
    return {
      key: id,
      title: truncate(String(t.title || t.prompt || `Task ${i + 1}`), 120),
      assignee,
      ...(pickModel(m, t.model) ? { model: pickModel(m, t.model) } : {}),
      mode,
      dependsOn: (Array.isArray(t.dependsOn) ? t.dependsOn : Array.isArray(t.depends_on) ? t.depends_on : []).map((d) => slugify(String(d), 12)),
      prompt: String(t.prompt || t.description || t.title || '').trim(),
    };
  });
  const keys = new Set(tasks.map((t) => t.key));
  for (const t of tasks) t.dependsOn = [...new Set(t.dependsOn.filter((d) => keys.has(d) && d !== t.key))];
  breakCycles(tasks);
  return tasks.filter((t) => names.has(t.assignee));
}

/** The model the lead asked for, when it is one of the member's (by id, or the end of one: "glm-5-free"). */
function pickModel(member, want) {
  if (!want || !member?.models?.length) return null;
  const w = String(want).trim().toLowerCase();
  return member.models.find((x) => x.toLowerCase() === w) || member.models.find((x) => x.toLowerCase().endsWith(`/${w}`)) || null;
}

export function extractJson(text) {
  const s = String(text || '');
  const fences = [...s.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]);
  for (const f of fences.reverse()) { try { return JSON.parse(f); } catch { /* next */ } }
  // Last balanced {...} that parses.
  for (let end = s.lastIndexOf('}'); end > 0; end = s.lastIndexOf('}', end - 1)) {
    let depth = 0;
    for (let i = end; i >= 0; i--) {
      if (s[i] === '}') depth++;
      else if (s[i] === '{' && --depth === 0) {
        try { return JSON.parse(s.slice(i, end + 1)); } catch { break; }
      }
    }
  }
  return null;
}

function breakCycles(tasks) {
  const byKey = Object.fromEntries(tasks.map((t) => [t.key, t]));
  const state = {};
  const visit = (t) => {
    state[t.key] = 1;
    t.dependsOn = t.dependsOn.filter((d) => {
      if (state[d] === 1) return false; // back edge → drop
      if (!state[d]) visit(byKey[d]);
      return true;
    });
    state[t.key] = 2;
  };
  tasks.forEach((t) => { if (!state[t.key]) visit(t); });
}

function memberPrompt({ task, node, lead, depResults, messages, isolated, skills, memory, resumed = false, earlier = '', buildGate = false }) {
  const team = lead.members.filter((m) => m.name !== node.name).map((m) => `${m.name} (${m.agent}${m.model ? ` · ${m.model}` : ''})`).join(', ');
  const context = [
    resumed && 'This is your next task in the same run: you continue the session of your earlier work, so build on what you know and decided there. Teammates may have changed files since; read a file again before you edit it.',
    earlier && `Your own earlier tasks in this run (you did these; stay consistent with them):\n\n${earlier}`,
    depResults && `Results from the tasks yours depends on:\n\n${depResults}`,
    messages && `Messages for you on the team bus:\n\n${messages}`,
    `Team: lead ${lead.name} (${lead.agent}${lead.model ? ` · ${lead.model}` : ''}); teammates: ${team || 'none'}.`,
    QUALITY.member,
    skills && `Skills you can use. Follow the ones your task names in full, and any other that fits:\n${skills}`,
    memoryBlock(memory),
    buildGate && 'When you finish, headagent builds the Xcode project where you worked. The task only counts as done if it builds, so leave it building.',
    isolated && 'You work in your own git worktree (a private copy of the repository as it is now). Edit files and run tests there as usual. Do not commit, branch or push: when you finish, headagent merges your changes into the main working tree.',
    'If the headagent MCP tools are available to you: use headagent_claim_files before editing files (another member may be working in parallel), headagent_send to tell a teammate something they need, and headagent_inbox to read replies.',
  ].filter(Boolean).join('\n\n');
  return delegatePrompt({
    task: `${task.title}\n\n${task.prompt}`,
    agent: `${node.name} (${node.agent}${node.model ? `, model ${node.model}` : ''})`,
    from: lead.name,
    mode: task.mode,
    role: node.role,
    context,
  });
}

function reviewPrompt({ goal, lead, tasks, round, rounds, manifest, memory = '' }) {
  const results = tasks.map((t) => `### ${t.key} — ${t.title} (${t.assignee}, ${t.status}${t.durationMs ? `, ${Math.round(t.durationMs / 1000)}s` : ''})\n\n${truncate(t.result || t.error || '(no output)', 3500)}`).join('\n\n');
  return [
    `You are ${lead.name}, the LEAD of this team. Round ${round} of your team's work is finished.`,
    '',
    `<goal>\n${goal.trim()}\n</goal>`,
    '',
    'Your team:',
    rosterText(lead, manifest),
    '',
    `<results>\n${results}\n</results>`,
    '',
    'Check the actual state of the repository (`git status`, `git diff`, read the changed files) and run the project\'s tests yourself. Do NOT modify files.',
    'The `.headagent/` folder is headagent\'s own (this conversation\'s notes, the project memory): it changes between turns by design, so leave it out of your review.',
    SHELL_HINT,
    'If the goal comes with a <brief> agreed with the human, it is binding: every acceptance criterion in it must be met.',
    'If a command fails only because of your own sandbox (EPERM or "operation not permitted" when spawning processes or opening sockets, a denied command), say so: that is a limit of where you run, not a defect in the code. Judge it from the code, the tests\' source and the other evidence, and do not ask for changes because of it alone.',
    'The FIRST line of your reply must be exactly `VERDICT: APPROVE` or `VERDICT: CHANGES`.',
    QUALITY.review,
    'Then write a short summary for the human: what was done, by whom, and anything left open.',
    'After the summary, add two notes for later, each inside its tags written literally as shown (not as headings). They are kept apart from your summary:',
    '<recap>\nThe whole conversation so far, not only this round, for whoever continues it later (you in a new session, or a teammate on another machine): what the human asked and what was decided, why, what was tried or rejected, what is still open, and the files that matter. Short bullet points, at most 25 lines, no code blocks. Keep what still holds from your earlier recap.\n</recap>',
    '<remember>\nDurable facts about this repository that any future work needs, one per line: how to run the tests, a convention, a pitfall. Not about this change, and nothing already in the project memory. Usually none: then write none.\n</remember>',
    ...(memory ? [memoryBlock(memory)] : []),
    round <= rounds
      ? `If CHANGES, end (after the notes) with one JSON block of follow-up tasks for your team in the same format as before. Give each one to the member who did that part (it remembers the work), and keep what belongs together in one task:\n${PLAN_FORMAT}\n${timePolicy()}`
      : 'This was the last round: if anything is still wrong, list it clearly for the human instead.',
  ].join('\n');
}

/**
 * The lead's review carries two notes besides the summary for the human: <recap> (the conversation
 * so far, for whoever continues it) and <remember> (durable facts for the project memory).
 */
export function splitReview(text) {
  let s = String(text || '');
  const tag = (n) => {
    const t = s.match(new RegExp(`<${n}>\\s*([\\s\\S]*?)\\s*</${n}>`, 'i'));
    if (!t) return null;
    s = s.replace(t[0], '');
    return t[1].trim();
  };
  // Models sometimes write a note as a heading ("**Recap**", "## Recap:") instead of the tag: the
  // section runs to the next heading, tag, code fence or the end.
  const heading = (n) => {
    const h = s.match(new RegExp(`^[ \\t]*(?:#{1,4}[ \\t]*)?(?:\\*\\*)?${n}(?:\\*\\*)?[ \\t]*:?(?:\\*\\*)?[ \\t]*\\n([\\s\\S]*?)(?=^[ \\t]*(?:#{1,4}[ \\t]|\\*\\*[^*\\n]+\\*\\*[ \\t]*:?[ \\t]*$|\`\`\`|<\\/?(?:recap|remember)>)|(?![\\s\\S]))`, 'im'));
    if (!h) return '';
    s = s.replace(h[0], '');
    return h[1].trim();
  };
  const tags = { recap: tag('recap'), remember: tag('remember') };
  const recap = tags.recap ?? heading('recap');
  const remember = (tags.remember ?? heading('remember')).split('\n')
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim())
    .filter((l) => l && !/^(none|nothing( new)?|n\/a)\.?$/i.test(l))
    .slice(0, 5);
  return { review: s.replace(/\n{3,}/g, '\n\n').trim(), recap, remember };
}

export function auditPrompt({ goal, lead, tasks, review, manifest, auditor }) {
  const results = tasks.map((t) => `### ${t.busId || t.key} — ${t.title} (${t.assignee}, ${t.status})\n\n${truncate(t.result || t.error || '(no output)', 2000)}`).join('\n\n');
  return [
    `You are ${auditor.name}, an INDEPENDENT AUDITOR. A team of AI coding agents led by ${lead.name} (${describeNode(lead, manifest)}) worked on the goal below, and the lead has signed off on the result.`,
    'Check the lead\'s work with fresh eyes. You took no part in it and you do not have to agree with the lead.',
    '',
    `<goal>\n${goal.trim()}\n</goal>`,
    '',
    'The team:',
    `- ${lead.name}: ${describeNode(lead, manifest)} — lead`,
    rosterText(lead, manifest),
    '',
    `<team-reports>\n${results}\n</team-reports>`,
    '',
    `<lead-final-review>\n${truncate(review || '(none)', 4000)}\n</lead-final-review>`,
    '',
    'Inspect the actual repository yourself (`git status`, `git diff`, read the changed files) and run the tests yourself — do not take the reports\' word for it. Do NOT modify files.',
    'The `.headagent/` folder is headagent\'s own (the conversation\'s notes, the project memory): leave it out of your audit.',
    SHELL_HINT,
    'If the goal comes with a <brief> agreed with the human, it is binding: every acceptance criterion in it must be met.',
    'If a command fails only because of your own sandbox (EPERM or "operation not permitted" when spawning processes or opening sockets, a denied command), say so: that is a limit of where you run, not a defect in the code. Judge it from the code, the tests\' source and the other evidence, and do not ask for changes because of it alone.',
    'Check that the change fully meets the goal: correctness, edge cases, tests, security, unrelated changes, and claims in the reports or the lead\'s review that the diff does not back up.',
    'The FIRST line of your reply must be exactly `VERDICT: APPROVE` or `VERDICT: CHANGES`.',
    'Then give a numbered list of concrete problems, most important first (if any), and one short paragraph on how sound the lead\'s review was.',
  ].join('\n');
}

// ------------------------------------------------------------------ running a team

const nowIso = () => new Date().toISOString();

export function newRunId(goal) {
  return `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-')}-${slugify(goal, 24)}`;
}

/**
 * Ask a finished run for changes: the same lead and team take the human's feedback on the result
 * (approved or not), plan only what it asks for, do it, review it, and the auditor checks again.
 * Everything lands in the same run (its tasks, report and dashboard); shipping afterwards ships
 * the whole change, or only the follow-up if the run was already shipped.
 */
export async function followUpRun(root, { runId, feedback, timeoutMs, from = 'human', onEvent, rounds = 1, auditRounds = 1, via = null, budget = null, approvePlan = false, gates = null, access = null } = {}) {
  if (!feedback?.trim()) throw new Error('Say what should change.');
  const rec = continuable(root, runId);
  if (!rec || rec.kind !== 'team') throw new Error(`No team run ${runId}.`);
  if (!rec.ended) throw new Error('That run is still going: message the lead or send a task back from the dashboard instead.');
  if (!rec.team) throw new Error('That run is from an older headagent that did not record its team, so it cannot be continued. Start a new run.');
  return runTeam(root, { goal: rec.goal, team: rec.team, rounds, auditRounds, timeoutMs, from, onEvent, runId, worktrees: rec.worktrees, brief: rec.brief, followUp: feedback.trim(), followUpVia: via, leadSession: rec.leadSession || null, budget, approvePlan, gates, access });
}

/** The tasks of one turn of a conversation: 0 is the goal, n is follow-up n (its audit rounds too). */
export function turnTasks(rec, n) {
  // Task keys carry their turn: t1 (the goal), f2t1 (follow-up 2), f2a1t1 (its audit round).
  return (rec.tasks || []).filter((t) => (n ? new RegExp(`^f${n}(?!\\d)`) : /^(?!f\d)/).test(String(t.key || '')));
}

/**
 * The conversation so far, as a summary any agent can read: the goal, the brief, each turn (what
 * was asked, who did what, the lead's verdict) and the chats. A lead that cannot resume its own
 * session (another CLI, an expired session) starts from this instead of from nothing.
 */
export function conversationDigest(root, rec) {
  const turns = [{ n: 0, text: rec.goal }, ...(rec.followUps || [])];
  // Task keys carry their turn: t1 (the goal), f2t1 (follow-up 2), f2a1t1 (its audit round).
  const tasksOf = (n) => turnTasks(rec, n);
  const out = [`Goal: ${truncate(rec.goal, 600)}`];
  if (rec.brief) out.push(`\nBrief agreed with the human:\n${truncate(rec.brief, 2000)}`);
  // The recap as it is in the conversation file: the human may have edited it.
  const recap = conversationRecap(root, rec.id) || rec.recap;
  if (recap) out.push(`\nYour recap of the conversation, from the end of the last turn (${conversationRel(rec.id)}; the human may have edited it):\n${truncate(recap, 3000)}`);
  for (const t of turns) {
    const tasks = tasksOf(t.n);
    out.push(`\n${t.n ? `Follow-up ${t.n} from ${t.from || 'the human'}: ${truncate(t.text, 800)}` : 'First turn: the goal above.'}`);
    if (tasks.length) out.push(tasks.map((x) => `- ${x.id} ${x.title} (${x.assignee}${x.model ? ` on ${x.model}` : ''}, ${x.status}): ${truncate(String(x.result || '').replace(/\s+/g, ' '), 240)}`).join('\n'));
  }
  if (rec.review) out.push(`\nYour last review (verdict ${rec.leadVerdict || rec.status}):\n${truncate(rec.review, 1500)}`);
  for (const name of Object.keys(rec.nodes || {})) {
    const chat = chatLog(root, rec.id, name).slice(-6);
    if (chat.length) out.push(`\nThe human's chat with ${name}:\n${chat.map((m) => `${m.who === 'you' ? 'Human' : name}: ${truncate(String(m.text).replace(/\s+/g, ' '), 300)}`).join('\n')}`);
  }
  return out.join('\n');
}

/**
 * Run a team on a goal (or one more turn of a conversation, see followUpRun).
 * @returns {Promise<{status, runId, tasks, review, report, costUsd}>}
 * If the turn throws (a CLI that will not start, say), the run is closed as failed with the reason,
 * so its conversation can still be continued.
 */
export async function runTeam(root, opts = {}) {
  if (!opts.goal?.trim()) return teamTurn(root, opts);
  const runId = opts.runId || newRunId(opts.goal);
  try {
    return await teamTurn(root, { ...opts, runId });
  } catch (e) {
    try { closeRun(root, runId, { status: 'failed', reason: e.message }); } catch { /* the error below matters more */ }
    throw e;
  }
}

// ------------------------------------------------------------------ runs that stopped without finishing

/** Which process works on a run: recorded while it runs, so a run whose process is gone can be told apart. */
const ownerNow = () => ({ pid: process.pid, host: hostname(), at: nowIso() });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };
const HOUR = 3600_000;

/**
 * A run that says it is going but that nobody works on any more: the app or the terminal that ran
 * it was closed, or it crashed. Its process is gone (or, for a run from another machine or an older
 * headagent that recorded no process, it has been quiet for hours).
 */
export function isStale(rec, now = Date.now()) {
  if (!rec || rec.ended || (rec.kind && rec.kind !== 'team')) return false;
  const since = (iso) => now - (Date.parse(iso || 0) || 0);
  if (rec.owner?.pid) {
    if (rec.owner.host && rec.owner.host !== hostname()) return since(rec.owner.at || rec.started) > 24 * HOUR;
    return !alive(rec.owner.pid);
  }
  return Math.min(since(rec.started), since(rec.followUps?.at(-1)?.at || rec.started)) > 6 * HOUR;
}

/**
 * Close a run that stopped before it finished: unfinished tasks fail with the reason (so the lead
 * hands them out again on the next turn), the turn is recorded as interrupted (or failed), and the
 * conversation can be continued. A run that has ended is left as it is.
 */
export function closeRun(root, runId, { status = 'interrupted', reason = 'headagent stopped before the team finished' } = {}) {
  const rec = readState(root).runs?.[runId];
  if (!rec || rec.ended) return rec || null;
  let endSnapshot = null;
  if (rec.baseSnapshot) { try { endSnapshot = snapshotCommit(root); } catch { /* shipping just won't see the end */ } }
  const n = rec.followUps?.length || 0;
  const note = `The run stopped before it finished: ${truncate(reason, 300)}. Tasks that had not finished count as failed; continue the conversation and the lead hands them out again.`;
  const out = updateRun(root, runId, (r) => {
    if (r.ended) return;
    for (const t of r.tasks || []) if (!['done', 'failed', 'skipped'].includes(t.status)) { t.status = 'failed'; t.result = `FAILED: ${truncate(reason, 300)}`; }
    for (const x of Object.values(r.nodes || {})) if (!['done', 'failed', 'idle'].includes(x.status)) { x.status = x.runs ? 'done' : 'idle'; x.task = null; }
    if (r.audit && ['pending', 'reviewing'].includes(r.audit.status)) r.audit.status = 'none';
    r.turnResults = [...(r.turnResults || []).filter((t) => t.n !== n), { n, status, review: note, audit: null, ended: nowIso() }];
    Object.assign(r, { status, ended: nowIso(), endSnapshot, owner: null, stopReason: truncate(reason, 300) });
  });
  try { send(root, { from: 'headagent', to: '*', kind: 'status', text: note, data: { run: runId, status } }); } catch { /* not fatal */ }
  return out;
}

/** The run record, with a run that stopped without finishing closed first (see isStale). */
export function recoverRun(root, runId) {
  const rec = readState(root).runs?.[runId];
  return isStale(rec) ? closeRun(root, runId, { reason: 'headagent stopped before the team finished (the app or terminal running it was closed, or it crashed)' }) : rec || null;
}

async function teamTurn(root, { goal, team, rounds = 1, auditRounds = 1, timeoutMs, from = 'human', onEvent, runId = newRunId(goal), worktrees = false, brief = null, briefQa = [], briefUsage = null, followUp = null, followUpVia = null, leadSession = null, budget = null, approvePlan = false, gates = null, access = null } = {}) {
  if (!goal?.trim()) throw new Error('A team needs a goal.');
  const manifest = manifestOf(root);
  const lead = team || resolveTeam(root);
  const prev = followUp ? readState(root).runs?.[runId] : null;
  const emit = (e) => { try { onEvent?.(e); } catch { /* UI errors must not stop the team */ } };
  // The working tree as it is before anyone works (tracked + untracked, as a dangling commit),
  // and again at the end: their difference is the team's change, apart from whatever was already
  // uncommitted. `headagent ship` commits exactly that difference (see src/ship.js).
  const inGit = isGitRepo(root);
  let baseSnapshot = null;
  // Between turns the human (or another tool) may have changed the code: `since` says what, for
  // the lead, and those edits are moved into the starting point so they never count as the team's.
  let since = '';
  let sinceNote = '';
  let now = null;
  if (inGit) { try { now = snapshotCommit(root); } catch { /* shipping just won't be possible */ } }
  if (prev?.endSnapshot && now) { try { since = diffStat(root, prev.endSnapshot, now); } catch { /* not fatal */ } }
  // A follow-up keeps the run's starting point, so shipping it ships the whole change; once the
  // run was shipped, the follow-up starts from now and ships on its own.
  if (prev && prev.baseSnapshot && !prev.shipped) {
    baseSnapshot = prev.baseSnapshot;
    if (since && now) {
      let moved = null;
      try { moved = rebaseSnapshot(root, prev.baseSnapshot, prev.endSnapshot, now); } catch { /* keep the old one */ }
      if (moved) baseSnapshot = moved;
      else sinceNote = 'Your changes since the last turn overlap the team\'s, so shipping this run will include them too. Commit them yourself first if you want them separate.';
    }
  } else baseSnapshot = now;
  try { ensureIgnored(root); } catch { /* best effort: keeps the bus and run logs out of the snapshots */ }

  const fuN = prev ? (prev.followUps?.length || 0) + 1 : 0;
  // From here on, a message to the lead is for this turn (see leadLoop): none gets lost while it waits.
  const turnStart = logOffset(root);
  if (prev) {
    updateRun(root, runId, (r) => {
      r.followUps = [...(r.followUps || []), { n: fuN, text: truncate(followUp, 4000), from, at: nowIso(), after: r.status, ...(followUpVia ? { via: followUpVia } : {}) }];
      if (r.shipped) { r.shippedBefore = [...(r.shippedBefore || []), r.shipped]; r.shipped = null; }
      Object.assign(r, { status: 'planning', ended: null, round: 1, rounds: rounds + 1, baseSnapshot, endSnapshot: null, owner: ownerNow(), leadInbox: null });
      if (Number(budget) > 0) r.budgetUsd = Number(budget); // a follow-up may raise the cap
      if (gates) { r.gates = gateList(gates); r.autoGates = false; }
      else if (r.autoGates === undefined) r.autoGates = !r.gates?.length && manifest.gates === undefined; // a run from before automatic gates
      if (access) r.access = normAccess(access);
      r.approvePlan = Boolean(approvePlan);
      r.planApproval = null;
      if (r.audit) r.audit = { status: 'pending', round: 0 };
      for (const n of Object.values(r.nodes || {})) { n.status = 'idle'; n.task = null; }
      // The team may have changed since the last turn (Conversation → /models): someone added gets
      // a place on the dashboard, and a changed model or effort shows on everyone's line.
      const fresh = teamNodes(lead, manifest);
      r.nodes = r.nodes || {};
      for (const [name, n] of Object.entries(fresh.nodes)) {
        if (!r.nodes[name]) r.nodes[name] = n;
        else Object.assign(r.nodes[name], { agent: n.agent, model: n.model, models: n.models, label: n.label, depth: n.depth, parent: n.parent, last: n.last, prefix: n.prefix });
      }
      // Someone taken off the team keeps their line (and cost) below the others if they did any
      // work; someone who never did is gone.
      const worked = (name) => (r.tasks || []).some((t) => t.assignee === name) || r.nodes[name]?.costUsd > 0 || r.nodes[name]?.tokens > 0;
      for (const name of Object.keys(r.nodes)) {
        if (fresh.nodes[name]) { delete r.nodes[name].left; continue; }
        if (worked(name)) r.nodes[name].left = true; else delete r.nodes[name];
      }
      r.order = [...fresh.order, ...(r.order || []).filter((name) => !fresh.nodes[name] && r.nodes[name])];
      r.team = lead;
      r.overrides = null; // the team itself carries the changes now
    });
  } else updateRun(root, runId, (r) => {
    Object.assign(r, {
      kind: 'team', goal, status: 'planning', started: nowIso(), ended: null, round: 1, rounds: rounds + 1, costUsd: 0, from, budgetUsd: Number(budget) > 0 ? Number(budget) : null, gates: gateList(gates ?? manifest.gates), autoGates: gates == null && manifest.gates === undefined, approvePlan: Boolean(approvePlan), planApproval: null, access: access ? normAccess(access) : 'safe', // nobody may be watching unless the caller says so
      ...teamNodes(lead, manifest),
      audit: lead.auditor ? { status: 'pending', round: 0 } : null,
      tasks: [],
      brief: brief ? truncate(brief, 8000) : null,
      baseSnapshot,
      team: lead,
      leadSession: leadSession || null,
      owner: ownerNow(),
    });
  });
  if (prev) send(root, { from, to: lead.name, kind: 'message', text: `Follow-up ${fuN} on "${truncate(goal, 120)}": ${truncate(followUp, 2000)}`, data: { run: runId, followUp: fuN } });
  else send(root, { from: lead.name, to: '*', kind: 'status', text: `Team run started: ${truncate(goal, 200)}\n${orgChart(lead, manifest)}`, data: { run: runId } });
  emit({ type: 'start', runId });
  if (briefUsage) setNode(root, runId, lead.name, {}, briefUsage);
  // The prompts see the agreed brief as part of the goal; the record and the header keep the short goal.
  const fullGoal = brief ? `${goal.trim()}\n\n<brief>\n${brief.trim()}\n</brief>` : goal;
  if (brief && !prev) send(root, { from: lead.name, to: '*', kind: 'plan', text: `Brief agreed with ${from}${briefQa.length ? ` after ${briefQa.flat().length} question(s)` : ''}:\n\n${truncate(brief, 3000)}`, data: { run: runId } });
  const iso = Boolean(worktrees) && inGit && !lead.solo;
  if (worktrees && !iso && !lead.solo) send(root, { from: 'headagent', to: '*', kind: 'status', text: 'Worktrees were requested, but this folder is not a git repository: writers will run one at a time.', data: { run: runId } });
  if (iso) updateRun(root, runId, (r) => { r.worktrees = true; });

  // A follow-up: the team already did the goal; the human looked at the result and wants changes.
  // Tell the lead what changed between turns, so it plans from the repository as it is now.
  if (sinceNote) send(root, { from: 'headagent', to: from, kind: 'status', text: sinceNote, data: { run: runId } });
  const sinceText = since ? `\n\nSince the team's last turn, these files changed outside the team (by the human, another tool, or a commit). Read them before you plan; treat the changes as deliberate unless the follow-up says otherwise:\n<changed-since-last-turn>\n${truncate(since, 3000)}\n</changed-since-last-turn>` : '';
  if (since) send(root, { from: 'headagent', to: lead.name, kind: 'status', text: `Files changed since the last turn:\n${truncate(since, 1500)}`, data: { run: runId } });
  const baseGoal = prev && lead.solo ? `${followUp}${sinceText}${inboxText(prev.leadInbox)}` : prev ? `${fullGoal}\n\nThe team already worked on this goal: the result is in the repository (see its uncommitted changes${prev.shipped ? ' and the last commit' : ''}). Your review of it was:\n\n<previous-review>\n${truncate(prev.review || '(none)', 3000)}\n</previous-review>\n\nThe human (${from}) looked at the result and asks for this:\n\n<follow-up>\n${followUp}\n</follow-up>\n\nThe follow-up is binding and overrides the brief where they disagree. Plan ONLY the tasks it needs; do not redo work that is already fine.${sinceText}${inboxText(prev.leadInbox)}` : fullGoal;
  // The lead keeps one session for the whole conversation (the brief, every plan and review, the
  // follow-ups, the chats), so it remembers what it read and decided. If that session cannot be
  // resumed, it starts fresh from the conversation summary.
  const thread = { session: leadSession || null, steerFrom: turnStart, digest: prev ? () => conversationDigest(root, { ...(readState(root).runs?.[runId] || prev), id: runId }) : null };
  const kp = prev ? `f${fuN}` : '';
  let runGoal = baseGoal;
  let result = await leadLoop(root, { goal: runGoal, lead, rounds, timeoutMs, manifest, runId, emit, depth: 0, iso, keyPrefix: kp, thread, approve: Boolean(approvePlan) });
  // The lead can be asked to revise: it re-plans (with the revision note) and the work runs again,
  // bounded so a loop of revisions cannot spin forever.
  let leadRequeues = 0;
  while (result.requeued && leadRequeues < 3) {
    leadRequeues += 1;
    const notes = (result.steers || []).filter((s) => s.revise).map((s) => `- ${s.from}: ${s.text}`).join('\n');
    runGoal = `${baseGoal}\n\n<revision>\nThe human asked for a revision of this run:\n${notes}\n</revision>`;
    result = await leadLoop(root, { goal: runGoal, lead, rounds, timeoutMs, manifest, runId, emit, depth: 0, iso, keyPrefix: kp, thread });
  }
  if (result.requeued) {
    result = { ...result, status: 'failed', review: `The lead was re-queued more than 3 times already.\n\n${result.review || ''}` };
  }
  let audit = null;
  if (lead.solo) {
    // One look, one fix. A small change needs neither, and a critic that fails does not undo the work.
    const change = result.tasks.at(-1)?.change;
    const skip = !lead.auditor || result.status === 'failed' ? '' : isSmall(change) ? (change.files ? `a small change (${change.lines} line(s))` : 'no files changed') : !change && prev ? 'only the first turn gets a look outside git' : overBudget(root, runId) ? 'the budget is reached' : null;
    if (skip) send(root, { from: 'headagent', to: '*', kind: 'status', text: `${lead.auditor.name} did not need to look: ${skip}.`, data: { run: runId } });
    for (let i = 0; skip === null; i++) {
      audit = await runAudit(root, { goal: prev ? `${fullGoal}\n\nThis turn they asked for:\n${followUp}` : fullGoal, lead, tasks: result.tasks, review: result.review, manifest, runId, emit, timeoutMs, round: i + 1 });
      if (audit.verdict === 'APPROVE') result = { ...result, status: 'approved' };
      if (audit.verdict !== 'CHANGES' || i >= auditRounds || overBudget(root, runId)) break;
      const again = await leadLoop(root, { goal: fixPrompt(audit.output), title: `Fix what ${lead.auditor.name} found`, lead, rounds: 0, timeoutMs, manifest, runId, emit, depth: 0, keyPrefix: `${kp}a${i + 1}`, thread });
      result = { ...again, tasks: [...result.tasks, ...again.tasks], status: again.requeued ? 'failed' : again.status };
      if (result.status === 'failed') break;
      audit = { ...audit, verdict: 'FIXED' }; // fixed by the maker's word: nobody looked again
      if (i + 1 >= auditRounds) break;
    }
    result.audit = audit;
  } else if (lead.auditor && !['failed', 'cancelled'].includes(result.status)) {
    const allTasks = [...result.tasks];
    for (let i = 0; ; i++) {
      audit = await runAudit(root, { goal: prev ? `${fullGoal}\n\nThe human then asked for this follow-up, which is binding:\n<follow-up>\n${followUp}\n</follow-up>` : fullGoal, lead, tasks: allTasks, review: result.review, manifest, runId, emit, timeoutMs, round: i + 1 });
      if (!audit.ok) { result = { ...result, status: 'failed' }; break; }
      if (audit.verdict === 'APPROVE') { result = { ...result, status: 'approved' }; break; }
      if (audit.verdict !== 'CHANGES' || i >= auditRounds) { result = { ...result, status: 'audit-rejected' }; break; }
      // Back to the lead: plan and run follow-ups for the auditor's points, then audit again.
      const followGoal = `${fullGoal}\n\nThe team already worked on this goal (see the repository and its uncommitted changes). An independent auditor (${lead.auditor.name}) rejected the result:\n\n<auditor-findings>\n${truncate(audit.output, 4000)}\n</auditor-findings>\n\nPlan ONLY the follow-up tasks needed to address every finding.`;
      send(root, { from: lead.auditor.name, to: lead.name, kind: 'audit', text: `Sending the result back to ${lead.name} with ${audit.findings} finding(s).` });
      let followGoal2 = followGoal;
      let again = await leadLoop(root, { goal: followGoal2, lead, rounds: 0, timeoutMs, manifest, runId, emit, depth: 0, keyPrefix: `${kp}a${i + 1}`, iso, thread });
      // A revise during the follow-up: the lead re-plans and runs again (bounded).
      let againRequeues = 0;
      while (again.requeued && againRequeues < 3) {
        againRequeues += 1;
        const notes = (again.steers || []).filter((s) => s.revise).map((s) => `- ${s.from}: ${s.text}`).join('\n');
        followGoal2 = `${followGoal}\n\n<revision>\nThe human asked for a revision of this follow-up:\n${notes}\n</revision>`;
        again = await leadLoop(root, { goal: followGoal2, lead, rounds: 0, timeoutMs, manifest, runId, emit, depth: 0, keyPrefix: `${kp}a${i + 1}`, iso, thread });
      }
      if (again.requeued) again = { ...again, status: 'failed' };
      allTasks.push(...again.tasks);
      result = { ...again, tasks: allTasks, review: again.review, recap: again.recap || result.recap, remember: [...(result.remember || []), ...(again.remember || [])] };
      if (again.status === 'failed') break;
    }
    result.audit = audit;
  }

  // What the lead learned goes into the project memory, and the conversation is written down
  // (.headagent/conversations/<id>.md) for whoever continues it, on this machine or another. Both
  // happen before the end snapshot, so shipping commits them with the team's change.
  const learned = [];
  for (const fact of result.remember || []) { try { if (appendMemory(root, fact, lead.name).added) learned.push(fact); } catch { /* not fatal */ } }
  if (learned.length) send(root, { from: lead.name, to: '*', kind: 'status', text: `Added to the project memory (.headagent/memory.md):\n${learned.map((f) => `- ${f}`).join('\n')}`, data: { run: runId } });
  let conversationFile = null;
  try {
    const cur = readState(root).runs?.[runId] || {};
    // A recap the human edited in the file since is the starting point the lead saw; a new one replaces it.
    const recap = result.recap || conversationRecap(root, runId) || cur.recap || '';
    conversationFile = writeConversation(root, { ...cur, id: runId, status: result.status, review: result.review || '', recap, ended: nowIso() });
    updateRun(root, runId, (r) => { r.recap = truncate(recap, 4000); r.conversationFile = conversationFile; r.leadContinuity = thread.continuity || null; if (learned.length) r.learned = [...(r.learned || []), ...learned]; });
  } catch { /* the run itself is fine */ }

  // Messages to the lead that came after its last run of the turn (while the auditor checked, say)
  // wait for it: the next chat or turn gives them to it.
  let unread = [];
  try { unread = steerWatch(root, runId, lead.name, thread.steerFrom)().filter((m) => !m.data?.revise).map((m) => ({ from: m.from || 'human', text: truncate(m.text, 1500), at: m.ts || nowIso() })); } catch { /* best effort */ }
  let endSnapshot = null;
  if (baseSnapshot) { try { endSnapshot = snapshotCommit(root); } catch { /* see above */ } }
  const totals = updateRun(root, runId, (r) => {
    r.status = result.status;
    r.endSnapshot = endSnapshot;
    r.leadInbox = unread.length ? unread : null;
    r.leadVerdict = verdictOf(result.review);
    r.review = truncate(result.review || '', 4000);
    // Each turn's outcome, so the conversation can show every turn, not only the last review.
    r.turnResults = [...(r.turnResults || []).filter((t) => t.n !== fuN), { n: fuN, status: result.status, review: truncate(result.review || '', 3000), audit: audit ? (audit.ok ? audit.verdict || 'none' : 'failed') : null, ended: nowIso() }];
    if (r.audit && audit) r.audit = { ...r.audit, status: audit.ok ? audit.verdict || 'none' : 'failed' };
    r.ended = nowIso();
    r.owner = null;
    for (const n of Object.values(r.nodes)) if (!['done', 'failed'].includes(n.status)) { n.status = n.runs ? 'done' : 'idle'; n.task = null; }
  });
  // The report covers the whole run: earlier tasks (from the record) and this round's.
  const earlier = prev ? (prev.tasks || []).filter((x) => !result.tasks.some((t) => t.busId === x.id)).map((x) => ({ ...x, busId: x.id })) : [];
  const report = writeReport(root, { runId, goal, lead, manifest, ...result, tasks: [...earlier, ...result.tasks], run: totals, brief, briefQa: prev ? [] : briefQa, followUps: totals.followUps || [] });
  send(root, { from: lead.name, to: from, kind: 'result', text: `Team run ${result.status}: ${truncate(goal, 160)}\n\n${truncate(result.review || '', 3000)}`, data: { run: runId, status: result.status } });
  emit({ type: 'end', runId, status: result.status, report });
  return { ...result, runId, report, costUsd: totals.costUsd, conversationFile, learned };
}

/** The dashboard rows of a team: { nodes, order }. */
export function teamNodes(lead, manifest) {
  const flat = flattenTeam(lead);
  return {
    nodes: Object.fromEntries([
      ...(lead.auditor ? [[lead.auditor.name, { ...nodeRecord(lead.auditor, manifest), depth: 0, parent: null, last: true, prefix: '', auditor: true }]] : []),
      ...flat.map(({ node, depth, parent, last, prefix }) => [node.name, { ...nodeRecord(node, manifest), depth, parent, last, prefix }]),
    ]),
    order: [...(lead.auditor ? [lead.auditor.name] : []), ...flat.map((f) => f.node.name)],
  };
}

/**
 * Conversations written in this repository that this machine has no record of (they came with a
 * `git pull`: a teammate's, or yours from another computer): [{ id, goal, status, at }].
 */
export function repoConversations(root) {
  const local = readState(root).runs || {};
  return conversationIds(root).filter((id) => !local[id]).map((id) => {
    const c = readConversation(root, id);
    if (!c?.goal || !c.meta?.team) return null;
    const last = c.meta.followUps?.at(-1)?.at || c.meta.started;
    return { id, goal: c.goal, status: c.meta.status || 'unknown', at: last, turns: (c.meta.followUps?.length || 0) + 1, fromRepo: true };
  }).filter(Boolean);
}

/**
 * Take a conversation from its file into this machine's records, so it can be continued: the same
 * team, the turns so far, the recap and the last review. The lead has no session here, so its next
 * turn starts from the recap. Its earlier changes are already in the code: this turn ships alone.
 */
export function adoptConversation(root, id, { from = null } = {}) {
  const have = readState(root).runs?.[id];
  if (have) return have;
  const c = readConversation(root, id);
  if (!c?.goal || !c.meta?.team) throw new Error(`No conversation ${id} in ${conversationRel(id)}.`);
  const team = c.meta.team; // as the run recorded it (see runTeam)
  if (!team.agent || !Array.isArray(team.members)) throw new Error(`${conversationRel(id)} has no usable team.`);
  const manifest = manifestOf(root);
  return updateRun(root, id, (r) => {
    Object.assign(r, {
      kind: 'team', goal: c.goal, brief: c.brief, status: c.meta.status || 'done', from: c.meta.from || 'human',
      started: c.meta.started || nowIso(), ended: nowIso(), round: 1, rounds: 1, costUsd: 0,
      ...teamNodes(team, manifest),
      audit: team.auditor ? { status: 'pending', round: 0 } : null,
      tasks: [], followUps: c.meta.followUps || [], team, leadSession: null,
      review: c.review, leadVerdict: verdictOf(c.review), recap: c.recap,
      baseSnapshot: null, endSnapshot: null, adopted: nowIso(), conversationFile: conversationRel(id),
      // An older run of this machine (its record from its timeline): keep what the team did in it.
      ...(from?.id === id ? { tasks: from.tasks || [], turnResults: from.turnResults || [], costUsd: from.costUsd || 0, started: from.started || c.meta.started || nowIso() } : {}),
    });
  });
}

/** The conversation you were last in (the most recently active team run with a team), or null. */
export function latestConversation(root) {
  const at = (r) => Math.max(Date.parse(r.started || 0) || 0, Date.parse(r.ended || 0) || 0, Date.parse(r.followUps?.at(-1)?.at || 0) || 0);
  return Object.values(readState(root).runs || {}).filter((r) => r.kind === 'team' && r.team).sort((a, b) => at(b) - at(a))[0] || null;
}

/** Find a team run by id or a unique part of it. */
export function findConversation(root, want) {
  const runs = Object.values(readState(root).runs || {}).filter((r) => r.kind === 'team');
  return runs.find((r) => r.id === want) || runs.find((r) => r.id.includes(want)) || (adoptable(root, want) ? adoptConversation(root, want) : null);
}
const adoptable = (root, id) => { try { return Boolean(readConversation(root, id)?.meta?.team); } catch { return false; } };

/** A conversation to continue: the live record, a stopped one closed first, or one taken back from its file. */
function continuable(root, runId, from = null) {
  const rec = recoverRun(root, runId);
  if (rec) return rec;
  try { return adoptConversation(root, runId, { from }); } catch { return null; }
}

function nodeRecord(node, manifest) {
  return {
    name: node.name, agent: node.agent, model: node.model || null, ...(node.models ? { models: node.models } : {}), role: node.role || null, mode: node.mode,
    label: describeNode(node.models ? { agent: node.agent, model: `${node.model} +${node.models.length - 1}` } : node, manifest), status: 'idle', task: null, since: null, costUsd: 0, tokens: 0, runs: 0,
  };
}

/** The independent auditor checks the lead's signed-off result (read-only). */
async function runAudit(root, { goal, lead, tasks, review, manifest, runId, emit, timeoutMs, round }) {
  const a = lead.auditor;
  setNode(root, runId, a.name, { status: 'reviewing', task: `${lead.solo ? 'looking at the result' : `auditing ${lead.name}'s result`}${round > 1 ? ` (again)` : ''}` });
  updateRun(root, runId, (r) => { r.status = 'auditing'; if (r.audit) { r.audit.status = 'reviewing'; r.audit.round = round; } });
  emit({ type: 'audit', phase: 'start', auditor: a.name, round });
  const sink = logSink(root, runId, `${a.name}-audit-${round}`);
  setNode(root, runId, a.name, { log: sink.name });
  const r = await steerableRun(root, { runId, node: a, sink, emit }, lead.solo ? criticPrompt({ goal, report: review, critic: a }) : auditPrompt({ goal, lead, tasks, review, manifest, auditor: a }), {
    cwd: root, mode: 'check', timeoutMs, manifest, from: 'headagent', model: liveOverride(root, runId, a).model || a.model, effort: liveOverride(root, runId, a).effort, name: a.name,
  });
  if (r.requeued) {
    // A revise steer reached the auditor: there is no task to re-queue, so treat the audit as failed.
    setNode(root, runId, a.name, { status: 'failed', task: 'failed: re-queued mid-audit' });
    updateRun(root, runId, (r2) => { if (r2.audit) r2.audit.status = 'failed'; });
    emit({ type: 'audit', phase: 'end', auditor: a.name, verdict: null, ok: false });
    return { ok: false, verdict: null, findings: 0, output: 'audit aborted: the human asked for a revision', auditor: a.name };
  }
  const verdict = r.ok ? verdictOf(r.output) : null;
  const findings = (String(r.output || '').match(/^\s*\d+[.)]\s/gm) || []).length;
  setNode(root, runId, a.name, { status: !r.ok ? 'failed' : 'done', task: !r.ok ? `failed: ${truncate(r.error, 80)}` : `verdict ${verdict || 'none'}${verdict === 'CHANGES' ? `, ${findings} finding(s)` : ''}` }, r.usage || { costUsd: 0 });
  updateRun(root, runId, (r2) => { if (r2.audit) r2.audit.status = r.ok ? verdict || 'none' : 'failed'; });
  send(root, { from: a.name, to: '*', kind: 'audit', text: `Audit ${round}: ${verdict || (r.ok ? 'no verdict' : 'FAILED')}\n\n${truncate(r.ok ? r.output : r.error, 2000)}`, data: { run: runId, verdict } });
  emit({ type: 'audit', phase: 'end', auditor: a.name, verdict, ok: r.ok });
  return { ok: r.ok, verdict, findings, output: r.ok ? r.output : r.error, auditor: a.name };
}

/** Where an agent's raw output streams to, so `headagent top` can show what it is doing right now. */
function logSink(root, runId, key) {
  const name = `${slugify(key, 48)}.log`;
  const file = join(root, '.headagent', 'runs', runId, name);
  try { mkdirSync(join(root, '.headagent', 'runs', runId), { recursive: true }); writeFileSync(file, ''); } catch { /* best effort */ }
  return { name, write: (chunk) => { try { appendFileSync(file, chunk); } catch { /* best effort */ } } };
}

/** Steer messages for `name` in this run that arrived since the watch began. */
export function steerWatch(root, runId, name, from = logOffset(root)) {
  let offset = from;
  const next = () => {
    const r = readLogFrom(root, offset);
    offset = r.offset;
    return r.messages.filter((m) => m.kind === 'steer' && m.to === name && (!m.data?.run || m.data.run === runId));
  };
  next.offset = () => offset;
  return next;
}

const STEER_POLL_MS = () => Number(process.env.HEADAGENT_STEER_POLL_MS || 500);

/**
 * Run an agent of the team so it can be steered: the lead (planning / reviewing), a member on its
 * task, or the auditor. Each steer writes a marker into the agent's log, is recorded on the task
 * (t.steers) or the node, and is acknowledged on the bus.
 */
// What each agent is told about the run's access (only what is true for its CLI).
const ACCESS_NOTE = {
  ask: '\n\nPermissions in this run: when you need something your permissions do not cover (another command, an app such as Safari, a web page), just do it: headagent asks the human, who may allow it. If the answer is no, carry on without it and do not try another way.',
  full: '\n\nThe human gave this run full access: you may run any command and use any app, tool or website the task needs, without asking.',
};

async function steerableRun(root, { runId, node, sink, emit, task, sync, watch }, prompt, opts) {
  const nextSteers = watch || steerWatch(root, runId, node.name);
  // The run's access, now (it can change while the team works): full access lets writers do
  // anything; Claude Code asks the human through headagent's gate for what its mode does not cover.
  const access = normAccess(readState(root).runs?.[runId]?.access);
  const mode = modeFor(access, opts.mode);
  const asks = node.agent === 'claude' && mode !== 'yolo' && access !== 'safe';
  const note = !opts.resume && (mode === 'yolo' || asks) ? ACCESS_NOTE[access] || '' : '';
  opts = {
    ...opts, mode,
    ...(node.agent === 'claude' ? { skills: claudePluginSkills(root) } : {}),
    ...(node.agent === 'claude' && mode !== 'yolo' ? { approvals: { runId, node: node.name, task: task?.busId || null, waiting: () => pendingAsks(readState(root).runs?.[runId]).some((a) => a.node === node.name) } } : {}),
  };
  prompt += note;
  return runSteerable(node.agent, prompt, { ...opts, onOutput: sink.write }, {
    nextSteers,
    pollMs: STEER_POLL_MS(),
    onSteer({ steers, how }) {
      const at = new Date().toISOString();
      const recs = steers.map((s) => ({ from: s.from || 'human', text: s.text, at, how, revise: Boolean(s.data?.revise) }));
      for (const s of recs) sink.write(steerMarker(s));
      if (task) { task.steers = [...(task.steers || []), ...recs]; sync?.(); }
      updateRun(root, runId, (r) => {
        const n = r.nodes?.[node.name];
        if (n) n.steers = [...(n.steers || []), ...recs].slice(-20);
      });
      const what = how === 'revise' ? 'was stopped, re-queued and re-run with the message' : how === 'resume' ? 'stopped it and resumed its session with the message' : 'it had no session to resume yet (or its CLI cannot resume), so it was restarted with the message';
      try {
        send(root, { from: 'headagent', to: steers[0]?.from || '*', kind: 'status', text: `Steered ${node.name}${task?.busId ? ` on ${task.busId}` : ''}: ${what}.`, data: { run: runId, steer: true, revise: how === 'revise', agent: node.name, task: task?.busId, how } });
      } catch { /* the bus is best-effort here */ }
      emit?.({ type: 'steer', agent: node.name, task: task?.busId, how, steers: recs });
    },
    onContinue({ n, max }) {
      const text = `stopped at its step limit before finishing; continuing the same session (${n}/${max})`;
      sink.write(steerMarker({ from: 'headagent', text, at: new Date().toISOString(), how: 'continue' }));
      try { send(root, { from: 'headagent', to: '*', kind: 'status', text: `${node.name}${task?.busId ? ` on ${task.busId}` : ''} ${text}.`, data: { run: runId, agent: node.name, task: task?.busId, continue: n } }); } catch { /* best effort */ }
      emit?.({ type: 'continue', agent: node.name, task: task?.busId, n });
    },
  });
}

/** The run when it has a budget and has spent it (costs the CLIs report: Claude Code, OpenCode, Gemini…), else null. */
export function overBudget(root, runId) {
  const r = readState(root).runs?.[runId];
  return r?.budgetUsd > 0 && (r.costUsd || 0) >= r.budgetUsd ? { costUsd: r.costUsd || 0, budgetUsd: r.budgetUsd } : null;
}

/**
 * Wait for the human to approve the lead's plan (the dashboard's a / e keys, `headagent approve`,
 * or answerPlan from code). Resolves with { status: 'approved' | 'change' | 'cancelled', text }.
 */
async function awaitPlanApproval(root, { runId, lead, plan, planText, emit }) {
  updateRun(root, runId, (r) => {
    r.status = 'awaiting-approval';
    r.planApproval = { status: 'pending', tasks: plan.length, plan: truncate(planText, 4000), at: nowIso() };
  });
  setNode(root, runId, lead.name, { status: 'waiting', task: 'waiting for you to approve the plan' });
  send(root, { from: 'headagent', to: '*', kind: 'status', text: `${lead.name}'s plan (${plan.length} task(s)) waits for your approval: press a in the dashboard, or run \`headagent approve\` (--change "…" to ask for a change, --cancel to stop).`, data: { run: runId, approval: 'pending' } });
  emit({ type: 'plan-approval', phase: 'pending', runId, plan });
  for (;;) {
    const rec = readState(root).runs?.[runId];
    if (!rec || rec.ended) return { status: 'cancelled', text: 'the run was closed while the plan waited' };
    const a = rec.planApproval;
    if (a && a.status !== 'pending') {
      updateRun(root, runId, (r) => { r.status = a.status === 'approved' ? 'running' : 'planning'; });
      setNode(root, runId, lead.name, { status: 'idle', task: null });
      emit({ type: 'plan-approval', phase: a.status, runId, text: a.text || null });
      return a;
    }
    await new Promise((res) => setTimeout(res, STEER_POLL_MS()));
  }
}

/**
 * Answer a plan that waits for approval: { approve: true }, { change: 'text' } or { cancel: true }.
 * The run is the given one, or the latest one waiting.
 */
export function answerPlan(root, { runId, approve = false, change = null, cancel = false, reason = null, from = 'human' } = {}) {
  const runs = readState(root).runs || {};
  const run = runId ? runs[runId] : Object.values(runs).filter((r) => r.planApproval?.status === 'pending').sort((a, b) => String(b.updated).localeCompare(String(a.updated)))[0];
  if (!run) throw new Error(runId ? `No run "${runId}".` : 'No plan is waiting for approval.');
  if (run.planApproval?.status !== 'pending') throw new Error(`Run ${run.id} has no plan waiting for approval.`);
  if (!approve && !cancel && !change?.trim()) throw new Error('Approve, cancel, or say what to change.');
  const status = cancel ? 'cancelled' : approve ? 'approved' : 'change';
  const text = status === 'change' ? change.trim() : (reason || null);
  updateRun(root, run.id, (r) => { r.planApproval = { ...r.planApproval, status, text, from, answered: nowIso() }; });
  send(root, { from, to: '*', kind: 'status', text: status === 'approved' ? `${from} approved the plan.` : status === 'cancelled' ? `${from} cancelled the run before it started${text ? `: ${text}` : ''}.` : `${from} asked the lead to change the plan: ${text}`, data: { run: run.id, approval: status } });
  return { runId: run.id, status };
}

/** Quality gates: shell commands every write task must pass ("npm test"), from a list or "a, b". */
export function gateList(g) {
  const list = Array.isArray(g) ? g : typeof g === 'string' ? g.split(/\s*(?:,|&&)\s*/) : [];
  return list.map((x) => String(x).trim()).filter(Boolean);
}

const GATE_RETRIES = () => Math.max(0, Number(process.env.HEADAGENT_GATE_RETRIES ?? 1));

/** Run one gate command in a folder: { ok, code, output } with the end of its output. */
export function runGate(cmd, cwd, { timeoutMs = Number(process.env.HEADAGENT_GATE_TIMEOUT_MS || 60 * 60_000) } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try { child = spawn(cmd, { cwd, shell: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, CI: process.env.CI || '1' } }); } catch (e) { resolve({ ok: false, code: null, output: e.message }); return; }
    const add = (d) => { out = (out + d).slice(-20_000); };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const timer = setTimeout(() => { add(`\n[headagent] gate timed out after ${Math.round(timeoutMs / 1000)}s`); child.kill('SIGKILL'); }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, code: null, output: `${out}\n${e.message}` }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, code, output: out.trim() }); });
  });
}

/** Run every gate in order; the first that fails stops the rest. */
async function runGates(gates, cwd) {
  for (const cmd of gates) {
    const r = await runGate(cmd, cwd);
    if (!r.ok) return { ok: false, cmd, code: r.code, output: gateOutput(r.output) };
  }
  return { ok: true };
}

/** What a member needs of a failed gate: the compiler's error lines (they may be far up), then the end. */
export function gateOutput(text) {
  const lines = text.split('\n').map((l) => (l.length > 400 ? `${l.slice(0, 397)}…` : l)); // compiler command lines run to pages
  const errors = [...new Set(lines.filter((l) => /\berror:/.test(l)))].slice(0, 20);
  return truncate([...errors, ...(errors.length ? ['', 'End of the output:'] : []), ...lines.slice(-40)].join('\n'), 4000);
}

/**
 * The session a member's next task continues, so it remembers its earlier work in this run. Only
 * from the same folder (CLIs keep sessions per folder, so not from or in a worktree) and the same
 * CLI, and never for a member that takes tasks side by side (two tasks cannot share a session).
 */
function memberSession(root, runId, node, manifest, isolated) {
  if (isolated || (node.parallel || 1) > 1 || process.env.HEADAGENT_MEMBER_SESSIONS === '0') return undefined;
  const w = readState(root).runs?.[runId]?.nodes?.[node.name]?.work;
  if (!w?.session || w.agent !== node.agent || w.cwd !== root) return undefined;
  try { return getRunner(node.agent, manifest).resumable ? w.session : undefined; } catch { return undefined; }
}

/** A failure that comes from the session, not the task: it would fail every task that continues it. */
const deadSession = (r) => /start a new session|prompt is too long|context (?:window|length)/i.test(`${r.error || ''}\n${String(r.output || '').slice(0, 600)}`);

/** A member's finished tasks in this run, for one that cannot continue its session. */
function earlierWork(root, runId, node, busId) {
  return (readState(root).runs?.[runId]?.tasks || []).filter((x) => x.assignee === node.name && x.id !== busId && x.status === 'done' && x.result)
    .slice(-4).map((x) => `### ${x.id} ${x.title}\n${truncate(x.result, 1500)}`).join('\n\n');
}

function setNode(root, runId, name, patch, usage) {
  updateRun(root, runId, (r) => {
    const n = r.nodes?.[name];
    if (!n) return;
    if (patch.status && patch.status !== n.status) n.since = nowIso();
    Object.assign(n, patch);
    if (usage) {
      n.runs += 1;
      if (usage.costUsd) { n.costUsd += usage.costUsd; r.costUsd = (r.costUsd || 0) + usage.costUsd; }
      n.tokens += (usage.inputTokens || 0) + (usage.outputTokens || 0);
    }
  });
}

/** Messages that reached the lead after its last run of a turn, for its next prompt. */
function inboxText(msgs) {
  if (!msgs?.length) return '';
  return `\n\nAfter your last review the human also wrote to you (you had not seen it yet):\n<messages-while-you-waited>\n${msgs.map((m) => `- ${m.from}: ${m.text}`).join('\n')}\n</messages-while-you-waited>`;
}

/** A lead's prompt with the messages the human sent it while it was waiting. */
function withWaited(prompt, msgs) {
  if (!msgs?.length) return prompt;
  return `${prompt}\n\n<messages-while-you-waited>\nThe human wrote to you while you were waiting for your team. Take it into account now:\n${msgs.map((m) => `- ${m.from || 'human'}: ${truncate(m.text, 1500)}`).join('\n')}\n</messages-while-you-waited>`;
}

/** One lead with its members: plan → execute waves → review ⟲ follow-ups. Recurses for sub-teams. */
async function leadLoop(root, { goal, title = null, lead, rounds, timeoutMs, manifest, runId, emit, depth, keyPrefix = '', iso = false, thread = { session: null }, approve = false }) {
  if (lead.solo) {
    // One maker: the whole goal is its one task, in the session it keeps for the conversation.
    thread.steerFrom ??= logOffset(root);
    updateRun(root, runId, (r) => { r.status = 'running'; });
    const first = !title && !thread.digest; // a fix or a later turn is just the next message
    const said = goal.split('\n').find((l) => l.trim()) || goal;
    const plan = [{ key: `${keyPrefix}t1`, title: title || truncate(said.trim(), 120), assignee: lead.name, mode: 'write', dependsOn: [], prompt: first ? makerPrompt({ request: goal, memory: projectMemory(root), skills: lead.agent === 'claude' ? '' : skillsIndex(root, lead.agent) }) : goal }];
    const tasks = await execute(root, { tasks: plan, lead, timeoutMs, manifest, runId, emit, rounds: 0, depth, thread });
    const t = tasks.at(-1);
    return { status: t.status === 'done' ? 'done' : 'failed', tasks, review: t.result || t.error || '', plan, recap: '', remember: [] };
  }
  const top = depth === 0;
  let leadRuns = 0;
  let resumable = false;
  try { resumable = Boolean(getRunner(lead.agent, manifest).resumable); } catch { /* unknown agent: runAgent reports it */ }
  // Messages for the lead that arrive while it waits (its members work, the auditor checks) are read
  // from where its last run stopped listening, and given to it when it runs next.
  thread.steerFrom ??= logOffset(root);
  const runLead = async (status, task, basePrompt, mode = 'read') => {
    const watch = steerWatch(root, runId, lead.name, thread.steerFrom);
    const waited = watch().filter((m) => !m.data?.revise);
    const prompt = withWaited(basePrompt, waited);
    if (waited.length) send(root, { from: 'headagent', to: waited[0].from || '*', kind: 'status', text: `${lead.name} gets your message${waited.length > 1 ? 's' : ''} now, as it ${status === 'reviewing' ? 'reviews' : 'plans'}.`, data: { run: runId, steer: true, agent: lead.name } });
    const sink = logSink(root, runId, `${keyPrefix || ''}${lead.name}-${status}-${++leadRuns}`);
    setNode(root, runId, lead.name, { status, task, log: sink.name });
    if (top) updateRun(root, runId, (r) => { r.status = status; });
    emit({ type: 'lead', lead: lead.name, status });
    const live = liveOverride(root, runId, lead);
    const opts = { cwd: root, mode, timeoutMs, manifest, from: 'headagent', model: live.model || lead.model, effort: live.effort, name: lead.name };
    // One session for the lead: plan, review, follow-ups and chats continue the same conversation.
    const resume = resumable && thread.session ? thread.session : undefined;
    // Without its session (a CLI that cannot resume, or none yet), a lead continuing a conversation
    // reads the summary of it first.
    const withHistory = (p) => (thread.digest ? `<conversation-so-far>\n${thread.digest()}\n</conversation-so-far>\n\n${p}` : p);
    let r = await steerableRun(root, { runId, node: lead, sink, emit, watch }, resume ? prompt : withHistory(prompt), { ...opts, resume });
    // How the lead's turn began: it continued its session, or started from the summary (or anew).
    if (top && !thread.continuity && (r.ok || !resume)) thread.continuity = resume ? 'session' : thread.digest ? 'summary' : 'new';
    if (resume && !r.ok && !r.requeued && !r.stopped) {
      // Its session is gone (expired, another machine, a different CLI version): start fresh, from
      // the conversation so far when there is one.
      send(root, { from: 'headagent', to: '*', kind: 'status', text: `Could not resume ${lead.name}'s session (${truncate(r.error || 'no answer', 120)}); it starts fresh${thread.digest ? ' from a summary of the conversation' : ''}.`, data: { run: runId } });
      thread.session = null;
      if (top) thread.continuity = 'summary';
      const usage = r.usage;
      r = await steerableRun(root, { runId, node: lead, sink, emit, watch }, withHistory(prompt), opts);
      if (usage?.costUsd) r.usage = { ...(r.usage || {}), costUsd: (r.usage?.costUsd || 0) + usage.costUsd };
    }
    thread.steerFrom = watch.offset();
    if (r.requeued) return r; // the lead was re-queued: nothing else may happen
    if (r.session) {
      thread.session = r.session;
      if (top) updateRun(root, runId, (x) => { x.leadSession = r.session; });
    }
    setNode(root, runId, lead.name, { status: r.ok ? 'idle' : 'failed', task: r.ok ? null : `failed: ${truncate(r.error, 80)}`, ...(r.session ? { session: r.session } : {}) }, r.usage || { costUsd: 0 });
    return r;
  };

  // 1. plan
  const planned = await runLead('planning', 'splitting the goal into tasks', planPrompt({ goal, lead, manifest, iso, skills: skillsIndex(root), memory: projectMemory(root) }));
  if (planned.requeued) return { requeued: true, status: 'requeued', tasks: [], review: planned.output || '', plan: null, steers: planned.steers, requeuedSeqs: planned.requeuedSeqs };
  if (!planned.ok) return { status: 'failed', tasks: [], review: `Lead ${lead.name} failed to plan: ${planned.error}`, plan: null };
  const toPlan = (output) => {
    let p = parsePlan(output, lead);
    if (p && keyPrefix) p = p.map((t) => ({ ...t, key: `${keyPrefix}${t.key}`, dependsOn: t.dependsOn.map((d) => `${keyPrefix}${d}`) }));
    if (p?.length) return p;
    const builder = lead.members.find((m) => m.mode !== 'read') || lead.members[0];
    send(root, { from: lead.name, to: '*', kind: 'status', text: `${lead.name} gave no parseable plan; assigning the whole goal to ${builder.name}.` });
    return [{ key: `${keyPrefix}t1`, title: truncate(goal, 120), assignee: builder.name, mode: builder.mode === 'read' ? 'read' : 'write', dependsOn: [], prompt: `${goal}\n\nNotes from the lead:\n${truncate(output, 3000)}` }];
  };
  let plan = toPlan(planned.output);
  const planText = (p) => p.map((t) => `${t.key} → ${t.assignee}${t.model ? ` on ${t.model}` : ''}${t.dependsOn.length ? ` after ${t.dependsOn.join(',')}` : ''} (${t.mode}): ${t.title}`).join('\n');
  const announce = (p) => send(root, { from: lead.name, to: '*', kind: 'plan', text: `Plan, ${p.length} task(s): ${p.map((t) => `${t.title} → ${t.assignee}`).join(' · ')}\n\n${planText(p)}`, data: { run: runId } });
  announce(plan);

  // Plan approval (--approve-plan): nothing runs until the human approves the plan. A requested
  // change goes back to the lead, which writes the plan again; a cancel ends the turn here.
  if (top && approve) {
    for (let changes = 0; ; changes++) {
      const answer = await awaitPlanApproval(root, { runId, lead, plan, planText: planText(plan), emit });
      if (answer.status === 'approved') break;
      if (answer.status === 'cancelled' || changes >= 5) {
        const why = answer.status === 'cancelled' ? `The plan was not approved${answer.text ? `: ${answer.text}` : ''}. Nothing was run.` : 'The plan was changed five times without being approved. Nothing was run.';
        return { status: 'cancelled', tasks: [], review: why, plan };
      }
      const re = await runLead('planning', 'revising the plan', `${planPrompt({ goal, lead, manifest, iso, skills: skillsIndex(root), memory: projectMemory(root) })}\n\n<your-previous-plan>\n${planText(plan)}\n</your-previous-plan>\n\nThe human reviewed that plan before anything ran and asked for this change:\n<plan-change>\n${answer.text}\n</plan-change>\n\nWrite the whole plan again with the change, in the same JSON format.`);
      if (re.requeued) return { requeued: true, status: 'requeued', tasks: [], review: re.output || '', plan: null, steers: re.steers, requeuedSeqs: re.requeuedSeqs };
      if (!re.ok) return { status: 'failed', tasks: [], review: `Lead ${lead.name} failed to revise the plan: ${re.error}`, plan };
      plan = toPlan(re.output);
      announce(plan);
    }
  }

  if (top) updateRun(root, runId, (r) => { r.status = 'running'; });
  const all = [];
  let round = 1;
  let review = '';
  let recap = '';
  const remember = [];
  let status = 'done';
  for (;;) {
    const tasks = await execute(root, { tasks: plan, lead, timeoutMs, manifest, runId, emit, rounds, depth, iso });
    all.push(...tasks);
    // 3. review
    const rv = await runLead('reviewing', `reviewing round ${round}`, reviewPrompt({ goal, lead, tasks: all, round, rounds, manifest, memory: projectMemory(root) }), 'check');
    if (rv.requeued) return { requeued: true, status: 'requeued', tasks: all, review: '', plan, steers: rv.steers, requeuedSeqs: rv.requeuedSeqs };
    if (!rv.ok) { review = `Lead review failed: ${rv.error}`; status = 'failed'; break; }
    const notes = splitReview(rv.output);
    review = notes.review;
    if (notes.recap) recap = notes.recap;
    remember.push(...notes.remember);
    const verdict = verdictOf(review);
    send(root, { from: lead.name, to: '*', kind: 'review', text: `Round ${round} review: ${verdict || 'no verdict'}\n\n${truncate(review, 2000)}`, data: { run: runId, verdict } });
    status = verdict === 'APPROVE' ? 'approved' : verdict === 'CHANGES' ? 'changes-requested' : all.some((t) => t.status === 'failed') ? 'failed' : 'done';
    if (verdict !== 'CHANGES' || round > rounds) break;
    const follow = parsePlan(review, lead);
    if (!follow?.length || overBudget(root, runId)) break;
    round += 1;
    if (top) updateRun(root, runId, (r) => { r.round = round; });
    plan = follow.map((t) => ({ ...t, key: `r${round}${t.key}`, dependsOn: t.dependsOn.map((d) => `r${round}${d}`) }));
  }
  return { status, tasks: all, review, plan, recap, remember };
}

/**
 * Run a plan's tasks: parallel when independent, one task per member at a time (or `parallel` of
 * them, for a member that has it). Writers run one
 * at a time, unless worktrees are on: then each leaf writer gets its own worktree and writers run
 * in parallel. A sub-team's write task still works in the main tree, so it runs alone.
 */
async function execute(root, { tasks: plan, lead, timeoutMs, manifest, runId, emit, rounds, depth, iso = false, thread = null }) {
  const tasks = plan.map((t) => ({ ...t, status: 'waiting' }));
  const byKey = Object.fromEntries(tasks.map((t) => [t.key, t]));
  for (const t of tasks) {
    const bus = createTask(root, {
      title: t.title, description: t.prompt, assignee: t.assignee, from: lead.name, mode: t.mode,
      dependsOn: t.dependsOn.map((d) => byKey[d].busId).filter(Boolean),
    });
    t.busId = bus.id;
  }
  const syncTasks = () => updateRun(root, runId, (r) => {
    const keep = (r.tasks || []).filter((x) => !tasks.some((t) => t.busId === x.id));
    r.tasks = [...keep, ...tasks.map((t) => ({
      id: t.busId, key: t.key, title: t.title, assignee: t.assignee, model: t.model || null, lead: lead.name, mode: t.mode, status: t.status,
      dependsOn: t.dependsOn.map((d) => byKey[d].busId), startedAt: t.startedAt || null, durationMs: t.durationMs || null,
      prompt: truncate(t.prompt || '', 4000), result: t.result ? truncate(t.result, 4000) : null, log: t.log || null, merge: t.merge?.note || null, patch: t.patch || null, session: t.session || null, agent: (lead.solo ? lead : lead.members.find((m) => m.name === t.assignee))?.agent || null,
      steers: t.steers?.length ? t.steers.map((s) => ({ ...s, text: truncate(s.text, 1000) })) : null,
    }))];
  });
  syncTasks();
  if (!lead.solo) setNode(root, runId, lead.name, { status: 'supervising', task: `${tasks.length} task(s) assigned` });
  for (const m of lead.members) {
    const mine = tasks.filter((t) => t.assignee === m.name);
    if (mine.length) setNode(root, runId, m.name, { status: 'waiting', task: `${mine[0].busId} ${mine[0].title}` });
  }

  const resetTask = (t) => {
    t.status = 'waiting';
    t.result = undefined;
    t.error = undefined;
    t.durationMs = undefined;
    t.startedAt = undefined;
    t.log = undefined;
    t.merge = undefined;
    t.patch = undefined;
    t.isolated = undefined;
  };
  const requeueTask = (t, note, seqs) => {
    t.requeuedSeqs = new Set([...(t.requeuedSeqs || []), ...(seqs || [])]);
    t.requeues = (t.requeues || 0) + 1;
    if (t.requeues > 3) {
      t.status = 'failed';
      t.error = `re-queued ${t.requeues - 1} times already`;
      t.result = `FAILED: ${t.error}`;
      syncTasks();
      return t;
    }
    if (note) t.prompt = `${t.prompt}\n\n<revision>\n${note}\n</revision>`;
    resetTask(t);
    // Dependents already ran on the old result: put them back too (a running one finishes).
    for (const d of tasks) {
      if (!d.dependsOn.includes(t.key)) continue;
      if (d.status === 'running') continue;
      d.requeuedSeqs = new Set([...(d.requeuedSeqs || []), ...(seqs || [])]);
      d.prompt = `${d.prompt}\n\n<revision>\n${t.busId} was re-queued for a revision:\n${truncate(note || '(see the revision on ' + t.busId + ')', 300)}\n</revision>`;
      resetTask(d);
    }
    syncTasks();
    return t;
  };
  const running = new Map();
  // Tasks each member works on now; a member takes up to `parallel` of them at once (default one).
  const busy = new Map();
  const free = (name) => (busy.get(name) || 0) < (lead.members.find((m) => m.name === name)?.parallel || 1);
  let reviseOffset = logOffset(root);
  for (;;) {
    // A revise steer for a task that is not running (waiting/done/failed) re-queues it.
    // A running task is handled by runTask itself (it aborts the CLI).
    const rr = readLogFrom(root, reviseOffset);
    reviseOffset = rr.offset;
    for (const m of rr.messages) {
      if (m.kind !== 'steer' || !m.data?.revise) continue;
      const t = tasks.find((x) => x.assignee === m.to && x.status !== 'running' && !(x.requeuedSeqs || new Set()).has(m.seq));
      if (!t) continue;
      requeueTask(t, `The human asked for a revision of this task:\n- ${m.from}: ${m.text}`, [m.seq]);
    }
    // Over the run's budget: start nothing new. Running tasks finish; the rest are skipped with the reason.
    const spent = overBudget(root, runId);
    if (spent) {
      const why = `skipped: the run reached its budget ($${spent.costUsd.toFixed(2)} of $${spent.budgetUsd.toFixed(2)})`;
      const left = tasks.filter((t) => t.status === 'waiting');
      for (const t of left) {
        t.status = 'skipped';
        t.error = why;
        try { completeTask(root, lead.name, t.busId, { result: why, failed: true }); } catch { /* ignore */ }
      }
      if (left.length) {
        try { send(root, { from: 'headagent', to: '*', kind: 'status', text: `Budget reached: $${spent.costUsd.toFixed(2)} of $${spent.budgetUsd.toFixed(2)}. ${left.length} task(s) not started.`, data: { run: runId, budget: true } }); } catch { /* not fatal */ }
        emit?.({ type: 'budget', costUsd: spent.costUsd, budgetUsd: spent.budgetUsd, skipped: left.length });
      }
    }
    for (const t of tasks) {
      if (t.status === 'waiting' && t.dependsOn.some((d) => ['failed', 'skipped'].includes(byKey[d].status))) {
        t.status = 'skipped';
        t.error = `skipped: depends on ${t.dependsOn.filter((d) => byKey[d].status !== 'done').join(', ')}, which did not finish`;
        try { completeTask(root, lead.name, t.busId, { result: t.error, failed: true }); } catch { /* ignore */ }
      }
    }
    const kindOf = (t) => (t.mode === 'read' ? 'read' : iso && !lead.members.find((m) => m.name === t.assignee)?.members.length ? 'isolated' : 'main');
    const active = [...running.keys()].map((k) => kindOf(byKey[k]));
    for (const t of tasks) {
      if (t.status !== 'waiting' || !free(t.assignee)) continue;
      if (!t.dependsOn.every((d) => byKey[d].status === 'done')) continue;
      const kind = kindOf(t);
      if (kind === 'main' && active.some((k) => k !== 'read')) continue; // a main-tree writer runs alone
      if (kind === 'isolated' && active.includes('main')) continue;
      active.push(kind);
      t.isolated = kind === 'isolated';
      busy.set(t.assignee, (busy.get(t.assignee) || 0) + 1);
      t.status = 'running';
      t.startedAt = nowIso();
      const p = runTask(root, { t, byKey, lead, timeoutMs, manifest, runId, emit, rounds, depth, sync: syncTasks, iso, requeueTask, thread })
        .finally(() => { running.delete(t.key); busy.set(t.assignee, Math.max(0, (busy.get(t.assignee) || 1) - 1)); syncTasks(); });
      running.set(t.key, p);
    }
    syncTasks();
    if (!running.size) break;
    await Promise.race(running.values());
  }
  return tasks;
}

async function runTask(root, { t, byKey, lead, timeoutMs, manifest, runId, emit, rounds, depth, sync, iso = false, requeueTask, thread = null }) {
  const node = lead.solo ? lead : lead.members.find((m) => m.name === t.assignee);
  // A member with several models runs this task on the one the lead picked for it, unless you
  // changed its model while the team works.
  const live = liveOverride(root, runId, node);
  const model = live.model || t.model || node.model;
  try { claimTask(root, node.name, t.busId); } catch { /* already claimed */ }
  setNode(root, runId, node.name, { status: 'working', task: `${t.busId} ${t.title}`, ...(node.models ? { model, label: describeNode({ agent: node.agent, model }, manifest) } : {}) });
  emit({ type: 'task', phase: 'start', task: t, member: node.name });
  const depResults = t.dependsOn.map((d) => byKey[d]).map((d) => `### ${d.busId} ${d.title} (by ${d.assignee})\n${truncate(d.result || '', 4000)}`).join('\n\n');
  const msgs = inbox(root, node.name, { peek: true }).filter((m) => m.kind === 'message').slice(-5)
    .map((m) => `${m.from}: ${truncate(m.text, 800)}`).join('\n');

  let ok; let output; let error; let usage;
  const started = Date.now();
  if (node.members.length) {
    // Sub-team: this member leads its own team on the task.
    const sub = await leadLoop(root, { goal: `${t.title}\n\n${t.prompt}${depResults ? `\n\nContext:\n${depResults}` : ''}`, lead: node, rounds: Math.min(rounds, 1), timeoutMs, manifest, runId, emit, depth: depth + 1, iso });
    if (sub.requeued) {
      const notes = (sub.steers || []).filter((s) => s.revise).map((s) => `- ${s.from}: ${s.text}`).join('\n');
      return requeueTask(t, `The human asked for a revision of this sub-team task:\n${notes}`, sub.requeuedSeqs);
    }
    ok = !['failed'].includes(sub.status);
    output = `Sub-team ${node.name} finished: ${sub.status}\n\n${sub.review}`;
    error = ok ? undefined : sub.review;
  } else {
    let wt = null;
    if (t.isolated) {
      try { wt = createWorktree(root, `${runId.slice(-24)}-${t.key}`); } catch (e) {
        send(root, { from: 'headagent', to: lead.name, kind: 'status', text: `Could not create a worktree for ${t.busId} (${truncate(e.message, 160)}); it runs in the main tree.`, data: { run: runId } });
      }
    }
    const sink = logSink(root, runId, `${t.busId}-${node.name}`);
    t.log = sink.name;
    // A writer in the main tree runs alone, so the change since now is all its own: keep it for the Diff tab.
    let base = null;
    if (!wt && t.mode !== 'read' && isGitRepo(root)) { try { base = snapshotCommit(root); } catch { /* not fatal */ } }
    setNode(root, runId, node.name, { log: sink.name });
    sync?.();
    // Steering: a 'steer' message for this member stops its CLI and resumes the same session with it
    // (same log, same worktree, usage adds up); t.steers records each one for the dashboard.
    const where = wt ? wt.path : root;
    const rec = readState(root).runs?.[runId] || {};
    const auto = t.mode === 'write' && Boolean(rec.autoGates) && !rec.gates?.length;
    const buildGate = auto && Boolean(await xcodeGate(where).catch(() => null));
    // The maker gets the human's words as they are. What was said to it while its critic looked comes
    // with them; without its session it reads the conversation so far first.
    const watch = lead.solo ? steerWatch(root, runId, node.name, thread.steerFrom) : undefined;
    const waited = watch ? watch().filter((m) => !m.data?.revise) : [];
    const words = withWaited(t.prompt, waited);
    const promptFor = (resumed) => lead.solo ? (!resumed && thread.digest && !words.includes('<headagent-note>') ? `<conversation-so-far>\n${thread.digest()}\n</conversation-so-far>\n\n${makerPrompt({ request: words, memory: projectMemory(root), skills: node.agent === 'claude' ? '' : skillsIndex(root, node.agent) })}` : words) : memberPrompt({ task: t, node: { ...node, model }, lead, depResults, messages: msgs, isolated: Boolean(wt), skills: skillsIndex(root, node.agent), memory: projectMemory(root), buildGate, resumed, earlier: resumed ? '' : earlierWork(root, runId, node, t.busId) });
    // A read task may still run the tests to verify (check mode), but never edits.
    const opts = { cwd: where, busRoot: root, mode: t.mode === 'read' ? 'check' : t.mode, timeoutMs, manifest, from: lead.name, model, effort: live.effort, name: node.name };
    const canResume = () => { try { return getRunner(node.agent, manifest).resumable; } catch { return false; } };
    const prior = lead.solo ? (canResume() && thread.session) || undefined : memberSession(root, runId, node, manifest, Boolean(wt));
    let r = await steerableRun(root, { runId, node, sink, emit, task: t, sync, watch }, promptFor(Boolean(prior)), { ...opts, resume: prior });
    // Its session is gone (expired, another machine) so it never started, or the session itself
    // cannot go on (full, or the model asks for a new one): start fresh. A task that did work and
    // then failed for another reason is not run twice.
    const neverStarted = !r.usage?.outputTokens && (r.durationMs || 0) < 60_000;
    if (prior && !r.ok && !r.stopped && !r.requeued && (neverStarted || deadSession(r))) {
      if (lead.solo) thread.digest ??= () => conversationDigest(root, { ...readState(root).runs[runId], id: runId });
      r = await steerableRun(root, { runId, node, sink, emit, task: t, sync, watch }, promptFor(false), opts);
      if (lead.solo) thread.continuity = 'summary';
    }
    if (lead.solo) {
      thread.steerFrom = watch.offset();
      thread.continuity ??= prior ? 'session' : thread.digest ? 'summary' : 'new';
      if (r.session) { thread.session = r.session; updateRun(root, runId, (x) => { x.leadSession = r.session; }); }
    }
    if (r.requeued) {
      // The human asked for a revision: drop the worktree, release the files and put the task back.
      if (wt) { try { removeWorktree(root, wt); } catch { /* ignore */ } }
      try { releaseFiles(root, node.name); } catch { /* ignore */ }
      const notes = (r.steers || []).filter((s) => s.revise).map((s) => `- ${s.from}: ${s.text}`).join('\n');
      return requeueTask(t, `The human asked for a revision of this task:\n${notes}`, r.requeuedSeqs);
    }
    ({ ok, output, error, usage } = r);
    // Stopped at a refused command (a build tool, the web) without doing the job: that is not done.
    const refused = stoppedAtRefusal(r);
    if (refused) {
      ok = false;
      error = `stopped at a refused command: ${refused}. Give the run more access (Conversation → /models → What agents may do), then continue.`;
      send(root, { from: 'headagent', to: lead.name, kind: 'message', text: `${t.busId} is blocked: ${node.name} was refused ${refused} and stopped. The human can give the run more access with /models.`, data: { run: runId, task: t.busId, blocked: true } });
    }
    if (r.session) t.session = r.session; // for its next task, and so you can talk to it about this task afterwards
    // Quality gates: a write task is done only when the gate commands pass where it worked. On a
    // failure the member gets the output and fixes it (in its session where the CLI can resume).
    let gates = t.mode === 'write' ? rec.gates || [] : [];
    if (ok && auto) { const cmd = await xcodeGate(where).catch(() => null); gates = cmd ? [cmd] : []; }
    for (let attempt = 0; ok && gates.length; attempt++) {
      const g = await runGates(gates, where);
      if (!g.ok && auto && !isBuildFailure(g)) {
        // Not the code: this machine could not build at all. Say so, and let the work stand.
        t.gate = { ok: null, cmd: g.cmd, attempts: attempt + 1 };
        output = `${output || ''}\n\n[headagent] The Xcode build check could not run here (exit ${g.code ?? 'none'}), so this work is NOT proven to build:\n${truncate(g.output, 800)}`;
        send(root, { from: 'headagent', to: '*', kind: 'status', text: `${t.busId}: the Xcode build check could not run on this machine (exit ${g.code ?? 'none'}): ${truncate(g.output, 300)}`, data: { run: runId, task: t.busId, gate: 'skip' } });
        break;
      }
      t.gate = g.ok ? { ok: true, attempts: attempt + 1 } : { ok: false, cmd: g.cmd, attempts: attempt + 1 };
      if (g.ok) {
        send(root, { from: 'headagent', to: '*', kind: 'status', text: `${t.busId} passed its gates (${gates.join(', ')}).`, data: { run: runId, task: t.busId, gate: 'pass' } });
        break;
      }
      const failure = `The quality gate \`${g.cmd}\` failed (exit ${g.code ?? 'none'}) after your work:\n\n\`\`\`\n${g.output}\n\`\`\``;
      if (attempt >= GATE_RETRIES()) {
        ok = false;
        error = `quality gate \`${g.cmd}\` failed${attempt ? ` after ${attempt} fix attempt(s)` : ''}`;
        output = `${output || ''}\n\n[headagent] ${failure}`;
        send(root, { from: 'headagent', to: lead.name, kind: 'status', text: `${t.busId} failed its gate \`${g.cmd}\`; the task counts as failed.`, data: { run: runId, task: t.busId, gate: 'fail' } });
        break;
      }
      send(root, { from: 'headagent', to: node.name, kind: 'status', text: `${t.busId}: gate \`${g.cmd}\` failed; ${node.name} fixes it (${attempt + 1}/${GATE_RETRIES()}).`, data: { run: runId, task: t.busId, gate: 'retry' } });
      const runner = (() => { try { return getRunner(node.agent, manifest); } catch { return null; } })();
      const resume = runner?.resumable && t.session ? t.session : undefined;
      const fix = `${failure}\n\nFix the cause (not the gate), make sure \`${g.cmd}\` passes, then report again as before.`;
      const again = await steerableRun(root, { runId, node, sink, emit, task: t, sync }, resume ? fix : `${promptFor(false)}\n\n${fix}`, {
        cwd: where, busRoot: root, mode: t.mode, timeoutMs, manifest, from: lead.name, model, effort: live.effort, name: node.name, resume,
      });
      if (again.session) t.session = again.session;
      if (again.requeued) { ok = false; error = 'a revision was asked for while it fixed the gate; the lead hands it out again'; break; }
      if (again.usage) usage = { ...(usage || {}), costUsd: (usage?.costUsd || 0) + (again.usage.costUsd || 0), inputTokens: (usage?.inputTokens || 0) + (again.usage.inputTokens || 0), outputTokens: (usage?.outputTokens || 0) + (again.usage.outputTokens || 0) };
      ({ ok, error } = again);
      if (again.output) output = again.output;
    }
    if (base) {
      try {
        const d = diffSince(root, base);
        t.change = changeSize(d);
        if (d.files.length) { t.patch = `${t.busId}.patch`; writeText(join(root, '.headagent', 'runs', runId, t.patch), d.patch); }
      } catch { /* the diff is a nicety */ }
    }
    if (wt) {
      if (auto) removeGateBuild(wt.path);
      const merged = mergeWorktree(root, wt, { ok, runId, t });
      if (merged.note) output = `${output || ''}\n\n[headagent] ${merged.note}`;
      if (!merged.ok) { ok = false; error = merged.note; }
      t.merge = merged;
    }
  }
  t.durationMs = Date.now() - started;
  t.status = ok ? 'done' : 'failed';
  t.result = ok ? output : `FAILED: ${error}${output ? `\n\n${output}` : ''}`;
  t.error = ok ? undefined : error;
  sync?.();
  try { releaseFiles(root, node.name); } catch { /* ignore */ }
  try { completeTask(root, node.name, t.busId, { result: t.result, failed: !ok }); } catch { /* ignore */ }
  setNode(root, runId, node.name, { status: ok ? 'done' : 'failed', task: `${t.busId} ${t.title}`, ...(t.session ? { session: t.session, work: ok && !t.isolated ? { session: t.session, agent: node.agent, cwd: root } : null } : {}) }, node.members.length ? null : (usage || { costUsd: 0 }));
  emit({ type: 'task', phase: 'end', task: t, member: node.name });
  return t;
}

/** Bring a finished worktree task's changes into the main tree, then remove the worktree. */
function mergeWorktree(root, wt, { ok, runId, t }) {
  try {
    const diff = worktreePatch(wt);
    if (!diff.files.length) return { ok: true, files: [], note: 'worked in its own worktree; no file changes to merge' };
    t.patch = `${t.busId}.patch`;
    try { writeText(join(root, '.headagent', 'runs', runId, t.patch), diff.patch); } catch { /* the diff is a nicety */ }
    const save = join(root, '.headagent', 'runs', `${runId}-${t.key}.patch`);
    if (!ok) {
      writeText(save, diff.patch);
      return { ok: true, files: diff.files, kept: save, note: `the task failed, so its changes (${diff.files.length} file(s)) were NOT merged; patch saved to ${save}` };
    }
    const applied = applyPatch(root, diff, save);
    if (applied.ok) return { ok: true, files: diff.files, note: `merged from its worktree: ${diff.files.join(', ')}` };
    return { ok: false, files: diff.files, kept: save, note: `merge conflict: its changes to ${diff.files.join(', ')} clash with another task's, so nothing was merged. Patch saved to ${save} (${applied.error})` };
  } catch (e) {
    return { ok: false, files: [], note: `could not merge its worktree: ${truncate(e.message, 200)}` };
  } finally {
    removeWorktree(root, wt);
  }
}

// ------------------------------------------------------------------ report

function writeReport(root, { runId, goal, lead, manifest, status, tasks, review, run, audit, brief, briefQa = [], followUps = [] }) {
  const secs = (ms) => `${Math.round((ms || 0) / 1000)}s`;
  const cost = run?.costUsd ? `$${run.costUsd.toFixed(2)}` : 'n/a';
  const md = [
    '---', `goal: ${JSON.stringify(goal)}`, `status: ${status}`, `run: ${runId}`, `created: "${nowIso()}"`, '---',
    `# Team run: ${goal}`, '',
    `**Status:** ${status} · ${tasks.length} task(s) · cost ${cost}`, '',
    '## Team', '', '```', orgChart(lead, manifest), '```', '',
    ...(brief ? ['## Brief', '', brief, '', ...(briefQa.length ? ['<details><summary>Questions the lead asked</summary>', '', ...briefQa.flat().map((q) => `- **${q.title}** ${q.question}\n  → ${q.answer}`), '', '</details>', ''] : [])] : []),
    ...(followUps.length ? ['## Follow-ups', '', ...followUps.map((f) => `${f.n}. ${f.text} *(after ${f.after})*`), ''] : []),
    '## Tasks', '',
    '| Task | Member | Mode | Status | Time |', '|---|---|---|---|---|',
    ...tasks.map((t) => `| ${t.busId} ${t.title.replace(/\|/g, '/')} | ${t.assignee} | ${t.mode} | ${t.status} | ${secs(t.durationMs)} |`), '',
    lead.solo ? '## What the maker says' : '## Lead review', '', review || '(none)', '',
    ...(audit ? [`## ${lead.solo ? 'A second look' : 'Independent audit'} (${audit.auditor}: ${audit.verdict || 'no verdict'})`, '', audit.output || '', ''] : []),
    '## Results', '',
    ...tasks.map((t) => `### ${t.busId} — ${t.title} (${t.assignee})\n\n${truncate(t.result || t.error || '', 6000)}\n`),
  ].join('\n');
  try {
    ensureIgnored(root);
    const path = join(root, '.headagent', 'runs', `${runId}-team.md`);
    writeText(path, md);
    return path;
  } catch { return null; }
}

// ------------------------------------------------------------------ talking to an agent after a run

/** Everyone in a run you can talk to: the lead, the members (with their last task) and the auditor. */
export function runPeople(rec) {
  const out = [];
  for (const name of rec.order || Object.keys(rec.nodes || {})) {
    const n = rec.nodes?.[name];
    if (!n) continue;
    const tasks = (rec.tasks || []).filter((t) => t.assignee === name);
    const last = tasks.at(-1) || null;
    out.push({ name, agent: n.agent, model: last?.model || n.model || null, role: n.depth === 0 && !n.auditor ? 'lead' : n.auditor ? 'auditor' : 'member', session: last?.session || n.session || null, task: last, tasks: tasks.length });
  }
  return out;
}

const chatPath = (root, runId, name) => join(root, '.headagent', 'runs', runId, `chat-${slugify(name)}.jsonl`);

/** The conversation you had with one agent of a run: [{ who: 'you'|'agent', text, at, session? }]. */
export function chatLog(root, runId, name) {
  try {
    return readFileSync(chatPath(root, runId, name), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

// In a conversation the lead decides: answer, or take the work to the team (see converse).
const LEAD_DECIDES = [
  'You lead this team, and this is your conversation with the human about its work. Decide what their message needs:',
  '- A question, an opinion, or something to discuss: answer it yourself, directly. If what they want is unclear, ask them.',
  '- Work on the code (a change, a fix, more features, tests, docs): do not do it yourself. Say in a sentence or two what you will have the team do, then end your answer with the instructions for your team between <team> and </team>. headagent then runs the team on it, with you planning and reviewing as before, and shows the human the result.',
  'Only add a <team> block when there is work to do.',
].join('\n');

function chatPrompt(rec, person, history, text, fresh, digest = '', memory = '', decide = false) {
  const ctx = fresh ? [
    `You are ${person.name}, the ${person.role} of a team run coordinated by headagent. The run has ended.`,
    digest ? `<conversation-so-far>\n${digest}\n</conversation-so-far>` : `<goal>\n${rec.goal}\n</goal>`,
    ...(person.task ? [`Your last task was ${person.task.id} "${person.task.title}". You reported:\n<your-report>\n${truncate(person.task.result || '(nothing)', 3000)}\n</your-report>`] : []),
    ...(person.role === 'lead' && rec.review && !digest ? [`Your final review:\n<your-review>\n${truncate(rec.review, 3000)}\n</your-review>`] : []),
    ...(memory ? [memoryBlock(memory)] : []),
    ...(history.length ? [`What the human and you said so far:\n${history.slice(-10).map((m) => `${m.who === 'you' ? 'Human' : 'You'}: ${truncate(m.text, 1200)}`).join('\n')}`] : []),
    '',
  ] : [];
  return [
    ...ctx,
    decide ? LEAD_DECIDES : 'The human is talking to you about the work, after the run. Answer them directly and concisely. If they ask you to change something, do it (if you are allowed to edit files here), check it, and say what you changed.',
    SHELL_HINT,
    `<chat>\n${text}\n</chat>`,
  ].join('\n');
}

/**
 * Say something to one agent of a finished run. It continues the session it worked in when its CLI
 * can (it remembers the task), otherwise it starts fresh with the task, its report and the chat so
 * far. mode 'read' lets it look and answer; 'write' lets it change files too.
 */
export async function talkTo(root, { runId, name, text, mode = 'read', timeoutMs, onOutput, decide = false } = {}) {
  const rec = readState(root).runs?.[runId];
  if (!rec) throw new Error(`No run ${runId}.`);
  const person = runPeople(rec).find((p) => p.name === name);
  if (!person) throw new Error(`No ${name} in run ${runId}.`);
  const manifest = manifestOf(root);
  const history = chatLog(root, runId, name);
  // The lead has one session for the whole conversation (see runTeam): a chat continues it, and
  // the next follow-up continues from the chat.
  const isLead = person.role === 'lead';
  const lastSession = (isLead && rec.leadSession) || history.filter((m) => m.session).at(-1)?.session || person.session;
  let resumable = false;
  try { resumable = getRunner(person.agent, manifest).resumable; } catch { /* runAgent reports it */ }
  const resume = resumable && lastSession ? lastSession : undefined;
  const path = chatPath(root, runId, name);
  mkdirSync(join(root, '.headagent', 'runs', runId), { recursive: true });
  appendFileSync(path, `${JSON.stringify({ who: 'you', text, at: nowIso(), mode })}\n`);
  const digest = isLead ? conversationDigest(root, { ...rec, id: runId }) : '';
  const opts = { cwd: root, busRoot: root, mode, timeoutMs, manifest, from: 'human', model: person.model || undefined, effort: person.effort || undefined, name: person.name, onOutput, ...(person.agent === 'claude' ? { skills: claudePluginSkills(root) } : {}) };
  const lets = decide && isLead;
  // Messages the lead had not seen yet (sent while the auditor checked, say) come with this one.
  if (isLead && rec.leadInbox?.length) { text = `${text}${inboxText(rec.leadInbox)}`; updateRun(root, runId, (x) => { x.leadInbox = null; }); }
  let r = await runSteerable(person.agent, chatPrompt(rec, person, history, text, !resume, digest, projectMemory(root), lets), { ...opts, resume });
  // Its session could not be resumed: answer fresh, with the task, the report and the chat so far.
  if (resume && !r.ok && !r.stopped) r = await runSteerable(person.agent, chatPrompt(rec, person, history, text, true, digest, projectMemory(root), lets), opts);
  if (isLead && r.session) updateRun(root, runId, (x) => { x.leadSession = r.session; });
  const { text: said, work } = r.ok && lets ? splitTeamWork(r.output) : { text: r.ok ? r.output : `(${r.error || 'failed'})`, work: null };
  const reply = said || (work ? 'I will have the team do it.' : '');
  appendFileSync(path, `${JSON.stringify({ who: 'agent', text: reply, at: nowIso(), session: r.session || null, ok: r.ok, costUsd: r.usage?.costUsd || 0, resumed: Boolean(resume), ...(work ? { work } : {}) })}\n`);
  if (r.usage) setNode(root, runId, name, {}, r.usage);
  send(root, { from: 'human', to: name, kind: 'message', text: truncate(text, 1000), data: { run: runId, chat: true } });
  send(root, { from: name, to: 'human', kind: 'message', text: truncate(reply, 2000), data: { run: runId, chat: true } });
  return { ok: r.ok, reply, work, session: r.session, resumed: Boolean(resume), usage: r.usage };
}

/** Add a line to the chat with one agent of a run (a message you sent the lead while the team works, say). */
export function logChat(root, runId, name, entry) {
  mkdirSync(join(root, '.headagent', 'runs', runId), { recursive: true });
  appendFileSync(chatPath(root, runId, name), `${JSON.stringify({ at: nowIso(), ...entry })}\n`);
}

/** A lead's answer → { text, work }: work is what it put between <team> and </team>, or null. */
export function splitTeamWork(output) {
  const s = String(output || '');
  const blocks = [...s.matchAll(/<team>([\s\S]*?)<\/team>/gi)].map((m) => m[1].trim()).filter(Boolean);
  const text = s.replace(/<team>[\s\S]*?<\/team>/gi, '').replace(/\n{3,}/g, '\n\n').trim();
  return { text, work: blocks.length ? blocks.join('\n\n') : null };
}

/**
 * One message in a finished conversation, the way you would talk to one agent: the lead answers,
 * or, when the message needs work on the code, says what it will have the team do and the team
 * does it (a follow-up in the same run: plan, work, review, audit). mode 'auto' lets the lead
 * decide, 'talk' only talks, 'work' goes straight to the team.
 * → { reply, work, result } (result is the follow-up's, when the team worked).
 */
export async function converse(root, { runId, text, mode = 'auto', timeoutMs, from = 'human', onOutput, onEvent, onPhase, record = null } = {}) {
  if (!String(text || '').trim()) throw new Error('Say something.');
  const rec = continuable(root, runId, record);
  if (!rec || rec.kind !== 'team') throw new Error(`This conversation can't be continued: headagent no longer has its record, and it has no conversation file (${conversationRel(runId)}) to pick it up from. Start a new run.`);
  if (!rec.ended) throw new Error('The team is still working: your message goes to the lead while it works.');
  if (!rec.team) throw new Error('That run is from an older headagent that did not record its team, so it cannot be continued. Start a new run.');
  const phase = (p) => { try { onPhase?.(p); } catch { /* UI only */ } };
  // One maker has no lead to decide for it: what you say goes straight into its session.
  if (mode === 'work' || (mode === 'auto' && rec.team.solo)) {
    phase('team');
    const result = await followUpRun(root, { runId, feedback: text.trim(), from, onEvent, timeoutMs, via: 'conversation' });
    return { reply: null, work: text.trim(), result };
  }
  phase('lead');
  const chat = await talkTo(root, { runId, name: rec.team.name, text: text.trim(), timeoutMs, onOutput, decide: mode === 'auto' });
  if (!chat.ok || !chat.work) return { reply: chat.reply, work: null, result: null, ok: chat.ok };
  phase('team');
  const feedback = `${text.trim()}\n\nWhat you told the human you would have the team do:\n${chat.work}`;
  const result = await followUpRun(root, { runId, feedback, from, onEvent, timeoutMs, via: 'chat' });
  return { reply: chat.reply, work: chat.work, result, ok: true };
}
