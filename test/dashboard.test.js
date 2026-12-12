import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { newManifest, saveBundle } from '../src/bundle.js';
import { latestRun } from '../src/bus.js';
import { activityOf, toolStep } from '../src/runners.js';
import { normalizeTeam, runTeam } from '../src/team.js';
import { dashKey, renderDashboard, renderDetail, selectables, stripAnsi } from '../src/tui.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-agent.js', import.meta.url));
const j = (...events) => events.map((e) => JSON.stringify(e)).join('\n');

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
