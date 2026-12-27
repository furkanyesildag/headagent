import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { appendMemory, hasBundle, loadBundle, renderUnified } from './bundle.js';
import { buildHandoff, listHandoffs, readHandoff, renderHandoff, resumePrompt, saveHandoff } from './handoff.js';
import { completeTask, createTask, inbox, listAgents, listTasks, readLog, readState, send, sleep, waitInbox } from './bus.js';
import { serve } from './mcp.js';
import { ROLES, defaultChain, delegate, fanout, manifestOf, parseChain, relay, work } from './orchestrate.js';
import { RUNNER_IDS, installedAgents } from './runners.js';
import { parseAgentSpec } from './spec.js';
import { answerPlan, followUpRun, gateList, orgChart, recoverRun, resolveTeam, runTeam, turnTasks } from './team.js';
import { demoRun, liveDashboard, loadTimeline, renderDashboard, snapshot } from './tui.js';
import { accessIds } from './approvals.js';
import { claimFiles, listLeases, postSteer, releaseFiles } from './bus.js';
import { doctor, setup } from './setup.js';
import { runBrief } from './brief.js';
import { askRound, startWizard } from './start.js';
import { loadConfig } from './config.js';
import { playIntro } from './intro.js';
import { AGENTS, checkAgents, onboarding, stopChecks } from './onboard.js';
import { Cancelled, confirm as askYes, input as askLine } from './prompt.js';
import { checkBundle, importFiles, initBundle, syncBundle } from './ops.js';
import { agentLabel, listSessions, projectRoot, resolveSession } from './sessions/index.js';
import { TARGETS, TARGET_IDS } from './targets.js';
import { VERSION } from './version.js';
import { topic, TOPICS } from './guide.js';
import { applyLook, PALETTE, theme } from './theme.js';
import { hasRemote, isConversationFile, shipCount, shipRun, teamChanges, findRun } from './ship.js';
import { isGitRepo } from './worktree.js';
import { liveSetting, makeEngine, runScreen, screenAct, screenElements, screenLook, screenStatus, setDecider, setLive, setModel, setStt } from './screen/index.js';

// Your look (color theme and line style) for every screen, before anything is drawn.
try { applyLook(loadConfig()?.look); } catch { /* defaults */ }

const tty = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const T = theme(tty ? true : false);
const bold = T.bold; const dim = T.muted; const green = T.green; const yellow = T.yellow; const red = T.red; const cyan = T.accent;

const row = (cmd, desc, flags = '') => `  ${cmd.length > 32 ? `${T.accent(cmd)}\n  ${' '.repeat(34)}` : T.accent(cmd.padEnd(34))}${desc}${flags ? `\n  ${' '.repeat(34)}${T.faint(flags)}` : ''}`;
const group = (title, note = '') => `\n ${T.bold(title)}${note ? `  ${T.muted(note)}` : ''}`;

const HELP = [
  ` ${tty ? T.pill('headagent', PALETTE.brand) : 'headagent'} ${T.muted(VERSION)}   ${T.bold('Put one coding agent in charge of the others.')}`,
  ` ${T.muted('Claude Code · Codex · Antigravity · OpenCode — one lead, one team, one terminal.')}`,
  group('Start here'),
  row('headagent', 'the app: start a team, watch runs, ship them, check your agents — press a number, ? for the guide'),
  row('headagent help <topic>', 'a page of the guide, e.g. headagent help models (all topics are listed at the bottom)'),
  row('headagent team "<goal>"', 'the same in one line', '--lead claude@claude-fable-5-2 --members codex@gpt-6-luna,antigravity:tests --audit auto --worktrees'),
  row('headagent solo "<what you want>"', 'one agent does the whole job in one session, from your words; a second one looks at the result once', '--lead claude@opus · --audit none (no second look) · --grill (asks first) · --access full'),
  row('headagent top', 'watch a run: org chart, tasks, live activity; ↑↓ + Enter to look inside, m to message a working agent', '--replay <run> · --demo · --once'),
  row('headagent team --demo', 'a simulated run, no agents or API calls needed'),
  row('headagent continue ["<what next>"]', 'pick up a conversation where you left off: the same lead (it remembers) and team', '--run <id> · --list · no text: open it in the app'),
  row('headagent ship', 'commit a finished run (only the team\'s changes) to a new branch, switch to it', '--run <id> · --branch <name> · --stay · --push · --pr (push + draft PR via gh) · --force'),
  row('headagent approve', 'approve the plan a lead is waiting on', '--change "…" to ask for a different plan · --cancel · --run <id>'),
  row('headagent steer <agent> "<msg>"', 'tell an agent something while it works: it takes it in and carries on', '--run <id> · --as <name> · --revise to re-queue its task · or press m / r in the dashboard'),
  group('Team runs', 'flags for headagent team'),
  row('--lead / --members', 'agent[@model][:role], e.g. codex@gpt-6-luna:backend; roles like review make a member read-only; model+model lets the lead pick per task'),
  row('--audit <agent@model|auto>', 'an independent auditor from another vendor checks the lead\'s result', '--audit-rounds 1'),
  row('--worktrees', 'each writer works in its own git worktree, in parallel; changes merge back when done'),
  row('--budget <usd>', 'cost cap: once the run has cost this much (as the CLIs report it), no new task starts'),
  row('--access ask|full|safe', 'what agents may do: ask you on the dashboard (default when you watch), anything (full), or only tests, builds and edits (safe)'),
  row('--approve-plan', 'the lead\'s plan waits for your OK before anyone works: a / e in the dashboard, or headagent approve'),
  row('--gate "<cmd>"', 'a quality gate every writing task must pass, e.g. --gate "npm test" (a failure goes back to the member once)'),
  row('--no-grill · --brief <file>', 'skip the lead\'s questions, or bring your own brief'),
  row('--branch [name] · --pr', 'if approved: commit to a new branch and switch to it; --pr also pushes + opens a draft PR', '--stay: keep your branch, changes uncommitted · --push · --base <branch> · --no-draft'),
  row('--team <name> · --rounds 1', 'a team saved in .headagent/headagent.json · follow-up rounds after the lead\'s review', '--dry-run · --no-ui · --timeout <sec>'),
  group('More ways to combine agents'),
  row('headagent relay "<goal>"', 'plan → implement → cross-review ⟲ fix, each step by a different agent', '--chain claude:plan,codex:implement,antigravity:review · --rounds 2'),
  row('headagent delegate <agent> "<task>"', 'run one agent headlessly and print its answer', '--mode read|check|write|yolo · --model m'),
  row('headagent fanout "<task>" --to a,b', 'the same task to several agents at once'),
  row('headagent work --as <agent>', 'run the tasks assigned to <agent> on the board', '--loop'),
  group('The bus', 'shared by every agent\'s MCP server'),
  row('headagent agents', 'who is on the bus, which CLIs are installed'),
  row('headagent send <to> "<msg>"', 'message an agent, or * for everyone', '--as <name>'),
  row('headagent inbox', 'read your messages', '--as <name> · --wait <sec> · --peek'),
  row('headagent tasks · task add · task done', 'the task board', '--to <agent> · --after T1,T2 · --mode write · --failed'),
  row('headagent log', 'the bus log', '-f · --limit N'),
  row('headagent locks · lock · unlock', 'files agents are editing right now'),
  group('Handoffs', 'move unfinished work between agents'),
  row('headagent switch <agent>', 'hand off your latest session and open another agent'),
  row('headagent handoff · resume', 'summarize the latest session · print a continuation prompt', '--from claude|codex|antigravity · --session <id> · --note "…"'),
  row('headagent sessions · handoffs', 'list agent sessions · saved handoffs'),
  group('Shared context', 'one .headagent/ folder → every agent\'s own rules file'),
  row('headagent init · sync · check', 'import rules · write them out · fail if they drifted (CI)', '--force · --dry-run'),
  row('headagent import <file…> · remember "<fact>"', 'pull hand edits back · add to shared memory'),
  row('headagent context · targets', 'print the merged context · list supported agents'),
  group('Screen agent', 'sees the screen, uses the mouse and keyboard; a team member too: --members screen@anthropic/claude-opus-5-6'),
  row('headagent screen "<task>"', 'do something on the screen, or check a running app; a dry run until you allow live input', '--mode read|check|yolo · --model anthropic:claude-opus-5-6|ollama:qwen2.5vl|claude · --live · --steps 20'),
  row('headagent screen live on|off', 'allow (or stop) real mouse and keyboard input, on this machine only'),
  row('headagent screen look · act "<cmd>"', 'save a screenshot · run commands like "click 400 300" through the safety gate'),
  row('headagent screen "<task>" --app mail --input background', 'work inside one app only: it sees only that app, and acts through its accessibility tree, without your mouse', '--display 1 · --decider anthropic:claude-haiku-5-5|local|none · --no-stream'),
  row('headagent screen --voice', 'say the task (or --voice-file task.wav); speech to text by whisper.cpp, OpenAI, Groq or Gemini', '--seconds 8 · screen stt <vendor:model>'),
  row('headagent screen serve', 'the brain server for the companion app and other clients (HTTP + WebSocket on 127.0.0.1)', '--port 8765 · --print-token'),
  row('headagent screen apps · elements [--app x]', 'the windows on the screen · an app\'s buttons and fields, as the agent sees them'),
  row('headagent screen replay [id] · traces · bench', 'how long each step of a past run took · the recorded runs · how fast capture and the model are here', 'bench --runs 5 --model none'),
  row('headagent screen doctor', 'what this machine needs for the screen agent', 'model <vendor:model> · decider <vendor:model|local|none>'),
  group('Setup'),
  row('headagent onboard', 'check which agents are ready, pick your default agents and lead, connect them'),
  row('headagent setup', 'connect headagent\'s MCP server to every agent on this machine', '--agent a,b · --dry-run'),
  row('headagent doctor', 'what is installed, what is connected, what to fix'),
  row('headagent mcp', 'run the MCP server (stdio)', '--setup prints manual config'),
  group('Guide', 'headagent help <topic>, or ? in the app'),
  ...TOPICS.map((t) => row(t.id, `${T.bold(t.title)}  ${T.muted(t.summary)}`)),
  '',
  ` ${T.muted('Options:')} --cwd <dir>  -h, --help  -v, --version   ${T.muted('·')}  ${T.muted('docs:')} ${T.under('https://furkanyesildag.github.io/headagent/')}`,
  '',
].join('\n');

// `headagent <command> --help` opens the guide page about that command.
const HELP_TOPIC = { screen: 'screen', continue: 'after', team: 'team', solo: 'team', top: 'dashboard', steer: 'dashboard', ship: 'after', relay: 'quick', delegate: 'quick', fanout: 'quick', switch: 'handoff', handoff: 'handoff', resume: 'handoff', sessions: 'handoff', init: 'rules', sync: 'rules', check: 'rules', import: 'rules', remember: 'rules', setup: 'mcp', mcp: 'mcp', onboard: 'start', doctor: 'trouble' };

async function printTopic(id) {
  const t = topic(id);
  if (!t) {
    console.error(`No guide page "${id}". Pages: ${TOPICS.map((x) => x.id).join(', ')}`);
    process.exitCode = 2;
    return;
  }
  const { renderMarkdown } = await import('./app.js');
  const width = Math.max(60, Math.min(100, (process.stdout.columns || 100) - 4));
  const i = TOPICS.indexOf(t);
  const next = TOPICS[i + 1];
  console.log(['', ` ${tty ? T.pill('headagent', PALETTE.brand) : 'headagent'} ${T.bold(t.title)}  ${T.muted(t.summary)}`, '',
    ...renderMarkdown(T, t.body, width).map((l) => `  ${l}`), '',
    ` ${T.muted(next ? `next: headagent help ${next.id}  (${next.title})` : 'all pages: headagent help')}`, ''].join('\n'));
}

function parseArgs(argv) {
  const args = { _: [] };
  const bools = new Set(['live', 'force', 'dry-run', 'stdout', 'short', 'all', 'no-git', 'setup', 'help', 'version', 'json', 'print', 'no-launch', 'loop', 'peek', 'follow', 'failed', 'no-ui', 'demo', 'once', 'worktrees', 'no-grill', 'pr', 'push', 'stay', 'no-draft', 'revise', 'list', 'approve-plan', 'cancel', 'voice', 'no-stream', 'open', 'solo', 'grill']);
  const optional = new Set(['branch']); // --branch alone, or --branch <name>
  const alias = { h: 'help', v: 'version', n: 'dry-run', f: 'follow' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { args._.push(...argv.slice(i + 1)); break; }
    const m = a.match(/^--([^=]+)(?:=(.*))?$/) || a.match(/^-([a-z])$/);
    if (!m) { args._.push(a); continue; }
    const key = alias[m[1]] || m[1];
    if (m[2] !== undefined) args[key] = m[2];
    else if (bools.has(key)) args[key] = true;
    else if (optional.has(key)) args[key] = argv[i + 1] !== undefined && !argv[i + 1].startsWith('-') && !/\s/.test(argv[i + 1]) ? argv[++i] : true;
    else args[key] = argv[++i];
  }
  return args;
}

const ACTION_STYLE = {
  create: green('created'), update: green('updated'), adopt: green('adopted'), overwrite: yellow('overwrote'),
  unchanged: dim('unchanged'), 'skip-edited': yellow('skipped (hand-edited)'), 'skip-foreign': yellow('skipped (not generated by headagent)'),
  remove: dim('removed (stale)'), absorbed: dim('absorbed into .headagent/'),
};

function printSync(results) {
  const w = Math.max(...results.map((r) => r.path.length), 10);
  for (const r of results) console.log(`  ${r.path.padEnd(w)}  ${ACTION_STYLE[r.action] || r.action}`);
  const skipped = results.filter((r) => r.action.startsWith('skip'));
  if (skipped.length) {
    console.log(`\n${yellow('!')} ${skipped.length} file(s) were left alone. Pull their edits in with ${cyan(`headagent import ${skipped.map((s) => s.path).join(' ')}`)}`);
    console.log(`  or overwrite them with ${cyan('headagent sync --force')} (originals are backed up to .headagent/backup/).`);
  }
}

const LAUNCHERS = {
  claude: (p) => ['claude', [p]],
  codex: (p) => ['codex', [p]],
  antigravity: (p) => ['agy', ['-i', p]],
  gemini: (p) => ['gemini', ['-i', p]],
  cursor: (p) => ['cursor-agent', [p]],
  opencode: (p) => ['opencode', ['--prompt', p]],
  qwen: (p) => ['qwen', ['-i', p]],
  kiro: (p) => ['kiro-cli', ['chat', p]],
};

const timeout = (args) => (args.timeout ? Number(args.timeout) * 1000 : undefined);

/** --budget 5 or --budget $5: stop starting tasks once the run has cost that many US dollars. */
/** --access ask|full|safe: what agents may do. Watched runs ask you; unwatched ones stay safe. */
export function accessArg(args, interactive = false) {
  if (args.access == null || args.access === true) return interactive ? 'ask' : 'safe';
  const a = String(args.access);
  if (!accessIds.includes(a)) throw new Error(`--access is ask, full or safe (not "${a}").`);
  return a;
}

export function budgetArg(args) {
  if (args.budget === undefined || args.budget === true) return null;
  const n = Number(String(args.budget).replace(/^\$/, ''));
  if (!(n > 0)) throw new Error(`--budget takes an amount in US dollars, e.g. --budget 5 (got "${args.budget}").`);
  return n;
}

function printRun(r) {
  const head = `${r.ok ? green('✓') : red('✗')} ${bold(r.agent)} ${dim(`${Math.round(r.durationMs / 1000)}s`)}`;
  console.log(`\n${head}\n${r.ok ? r.output : red(r.error || 'failed')}${!r.ok && r.output ? `\n${r.output}` : ''}`);
}

/** First meaningful lines of an agent's answer, markdown stripped, cut at a word boundary. */
export function previewLines(text, n = 3, width = 104) {
  return String(text).split('\n')
    .map((l) => l.replace(/^\s*#{1,6}\s+/, '').replace(/\*\*/g, '').replace(/`/g, '').trimEnd())
    .filter((l) => l.trim() && !/^[-*_]{3,}$/.test(l.trim()))
    .slice(0, n)
    .map((l) => (l.length > width ? `${l.slice(0, width).replace(/\s+\S*$/, '')}…` : l));
}

function printMsg(m) {
  const kind = { task: cyan('task'), result: green('result'), status: dim('status'), message: '' }[m.kind] ?? m.kind;
  console.log(`${dim(`#${m.seq} ${new Date(m.ts).toLocaleTimeString()}`)} ${bold(m.from)} → ${m.to} ${kind}`);
  console.log(`  ${m.text.split('\n').join('\n  ')}`);
}

function makeHandoff(cwd, args) {
  const session = resolveSession(cwd, { agent: args.from || 'auto', session: args.session });
  const h = buildHandoff(session, { git: args['no-git'] ? null : undefined, notes: args.note });
  const md = renderHandoff(h, { budget: args.short ? 'short' : 'normal' });
  return { session, h, md };
}

const COMMANDS = {
  init(args, cwd) {
    const targets = args.targets ? String(args.targets).split(',').map((s) => s.trim()) : undefined;
    const { sources, bundle, starter } = initBundle(cwd, { targets, force: args.force, dryRun: args['dry-run'] });
    console.log(bold('headagent init'));
    if (sources.length) {
      console.log(`Found ${sources.length} agent file(s):`);
      for (const s of sources) console.log(`  ${green('+')} ${s.path} ${dim(`(${TARGETS[s.target]?.label || s.target})`)}`);
    } else console.log(dim('No existing agent files found — created a starter .headagent/context.md.'));
    console.log(`\nBundle: .headagent/context.md${bundle.rules.length ? ` + ${bundle.rules.length} rule(s)` : ''}`);
    console.log(`Targets: ${bundle.manifest.targets.join(', ')}`);
    if (args['dry-run']) return;
    console.log('\nSyncing…');
    printSync(syncBundle(cwd, { adopt: sources.map((s) => s.path) }));
    console.log(`\n${green('✓')} Done. Edit ${cyan('.headagent/')} from now on and run ${cyan('headagent sync')}.${starter ? ` Start by filling in ${cyan('.headagent/context.md')}.` : ''}`);
    console.log(dim('  Tip: add `headagent check` to CI so agent files never drift.'));
  },

  sync(args, cwd) {
    const results = syncBundle(cwd, { force: args.force, dryRun: args['dry-run'] });
    printSync(results);
    if (!args['dry-run']) {
      const n = results.filter((r) => ['create', 'update', 'overwrite', 'remove'].includes(r.action)).length;
      console.log(`\n${green('✓')} ${n ? `${n} file(s) written` : 'Everything up to date'}.`);
    }
  },

  check(args, cwd) {
    const drift = checkBundle(cwd);
    if (!drift.length) { console.log(`${green('✓')} All agent files match .headagent/`); return; }
    console.log(`${red('✗')} ${drift.length} agent file(s) out of sync with .headagent/:`);
    printSync(drift);
    console.log(`\nRun ${cyan('headagent sync')} (or ${cyan('headagent import <file>')} to keep hand edits).`);
    process.exitCode = 1;
  },

  import(args, cwd) {
    if (!args._.length) throw new Error('Usage: headagent import <file…>');
    for (const r of importFiles(cwd, args._)) {
      if (r.error) console.log(`  ${red('✗')} ${r.path}: ${r.error}`);
      else if (r.rule) console.log(`  ${green('+')} ${r.path} → .headagent/rules/${r.rule}.md`);
      else console.log(`  ${r.sections ? green('+') : dim('=')} ${r.path} → ${r.sections} new section(s) in .headagent/context.md`);
    }
    console.log(`\nReview .headagent/context.md, then run ${cyan('headagent sync')}.`);
  },

  remember(args, cwd) {
    const fact = args._.join(' ');
    if (!hasBundle(cwd)) throw new Error('No .headagent/ here. Run `headagent init` first.');
    const r = appendMemory(cwd, fact, args.agent || 'human');
    console.log(r.added ? `${green('✓')} Remembered. Run ${cyan('headagent sync')} to share it with every agent.` : dim('Already in memory.'));
  },

  context(args, cwd) {
    process.stdout.write(renderUnified(loadBundle(cwd), { filePath: args.path }));
  },

  targets() {
    for (const id of TARGET_IDS) console.log(`  ${bold(id.padEnd(9))} ${TARGETS[id].label}`);
  },

  sessions(args, cwd) {
    const list = listSessions(cwd, { agent: args.agent || args.from, all: args.all });
    if (!list.length) { console.log(dim(`No Claude Code or Codex sessions found for ${cwd}.`)); return; }
    for (const s of list.slice(0, args.all ? 50 : 15)) {
      const when = new Date(s.updatedAt).toLocaleString();
      console.log(`  ${bold(agentLabel(s.agent).padEnd(11))} ${s.id.slice(0, 8)}  ${dim(when)}`);
    }
  },

  handoff(args, here) {
    const { session, h, md } = makeHandoff(here, args);
    if (args.stdout) { process.stdout.write(md); return; }
    const cwd = projectRoot(here); // kept at the repository root, wherever in it you run this
    const path = saveHandoff(cwd, md, h);
    console.log(`${green('✓')} Handoff from ${bold(agentLabel(session.agent))} saved → ${cyan(path.replace(cwd + '/', ''))}`);
    console.log(dim(`  ${h.stats.prompts} prompt(s) · ${h.files.length} file(s) · ${h.stats.commands} command(s)${h.stats.failedCommands ? ` (${h.stats.failedCommands} failed)` : ''} · status: ${h.status}`));
    console.log(`\nContinue elsewhere:  ${cyan('codex "$(headagent resume)"')}   ${dim('or')}   ${cyan('headagent switch <agent>')}`);
  },

  resume(args, here) {
    const cwd = projectRoot(here);
    let md;
    if (args.from || args.session || !listHandoffs(cwd).length) {
      md = makeHandoff(here, args).md;
    } else {
      const h = readHandoff(cwd, args._[0]);
      if (!h) throw new Error(`No handoff matching "${args._[0]}".`);
      md = h.markdown;
    }
    process.stdout.write(resumePrompt(md) + '\n');
  },

  handoffs(args, here) {
    const hs = listHandoffs(projectRoot(here));
    if (!hs.length) { console.log(dim('No handoffs yet. Create one with `headagent handoff`.')); return; }
    for (const h of hs) console.log(`  ${h.file}  ${dim(`${h.from || '?'} · ${h.status || '?'}`)}`);
  },

  switch(args, cwd) {
    const to = args._[0];
    if (!LAUNCHERS[to]) throw new Error(`Usage: headagent switch <${Object.keys(LAUNCHERS).join('|')}>`);
    const { session, h, md } = makeHandoff(cwd, { ...args, from: args.from || 'auto' });
    const path = saveHandoff(projectRoot(cwd), md, h);
    const prompt = resumePrompt(md);
    console.error(`${green('✓')} ${agentLabel(session.agent)} → ${bold(to)}  ${dim(`(handoff saved to ${path.replace(cwd + '/', '')})`)}`);
    if (args['no-launch']) { process.stdout.write(prompt + '\n'); return; }
    const [bin, argv] = LAUNCHERS[to](prompt);
    const r = spawnSync(bin, argv, { stdio: 'inherit', cwd });
    if (r.error?.code === 'ENOENT') {
      console.error(`${yellow('!')} \`${bin}\` is not installed or not on PATH. Here is the prompt to paste instead:\n`);
      process.stdout.write(prompt + '\n');
      return;
    }
    process.exitCode = r.status ?? 0;
  },


  // ---------------------------------------------------------------- orchestration
  agents(args, cwd) {
    const team = listAgents(cwd);
    console.log(bold('Agent CLIs (delegation targets)'));
    for (const a of installedAgents(manifestOf(cwd), { all: true })) {
      console.log(`  ${a.installed ? green('●') : dim('○')} ${a.id.padEnd(12)} ${a.label} ${a.installed ? '' : dim(`— \`${a.bin}\` not on PATH`)}`);
    }
    console.log(`\n${bold('On the bus')}`);
    if (!team.length) console.log(dim('  nobody yet — agents join when they start the headagent MCP server'));
    for (const a of team) console.log(`  ${a.online ? green('●') : dim('○')} ${a.name.padEnd(12)} ${dim(`last seen ${new Date(a.lastSeen).toLocaleString()}${a.client ? ` · ${a.client}` : ''}`)}`);
  },

  async delegate(args, cwd) {
    const [spec, ...rest] = args._;
    const task = rest.join(' ');
    if (!spec || !task) throw new Error('Usage: headagent delegate <agent[@model]> "<task>" [--mode read|write|yolo] [--model m] [--timeout <sec>]');
    const { agent, model: specModel } = parseAgentSpec(spec);
    const model = args.model || specModel;
    const mode = args.mode || 'read';
    console.error(`${cyan('→')} ${bold(agent)}${model ? dim(` · ${model}`) : ''} ${dim(`(${mode})`)} ${task.length > 80 ? task.slice(0, 79) + '…' : task}`);
    const r = await delegate(cwd, { agent, model, task, mode, from: args.as || 'human', timeoutMs: timeout(args) });
    printRun(r);
    if (!r.ok) process.exitCode = 1;
  },

  async fanout(args, cwd) {
    const task = args._.join(' ');
    const agents = String(args.to || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!task || !agents.length) throw new Error('Usage: headagent fanout "<task>" --to claude,codex,antigravity [--mode read]');
    console.error(`${cyan('⇉')} ${agents.map(bold).join(', ')} ${dim(`(${args.mode || 'read'})`)}`);
    const rs = await fanout(cwd, { agents, task, mode: args.mode || 'read', from: args.as || 'human', timeoutMs: timeout(args) });
    rs.forEach(printRun);
    if (rs.some((r) => !r.ok)) process.exitCode = 1;
  },

  async relay(args, cwd) {
    const goal = args._.join(' ');
    if (!goal) throw new Error('Usage: headagent relay "<goal>" [--chain claude:plan,codex:implement,antigravity:review] [--rounds 2]');
    const chain = args.chain ? parseChain(args.chain) : defaultChain(cwd);
    const rounds = args.rounds === undefined ? 1 : Number(args.rounds);
    console.log(`${bold('Relay')} ${dim('·')} ${chain.map((s) => `${s.agent}${s.model ? `@${s.model}` : ''}:${s.role}`).join(dim(' → '))}${rounds ? dim(`  (⟲ up to ${rounds} fix round${rounds > 1 ? 's' : ''})`) : ''}\n`);
    const res = await relay(cwd, {
      goal, chain, rounds, from: args.as || 'human', timeoutMs: timeout(args),
      onStep(e) {
        const tag = `${String(e.index + 1).padStart(2)}. ${e.agent}:${e.role}`;
        if (e.phase === 'start') console.log(`${cyan('▶')} ${tag} ${dim(`(${ROLES[e.role].mode})`)}`);
        else {
          const v = e.verdict ? `  ${e.verdict === 'APPROVE' ? green('APPROVE') : yellow('CHANGES')}` : '';
          console.log(`${e.ok ? green('✓') : red('✗')} ${tag} ${dim(`${Math.round(e.durationMs / 1000)}s`)}${v}`);
          const preview = previewLines(e.ok ? e.output : e.error || '', e.verdict ? 4 : 3).map((l) => dim(`     ${l}`)).join('\n');
          if (preview) console.log(preview);
        }
      },
    });
    const color = { approved: green, done: green, 'changes-requested': yellow, failed: red }[res.status] || String;
    console.log(`\n${bold('Result:')} ${color(res.status)}${res.report ? dim(`  · full log: ${res.report.replace(cwd + '/', '')}`) : ''}`);
    if (res.status === 'failed') process.exitCode = 1;
  },

  async work(args, cwd) {
    const agent = args.as || args._[0];
    if (!agent) throw new Error('Usage: headagent work --as <agent> [--loop] [--mode write]');
    console.error(`${cyan('⚙')} worker ${bold(agent)} ${args.loop ? dim('(waiting for tasks — Ctrl+C to stop)') : ''}`);
    const ac = new AbortController();
    process.once('SIGINT', () => { console.error(dim('\nstopping after the current task…')); ac.abort(); });
    const done = await work(cwd, {
      agent, loop: args.loop, mode: args.mode, timeoutMs: timeout(args), signal: ac.signal,
      onTask(e) {
        if (e.phase === 'start') console.log(`${cyan('▶')} ${e.task.id} ${e.task.title}`);
        else console.log(`${e.run.ok ? green('✓') : red('✗')} ${e.task.id} ${dim(`${Math.round(e.run.durationMs / 1000)}s`)}`);
      },
    });
    if (!args.loop) console.log(done.length ? `${green('✓')} ${done.length} task(s) processed.` : dim(`No open tasks for ${agent}.`));
  },

  /** One agent does the whole job, from your words, in one session; a critic looks at the result once. */
  async solo(args, cwd) {
    if (args.members) throw new Error('solo is one agent on the whole job. For several, use: headagent team "<goal>" --members …');
    if (!args._.join(' ') && !args['dry-run']) throw new Error('Usage: headagent solo "<what you want>" [--lead claude@opus] [--audit none] [--access full]');
    return COMMANDS.team({ ...args, solo: true, 'no-grill': args.grill ? undefined : true }, cwd);
  },

  async team(args, cwd) {
    if (args.demo) return runDemo();
    let goal = args._.join(' ');
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY && !process.env.CI);
    let team;
    budgetArg(args); // a bad --budget fails now, not after the lead's questions
    let worktrees = Boolean(args.worktrees);
    let grill = interactive && !args['no-grill'];
    if (!goal && interactive && !args['dry-run'] && !args.lead && !args.members && !args.team && !args.solo) {
      const config = loadConfig();
      const w = await startWizard(cwd, { config, header: !args.fromApp });
      if (!w) { console.log(dim('Not started.')); return; }
      ({ goal, team, worktrees, grill } = w);
    } else team = resolveTeam(cwd, { team: args.team, lead: args.lead, members: args.members, audit: args.audit, solo: args.solo });
    const manifest = manifestOf(cwd);
    if (args['dry-run'] || !goal) {
      console.log(`${bold('Team')}\n${orgChart(team, manifest, tty ? T : null)}`);
      if (!goal) console.log(`\n${dim('Run it:')} ${cyan(`headagent ${team.solo ? 'solo' : 'team'} "<goal>"`)}  ${dim('· watch from another terminal with')} ${cyan('headagent top')}`);
      return;
    }
    const rounds = args.rounds === undefined ? 1 : Number(args.rounds);
    const auditRounds = args['audit-rounds'] === undefined ? 1 : Number(args['audit-rounds']);
    let brief = args.brief ? readFileSync(resolve(cwd, args.brief), 'utf8') : null;
    let briefQa = [];
    let briefUsage = null; let leadSession = null;
    if (grill && !brief) ({ brief, briefQa, briefUsage, leadSession } = await interviewLead(cwd, { goal, team, manifest, timeoutMs: timeout(args) }));
    await watchTeamJob(cwd, args, { team, manifest, interactive, start: (onEvent) => runTeam(cwd, { goal, team, rounds, auditRounds, worktrees, brief, briefQa, briefUsage, leadSession, timeoutMs: timeout(args), from: args.as || 'human', onEvent, budget: budgetArg(args), approvePlan: Boolean(args['approve-plan']), gates: args.gate ? gateList(args.gate) : null, access: accessArg(args, interactive && !args['no-ui']) }) });
  },

  /**
   * Continue a conversation (a team run): `headagent continue` opens the latest in the app,
   * `headagent continue "what next"` hands it to the same lead and team, `--run <id>` picks one.
   */
  async continue(args, cwd) {
    const { listRuns, lastActive } = await import('./app.js');
    const { adoptConversation, repoConversations } = await import('./team.js');
    const runs = listRuns(cwd).filter((r) => (r.kind || 'team') === 'team' && r.team);
    // Conversations that came with the repository (a teammate's, or yours from another computer).
    const others = repoConversations(cwd);
    if (args.list) {
      if (!runs.length && !others.length) { console.log(dim('No conversations here yet. Start one: headagent team "<goal>"')); return; }
      for (const r of runs) console.log(`  ${cyan(r.id.padEnd(46))} ${dim(String(r.status || '').padEnd(18))} ${dim(`${(r.followUps?.length || 0) + 1} turn(s) · ${new Date(lastActive(r)).toLocaleString()}`)}\n    ${r.goal.split('\n')[0].slice(0, 100)}`);
      if (others.length) {
        console.log(`\n${dim('In the repository, from another machine or a teammate (.headagent/conversations/):')}`);
        for (const c of others) console.log(`  ${cyan(c.id.padEnd(46))} ${dim(String(c.status).padEnd(18))} ${dim(`${c.turns} turn(s)${c.at ? ` · ${new Date(c.at).toLocaleString()}` : ''}`)}\n    ${c.goal.split('\n')[0].slice(0, 100)}`);
      }
      return;
    }
    const want = args.run ? String(args.run) : null;
    const match = (list) => list.find((r) => r.id === want) || list.find((r) => r.id.startsWith(want) || r.id.includes(want));
    let rec = want ? match(runs) : runs[0];
    if (!rec && want && match(others)) {
      // Take it into this machine's records: the lead starts from its recap, with the same team.
      rec = adoptConversation(cwd, match(others).id);
      console.log(dim(`Picked up ${rec.id} from .headagent/conversations/: the lead starts from its recap.`));
    }
    if (!rec) throw new Error(want ? `No conversation "${want}" here. List them with: headagent continue --list` : `No conversation to continue in this repo yet. Start one: headagent team "<goal>"${others.length ? `\nOr continue one from the repository: headagent continue --list` : ''}`);
    const text = args._.join(' ').trim();
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY && !process.env.CI);
    if (!text) {
      if (interactive) return COMMANDS.home({ ...args, openRun: rec.id }, cwd);
      const turns = [rec.goal, ...(rec.followUps || []).map((f) => f.text)];
      console.log(`${bold(rec.goal.split('\n')[0])}\n${dim(`${rec.id} · ${rec.status} · ${turns.length} turn(s)${rec.leadSession ? ' · the lead remembers it' : rec.recap ? ' · the lead starts from its recap' : ''}`)}\n`);
      turns.slice(1).forEach((t, i) => console.log(`  ${dim(`follow-up ${i + 1}:`)} ${t.split('\n')[0].slice(0, 110)}`));
      if (rec.recap) console.log(`\n${dim('Recap')} ${dim(`(${rec.conversationFile || '.headagent/conversations/'})`)}\n${rec.recap.split('\n').slice(0, 12).map((l) => `  ${l}`).join('\n')}`);
      console.log(`\n${dim('Continue it:')} ${cyan('headagent continue "<what next>"')}${want ? cyan(` --run ${rec.id}`) : ''}`);
      return;
    }
    rec = recoverRun(cwd, rec.id) || rec; // closed mid-way (the terminal or app was closed)? then it is stopped, and continues
    if (!rec.ended) throw new Error('That conversation is still running: watch it with `headagent top`, or message an agent with `headagent steer`.');
    console.log(`${cyan('◆')} ${bold('Continuing')} ${rec.goal.split('\n')[0].slice(0, 80)} ${dim(`(${rec.id})`)}${rec.leadSession ? dim(' · the lead continues its session') : ''}`);
    const rounds = args.rounds === undefined ? 1 : Number(args.rounds);
    const auditRounds = args['audit-rounds'] === undefined ? 1 : Number(args['audit-rounds']);
    await watchTeamJob(cwd, args, { team: rec.team, manifest: manifestOf(cwd), interactive, start: (onEvent) => followUpRun(cwd, { runId: rec.id, feedback: text, from: args.as || 'human', onEvent, rounds, auditRounds, timeoutMs: timeout(args), budget: budgetArg(args), approvePlan: Boolean(args['approve-plan']), gates: args.gate ? gateList(args.gate) : null, access: args.access ? accessArg(args) : null }) });
  },

  ship(args, cwd) {
    const out = shipRun(cwd, shipOptions(args, { runId: args.run || args._[0] }));
    printShip(cwd, out);
  },

  async top(args, cwd) {
    if (args.demo) return runDemo();
    const width = process.stdout.columns || 110;
    if (args.replay) {
      const frames = loadTimeline(cwd, args.replay);
      const speed = Number(args.speed || 6);
      let v = 0; const at = frames.map((f, i) => (i ? (v += Math.min((f.t - frames[i - 1].t) / speed, 1500)) : 0));
      const t0 = Date.now();
      const idx = () => { const e = Date.now() - t0; let i = 0; while (i + 1 < at.length && at[i + 1] <= e) i++; return i; };
      if (!process.stdout.isTTY || args.once) { console.log(renderDashboard(frames.at(-1).snap, { width, color: Boolean(tty), now: frames.at(-1).t })); return; }
      await liveDashboard(() => frames[idx()].snap, { done: () => idx() === frames.length - 1, holdMs: 4000, now: () => frames[idx()].t + 0 });
      return;
    }
    if (!process.stdout.isTTY || args.once) { console.log(renderDashboard(snapshot(cwd, { runId: args.run }), { width, color: Boolean(tty) })); return; }
    await liveDashboard(() => snapshot(cwd, { runId: args.run }), { steer: true, from: args.as || 'human' });
  },

  locks(args, cwd) {
    const ls = listLeases(cwd);
    if (!ls.length) { console.log(dim('No files are leased. Agents lease files with the headagent_claim_files MCP tool (or `headagent lock <file…>`).')); return; }
    for (const l of ls) console.log(`  ${yellow(l.path)}  ${dim('←')} ${bold(l.agent)} ${dim(`until ${new Date(l.until).toLocaleTimeString()}${l.note ? ` · ${l.note}` : ''}`)}`);
  },

  lock(args, cwd) {
    if (!args._.length) throw new Error('Usage: headagent lock <file…> [--as name] [--ttl seconds]');
    const r = claimFiles(cwd, args.as || 'human', args._, { ttlSec: Number(args.ttl || 1800), note: args.note || '' });
    for (const p of r.granted) console.log(`  ${green('✓')} ${p}`);
    for (const c of r.conflicts) console.log(`  ${red('✗')} ${c.path} ${dim(`held by ${c.holder}`)}`);
    if (r.conflicts.length) process.exitCode = 1;
  },

  unlock(args, cwd) {
    const r = releaseFiles(cwd, args.as || 'human', args._);
    console.log(r.length ? `${green('✓')} released ${r.join(', ')}` : dim('Nothing to release.'));
  },

  // ---------------------------------------------------------------- bus
  send(args, cwd) {
    const [to, ...rest] = args._;
    if (!to || !rest.length) throw new Error('Usage: headagent send <agent|*> "<message>" [--as <name>]');
    const m = send(cwd, { from: args.as || 'human', to, text: rest.join(' ') });
    console.log(`${green('✓')} #${m.seq} → ${to}`);
  },

  approve(args, cwd) {
    const change = args.change === true ? null : args.change || (args._.length ? args._.join(' ') : null);
    const r = answerPlan(cwd, { runId: args.run, approve: !args.cancel && !change, change, cancel: Boolean(args.cancel), reason: args.cancel && args.cancel !== true ? String(args.cancel) : null, from: args.as || 'human' });
    const said = { approved: `${green('✓')} Plan approved: the team starts.`, change: `${cyan('↻')} Sent to the lead: it writes the plan again and asks you once more.`, cancelled: `${yellow('■')} Cancelled: nothing runs.` }[r.status];
    console.log(`${said} ${dim(`· run ${r.runId}`)}`);
  },

  steer(args, cwd) {
    const [to, ...rest] = args._;
    if (!to || !rest.length) throw new Error('Usage: headagent steer <agent> "<message>" [--run <id>] [--as <name>] [--revise]');
    const r = postSteer(cwd, { to, text: rest.join(' '), from: args.as || 'human', runId: args.run, revise: Boolean(args.revise) });
    console.log(`${green('✓')} #${r.msg.seq} → ${bold(to)}${r.task ? dim(` on ${r.task.id}`) : ''} ${dim(`· run ${r.run.id}`)}`);
    if (r.revise) {
      if (r.task) console.log(dim(`  ${to}'s task ${r.task.id} will be re-queued with your message as the revision and re-run.`));
      else console.log(`${yellow('!')} ${to} has no task right now; a revision needs a task for it to re-queue.`);
      return;
    }
    if (r.busy) console.log(dim(`  ${to} is stopped, gets your message, and carries on in the same session.`));
    else console.log(`${yellow('!')} ${to} is ${r.node.status || 'idle'} right now. A steer only reaches an agent while it works; for a regular message use ${cyan(`headagent send ${to} "…"`)}.`);
  },

  async inbox(args, cwd) {
    const who = args.as || 'human';
    const msgs = args.wait ? await waitInbox(cwd, who, Number(args.wait), { peek: args.peek }) : inbox(cwd, who, { peek: args.peek });
    if (!msgs.length) { console.log(dim('No new messages.')); return; }
    for (const m of msgs) printMsg(m);
  },

  tasks(args, cwd) {
    const ts = listTasks(cwd, { status: args.status });
    if (!ts.length) { console.log(dim('No tasks. Post one with `headagent task add "<title>" --to <agent>`.')); return; }
    const color = { open: cyan, claimed: yellow, done: green, failed: red };
    for (const t of ts) {
      const who = t.claimedBy || (t.assignee ? `→ ${t.assignee}` : 'anyone');
      console.log(`  ${bold(t.id.padEnd(4))} ${(color[t.status] || String)(t.status.padEnd(8))} ${t.title} ${dim(`· ${who}${t.dependsOn?.length ? ` · after ${t.dependsOn.join(',')}` : ''}`)}`);
      if (t.result) console.log(dim(`       ↳ ${t.result.split('\n')[0].slice(0, 110)}`));
    }
  },

  task(args, cwd) {
    const [sub, ...rest] = args._;
    if (sub === 'add') {
      const t = createTask(cwd, {
        title: rest.join(' '), description: args.desc || '', assignee: args.to, from: args.as || 'human',
        dependsOn: args.after ? String(args.after).split(',').map((s) => s.trim()) : [], mode: args.mode,
      });
      console.log(`${green('✓')} ${t.id} posted${t.assignee ? ` for ${t.assignee}` : ''}. Run it with ${cyan(`headagent work --as ${t.assignee || '<agent>'}`)}`);
    } else if (sub === 'done') {
      const [id, ...res] = rest;
      const t = completeTask(cwd, args.as || 'human', id, { result: res.join(' '), failed: args.failed });
      console.log(`${green('✓')} ${t.id} ${t.status}`);
    } else throw new Error('Usage: headagent task add "<title>" [--to agent] | headagent task done <id> "<result>"');
  },

  async log(args, cwd) {
    const limit = Number(args.limit || 30);
    let msgs = readLog(cwd, { limit });
    msgs.forEach(printMsg);
    if (!args.follow && !args.f) return;
    let last = msgs.at(-1)?.seq || readLog(cwd).at(-1)?.seq || 0;
    for (;;) {
      await sleep(500);
      msgs = readLog(cwd, { since: last });
      msgs.forEach(printMsg);
      if (msgs.length) last = msgs.at(-1).seq;
    }
  },


  async onboard() {
    await runOnboarding();
  },

  /** `headagent` alone: the intro (onboarding on the first run), then the interactive app. */
  async home(args, cwd) {
    if (loadConfig()?.animation === false) process.env.HEADAGENT_NO_ANIMATION = '1';
    const firstRun = !loadConfig();
    if (firstRun) await runOnboarding();
    else if (!args.openRun) await playIntro({ first: false, version: VERSION, roster: rosterOf(loadConfig()) });
    const { runApp } = await import('./app.js');
    const commands = { ...COMMANDS, team: (a, c) => COMMANDS.team({ ...a, fromApp: true }, c) };
    await runApp(cwd, {
      commands, version: VERSION, firstRun, openRun: args.openRun,
      readiness: async () => Object.fromEntries((await checkAgents({})).map((r) => [r.id, r])),
    });
  },

  setup(args) {
    const only = args.agent ? String(args.agent).split(',').map((s) => s.trim()) : undefined;
    const { command, results } = setup({ only, dryRun: args['dry-run'] });
    console.log(`${bold('headagent setup')} ${dim(`· server: ${command.command} ${command.args.join(' ')}`)}\n`);
    const icon = { added: green('✓'), ok: green('✓'), planned: cyan('→'), skipped: dim('·'), error: red('✗') };
    for (const r of results) console.log(`  ${icon[r.status]} ${r.label.padEnd(12)} ${r.status === 'skipped' ? dim(r.detail) : r.detail}`);
    const added = results.filter((r) => r.status === 'added').length;
    if (results.some((r) => r.status === 'error')) process.exitCode = 1;
    if (!args['dry-run']) console.log(`\n${added ? `${green('✓')} Restart those agents to load headagent. ` : ''}Check anytime with ${cyan('headagent doctor')}.`);
  },

  async doctor(args, cwd) {
    const d = doctor(cwd);
    const ok = (b) => (b ? green('✓') : red('✗'));
    console.log(`${bold('headagent doctor')} ${dim(`· node ${d.node} · server: ${d.server.command} ${d.server.args.join(' ')}`)}\n`);
    console.log(bold('Agents'));
    for (const a of d.agents) {
      const cli = a.cli ? green(a.cli) : dim('CLI not on PATH');
      const mcp = a.error ? red(a.error) : a.wired ? green('MCP connected') : a.detected ? yellow('MCP not connected → headagent setup') : dim('MCP not connected');
      console.log(`  ${a.cli || a.wired ? ok(a.wired) : dim('·')} ${a.label.padEnd(12)} ${cli}  ·  ${mcp}`);
    }
    if (d.codexSandbox) console.log(`\n${red('✗')} ${bold('Codex can\'t run commands here:')} its sandbox (bubblewrap) is blocked: ${d.codexSandbox.detail}\n  In read, check and write mode it can't even read files.\n  ${dim(d.codexSandbox.fix)}`);
    console.log(`\n${bold('This repo')}`);
    console.log(`  ${ok(d.repo.git)} git repository`);
    console.log(`  ${ok(d.repo.bundle)} .headagent/ bundle${d.repo.bundle ? '' : dim(' → headagent init')}`);
    if (d.repo.bundle) console.log(`  ${ok(d.repo.drift === 0)} agent files in sync${d.repo.drift ? yellow(` (${d.repo.drift} drifted → headagent sync)`) : ''}`);
    console.log('');
    await printScreenStatus(manifestOf(cwd));
    console.log(`\n${bold('Bus')}  ${d.bus.agents} agent(s) seen · ${d.bus.open} open / ${d.bus.claimed} claimed task(s)`);
    const runnable = d.agents.filter((a) => a.cli && RUNNER_IDS.includes(a.id)).length;
    console.log(`\n${runnable >= 2 ? green('Ready for cross-agent relays.') : runnable === 1 ? yellow('One agent CLI found — install a second to relay across vendors.') : yellow('No agent CLI found on PATH.')}`);
  },

  async screen(args, cwd) {
    const sub = args._[0];
    const manifest = manifestOf(cwd);
    if (sub === 'doctor' || sub === 'status') return printScreenStatus(manifest);
    if (sub === 'decider') {
      const m = args._[1];
      await setDecider(m && m !== 'default' ? m : null);
      console.log(m === 'none' ? `${green('✓')} No decision model: risky steps wait for you, done is taken as said.`
        : m && m !== 'default' ? `${green('✓')} The screen agent checks its work with ${bold(m)}.` : `${green('✓')} The screen agent picks its decision model itself again.`);
      return;
    }
    if (sub === 'stt') {
      const m = args._[1];
      await setStt(m && m !== 'default' ? m : null);
      console.log(m && m !== 'default' ? `${green('✓')} Voice is turned into text by ${bold(m)}.` : `${green('✓')} Speech to text is picked by itself again.`);
      return;
    }
    if (sub === 'serve') return screenServe(args, manifest);
    if (sub === 'apps' || sub === 'windows') {
      const { pickDriver } = await import('./screen/drivers.js');
      const d = pickDriver();
      if (!d.listWindows) throw new Error(`${d.label} cannot list windows.`);
      const wins = await d.listWindows();
      if (args.json) { console.log(JSON.stringify(wins, null, 2)); return; }
      if (!wins.length) { console.log(dim('No windows found.')); return; }
      for (const w of wins) console.log(`  ${w.focused ? green('●') : dim('·')} ${bold(w.app || '?')} ${w.title ? dim(`— ${w.title}`) : ''} ${dim(`${w.width}×${w.height} at ${w.x},${w.y}`)}`);
      return;
    }
    if (sub === 'elements' || sub === 'ax') {
      const r = await screenElements({ app: typeof args.app === 'string' ? args.app : undefined });
      if (args.json) { console.log(JSON.stringify(r, null, 2)); return; }
      console.log(`${bold(r.app || 'frontmost app')} ${dim(`· ${r.count} element(s)${r.inScreenshotPixels ? '' : ' · screen pixels'}`)}\n${r.text}`);
      return;
    }
    if (sub === 'replay' || sub === 'traces') {
      const t = await import('./screen/trace.js');
      if (sub === 'traces' || args.list) {
        const all = t.listTraces();
        if (!all.length) { console.log(dim('No runs recorded yet.')); return; }
        for (const x of all.slice(0, 20)) console.log(`  ${dim(x.id)}  ${x.status === 'done' ? green(x.status) : yellow(x.status || '?')}  ${x.steps ?? '?'} step(s)  ${x.task || ''}`);
        return;
      }
      const tr = t.readTrace(args._[1] || 'last');
      if (!tr) throw new Error(args._[1] ? `No run "${args._[1]}" (headagent screen traces lists them).` : 'No runs recorded yet.');
      if (args.json) { console.log(JSON.stringify(tr, null, 2)); return; }
      console.log(t.renderReplay(tr, { color: process.stdout.isTTY, width: process.stdout.columns || 100 }));
      return;
    }
    if (sub === 'bench') {
      const t = await import('./screen/trace.js');
      const { pickDriver } = await import('./screen/drivers.js');
      const { look } = await import('./screen/agent.js');
      const { makeBrain, imageTier } = await import('./screen/brain.js');
      const { resolveBrain } = await import('./screen/index.js');
      const d = pickDriver();
      if (d.missing.length) throw new Error(`Cannot see the screen here: missing ${d.missing.join(', ')}. ${d.fix}`);
      const spec = args.model === 'none' ? null : resolveBrain(args.model, { manifest });
      const brain = spec ? makeBrain(spec) : null;
      const n = Number(args.runs) || 5;
      const r = await t.bench({ driver: d, brain, n, look, tier: spec ? imageTier(spec) : undefined, inferenceRuns: brain ? Math.min(n, Number(args['model-runs']) || 3) : 0 });
      if (args.json) { console.log(JSON.stringify(r, null, 2)); return; }
      console.log(t.renderBench(r, { driver: d.label, brain: brain?.label }));
      return;
    }
    if (sub === 'live') {
      const v = String(args._[1] || '').toLowerCase();
      if (!['on', 'off'].includes(v)) {
        const l = liveSetting();
        console.log(`Live input is ${l.live ? green('on') : yellow('off')} ${dim(`(${l.from})`)}
${dim('headagent screen live on | off')}`);
        return;
      }
      setLive(v === 'on');
      console.log(v === 'on'
        ? `${green('✓')} Live input on: the screen agent now really clicks and types, on this machine.
  ${dim('Move the mouse while it works and it stops. Sends, deletes and destructive commands still wait for you (unless the task runs in yolo mode).')}`
        : `${green('✓')} Live input off: the screen agent only reports what it would do.`);
      return;
    }
    if (sub === 'model') {
      const m = args._[1];
      setModel(m && m !== 'default' ? m : null);
      console.log(m && m !== 'default' ? `${green('✓')} The screen agent uses ${bold(m)} by default.` : `${green('✓')} The screen agent picks its model itself again.`);
      return;
    }
    if (sub === 'look' || sub === 'shot') {
      const f = await screenLook({ model: args.model });
      const out = resolve(cwd, args._[1] || `screen-${new Date().toISOString().replace(/[:.]/g, '-')}.png`);
      writeFileSync(out, f.png);
      console.log(`${green('✓')} ${out}  ${dim(`${f.width}×${f.height} (screen ${f.screen.width}×${f.screen.height}); commands use the screenshot's pixels`)}`);
      return;
    }
    if (sub === 'act') {
      const text = args._.slice(1).join('\n');
      if (!text) throw new Error('Usage: headagent screen act "click 400 300" ["type \\"hello\\""…] [--live] — coordinates in the last screenshot (headagent screen look)');
      const r = await screenAct(text, { mode: args.mode || 'write', live: args.live ? true : args['dry-run'] ? false : undefined });
      for (const x of r.results) console.log(`  ${x.verdict === 'run' ? green('✓ ran') : x.verdict === 'dry' ? yellow('· dry') : red(`✗ ${x.verdict}`)} ${x.line}${x.reason ? dim(` — ${x.reason}`) : ''}`);
      if (!r.live) console.log(dim('\nDry run: live input is off (headagent screen live on, or --live).'));
      return;
    }
    let task = (sub === 'run' ? args._.slice(1) : args._).join(' ');
    if (!task.trim() && (args.voice || args['voice-file'])) task = await voiceTask(args, cwd);
    if (!task.trim()) throw new Error('Usage: headagent screen "<task>" [--mode read|check|write|yolo] [--model vendor:model] [--live | --dry-run] [--app <name>] [--input drive|background] [--steps 20] (or --voice)');
    const mode = args.mode || 'check';
    let live = args.live ? true : args['dry-run'] ? false : undefined;
    const json = Boolean(args.json);
    const willAct = mode !== 'read' && (live ?? liveSetting().live);
    if (!json && willAct && process.stdin.isTTY && process.stdout.isTTY) {
      console.log(`${yellow('!')} The screen agent will move your mouse and type. ${dim('Move the mouse at any time to take over; it stops.')}`);
      if (!(await askYes('Start?', { def: true }))) { console.log(dim('Not started.')); return; }
    }
    const ac = new AbortController();
    const stop = () => ac.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const emit = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
    try {
      const r = await runScreen({
        task, mode, model: args.model, live, maxSteps: args.steps, manifest, signal: ac.signal, framesDir: args.frames ? resolve(cwd, args.frames) : null,
        input: typeof args.input === 'string' ? args.input : undefined, targetApp: typeof args.app === 'string' ? args.app : undefined,
        display: args.display !== undefined ? Number(args.display) : undefined, decider: typeof args.decider === 'string' ? args.decider : undefined, stream: !args['no-stream'],
        confirm: !json && process.stdin.isTTY ? async (c) => askYes(`${yellow('?')} ${c.reason || 'This step needs your OK'}: ${c.action}. Go ahead?`, { def: false }) : undefined,
        onEvent: (e) => {
          if (e.type !== 'step') { if (json) emit({ ...e, type: `screen.${e.type}` }); return; }
          if (json) emit({ ...e, type: 'screen.step' });
          else console.error(`${dim(`step ${e.step}`)} ${e.thought ? `${e.thought}` : ''}${e.actions.length ? `\n  ${e.actions.map((a) => `${e.live ? cyan('→') : dim('(dry)')} ${a}`).join('\n  ')}` : ''}`);
        },
      });
      if (json) {
        emit({ type: 'result', result: r.output, is_error: !r.ok, status: r.status, model: r.model, live: r.live, usage: r.usage ? { input_tokens: r.usage.inputTokens, output_tokens: r.usage.outputTokens } : undefined, ...(typeof r.usage?.costUsd === 'number' ? { total_cost_usd: r.usage.costUsd } : {}) });
      } else {
        console.log(`\n${r.ok ? green('✓') : red('✗')} ${bold(r.status)} ${dim(`· ${r.model} · ${r.steps} step(s)${r.live ? (r.input === 'background' ? ' · in the background' : '') : mode === 'read' ? ' · look only' : ' · dry run'}${r.trace ? ` · headagent screen replay ${r.trace}` : ''}`)}\n${r.output}`);
      }
      if (!r.ok) process.exitCode = 1;
    } catch (e) {
      if (!json) throw e;
      emit({ type: 'result', result: e.message, is_error: true, status: 'error' });
      process.exitCode = 1;
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  },

  async mcp(args) {
    if (args.setup) {
      const npx = '"command": "npx", "args": ["-y", "headagent", "mcp"]';
      console.log(`${bold('Claude Code')}\n  claude mcp add headagent -- npx -y headagent mcp\n`);
      console.log(`${bold('Codex')}  ${dim('(~/.codex/config.toml — raise the tool timeout so delegation can run)')}\n  [mcp_servers.headagent]\n  command = "npx"\n  args = ["-y", "headagent", "mcp"]\n  tool_timeout_sec = 1800\n`);
      console.log(`${bold('Antigravity')}  ${dim('(~/.gemini/config/mcp_config.json, or .agents/mcp_config.json in the repo)')}\n  { "mcpServers": { "headagent": { ${npx} } } }\n`);
      console.log(`${bold('Gemini CLI')}  ${dim('(~/.gemini/settings.json)')}\n  { "mcpServers": { "headagent": { ${npx}, "timeout": 1800000 } } }\n`);
      console.log(`${bold('Cursor')}  ${dim('(.cursor/mcp.json)')}\n  { "mcpServers": { "headagent": { ${npx} } } }`);
      console.log(dim('\nInstalled globally? Use command "headagent" with args ["mcp"]. Each agent gets its own name on the bus automatically (from its MCP client info); override with env HEADAGENT_AGENT=<name>.'));
      return;
    }
    await serve();
  },
};

async function voiceTask(args, cwd) {
  const v = await import('./screen/voice.js');
  const { loadConfig } = await import('./config.js');
  let audio;
  let mime = 'audio/wav';
  if (args['voice-file']) {
    audio = readFileSync(resolve(cwd, args['voice-file']));
    const ext = String(args['voice-file']).split('.').pop().toLowerCase();
    mime = { webm: 'audio/webm', ogg: 'audio/ogg', mp3: 'audio/mpeg', m4a: 'audio/mp4', flac: 'audio/flac' }[ext] || 'audio/wav';
  }
  else {
    const seconds = Number(args.seconds) || 8;
    console.error(`${cyan('●')} Listening for ${seconds}s… ${dim('say the task')}`);
    const r = await v.recordAudio({ seconds });
    audio = r.audio || r;
  }
  const t = await v.transcribe(audio, { mime, config: loadConfig() });
  if (!t.text.trim()) throw new Error('Heard nothing: try again, closer to the microphone (or type the task).');
  console.error(`${dim('heard')} “${t.text}” ${dim(`· ${t.stt} · ${t.ms} ms`)}`);
  return t.text;
}

async function screenServe(args, manifest) {
  const { startServer, loadOrCreateToken, tokenPath } = await import('./screen/server.js');
  const token = loadOrCreateToken();
  if (args['print-token']) { console.log(token); return; }
  const engine = makeEngine({ manifest, overrides: { model: typeof args.model === 'string' ? args.model : undefined, decider: typeof args.decider === 'string' ? args.decider : undefined } });
  const srv = await startServer({ engine, host: typeof args.host === 'string' ? args.host : '127.0.0.1', port: args.port !== undefined ? Number(args.port) : 8765, token, log: (line, level) => (args.json ? process.stdout.write(`${JSON.stringify({ type: 'log', level, line })}\n`) : console.error(level === 'error' ? red(line) : dim(line))) });
  const url = srv.url || `http://${srv.host || '127.0.0.1'}:${srv.port}`;
  if (args.json) process.stdout.write(`${JSON.stringify({ type: 'listening', url, port: srv.port })}\n`);
  else {
    const l = liveSetting();
    console.log(`${green('●')} Screen brain server on ${bold(url)} ${dim(`· token in ${tokenPath()}`)}`);
    console.log(`  ${dim(`live input ${l.live ? 'on' : 'off (tasks run as dry runs)'} · protocol: spec/screen-protocol.md · Ctrl+C stops it`)}`);
  }
  await new Promise((done) => {
    const stop = () => { Promise.resolve(srv.close()).finally(done); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}

async function printScreenStatus(manifest) {
  const s = await screenStatus({ manifest });
  const ok = (b) => (b ? green('✓') : red('✗'));
  console.log(`${bold('Screen agent')} ${dim(`· ${s.driver.label}`)}`);
  console.log(`  ${ok(!s.driver.missing.length)} screen and input${s.driver.missing.length ? red(` — missing ${s.driver.missing.join(', ')}`) : dim(` (${s.driver.capturer})`)}`);
  if (s.driver.missing.length && s.driver.fix) console.log(`    ${dim(s.driver.fix)}`);
  console.log(`  ${ok(Boolean(s.brain))} model ${s.brain ? bold(s.brain) : red('none')}${s.brain ? dim('  (headagent screen model <vendor:model> to change it)') : ''}`);
  if (!s.brain && s.brainError) console.log(`    ${dim(s.brainError)}`);
  console.log(`  ${s.live ? green('●') : yellow('○')} live input ${s.live ? green('on') : yellow('off: dry runs only')} ${dim(`(${s.from})`)}`);
  const ax = s.accessibility;
  console.log(`  ${ok(ax.ok)} accessibility ${ax.ok ? dim(`(${ax.backend}: element refs, --app, background input)`) : yellow(`off${ax.missing?.length ? ` — missing ${ax.missing.join(', ')}` : ''}`)}`);
  if (!ax.ok && ax.fix) console.log(`    ${dim(ax.fix)}`);
  const bi = s.driver.backgroundInput;
  if (bi) console.log(`  ${ok(bi.keys || bi.mouse)} input to one window ${dim(`(keys ${bi.keys ? 'yes' : 'no'}, mouse ${bi.mouse ? 'yes' : 'no'}${bi.note ? `: ${bi.note}` : ''})`)}`);
  for (const n of s.driver.notes || []) console.log(`  ${yellow('!')} ${dim(n)}`);
  console.log(`  ${dim('·')} decision model ${bold(s.decider)}  ${dim('· voice')} ${s.stt ? bold(s.stt) : dim('none (install whisper.cpp or set OPENAI_API_KEY / GROQ_API_KEY / GEMINI_API_KEY)')}`);
  if (s.driver.id !== 'none' && !s.driver.canTrackCursor) console.log(`  ${yellow('!')} ${dim('Wayland: it cannot see the pointer, so moving the mouse does not stop it; stop it with Ctrl+C (or the dashboard).')}`);
}

async function runDemo() {
  const demo = demoRun();
  const t0 = Date.now();
  const width = process.stdout.columns || 110;
  if (!process.stdout.isTTY) { console.log(renderDashboard(demo.at(demo.length * 1000), { width, color: false, now: t0 + demo.length * 1000 })); return; }
  const { frame } = await liveDashboard(() => demo.at(Date.now() - t0), { done: (s) => Boolean(s.run.ended), holdMs: 3000 });
  console.log(frame);
  console.log(`\n${dim('That was a simulated run (no agents were called).')} Try it for real: ${cyan('headagent team "<goal>"')}`);
}

function shipOptions(args, extra = {}) {
  return {
    branch: typeof args.branch === 'string' ? args.branch : undefined,
    stay: Boolean(args.stay), push: Boolean(args.push || args.pr), pr: Boolean(args.pr),
    base: args.base, remote: args.remote || 'origin', draft: !args['no-draft'], force: Boolean(args.force), ...extra,
  };
}

function printShip(cwd, out) {
  const short = out.commit.slice(0, 7);
  console.log(`\n${green('✓')} Committed ${shipCount(out.files)} to ${bold(out.branch)} ${dim(`(${short} ${out.subject})`)}`);
  if (out.switched) {
    console.log(`  You are on ${cyan(out.branch)} now${out.from ? dim(` (was ${out.from})`) : ''}${out.clean ? dim(' · the working tree is clean') : ''}.`);
  } else console.log(`  You are still on ${cyan(out.from || 'HEAD')}, with the changes uncommitted here. ${dim(`git switch ${out.branch} to go there.`)}`);
  if (out.preexisting?.length) console.log(dim(`  Left out (already uncommitted before the run, still uncommitted): ${out.preexisting.slice(0, 5).join(', ')}${out.preexisting.length > 5 ? ', …' : ''}`));
  if (out.pushed) console.log(`${cyan('↑')} Pushed to ${bold(`${out.remote}/${out.branch}`)}`);
  if (out.pr) console.log(`${cyan('◆')} ${out.pr.draft ? 'Draft pull request' : 'Pull request'}: ${T.under(out.pr.url)}`);
  for (const n of out.notes || []) console.log(`${yellow('!')} ${n}`);
  if (!out.pr && out.compareUrl) console.log(`  Open the pull request here: ${T.under(out.compareUrl)}`);
  else if (!out.pr && out.base) console.log(dim(`  Open a pull request from ${out.branch} into ${out.base} on your git host.`));
  if (!out.pushed && hasRemote(cwd)) console.log(dim(`  Push it when you're ready: git push -u origin ${out.branch}`));
}

/**
 * After a team run: ship it when --branch/--push/--pr say so (approved/done runs only), or, in a
 * terminal after an approved run, ask. Never pushes or opens a PR without a flag or a yes.
 */
async function offerShip(cwd, args, res, { interactive }) {
  const asked = args.branch || args.pr || args.push;
  let opts = null;
  const shippable = ['approved', 'done'].includes(res.status);
  if (interactive && !asked) {
    console.log('');
    if (!shippable) {
      console.log(`${yellow('!')} The run did not finish cleanly (${bold(res.status)}). Check the report, then ${cyan(`headagent ship --run ${res.runId} --force`)} to commit anyway.`);
      return;
    }
    if (!(await askYes(`The run is ${bold(res.status)}. Approve this output?`, { def: true }))) {
      console.log(dim('  Not approved. The changes are still in the working tree — review them, then commit yourself or re-run.'));
      return;
    }
  } else if (asked && !shippable) {
    console.log(`\n${yellow('!')} Not committing: the run ended ${bold(res.status)}. Check the changes, then ${cyan(`headagent ship --run ${res.runId} --force`)}.`);
    return;
  }
  if (!shippable) return;
  if (asked) {
    opts = shipOptions(args, { runId: res.runId });
  } else if (interactive && isGitRepo(cwd)) {
    let files = [];
    try { files = teamChanges(cwd, findRun(cwd, res.runId)).files.filter((f) => !isConversationFile(f)); } catch (e) {
      console.log(dim(`  Could not tell which files the team changed: ${e.message}`));
      console.log(dim(`  Commit them yourself, or later: headagent ship --run ${res.runId}`));
      return;
    }
    if (!files.length) {
      console.log(dim('  Nothing changed — there is nothing to commit.'));
      return;
    }
    console.log('');
    if (!(await askYes(`Commit this to a new branch? ${dim(`(${files.length} file(s) the team changed)`)}`, { def: true }))) {
      console.log(dim(`  Left uncommitted. Later: headagent ship --run ${res.runId}`));
      return;
    }
    const pr = hasRemote(cwd) && await askYes('Push it and open a draft pull request?', { def: false });
    opts = shipOptions(args, { runId: res.runId, push: pr, pr });
  } else if (interactive) {
    console.log(dim('  Not a git repository — nothing to commit.'));
    return;
  }
  if (!opts) return;
  try {
    printShip(cwd, shipRun(cwd, opts));
  } catch (e) {
    console.error(`${red('✗')} ${e.message}`);
    process.exitCode = 1;
  }
}

/** Show a team run as it goes (the live dashboard in a terminal, plain lines otherwise), then its result. */
/** In a plain terminal: approve the plan right here (Enter), ask for a change (type it), or cancel (q). */
async function askPlan(cwd, runId) {
  try {
    const a = (await askLine('Enter approves · type a change for the lead · q cancels: ')).trim();
    answerPlan(cwd, { runId, ...(a === '' ? { approve: true } : /^(q|quit|cancel)$/i.test(a) ? { cancel: true } : { change: a }) });
  } catch (e) {
    if (!/no plan|has no plan/i.test(e.message)) console.log(dim(`  ${e.message} — use headagent approve`));
  }
}

async function watchTeamJob(cwd, args, { team, manifest, interactive, start }) {
  const ui = process.stdout.isTTY && !args['no-ui'] && !process.env.CI;
  let plain = !ui;
  const lines = (e) => {
    if (!plain) return;
    if (e.type === 'start') console.log(`${bold('Team')} ${dim(e.runId)}\n${orgChart(team, manifest, tty ? T : null)}\n`);
    if (e.type === 'lead') console.log(`${cyan('◆')} ${bold(e.lead)} ${e.status}`);
    if (e.type === 'plan-approval' && e.phase === 'pending') {
      console.log(`\n${bold('Plan')} ${dim(`(${e.plan.length} task(s)) — waiting for your OK`)}\n${e.plan.map((t) => `  ${t.key} ${bold(t.assignee)} ${dim(`(${t.mode})`)} ${t.title}`).join('\n')}`);
      if (process.stdin.isTTY) askPlan(cwd, e.runId);
      else console.log(dim(`  Approve from another terminal: headagent approve  ·  --change "…"  ·  --cancel`));
    }
    if (e.type === 'plan-approval' && e.phase !== 'pending') console.log(`${e.phase === 'approved' ? green('✓') : e.phase === 'cancelled' ? yellow('■') : cyan('↻')} plan ${e.phase}${e.text ? dim(`: ${e.text}`) : ''}`);
    if (e.type === 'budget') console.log(`${yellow('!')} budget reached ($${e.costUsd.toFixed(2)} of $${e.budgetUsd.toFixed(2)}): ${e.skipped} task(s) not started`);
    if (e.type === 'audit' && e.phase === 'start') console.log(`${cyan('◎')} ${bold(e.auditor)} ${team.solo ? 'looks at the result' : 'auditing the lead\'s result'}${e.round > 1 ? ' again' : ''}`);
    if (e.type === 'audit' && e.phase === 'end') console.log(`${e.verdict === 'APPROVE' ? green('✓') : e.ok ? yellow('!') : red('✗')} ${bold(e.auditor)} ${e.verdict || (e.ok ? 'no verdict' : 'failed')}`);
    if (e.type === 'steer') for (const s of e.steers) console.log(`${cyan(s.revise ? '↺' : '✉')} ${bold(e.agent)}${e.task ? dim(` ${e.task}`) : ''} ${dim(`${s.from}:`)} ${s.text} ${dim(s.revise ? '(re-queued for a revision)' : e.how === 'resume' ? '(resumed its session)' : '(restarted with it)')}`);
    if (e.type === 'task' && e.phase === 'start') console.log(`${cyan('▶')} ${e.task.busId} ${bold(e.member)}${e.task.model ? dim(` on ${e.task.model}`) : ''} ${dim(`(${e.task.mode})`)} ${e.task.title}`);
    if (e.type === 'task' && e.phase === 'end') {
      console.log(`${e.task.status === 'done' ? green('✓') : red('✗')} ${e.task.busId} ${bold(e.member)} ${dim(`${Math.round((e.task.durationMs || 0) / 1000)}s`)}`);
      const preview = previewLines(e.task.result || '', 2).map((l) => dim(`     ${l}`)).join('\n');
      if (preview) console.log(preview);
    }
  };
  let finished = false;
  let runId = null;
  const job = start((e) => { if (e.type === 'start') runId = e.runId; lines(e); })
    .finally(() => { finished = true; });
  if (ui) {
    while (!runId && !finished) await sleep(50);
    const { frame, quit } = await liveDashboard(() => snapshot(cwd, { runId }), { done: () => finished, holdMs: 1200, steer: true, from: args.as || 'human' });
    if (quit && !finished) { plain = true; console.log(dim('Dashboard closed — the team keeps working. Watch again with `headagent top`.')); }
    else console.log(frame);
  }
  const res = await job;
  const color = { approved: green, done: green, 'changes-requested': yellow, failed: red, 'audit-rejected': red }[res.status] || String;
  console.log(`\n${bold('Result:')} ${color(res.status)}${res.audit ? dim(` · audit by ${res.audit.auditor}: ${res.audit.verdict || 'none'}`) : ''}${res.costUsd ? dim(` · $${res.costUsd.toFixed(2)}`) : ''}${res.report ? dim(`  · report: ${res.report.replace(cwd + '/', '')}`) : ''}`);
  const summary = previewLines(String(res.review || '').replace(/^VERDICT:.*\n?/, ''), 6, 110);
  if (summary.length) console.log(summary.map((l) => `  ${l}`).join('\n'));
  if (res.audit?.verdict === 'CHANGES') {
    const findings = previewLines(String(res.audit.output || '').replace(/^VERDICT:.*\n?/, ''), 5, 110);
    console.log(`\n${bold('Auditor findings:')}\n${findings.map((l) => `  ${l}`).join('\n')}`);
  }
  printDone(cwd, res);
  if (['failed', 'audit-rejected'].includes(res.status)) process.exitCode = 1;
  await offerShip(cwd, args, res, { interactive });
  // The run is a conversation: keep talking to the lead, in the app, where you left off.
  if (!res.runId) return;
  if (interactive && !args['no-ui']) {
    console.log('');
    if (await askYes(`Keep talking to ${bold(team.name)} about it? ${dim('(it answers, or takes more work to the team)')}`, { def: true })) return COMMANDS.home({ openRun: res.runId }, cwd);
    console.log(dim('  Later: headagent continue'));
  } else console.log(dim(`\nContinue the conversation: headagent continue "<what next>"${args.run ? ` --run ${res.runId}` : ''}`));
}

/** What this turn of the run did: each task, who did it and how it went, and the files that changed. */
function printDone(cwd, res) {
  const rec = readState(cwd).runs?.[res.runId];
  if (!rec) return;
  const tasks = turnTasks(rec, rec.followUps?.length || 0);
  if (tasks.length) {
    console.log(`\n${bold('What was done')}`);
    for (const t of tasks) {
      console.log(`  ${t.status === 'done' ? green('✓') : t.status === 'failed' ? red('✗') : dim('·')} ${t.id} ${t.title} ${dim(`${t.assignee || ''}${t.model ? ` · ${t.model}` : ''}`)}`);
      if (t.status === 'failed') console.log(`      ${yellow(String(t.result || '').replace(/^FAILED:\s*/, '').split('\n')[0].slice(0, 110))}`);
    }
  }
  try {
    const files = teamChanges(cwd, findRun(cwd, res.runId)).files.filter((f) => !isConversationFile(f));
    if (files.length) console.log(`  ${bold(`Changed ${files.length} file${files.length > 1 ? 's' : ''}:`)} ${dim(`${files.slice(0, 8).join(', ')}${files.length > 8 ? `, +${files.length - 8}` : ''}`)}`);
  } catch { /* not a git repo, or no snapshot */ }
}

/** The lead studies the repo, asks the human its questions in rounds, and writes the brief. */
async function interviewLead(cwd, { goal, team, manifest, timeoutMs }) {
  console.log(`\n${cyan('◆')} ${bold(team.name)} ${dim(`(${team.agent}${team.model ? ` · ${team.model}` : ''})`)} is reading the repo and your goal before it plans…`);
  let history = [];
  const usage = { costUsd: 0, inputTokens: 0, outputTokens: 0 };
  for (let attempt = 0; ; attempt++) {
    const b = await runBrief(cwd, {
      goal, lead: team, manifest, timeoutMs, history,
      ask: (qs, meta) => askRound(qs, meta),
      onEvent: (e) => { if (e.type === 'thinking' && e.round > 1) console.log(dim(`\n${team.name} is thinking about your answers…`)); },
    });
    for (const k of Object.keys(usage)) usage[k] += b.usage[k] || 0;
    history = b.history;
    console.log(`\n${bold('Brief')} ${dim(`· agreed with ${team.name}${usage.costUsd ? ` · $${usage.costUsd.toFixed(2)}` : ''}`)}\n${b.brief.split('\n').map((l) => `  ${l}`).join('\n')}\n`);
    if (attempt >= 2 || await askYes('Go with this brief?', { def: true })) return { brief: b.brief, briefQa: history, briefUsage: usage, leadSession: b.session };
    const change = await askLine(`${bold('What should change?')} `);
    history = [...history, [{ id: 'change', title: 'Change to the brief', question: 'The human read your brief and wants this changed', recommended: '', answer: change }]];
  }
}

/** Your saved agents with the last scan's status, for the short intro's one-line roster. */
function rosterOf(config) {
  const installed = new Set(installedAgents().filter((a) => a.installed).map((a) => a.id));
  return AGENTS.filter((a) => installed.has(a.id) && (!config.agents?.length || config.agents.includes(a.id)))
    .map((a) => ({ id: a.id, label: a.label, status: config.scan?.agents?.[a.id] }));
}

/** The full intro (with the live readiness scan), then the onboarding questions. */
async function runOnboarding() {
  const { results } = await playIntro({
    first: true, version: VERSION,
    agents: AGENTS.map((a) => ({ id: a.id, label: a.label })),
    check: (onResult) => checkAgents({}, onResult),
    onCancel: stopChecks,
  });
  return onboarding({ results });
}

export async function main(argv) {
  const args = parseArgs(argv);
  if (args.version) { console.log(VERSION); return; }
  let cmd = args._.shift();
  // `headagent` alone in a terminal opens the start screen; `headagent help` shows the commands.
  if (!cmd && !args.help && process.stdin.isTTY && process.stdout.isTTY && !process.env.CI) cmd = 'home';
  if (cmd === 'help' && args._[0]) return printTopic(args._[0]);
  if (cmd && args.help && HELP_TOPIC[cmd]) return printTopic(HELP_TOPIC[cmd]);
  if (!cmd || args.help || cmd === 'help') { console.log(HELP); return; }
  const fn = COMMANDS[cmd];
  if (!fn) { console.error(`Unknown command "${cmd}".\n`); console.log(HELP); process.exitCode = 2; return; }
  const cwd = resolve(args.cwd || process.cwd());
  if (cmd === 'mcp' && args.cwd) process.env.HEADAGENT_ROOT = cwd;
  try {
    await fn(args, cwd);
  } catch (e) {
    if (e instanceof Cancelled) { console.error(dim('\nCancelled.')); process.exitCode = 130; return; }
    console.error(`${red('error')} ${e.message}`);
    if (process.env.HEADAGENT_DEBUG) console.error(e.stack);
    process.exitCode = 1;
  }
}
