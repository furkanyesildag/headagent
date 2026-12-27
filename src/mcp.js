// A dependency-free MCP server (JSON-RPC 2.0 over stdio).
//
// Run one per agent (Claude Code, Codex, Antigravity, Gemini, Cursor…). They all share
// the repo's .headagent/ — context, memory, handoffs and the agent bus — so agents can read
// the same instructions, message each other, hand out tasks and delegate work to each
// other's CLIs, regardless of vendor.

import { createInterface } from 'node:readline';
import { appendMemory, hasBundle, loadBundle, renderUnified } from './bundle.js';
import { claimFiles, claimTask, completeTask, createTask, heartbeat, listAgents, listLeases, listTasks, postSteer, readState, releaseFiles, send, waitInbox } from './bus.js';
import { converse, findConversation, latestConversation, orgChart, resolveTeam, runTeam, turnTasks } from './team.js';
import { shipRun } from './ship.js';
import { buildHandoff, gitSnapshot, listHandoffs, readHandoff, renderHandoff, resumePrompt, saveHandoff } from './handoff.js';
import { delegate, fanout, manifestOf } from './orchestrate.js';
import { RUNNER_IDS, installedAgents } from './runners.js';
import { runScreen, screenAct, screenElements, screenLook } from './screen/index.js';
import { resolveSession } from './sessions/index.js';
import { VERSION } from './version.js';
import { gateDecision } from './approvals.js';

// The gate: `headagent mcp` with HEADAGENT_GATE=1 is the permission prompt of a team member's
// Claude Code (--permission-prompt-tool). It has one tool, which Claude Code itself calls when
// the agent wants something its permissions do not cover; the human answers on the dashboard.
const gate = () => process.env.HEADAGENT_GATE === '1';
export const GATE_TOOLS = [{
  name: 'approve',
  description: 'Internal to headagent: Claude Code calls this to ask the human for a permission. Never call it yourself.',
  inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } }, required: ['tool_name'] },
}];
async function gateCall(args, ctx) {
  const env = process.env;
  const answer = await gateDecision(env.HEADAGENT_ROOT || process.cwd(), { runId: env.HEADAGENT_RUN, node: env.HEADAGENT_AGENT || 'agent', task: env.HEADAGENT_TASK || null, tool: args.tool_name, input: args.input || {}, signal: ctx.signal });
  return text(JSON.stringify(answer));
}

const SUPPORTED = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const strs = (description) => ({ type: 'array', items: { type: 'string' }, description });
const AGENT_ENUM = { type: 'string', description: `Agent to run: ${RUNNER_IDS.join(' | ')} (or a custom agent from .headagent/headagent.json).` };
const MODE = str('read (default): may only inspect · check: read-only but may run tests/linters · write: may edit files in the workspace · yolo: unrestricted (needs HEADAGENT_ALLOW_YOLO=1).', { enum: ['read', 'check', 'write', 'yolo'] });

export const TOOLS = [
  // ---- context & memory
  {
    name: 'headagent_get_context',
    description: 'Get the shared project instructions, rules and memory that every coding agent in this repo follows. Pass `path` to get only the rules that apply to that file.',
    inputSchema: { type: 'object', properties: { path: str('Optional repo-relative file path to filter scoped rules.') } },
  },
  {
    name: 'headagent_remember',
    description: 'Save a durable fact about this project (a convention, gotcha, command or decision) to shared memory so every agent and future session knows it. One short sentence.',
    inputSchema: { type: 'object', properties: { fact: str('The fact.') }, required: ['fact'] },
  },
  // ---- handoffs
  {
    name: 'headagent_latest_handoff',
    description: 'Read the most recent handoff left by a previous agent session in this repo: goal, progress, next steps, files touched. Call at the start of a session to pick up unfinished work.',
    inputSchema: { type: 'object', properties: { ref: str('Optional handoff file name (or part of it).') } },
  },
  {
    name: 'headagent_list_handoffs',
    description: 'List saved handoffs in this repo, newest first.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'headagent_read_session',
    description: "Summarize another agent's most recent session in this repo (Claude Code, Codex or Antigravity) as a handoff, straight from its transcript/artifacts. Use when the user says 'continue what <agent> was doing'.",
    inputSchema: {
      type: 'object',
      properties: {
        agent: str('claude | codex | antigravity | auto (default: most recent of any).', { enum: ['claude', 'codex', 'antigravity', 'auto'] }),
        session: str('Optional session id prefix.'),
      },
    },
  },
  {
    name: 'headagent_write_handoff',
    description: 'Before you stop (finished, blocked, or out of context/budget), write a handoff so the next agent — possibly a different tool — can continue. Be concrete: what is done, what is half-done, exact next steps, gotchas.',
    inputSchema: {
      type: 'object',
      properties: {
        title: str('Short title of the task.'),
        goal: str('What the user ultimately wants.'),
        done: strs('Completed items.'),
        in_progress: strs('Half-done items.'),
        next: strs('Ordered, concrete next steps.'),
        files: strs('Key files touched or to look at.'),
        notes: str('Gotchas, decisions, failing tests, open questions.'),
      },
      required: ['title', 'goal', 'next'],
    },
  },
  // ---- team: presence & messaging
  {
    name: 'headagent_agents',
    description: 'See your team: which agents are active on this repo\'s bus (and when last seen), and which agent CLIs are installed and can be delegated to. Also tells you your own name on the bus.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'headagent_send',
    description: 'Send a message to another agent working on this repo (e.g. "codex", "antigravity", "claude") or to everyone ("*"). Use for coordination: announce what you are changing, ask a question, share a finding.',
    inputSchema: {
      type: 'object',
      properties: { to: str('Recipient agent name, or "*" for everyone.'), text: str('Message.'), thread: str('Optional thread id to group a conversation.') },
      required: ['to', 'text'],
    },
  },
  {
    name: 'headagent_steer',
    description: 'Steer an agent of a running headagent team while it works (e.g. the user wants to add or change something mid-task): its CLI is stopped, the same session is resumed with your message, and it carries on with its task. Works for members on a task, and for the lead while it plans or reviews. Agent names are the ones in the run (see `headagent top`). Pass revise=true to re-queue the task instead: its task is stopped, re-queued and re-run with your message as the revision note.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: str('Name of the agent in the run, e.g. "backend".'),
        message: str('What it should take into account.'),
        run: str('Run id; omit for the active (or latest) run.'),
        revise: { type: 'boolean', description: 'True to re-queue the task (it is re-run with your message as the revision). Default false: steer it mid-task.' },
      },
      required: ['agent', 'message'],
    },
  },
  {
    name: 'headagent_inbox',
    description: 'Read messages sent to you (or to everyone) since you last checked. Set wait_seconds to block until a message arrives — use it to wait for another agent\'s reply.',
    inputSchema: {
      type: 'object',
      properties: {
        wait_seconds: { type: 'number', description: 'Long-poll up to this many seconds (0–600, default 0).' },
        peek: { type: 'boolean', description: "Don't mark messages as read." },
      },
    },
  },
  // ---- team: task board
  {
    name: 'headagent_task_create',
    description: 'Post a task on the shared task board, optionally assigned to a specific agent and depending on other tasks. Workers (`headagent work --as <agent>`) or interactive agents pick tasks up with headagent_task_claim. Use this to split a big job across agents.',
    inputSchema: {
      type: 'object',
      properties: {
        title: str('Short, imperative title.'),
        description: str('Everything the assignee needs: context, acceptance criteria, files.'),
        assignee: str('Agent that should do it (claude, codex, antigravity, gemini…). Omit for anyone.'),
        depends_on: strs('Task ids that must be done first, e.g. ["T1"].'),
        mode: MODE,
      },
      required: ['title'],
    },
  },
  {
    name: 'headagent_task_list',
    description: 'List tasks on the shared board with status (open, claimed, done, failed), assignee and results.',
    inputSchema: { type: 'object', properties: { status: str('Filter by status.', { enum: ['open', 'claimed', 'done', 'failed'] }) } },
  },
  {
    name: 'headagent_task_claim',
    description: 'Claim a task to work on: a specific id, or the next open task assigned to you (or unassigned) whose dependencies are done.',
    inputSchema: { type: 'object', properties: { id: str('Optional task id.') } },
  },
  {
    name: 'headagent_task_complete',
    description: 'Mark a task you worked on as done (or failed) with a result summary. The task creator is notified.',
    inputSchema: {
      type: 'object',
      properties: { id: str('Task id.'), result: str('What you did / found, files changed, how verified.'), failed: { type: 'boolean' } },
      required: ['id', 'result'],
    },
  },
  // ---- team: synchronous delegation
  {
    name: 'headagent_delegate',
    description: 'Run another coding agent headlessly on a subtask and get its final answer back — e.g. ask Codex to implement something, Antigravity to review your diff, or Claude to write tests. Runs in this repo. Blocks until the agent finishes (can take minutes).',
    inputSchema: {
      type: 'object',
      properties: {
        agent: AGENT_ENUM,
        model: str('Optional model for that agent, e.g. claude-sonnet-5-6, gpt-5.5, gemini-3-pro. Default: the CLI\'s own default.'),
        task: str('Self-contained task description, with acceptance criteria.'),
        mode: MODE,
        timeout_seconds: { type: 'number', description: 'Default 900.' },
      },
      required: ['agent', 'task'],
    },
  },
  {
    name: 'headagent_fanout',
    description: 'Run the same task on several agents in parallel and get all answers — for second opinions, independent reviews, or best-of-N proposals across vendors.',
    inputSchema: {
      type: 'object',
      properties: { agents: { type: 'array', items: { type: 'string', description: 'agent or agent@model, e.g. "codex@gpt-5.5"' } }, task: str('The task.'), mode: MODE, timeout_seconds: { type: 'number' } },
      required: ['agents', 'task'],
    },
  },
  {
    name: 'headagent_team',
    description: 'Run a whole team on a goal: a lead agent plans and assigns tasks to member agents (any vendor, any model — e.g. lead claude@claude-fable-5-2, members codex@gpt-5.5, gemini@gemini-3-pro), members work in parallel waves over the bus, the lead reviews and sends follow-ups. Blocks until done (can take many minutes); the user can watch live with `headagent top`. Returns the lead\'s review and every task result.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: str('What the team should achieve, with acceptance criteria.'),
        lead: str('Lead as agent[@model], e.g. "claude@claude-fable-5-2". Omit to use the team in .headagent/headagent.json or the installed CLIs.'),
        members: strs('Members as [name=]agent[@model[+model…]][:role], e.g. ["backend=codex@gpt-5.5", "gemini@gemini-3-pro:tests", "claude@claude-sonnet-5-6:review"]. Several models joined with + (e.g. "opencode@ollama/qwen3:14b+opencode/glm-5-free") let the lead pick one per task.'),
        team: str('Name of a team defined under "teams" in .headagent/headagent.json.'),
        audit: str('Optional independent auditor as agent[@model] (or "auto": a different vendor than the lead). It reviews the lead\'s signed-off result; if it finds problems, the lead gets them back for another round.'),
        rounds: { type: 'number', description: 'Extra follow-up rounds the lead may order after its review (default 1).' },
        brief: str('Optional brief agreed with the human before the run: decisions and acceptance criteria. Clarify the goal with your user first (ask about scope, edge cases, interfaces, what "done" means; look facts up yourself) and pass the result here. The plan, the review and the audit are checked against it.'),
        worktrees: { type: 'boolean', description: 'Give each writing member its own git worktree so writers run in parallel; changes merge back into the working tree when each task ends (default false: one writer at a time).' },
        timeout_seconds: { type: 'number', description: 'Per agent run (default 900).' },
        gates: strs('Optional quality gates: shell commands every writing task must pass where it worked, e.g. ["npm test"]. A failure goes back to the member once, then the task fails.'),
        budget_usd: { type: 'number', description: 'Optional cost cap in US dollars: once the run has cost this much (as the CLIs report it), no new task starts; running ones finish.' },
        access: str('What the team\'s agents may do. safe (default): tests, builds and edits only. ask: anything else is asked to the human on the dashboard (only when someone watches it). full: anything, without asking (only when the human said so).', { enum: ['safe', 'ask', 'full'] }),
        branch: str('Optional: when the run is approved, commit the team\'s changes (only theirs, not uncommitted work from before the run) to a new branch and move the working tree onto it. A branch name, or "auto" for headagent/<goal-slug>.'),
        pr: { type: 'boolean', description: 'Implies branch: also push it and open a draft pull request (gh). Only when the user asked for a PR.' },
      },
      required: ['goal'],
    },
  },
  {
    name: 'headagent_continue',
    description: 'Continue a team run as a conversation with its lead, the way the user would in the headagent app: send a message, and the lead answers it in its own session (it remembers the whole run), or, when the message asks for work on the code, says what it will have the team do and the team does it (plan, work, review, audit) before this returns. Use it when the user wants more done on a run, asks about it, or wants it to carry on after it stopped or failed. Blocks while the team works (can take many minutes).',
    inputSchema: {
      type: 'object',
      properties: {
        message: str('What the user wants next, or their question, in their words.'),
        run: str('Run id (or a unique part of it), as headagent_team returned it. Default: the conversation last active in this repo.'),
        mode: str('"auto" (default): the lead decides whether to answer or to give the team work. "talk": an answer only. "work": straight to the team.', { enum: ['auto', 'talk', 'work'] }),
        timeout_seconds: { type: 'number', description: 'Per agent run (default 900).' },
      },
      required: ['message'],
    },
  },
  {
    name: 'headagent_ship',
    description: 'Commit a finished team run to a new branch: only the files the team changed (uncommitted work from before the run is left out), with a message listing the goal, acceptance criteria, who did what, the verdicts and the cost. By default the working tree moves onto the new branch (no file in it is rewritten). Pushes or opens a draft pull request only when push/pr are set: do that only when the user asked.',
    inputSchema: {
      type: 'object',
      properties: {
        run: str('Run id (or a unique part of it). Default: the latest finished team run.'),
        branch: str('Branch name. Default headagent/<goal-slug>, made unique.'),
        stay: { type: 'boolean', description: 'Create the branch but stay on the current one, with the changes still uncommitted here (default false).' },
        push: { type: 'boolean', description: 'git push -u origin <branch> (default false).' },
        pr: { type: 'boolean', description: 'Push and open a draft pull request with gh; without gh, returns the compare URL (default false).' },
        base: str('Pull request base branch. Default: the remote\'s default branch.'),
        force: { type: 'boolean', description: 'Ship a run that failed or was rejected, or ship a run again (default false).' },
      },
    },
  },
  // ---- team: file leases
  {
    name: 'headagent_claim_files',
    description: 'Lease files before editing them so other agents working in parallel do not change the same files. Returns which files you got and which are held by someone else (wait, message them, or work elsewhere). Leases expire automatically.',
    inputSchema: {
      type: 'object',
      properties: { paths: strs('Repo-relative file paths.'), note: str('What you are doing (shown to others).'), ttl_seconds: { type: 'number', description: 'Default 1800.' } },
      required: ['paths'],
    },
  },
  {
    name: 'headagent_release_files',
    description: 'Release file leases you hold (all of yours if paths is omitted). Do this as soon as you finish editing.',
    inputSchema: { type: 'object', properties: { paths: strs('Paths to release; omit for all.') } },
  },
  // ---- the screen agent
  {
    name: 'headagent_screen_look',
    description: "See this computer's screen: returns a screenshot (scaled; its pixels are the coordinates headagent_screen_act takes). Use it to check a running app or web page after a change. With app, it also lists that app's buttons and fields (#N), from its accessibility tree.",
    inputSchema: { type: 'object', properties: { app: str('Optional: an app whose elements to list too, e.g. "firefox".') } },
  },
  {
    name: 'headagent_screen_act',
    description: 'Use the mouse and keyboard, one command a line, in the pixels of the last headagent_screen_look screenshot: move X Y · click X Y [left|right|middle] [xN] · double X Y · drag X1 Y1 X2 Y2 · scroll X Y DX DY · type "text" · press ctrl+l · wait MS · confirm "why" before anything that sends, deletes or cannot be undone. Every line passes a safety gate. It acts only if the user allowed live input (headagent screen live on); otherwise it reports a dry run. Look again afterwards to check the result.',
    inputSchema: { type: 'object', properties: { commands: str('Command lines.') }, required: ['commands'] },
  },
  {
    name: 'headagent_screen_task',
    description: "Hand a whole task on the screen to headagent's screen agent (it looks, clicks, types and checks, step by step, then reports what it did and saw), e.g. \"open http://localhost:3000, log in as the demo user and check the dashboard shows 3 projects\". A dry run unless the user allowed live input. Sends, deletes and destructive commands wait for the user.",
    inputSchema: {
      type: 'object',
      properties: {
        task: str('What to do and what to verify, with the URL or app to open.'),
        mode: str('read: look only · check (default) / write: click and type · yolo: also steps that would otherwise wait for the user (needs HEADAGENT_ALLOW_YOLO=1).', { enum: ['read', 'check', 'write', 'yolo'] }),
        model: str('Vision model, e.g. anthropic:claude-opus-5-6, openai:gpt-5.5, ollama:qwen2.5vl, claude (your Claude Code sign-in). Default: the configured one.'),
        target_app: str('Optional: work inside this app only (it sees only its windows and can use its accessibility elements), e.g. "firefox".'),
        input: str('drive (default): the real mouse and keyboard · background: through the app\'s accessibility tree, without the user\'s mouse (needs target_app).', { enum: ['drive', 'background'] }),
        max_steps: { type: 'number', description: 'Default 20.' },
      },
      required: ['task'],
    },
  },
];

// ------------------------------------------------------------------ identity

export function canonicalAgent(clientName = '') {
  const n = clientName.toLowerCase();
  if (/claude/.test(n)) return 'claude';
  if (/codex/.test(n)) return 'codex';
  if (/antigravity|\bagy\b|jetski/.test(n)) return 'antigravity';
  if (/gemini/.test(n)) return 'gemini';
  if (/opencode/.test(n)) return 'opencode';
  if (/grok/.test(n)) return 'grok';
  if (/qwen/.test(n)) return 'qwen';
  if (/kiro/.test(n)) return 'kiro';
  if (/cline/.test(n)) return 'cline';
  if (/goose/.test(n)) return 'goose';
  if (/cursor/.test(n)) return 'cursor';
  if (/windsurf|cascade/.test(n)) return 'windsurf';
  if (/copilot|vscode|visual studio code/.test(n)) return 'copilot';
  return n.replace(/[^a-z0-9_-]+/g, '-').replace(/^-|-$/g, '') || 'agent';
}

const session = { agent: process.env.HEADAGENT_AGENT || null };
const root = () => process.env.HEADAGENT_ROOT || process.cwd();
const me = () => session.agent || 'agent';
const text = (t) => ({ content: [{ type: 'text', text: t }] });

function fmtRun(r) {
  const head = `## ${r.agent} — ${r.ok ? 'done' : 'FAILED'} (${Math.round(r.durationMs / 1000)}s)`;
  return r.ok ? `${head}\n\n${r.output || '(no output)'}` : `${head}\n\n${r.error}${r.output ? `\n\n${r.output}` : ''}`;
}

/** An agent may not give a team full access on its own: like yolo, the human allows it (HEADAGENT_ALLOW_YOLO=1). */
function teamAccess(access) {
  if (access === 'full' && process.env.HEADAGENT_ALLOW_YOLO !== '1') throw Object.assign(new Error('access "full" lets every agent do anything; it needs HEADAGENT_ALLOW_YOLO=1 in the MCP server\'s environment (set by the human).'), { code: -32602 });
  return ['ask', 'full'].includes(access) ? access : 'safe';
}

function checkMode(mode) {
  if (mode === 'yolo' && process.env.HEADAGENT_ALLOW_YOLO !== '1') {
    throw new Error('mode "yolo" is disabled. The user can enable it by setting HEADAGENT_ALLOW_YOLO=1 for the headagent MCP server. Use "write" instead.');
  }
  return mode || 'read';
}

function fmtTask(t) {
  const who = t.claimedBy ? ` · ${t.claimedBy}` : t.assignee ? ` · for ${t.assignee}` : '';
  const deps = t.dependsOn?.length ? ` · after ${t.dependsOn.join(', ')}` : '';
  return `- **${t.id}** [${t.status}] ${t.title}${who}${deps}${t.result ? `\n  ↳ ${t.result.split('\n')[0].slice(0, 200)}` : ''}`;
}

export async function callTool(name, args = {}, ctx = {}) {
  const cwd = ctx.cwd || root();
  switch (name) {
    case 'headagent_get_context': {
      if (!hasBundle(cwd)) return text('No .headagent/ bundle in this repo yet (the user can run `headagent init`). Fall back to AGENTS.md / CLAUDE.md if present.');
      return text(renderUnified(loadBundle(cwd), { filePath: args.path }));
    }
    case 'headagent_remember': {
      const r = appendMemory(cwd, args.fact, me());
      return text(r.added ? `Remembered: ${r.text}` : `Already known: ${r.text}`);
    }
    case 'headagent_latest_handoff': {
      const h = readHandoff(cwd, args.ref);
      return text(h ? h.markdown : 'No handoffs yet. Try headagent_read_session to summarize the last agent session from its transcript.');
    }
    case 'headagent_list_handoffs': {
      const hs = listHandoffs(cwd);
      return text(hs.length ? hs.map((h) => `- ${h.file} — ${h.from || '?'} · ${h.status || '?'} · ${h.title || ''}`).join('\n') : 'No handoffs yet.');
    }
    case 'headagent_read_session': {
      const s = resolveSession(cwd, { agent: args.agent || 'auto', session: args.session });
      return text(resumePrompt(renderHandoff(buildHandoff(s))));
    }
    case 'headagent_write_handoff': {
      const snap = gitSnapshot(cwd);
      const h = {
        from: me(),
        title: args.title,
        created: new Date().toISOString(),
        branch: snap?.branch || null,
        status: (args.in_progress?.length || args.next?.length) ? 'in_progress' : 'done',
        goal: args.goal,
        requests: [],
        plan: [
          ...(args.done || []).map((t) => ({ text: t, status: 'completed' })),
          ...(args.in_progress || []).map((t) => ({ text: t, status: 'in_progress' })),
        ],
        next: args.next || [],
        files: (args.files || []).map((f) => ({ file: f, edits: null, uncommitted: snap ? snap.dirty.has(f) : null })),
        commands: [],
        git: snap ? { head: snap.head, status: snap.status, diffStat: snap.diffStat } : null,
        notes: args.notes || '',
      };
      const path = saveHandoff(cwd, renderHandoff(h), h);
      send(cwd, { from: me(), to: '*', kind: 'status', text: `Handoff written: ${h.title}` });
      return text(`Handoff saved to ${path}. The next agent can load it with headagent_latest_handoff or \`headagent resume\`.`);
    }
    case 'headagent_agents': {
      const team = listAgents(cwd);
      const cli = installedAgents(manifestOf(cwd), { all: true });
      const lines = [`You are **${me()}** on the headagent bus.`, '', '**Active on this repo:**'];
      lines.push(...(team.length ? team.map((a) => `- ${a.name}${a.name === me() ? ' (you)' : ''} — ${a.online ? 'online' : 'idle'}, last seen ${a.lastSeen}`) : ['- (nobody yet)']));
      lines.push('', '**Can be delegated to (CLI on PATH):**');
      lines.push(...cli.map((a) => `- ${a.id} (${a.label}) — ${a.installed ? 'installed' : `not installed (\`${a.bin}\`)`}`));
      const leases = listLeases(cwd);
      if (leases.length) lines.push('', '**Files being edited (leases):**', ...leases.map((l) => `- ${l.path} — ${l.agent}${l.note ? ` (${l.note})` : ''}`));
      return text(lines.join('\n'));
    }
    case 'headagent_send': {
      const m = send(cwd, { from: me(), to: args.to || '*', text: args.text, thread: args.thread });
      return text(`Sent #${m.seq} to ${m.to}.`);
    }
    case 'headagent_steer': {
      const r = postSteer(cwd, { to: args.agent, text: args.message, from: me(), runId: args.run, revise: Boolean(args.revise) });
      if (r.revise) {
        return text(r.task
          ? `Revise #${r.msg.seq} posted for ${args.agent} (on ${r.task.id}) in run ${r.run.id}: its task will be stopped, re-queued and re-run with your message as the revision.`
          : `Revise #${r.msg.seq} posted for ${args.agent} in run ${r.run.id}, but it has no task right now: a revision needs a task to re-queue.`);
      }
      return text(r.busy
        ? `Steer #${r.msg.seq} posted for ${args.agent}${r.task ? ` (on ${r.task.id})` : ''} in run ${r.run.id}: it will be stopped, get your message and carry on in the same session.`
        : `Steer #${r.msg.seq} posted, but ${args.agent} is ${r.node.status || 'idle'} right now: a steer only reaches an agent while it works. Use headagent_send for a regular message.`);
    }
    case 'headagent_inbox': {
      const msgs = await waitInbox(cwd, me(), Number(args.wait_seconds) || 0, { peek: Boolean(args.peek), signal: ctx.signal });
      if (!msgs.length) return text('No new messages.');
      return text(msgs.map((m) => `**#${m.seq} ${m.from} → ${m.to}** (${m.kind}, ${m.ts})${m.thread ? ` [${m.thread}]` : ''}\n${m.text}`).join('\n\n'));
    }
    case 'headagent_task_create': {
      const t = createTask(cwd, { title: args.title, description: args.description, assignee: args.assignee, dependsOn: args.depends_on || [], mode: args.mode ? checkMode(args.mode) : undefined, from: me() });
      return text(`Created ${t.id}${t.assignee ? ` for ${t.assignee}` : ''}. A worker can run it with \`headagent work --as ${t.assignee || '<agent>'}\`, or an agent can claim it with headagent_task_claim.`);
    }
    case 'headagent_task_list': {
      const ts = listTasks(cwd, { status: args.status });
      return text(ts.length ? ts.map(fmtTask).join('\n') : 'No tasks.');
    }
    case 'headagent_task_claim': {
      const t = claimTask(cwd, me(), args.id);
      if (!t) return text('Nothing to claim right now.');
      return text(`You claimed **${t.id}: ${t.title}**\n\n${t.description || ''}\n\nWhen finished, call headagent_task_complete with id "${t.id}".`);
    }
    case 'headagent_task_complete': {
      const t = completeTask(cwd, me(), args.id, { result: args.result, failed: Boolean(args.failed) });
      return text(`${t.id} marked ${t.status}. ${t.createdBy} has been notified.`);
    }
    case 'headagent_delegate': {
      const mode = checkMode(args.mode);
      const r = await delegate(cwd, {
        agent: args.agent, model: args.model || undefined, task: args.task, mode, from: me(),
        timeoutMs: (Number(args.timeout_seconds) || 900) * 1000,
        onStart: (child) => ctx.signal?.addEventListener('abort', () => child.kill('SIGTERM'), { once: true }),
      });
      return { ...text(fmtRun(r)), isError: !r.ok };
    }
    case 'headagent_fanout': {
      const mode = checkMode(args.mode);
      const rs = await fanout(cwd, { agents: args.agents || [], task: args.task, mode, from: me(), timeoutMs: (Number(args.timeout_seconds) || 900) * 1000 });
      return text(rs.map(fmtRun).join('\n\n---\n\n'));
    }
    case 'headagent_team': {
      const team = resolveTeam(cwd, { team: args.team, lead: args.lead, members: args.members, audit: args.audit });
      if (Object.values(flatModes(team)).includes('yolo')) checkMode('yolo');
      const res = await runTeam(cwd, {
        goal: args.goal, team, rounds: args.rounds === undefined ? 1 : Number(args.rounds), from: me(), worktrees: Boolean(args.worktrees), brief: args.brief || null, budget: Number(args.budget_usd) > 0 ? Number(args.budget_usd) : null, gates: Array.isArray(args.gates) && args.gates.length ? args.gates : null, access: teamAccess(args.access),
        timeoutMs: (Number(args.timeout_seconds) || 900) * 1000,
      });
      let shipText = '';
      if (args.branch || args.pr) {
        if (!['approved', 'done'].includes(res.status)) shipText = `\n\nNot committed to a branch: the run ended ${res.status}.`;
        else {
          const branch = args.branch && args.branch !== 'auto' && args.branch !== true ? String(args.branch) : undefined;
          try { shipText = `\n\n${fmtShip(shipRun(cwd, { runId: res.runId, branch, push: Boolean(args.pr), pr: Boolean(args.pr) }))}`; } catch (e) { shipText = `\n\nCould not commit to a branch: ${e.message}`; }
        }
      }
      const auditText = res.audit ? `\n\n## Independent audit (${res.audit.auditor}: ${res.audit.verdict || 'none'})\n\n${res.audit.output || ''}` : '';
      const tasks = res.tasks.map((t) => `### ${t.busId} ${t.title} — ${t.assignee} (${t.status})\n${(t.result || t.error || '').slice(0, 3000)}`).join('\n\n');
      return {
        ...text(`# Team run: ${res.status}\n\n\`\`\`\n${orgChart(team, manifestOf(cwd))}\n\`\`\`\n\n## Lead review\n\n${res.review || '(none)'}${auditText}\n\n## Tasks\n\n${tasks}${res.report ? `\n\nFull report: ${res.report}` : ''}${shipText}\n\nRun: ${res.runId}. To keep going (more work, a question, a fix), use headagent_continue with this run; the user can also open it in the app with \`headagent continue\`.`),
        isError: ['failed', 'audit-rejected'].includes(res.status),
      };
    }
    case 'headagent_continue': {
      const rec = args.run ? findConversation(cwd, String(args.run)) : latestConversation(cwd);
      if (!rec) return { ...text(args.run ? `No team run "${args.run}" here.` : 'No conversation to continue in this repo yet: start one with headagent_team.'), isError: true };
      const mode = ['auto', 'talk', 'work'].includes(args.mode) ? args.mode : 'auto';
      const out = await converse(cwd, { runId: rec.id, text: String(args.message || ''), mode, from: me(), timeoutMs: (Number(args.timeout_seconds) || 900) * 1000 });
      const parts = [`# Conversation ${rec.id}`];
      if (out.reply != null) parts.push(`## ${rec.team?.name || 'Lead'}\n\n${out.reply}`);
      if (out.result) {
        const after = readState(cwd).runs?.[rec.id] || {};
        const turn = turnTasks(after, after.followUps?.length || 0);
        parts.push(`## The team: ${out.result.status}\n\n${turn.map((t) => `- ${t.status === 'done' ? '✓' : t.status === 'failed' ? '✗' : '·'} ${t.id} ${t.title} (${t.assignee}${t.model ? ` · ${t.model}` : ''})`).join('\n') || '(no tasks)'}\n\n### Lead review\n\n${out.result.review || '(none)'}`);
      }
      parts.push(`Continue with headagent_continue (run ${rec.id}); ship with headagent_ship.`);
      return { ...text(parts.join('\n\n')), isError: out.ok === false || ['failed', 'audit-rejected'].includes(out.result?.status) };
    }
    case 'headagent_ship': {
      const out = shipRun(cwd, { runId: args.run, branch: args.branch, stay: Boolean(args.stay), push: Boolean(args.push || args.pr), pr: Boolean(args.pr), base: args.base, force: Boolean(args.force) });
      return text(fmtShip(out));
    }
    case 'headagent_claim_files': {
      const r = claimFiles(cwd, me(), args.paths || [], { ttlSec: Number(args.ttl_seconds) || 1800, note: args.note || '' });
      const lines = [r.granted.length ? `Leased: ${r.granted.join(', ')}` : null, ...r.conflicts.map((c) => `HELD by ${c.holder} until ${c.until}${c.note ? ` (${c.note})` : ''}: ${c.path}`)].filter(Boolean);
      return { ...text(lines.join('\n') || 'Nothing to lease.'), isError: Boolean(r.conflicts.length && !r.granted.length) };
    }
    case 'headagent_screen_look': {
      const f = await screenLook();
      const notes = [`Screenshot ${f.width}×${f.height} (screen ${f.screen.width}×${f.screen.height}). Coordinates for headagent_screen_act are pixels in this image.`];
      if (args.app) {
        try { const el = await screenElements({ app: String(args.app) }); notes.push(`\n${el.app || args.app}: ${el.count} element(s), at their centers in this image's pixels:\n${el.text}`); } catch (e) { notes.push(`\n(No elements for ${args.app}: ${e.message})`); }
      }
      return { content: [{ type: 'image', data: f.png.toString('base64'), mimeType: 'image/png' }, { type: 'text', text: notes.join('\n') }] };
    }
    case 'headagent_screen_act': {
      const r = await screenAct(String(args.commands || ''), { mode: 'write' });
      const lines = r.results.map((x) => `- ${x.verdict === 'run' ? 'ran' : x.verdict === 'dry' ? 'dry run' : x.verdict === 'approval' ? 'WAITING FOR THE USER' : 'REFUSED'}: ${x.line}${x.reason ? ` (${x.reason})` : ''}`);
      if (!r.live) lines.push('', 'Live input is off, so nothing moved: the user can allow it with `headagent screen live on`.');
      return { ...text(lines.join('\n') || 'No commands.'), isError: r.results.some((x) => x.verdict === 'refuse') };
    }
    case 'headagent_screen_task': {
      const r = await runScreen({ task: String(args.task || ''), mode: checkMode(args.mode || 'check'), model: args.model, maxSteps: args.max_steps, manifest: manifestOf(cwd), signal: ctx.signal, targetApp: args.target_app || undefined, input: args.input || undefined });
      return { ...text(`## Screen agent — ${r.status} (${r.model}, ${r.steps} step(s)${r.live ? (r.input === 'background' ? ', in the background' : '') : r.mode === 'read' ? ', look only' : ', dry run'})\n\n${r.output}`), isError: !r.ok };
    }
    case 'headagent_release_files': {
      const r = releaseFiles(cwd, me(), args.paths || []);
      return text(r.length ? `Released: ${r.join(', ')}` : 'You held no leases.');
    }
    default:
      throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
  }
}

function fmtShip(o) {
  return [
    `## Shipped to ${o.branch}`,
    `Commit ${o.commit.slice(0, 10)} "${o.subject}" with ${o.files.length} file(s): ${o.files.slice(0, 20).join(', ')}${o.files.length > 20 ? ', …' : ''}`,
    o.switched ? `The working tree is now on ${o.branch}${o.clean ? ' and clean' : ''}.` : `Still on ${o.from || 'HEAD'}; the changes stay uncommitted there.`,
    o.preexisting?.length ? `Left out (uncommitted before the run, still uncommitted): ${o.preexisting.join(', ')}` : null,
    o.pushed ? `Pushed to ${o.remote}/${o.branch}.` : 'Not pushed.',
    o.pr ? `Pull request${o.pr.draft ? ' (draft)' : ''}: ${o.pr.url}` : o.compareUrl ? `Open the pull request: ${o.compareUrl}` : null,
    ...(o.notes || []),
  ].filter(Boolean).join('\n');
}

function flatModes(node, out = {}) {
  out[node.name] = node.mode;
  node.members.forEach((m) => flatModes(m, out));
  return out;
}

const RESOURCES = [
  { uri: 'headagent://context', name: 'Project context', mimeType: 'text/markdown', description: 'Shared instructions, rules and memory.' },
  { uri: 'headagent://handoff/latest', name: 'Latest handoff', mimeType: 'text/markdown', description: 'Where the last agent session left off.' },
  { uri: 'headagent://tasks', name: 'Task board', mimeType: 'text/markdown', description: 'Shared multi-agent task board.' },
];

function readResource(uri, cwd = root()) {
  if (uri === 'headagent://context') return hasBundle(cwd) ? renderUnified(loadBundle(cwd)) : 'No .headagent/ bundle.';
  if (uri === 'headagent://handoff/latest') return readHandoff(cwd)?.markdown || 'No handoffs yet.';
  if (uri === 'headagent://tasks') return listTasks(cwd).map(fmtTask).join('\n') || 'No tasks.';
  throw Object.assign(new Error(`Unknown resource: ${uri}`), { code: -32002 });
}

const INSTRUCTIONS = `headagent connects you with the other coding agents on this repo (Claude Code, Codex, Antigravity, Gemini, Cursor…).
- Session start: call headagent_latest_handoff and headagent_inbox; call headagent_get_context if you lack project instructions.
- Save durable learnings with headagent_remember.
- Need help or a second opinion? headagent_delegate (one agent, waits for the answer) or headagent_fanout (several in parallel).
- Big job? headagent_team runs a lead + members (any vendor/model) end to end (headagent_steer tells one of them something mid-task); or split it yourself with headagent_task_create and follow with headagent_task_list / headagent_inbox.
- Working alongside other agents? headagent_claim_files before editing, headagent_release_files after.
- Before stopping with unfinished work, call headagent_write_handoff.
- Need to see or use the screen (check a running app or page)? headagent_screen_look / headagent_screen_act, or hand it all to headagent_screen_task.`;

export async function handle(msg, ctx = {}) {
  const { id, method, params = {} } = msg;
  switch (method) {
    case 'initialize': {
      if (gate()) return { protocolVersion: SUPPORTED.includes(params.protocolVersion) ? params.protocolVersion : SUPPORTED[0], capabilities: { tools: {} }, serverInfo: { name: 'headagent-gate', version: VERSION } };
      if (!session.agent) session.agent = canonicalAgent(params.clientInfo?.name);
      try { heartbeat(root(), me(), { client: params.clientInfo?.name || null, via: 'mcp', pid: process.pid }); } catch { /* read-only fs etc. */ }
      return {
        protocolVersion: SUPPORTED.includes(params.protocolVersion) ? params.protocolVersion : SUPPORTED[0],
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'headagent', version: VERSION },
        instructions: INSTRUCTIONS,
      };
    }
    case 'ping': return {};
    case 'tools/list': return { tools: gate() ? GATE_TOOLS : TOOLS };
    case 'tools/call':
      if (gate()) {
        if (params.name !== 'approve') return { ...text(`Unknown tool ${params.name}`), isError: true };
        try { return await gateCall(params.arguments || {}, ctx); } catch (e) { return text(JSON.stringify({ behavior: 'deny', message: `headagent could not ask the human: ${e.message}` })); }
      }
      try {
        try { heartbeat(root(), me()); } catch { /* ignore */ }
        return await callTool(params.name, params.arguments || {}, ctx);
      } catch (e) {
        if (e.code === -32602) throw e;
        return { ...text(`Error: ${e.message}`), isError: true };
      }
    case 'resources/list': return { resources: RESOURCES };
    case 'resources/read': return { contents: [{ uri: params.uri, mimeType: 'text/markdown', text: readResource(params.uri) }] };
    case 'prompts/list': return { prompts: [] };
    case 'notifications/cancelled': ctx.cancel?.(params.requestId); return undefined;
    default:
      if (id === undefined) return undefined; // notification
      throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
  }
}

export function serve({ input = process.stdin, output = process.stdout } = {}) {
  const rl = createInterface({ input, crlfDelay: Infinity });
  const send_ = (o) => output.write(JSON.stringify(o) + '\n');
  const inflight = new Map();
  const pending = new Set();
  const cancel = (reqId) => inflight.get(reqId)?.abort();

  const run = async (m) => {
    const ac = new AbortController();
    if (m.id !== undefined) inflight.set(m.id, ac);
    // Keep long tool calls (delegation, inbox waits) alive on clients that reset timeouts on progress.
    const token = m.params?._meta?.progressToken;
    let n = 0;
    const ticker = token !== undefined
      ? setInterval(() => send_({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: ++n, message: 'working…' } }), 10_000)
      : null;
    try {
      const result = await handle(m, { signal: ac.signal, cancel });
      if (m.id !== undefined && result !== undefined && !ac.signal.aborted) send_({ jsonrpc: '2.0', id: m.id, result });
    } catch (e) {
      if (m.id !== undefined) send_({ jsonrpc: '2.0', id: m.id, error: { code: e.code || -32603, message: e.message } });
    } finally {
      if (ticker) clearInterval(ticker);
      inflight.delete(m.id);
    }
  };

  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { send_({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
    for (const m of Array.isArray(msg) ? msg : [msg]) {
      const p = run(m);
      pending.add(p);
      p.finally(() => pending.delete(p));
    }
  });
  return new Promise((resolve) => rl.on('close', async () => { await Promise.allSettled([...pending]); resolve(); }));
}
