// Timing for every step of a screen run, so a slow run can be read back and the slow part named:
// capture, encode, model, input, settle ("the six clocks"). One JSONL file a run, one event a line:
//
//   { t: <ms since start>, at: <ISO time>, event, step?, ...fields }
//
// Events the agent emits (durations are `ms`, measured by span() or by the caller):
//   start        task, model, driver, mode, live, input …                   (written by createTrace)
//   capture      ms: the screenshot tool, until the file is on disk
//   encode       ms: decode, resize to the model's size, PNG again; width, height, bytes
//   prompt       the request is sent: bytes, inputTokens?
//   first-line   ms since prompt: the first complete command line arrived (streaming brains)
//   inference    ms: the whole answer; inputTokens, outputTokens, costUsd?
//   gate         verdicts: [{ action, verdict, reason? }]
//   dispatch     ms: input posted to the OS; actions
//   settle       ms: waiting for the app to react before the next look
//   decide       thought, actions: [string] (what the model said to do)
//   step         ms: the whole step
//   end          status, ok, output, steps, usage                             (written by close)
//
// A mark without `step` belongs to the last step named, so the caller says the step once a step.
// Text goes through redact() and long text is cut; images are never written.

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { redact } from '../redact.js';
import { TIERS } from './png.js';

export const TRACE_EVENTS = ['start', 'capture', 'encode', 'prompt', 'first-line', 'inference', 'gate', 'dispatch', 'settle', 'decide', 'step', 'end'];
const MAX_TEXT = 4000;
const IMAGE_KEYS = new Set(['png', 'image', 'jpeg', 'jpg', 'frame', 'screenshot', 'audio']);

export function traceDir(env = process.env) {
  if (env.HEADAGENT_HOME) return join(env.HEADAGENT_HOME, '.local', 'state', 'headagent', 'screen-runs');
  return join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'headagent', 'screen-runs');
}

const round = (ms) => Math.round(ms * 10) / 10;

/** Redact every string, drop bytes and image fields, cut long text: a trace is safe to share. */
function clean(v, key = '') {
  if (v == null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    if (/^data:(image|audio)\//.test(v)) return undefined;
    const s = redact(v);
    return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}… (${s.length - MAX_TEXT} more)` : s;
  }
  if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return undefined;
  if (Array.isArray(v)) return v.map((x) => clean(x)).filter((x) => x !== undefined);
  if (typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (IMAGE_KEYS.has(k) && typeof x !== 'number') continue;
      const c = clean(x, k);
      if (c !== undefined) out[k] = c;
    }
    return out;
  }
  return key ? undefined : String(v);
}

/**
 * Start a trace file. Writes the start event at once.
 *   keep   traces to keep when it closes (older ones are deleted); 0 keeps everything
 */
export function createTrace({ env = process.env, task = '', meta = {}, keep = 50 } = {}) {
  const dir = traceDir(env);
  const startedAt = new Date();
  // Sortable by name: newest last when sorted.
  const id = `${startedAt.toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(16).slice(2, 6)}`;
  const file = join(dir, `${id}.jsonl`);
  const t0 = performance.now();
  let step = null;
  let closed = false;
  let broken = false;
  const write = (obj) => {
    if (broken) return;
    // Tracing must never stop the agent: a full disk loses the trace, not the run.
    try { appendFileSync(file, `${JSON.stringify(obj)}\n`); } catch { broken = true; }
  };
  try { mkdirSync(dir, { recursive: true }); } catch { broken = true; }

  const mark = (event, fields = {}) => {
    if (closed) return;
    const f = clean(fields) || {};
    if (typeof f.step === 'number') step = f.step;
    const line = { t: round(performance.now() - t0), at: new Date().toISOString(), event };
    if (event !== 'start' && event !== 'end' && step != null) line.step = step;
    write({ ...line, ...f });
  };

  write({ t: 0, at: startedAt.toISOString(), event: 'start', id, ...clean({ ...meta, task }) });

  return {
    id,
    file,
    mark,
    /** Start a clock; end(fields) writes `name` with its ms and returns the ms. */
    span(name) {
      const s = performance.now();
      return (fields = {}) => {
        const ms = round(performance.now() - s);
        mark(name, { ...fields, ms });
        return ms;
      };
    },
    close(result = {}) {
      if (closed) return;
      const r = result || {};
      mark('end', { status: r.status || (r.ok === false ? 'failed' : 'done'), ok: r.ok, output: r.output, steps: r.steps, usage: r.usage, error: r.error, ms: round(performance.now() - t0) });
      closed = true;
      if (keep) { try { pruneTraces(env, keep); } catch { /* best effort */ } }
    },
  };
}

function parseLines(text) {
  const events = [];
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { /* a line cut by a crash */ }
  }
  return events;
}

const traceFiles = (env) => {
  try { return readdirSync(traceDir(env)).filter((n) => n.endsWith('.jsonl')).sort().reverse(); } catch { return []; }
};

/** Every trace, newest first: [{ id, file, task, startedAt, status, steps }] */
export function listTraces(env = process.env) {
  const dir = traceDir(env);
  const out = [];
  for (const name of traceFiles(env)) {
    const file = join(dir, name);
    let events;
    try { events = parseLines(readFileSync(file, 'utf8')); } catch { continue; }
    const start = events.find((e) => e.event === 'start') || {};
    const end = [...events].reverse().find((e) => e.event === 'end');
    const steps = end?.steps ?? new Set(events.filter((e) => e.step != null).map((e) => e.step)).size;
    out.push({ id: start.id || basename(name, '.jsonl'), file, task: start.task || '', startedAt: start.at || null, status: end?.status || 'unfinished', steps });
  }
  return out.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)) || b.id.localeCompare(a.id));
}

/** A trace by id (or the start of one, or "last"), or by file path → { meta, events }. */
export function readTrace(idOrFile, env = process.env) {
  const want = String(idOrFile || 'last');
  let file = null;
  if (/[\\/]/.test(want) || want.endsWith('.jsonl')) file = want;
  else if (want === 'last' || want === 'latest') file = listTraces(env)[0]?.file || null;
  else {
    const dir = traceDir(env);
    if (existsSync(join(dir, `${want}.jsonl`))) file = join(dir, `${want}.jsonl`);
    else {
      const hits = traceFiles(env).filter((n) => n.startsWith(want));
      if (hits.length > 1) throw new Error(`"${want}" matches ${hits.length} screen runs: say more of the id.`);
      if (hits[0]) file = join(dir, hits[0]);
    }
  }
  if (!file || !existsSync(file)) throw new Error(want === 'last' || want === 'latest' ? 'No screen runs recorded yet.' : `No screen run "${want}".`);
  const events = parseLines(readFileSync(file, 'utf8'));
  const start = events.find((e) => e.event === 'start') || {};
  return { meta: { ...start, id: start.id || basename(file, '.jsonl'), file }, events };
}

/** Delete all but the newest `keep` traces. Returns how many went. */
export function pruneTraces(env = process.env, keep = 50) {
  const dir = traceDir(env);
  let n = 0;
  for (const name of traceFiles(env).slice(Math.max(0, keep))) {
    try { unlinkSync(join(dir, name)); n++; } catch { /* gone */ }
  }
  return n;
}

// ------------------------------------------------------------------ numbers

/** { n, p50, p90, min, max } of the numbers given (nearest rank), or null for none. */
export function stats(values) {
  const v = values.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const at = (p) => v[Math.min(v.length - 1, Math.max(0, Math.ceil(p * v.length) - 1))];
  return { n: v.length, p50: round(at(0.5)), p90: round(at(0.9)), min: round(v[0]), max: round(v[v.length - 1]) };
}

export function fmtMs(ms) {
  if (ms == null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

// ------------------------------------------------------------------ replay

const COLUMNS = [
  ['capture', 'capture'],
  ['encode', 'encode'],
  ['first-line', '1st line'],
  ['inference', 'inference'],
  ['dispatch', 'dispatch'],
  ['settle', 'settle'],
  ['step', 'total'],
];

/** Per step: the ms of each clock, and what it did. */
export function stepRows(events) {
  const rows = new Map();
  for (const e of events) {
    if (e.step == null || e.event === 'start' || e.event === 'end') continue;
    const r = rows.get(e.step) || { step: e.step, ms: {}, actions: [], thought: '', refused: [] };
    rows.set(e.step, r);
    if (typeof e.ms === 'number' && COLUMNS.some(([ev]) => ev === e.event)) r.ms[e.event] = (r.ms[e.event] || 0) + e.ms;
    if (e.event === 'decide') { if (e.thought) r.thought = e.thought; if (Array.isArray(e.actions)) r.actions = e.actions; }
    if (e.event === 'dispatch' && !r.actions.length && Array.isArray(e.actions)) r.actions = e.actions;
    // The agent loop marks each line as it streams: dispatch { action }, gate { action, verdict }.
    if (e.event === 'dispatch' && typeof e.action === 'string') (r.lineActions ||= []).push(e.action);
    if (e.event === 'step') { if (e.thought && !r.thought) r.thought = e.thought; if (Array.isArray(e.actions) && e.actions.length) r.actions = e.actions; }
    const verdicts = e.event === 'gate' ? (Array.isArray(e.verdicts) ? e.verdicts : e.verdict ? [e] : []) : [];
    for (const v of verdicts) if (v.verdict === 'refuse' || v.verdict === 'approval') r.refused.push(`${v.verdict}: ${v.action}${v.reason ? ` (${v.reason})` : ''}`);
  }
  for (const r of rows.values()) {
    if (!r.actions.length && r.lineActions) r.actions = r.lineActions;
    delete r.lineActions;
    // No step clock: the sum of the ones we have (first-line is inside inference).
    if (r.ms.step == null) {
      const parts = ['capture', 'encode', 'inference', 'dispatch', 'settle'].map((k) => r.ms[k]).filter((x) => x != null);
      if (parts.length) r.ms.step = parts.reduce((a, b) => a + b, 0);
    }
  }
  return [...rows.values()].sort((a, b) => a.step - b.step);
}

/** A trace as a table: one row a step, then totals, p50 and p90 of each clock. */
export function renderReplay(trace, { color = false, width = 100 } = {}) {
  const c = (code, s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const bold = (s) => c('1', s); const dim = (s) => c('2', s); const yellow = (s) => c('33', s);
  const { meta = {}, events = [] } = trace || {};
  const end = [...events].reverse().find((e) => e.event === 'end');
  const rows = stepRows(events);
  const cut = (s, n) => (s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s);

  const lines = [];
  const totalMs = end?.ms ?? events[events.length - 1]?.t;
  lines.push(bold(`screen run ${meta.id || ''}`.trim()) + dim(`  ·  ${end ? end.status : 'unfinished'}${totalMs != null ? ` in ${fmtMs(totalMs)}` : ''}  ·  ${rows.length} step${rows.length === 1 ? '' : 's'}`));
  if (meta.task) lines.push(`task: ${cut(String(meta.task).replace(/\s+/g, ' '), width - 6)}`);
  const about = [meta.model && `model ${meta.model}`, meta.driver && `driver ${meta.driver}`, meta.mode && `mode ${meta.mode}`, meta.input && `input ${meta.input}`, meta.live != null && (meta.live ? 'live' : 'dry run'), meta.at && meta.at.replace('T', ' ').slice(0, 19)].filter(Boolean);
  if (about.length) lines.push(dim(about.join(' · ')));
  lines.push('');

  const W = 9;
  const cell = (v) => fmtMs(v).padStart(W);
  const fixed = 5 + COLUMNS.length * (W + 1) + 1;
  // Too narrow for the actions beside the clocks: they go on a line of their own.
  const inline = width - fixed >= 20;
  lines.push(bold(`${'step'.padEnd(5)}${COLUMNS.map(([, h]) => h.padStart(W)).join(' ')}${inline ? '  actions' : ''}`));
  for (const r of rows) {
    const cells = COLUMNS.map(([k]) => {
      const s = cell(r.ms[k]);
      if (r.ms[k] == null) return dim(s);
      return k === 'inference' ? yellow(s) : s;
    });
    const acts = r.actions.length ? r.actions.join(' · ') : '—';
    lines.push(`${String(r.step).padEnd(5)}${cells.join(' ')}${inline ? `  ${cut(acts, width - fixed - 1)}` : ''}`);
    if (!inline) lines.push(`     > ${cut(acts, width - 7)}`);
    if (r.thought) lines.push(dim(`     # ${cut(r.thought, width - 7)}`));
    for (const x of r.refused) lines.push(dim(`     ! ${cut(x, width - 7)}`));
  }
  if (!rows.length) lines.push(dim('(no steps recorded)'));

  if (rows.length) {
    const col = (k) => rows.map((r) => r.ms[k]).filter((x) => x != null);
    const sum = (k) => { const v = col(k); return v.length ? v.reduce((a, b) => a + b, 0) : null; };
    const pct = (k, p) => stats(col(k))?.[p] ?? null;
    lines.push(dim('-'.repeat(Math.min(width, fixed + 8))));
    lines.push(`${'total'.padEnd(5)}${COLUMNS.map(([k]) => cell(sum(k))).join(' ')}`);
    lines.push(`${'p50'.padEnd(5)}${COLUMNS.map(([k]) => cell(pct(k, 'p50'))).join(' ')}`);
    lines.push(`${'p90'.padEnd(5)}${COLUMNS.map(([k]) => cell(pct(k, 'p90'))).join(' ')}`);
    // Name the clock that ate the most time: what to fix first.
    const share = COLUMNS.filter(([k]) => k !== 'step' && k !== 'first-line').map(([k, h]) => [h, sum(k) || 0]).sort((a, b) => b[1] - a[1])[0];
    const all = sum('step');
    if (share && share[1] && all) lines.push('', `slowest: ${share[0]}, ${Math.round((share[1] / all) * 100)}% of the step time`);
  }
  if (end?.output) {
    lines.push('', bold('result'));
    for (const l of String(end.output).split('\n').slice(0, 12)) lines.push(cut(l, width));
  }
  return lines.join('\n');
}

// ------------------------------------------------------------------ bench

/**
 * Time the clocks without a task: `n` captures and encodes (through agent.js's look(), injected),
 * and with a brain, `n` tiny prompts with the frame.
 * @returns {{ capture, encode, inference?, frame: { width, height, bytes } }} each a stats()
 */
export async function bench({ driver, brain = null, n = 5, look, signal, tier, inferenceRuns = n } = {}) {
  if (!driver) throw new Error('bench needs a screen driver.');
  const lookFn = look || (await import('./agent.js')).look;
  const dir = mkdtempSync(join(tmpdir(), 'headagent-bench-'));
  const cap = []; const enc = []; const inf = [];
  let frame = null;
  let captureMs = 0;
  // Time the capture alone by wrapping the driver; the rest of look() is the encode.
  const timed = Object.create(driver);
  timed.capture = async (file) => { const s = performance.now(); try { return await driver.capture(file); } finally { captureMs = performance.now() - s; } };
  try {
    for (let i = 0; i < Math.max(1, n); i++) {
      if (signal?.aborted) break;
      captureMs = 0;
      const s = performance.now();
      frame = await lookFn(timed, { dir, tier: tier || brain?.tier || TIERS.standard });
      const total = performance.now() - s;
      cap.push(captureMs);
      enc.push(Math.max(0, total - captureMs));
    }
    if (brain && frame) {
      for (let i = 0; i < Math.max(1, inferenceRuns); i++) {
        if (signal?.aborted) break;
        const s = performance.now();
        await brain.ask({ system: 'You are timing a connection. Answer with one word.', text: 'Reply with: ok', png: frame.png, dir, signal });
        inf.push(performance.now() - s);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return {
    capture: stats(cap),
    encode: stats(enc),
    ...(brain ? { inference: stats(inf) } : {}),
    frame: frame ? { width: frame.width, height: frame.height, bytes: frame.png?.length || 0 } : null,
  };
}

/** bench()'s result as a few lines. */
export function renderBench(r, { driver, brain } = {}) {
  const row = (name, s) => `${name.padEnd(10)}${s ? `p50 ${fmtMs(s.p50).padStart(8)}   p90 ${fmtMs(s.p90).padStart(8)}   min ${fmtMs(s.min).padStart(8)}   max ${fmtMs(s.max).padStart(8)}   (n=${s.n})` : '—'}`;
  const lines = [];
  if (driver || brain) lines.push([driver && `driver ${driver}`, brain && `model ${brain}`].filter(Boolean).join(' · '));
  if (r.frame) lines.push(`frame ${r.frame.width}×${r.frame.height}, ${Math.round(r.frame.bytes / 1024)} KB PNG`);
  lines.push(row('capture', r.capture), row('encode', r.encode));
  if ('inference' in r) lines.push(row('inference', r.inference));
  return lines.join('\n');
}
