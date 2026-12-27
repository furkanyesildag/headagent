// Is each agent CLI on this machine ready to take work? Decided quickly (in parallel, a few
// seconds at most) and without calling a model, so it costs nothing:
//
//   claude       ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN / Bedrock / Vertex in the environment,
//                else `claude auth status --json` ("loggedIn"), else ~/.claude/.credentials.json.
//   codex        `codex login status` (exit 0 = signed in), else $CODEX_HOME/auth.json.
//   antigravity  `agy usage --json`: a quota lookup on your account, no model turn. SUCCESS = signed
//                in; "not logged in" / "sign in" = not. agy keeps its token in the OS keyring, so no
//                file says it; if usage doesn't answer in time, the last session's log
//                (~/.gemini/antigravity-cli/cli.log, "authenticated successfully") is the hint.
//   opencode     credentials in ~/.local/share/opencode/auth.json, or providers in
//                ~/.config/opencode/opencode.json(c) (local ones count), else `opencode auth list`.
//   gemini       only GEMINI_API_KEY / GOOGLE_API_KEY / GOOGLE_CLOUD_PROJECT: Google no longer signs
//                personal accounts in to Gemini CLI. Antigravity serves the same models.
//
// Then the first-run onboarding: what's ready, how to fix the rest, which agents to use by default,
// who leads, and whether to connect headagent's MCP server now. Saved by config.js.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { configPath, loadConfig, saveConfig } from './config.js';
import { modelsByAgent } from './models.js';
import { C, confirm, select } from './prompt.js';
import { onPath, resolveWindowsCommand } from './runners.js';
import { setup } from './setup.js';
import { box, cut, VENDORS } from './theme.js';
import { readText } from './util/fs.js';

export const AGENTS = [
  { id: 'claude', label: 'Claude Code', bin: 'claude', install: 'npm install -g @anthropic-ai/claude-code', signin: 'claude auth login' },
  { id: 'codex', label: 'Codex CLI', bin: 'codex', install: 'npm install -g @openai/codex', signin: 'codex login' },
  { id: 'antigravity', label: 'Antigravity', bin: 'agy', install: 'install the Antigravity CLI from antigravity.google', signin: 'agy  (then /login)' },
  { id: 'opencode', label: 'OpenCode', bin: 'opencode', install: 'npm install -g opencode-ai', signin: 'opencode auth login' },
  { id: 'gemini', label: 'Gemini CLI', bin: 'gemini', install: 'npm install -g @google/gemini-cli', signin: 'set GEMINI_API_KEY, or use Antigravity for Gemini models' },
];

export const STATUS = {
  ready: { mark: '✓', text: 'ready', color: 'green' },
  signin: { mark: '!', text: 'needs sign-in', color: 'yellow' },
  missing: { mark: '✗', text: 'not installed', color: 'red' },
  unknown: { mark: '?', text: 'couldn\'t confirm sign-in', color: 'yellow' },
};

const home = (env) => env.HEADAGENT_HOME || homedir();

const running = new Set();
/** Stop every check still running (Ctrl+C during the intro: don't wait for them to time out). */
export function stopChecks() {
  for (const child of running) { try { child.kill('SIGKILL'); } catch { /* gone */ } }
  running.clear();
}

/** Run a command with no stdin and a hard timeout. Never throws. */
export function execCmd(bin, args, { timeout = 3000, env = process.env } = {}) {
  return new Promise((resolve) => {
    let command = bin; let argv = args; let shell = false;
    if (process.platform === 'win32') {
      const r = resolveWindowsCommand(bin, args);
      if (!r) return resolve({ code: null, stdout: '', stderr: '', error: 'ENOENT' });
      ({ command, args: argv } = r); shell = Boolean(r.shell);
    }
    let stdout = ''; let stderr = ''; let timedOut = false; let child;
    try { child = spawn(command, argv, { shell, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch (e) { return resolve({ code: null, stdout, stderr, error: e.code || e.message }); }
    running.add(child);
    const t = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeout);
    child.stdout.on('data', (d) => { if (stdout.length < 64_000) stdout += d; });
    child.stderr.on('data', (d) => { if (stderr.length < 16_000) stderr += d; });
    child.on('error', (e) => { clearTimeout(t); running.delete(child); resolve({ code: null, stdout, stderr, error: e.code || e.message }); });
    child.on('close', (code) => { clearTimeout(t); running.delete(child); resolve({ code, stdout, stderr, timedOut }); });
  });
}

/** "codex-cli 0.175.0" → "0.175.0"; "2.1.337 (Claude Code)" → "2.1.337". */
export function parseVersion(text) {
  const line = String(text || '').trim().split('\n')[0] || '';
  return line.match(/\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?/)?.[0] || line.slice(0, 24);
}

const firstJson = (text) => {
  const s = String(text || ''); const i = s.indexOf('{'); const j = s.lastIndexOf('}');
  if (i < 0 || j < i) return null;
  try { return JSON.parse(s.slice(i, j + 1)); } catch { return null; }
};

/** JSON with // and /* comments and trailing commas (opencode.jsonc). */
export function parseJsonc(text) {
  let out = ''; let i = 0; const s = String(text || '');
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"') { let j = i + 1; while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1; out += s.slice(i, j + 1); i = j + 1; continue; }
    if (ch === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (ch === '/' && s[i + 1] === '*') { const e = s.indexOf('*/', i + 2); i = e < 0 ? s.length : e + 2; continue; }
    out += ch; i++;
  }
  try { return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1')); } catch { return null; }
}

const SIGNED_OUT = /not (logged|signed) in|log ?in (first|required|to)|sign ?in (first|required|to)|unauthenticated|unauthori[sz]ed|no credentials|please (log|sign) ?in|\/login/i;

/** The per-agent decisions. Each gets a context (exec, env, read, exists) so tests can stub it. */
export const CHECKS = {
  async claude(ctx) {
    const { env } = ctx;
    if (env.ANTHROPIC_API_KEY) return { status: 'ready', detail: 'ANTHROPIC_API_KEY' };
    if (env.CLAUDE_CODE_OAUTH_TOKEN) return { status: 'ready', detail: 'CLAUDE_CODE_OAUTH_TOKEN' };
    if (env.CLAUDE_CODE_USE_BEDROCK || env.CLAUDE_CODE_USE_VERTEX) return { status: 'ready', detail: env.CLAUDE_CODE_USE_BEDROCK ? 'Bedrock' : 'Vertex AI' };
    const r = await ctx.exec('claude', ['auth', 'status', '--json']);
    const j = firstJson(r.stdout);
    if (j && typeof j.loggedIn === 'boolean') {
      if (j.loggedIn) return { status: 'ready', detail: [j.authMethod === 'claude.ai' ? 'Claude account' : j.authMethod, j.subscriptionType].filter(Boolean).join(' · ') };
      return { status: 'signin' };
    }
    // Older CLIs have no `auth status`: look for the credentials it writes (macOS keeps them in the keychain).
    const dir = env.CLAUDE_CONFIG_DIR || join(home(env), '.claude');
    if (ctx.exists(join(dir, '.credentials.json'))) return { status: 'ready', detail: 'credentials file' };
    if (firstJson(ctx.read(join(home(env), '.claude.json')))?.oauthAccount) return { status: 'ready', detail: 'Claude account' };
    return { status: ctx.platform === 'darwin' ? 'unknown' : 'signin' };
  },

  async codex(ctx) {
    const r = await ctx.exec('codex', ['login', 'status']);
    const said = `${r.stdout}\n${r.stderr}`.trim();
    if (r.code === 0 && !SIGNED_OUT.test(said)) {
      const how = said.match(/logged in using (.+)/i)?.[1]?.trim();
      return { status: 'ready', detail: how ? `signed in with ${how}` : '' };
    }
    if (r.code != null && !r.timedOut) return { status: 'signin' };
    const auth = join(ctx.env.CODEX_HOME || join(home(ctx.env), '.codex'), 'auth.json');
    return ctx.exists(auth) ? { status: 'ready', detail: 'auth.json' } : { status: 'signin' };
  },

  async antigravity(ctx) {
    const dir = join(home(ctx.env), '.gemini', 'antigravity-cli');
    const r = await ctx.exec('agy', ['usage', '--json'], { timeout: Math.max(ctx.timeout, 4000) });
    const said = `${r.stdout}\n${r.stderr}`;
    const j = firstJson(r.stdout);
    if (r.code === 0 && (j?.status === 'SUCCESS' || (!j && /limit|remaining|quota/i.test(r.stdout))) && !SIGNED_OUT.test(j?.response || '')) {
      const b = j?.command?.data?.groups?.[0]?.buckets?.[0];
      const left = typeof b?.remaining_fraction === 'number' ? `${Math.round(b.remaining_fraction * 100)}% of ${b.window || 'the'} quota left` : '';
      return { status: 'ready', detail: left };
    }
    if (SIGNED_OUT.test(said) || (j?.status && j.status !== 'SUCCESS' && SIGNED_OUT.test(JSON.stringify(j)))) return { status: 'signin' };
    // No clear answer (timeout, offline): the last session's log says whether it was signed in.
    const log = ctx.read(join(dir, 'cli.log')) || '';
    if (/authenticated successfully|authenticated via keyring/i.test(log)) return { status: 'ready', detail: 'signed in last session' };
    if (!ctx.exists(dir)) return { status: 'signin' };
    return { status: 'unknown', detail: r.timedOut ? 'agy usage did not answer in time' : (said.trim().split('\n')[0] || '').slice(0, 60) };
  },

  async opencode(ctx) {
    const { env } = ctx;
    const data = join(env.XDG_DATA_HOME || join(home(env), '.local', 'share'), 'opencode');
    const creds = Object.keys(firstJson(ctx.read(join(data, 'auth.json'))) || {});
    const cfgDir = join(env.XDG_CONFIG_HOME || join(home(env), '.config'), 'opencode');
    const cfg = parseJsonc(ctx.read(join(cfgDir, 'opencode.json')) || ctx.read(join(cfgDir, 'opencode.jsonc')) || '') || {};
    const providers = Object.keys(cfg.provider || {});
    if (creds.length || providers.length) {
      const parts = [creds.length ? `${creds.length} sign-in${creds.length === 1 ? '' : 's'}` : '', providers.length ? `${providers.length} configured provider${providers.length === 1 ? '' : 's'}` : ''];
      return { status: 'ready', detail: parts.filter(Boolean).join(' · ') };
    }
    // Keys in the environment count too; `opencode auth list` knows which.
    const r = await ctx.exec('opencode', ['auth', 'list']);
    const text = String(r.stdout || '').replace(/\x1b\[[0-9;]*m/g, '');
    const n = [...text.matchAll(/(\d+)\s+(credentials?|environment variables?)/gi)].reduce((a, m) => a + Number(m[1]), 0);
    return n > 0 ? { status: 'ready', detail: 'provider keys in the environment' } : { status: 'signin' };
  },

  async gemini(ctx) {
    const { env } = ctx;
    const key = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_CLOUD_PROJECT'].find((k) => env[k]);
    if (key) return { status: 'ready', detail: key };
    return { status: 'signin', detail: 'Google no longer signs personal accounts in to Gemini CLI' };
  },
};

/** One agent: { id, label, bin, installed, status, version, detail, fix, ms }. */
export async function checkAgent(id, opts = {}) {
  const meta = AGENTS.find((a) => a.id === id);
  if (!meta) throw new Error(`No readiness check for "${id}".`);
  const env = opts.env || process.env;
  const timeout = opts.timeoutMs || 3000;
  const run = opts.exec || execCmd;
  const ctx = {
    env, timeout, platform: opts.platform || process.platform,
    exec: (bin, args, o = {}) => run(bin, args, { timeout, env, ...o }),
    read: opts.read || readText,
    exists: opts.exists || existsSync,
  };
  const t0 = Date.now();
  const has = opts.onPath || onPath;
  const base = { id, label: meta.label, bin: meta.bin, installed: has(meta.bin) };
  if (!base.installed) {
    return { ...base, status: 'missing', version: '', detail: id === 'gemini' ? 'not needed: Antigravity serves Gemini models' : '', fix: meta.install, ms: Date.now() - t0 };
  }
  const [v, verdict] = await Promise.all([
    ctx.exec(meta.bin, ['--version']).then((r) => (r.code === 0 ? parseVersion(r.stdout || r.stderr) : '')),
    CHECKS[id](ctx).catch((e) => ({ status: 'unknown', detail: e.message })),
  ]);
  return { ...base, version: v, detail: '', ...verdict, fix: verdict.status === 'ready' ? '' : meta.signin, ms: Date.now() - t0 };
}

/** Every supported agent, checked in parallel. onResult(result, index) fires as each one resolves. */
export function checkAgents(opts = {}, onResult) {
  const ids = opts.ids || AGENTS.map((a) => a.id);
  return Promise.all(ids.map((id, i) => checkAgent(id, opts).then((r) => { onResult?.(r, i); return r; })));
}

/** One line for an agent's result: mark, name in its vendor color, status, version. */
export function statusLine(T, r, { nameWidth = 12, width = 100, fix = false } = {}) {
  const s = STATUS[r.status] || STATUS.unknown;
  const name = T.fg(VENDORS[r.id] || '#D8DEE9')(r.label.padEnd(nameWidth));
  const text = r.id === 'gemini' && r.status === 'signin' ? 'needs an API key' : s.text;
  const extra = r.status === 'ready' ? [r.version, r.detail].filter(Boolean).join(' · ') : fix && r.fix ? `→ ${r.fix}` : r.version;
  return cut(`${T[s.color](s.mark)} ${name} ${T[s.color](text)}${extra ? `  ${T.muted(extra)}` : ''}`, width);
}

// ---------------------------------------------------------------- onboarding

const SHOW = (ids) => ids.map((id) => AGENTS.find((a) => a.id === id)?.label || id).join(', ');

/** The summary panel: what's ready, and the exact command for each that isn't. */
export function onboardingPanel(T, results, width = 80) {
  const ready = results.filter((r) => r.status === 'ready');
  const rest = results.filter((r) => r.status !== 'ready' && !(r.id === 'gemini' && r.status === 'missing'));
  const lines = [
    T.bold(ready.length ? `${ready.length} of ${results.filter((r) => r.installed).length} installed agent${results.filter((r) => r.installed).length === 1 ? '' : 's'} ready to work.` : 'No agent is ready yet. One is enough to start:'),
    ready.length ? `${T.green('✓')} ${ready.map((r) => T.fg(VENDORS[r.id] || '#D8DEE9')(r.label)).join(T.faint(' · '))}` : '',
  ].filter(Boolean);
  if (rest.length) {
    lines.push('', T.muted('To add the others:'));
    for (const r of rest) {
      const s = STATUS[r.status] || STATUS.unknown;
      lines.push(`${T[s.color](s.mark)} ${T.fg(VENDORS[r.id] || '#D8DEE9')(r.label.padEnd(12))} ${T.accent(r.fix)}`);
      if (r.detail && r.status !== 'ready') lines.push(`  ${' '.repeat(12)} ${T.faint(r.detail)}`);
    }
  }
  lines.push('', T.muted('headagent drives these CLIs with your own sign-ins; it calls no model itself.'));
  return box(T, { width, title: T.bold('Welcome to headagent'), active: true, lines });
}

/**
 * First-run onboarding. results: from checkAgents (scanned now if not given).
 * Saves { agents, lead, scan } to the config and returns it; null when nothing can be set up yet.
 */
export async function onboarding({ results, io = {}, models: modelsFn, setupFn, env = process.env } = {}) {
  const out = io.out || process.stdout;
  const T = C.T;
  const width = Math.min((out.columns || 80) - 1, 92);
  if (!results) {
    out.write(C.dim('Checking the agent CLIs on this machine…\n'));
    results = await checkAgents({ env });
  }
  const scan = { at: new Date().toISOString(), agents: Object.fromEntries(results.map((r) => [r.id, r.status])) };
  out.write(`\n${onboardingPanel(T, results, width).join('\n')}\n`);
  const installed = results.filter((r) => r.installed);
  if (!installed.length) {
    out.write(`\n${C.yellow('!')} Install one of them, sign in, then run ${C.accent('headagent')} again.\n`);
    saveConfig({ scan }, env);
    return null;
  }

  // Ready ones first and ticked; the rest can be picked and fixed later.
  const order = [...installed].sort((a, b) => (a.status === 'ready' ? 0 : 1) - (b.status === 'ready' ? 0 : 1));
  const prev = loadConfig(env);
  const ticked = order.map((r, i) => ((prev?.agents ? prev.agents.includes(r.id) : r.status === 'ready') ? i : -1)).filter((i) => i >= 0);
  const chosen = await select(`\n${T.bold('Which agents should headagent use by default?')}`, order.map((r) => ({
    label: r.label,
    hint: r.status === 'ready' ? [r.version, 'ready'].filter(Boolean).join(' · ') : `${STATUS[r.status]?.text || ''}: ${r.fix}`,
    value: r.id,
  })), { multi: true, picked: ticked.length ? ticked : [0], ...io });

  const leadOrder = order.filter((r) => chosen.includes(r.id));
  const leadInitial = Math.max(0, leadOrder.findIndex((r) => r.id === (prev?.lead?.agent || 'claude')));
  const lead = await select(`${T.bold('Who leads by default?')} ${T.muted('it does the work, or leads your team')}`, leadOrder.map((r) => ({ label: r.label, hint: r.status === 'ready' ? '' : STATUS[r.status]?.text, value: r.id })), { initial: leadInitial, ...io });

  let model;
  out.write(C.dim('Looking up the models it can use…\n'));
  const list = (await (modelsFn || modelsByAgent)([lead]))[lead] || [];
  if (list.length) {
    const items = [...list.map((m) => ({ label: m.id, hint: m.label, value: m.id })), { label: 'its default model', value: undefined }];
    const at = items.findIndex((it) => it.value && it.value === prev?.lead?.model);
    model = await select(`  ${T.bold('Which model leads?')}`, items, { initial: Math.max(0, at), ...io });
  }

  const cfg = saveConfig({ agents: chosen, lead: { agent: lead, ...(model ? { model } : {}) }, scan, onboardedAt: new Date().toISOString() }, env);

  out.write(`\n${C.dim('headagent\'s MCP server lets your agents message each other and share one task board.')}\n`);
  if (await confirm(`Connect it to ${chosen.length === 1 ? SHOW(chosen) : `these ${chosen.length} agents`} now?`, { def: true, ...io })) {
    const { results: wired } = await (setupFn || setup)({ only: chosen });
    for (const w of wired) {
      const mark = w.status === 'error' ? C.red('✗') : w.status === 'skipped' ? C.faint('·') : C.green('✓');
      out.write(`  ${mark} ${w.label.padEnd(12)} ${C.dim(cut(w.detail, Math.max(10, width - 18)))}\n`);
    }
  } else out.write(C.dim(`  Later: ${C.accent('headagent setup')}\n`));

  out.write(`\n${C.green('✓')} Saved to ${C.dim(configPath(env))}  ${C.faint('· change it any time with')} ${C.accent('headagent onboard')}\n`);
  return cfg;
}
