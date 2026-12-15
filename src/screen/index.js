// The screen agent, as the CLI, the MCP server, the brain server and team runs use it.
//
// Settings (who may turn what on):
//   live input   your own config only (~/.config/headagent/config.json → screen.live, set with
//                `headagent screen live on`), --live on the command line, HEADAGENT_SCREEN_LIVE=1,
//                or the companion app (the human, on this machine). A repository's
//                .headagent/headagent.json can never turn it on: a cloned repo must not be able to
//                drive your mouse.
//   model        --model, HEADAGENT_SCREEN_MODEL, your config (screen.model), the repo's
//                headagent.json (screen.model), else the first API key or agent CLI found.
//   decider      --decider, HEADAGENT_SCREEN_DECIDER, config / repo screen.decider, else a cheap
//                model of the planner's vendor (or offline heuristics); "none" turns it off.
//   input        drive (the real mouse and keyboard) or background (inside --app only).
//   steps        --steps, the repo's screen.maxSteps, else 20.
//
// The newer parts (accessibility, decisions, voice, traces, the server) load on first use, so
// `headagent screen look` stays as quick as it was.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, saveConfig } from '../config.js';
import { VERSION } from '../version.js';
import { look, runScreenTask } from './agent.js';
import { brainLabel, defaultBrain, imageTier, makeBrain, parseBrain } from './brain.js';
import { formatAction, parseCommands, scaleAction } from './commands.js';
import { gate } from './gate.js';
import { hasBin, pickDriver } from './drivers.js';

export { pickDriver } from './drivers.js';
export { runScreenTask } from './agent.js';

export const INPUTS = ['drive', 'background'];

/** Is live input on? { live, from } (env beats config; a repo cannot turn it on). */
export function liveSetting({ env = process.env, config = loadConfig(env) } = {}) {
  const e = env.HEADAGENT_SCREEN_LIVE;
  if (e === '1' || e === 'true') return { live: true, from: 'HEADAGENT_SCREEN_LIVE' };
  if (e === '0' || e === 'false') return { live: false, from: 'HEADAGENT_SCREEN_LIVE' };
  return config?.screen?.live === true ? { live: true, from: 'your config: headagent screen live off stops it' } : { live: false, from: 'headagent screen live on allows it' };
}

function saveScreen(patch, env) {
  const cur = loadConfig(env)?.screen || {};
  const next = { ...cur, ...patch };
  for (const [k, v] of Object.entries(next)) if (v === null || v === undefined || v === '') delete next[k];
  return saveConfig({ screen: next }, env).screen;
}

export const setLive = (on, env = process.env) => saveScreen({ live: Boolean(on) }, env);

export function setModel(model, env = process.env) {
  if (model) parseBrain(model); // reject a bad name before saving it
  return saveScreen({ model: model || null }, env);
}

/** Save the decision model ("none" turns it off, nothing = choose by itself). */
export async function setDecider(spec, env = process.env) {
  if (spec && spec !== 'none') (await import('./decide.js')).parseDecider(spec);
  return saveScreen({ decider: spec || null }, env);
}

export async function setStt(spec, env = process.env) {
  if (spec) (await import('./voice.js')).parseStt(spec);
  return saveScreen({ stt: spec || null }, env);
}

/** The model to use: named, or the default for this machine. null when there is none. */
export function resolveBrain(model, { env = process.env, config = loadConfig(env), manifest = null } = {}) {
  if (model) return parseBrain(model);
  return defaultBrain({ env, config, manifest, has: (b) => hasBin(b, env) });
}

const NO_MODEL = 'No model for the screen agent: set ANTHROPIC_API_KEY (or OPENAI_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY), install and sign in to Claude Code or Codex, or name one with --model (e.g. ollama:qwen2.5vl for a local model).';

/** The accessibility tree for this machine, or null when there is none. */
export async function axProvider({ env = process.env, platform = process.platform } = {}) {
  // The fake screen has no apps: never read the real desktop's tree behind it (tests, demos).
  if (env.HEADAGENT_SCREEN_DRIVER === 'fake') return null;
  let ax;
  try { ax = await import('./ax.js'); } catch { return null; }
  const s = ax.axSupport({ platform, env, has: (b) => hasBin(b, env, platform) });
  if (!s.ok) return null;
  return {
    backend: s.backend,
    snapshot: (o = {}) => ax.axSnapshot({ ...o, platform, env }),
    act: (o) => ax.axAct({ ...o, platform, env }),
    format: (snap, o) => ax.formatElements(snap, o),
  };
}

/** The decision model for a run, or null (spec "none", or it cannot load). */
async function resolveDecider(spec, { env, config, manifest, brainSpec }) {
  const want = spec ?? env.HEADAGENT_SCREEN_DECIDER ?? config?.screen?.decider ?? manifest?.screen?.decider;
  if (want === 'none' || want === false) return null;
  try {
    const d = await import('./decide.js');
    const s = want || d.defaultDecider({ env, config, manifest, brain: brainSpec });
    return s ? d.makeDecider(s, { env }) : null;
  } catch { return null; }
}

/** What doctor shows: the driver, what is missing, the model, accessibility, live or not. */
export async function screenStatus({ env = process.env, manifest = null, platform = process.platform } = {}) {
  const driver = pickDriver({ env, platform });
  const config = loadConfig(env);
  let brain = null; let brainError = null;
  try { brain = resolveBrain(null, { env, config, manifest }); } catch (e) { brainError = e.message; }
  let ax = { ok: false, backend: 'none', missing: [], fix: '' };
  try { ax = (await import('./ax.js')).axSupport({ platform, env, has: (b) => hasBin(b, env, platform) }); } catch { /* not there */ }
  let stt = null;
  try { const v = await import('./voice.js'); const s = v.defaultStt({ env, config, has: (b) => hasBin(b, env, platform) }); stt = s ? v.sttLabel(s, env) : null; } catch { /* not there */ }
  return {
    driver: { id: driver.id, label: driver.label, capturer: driver.capturer, missing: driver.missing, fix: driver.fix, canTrackCursor: driver.canTrackCursor, backgroundInput: driver.backgroundInput || null, notes: driver.notes || [] },
    ready: driver.missing.length === 0 && Boolean(brain),
    brain: brain ? brainLabel(brain) : null,
    brainError: brainError || (brain ? null : NO_MODEL),
    decider: config?.screen?.decider || env.HEADAGENT_SCREEN_DECIDER || 'automatic',
    accessibility: ax,
    stt,
    input: config?.screen?.input || 'drive',
    ...liveSetting({ env, config }),
  };
}

/**
 * Run a task on the screen.
 *   live: true / false forces it (the CLI's --live / --dry-run); undefined uses the setting.
 *   input: drive | background; targetApp: only this app (masking, elements, background input).
 *   decider: a spec, "none", or undefined (automatic). trace: false to keep no timing log.
 */
export async function runScreen({
  task, mode = 'check', model, live, input, targetApp, display, decider, maxSteps, manifest = null, env = process.env, onEvent, signal, framesDir,
  driver, brain, confirm, control, stream = true, trace = true, ax,
} = {}) {
  const config = loadConfig(env);
  const spec = brain?.spec || resolveBrain(model, { env, config, manifest });
  if (!spec && !brain) throw new Error(NO_MODEL);
  const b = brain || makeBrain(spec, { env });
  const d = driver || pickDriver({ env });
  if (d.missing.length) throw new Error(`The screen agent cannot run here: missing ${d.missing.join(', ')}. ${d.fix}`);
  const isLive = live === undefined ? liveSetting({ env, config }).live : Boolean(live);
  const inp = input || config?.screen?.input || 'drive';
  if (!INPUTS.includes(inp)) throw new Error(`Unknown input "${inp}": drive or background.`);
  const app = targetApp || config?.screen?.targetApp || null;
  const steps = Number(maxSteps) || Number(manifest?.screen?.maxSteps) || 20;
  const dec = isLive && mode !== 'read' ? await resolveDecider(decider, { env, config, manifest, brainSpec: spec }) : null;
  const axp = ax === undefined ? (app || inp === 'background' ? await axProvider({ env }) : null) : ax;
  let tr = null;
  if (trace) {
    try {
      const t = await import('./trace.js');
      tr = t.createTrace({ env, task, meta: { model: b.label, mode, live: isLive, input: isLive ? inp : 'dry-run', targetApp: app, driver: d.id } });
    } catch { tr = null; }
  }
  const r = await runScreenTask({ task, driver: d, brain: b, mode, live: isLive, input: inp, targetApp: app, display, ax: axp, decider: dec, confirm, control, trace: tr, stream, maxSteps: steps, onEvent, signal, framesDir, env });
  try { tr?.close(r); } catch { /* best effort */ }
  return { ...r, model: b.label, mode, decider: dec?.label || null, trace: tr?.id || null };
}

// ------------------------------------------------------------------ look / act (MCP and CLI)

// The last screenshot an agent was shown over MCP: act's coordinates refer to it.
let lastFrame = null;

/** Take a screenshot sized for a model. { png, width, height, screen } */
export async function screenLook({ env = process.env, driver, model, display } = {}) {
  const d = driver || pickDriver({ env });
  if (d.missing.length) throw new Error(`Cannot see the screen here: missing ${d.missing.join(', ')}. ${d.fix}`);
  let tier;
  try { tier = imageTier(resolveBrain(model, { env })); } catch { tier = undefined; }
  const dir = mkdtempSync(join(tmpdir(), 'headagent-look-'));
  try {
    const f = await look(d, { dir, tier, display });
    lastFrame = { width: f.width, height: f.height, screen: f.screen };
    return f;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** The accessibility elements of an app (or the frontmost one), as lines in the last screenshot's pixels. */
export async function screenElements({ app, env = process.env } = {}) {
  const ax = await axProvider({ env });
  if (!ax) throw new Error('No accessibility tree on this machine (headagent screen doctor says what is missing).');
  const snap = await ax.snapshot({ app });
  const f = lastFrame;
  const toImage = f ? (x, y) => ({ x: Math.round(((x - f.screen.x) * f.width) / f.screen.width), y: Math.round(((y - f.screen.y) * f.height) / f.screen.height) }) : (x, y) => ({ x, y });
  return { app: snap.app, count: snap.elements.length, text: ax.format(snap, { toImage }), inScreenshotPixels: Boolean(f) };
}

/**
 * Run command lines (coordinates in the last screenshot from screenLook) through the safety gate.
 * Returns [{ line, verdict, reason? }]. Live only when allowed (see liveSetting), else a dry run.
 */
export async function screenAct(text, { mode = 'write', live, env = process.env, driver } = {}) {
  const d = driver || pickDriver({ env });
  if (d.missing.length) throw new Error(`Cannot use the screen here: missing ${d.missing.join(', ')}. ${d.fix}`);
  if (!lastFrame) await screenLook({ env, driver: d });
  const isLive = live === undefined ? liveSetting({ env }).live : Boolean(live);
  const { actions, errors } = parseCommands(text);
  const out = errors.map((e) => ({ line: e, verdict: 'refuse', reason: 'not understood' }));
  const sx = lastFrame.screen.width / lastFrame.width;
  const sy = lastFrame.screen.height / lastFrame.height;
  const run = [];
  for (const a of actions) {
    if (a.op === 'done' || a.op === 'fail') break;
    const g = a.ref != null
      ? { verdict: 'refuse', reason: 'elements (#N) work inside a task (headagent screen "<task>" --app <name>); use coordinates here' }
      : gate(a, { mode, live: isLive, bounds: { width: lastFrame.width, height: lastFrame.height } });
    out.push({ line: formatAction(a), verdict: g.verdict, ...(g.reason ? { reason: g.reason } : {}) });
    if (g.verdict === 'run') run.push(scaleAction(a, sx, sy, lastFrame.screen.x || 0, lastFrame.screen.y || 0));
    else if (g.verdict !== 'dry') break;
  }
  if (run.length) await d.perform(run);
  return { live: isLive, results: out };
}

// ------------------------------------------------------------------ the engine behind `headagent screen serve`

/**
 * What the brain server (server.js) calls: one engine for the machine, settings kept in your
 * config. `overrides` are the serve command's flags.
 */
export function makeEngine({ env = process.env, manifest = null, overrides = {} } = {}) {
  const current = () => {
    const c = loadConfig(env)?.screen || {};
    return {
      live: liveSetting({ env }).live,
      model: overrides.model || c.model || null,
      decider: overrides.decider || c.decider || null,
      input: c.input === 'background' ? 'background' : c.input === 'dry-run' ? 'dry-run' : 'drive',
      targetApp: c.targetApp || null,
      confirmTimeoutMs: Number(c.confirmTimeoutMs) || 30_000,
    };
  };
  // The agents you already use (Claude Code, Codex): installed? wired to headagent over MCP?
  // Either one can be the screen agent's brain with no API key (it runs on your sign-in).
  const SIGNIN_AGENTS = ['claude', 'codex'];
  async function agents() {
    const { CLIENTS } = await import('../setup.js');
    const { onPath } = await import('../runners.js');
    return SIGNIN_AGENTS.map((id) => {
      const c = CLIENTS.find((x) => x.id === id);
      let wired = false;
      try { wired = Boolean(c?.wired()); } catch { /* a broken config file reads as not wired */ }
      return { id, label: c?.label || id, installed: onPath(id), wired };
    });
  }
  return {
    version: VERSION,
    status: async () => ({ ...(await screenStatus({ env, manifest })), agents: await agents() }),
    agents,
    /** Wire headagent's MCP server into these agents: what `headagent setup --agent claude,codex` does. */
    async connectAgents(ids) {
      const only = (Array.isArray(ids) ? ids : []).filter((id) => SIGNIN_AGENTS.includes(id));
      if (!only.length) throw Object.assign(new Error('Say which agents to connect: claude, codex.'), { status: 400 });
      const { setup, CLIENTS } = await import('../setup.js');
      const present = only.filter((id) => CLIENTS.find((c) => c.id === id)?.detect());
      if (!present.length) throw Object.assign(new Error('Neither Claude Code nor Codex is installed here.'), { status: 400 });
      const { results } = setup({ only: present });
      return { results: results.map(({ id, label, status, detail }) => ({ id, label, status, detail })), agents: await agents() };
    },
    settings: current,
    updateSettings(patch = {}) {
      const bad = (m) => Object.assign(new Error(m), { status: 400 });
      const next = {};
      if ('live' in patch) next.live = Boolean(patch.live);
      if ('model' in patch) { if (patch.model) { try { parseBrain(patch.model); } catch (e) { throw bad(e.message); } } next.model = patch.model || null; }
      if ('decider' in patch) next.decider = patch.decider || null;
      if ('input' in patch) { if (!['drive', 'background', 'dry-run'].includes(patch.input)) throw bad('input: dry-run, background or drive'); next.input = patch.input; }
      if ('targetApp' in patch) next.targetApp = patch.targetApp || null;
      if ('confirmTimeoutMs' in patch) { const n = Number(patch.confirmTimeoutMs); if (!(n >= 1000 && n <= 600_000)) throw bad('confirmTimeoutMs: 1000 to 600000'); next.confirmTimeoutMs = n; }
      saveScreen(next, env);
      return current();
    },
    async observe() {
      const f = await screenLook({ env, model: current().model || undefined });
      return { png: f.png, width: f.width, height: f.height, screen: f.screen };
    },
    act: (commands, { input } = {}) => screenAct(commands, { env, live: input === 'dry-run' ? false : undefined }),
    async run(spec, hooks = {}) {
      const s = current();
      const input = spec.input || s.input;
      const live = input !== 'dry-run' && s.live;
      const r = await runScreen({
        task: spec.text, mode: spec.mode || 'write', model: spec.model || s.model || undefined, live, input: input === 'background' ? 'background' : 'drive',
        targetApp: spec.targetApp || s.targetApp || undefined, decider: s.decider || undefined, maxSteps: spec.maxSteps, manifest, env,
        signal: hooks.signal, onEvent: hooks.onEvent, confirm: hooks.confirm, control: hooks.control,
      });
      return { ok: r.ok, status: r.status, output: r.output, steps: r.steps, input: live ? input : 'dry-run', ...(input !== 'dry-run' && !live ? { downgraded: true } : {}), model: r.model, ...(r.error ? { error: r.error } : {}) };
    },
    async transcribe(buf, { mime } = {}) {
      const v = await import('./voice.js');
      try {
        const r = await v.transcribe(buf, { mime, env, config: loadConfig(env) });
        return { text: r.text, stt: r.stt, ms: r.ms };
      } catch (e) { throw Object.assign(e, { status: e.status || 400 }); }
    },
  };
}
