import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { copilotPermissions, getRunner, RUNNERS, runAgent } from '../src/runners.js';
import { normalizeTeam, parsePlan } from '../src/team.js';

const ctx = { model: 'm1' };

test('copilot runner: -p, silent output, per-mode tool permissions', () => {
  const read = RUNNERS.copilot.args('P', 'read', ctx);
  assert.deepEqual(read.slice(0, 5), ['-p', 'P', '-s', '--model', 'm1']);
  assert.ok(read.includes('shell(git diff)') && read.includes('shell(ls:*)'));
  assert.ok(!read.includes('shell(npm test)'), 'read runs no tests');
  assert.deepEqual(read.slice(-2), ['--deny-tool', 'write']);
  const check = copilotPermissions('check');
  assert.ok(check.includes('shell(npm test)'));
  assert.deepEqual(check.slice(-2), ['--deny-tool', 'write']);
  assert.deepEqual(copilotPermissions('write').slice(-2), ['--allow-tool', 'write']);
  assert.deepEqual(copilotPermissions('yolo'), ['--allow-all']);
  assert.equal(RUNNERS.copilot.parse('\x1b[32mDone.\x1b[0m\n').output, 'Done.');
});

test('grok, qwen, kiro, cline: headless flags per mode', () => {
  assert.deepEqual(RUNNERS.grok.args('P', 'read', ctx), ['-p', 'P', '--output-format', 'json', '--no-auto-update', '--model', 'm1']);
  assert.equal(RUNNERS.grok.args('P', 'write', {}).at(-1), '--always-approve');
  assert.equal(RUNNERS.grok.args('P', 'check', {}).includes('--always-approve'), false);

  const qwen = (mode) => RUNNERS.qwen.args('P', mode, {}).at(-1);
  assert.deepEqual(['read', 'check', 'write', 'yolo'].map(qwen), ['plan', 'default', 'auto-edit', 'yolo']);

  assert.deepEqual(RUNNERS.kiro.args('P', 'read', ctx), ['chat', '--no-interactive', '--model', 'm1', 'P']);
  assert.deepEqual(RUNNERS.kiro.args('P', 'write', {}), ['chat', '--no-interactive', '--trust-all-tools', 'P']);

  assert.deepEqual(RUNNERS.cline.args('P', 'check', ctx), ['--json', '--model', 'm1', '--plan', 'P']);
  assert.deepEqual(RUNNERS.cline.args('P', 'write', {}), ['--json', 'P']);

  assert.deepEqual(RUNNERS.goose.args('P', 'write', ctx), ['run', '--no-session', '-q', '--model', 'm1', '-t', 'P']);
  assert.deepEqual(RUNNERS.goose.env('write'), { GOOSE_MODE: 'auto' });
});

test('parsing: JSON results, message arrays, Cline NDJSON', () => {
  const g = RUNNERS.grok.parse('banner\n{"result":"All good","session_id":"s1","usage":{"input_tokens":10,"output_tokens":5}}');
  assert.equal(g.output, 'All good');
  assert.equal(g.session, 's1');
  assert.equal(g.usage.outputTokens, 5);
  assert.equal(RUNNERS.grok.parse('{"is_error":true,"error":"quota"}').isError, true);

  const q = RUNNERS.qwen.parse(JSON.stringify([{ type: 'system', session_id: 'q1' }, { type: 'assistant' }, { type: 'result', result: 'Fixed it', session_id: 'q1' }]));
  assert.equal(q.output, 'Fixed it');
  assert.equal(q.session, 'q1');
  assert.equal(RUNNERS.qwen.parse('plain words').output, 'plain words');

  const c = RUNNERS.cline.parse(['{"type":"agent_event","sessionId":"c9"}', '{"type":"run_result","text":"Report"}'].join('\n'));
  assert.deepEqual([c.output, c.isError, c.session], ['Report', false, 'c9']);
  const bad = RUNNERS.cline.parse('{"type":"run_aborted","reason":"timeout"}');
  assert.deepEqual([bad.output, bad.isError], ['timeout', true]);
});

test('goose takes write and yolo work only; the plan moves its read tasks to another member', async () => {
  const r = await runAgent('goose', 'look', { mode: 'check' });
  assert.equal(r.ok, false);
  assert.match(r.error, /Goose runs only in write or yolo mode/);
  // A per-repo command override is the user's own runner: no restriction.
  assert.equal(getRunner('goose', { agents: { goose: { command: ['goose', '{prompt}'] } } }).modes, undefined);

  const lead = normalizeTeam({ lead: 'claude', members: ['g=goose', 'review=codex:review'] });
  const plan = parsePlan('{"tasks":[{"id":"a","title":"Build","assignee":"g","mode":"write","prompt":"x"},{"id":"b","title":"Review","assignee":"g","mode":"read","prompt":"y"}]}', lead);
  assert.deepEqual(plan.map((t) => [t.assignee, t.mode]), [['g', 'write'], ['review', 'read']]);
});

test('setup wires Copilot CLI, Qwen Code and Grok Build', async () => {
  const home = mkdtempSync(join(tmpdir(), 'headagent-home-'));
  process.env.HEADAGENT_HOME = home;
  const prevCopilot = process.env.COPILOT_HOME;
  delete process.env.COPILOT_HOME;
  try {
    const { setup } = await import('../src/setup.js');
    mkdirSync(join(home, '.qwen'), { recursive: true });
    writeFileSync(join(home, '.qwen', 'settings.json'), JSON.stringify({ theme: 'dark' }));
    mkdirSync(join(home, '.grok'), { recursive: true });
    writeFileSync(join(home, '.grok', 'config.toml'), 'model = "grok-5"\n');
    const res = setup({ only: ['copilot', 'qwen', 'grok'] }).results;
    assert.deepEqual(res.map((x) => x.status), ['added', 'added', 'added']);

    const cop = JSON.parse(readFileSync(join(home, '.copilot', 'mcp-config.json'), 'utf8'));
    assert.equal(cop.mcpServers.headagent.type, 'local');
    assert.deepEqual(cop.mcpServers.headagent.tools, ['*']);
    const qw = JSON.parse(readFileSync(join(home, '.qwen', 'settings.json'), 'utf8'));
    assert.equal(qw.theme, 'dark');
    assert.equal(qw.mcpServers.headagent.args.at(-1), 'mcp');
    const toml = readFileSync(join(home, '.grok', 'config.toml'), 'utf8');
    assert.match(toml, /^model = "grok-5"\n\n\[mcp_servers\.headagent\]\ncommand = /);

    assert.deepEqual(setup({ only: ['copilot', 'qwen', 'grok'] }).results.map((x) => x.status), ['ok', 'ok', 'ok']);
  } finally {
    delete process.env.HEADAGENT_HOME;
    if (prevCopilot !== undefined) process.env.COPILOT_HOME = prevCopilot;
  }
});

test('thinking level: --effort for Claude Code, model_reasoning_effort for Codex, nothing for the rest', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'headagent-effort-'));
  const claude = RUNNERS.claude.args('P', 'read', { model: 'opus', effort: 'high', cwd: tmp });
  assert.deepEqual(claude.slice(claude.indexOf('--effort'), claude.indexOf('--effort') + 2), ['--effort', 'high']);
  assert.ok(!RUNNERS.claude.args('P', 'read', { cwd: tmp }).includes('--effort'), 'no level: the CLI\'s own default');
  assert.ok(!RUNNERS.claude.args('P', 'read', { effort: 'turbo', cwd: tmp }).includes('--effort'), 'an unknown level is not passed on');
  const codex = RUNNERS.codex.args('P', 'write', { effort: 'xhigh', tmp });
  assert.deepEqual(codex.slice(codex.indexOf('-c'), codex.indexOf('-c') + 2), ['-c', 'model_reasoning_effort=xhigh']);
  assert.ok(codex.indexOf('-c') < codex.indexOf('P'));
  assert.ok(!RUNNERS.codex.args('P', 'write', { effort: 'max', tmp }).includes('-c'), 'Codex has no "max"');
  assert.ok(!RUNNERS.copilot.args('P', 'read', { effort: 'high' }).includes('--effort'));
});

test('a member that stopped at a refused command has not done its task', async () => {
  const { RUNNERS, stoppedAtRefusal } = await import('../src/runners.js');
  const line = (j) => JSON.stringify({ type: 'result', subtype: 'success', result: 'xcodebuild requires approval, so I stopped.', session_id: 's', ...j });
  const p = RUNNERS.claude.parse(line({ num_turns: 2, permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'xcodebuild -version' } }] }));
  assert.deepEqual([p.turns, p.denials], [2, [{ tool: 'Bash', input: { command: 'xcodebuild -version' } }]]);
  assert.equal(stoppedAtRefusal({ ok: true, ...p }), 'xcodebuild -version');
  assert.equal(stoppedAtRefusal({ ok: true, turns: 80, denials: p.denials, output: 'Built the app; all 40 tests pass.' }), null, 'a refusal along the way of real work is not a stop');
  assert.equal(stoppedAtRefusal({ ok: true, turns: 2, output: 'Done.' }), null);
});

test('timeouts: a long job that keeps talking runs on; a silent one is stopped as idle', async () => {
  const { runAgent } = await import('../src/runners.js');
  const agent = (code) => ({ agents: { x: { command: [process.execPath, '-e', code] } } });
  // 2 s of work, a line every 100 ms: longer than the idle limit, never silent for it (with room for
  // a busy machine to start Node).
  const talky = await runAgent('x', 'p', { manifest: agent('let n=0;const t=setInterval(()=>{console.log("tick",n);if(++n>20){clearInterval(t);console.log("built")}},100)'), idleMs: 1500, timeoutMs: 5000 });
  assert.equal(talky.ok, true, talky.error);
  assert.match(talky.output, /built/);
  const silent = await runAgent('x', 'p', { manifest: agent('setTimeout(()=>console.log("late"),3000)'), idleMs: 200, timeoutMs: 5000 });
  assert.equal(silent.ok, false);
  assert.match(silent.error, /no output for 1 min/);
  const hard = await runAgent('x', 'p', { manifest: agent('setInterval(()=>console.log("."),20)'), idleMs: 5000, timeoutMs: 300 });
  assert.match(hard.error, /Timed out after 0s/);
});
