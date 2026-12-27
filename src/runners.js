// Run coding agents headlessly — the engine behind delegate / fanout / relay / work.
//
// Each runner knows one CLI's non-interactive flags and how to pull the final answer
// out of its output. Flags drift between releases, so every runner can be overridden
// per-repo in .headagent/headagent.json:
//
//   "agents": { "codex": { "command": ["codex", "exec", "--sandbox", "workspace-write", "{prompt}"], "output": "text" } }

import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SKILL_PLUGIN } from './skills.js';

/** headagent's own CLI: the screen agent runs as `node bin/headagent.js screen run`. */
export const HEADAGENT_BIN = fileURLToPath(new URL('../bin/headagent.js', import.meta.url));

export const MODES = {
  read: 'read-only: inspect and answer, do not modify files',
  check: 'read-only, but may run the project\'s tests, linters and builds to verify: do not modify files',
  write: 'may edit files in the workspace (sandboxed / accept-edits)',
  yolo: 'full autonomy: may run any command without approval',
};

const pick = (obj, ...keys) => {
  for (const k of keys) if (obj && typeof obj[k] === 'string' && obj[k].trim()) return obj[k];
  return null;
};

function lastJson(stdout) {
  const t = stdout.trim();
  try { return JSON.parse(t); } catch { /* maybe JSONL or banner + JSON */ }
  const lines = t.split('\n').reverse();
  for (const l of lines) { try { return JSON.parse(l); } catch { /* keep looking */ } }
  const i = t.indexOf('{');
  if (i >= 0) { try { return JSON.parse(t.slice(i)); } catch { /* give up */ } }
  return null;
}

// In write mode Claude may edit files and run the usual verify commands (tests, linters,
// read-only git) — parity with Codex's sandboxed workspace-write, without arbitrary shell.
// Read mode may still look at history and the diff it is asked to review.
export const GIT_READ_CMDS = ['git status', 'git diff', 'git log', 'git show'];
export const VERIFY_CMDS = [
  'npm test', 'npm run test', 'npm run lint', 'npm run build', 'npm run typecheck', 'npx tsc', 'pnpm test', 'pnpm run', 'yarn test', 'yarn run', 'bun test', 'bun run', 'deno test',
  'node --test', 'pytest', 'python -m pytest', 'go test', 'go vet', 'go build', 'cargo test', 'cargo check', 'cargo clippy', 'cargo build', 'make test', 'make build', 'make check',
  // Building is how a member knows its code compiles: Apple platforms, the JVM, .NET, Flutter, Elixir, Ruby, PHP, C/C++.
  'xcodebuild', 'xcrun', 'xcodegen', 'tuist', 'swift build', 'swift test', 'swiftlint', 'swiftformat',
  'gradle', './gradlew', 'mvn test', 'mvn verify', 'mvn compile', 'dotnet build', 'dotnet test', 'flutter test', 'flutter analyze', 'dart test', 'dart analyze',
  'mix test', 'mix compile', 'bundle exec rspec', 'rspec', 'phpunit', 'vendor/bin/phpunit', 'cmake --build', 'ctest',
  ...GIT_READ_CMDS,
];

/**
 * The commands a member may run to check its work: the list above, plus the repository's own
 * quality gates and any `allowCommands` in .headagent/headagent.json (its build, its test runner).
 */
export function verifyCmds(manifest = {}) {
  const extra = [...(Array.isArray(manifest.allowCommands) ? manifest.allowCommands : []), ...(Array.isArray(manifest.gates) ? manifest.gates : [])]
    .map((c) => String(c || '').trim()).filter((c) => c && !/[,()]/.test(c) && !/[;&|`$<>]/.test(c));
  return [...new Set([...VERIFY_CMDS, ...extra])];
}
// Claude allows a compound command (`git status && cat a.js`) only when every part is allowed, and
// its models look around with the shell, so plain read-only inspection is allowed in every mode.
// mcp__headagent: the team's own tools (claim files, message a teammate), which -p mode would deny.
const LOOK_CMDS = ['ls', 'cat', 'head', 'tail', 'wc', 'pwd', 'grep', 'rg', 'tree', 'echo', 'diff', 'sort'];
const CLAUDE_LOOK = [...LOOK_CMDS.map((c) => `Bash(${c}:*)`), 'mcp__headagent'];
// `git -C <this repo> diff` too (models reach for it once a plain command was refused), never another path.
const gitAt = (cwd) => (cwd && !/[,()]/.test(cwd) ? GIT_READ_CMDS.map((c) => `Bash(${c.replace(/^git /, `git -C ${cwd} `)}:*)`) : []);
const CLAUDE_GIT_READ = (cwd) => [...GIT_READ_CMDS.map((c) => `Bash(${c}:*)`), ...gitAt(cwd), ...CLAUDE_LOOK].join(',');
const CLAUDE_VERIFY_TOOLS = (cwd, cmds = VERIFY_CMDS) => [...cmds.map((c) => `Bash(${c}:*)`), ...gitAt(cwd), ...CLAUDE_LOOK].join(',');

/** Told to every headless agent: only plain commands are pre-approved, so it shouldn't wrap them. */
export const SHELL_HINT = 'You run headless in the repository\'s root directory, where only plain commands are pre-approved: run them there directly (`git status`, `git diff`, the project\'s test command), without `cd` or `git -C`, or they are refused.';

/** Antigravity allow-rules for headless runs: `command(npm test)` also covers `npm test --silent`. */
// Its models look around with the shell first (`ls -la && ls src`), so allow plain read-only inspection too.
const AGY_LOOK = ['ls', 'cat', 'head', 'tail', 'grep', 'rg', 'wc', 'pwd', 'tree'];
const agySettings = (mode) => JSON.stringify({ permissions: { allow: [...AGY_LOOK, ...(mode === 'read' ? GIT_READ_CMDS : VERIFY_CMDS)].map((c) => `command(${c})`) } });

/** OpenCode permission config per mode: explicit denies, plus the shell commands each mode may run. */
export function opencodePermission(mode) {
  const shell = (cmds) => Object.fromEntries([['*', 'deny'], ...cmds.map((c) => [`${c}*`, 'allow'])]);
  return {
    read: { edit: 'deny', bash: shell(GIT_READ_CMDS), webfetch: 'deny', external_directory: 'deny' },
    check: { edit: 'deny', bash: shell(VERIFY_CMDS), webfetch: 'deny', external_directory: 'deny' },
    write: { edit: 'allow', bash: shell(VERIFY_CMDS), webfetch: 'deny', external_directory: 'deny' },
  }[mode];
}

// ---- live activity: each CLI's streamed events → short human-readable steps for the dashboard

const shortPath = (p) => { const s = String(p || ''); const parts = s.split(/[\\/]/).filter(Boolean); return s.startsWith('/') || /^[A-Za-z]:/.test(s) ? parts.slice(-3).join('/') : s; };
const firstLine = (t) => String(t || '').split('\n').map((l) => l.trim()).find(Boolean) || '';

/** One tool call → "read src/x.js" · "$ npm test" · "edit README.md" · "search foo". */
export function toolStep(name, input = {}) {
  const n = String(name || '').toLowerCase();
  const path = input.file_path || input.filePath || input.path || input.Path || input.AbsolutePath || input.TargetFile || input.target_file || input.notebook_path;
  const cmd = input.command || input.CommandLine || input.cmd;
  const pattern = input.pattern || input.Query || input.query || input.SearchPath;
  if (cmd && /bash|command|shell|exec/.test(n)) return `$ ${firstLine(Array.isArray(cmd) ? cmd.join(' ') : cmd)}`;
  if (/^(read|view|view_file|read_file)$/.test(n) || (n.includes('read') && path)) return `read ${shortPath(path)}`;
  if (/edit|write|replace|patch|create_file|multiedit/.test(n)) return `edit ${shortPath(path)}`;
  if (/glob|grep|search|find|list/.test(n)) return `search ${firstLine(pattern || path || '')}`.trim();
  if (/todo/.test(n)) return 'update todo list';
  if (/task|agent/.test(n)) return `sub-agent: ${firstLine(input.description || input.prompt || '')}`.trim();
  return `${name}${path ? ` ${shortPath(path)}` : ''}`;
}

const say = (t) => { const l = firstLine(t); return l ? `› ${l}` : null; };

const ACTIVITY = {
  claude(e) {
    if (e.type !== 'assistant') return [];
    return (e.message?.content || []).map((c) => (c.type === 'tool_use' ? toolStep(c.name, c.input) : c.type === 'text' ? say(c.text) : null));
  },
  codex(e) {
    const it = e.item || {};
    if (e.type === 'item.started' && it.type === 'command_execution') return [`$ ${firstLine(it.command)}`];
    if (e.type === 'item.completed' && it.type === 'file_change') return (it.changes || []).map((c) => `${c.kind === 'add' ? 'create' : c.kind === 'delete' ? 'delete' : 'edit'} ${shortPath(c.path)}`);
    if (e.type === 'item.completed' && it.type === 'agent_message') return [say(it.text)];
    return [];
  },
  opencode(e) {
    if (e.type === 'tool_use') return [toolStep(e.part?.tool, e.part?.state?.input)];
    if (e.type === 'text') return [say(e.part?.text)];
    return [];
  },
  screen(e) {
    if (e.type !== 'screen.step') return [];
    return [e.thought ? say(e.thought) : null, ...(e.actions || []).map((a) => `${e.live ? '' : '(dry run) '}${a}`)];
  },
  antigravity(e) {
    const s = e.step_update;
    if (s?.step_type === 'tool' && s.state === 'DONE') return [toolStep(s.tool_info?.name || s.tool_name, s.tool_info?.parameters)];
    return [];
  },
};

const SUB_TOOL = /^(agent|task)$/i;
// A sub-agent's report without the tags Claude Code wraps around it.
const cleanReport = (t) => String(t || '').split('\n').filter((l) => !/^\s*<\/?[\w-]+>\s*$/.test(l) && !/^\s*<[\w-]+>.*<\/[\w-]+>\s*$/.test(l)).join('\n').trim();
/** Its first line worth reading: no markdown, no code fences; a heading ending in ":" takes the next line along. */
const plainLine = (t) => {
  const lines = cleanReport(t).split('\n').map((l) => l.replace(/[*`#>]/g, '').replace(/^\s*[-•]\s+/, '').trim()).filter((l) => l && !/^```/.test(l) && !/^[-_=]{3,}$/.test(l));
  return lines[0]?.endsWith(':') && lines[1] ? `${lines[0]} ${lines[1]}` : lines[0] || '';
};
const resultText = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text || '').join('\n') : '');

/**
 * What an agent did, as a tree: its steps, and the sub-agents it started (Claude Code's Agent
 * tool), each with its own steps, state, tool count, tokens, time and summary. A sub-agent can
 * start sub-agents too. → { items: [{ kind: 'step', text } | { kind: 'sub', id, title, type,
 * prompt, status: running|done|failed, items, tools, tokens, ms, now, summary }], now }
 * `now` says what it is busy with when no step shows it: thinking (and how much), or writing.
 */
export function activityTree(agent, text) {
  const fn = ACTIVITY[agent];
  const root = { items: [], now: '' };
  const subs = new Map();
  const newSub = (id, input = {}) => {
    const sub = { kind: 'sub', id, title: firstLine(input.description) || firstLine(input.prompt) || 'sub-agent', type: input.subagent_type || null, prompt: String(input.prompt || ''), status: 'running', items: [], tools: 0, tokens: 0, ms: 0, now: '', summary: '', report: '' };
    subs.set(id, sub);
    return sub;
  };
  // Where an event belongs: the sub-agent it names, else the agent itself. A sub-agent whose start
  // was not in the log (a log read from the middle) still gets its own branch.
  const into = (parent) => {
    if (!parent) return root;
    if (!subs.has(parent)) root.items.push(newSub(parent));
    return subs.get(parent);
  };
  const step = (t) => (t ? { kind: 'step', text: t } : null);
  for (const line of String(text).split('\n')) {
    if (!line.startsWith('{')) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    // headagent's own marker in a task log: someone steered the agent at this point (see steerMarker).
    if (e.type === STEER_EVENT) { root.items.push(step(`✉ ${e.from || 'human'}: ${firstLine(e.text)}`)); continue; }
    if (agent !== 'claude') { if (fn) for (const t of fn(e)) if (t) root.items.push(step(t)); continue; }
    if (!e.parent_tool_use_id) {
      const last = e.type === 'assistant' ? e.message?.content?.at(-1)?.type : null;
      if (e.type === 'system' && e.subtype === 'thinking_tokens') root.now = `thinking · ${e.estimated_tokens >= 1000 ? `${(e.estimated_tokens / 1000).toFixed(1)}k` : e.estimated_tokens || 0} tokens so far`;
      else if (e.type === 'system' && e.subtype === 'init') root.now = 'reading its task';
      else if (last === 'tool_use') root.now = 'waiting for that to finish';
      else if (last || e.type === 'user') root.now = 'writing the next step; a large file shows only once it is whole';
      else if (e.type === 'result') root.now = '';
    }
    if (e.type === 'assistant') {
      const box = into(e.parent_tool_use_id);
      for (const c of e.message?.content || []) {
        if (c.type === 'tool_use' && SUB_TOOL.test(c.name)) box.items.push(newSub(c.id, c.input));
        else if (c.type === 'tool_use') box.items.push(step(toolStep(c.name, c.input)));
        else if (c.type === 'text') { const t = say(c.text); if (t) box.items.push(step(t)); }
      }
    } else if (e.type === 'system' && e.tool_use_id && subs.has(e.tool_use_id)) {
      const sub = subs.get(e.tool_use_id);
      if (e.subtype === 'task_started' && e.description) { sub.title = firstLine(e.description); sub.type ||= e.subagent_type || null; }
      if (e.subtype === 'task_progress') { sub.tools = e.usage?.tool_uses ?? sub.tools; sub.tokens = e.usage?.total_tokens ?? sub.tokens; sub.ms = e.usage?.duration_ms ?? sub.ms; sub.now = firstLine(e.description); }
      if (e.subtype === 'task_notification') { sub.status = /fail|error|kill|stop|cancel/i.test(e.status || '') ? 'failed' : 'done'; sub.summary = plainLine(e.summary) || sub.summary; sub.report = cleanReport(e.summary) || sub.report; sub.now = ''; }
    } else if (e.type === 'user' && !e.parent_tool_use_id) {
      for (const c of e.message?.content || []) {
        const sub = c.type === 'tool_result' && subs.get(c.tool_use_id);
        if (!sub) continue;
        if (sub.status === 'running') sub.status = c.is_error ? 'failed' : 'done';
        sub.summary ||= plainLine(resultText(c.content));
        sub.report ||= cleanReport(resultText(c.content));
        sub.now = '';
      }
    }
  }
  return root;
}

/** A tree as plain lines (sub-agents indented under their header), for the places that show text. */
export function flattenActivity(items) {
  const out = [];
  for (const it of items) {
    if (it.kind === 'step') { out.push(it.text); continue; }
    out.push(`sub-agent: ${it.title}`);
    out.push(...flattenActivity(it.items).map((l) => `  │ ${l}`));
    if (it.status !== 'running') out.push(`  └ ${it.status === 'failed' ? '✗ failed' : '✓ done'}${it.summary ? `: ${it.summary}` : ''}`);
  }
  return out;
}

/** What an agent is busy with right now (see activityTree), or ''. */
export const nowDoing = (agent, text) => activityTree(agent, text).now;

/** Readable steps from a chunk of a CLI's raw output (JSONL). Unknown agents and plain text give []. */
export function activityOf(agent, text) {
  return flattenActivity(activityTree(agent, text).items);
}

/**
 * A run that stopped at a refused command instead of doing its job: it answered after a turn or
 * two, and something it tried was refused. → the refused things in words, else null.
 */
export function stoppedAtRefusal(r) {
  if (!r?.ok || !r.denials?.length) return null;
  if (!(r.turns <= 3 || /\b(approv|permission|not allowed|refused|denied)/i.test(r.output || ''))) return null;
  return [...new Set(r.denials.map((d) => (d.tool === 'Bash' ? String(d.input?.command || '').split('\n')[0].slice(0, 80) : d.tool)))].join(', ');
}

export const STEER_EVENT = 'headagent.steer';

/** The line written into an agent's log when a steering message reaches it (shown inline in Activity). */
export const steerMarker = ({ from, text, at = new Date().toISOString(), how }) => `${JSON.stringify({ type: STEER_EVENT, from, text, at, how })}\n`;

// ---- session ids while the CLI runs: each runner's streamed events → the id to resume later

const SESSION = {
  claude: (e) => (e.type === 'system' && e.session_id ? e.session_id : null), // first line: { type: 'system', subtype: 'init', session_id }
  codex: (e) => (e.type === 'thread.started' ? e.thread_id : null),
  antigravity: (e) => e.conversation_id || e.step_update?.conversation_id || e.result?.conversation_id || null, // first: { event: 'init', conversation_id }
  opencode: (e) => e.sessionID || null, // every event carries it
};
/** Custom runners: the usual keys, in any streamed JSON line. */
const anySession = (e) => pick(e, 'session_id', 'sessionID', 'sessionId', 'thread_id', 'conversation_id');

/** The session id in one streamed JSON event of a CLI, or null. */
export function sessionOf(agent, e, runner) {
  if (!e || typeof e !== 'object') return null;
  const fn = runner?.sessionFrom || SESSION[agent] || anySession;
  try { return fn(e) || null; } catch { return null; }
}

const modelFlag = (flag, model) => (model ? [flag, model] : []);

/**
 * How hard a model thinks, per CLI that lets you choose: Claude Code takes --effort, Codex its
 * model_reasoning_effort setting. Other CLIs run on their own setting. The first entry is "the
 * CLI's default" (no flag).
 */
export const EFFORTS = {
  claude: [null, 'low', 'medium', 'high', 'xhigh', 'max'],
  codex: [null, 'low', 'medium', 'high', 'xhigh'],
};
const effortFlag = (agent, effort) => {
  if (!effort || !EFFORTS[agent]?.includes(effort)) return [];
  return agent === 'codex' ? ['-c', `model_reasoning_effort=${effort}`] : ['--effort', effort];
};

/** Cost and token counts from a CLI's JSON result, when it reports them (Claude Code, Gemini CLI). */
export function usageOf(j) {
  if (!j || typeof j !== 'object') return undefined;
  const u = { costUsd: undefined, inputTokens: 0, outputTokens: 0 };
  if (typeof j.total_cost_usd === 'number') u.costUsd = j.total_cost_usd;
  else if (typeof j.cost_usd === 'number') u.costUsd = j.cost_usd;
  if (j.usage) {
    u.inputTokens = (j.usage.input_tokens || 0) + (j.usage.cache_creation_input_tokens || 0) + (j.usage.cache_read_input_tokens || 0);
    u.outputTokens = j.usage.output_tokens || 0;
  }
  for (const m of Object.values(j.stats?.models || {})) { // Gemini CLI
    u.inputTokens += m.tokens?.prompt || 0;
    u.outputTokens += m.tokens?.candidates || 0;
  }
  return u.costUsd === undefined && !u.inputTokens && !u.outputTokens ? undefined : u;
}

/** A Claude stream that ended before its result line: the last text, tokens summed per assistant message. */
function claudePartial(stdout) {
  const seen = new Map();
  let text = ''; let session;
  for (const line of stdout.split('\n')) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    session ||= e.session_id;
    if (e.type !== 'assistant' || !e.message) continue;
    for (const c of e.message.content || []) if (c.type === 'text' && c.text?.trim()) text = c.text.trim();
    if (e.message.usage) seen.set(e.message.id || seen.size, e.message.usage);
  }
  const usage = { costUsd: undefined, inputTokens: 0, outputTokens: 0 };
  for (const u of seen.values()) {
    usage.inputTokens += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    usage.outputTokens += u.output_tokens || 0;
  }
  return { output: text, isError: true, session, usage: seen.size ? usage : undefined };
}

export const RUNNERS = {
  claude: {
    label: 'Claude Code',
    bin: 'claude',
    // read: normal permissions with every editing tool removed (anything needing approval is
    // denied in -p mode). Verified against Claude Code 2.1: edits and shell writes are refused.
    // stream-json (JSONL): the dashboard follows its tool calls live; the last line is the same result object as json.
    // Resume (steering): `claude -p <prompt> --resume <session-id>` continues that conversation.
    resumable: true,
    sessionFrom: SESSION.claude,
    args: (prompt, mode, ctx = {}) => ['-p', prompt, ...(ctx.resume ? ['--resume', ctx.resume] : []), '--output-format', 'stream-json', '--verbose', ...modelFlag('--model', ctx.model), ...effortFlag('claude', ctx.effort), ...{
      read: ['--permission-mode', 'default', '--disallowedTools', 'Edit,Write,MultiEdit,NotebookEdit', '--allowedTools', CLAUDE_GIT_READ(ctx.cwd)],
      check: ['--permission-mode', 'default', '--disallowedTools', 'Edit,Write,MultiEdit,NotebookEdit', '--allowedTools', CLAUDE_VERIFY_TOOLS(ctx.cwd, ctx.verify)],
      write: ['--permission-mode', 'acceptEdits', '--allowedTools', CLAUDE_VERIFY_TOOLS(ctx.cwd, ctx.verify)],
      yolo: ['--permission-mode', 'bypassPermissions'],
    }[mode]],
    parse(stdout) {
      const j = lastJson(stdout);
      if (!j) return { output: stdout.trim() };
      if (j.type && j.type !== 'result') return claudePartial(stdout); // stopped before its result line (steered or killed)
      // Out of turns: not a failure but an unfinished job; runSteerable continues the session.
      if (j.subtype === 'error_max_turns') return { output: pick(j, 'result', 'text') || '', incomplete: true, session: j.session_id, usage: usageOf(j) };
      return { output: pick(j, 'result', 'text') ?? stdout.trim(), isError: Boolean(j.is_error), session: j.session_id, usage: usageOf(j), turns: j.num_turns, denials: (j.permission_denials || []).map((d) => ({ tool: d.tool_name, input: d.tool_input })) };
    },
  },
  codex: {
    label: 'Codex CLI',
    bin: 'codex',
    // Resume (steering): `codex exec [options] resume <thread-id> <prompt>`. The `resume` subcommand
    // has no --sandbox of its own (codex-cli 0.175), so every option goes before it.
    resumable: true,
    sessionFrom: SESSION.codex,
    args(prompt, mode, ctx) {
      ctx.outFile = join(ctx.tmp, 'last-message.txt');
      const perms = mode === 'yolo'
        ? ['--dangerously-bypass-approvals-and-sandbox']
        : ['--sandbox', mode === 'write' ? 'workspace-write' : 'read-only']; // check: commands run, the filesystem stays read-only
      // --image=<file> (with =, so the image list cannot swallow the prompt): screenshots for the screen agent's model.
      const images = (ctx.images || []).map((f) => `--image=${f}`);
      return ['exec', '--skip-git-repo-check', '--json', ...perms, ...modelFlag('--model', ctx.model), ...effortFlag('codex', ctx.effort), ...images, '--output-last-message', ctx.outFile, ...(ctx.resume ? ['resume', ctx.resume] : []), prompt];
    },
    parse(stdout, ctx) {
      // --json: JSONL events (thread.started, item.completed, turn.completed with usage, error / turn.failed)
      const last = ctx.outFile && existsSync(ctx.outFile) ? readFileSync(ctx.outFile, 'utf8').trim() : '';
      const usage = { costUsd: undefined, inputTokens: 0, outputTokens: 0 };
      let session; let message = ''; let turns = 0; const errors = [];
      for (const line of stdout.split('\n')) {
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        if (e.type === 'thread.started') session = e.thread_id;
        else if (e.type === 'item.completed' && e.item?.type === 'agent_message' && e.item.text) message = e.item.text;
        else if (e.type === 'turn.completed' && e.usage) {
          turns++;
          usage.inputTokens += e.usage.input_tokens || 0;
          usage.outputTokens += (e.usage.output_tokens || 0) + (e.usage.reasoning_output_tokens || 0);
        } else if (e.type === 'error' || e.type === 'turn.failed') errors.push(e.message || e.error?.message || 'error');
      }
      const output = last || message || errors.join('\n') || stdout.trim();
      return { output, session, usage: turns ? usage : undefined, isError: !last && !message && errors.length > 0 };
    },
  },
  antigravity: {
    label: 'Antigravity',
    bin: 'agy',
    // Headless agy can't ask for approval: an action without an allow-rule is denied, and if the
    // model's first step is denied it stops with an empty response. Allow the verify commands.
    // Resume (steering): `agy -p <prompt> --conversation <conversation-id>`.
    resumable: true,
    sessionFrom: SESSION.antigravity,
    args: (prompt, mode, ctx = {}) => ['-p', prompt, ...(ctx.resume ? ['--conversation', ctx.resume] : []), '--output-format', 'stream-json', ...modelFlag('--model', ctx.model),
      '--mode', { read: 'plan', check: 'plan', write: 'accept-edits', yolo: 'auto' }[mode],
      ...(mode === 'yolo' ? [] : ['--settings', agySettings(mode)])],
    parse(stdout) {
      let j = lastJson(stdout);
      if (!j) return { output: stdout.trim() };
      if (j.event === 'result' && j.result) j = j.result; // stream-json wraps the final envelope
      const text = pick(j, 'result', 'response', 'output', 'text', 'message', 'content');
      const denied = (j.denied_actions || []).map((d) => d.display_name || d.action).filter(Boolean);
      const failed = Boolean(j.is_error || j.error) || (j.status && j.status !== 'SUCCESS');
      if (!text) {
        const why = denied.length ? `Antigravity produced no answer: it needed ${[...new Set(denied)].join(', ')}, which headless mode denied.` : `Antigravity produced no answer (status ${j.status || 'unknown'}).`;
        return { output: j.error?.message || j.error || why, isError: true, session: j.conversation_id, usage: usageOf(j) };
      }
      const note = denied.length ? `\n\n[headagent] Denied in headless mode: ${[...new Set(denied)].join(', ')}.` : '';
      return { output: text + note, isError: failed, session: j.conversation_id, usage: usageOf(j) };
    },
  },
  opencode: {
    label: 'OpenCode',
    bin: 'opencode',
    // Permissions come from OPENCODE_PERMISSION (see env below). Without --auto, `opencode run`
    // rejects anything that would ask for approval, so only yolo passes it.
    // Resume (steering): `opencode run --session <session-id> <prompt>`.
    resumable: true,
    sessionFrom: SESSION.opencode,
    args: (prompt, mode, ctx = {}) => ['run', '--format', 'json', ...(ctx.resume ? ['--session', ctx.resume] : []), ...modelFlag('--model', ctx.model), ...(mode === 'yolo' ? ['--auto'] : []), prompt],
    env: (mode) => (mode === 'yolo' ? {} : { OPENCODE_PERMISSION: JSON.stringify(opencodePermission(mode)) }),
    parse(stdout) {
      // JSONL events: { type: 'text' | 'tool_use' | 'step_start' | 'step_finish' | 'error', part?, error? }
      const texts = [];
      const errors = [];
      const usage = { costUsd: 0, inputTokens: 0, outputTokens: 0 };
      let session;
      let steps = 0;
      for (const line of stdout.split('\n')) {
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        session ||= e.sessionID;
        if (e.type === 'text' && e.part?.text) texts.push(e.part.text.trim());
        else if (e.type === 'error') errors.push(e.error?.data?.message || e.error?.name || 'error');
        else if (e.type === 'step_finish' && e.part) {
          steps++;
          const t = e.part.tokens || {};
          usage.inputTokens += (t.input || 0) + (t.cache?.read || 0) + (t.cache?.write || 0);
          usage.outputTokens += (t.output || 0) + (t.reasoning || 0);
          if (typeof e.part.cost === 'number') usage.costUsd += e.part.cost;
        }
      }
      const output = texts.filter(Boolean).at(-1) || errors.join('\n') || stdout.trim();
      // At its agent's step limit ("steps"/"maxSteps" in opencode.json) OpenCode switches the tools off and the model
      // writes what is left, in whatever language: an unfinished job, not a result.
      return { output, isError: errors.length > 0 && !texts.length, session, usage: steps ? usage : undefined, incomplete: hitStepLimit(output) };
    },
  },
  gemini: {
    label: 'Gemini CLI',
    bin: 'gemini',
    // Not resumable here: its JSON arrives only at the end, so there is no session id while it runs.
    // A steered Gemini run is stopped and started again with the steering message (see steerPrompt).
    args: (prompt, mode, ctx = {}) => ['-p', prompt, '--output-format', 'json', ...modelFlag('--model', ctx.model),
      '--approval-mode', { read: 'default', check: 'default', write: 'auto_edit', yolo: 'yolo' }[mode]],
    parse(stdout) {
      const j = lastJson(stdout);
      if (!j) return { output: stdout.trim() };
      return { output: pick(j, 'response', 'result', 'text') ?? stdout.trim(), isError: Boolean(j.error), usage: usageOf(j) };
    },
  },
  // ---- The runners below follow each CLI's published headless docs (December 2026); none is
  // exercised against the real CLI in CI. When a flag drifts, override it per repo (see the top).
  copilot: {
    label: 'GitHub Copilot CLI',
    bin: 'copilot',
    // `copilot -p` denies anything needing approval unless allowed: read/check allow plain inspection
    // and the verify commands, with the write tool denied; write also allows edits; yolo is --allow-all.
    // -s prints only the agent's final answer. Reads AGENTS.md and .github/copilot-instructions.md.
    args: (prompt, mode, ctx = {}) => ['-p', prompt, '-s', ...modelFlag('--model', ctx.model), ...copilotPermissions(mode)],
    parse: (stdout) => ({ output: plain(stdout) }),
  },
  grok: {
    label: 'Grok Build',
    bin: 'grok',
    // Cursor's CLI became Grok Build (docs.grok.com/build). Headless: `grok -p`. It has no per-command
    // allow-list, so write mode approves every tool (as yolo does); read and check approve none.
    args: (prompt, mode, ctx = {}) => ['-p', prompt, '--output-format', 'json', '--no-auto-update', ...modelFlag('--model', ctx.model),
      ...(mode === 'write' || mode === 'yolo' ? ['--always-approve'] : [])],
    parse: parseGenericJson,
    writeApprovesAll: true,
  },
  qwen: {
    label: 'Qwen Code',
    bin: 'qwen',
    // A Gemini CLI fork: same -p / --approval-mode, plus a plan mode. Reads QWEN.md and AGENTS.md.
    args: (prompt, mode, ctx = {}) => ['-p', prompt, '--output-format', 'json', ...modelFlag('--model', ctx.model),
      '--approval-mode', { read: 'plan', check: 'default', write: 'auto-edit', yolo: 'yolo' }[mode]],
    parse: parseGenericJson,
  },
  kiro: {
    label: 'Kiro CLI',
    bin: 'kiro-cli',
    // `kiro-cli chat --no-interactive` denies every tool that is not trusted. It has no per-command
    // trust in this form, so write mode trusts all tools (as yolo does); read and check trust none.
    args: (prompt, mode, ctx = {}) => ['chat', '--no-interactive', ...modelFlag('--model', ctx.model),
      ...(mode === 'write' || mode === 'yolo' ? ['--trust-all-tools'] : []), prompt],
    parse: (stdout) => ({ output: plain(stdout) }),
    writeApprovesAll: true,
  },
  cline: {
    label: 'Cline CLI',
    bin: 'cline',
    // `cline <prompt>` runs headless and auto-approves (act mode). read and check run in plan mode,
    // which cannot edit or run commands. --json: NDJSON events ending in { type: 'run_result', text }.
    args: (prompt, mode, ctx = {}) => ['--json', ...modelFlag('--model', ctx.model), ...(mode === 'read' || mode === 'check' ? ['--plan'] : []), prompt],
    parse: parseCline,
    writeApprovesAll: true,
  },
  goose: {
    label: 'Goose',
    bin: 'goose',
    // `goose run -t` with GOOSE_MODE=auto. Goose has no read-only headless mode (its approval modes
    // would wait for a human), so it only takes write and yolo tasks. Reads AGENTS.md and .goosehints.
    modes: ['write', 'yolo'],
    args: (prompt, mode, ctx = {}) => ['run', '--no-session', '-q', ...modelFlag('--model', ctx.model), '-t', prompt],
    env: () => ({ GOOSE_MODE: 'auto' }),
    parse: (stdout) => ({ output: plain(stdout) }),
    writeApprovesAll: true,
  },
  // headagent's own screen agent: it looks at the screen and uses the mouse and keyboard (see src/screen/).
  // The member's model names the vision model: screen@anthropic/claude-opus-5-6, screen@ollama/qwen2.5vl, screen@claude.
  // read = look only; check / write = click and type; yolo = also what would otherwise wait for a human.
  // Real input only when the human turned it on (headagent screen live on); otherwise it reports a dry run.
  // optIn: never picked automatically for a team or a relay; name it as a member.
  screen: {
    label: 'Screen agent',
    bin: process.execPath,
    optIn: true,
    brief: 'sees the screen and uses the mouse and keyboard (a running app, a web page in the browser); give it UI checks and UI steps with the URL or app, what to do and what to verify; it edits no files; mode "read" only looks, "write" lets it click and type',
    args: (prompt, mode, ctx = {}) => [HEADAGENT_BIN, 'screen', 'run', '--json', '--mode', mode, ...modelFlag('--model', ctx.model), '--', prompt],
    parse: parseGenericJson,
  },
};

/** Terminal output without color codes. */
const plain = (s) => String(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim();

/** Copilot CLI tool permissions per mode. */
export function copilotPermissions(mode) {
  if (mode === 'yolo') return ['--allow-all'];
  // `shell(ls:*)` allows ls with any arguments; `shell(npm test)` is that exact command (Copilot's documented forms).
  const allow = [...LOOK_CMDS.map((c) => `shell(${c}:*)`), ...(mode === 'read' ? GIT_READ_CMDS : VERIFY_CMDS).map((c) => `shell(${c})`)];
  return [...allow.flatMap((t) => ['--allow-tool', t]), ...(mode === 'write' ? ['--allow-tool', 'write'] : ['--deny-tool', 'write'])];
}

/** A CLI's JSON result: one object, or an array / JSONL of messages ending in { type: 'result' }. */
function parseGenericJson(stdout) {
  let j = lastJson(stdout);
  if (Array.isArray(j)) j = j.findLast((m) => m?.type === 'result') || j.at(-1);
  if (!j || typeof j !== 'object') return { output: plain(stdout) };
  const text = pick(j, 'result', 'response', 'text', 'output', 'message', 'content');
  const err = j.is_error || j.error ? (typeof j.error === 'string' ? j.error : j.error?.message || 'error') : null;
  return { output: text ?? (err || plain(stdout)), isError: Boolean(err), session: pick(j, 'session_id', 'sessionId', 'conversation_id') || undefined, usage: usageOf(j) };
}

/** Cline --json: NDJSON with a final run_result, or run_aborted / error. */
function parseCline(stdout) {
  let text = null; const errors = []; let session;
  for (const line of stdout.split('\n')) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    session ||= pick(e, 'sessionId', 'session_id', 'taskId');
    if (e.type === 'run_result') text = pick(e, 'text', 'result') ?? text;
    else if (e.type === 'run_aborted' || e.type === 'error') errors.push(pick(e, 'message', 'reason', 'error') || e.type);
  }
  return { output: text ?? (errors.join('\n') || plain(stdout)), isError: text === null && errors.length > 0, session: session || undefined };
}

export const RUNNER_IDS = Object.keys(RUNNERS);

/** Is `bin` on PATH? (no shell, works on Windows too) */
export function onPath(bin) {
  if (bin.includes('/') || bin.includes('\\')) return existsSync(bin);
  const exts = process.platform === 'win32' ? ['', '.cmd', '.exe', '.bat'] : [''];
  return (process.env.PATH || '').split(delimiter).some((d) => d && exts.some((e) => existsSync(join(d, bin + e))));
}

const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

/**
 * Windows: find the real executable for `bin`. Node refuses to spawn .cmd/.bat without a
 * shell (CVE-2024-27980), and cmd.exe would mangle multi-line prompts — so for npm shims
 * (claude, codex, gemini…) we run the JavaScript entry point with node directly.
 */
export function resolveWindowsCommand(bin, args, { path = process.env.PATH || '', exists = isFile, read = (f) => readFileSync(f, 'utf8') } = {}) {
  const exts = ['.exe', '.com', '.cmd', '.bat', ''];
  const dirs = isAbsolute(bin) || bin.includes('\\') || bin.includes('/') ? [''] : path.split(';').filter(Boolean);
  for (const d of dirs) {
    for (const e of exts) {
      if (e === '' && !/\.\w+$/.test(bin)) continue;
      const full = d ? join(d, bin + e) : bin + e;
      if (!exists(full)) continue;
      const ext = (full.match(/\.\w+$/)?.[0] || '').toLowerCase();
      if (ext === '.cmd' || ext === '.bat') {
        const m = read(full).match(/"%~?dp0%?\\?([^"%]+?\.[cm]?js)"/i);
        if (m) return { command: process.execPath, args: [resolvePath(dirname(full), m[1]), ...args] };
        // Unknown batch file: last resort via the shell (newlines cannot survive cmd.exe).
        const q = (a) => `"${String(a).replace(/\r?\n/g, ' ').replace(/"/g, '""')}"`;
        return { command: `"${full}"`, args: args.map(q), shell: true };
      }
      return { command: full, args };
    }
  }
  return null;
}

/** Resolve a runner, applying any per-repo override from the manifest. */
export function getRunner(agent, manifest = {}) {
  const base = RUNNERS[agent];
  const ov = manifest.agents?.[agent];
  if (!base && !ov?.command) throw new Error(`Unknown agent "${agent}". Known: ${RUNNER_IDS.join(', ')} (or add one under "agents" in .headagent/headagent.json)`);
  if (!ov?.command) {
    // Built-in runner, optionally with extra per-repo flags, e.g.
    // "claude": { "args": ["--allowedTools", "Bash(npm test:*)"] }, or per mode: { "args": { "write": [...] } }
    const extra = ov?.args;
    if (!extra) return { id: agent, ...base };
    return {
      id: agent, ...base,
      args: (prompt, mode, ctx) => {
        const add = Array.isArray(extra) ? extra : extra[mode] || [];
        const a = base.args(prompt, mode, ctx);
        // Keep the prompt last for CLIs that take it positionally (codex exec), and codex's options before `resume <id>`.
        if (agent === 'codex' && ctx?.resume) { const i = a.lastIndexOf('resume'); return [...a.slice(0, i), ...add, ...a.slice(i)]; }
        return a.at(-1) === prompt && agent === 'codex' ? [...a.slice(0, -1), ...add, prompt] : [...a, ...add];
      },
    };
  }
  const [bin, ...tmpl] = ov.command;
  // Optional "resume": ["mycli", "--resume={session}", "{prompt}"] continues a session (used for steering).
  // The session id is read from the CLI's streamed JSON lines: "session": "<key>", else the usual keys.
  const resume = Array.isArray(ov.resume) && ov.resume.length ? ov.resume : null;
  const sessionFrom = ov.session ? (e) => pick(e, ov.session) : anySession;
  const fill = (list, prompt, mode, ctx) => list.flatMap((a) => {
    if (a.includes('{model}') && !ctx.model) return []; // e.g. "--model={model}" disappears when no model is set
    return [a.replace('{prompt}', prompt).replace('{mode}', mode).replace('{model}', ctx.model || '').replace('{session}', ctx.resume || '')];
  });
  return {
    id: agent,
    label: ov.label || base?.label || agent,
    bin,
    resumable: Boolean(resume),
    sessionFrom,
    // A resume template may name another binary: runAgent asks binFor(ctx).
    binFor: (ctx = {}) => (ctx.resume && resume ? resume[0] : bin),
    args: (prompt, mode, ctx = {}) => (ctx.resume && resume ? fill(resume.slice(1), prompt, mode, ctx) : fill(tmpl, prompt, mode, ctx)),
    parse(stdout) {
      const out = ov.output || 'text';
      let session;
      for (const l of stdout.split('\n')) {
        if (session) break;
        if (l.startsWith('{')) { try { session = sessionFrom(JSON.parse(l)); } catch { /* not JSON */ } }
      }
      if (out.startsWith('json:')) {
        const j = lastJson(stdout);
        const v = out.slice(5).split('.').reduce((o, k) => (o == null ? o : o[k]), j);
        return { output: typeof v === 'string' ? v : stdout.trim(), usage: usageOf(j), session: session || undefined };
      }
      return { output: stdout.trim(), session: session || undefined };
    },
  };
}

/**
 * The agent CLIs and whether each is on PATH. Opt-in runners (the screen agent) are left out unless
 * `all` is set, so automatic teams, relays and auditors never pick them.
 */
export function installedAgents(manifest = {}, { all = false } = {}) {
  const ids = [...new Set([...RUNNER_IDS, ...Object.keys(manifest.agents || {})])];
  return ids.filter((id) => all || !RUNNERS[id]?.optIn || manifest.agents?.[id]?.command).map((id) => {
    const r = getRunner(id, manifest);
    return { id, label: r.label, bin: r.bin, installed: onPath(r.bin), ...(r.optIn ? { optIn: true } : {}) };
  });
}

export const MAX_DEPTH = () => Number(process.env.HEADAGENT_MAX_DEPTH || 2);
export const currentDepth = () => Number(process.env.HEADAGENT_DEPTH || 0);

/** The brief every delegated agent gets. */
export function delegatePrompt({ task, agent, from, mode = 'read', role, context }) {
  return [
    `You are ${agent}, working as a sub-agent in a multi-agent team coordinated by headagent.`,
    `${from ? `${from} delegated this to you.` : 'You were handed this task.'}${role ? ` Your role: ${role}.` : ''}`,
    `Permissions: ${MODES[mode]}.`,
    SHELL_HINT,
    'Work in the current repository and follow its agent instructions (AGENTS.md / CLAUDE.md / GEMINI.md).',
    "Don't ask questions — make reasonable assumptions and state them.",
    '',
    '<task>',
    task.trim(),
    '</task>',
    context ? `\n<context>\n${context.trim()}\n</context>` : '',
    '',
    'End with a concise report: what you did, files changed, how you verified it, anything unresolved.',
  ].filter((l) => l !== null).join('\n');
}

/**
 * Run one agent to completion.
 *   resume     continue this session id instead of starting fresh (runners with `resumable`)
 *   onSession  called once with the session id as soon as the CLI streams it (before the run ends)
 *   signal     an AbortSignal: stop the CLI (SIGTERM, then SIGKILL after 5s); the result has stopped: true
 * @returns {Promise<{agent, ok, output, exitCode, durationMs, stderr, session?, usage?, stopped?, error?}>}
 */
/** The permission prompt tool Claude Code calls in a team run (headagent's gate, see approvals.js). */
export const GATE_TOOL = 'mcp__headagent_gate__approve';

/**
 * Flags that make Claude Code ask the human (through headagent's gate) instead of refusing what
 * its permissions do not cover. approvals: { root, runId, node, task }.
 */
export function gateArgs(ctx, approvals) {
  const file = join(ctx.tmp, 'gate.json');
  writeFileSync(file, JSON.stringify({ mcpServers: { headagent_gate: { type: 'stdio', command: process.execPath, args: [HEADAGENT_BIN, 'mcp'], env: { HEADAGENT_GATE: '1', HEADAGENT_ROOT: approvals.root, HEADAGENT_RUN: approvals.runId, HEADAGENT_AGENT: approvals.node || '', HEADAGENT_TASK: approvals.task || '' } } } }));
  return ['--mcp-config', file, '--permission-prompt-tool', GATE_TOOL];
}

/**
 * A session-only Claude Code plugin holding the repo's skills (linked, not copied), so Claude Code's
 * own Skill tool loads them as `repo:<name>` the way it loads .claude/skills. skills: [{ name, dir }].
 */
export function skillPluginArgs(ctx, skills) {
  const dir = join(ctx.tmp, 'skills-plugin');
  mkdirSync(join(dir, '.claude-plugin'), { recursive: true });
  mkdirSync(join(dir, 'skills'), { recursive: true });
  writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: SKILL_PLUGIN, description: 'Skills checked in to this repository, loaded by headagent' }));
  for (const s of skills) {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(s.name)) continue;
    const to = join(dir, 'skills', s.name);
    try { symlinkSync(s.dir, to, 'dir'); } catch { try { cpSync(s.dir, to, { recursive: true }); } catch { /* skip this one */ } }
  }
  return ['--plugin-dir', dir];
}

/**
 * How long an agent may take. A long build or test suite is work, not a hang: an agent is stopped
 * when its CLI has said nothing for a while (idle), and only after hours in all (hard limit).
 * A caller's own timeoutMs is the hard limit, and idle is never longer than it.
 */
export const HARD_TIMEOUT_MS = () => Number(process.env.HEADAGENT_TIMEOUT_MS || 3 * 3600_000);
export const IDLE_TIMEOUT_MS = () => Number(process.env.HEADAGENT_IDLE_TIMEOUT_MS || 20 * 60_000);

export function runAgent(agent, prompt, { cwd = process.cwd(), mode = 'read', timeoutMs = HARD_TIMEOUT_MS(), idleMs = IDLE_TIMEOUT_MS(), manifest = {}, from, onStart, model, name, busRoot, onOutput, onSession, resume, signal, asTool = false, images, effort, approvals = null, skills = null } = {}) {
  const started = Date.now();
  const depth = currentDepth();
  const fail = (error) => Promise.resolve({ agent, ok: false, output: '', exitCode: null, durationMs: 0, stderr: '', error });
  if (!MODES[mode]) return fail(`Unknown mode "${mode}" (read | check | write | yolo)`);
  // asTool: the CLI is another agent's model (the screen agent's), not a delegated agent: no depth
  // is spent on it, and it runs at the limit so it cannot delegate onwards.
  if (!asTool && depth >= MAX_DEPTH()) return fail(`Refusing to delegate: nesting depth ${depth} reached HEADAGENT_MAX_DEPTH=${MAX_DEPTH()} (prevents agents delegating to each other forever).`);
  let runner;
  try { runner = getRunner(agent, manifest); } catch (e) { return fail(e.message); }

  if (runner.modes && !runner.modes.includes(mode)) return fail(`${runner.label} runs only in ${runner.modes.join(' or ')} mode here, not ${mode}: give it a writing task, or another agent the ${mode} work.`);
  if (resume && !runner.resumable) return fail(`${runner.label} cannot resume a session.`);
  const ctx = { tmp: mkdtempSync(join(tmpdir(), 'headagent-run-')), model, effort, resume, cwd, images, verify: verifyCmds(manifest) };
  // Asking the human works with Claude Code's own flags only (not a repo's custom command for it).
  const gated = Boolean(approvals?.runId) && agent === 'claude' && mode !== 'yolo' && !manifest.agents?.claude?.command;
  // Claude Code loads the repo's skills through its Skill tool (only with its own flags, like the gate).
  const withSkills = agent === 'claude' && skills?.length > 0 && !manifest.agents?.claude?.command;
  const args = [...runner.args(prompt, mode, ctx), ...(gated ? gateArgs(ctx, { root: busRoot || cwd, ...approvals }) : []), ...(withSkills ? skillPluginArgs(ctx, skills) : [])];
  const bin = runner.binFor?.(ctx) || runner.bin;
  const env = {
    ...process.env,
    // Some CLIs (OpenCode) take the project directory from $PWD, not the process cwd.
    PWD: resolvePath(cwd),
    HEADAGENT_DEPTH: String(asTool ? Math.max(depth + 1, MAX_DEPTH()) : depth + 1),
    HEADAGENT_AGENT: name || agent,
    HEADAGENT_ROOT: busRoot || cwd, // a worktree member still talks to the main repo's bus
    ...(from ? { HEADAGENT_PARENT: from } : {}),
    ...(runner.env?.(mode, ctx) || {}),
    // A question to the human may wait a while: Claude Code must not give up on the gate's answer.
    ...(gated ? { MCP_TOOL_TIMEOUT: String(Math.max(timeoutMs, 30 * 60_000)) } : {}),
  };

  return new Promise((resolve) => {
    let command = bin;
    let argv = args;
    let shell = false;
    if (process.platform === 'win32') {
      const r = resolveWindowsCommand(bin, args);
      if (!r) {
        rmSync(ctx.tmp, { recursive: true, force: true });
        return resolve({ agent, ok: false, output: '', exitCode: null, durationMs: 0, stderr: '', error: `\`${bin}\` is not installed or not on PATH.` });
      }
      ({ command, args: argv } = r);
      shell = Boolean(r.shell);
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let stopped = false;
    let session = null;
    let pending = ''; // a partial JSONL line between chunks
    const child = spawn(command, argv, { cwd, env, shell, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    onStart?.(child);
    const kill = () => {
      child.kill('SIGTERM');
      setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }, 5000).unref();
    };
    // The watchdog: stopped when silent for idleMs, or after timeoutMs in all. While the agent waits
    // for the human's answer to a question, neither runs out.
    const idle = Math.min(idleMs, timeoutMs);
    let lastOutput = Date.now();
    let paused = 0; // time spent waiting for the human
    let tickAt = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      let waiting = false;
      try { waiting = Boolean(approvals?.waiting?.()); } catch { /* best-effort */ }
      if (waiting) { paused += now - tickAt; lastOutput = now; }
      tickAt = now;
      if (waiting || stopped || timedOut) return;
      if (now - started - paused >= timeoutMs) { timedOut = 'hard'; kill(); } else if (now - lastOutput >= idle) { timedOut = 'idle'; kill(); }
    }, Math.max(20, Math.min(15_000, Math.floor(idle / 10))));
    const onAbort = () => { if (!stopped) { stopped = true; kill(); } };
    if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
    const watchSession = (chunk) => {
      if (session) return;
      const lines = (pending + chunk).split('\n');
      pending = lines.pop().slice(-100_000);
      for (const l of lines) {
        if (!l.startsWith('{')) continue;
        let e;
        try { e = JSON.parse(l); } catch { continue; }
        const id = sessionOf(agent, e, runner);
        if (id) { session = id; try { onSession?.(id); } catch { /* a listener must not stop the agent */ } return; }
      }
    };
    child.stdout.on('data', (d) => {
      const s = String(d);
      lastOutput = Date.now();
      stdout += s;
      watchSession(s);
      try { onOutput?.(s); } catch { /* a viewer must not stop the agent */ }
    });
    child.stderr.on('data', (d) => { lastOutput = Date.now(); stderr += d; if (stderr.length > 200_000) stderr = stderr.slice(-100_000); });
    const done = () => { clearInterval(timer); signal?.removeEventListener('abort', onAbort); };
    child.on('error', (e) => {
      done();
      rmSync(ctx.tmp, { recursive: true, force: true });
      resolve({
        agent, ok: false, output: '', exitCode: null, durationMs: Date.now() - started, stderr,
        error: e.code === 'ENOENT' ? `\`${bin}\` is not installed or not on PATH.` : e.message,
      });
    });
    child.on('close', (code) => {
      done();
      if (pending) watchSession('\n');
      let parsed;
      try { parsed = runner.parse(stdout, ctx); } catch (e) { parsed = { output: stdout.trim(), isError: true, parseError: e.message }; }
      rmSync(ctx.tmp, { recursive: true, force: true });
      const ok = code === 0 && !timedOut && !stopped && !parsed.isError;
      resolve({
        ...(ok && (parsed.incomplete || hitStepLimit(parsed.output)) ? { incomplete: true } : {}),
        agent, ok, output: parsed.output || '', exitCode: code, durationMs: Date.now() - started,
        stderr: stderr.trim().slice(-4000), session: parsed.session || session || undefined, usage: parsed.usage, model,
        ...(parsed.denials?.length ? { denials: parsed.denials } : {}), ...(parsed.turns != null ? { turns: parsed.turns } : {}),
        raw: stopped ? stdout.slice(-200_000) : undefined, ...(stopped ? { stopped: true } : {}),
        error: stopped ? 'Stopped' : timedOut === 'idle' && idle < timeoutMs ? `Stopped: no output for ${Math.round(idle / 60_000) || 1} min (HEADAGENT_IDLE_TIMEOUT_MS)` : timedOut ? `Timed out after ${Math.round(timeoutMs / 1000)}s` : ok ? undefined : (stderr.trim().split('\n').slice(-5).join('\n') || `exit code ${code}`),
      });
    });
  });
}

// ------------------------------------------------------------------ steering

/**
 * An agent that ran out of steps or turns says so at the top of its answer (OpenCode's step limit
 * makes the model write a "maximum steps reached" note, in the user's language). Only the opening
 * is checked, so a task that is about step limits does not trip it.
 */
const STEP_LIMIT_RE = /max(imum)?[ _-]*(number of )?(steps|turns|iterations)( (reached|exceeded|hit))?|(step|turn|iteration) limit|maksimum adım|adım (sınırı|limiti|sayısına)|nombre maximal d.étapes|máximo de pasos|maximale (anzahl|schritte)/i;
export const hitStepLimit = (text) => STEP_LIMIT_RE.test(String(text || '').slice(0, 240));

/** What an agent that stopped at its step limit is told when its session is continued. */
export const CONTINUE_PROMPT = 'You stopped before finishing because you reached your step limit. Your tools work again now. Continue exactly where you left off: do the remaining steps, verify them, then give your final report (what you changed, what you checked, anything still open).';
const MAX_CONTINUES = () => Number(process.env.HEADAGENT_MAX_CONTINUES ?? 2);

/**
 * How to open an agent's session in its own interactive CLI, so a person can carry on by hand in
 * the very conversation the agent had: [bin, args], or null for CLIs without it.
 */
export function interactiveResume(agent, session) {
  if (!session) return null;
  return {
    claude: ['claude', ['--resume', session]],
    codex: ['codex', ['resume', session]],
    opencode: ['opencode', ['--session', session]],
    antigravity: ['agy', ['--conversation', session]],
  }[agent] || null;
}

/** What a resumed agent is told when a message reaches it mid-task. */
export function resumePromptFor(steers) {
  const msgs = steers.map((s) => `Message from ${s.from || 'human'} while you were working: ${s.text.trim()}`).join('\n\n');
  return [
    msgs,
    '',
    'Take it into account and continue the task; you were in the middle of it (you were stopped to receive this, so check the current state of the files before you go on).',
    'When you finish, give your complete final answer exactly as the original instructions asked: your earlier partial answer was not kept.',
  ].join('\n');
}

/** For CLIs that cannot resume: the original prompt again, the steering message, and what it had done so far. */
export function steerPrompt(original, steers, sofar = []) {
  const msgs = steers.map((s) => `- ${s.from || 'human'}: ${s.text.trim()}`).join('\n');
  const done = sofar.length ? sofar.slice(-40).map((s) => `- ${s}`).join('\n') : '(nothing it reported before it was stopped)';
  return [
    original,
    '',
    '<steering>',
    'You already started on this task and were stopped to receive a message. Your earlier session cannot be continued, so you start again here, but the repository keeps whatever you already changed: check its current state first and do not redo finished work.',
    'Messages that arrived while you were working:',
    msgs,
    '',
    'What you had reported before you were stopped:',
    done,
    '</steering>',
    '',
    'Take the messages into account and carry on with the task.',
  ].join('\n');
}

const addUsage = (a, b) => {
  if (!b) return a;
  const u = a || { costUsd: undefined, inputTokens: 0, outputTokens: 0 };
  return {
    costUsd: b.costUsd === undefined ? u.costUsd : (u.costUsd || 0) + b.costUsd,
    inputTokens: (u.inputTokens || 0) + (b.inputTokens || 0),
    outputTokens: (u.outputTokens || 0) + (b.outputTokens || 0),
  };
};

/**
 * runAgent that can be steered while it works. `nextSteers()` is polled every `pollMs`; when it
 * returns messages ([{ from, text }]) the CLI is stopped and the same session resumed with them
 * (resumePromptFor), or, for CLIs that cannot resume, run again with steerPrompt. A steer that
 * lands just as the CLI finishes still gets a resumed turn. Usage adds up over every segment.
 *   onSteer({ steers, how, session })  before each resumed segment (how: 'resume' | 'restart')
 *   onContinue({ n, max, session })     before continuing a session that stopped at its step limit
 * An agent that stops at its step or turn limit is continued in the same session (up to
 * HEADAGENT_MAX_CONTINUES times, default 2); if it still has not finished, the result is a failure.
 * @returns runAgent's result plus steers: [{ from, text, at, how }]
 */
export async function runSteerable(agent, prompt, opts = {}, { nextSteers = () => [], onSteer, onContinue, pollMs = 500 } = {}) {
  let runner = null;
  try { runner = getRunner(agent, opts.manifest || {}); } catch { /* runAgent reports it */ }
  const applied = [];
  let usage;
  let session = opts.resume || null;
  let current = prompt;
  let resume = opts.resume;
  let raw = '';
  let continues = 0;
  const started = Date.now();
  for (;;) {
    const ac = new AbortController();
    let caught = [];
    const poll = setInterval(() => {
      if (ac.signal.aborted) return;
      let got = [];
      try { got = nextSteers() || []; } catch { /* the bus is best-effort */ }
      if (got.length) { caught = got; ac.abort(); }
    }, pollMs);
    const r = await runAgent(agent, current, {
      ...opts, resume, signal: ac.signal,
      onSession: (id) => { session = id; opts.onSession?.(id); },
      onOutput: (chunk) => { raw = (raw + chunk).slice(-400_000); opts.onOutput?.(chunk); },
    });
    clearInterval(poll);
    usage = addUsage(usage, r.usage);
    if (r.session) session = r.session;
    if (!caught.length && !r.stopped) {
      // A steer that arrived as it finished: give it a turn too, unless the run failed outright.
      try { if (r.ok) caught = nextSteers() || []; } catch { caught = []; }
    }
    if (!caught.length && r.incomplete) {
      if (runner?.resumable && session && continues < MAX_CONTINUES()) {
        continues += 1;
        try { onContinue?.({ n: continues, max: MAX_CONTINUES(), session }); } catch { /* UI only */ }
        resume = session; current = CONTINUE_PROMPT;
        continue;
      }
      return { ...r, ok: false, usage, session: session || undefined, steers: applied, durationMs: Date.now() - started, continues,
        error: `${runner?.label || agent} stopped at its step limit before finishing${continues ? ` (continued ${continues} time${continues > 1 ? 's' : ''})` : ''}. Its last words: ${truncateLine(r.output || '(nothing)')}` };
    }
    if (!caught.length) return { ...r, usage, session: session || undefined, steers: applied, durationMs: Date.now() - started, ...(continues ? { continues } : {}) };
    const revise = caught.some((s) => s.data?.revise);
    const how = revise ? 'revise' : runner?.resumable && session ? 'resume' : 'restart';
    const at = new Date().toISOString();
    for (const s of caught) applied.push({ from: s.from || 'human', text: s.text, at, how, revise: Boolean(s.data?.revise) });
    try { onSteer?.({ steers: caught, how, session }); } catch { /* UI only */ }
    // A revise is not a resume: the task is re-queued, so no second segment of this CLI runs.
    if (revise) {
      return { ...r, usage, session: session || undefined, steers: applied, durationMs: Date.now() - started, requeued: true, requeuedSeqs: caught.map((s) => s.seq).filter(Boolean) };
    }
    if (how === 'resume') { resume = session; current = resumePromptFor(caught); }
    else {
      // Start over with everything said so far; tell it what it had already reported.
      const steps = activityOf(agent, raw);
      resume = undefined;
      const text = String(r.output || '').trim();
      current = steerPrompt(prompt, applied, steps.length ? steps : text && !text.startsWith('{') ? [truncateLine(text)] : []);
    }
  }
}

const truncateLine = (s) => { const t = String(s).replace(/\s+/g, ' ').trim(); return t.length > 400 ? `${t.slice(0, 399)}…` : t; };

export function runMany(agents, promptFor, opts) {
  return Promise.all(agents.map((a) => runAgent(a, promptFor(a), opts)));
}
