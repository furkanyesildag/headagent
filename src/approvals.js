// Asking the human: when an agent of a team run wants to do something its permissions do not
// cover (a command outside the tests and builds, an app, a web page), the run asks you instead of
// refusing it silently. Claude Code calls headagent's gate (an MCP tool, see mcp.js) through
// --permission-prompt-tool; the gate records the question on the run, the dashboard and the app
// show it, and your answer goes back to the agent, which carries on.
//
// A run's access decides what happens to a question:
//   ask   (default) you are asked; "always" allows that kind of command for the rest of the run
//   full  everything is allowed without asking (writers run with their CLI's full autonomy)
//   safe  nothing outside the usual permissions; refused at once, as before

import { readState, send, sleep, updateRun } from './bus.js';

export const ACCESS = [
  ['ask', 'ask me', 'anything beyond tests and builds is asked to you, live'],
  ['full', 'full access', 'agents may do anything: any command, any app, the web; nothing is asked'],
  ['safe', 'safe', 'only tests, builds and edits; the rest is refused without asking'],
];
export const accessIds = ACCESS.map(([id]) => id);
export const normAccess = (a) => (accessIds.includes(a) ? a : 'ask');

/** The run's access now (it can change while the run works). */
export function accessOf(root, runId) {
  const r = readState(root).runs?.[runId];
  return normAccess(r?.access);
}

/** The mode a CLI runs in for a task under an access level: full access lets writers do anything. */
export const modeFor = (access, mode) => (access === 'full' && mode === 'write' ? 'yolo' : mode);

// Commands whose first word says little: their rule takes the second word too (npm test, git push).
const TWO_WORDS = new Set(['npm', 'npx', 'pnpm', 'yarn', 'bun', 'git', 'gh', 'python', 'python3', 'node', 'go', 'cargo', 'make', 'swift', 'xcrun', 'uv', 'pip', 'pip3', 'docker', 'brew', 'kubectl', 'dotnet', 'flutter', 'open', 'sudo']);
const words = (cmd) => String(cmd || '').trim().replace(/^(\w+=\S*\s+)+/, '').split(/\s+/).filter(Boolean);

/** The parts of a shell command, split at && || ; and pipes. */
const segments = (cmd) => String(cmd || '').split(/&&|\|\||;|\||\n/).map((s) => s.trim()).filter(Boolean);

/**
 * What "always allow" remembers for a request: one key per command in it (`Bash:osascript`,
 * `Bash:npm install`), or the tool's name (`WebFetch`).
 */
export function ruleKeys(tool, input = {}) {
  if (tool === 'Bash') {
    return [...new Set(segments(input.command).map((s) => {
      const w = words(s);
      return `Bash:${(TWO_WORDS.has(w[0]) && w[1] ? w.slice(0, 2) : w.slice(0, 1)).join(' ')}`;
    }))];
  }
  return [tool];
}

/** A request in words: what the agent wants to do, the detail (the command), and why. */
export function describeAsk(tool, input = {}) {
  const json = () => { try { return JSON.stringify(input); } catch { return ''; } };
  if (tool === 'Bash') return { title: 'run a command', detail: String(input.command || ''), why: input.description || '' };
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool)) return { title: 'change a file', detail: String(input.file_path || input.notebook_path || ''), why: '' };
  if (tool === 'WebFetch') return { title: 'open a web page', detail: String(input.url || ''), why: input.prompt || '' };
  if (tool === 'WebSearch') return { title: 'search the web', detail: String(input.query || ''), why: '' };
  const mcp = String(tool).match(/^mcp__(.+?)__(.+)$/);
  if (mcp) return { title: `use ${mcp[2]} (${mcp[1]})`, detail: json(), why: '' };
  return { title: `use ${tool}`, detail: json(), why: '' };
}

const label = (keys) => keys.map((k) => k.replace(/^Bash:/, '')).join(', ');

/** Questions of a run waiting for an answer, oldest first. */
export function pendingAsks(snapOrRun) {
  const run = snapOrRun?.run || snapOrRun;
  return (run?.asks || []).filter((a) => a.status === 'pending');
}

/** Record a question on the run (and tell the bus). → the question. */
export function requestApproval(root, { runId, node, task = null, tool, input = {} }) {
  const d = describeAsk(tool, input);
  const ask = {
    id: `A${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    node, task, tool, title: d.title, detail: d.detail.slice(0, 4000), why: String(d.why || '').slice(0, 400),
    keys: ruleKeys(tool, input), status: 'pending', at: new Date().toISOString(),
  };
  updateRun(root, runId, (r) => { r.asks = [...(r.asks || []), ask].slice(-100); });
  try { send(root, { from: node, to: 'human', kind: 'ask', text: `${node} asks to ${d.title}: ${d.detail.split('\n')[0].slice(0, 200)}`, data: { run: runId, ask: ask.id, task } }); } catch { /* the bus is best-effort */ }
  return ask;
}

/**
 * Answer a question: allow it (once, or always: that kind of command for the rest of the run) or
 * deny it, with an optional note the agent reads. No id: the oldest waiting one.
 */
export function answerApproval(root, { runId, id = null, allow = false, always = false, note = '', from = 'human' }) {
  let hit = null;
  updateRun(root, runId, (r) => {
    const a = (r.asks || []).find((x) => x.status === 'pending' && (!id || x.id === id));
    if (!a) return;
    a.status = allow ? 'allowed' : 'denied';
    a.answered = new Date().toISOString();
    a.from = from;
    if (note) a.note = String(note).slice(0, 1000);
    if (allow && always) { a.always = true; r.allowed = [...new Set([...(r.allowed || []), ...a.keys])]; }
    hit = { ...a };
  });
  if (!hit) throw new Error(id ? `No question "${id}" is waiting.` : 'No question is waiting.');
  try { send(root, { from, to: hit.node, kind: 'status', text: allow ? `${from} allowed ${hit.node} to ${hit.title}${always ? ` (always, for ${label(hit.keys)}, this run)` : ''}.` : `${from} said no to ${hit.node}: ${hit.title}${note ? ` (${note})` : ''}.`, data: { run: runId, ask: hit.id, answer: hit.status } }); } catch { /* best-effort */ }
  // Everything else waiting that this rule now covers is allowed too.
  if (allow && always) {
    const r = readState(root).runs?.[runId];
    for (const other of pendingAsks(r)) if (other.keys.every((k) => r.allowed?.includes(k))) answerApproval(root, { runId, id: other.id, allow: true, from });
  }
  return hit;
}

const WAIT_MS = () => Number(process.env.HEADAGENT_ASK_TIMEOUT_MS || 30 * 60_000);

/**
 * The gate: decide one request of an agent. Full access and "always" rules allow at once; safe
 * access refuses; otherwise the human is asked and this waits for the answer.
 * → Claude Code's permission-prompt answer: { behavior: 'allow', updatedInput } | { behavior: 'deny', message }.
 */
export async function gateDecision(root, { runId, node, task = null, tool, input = {}, signal, pollMs = 400, timeoutMs = WAIT_MS() }) {
  const allow = { behavior: 'allow', updatedInput: input };
  const run = () => readState(root).runs?.[runId];
  const r0 = run();
  if (!r0) return { behavior: 'deny', message: 'headagent could not find the team run to ask the human.' };
  const access = normAccess(r0.access);
  if (access === 'full') return allow;
  const keys = ruleKeys(tool, input);
  if (keys.length && keys.every((k) => r0.allowed?.includes(k))) return allow;
  if (access === 'safe') return { behavior: 'deny', message: `This run is in safe mode: ${describeAsk(tool, input).title} is not allowed. Do without it, or report it to your lead as a blocker (say exactly what you need).` };
  const ask = requestApproval(root, { runId, node, task, tool, input });
  const t0 = Date.now();
  for (;;) {
    if (signal?.aborted) return { behavior: 'deny', message: 'Stopped.' };
    await sleep(pollMs);
    const r = run();
    const a = r?.asks?.find((x) => x.id === ask.id);
    if (normAccess(r?.access) === 'full') { if (a?.status === 'pending') try { answerApproval(root, { runId, id: ask.id, allow: true, from: 'headagent' }); } catch { /* answered meanwhile */ } return allow; }
    if (a?.status === 'allowed') return allow;
    if (a?.status === 'denied') return { behavior: 'deny', message: `The human said no${a.note ? `: ${a.note}` : ''}. Do not try it another way; carry on without it, or report what you needed.` };
    if (!r || r.ended) return { behavior: 'deny', message: 'The run ended before the human answered.' };
    if (Date.now() - t0 > timeoutMs) {
      updateRun(root, runId, (x) => { const q = (x.asks || []).find((y) => y.id === ask.id); if (q?.status === 'pending') { q.status = 'expired'; q.answered = new Date().toISOString(); } });
      return { behavior: 'deny', message: `Nobody answered within ${Math.round(timeoutMs / 60_000)} minutes. Carry on without it, and say in your report what you needed and why.` };
    }
  }
}
