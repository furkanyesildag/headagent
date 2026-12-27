import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readState, updateRun } from '../src/bus.js';
import { answerApproval, describeAsk, gateDecision, modeFor, pendingAsks, ruleKeys } from '../src/approvals.js';
import { handle } from '../src/mcp.js';
import { GATE_TOOL, gateArgs } from '../src/runners.js';
import { approvalTarget, dashKey, renderDashboard, stripAnsi } from '../src/tui.js';
import { askLines } from '../src/flow.js';
import { theme } from '../src/theme.js';

const repo = (access = 'ask') => {
  const root = mkdtempSync(join(tmpdir(), 'headagent-ask-'));
  updateRun(root, 'r1', (r) => Object.assign(r, { kind: 'team', goal: 'Open the site in Safari', status: 'running', started: new Date().toISOString(), access, nodes: {}, order: [] }));
  return root;
};
const run = (root) => readState(root).runs.r1;
// The human, answering the first question that shows up.
const answerSoon = (root, answer) => {
  const t = setInterval(() => { const a = pendingAsks(run(root))[0]; if (a) { clearInterval(t); answerApproval(root, { runId: 'r1', id: a.id, ...answer }); } }, 10);
  return t;
};

test('asks: rules and descriptions', () => {
  assert.deepEqual(ruleKeys('Bash', { command: 'osascript -e "tell app \\"Safari\\" to activate"' }), ['Bash:osascript']);
  assert.deepEqual(ruleKeys('Bash', { command: 'npm install left-pad && git push origin main | tee x' }), ['Bash:npm install', 'Bash:git push', 'Bash:tee']);
  assert.deepEqual(ruleKeys('Bash', { command: 'FOO=1 open -a Safari https://x.test' }), ['Bash:open -a']);
  assert.deepEqual(ruleKeys('WebFetch', { url: 'https://x.test' }), ['WebFetch']);
  assert.equal(describeAsk('Bash', { command: 'ls', description: 'list' }).title, 'run a command');
  assert.equal(describeAsk('WebFetch', { url: 'https://x.test' }).detail, 'https://x.test');
  assert.equal(describeAsk('mcp__safari__open', { url: 'u' }).title, 'use open (safari)');
  assert.equal(modeFor('full', 'write'), 'yolo');
  assert.equal(modeFor('full', 'check'), 'check', 'a reviewer still does not edit');
  assert.equal(modeFor('ask', 'write'), 'write');
});

test('gate: full access allows, safe refuses, ask waits for the human', async () => {
  const input = { command: 'open -a Safari https://example.test' };
  assert.deepEqual(await gateDecision(repo('full'), { runId: 'r1', node: 'web', tool: 'Bash', input }), { behavior: 'allow', updatedInput: input });
  assert.equal((await gateDecision(repo('safe'), { runId: 'r1', node: 'web', tool: 'Bash', input })).behavior, 'deny');
  const root = repo();
  answerSoon(root, { allow: true, always: true });
  assert.deepEqual(await gateDecision(root, { runId: 'r1', node: 'web', task: 'T2', tool: 'Bash', input, pollMs: 10 }), { behavior: 'allow', updatedInput: input });
  const a = run(root).asks[0];
  assert.deepEqual([a.node, a.task, a.title, a.status, a.always], ['web', 'T2', 'run a command', 'allowed', true]);
  assert.deepEqual(run(root).allowed, ['Bash:open -a']);
  // "always": the same kind of command is not asked again in this run.
  assert.equal((await gateDecision(root, { runId: 'r1', node: 'other', tool: 'Bash', input: { command: 'open -a Safari https://b.test' }, pollMs: 10 })).behavior, 'allow');
  assert.equal(run(root).asks.length, 1);
  // A no, with the reason, reaches the agent.
  answerSoon(root, { allow: false, note: 'use curl instead' });
  const no = await gateDecision(root, { runId: 'r1', node: 'web', tool: 'Bash', input: { command: 'rm -rf build' }, pollMs: 10 });
  assert.equal(no.behavior, 'deny');
  assert.match(no.message, /use curl instead/);
  // Nobody answers: it gives up and tells the agent.
  const late = await gateDecision(root, { runId: 'r1', node: 'web', tool: 'WebFetch', input: { url: 'https://x.test' }, pollMs: 10, timeoutMs: 50 });
  assert.match(late.message, /Nobody answered/);
  assert.equal(run(root).asks.at(-1).status, 'expired');
  // Full access given while it waits: the question is allowed.
  const p = gateDecision(root, { runId: 'r1', node: 'web', tool: 'WebSearch', input: { query: 'q' }, pollMs: 10 });
  await new Promise((r) => setTimeout(r, 40));
  updateRun(root, 'r1', (r) => { r.access = 'full'; });
  assert.equal((await p).behavior, 'allow');
});

test('gate: the MCP server answers Claude Code\'s permission prompt', async () => {
  const root = repo('full');
  Object.assign(process.env, { HEADAGENT_GATE: '1', HEADAGENT_ROOT: root, HEADAGENT_RUN: 'r1', HEADAGENT_AGENT: 'web' });
  try {
    assert.equal((await handle({ id: 1, method: 'initialize', params: {} })).serverInfo.name, 'headagent-gate');
    assert.deepEqual((await handle({ id: 2, method: 'tools/list' })).tools.map((t) => t.name), ['approve']);
    const out = await handle({ id: 3, method: 'tools/call', params: { name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'open -a Safari' } } } });
    assert.deepEqual(JSON.parse(out.content[0].text), { behavior: 'allow', updatedInput: { command: 'open -a Safari' } });
  } finally { for (const k of ['HEADAGENT_GATE', 'HEADAGENT_ROOT', 'HEADAGENT_RUN', 'HEADAGENT_AGENT']) delete process.env[k]; }
});

test('gate: Claude Code gets the gate as its permission prompt tool', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'headagent-gate-'));
  const args = gateArgs({ tmp }, { root: '/repo', runId: 'r1', node: 'web', task: 'T2' });
  assert.equal(args[0], '--mcp-config');
  assert.deepEqual(args.slice(2), ['--permission-prompt-tool', GATE_TOOL]);
  const cfg = JSON.parse(readFileSync(args[1], 'utf8')).mcpServers.headagent_gate;
  assert.equal(cfg.env.HEADAGENT_GATE, '1');
  assert.deepEqual([cfg.env.HEADAGENT_RUN, cfg.env.HEADAGENT_AGENT, cfg.env.HEADAGENT_TASK], ['r1', 'web', 'T2']);
  assert.ok(existsSync(cfg.args[0]), 'runs headagent\'s own CLI');
});

test('dashboard and app: a question is on top, y / a / n answer it', () => {
  const ask = { id: 'A1', node: 'web', task: 'T2', tool: 'Bash', title: 'run a command', detail: 'open -a Safari https://example.test', why: 'Check the page in Safari', keys: ['Bash:open -a'], status: 'pending', at: new Date().toISOString() };
  const snap = { root: '/x', run: { id: 'r1', goal: 'g', status: 'running', started: new Date().toISOString(), order: ['web'], nodes: { web: { name: 'web', agent: 'claude', label: 'Claude Code', depth: 1, prefix: '', last: true, status: 'working', mode: 'write' } }, tasks: [], asks: [ask] }, messages: [] };
  const out = stripAnsi(renderDashboard(snap, { color: false, width: 120, height: 30, interactive: true, steer: true }));
  assert.match(out, /⚠ Waiting for you/);
  assert.match(out, /web wants to run a command · T2/);
  assert.match(out, /open -a Safari https:\/\/example\.test/);
  assert.match(out, /y allow +a always allow open -a in this run +n no/);
  assert.match(out, /web waits for your answer/);
  const target = approvalTarget(snap);
  assert.equal(target.ask.id, 'A1');
  const s = { view: 'main', selected: -1, scroll: 0 };
  assert.deepEqual(dashKey(s, 'y', 1, 1, null, null, null, null, target).send, { ask: 'A1', allow: true });
  assert.deepEqual(dashKey(s, 'a', 1, 1, null, null, null, null, target).send, { ask: 'A1', allow: true, always: true });
  let no = dashKey(s, 'n', 1, 1, null, null, null, null, target);
  for (const ch of 'not now') no = dashKey(no, ch, 1);
  assert.deepEqual(dashKey(no, '\r', 1).send, { ask: 'A1', allow: false, note: 'not now' });
  const app = askLines(theme(false), snap.run, 90).map(stripAnsi).join('\n');
  assert.match(app, /web wants to run a command \(T2\)/);
  assert.match(app, /\/allow yes +\/always yes to open -a for this run +\/deny no/);
  assert.deepEqual(askLines(theme(false), { asks: [] }, 90), []);
});
