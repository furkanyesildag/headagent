import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { newManifest, saveBundle } from '../src/bundle.js';
import { latestRun } from '../src/bus.js';
import { activityOf, activityTree, nowDoing, toolStep, verifyCmds } from '../src/runners.js';
import { normalizeTeam, runTeam, timePolicy } from '../src/team.js';
import { dashKey, renderDashboard, renderDetail, selectables, selKey, stripAnsi, treeFor } from '../src/tui.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-agent.js', import.meta.url));
const j = (...events) => events.map((e) => JSON.stringify(e)).join('\n');

test('activity: what an agent is busy with shows also before its first step', () => {
  const init = { type: 'system', subtype: 'init' };
  const think = { type: 'system', subtype: 'thinking_tokens', estimated_tokens: 11950 };
  const tool = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'npm test' } }] } };
  const back = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'ok' }] } };
  assert.match(nowDoing('claude', j(init, think)), /thinking · 11\.9k|thinking · 12\.0k/);
  assert.match(nowDoing('claude', j(init, think, tool)), /waiting for that/);
  assert.match(nowDoing('claude', j(init, think, tool, back)), /writing the next step/);
  assert.equal(nowDoing('claude', j(init, tool, back, { type: 'result', result: 'x' })), '');
  const run = { id: 'r', goal: 'g', status: 'running', started: new Date().toISOString(), order: ['lead', 'm'], tasks: [{ id: 'T1', title: 't', assignee: 'm', status: 'running', log: 'l', deps: [], dependsOn: [] }],
    nodes: { lead: { name: 'lead', agent: 'claude', depth: 0, prefix: '', label: 'claude', model: '', status: 'idle' }, m: { name: 'm', agent: 'claude', depth: 1, prefix: '└─ ', label: 'claude', model: '', status: 'working', task: 'T1 t', log: 'l' } } };
  const out = stripAnsi([].concat(renderDashboard({ root: '/x', run, messages: [] }, { width: 150, height: 40, color: false, readLog: () => j(init, think) })).join('\n'));
  assert.match(out, /thinking · 1/);
  assert.doesNotMatch(out, /reports only when it finishes/);
});

test('activity: each CLI\'s stream becomes readable steps', () => {
  assert.deepEqual(activityOf('claude', j(
    { type: 'system', subtype: 'init' },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/tmp/wt/src/wrap.js' } }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test\nmore' } }, { type: 'text', text: 'All 43 pass.\nDetails' }] } },
  )), ['read wt/src/wrap.js', '$ npm test', '› All 43 pass.']);
  assert.deepEqual(activityOf('codex', j(
    { type: 'item.started', item: { type: 'command_execution', command: 'node --test' } },
    { type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'src/a.js', kind: 'add' }, { path: 'README.md', kind: 'update' }] } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'Done.' } },
  )), ['$ node --test', 'create src/a.js', 'edit README.md', '› Done.']);
  assert.deepEqual(activityOf('opencode', j({ type: 'tool_use', part: { tool: 'edit', state: { input: { filePath: 'README.md' } } } })), ['edit README.md']);
  assert.deepEqual(activityOf('antigravity', j(
    { event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_info: { name: 'run_command', parameters: { CommandLine: 'ls' } } } },
    { event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_info: { name: 'run_command', parameters: { CommandLine: 'ls -la' } } } },
  )), ['$ ls -la']);
  assert.deepEqual(activityOf('gemini', 'anything'), []);
  assert.equal(toolStep('Grep', { pattern: 'TODO' }), 'search TODO');
  assert.equal(toolStep('write_to_file', { TargetFile: 'src/x.js' }), 'edit src/x.js');
});

test('dashKey: pick with the arrows, Enter opens, Esc goes back, b shows the brief', () => {
  let s = { view: 'main', selected: -1, scroll: 0 };
  s = dashKey(s, '\u001b[B', 4); assert.equal(s.selected, 0);
  s = dashKey(s, '\u001b[A', 4); assert.equal(s.selected, 3, 'wraps');
  s = dashKey(s, '\r', 4); assert.equal(s.view, 'detail');
  s = dashKey(s, '\u001b[B', 4); s = dashKey(s, ' ', 4); assert.equal(s.scroll, 11);
  s = dashKey(s, '\u001b', 4); assert.deepEqual([s.view, s.scroll], ['main', 0]);
  s = dashKey(s, 'b', 4); assert.equal(s.view, 'brief');
  assert.ok(dashKey(s, 'q', 4).quit);
  assert.ok(dashKey({ view: 'main', selected: 0, scroll: 0 }, '\u001b', 4).quit, 'Esc on the main view quits');
});

function snap() {
  const nodes = {
    lead: { name: 'lead', agent: 'claude', model: 'claude-fable-5-2', label: 'Claude Code · claude-fable-5-2', depth: 0, prefix: '', last: true, status: 'supervising', mode: 'read', role: 'lead', costUsd: 0.5, tokens: 1000, log: 'lead.log' },
    api: { name: 'api', agent: 'codex', model: 'gpt-6-luna', label: 'Codex CLI · gpt-6-luna', depth: 1, parent: 'lead', prefix: '', last: true, status: 'working', mode: 'write', since: new Date().toISOString(), log: 'T1-api.log' },
  };
  return {
    root: '/x',
    run: {
      id: 'r1', goal: 'Add wrap', status: 'running', started: new Date(Date.now() - 5000).toISOString(), order: ['lead', 'api'], nodes, brief: '## Brief\n- [ ] wordWrap(text, width) keeps long words',
      tasks: [{ id: 'T1', title: 'Implement wordWrap', assignee: 'api', lead: 'lead', mode: 'write', status: 'running', startedAt: new Date().toISOString(), prompt: 'Write src/wrap.js with wordWrap(text, width).', log: 'T1-api.log', result: null, merge: null }],
    },
    messages: [],
  };
}

test('dashboard: the picked row is marked, the key bar says how to look inside, wide screens follow the busy agent', () => {
  const s = snap();
  assert.deepEqual(selectables(s), [{ type: 'node', id: 'lead' }, { type: 'node', id: 'api' }, { type: 'task', id: 'T1' }]);
  const out = stripAnsi(renderDashboard(s, { color: false, selected: 2, interactive: true, width: 100 }));
  assert.match(out, /│▸\S T1 +api/);
  assert.match(out, /↑↓ select {2}· {2}⏎ open {2}· {2}b brief {2}· {2}q quit/);
  const logs = { 'T1-api.log': j({ type: 'item.started', item: { type: 'command_execution', command: 'npm test' } }) };
  const wide = stripAnsi(renderDashboard(s, { color: false, width: 140, height: 30, readLog: (n) => logs[n] || null }));
  assert.match(wide, /Activity · api/, 'the right column follows whoever is working');
  assert.match(wide, /\$ npm test/);
  for (const line of wide.split('\n')) assert.ok([...line].length <= 140);
  assert.equal(wide.split('\n').length, 30, 'fills the screen exactly');
});

test('detail views: tabs for a task (instructions, live activity, diff), an agent, and the brief', () => {
  const s = snap();
  s.run.tasks[0].patch = 'T1.patch';
  const files = {
    'T1-api.log': j({ type: 'item.started', item: { type: 'command_execution', command: 'npm test' } }),
    'T1.patch': 'diff --git a/src/wrap.js b/src/wrap.js\n+export const wordWrap = () => {};\n',
  };
  const readLog = (n) => files[n] || null;
  const sel = { type: 'task', id: 'T1' };
  const overview = stripAnsi(renderDetail(s, sel, { color: false, width: 100, height: 30, readLog }));
  assert.match(overview, /T1 {2}Implement wordWrap/);
  assert.match(overview, /▍Overview {4}Activity {4}Diff/);
  assert.match(overview, /Instructions {2}what lead told api *│\n│ Write src\/wrap\.js with wordWrap/);
  assert.match(stripAnsi(renderDetail(s, sel, { color: false, width: 100, height: 30, readLog, tab: 1 })), /\$ npm test/);
  const diff = stripAnsi(renderDetail(s, sel, { color: false, width: 100, height: 30, readLog, tab: 2 }));
  assert.match(diff, /src\/wrap\.js/);
  assert.match(diff, /\+export const wordWrap/);
  const node = stripAnsi(renderDetail(s, { type: 'node', id: 'api' }, { color: false, width: 100, height: 30, readLog }));
  assert.match(node, /api {2}Codex CLI · gpt-6-luna/);
  assert.match(node, /Tasks[\s\S]*T1 Implement wordWrap/);
  const brief = stripAnsi(renderDetail(s, null, { color: false, width: 100, height: 20, view: 'brief' }));
  assert.match(brief, /☐ wordWrap\(text, width\) keeps long words/);
  assert.match(stripAnsi(renderDetail(s, { type: 'node', id: 'lead' }, { color: false, tab: 1, readLog: () => null })), /\(nothing yet\)/);
  let k = dashKey({ view: 'detail', selected: 2, scroll: 0, tab: 0 }, '\t', 3, 3);
  assert.equal(k.tab, 1);
  k = dashKey(k, '\u001b[D', 3, 3);
  assert.equal(k.tab, 0);
});

test('runTeam records each task\'s instructions, result and a raw output log', async () => {
  const root = mkdtempSync(join(tmpdir(), 'headagent-dash-'));
  const state = join(root, '.state');
  mkdirSync(state);
  process.env.FAKE_STATE = state;
  const agents = Object.fromEntries(['alpha', 'beta'].map((n) => [n, { command: [process.execPath, FAKE, n, '{prompt}'], output: 'json:result' }]));
  saveBundle(root, { manifest: { ...newManifest(['agents']), agents }, context: '#', rules: [] });
  const res = await runTeam(root, { goal: 'Log it', team: normalizeTeam({ lead: 'alpha', members: ['beta'] }), rounds: 0 });
  const run = latestRun(root);
  const t = run.tasks[0];
  assert.match(t.prompt, /Log it/);
  assert.match(t.result, /beta did it/);
  assert.ok(t.log);
  const log = join(root, '.headagent', 'runs', res.runId, t.log);
  assert.ok(existsSync(log));
  assert.match(readFileSync(log, 'utf8'), /beta did it/);
  assert.ok(run.nodes.lead.log, 'the lead\'s planning and review are logged too');
});

test('dashboard: a plan waiting for approval — a approves, e writes a change for the lead', async () => {
  const { approvalTarget } = await import('../src/tui.js');
  const run = { id: 'r1', nodes: { auditor: { depth: 0, auditor: true }, lead: { depth: 0 }, beta: { depth: 1 } }, planApproval: { status: 'pending', tasks: 2 } };
  assert.deepEqual(approvalTarget({ run }), { lead: 'lead' });
  assert.equal(approvalTarget({ run: { ...run, planApproval: { status: 'approved' } } }), null);
  assert.equal(approvalTarget({ run, demo: true }), null);
  const base = { view: 'main', selected: -1, scroll: 0 };
  assert.deepEqual(dashKey(base, 'a', 0, 1, null, null, null, null, { lead: 'lead' }).send, { approve: true });
  assert.equal(dashKey(base, 'a', 0).send, undefined, 'no plan waiting: a does nothing');
  let s = dashKey(base, 'e', 0, 1, null, null, null, null, { lead: 'lead' });
  assert.equal(s.compose.planChange, true);
  for (const ch of 'two tasks') s = dashKey(s, ch, 0);
  s = dashKey(s, '\r', 0);
  assert.deepEqual({ ...s.send, task: s.send.task ?? null }, { to: 'lead', task: null, text: 'two tasks', planChange: true });
});

// A synthetic Claude Code stream with one sub-agent that finished and one still at work.
const SUB_LOG = j(
  { type: 'system', subtype: 'init' },
  { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'src/wrap.js' } }] }, parent_tool_use_id: null },
  { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_a', name: 'Agent', input: { description: 'Find callers', subagent_type: 'Explore', prompt: 'List every caller of wordWrap.' } }] }, parent_tool_use_id: null },
  { type: 'system', subtype: 'task_started', tool_use_id: 'toolu_a', description: 'Find callers', subagent_type: 'Explore' },
  { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Grep', input: { pattern: 'wordWrap(' } }] }, parent_tool_use_id: 'toolu_a' },
  { type: 'system', subtype: 'task_progress', tool_use_id: 'toolu_a', description: 'Reading src/cli.js', usage: { total_tokens: 12000, tool_uses: 2, duration_ms: 4000 } },
  { type: 'system', subtype: 'task_notification', tool_use_id: 'toolu_a', status: 'completed', summary: '## Callers:\n- src/cli.js line 12\n- src/tui.js line 80' },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_a', content: [{ type: 'text', text: '<usage>x</usage>\nCallers: src/cli.js, src/tui.js' }] }] }, parent_tool_use_id: null },
  { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_b', name: 'Agent', input: { description: 'Run the tests', prompt: 'Run npm test and report.' } }] }, parent_tool_use_id: null },
  { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] }, parent_tool_use_id: 'toolu_b' },
  { type: 'system', subtype: 'task_progress', tool_use_id: 'toolu_b', description: 'Waiting for npm test', usage: { total_tokens: 3000, tool_uses: 1, duration_ms: 2000 } },
);

test('activity tree: sub-agents become branches with their steps, state, usage and report', () => {
  const { items } = activityTree('claude', SUB_LOG);
  assert.equal(items[0].text, 'read src/wrap.js');
  const [a, b] = items.filter((x) => x.kind === 'sub');
  assert.deepEqual([a.title, a.type, a.status, a.tools, a.tokens, a.ms], ['Find callers', 'Explore', 'done', 2, 12000, 4000]);
  assert.deepEqual(a.items.map((x) => x.text), ['search wordWrap(']);
  assert.equal(a.summary, 'Callers: src/cli.js line 12', 'a heading ending in ":" takes the next line along');
  assert.match(a.report, /src\/tui\.js line 80/);
  assert.deepEqual([b.title, b.status, b.now], ['Run the tests', 'running', 'Waiting for npm test']);
  assert.deepEqual(activityOf('claude', SUB_LOG).slice(0, 4), ['read src/wrap.js', 'sub-agent: Find callers', '  │ search wordWrap(', '  └ ✓ done: Callers: src/cli.js line 12']);
});

test('dashboard: sub-agents hang under their agent, can be picked, and open with their report', () => {
  const s = snap();
  s.run.nodes.api.agent = 'claude';
  const readLog = (n) => (n === 'T1-api.log' ? SUB_LOG : null);
  const readTree = (agent, logName) => treeFor(s, agent, logName, readLog);
  const rows = selectables(s, { readTree });
  assert.deepEqual(rows.map(selKey), ['node::lead', 'node::api', 'sub:api:toolu_a', 'sub:api:toolu_b', 'task::T1']);
  const out = stripAnsi(renderDashboard(s, { color: false, width: 140, height: 34, readLog, selected: 3, interactive: true }));
  assert.match(out, /working 0:\d\d +⑂2 /, 'the agent says how many sub-agents it started');
  assert.match(out, /├╴⑂ Find callers Explore +✓ done +Callers: src\/cli\.js/);
  assert.match(out, /│▸ +╰╴⑂ Run the tests +\S 0:02 +Waiting for npm test/, 'the running one is picked and says what it does now');
  assert.match(out, /Sub-agent · api/);
  assert.match(out, /Run npm test and report\./, 'the side panel shows what it was asked');
  assert.match(out, /⑂1 at work/);
  const detail = stripAnsi(renderDetail(s, rows[2], { color: false, width: 100, height: 30, readLog }));
  assert.match(detail, /⑂ Find callers {2}run by api/);
  assert.match(detail, /type Explore {4}tools 2 {4}tokens 12k {4}time 0:04/);
  assert.match(detail, /Asked to {2}what api told it[\s\S]*List every caller of wordWrap\./);
  assert.match(detail, /Report {2}what it told api[\s\S]*src\/tui\.js line 80/);
  const node = stripAnsi(renderDetail(s, { type: 'node', id: 'api' }, { color: false, width: 100, height: 40, readLog }));
  assert.match(node, /Sub-agents {2}2 started by this agent[\s\S]*Find callers[\s\S]*Run the tests/);
  const act = stripAnsi(renderDetail(s, { type: 'node', id: 'api' }, { color: false, width: 100, height: 40, readLog, tab: 1 }));
  assert.match(act, /✓ ⑂ Find callers[^\n]*\n│ │ search wordWrap\(/, 'the Activity tab nests each sub-agent\'s steps');
});

test('dashboard: messages can be picked and read in full, a result brings its task\'s report, a stuck member stands out', () => {
  const s = snap();
  s.run.tasks[0] = { ...s.run.tasks[0], status: 'done', durationMs: 9000, result: 'Added src/wrap.js. ' + 'It keeps long words whole and wraps the rest at the width. '.repeat(3) + 'END-OF-REPORT' };
  s.run.nodes.api.status = 'done';
  const ts = new Date().toISOString();
  s.messages = [
    { seq: 1, ts, from: 'lead', to: 'api', kind: 'task', text: 'New task T1: Implement wordWrap' },
    { seq: 2, ts, from: 'api', to: 'lead', kind: 'message', text: 'xcodebuild and xcrun are refused here, so the app was never compiled. ' + 'Please run it yourself. '.repeat(4) + 'TAIL-OF-MESSAGE' },
    { seq: 3, ts, from: 'api', to: 'lead', kind: 'result', text: 'T1 done by api: wrap added' },
  ];
  const rows = selectables(s);
  assert.deepEqual(rows.slice(-3), [{ type: 'msg', id: 1 }, { type: 'msg', id: 2 }, { type: 'msg', id: 3 }]);
  const wide = stripAnsi(renderDashboard(s, { color: false, width: 140, height: 34, selected: rows.length - 1, interactive: true }));
  assert.match(wide, /Message · result/);
  assert.match(wide, /Report {2}api's answer on T1/);
  assert.match(wide, /END-OF-REPORT/, 'the whole report, not its first line');
  assert.match(wide, /api → lead +blocked +xcodebuild/);
  assert.match(wide, /1 blocked · 3 messages · ⏎ read/);
  assert.match(wide, /⏎ read/);
  const narrow = stripAnsi(renderDashboard(s, { color: false, width: 100, height: 34, selected: rows.length - 2, interactive: true }));
  assert.match(narrow, /│ +│ [^\n]*TAIL-OF-MESSAGE/, 'with no side panel the picked message opens under its line');
  const full = stripAnsi(renderDetail(s, rows.at(-2), { color: false, width: 100, height: 30 }));
  assert.match(full, /api → lead {2}message/);
  assert.match(full, /TAIL-OF-MESSAGE/);
  const done = stripAnsi(renderDashboard(s, { color: false, width: 140, height: 34, selected: rows.findIndex((r) => r.type === 'task'), interactive: true }));
  assert.match(done, /Report {2}api on T1 · 0:09[\s\S]*END-OF-REPORT/, 'a finished task shows its report on the side');
});

test('verify commands: build tools are allowed, the bundle can add its own, shell tricks are dropped', () => {
  const cmds = verifyCmds({ allowCommands: ['bazel test', 'rm -rf / ; echo', 'make $(x)'], gates: ['npm run e2e'] });
  for (const c of ['xcodebuild', 'xcrun', 'xcodegen', 'swift build', './gradlew', 'bazel test', 'npm run e2e']) assert.ok(cmds.includes(c), c);
  assert.ok(!cmds.some((c) => /[;$]/.test(c)));
});

test('the lead is told the real time limits, so it does not invent tighter ones', () => {
  const env = { ...process.env };
  try {
    delete process.env.HEADAGENT_IDLE_TIMEOUT_MS; delete process.env.HEADAGENT_TIMEOUT_MS;
    const t = timePolicy();
    assert.match(t, /20 minutes with no output/);
    assert.match(t, /3 hours/);
    assert.match(t, /Never write tighter time limits/);
    process.env.HEADAGENT_TIMEOUT_MS = String(30 * 60_000);
    assert.match(timePolicy(), /30 minutes in total/);
  } finally { process.env = env; }
});
