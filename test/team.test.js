import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { newManifest, saveBundle } from '../src/bundle.js';
import { claimFiles, latestRun, listLeases, listTasks, readLog, releaseFiles } from '../src/bus.js';
import { parseChain } from '../src/orchestrate.js';
import { getRunner } from '../src/runners.js';
import { extractJson, flattenTeam, normalizeTeam, orgChart, parseAgentSpec, parsePlan, resolveTeam, runTeam } from '../src/team.js';
import { demoRun, fmtDuration, loadTimeline, renderDashboard, snapshot, stripAnsi } from '../src/tui.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-agent.js', import.meta.url));
const BIN = fileURLToPath(new URL('../bin/headagent.js', import.meta.url));

function repo(names = ['alpha', 'beta', 'gamma', 'delta'], extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'headagent-teamrun-'));
  const state = join(root, '.state');
  mkdirSync(state);
  process.env.FAKE_STATE = state;
  const agents = Object.fromEntries(names.map((n) => [n, { command: [process.execPath, FAKE, n, '--model={model}', '{prompt}'], output: 'json:result' }]));
  saveBundle(root, { manifest: { ...newManifest(['agents']), agents, ...extra }, context: '# Team repo', rules: [] });
  const lines = (f) => (existsSync(join(state, f)) ? readFileSync(join(state, f), 'utf8').trim().split('\n').filter(Boolean).map((l) => l.split('|')) : []);
  return { root, state, calls: () => lines('calls.log'), spans: () => lines('spans.log'), put: (f, v) => writeFileSync(join(state, f), typeof v === 'string' ? v : JSON.stringify(v)) };
}

test('parseAgentSpec: agent, model, role and name', () => {
  assert.deepEqual(parseAgentSpec('claude'), { name: undefined, agent: 'claude', model: undefined, role: undefined });
  assert.deepEqual(parseAgentSpec('claude@claude-fable-5-2'), { name: undefined, agent: 'claude', model: 'claude-fable-5-2', role: undefined });
  assert.deepEqual(parseAgentSpec('codex@gpt-5.5:backend'), { name: undefined, agent: 'codex', model: 'gpt-5.5', role: 'backend' });
  assert.deepEqual(parseAgentSpec('reviewer=gemini@gemini-3-pro:review'), { name: 'reviewer', agent: 'gemini', model: 'gemini-3-pro', role: 'review' });
  assert.deepEqual(parseAgentSpec('codex:implement'), { name: undefined, agent: 'codex', model: undefined, role: 'implement' });
  assert.throws(() => parseAgentSpec('@x'), /Bad agent spec/);
  assert.deepEqual(parseChain('claude@claude-fable-5-2:plan,codex:implement'), [{ agent: 'claude', model: 'claude-fable-5-2', role: 'plan' }, { agent: 'codex', role: 'implement' }]);
});

test('runners pass the model flag each CLI expects', () => {
  const ctx = { tmp: join('/tmp', 'x'), model: 'm1' };
  const has = (args) => args.join(' ');
  assert.match(has(getRunner('claude').args('P', 'read', ctx)), /--model m1/);
  assert.match(has(getRunner('gemini').args('P', 'read', ctx)), /--model m1/);
  assert.match(has(getRunner('antigravity').args('P', 'read', ctx)), /--model m1/);
  const codex = getRunner('codex').args('P', 'read', ctx);
  assert.match(has(codex), /--model m1/);
  assert.equal(codex.at(-1), 'P', 'codex prompt stays last');
  assert.ok(!has(getRunner('claude').args('P', 'read', { tmp: 'x' })).includes('--model'));
  const custom = getRunner('x', { agents: { x: { command: ['x', '--model={model}', '{prompt}'] } } });
  assert.deepEqual(custom.args('P', 'read', { model: 'big' }), ['x', '--model=big', 'P'].slice(1));
  assert.deepEqual(custom.args('P', 'read', {}), ['P'], 'model flag dropped when unset');
  const u = getRunner('claude').parse('{"result":"hi","total_cost_usd":0.5,"usage":{"input_tokens":10,"cache_read_input_tokens":5,"output_tokens":3}}').usage;
  assert.deepEqual(u, { costUsd: 0.5, inputTokens: 15, outputTokens: 3 });
  assert.equal(getRunner('gemini').parse('{"response":"ok","stats":{"models":{"g":{"tokens":{"prompt":7,"candidates":2}}}}}').usage.inputTokens, 7);
});

test('normalizeTeam: unique names, read-only roles, nested sub-teams', () => {
  const t = normalizeTeam({
    lead: 'claude@claude-fable-5-2',
    members: ['codex@gpt-5.5:backend', 'codex@gpt-5.5:backend', 'claude@claude-sonnet-5-6:review',
      { name: 'frontend', agent: 'gemini', model: 'gemini-3-pro', members: ['antigravity:ui', 'claude@claude-haiku-5-5:audit'] }],
  });
  assert.equal(t.name, 'lead');
  assert.deepEqual(t.members.map((m) => m.name), ['backend', 'backend-2', 'review', 'frontend']);
  assert.equal(t.members[2].mode, 'read');
  assert.equal(t.members[0].mode, 'write');
  assert.deepEqual(t.members[3].members.map((m) => [m.name, m.mode]), [['ui', 'write'], ['audit', 'read']]);
  const flat = flattenTeam(t);
  assert.deepEqual(flat.map((f) => [f.node.name, f.depth]), [['lead', 0], ['backend', 1], ['backend-2', 1], ['review', 1], ['frontend', 1], ['ui', 2], ['audit', 2]]);
  const chart = orgChart(t);
  assert.match(chart, /^★ lead {2}Claude Code · claude-fable-5-2$/m);
  assert.match(chart, /└─ frontend .*sub-team lead/);
  assert.match(chart, / {3}├─ ui/);
  assert.throws(() => normalizeTeam({ lead: 'claude', members: [] }), /at least one member/);
});

test('resolveTeam: flags, named teams from headagent.json, auto from installed CLIs', () => {
  const { root } = repo(['alpha', 'beta'], { teams: { default: { lead: 'alpha@big', members: ['beta:tests'] }, duo: { lead: 'beta', members: ['alpha'] } } });
  assert.equal(resolveTeam(root).model, 'big');
  assert.equal(resolveTeam(root).members[0].name, 'tests');
  assert.equal(resolveTeam(root, { team: 'duo' }).agent, 'beta');
  assert.deepEqual(resolveTeam(root, { lead: 'alpha', members: 'beta@m:x,beta' }).members.map((m) => m.name), ['x', 'beta']);
  assert.throws(() => resolveTeam(root, { team: 'nope' }), /No team "nope"/);
});

test('parsePlan: fenced JSON, assignee fallback, read-only members, cycles', () => {
  const lead = normalizeTeam({ lead: 'claude', members: ['codex:backend', 'claude:review'] });
  const text = 'Rationale…\n```json\n' + JSON.stringify({ tasks: [
    { id: 't1', title: 'Build', assignee: 'backend', mode: 'write', dependsOn: ['t3'], prompt: 'do it' },
    { id: 't2', title: 'Review', assignee: 'review', mode: 'write', dependsOn: ['t1'] },
    { id: 't3', title: 'Prep', assignee: 'mystery', mode: 'write', dependsOn: ['t1', 'zzz'] },
  ] }) + '\n```';
  const plan = parsePlan(text, lead);
  assert.equal(plan.length, 3);
  assert.equal(plan[1].mode, 'read', 'read-only member gets read tasks');
  assert.equal(plan[2].assignee, 'backend', 'unknown assignee → a writer');
  const deps = Object.fromEntries(plan.map((t) => [t.key, t.dependsOn]));
  assert.ok(!(deps.t1.includes('t3') && deps.t3.includes('t1')), 'cycle broken');
  assert.ok(!deps.t3.includes('zzz'));
  assert.equal(parsePlan('no plan here', lead), null);
  assert.deepEqual(extractJson('text {"a":{"b":1}} more'), { a: { b: 1 } });
});

test('runTeam: lead plans, members execute with their models, lead reviews, follow-up round, report', async () => {
  const { root, calls, put } = repo();
  put('plan.json', { tasks: [
    { id: 't1', title: 'Implement the thing', assignee: 'builder', mode: 'write', dependsOn: [], prompt: 'Implement.' },
    { id: 't2', title: 'Check the thing', assignee: 'checker', mode: 'read', dependsOn: ['t1'], prompt: 'Check.' },
  ] });
  put('followup.json', { tasks: [{ id: 'f1', title: 'Fix the edge case', assignee: 'builder', mode: 'write', prompt: 'Fix.' }] });
  const team = normalizeTeam({ lead: 'alpha@lead-model', members: ['builder=beta@fast-model', 'checker=gamma:review'] });
  const events = [];
  const res = await runTeam(root, { goal: 'Ship the thing', team, onEvent: (e) => events.push(e.type) });

  assert.equal(res.status, 'approved');
  assert.deepEqual(res.tasks.map((t) => [t.key, t.assignee, t.status]), [['t1', 'builder', 'done'], ['t2', 'checker', 'done'], ['r2f1', 'builder', 'done']]);
  assert.match(res.tasks[1].result, /\[saw deps\]/, 'dependency results are passed on');
  const c = calls();
  // name | HEADAGENT_AGENT | depth | role | model
  assert.deepEqual(c[0].slice(0, 2), ['alpha', 'lead']);
  assert.equal(c[0][4], 'lead-model');
  assert.ok(c.some((x) => x[0] === 'beta' && x[1] === 'builder' && x[4] === 'fast-model'));
  assert.ok(c.some((x) => x[0] === 'gamma' && x[1] === 'checker' && x[4] === '-'));
  assert.equal(c.filter((x) => x[0] === 'alpha').length, 3, 'plan + 2 reviews');

  const board = listTasks(root);
  assert.equal(board.length, 3);
  assert.ok(board.every((t) => t.status === 'done' && t.createdBy === 'lead'));
  assert.equal(board[1].assignee, 'checker');
  const kinds = readLog(root).map((m) => m.kind);
  for (const k of ['plan', 'task', 'result', 'review']) assert.ok(kinds.includes(k), `bus has ${k}`);

  const run = latestRun(root);
  assert.equal(run.status, 'approved');
  assert.ok(run.ended);
  assert.equal(run.round, 2);
  assert.ok(run.costUsd > 0.05, 'costs are summed from the CLI results');
  assert.deepEqual(run.order, ['lead', 'builder', 'checker']);
  assert.equal(run.nodes.builder.status, 'done');
  assert.equal(run.nodes.builder.runs, 2);
  assert.ok(existsSync(res.report));
  assert.match(readFileSync(res.report, 'utf8'), /★ lead {2}alpha · lead-model/);
  assert.deepEqual([events[0], events.at(-1)], ['start', 'end']);

  const frame = stripAnsi(renderDashboard(snapshot(root), { width: 110, color: false }));
  assert.match(frame, /★ lead/);
  assert.match(frame, /├─ builder/);
  assert.match(frame, /approved/);
  assert.match(frame, /Tasks .* 3\/3 done/);
  const tl = loadTimeline(root, res.runId);
  assert.ok(tl.length > 5);
  assert.equal(tl.at(-1).snap.run.status, 'approved');
});

test('several models per member: the lead is told, picks one per task, the task runs on it', async () => {
  assert.deepEqual(parseAgentSpec('w=opencode@ollama/qwen3:14b+opencode/glm-5-free:tests'), { name: 'w', agent: 'opencode', model: 'ollama/qwen3:14b', models: ['ollama/qwen3:14b', 'opencode/glm-5-free'], role: 'tests' });
  const { root, calls, put } = repo();
  const team = normalizeTeam({ lead: 'alpha@lead-model', members: ['builder=beta@big-model+small-model', { agent: 'gamma', name: 'helper', models: ['one'] }] });
  assert.deepEqual(team.members[0].models, ['big-model', 'small-model']);
  assert.equal(team.members[0].model, 'big-model', 'the first is the default');
  assert.equal(team.members[1].models, undefined, 'one model is just a model');
  assert.match(orgChart(team), /big-model \/ small-model/);
  put('plan.json', { tasks: [
    { id: 't1', title: 'Hard change', assignee: 'builder', model: 'big-model', mode: 'write', prompt: 'Hard.' },
    { id: 't2', title: 'Rename things', assignee: 'builder', model: 'small-model', mode: 'write', dependsOn: ['t1'], prompt: 'Easy.' },
    { id: 't3', title: 'Default one', assignee: 'builder', model: 'not-mine', mode: 'write', dependsOn: ['t2'], prompt: 'Whatever.' },
  ] });
  const res = await runTeam(root, { goal: 'Ship it', team });
  assert.deepEqual(res.tasks.map((t) => t.model || null), ['big-model', 'small-model', null], 'a model the member does not have falls back to its default');
  const runs = calls().filter((x) => x[1] === 'builder').map((x) => x[4]);
  assert.deepEqual(runs, ['big-model', 'small-model', 'big-model']);
  const { readState } = await import('../src/bus.js');
  assert.deepEqual(Object.values(readState(root).runs)[0].tasks.map((t) => t.model), ['big-model', 'small-model', null]);
  const { planPrompt } = await import('../src/team.js');
  const p = planPrompt({ goal: 'x', lead: team, manifest: {} });
  assert.match(p, /models: big-model \(default\), small-model/);
  assert.match(p, /set "model" to the one that fits/);
  assert.doesNotMatch(planPrompt({ goal: 'x', lead: normalizeTeam({ lead: 'alpha', members: ['beta@m'] }), manifest: {} }), /"model"/, 'no model field when nobody has a choice');
});

test('runTeam scheduler: one writer at a time, readers in parallel, failures skip dependents', async () => {
  const { root, put, spans } = repo(['alpha', 'beta', 'gamma', 'delta']);
  process.env.FAKE_SLEEP = '300';
  try {
    put('plan.json', { tasks: [
      { id: 'w1', title: 'Write one', assignee: 'w1', mode: 'write' },
      { id: 'w2', title: 'Write two', assignee: 'w2', mode: 'write' },
      { id: 'r1', title: 'Read one', assignee: 'r1', mode: 'read' },
      { id: 'x', title: 'PLEASE_FAIL now', assignee: 'r1', mode: 'read', dependsOn: ['r1'], prompt: 'PLEASE_FAIL' },
      { id: 'y', title: 'After failure', assignee: 'w1', mode: 'write', dependsOn: ['x'] },
    ] });
    const team = normalizeTeam({ lead: 'alpha', members: ['w1=beta', 'w2=gamma', 'r1=delta:review'] });
    const res = await runTeam(root, { goal: 'Parallel', team, rounds: 0 });
    const s = Object.fromEntries(spans().filter((x) => ['w1', 'w2', 'r1'].includes(x[0])).map((x) => [x[0], [Number(x[1]), Number(x[2])]]));
    const overlap = (a, b) => a[0] < b[1] && b[0] < a[1];
    assert.ok(!overlap(s.w1, s.w2), 'writers never overlap');
    assert.ok(overlap(s.r1, s.w1) || overlap(s.r1, s.w2), 'a reader runs alongside a writer');
    const by = Object.fromEntries(res.tasks.map((t) => [t.key, t.status]));
    assert.equal(by.x, 'failed');
    assert.equal(by.y, 'skipped');
  } finally { delete process.env.FAKE_SLEEP; }
});

test('runTeam falls back to one task when the lead returns no plan', async () => {
  const { root, put } = repo(['alpha', 'beta']);
  put('plan.json', 'not json at all');
  const res = await runTeam(root, { goal: 'Do X', team: normalizeTeam({ lead: 'alpha', members: ['beta'] }), rounds: 0 });
  assert.equal(res.tasks.length, 1);
  assert.equal(res.tasks[0].assignee, 'beta');
  assert.equal(res.status, 'approved');
});

test('nested sub-team: a member leads its own team', async () => {
  const { root, put, calls } = repo(['alpha', 'beta', 'gamma']);
  // Both leads read the same plan file, so give it tasks for each roster: unknown names fall back to a writer.
  put('plan.json', { tasks: [{ id: 't1', title: 'Front end work', assignee: 'frontend', mode: 'write' }] });
  const team = normalizeTeam({ lead: 'alpha', members: [{ name: 'frontend', agent: 'beta', members: ['ui=gamma'] }] });
  const res = await runTeam(root, { goal: 'Nested', team, rounds: 0 });
  assert.equal(res.status, 'approved');
  assert.ok(calls().some((x) => x[1] === 'frontend'), 'sub-lead planned and reviewed');
  assert.ok(calls().some((x) => x[1] === 'ui'), 'sub-team member ran');
  const run = latestRun(root);
  assert.equal(run.nodes.ui.depth, 2);
  assert.equal(run.nodes.ui.parent, 'frontend');
});

test('file leases: claim, conflict, release, expiry', () => {
  const { root } = repo(['alpha']);
  assert.deepEqual(claimFiles(root, 'codex', ['src/a.ts', './src/b.ts']).granted, ['src/a.ts', 'src/b.ts']);
  const r = claimFiles(root, 'claude', ['src/a.ts', 'src/c.ts']);
  assert.deepEqual(r.granted, ['src/c.ts']);
  assert.equal(r.conflicts[0].holder, 'codex');
  assert.deepEqual(releaseFiles(root, 'codex', ['src/a.ts']), ['src/a.ts']);
  assert.deepEqual(claimFiles(root, 'claude', ['src/a.ts']).granted, ['src/a.ts']);
  claimFiles(root, 'gemini', ['tmp.txt'], { ttlSec: -1 });
  assert.ok(!listLeases(root).some((l) => l.path === 'tmp.txt'), 'expired leases are ignored');
  assert.deepEqual(releaseFiles(root, 'claude').sort(), ['src/a.ts', 'src/c.ts']);
  assert.ok(readLog(root).some((m) => m.kind === 'lease'));
});

test('dashboard: demo run renders org chart, tasks and messages; fmtDuration', () => {
  const demo = demoRun({ start: 0 });
  const mid = stripAnsi(renderDashboard(demo.at(25_000), { width: 110, color: false, now: 25_000 }));
  assert.match(mid, /SIMULATED/);
  assert.match(mid, /★ lead +Claude Code · claude-fable-5-2/);
  assert.match(mid, /│ {2}├─ ui/);
  assert.match(mid, /working/);
  assert.match(mid, /backend → review +msg/);
  const end = stripAnsi(renderDashboard(demo.at(60_000), { width: 110, color: false, now: 60_000 }));
  assert.match(end, /approved/);
  assert.match(end, /5\/5 done/);
  for (const line of end.split('\n')) assert.ok([...line].length <= 110, `fits width: ${line}`);
  const empty = stripAnsi(renderDashboard({ agents: [], messages: [] }, { color: false }));
  assert.match(empty, /Agents on the bus/);
  assert.equal(fmtDuration(65_000), '1:05');
  assert.equal(fmtDuration(3_725_000), '1:02:05');
});

test('CLI: team --dry-run prints the org chart; top --once renders', () => {
  const { root } = repo(['alpha', 'beta']);
  const r = spawnSync(process.execPath, [BIN, 'team', '--dry-run', '--lead', 'alpha@big', '--members', 'beta@small:tests,beta:review', '--cwd', root], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /★ lead {2}alpha · big/);
  assert.match(r.stdout, /└─ review {2}beta {2}— review {2}\[read\]/);
  const top = spawnSync(process.execPath, [BIN, 'top', '--once', '--cwd', root], { encoding: 'utf8' });
  assert.equal(top.status, 0, top.stderr);
  assert.match(top.stdout, /headagent ▸ top/);
  const demo = spawnSync(process.execPath, [BIN, 'top', '--demo'], { encoding: 'utf8' });
  assert.match(demo.stdout, /approved/);
});

test('auditor: approves the lead, or sends findings back for another round, or rejects', async () => {
  // 1. auditor approves
  let r = repo(['alpha', 'beta', 'gamma']);
  r.put('plan.json', { tasks: [{ id: 't1', title: 'Build', assignee: 'beta', mode: 'write' }] });
  let team = normalizeTeam({ lead: 'alpha@big', members: ['beta'], auditor: 'gamma@sharp' });
  assert.match(orgChart(team), /^◎ auditor {2}gamma · sharp {2}— audits the lead's final result/);
  let res = await runTeam(r.root, { goal: 'G', team, rounds: 0 });
  assert.equal(res.status, 'approved');
  assert.equal(res.audit.verdict, 'APPROVE');
  assert.ok(r.calls().some((c) => c[0] === 'gamma' && c[1] === 'auditor' && c[4] === 'sharp'));
  let run = latestRun(r.root);
  assert.equal(run.order[0], 'auditor');
  assert.equal(run.nodes.auditor.auditor, true);
  assert.equal(run.audit.status, 'APPROVE');
  assert.match(readFileSync(res.report, 'utf8'), /## Independent audit \(auditor: APPROVE\)/);
  const frame = stripAnsi(renderDashboard(snapshot(r.root), { width: 120, color: false }));
  assert.match(frame, /◎ auditor/);
  assert.match(frame, /audited ✓/);
  assert.match(frame, /the auditor agreed/);

  // 2. auditor finds problems → lead plans follow-ups → auditor approves
  r = repo(['alpha', 'beta', 'gamma']);
  r.put('plan.json', { tasks: [{ id: 't1', title: 'Build', assignee: 'beta', mode: 'write' }] });
  r.put('audit-changes', '1');
  res = await runTeam(r.root, { goal: 'G', team, rounds: 0, auditRounds: 1 });
  assert.equal(res.status, 'approved');
  assert.equal(res.tasks.length, 2, 'follow-up task ran');
  assert.equal(r.calls().filter((c) => c[1] === 'auditor').length, 2);
  assert.ok(readLog(r.root).some((m) => m.kind === 'audit' && /back to lead/.test(m.text)));

  // 3. auditor finds problems and no audit rounds are left → audit-rejected
  r = repo(['alpha', 'beta', 'gamma']);
  r.put('plan.json', { tasks: [{ id: 't1', title: 'Build', assignee: 'beta', mode: 'write' }] });
  r.put('audit-changes', '1');
  res = await runTeam(r.root, { goal: 'G', team, rounds: 0, auditRounds: 0 });
  assert.equal(res.status, 'audit-rejected');
  assert.equal(latestRun(r.root).status, 'audit-rejected');

  // resolveTeam: --audit flag and auto (different vendor than the lead when installed)
  r = repo(['alpha', 'beta']);
  assert.equal(resolveTeam(r.root, { lead: 'alpha', members: 'beta', audit: 'beta@m' }).auditor.model, 'm');
  assert.equal(resolveTeam(r.root, { lead: 'alpha', members: 'beta' }).auditor, undefined);
  const cli = spawnSync(process.execPath, [BIN, 'team', '--dry-run', '--lead', 'alpha', '--members', 'beta', '--audit', 'beta@m', '--cwd', r.root], { encoding: 'utf8' });
  assert.match(cli.stdout, /◎ auditor {2}beta · m/);
});

test('check mode: reviewers may run tests but never edit', () => {
  const ctx = { tmp: join('/tmp', 'x') };
  const c = getRunner('claude').args('P', 'check', ctx);
  assert.ok(c.includes('Edit,Write,MultiEdit,NotebookEdit'), 'edit tools removed');
  assert.match(c.join(' '), /Bash\(npm test:\*\)/);
  assert.ok(!c.includes('acceptEdits'));
  assert.ok(getRunner('codex').args('P', 'check', ctx).includes('read-only'));
  assert.ok(getRunner('gemini').args('P', 'check', ctx).includes('default'));
  assert.ok(getRunner('antigravity').args('P', 'check', ctx).includes('plan'));
});

test('budget: once the run has cost its cap, no new task starts and the rest are skipped', async () => {
  const { root, put } = repo(['alpha', 'beta']);
  // Every fake run costs $0.01: the plan (0.01) + t1 (0.02) is under 0.025, t2 takes it to 0.03, so t3 never starts.
  put('plan.json', { tasks: ['t1', 't2', 't3'].map((id) => ({ id, title: `Step ${id}`, assignee: 'beta', mode: 'write' })) });
  const res = await runTeam(root, { goal: 'Three steps', team: normalizeTeam({ lead: 'alpha', members: ['beta'] }), rounds: 0, budget: 0.025 });
  assert.deepEqual(res.tasks.map((t) => t.status), ['done', 'done', 'skipped']);
  assert.match(res.tasks[2].error, /skipped: the run reached its budget/);
  const rec = latestRun(root);
  assert.equal(rec.budgetUsd, 0.025);
  assert.ok(readLog(root).some((m) => /Budget reached/.test(m.text)));
});

test('plan approval: nothing runs until the human approves; a change goes back to the lead; cancel stops', async () => {
  const { answerPlan } = await import('../src/team.js');
  const { readState } = await import('../src/bus.js');
  const prevPoll = process.env.HEADAGENT_STEER_POLL_MS;
  process.env.HEADAGENT_STEER_POLL_MS = '30';
  const pending = async (root) => { for (;;) { const r = Object.values(readState(root).runs || {})[0]; if (r?.planApproval?.status === 'pending') return r; await new Promise((x) => setTimeout(x, 20)); } };
  try {
    const { root, put, calls } = repo(['alpha', 'beta']);
    put('plan.json', { tasks: [{ id: 't1', title: 'First plan', assignee: 'beta', mode: 'write' }] });
    const job = runTeam(root, { goal: 'Ship it', team: normalizeTeam({ lead: 'alpha', members: ['beta'] }), rounds: 0, approvePlan: true });
    let run = await pending(root);
    assert.equal(run.status, 'awaiting-approval');
    assert.match(run.planApproval.plan, /First plan/);
    assert.ok(!calls().some((c) => c[1] === 'beta'), 'no member runs before approval');
    put('plan.json', { tasks: [{ id: 't1', title: 'Second plan', assignee: 'beta', mode: 'write' }] });
    answerPlan(root, { change: 'split it differently' });
    run = await pending(root);
    assert.match(run.planApproval.plan, /Second plan/, 'the lead wrote the plan again');
    assert.throws(() => answerPlan(root, {}), /Approve, cancel, or say what to change/);
    answerPlan(root, { approve: true });
    const res = await job;
    assert.deepEqual(res.tasks.map((t) => [t.title, t.status]), [['Second plan', 'done']]);
    assert.throws(() => answerPlan(root, { approve: true }), /No plan is waiting/);

    const two = repo(['alpha', 'beta']);
    two.put('plan.json', { tasks: [{ id: 't1', title: 'Never', assignee: 'beta', mode: 'write' }] });
    const job2 = runTeam(two.root, { goal: 'Maybe', team: normalizeTeam({ lead: 'alpha', members: ['beta'], auditor: 'beta' }), rounds: 0, approvePlan: true });
    await pending(two.root);
    answerPlan(two.root, { cancel: true });
    const res2 = await job2;
    assert.equal(res2.status, 'cancelled');
    assert.equal(res2.tasks.length, 0);
    assert.ok(!res2.audit, 'a cancelled plan is not audited');
    assert.ok(!two.calls().some((c) => c[1] === 'beta'));
  } finally {
    if (prevPoll === undefined) delete process.env.HEADAGENT_STEER_POLL_MS; else process.env.HEADAGENT_STEER_POLL_MS = prevPoll;
  }
});

test('quality gates: a failing gate goes back to the member once; still failing, the task fails', async () => {
  const { root, put, calls } = repo(['alpha', 'beta']);
  // Fails the first time it runs, passes after: the member's fix "worked".
  writeFileSync(join(root, 'gate.js'), "const fs=require('fs');const f=__dirname+'/.gate-count';const n=fs.existsSync(f)?+fs.readFileSync(f,'utf8'):0;fs.writeFileSync(f,String(n+1));if(n<1){console.error('1 test failed: add()');process.exit(1)}");
  put('plan.json', { tasks: [{ id: 't1', title: 'Change', assignee: 'beta', mode: 'write' }] });
  const res = await runTeam(root, { goal: 'Gated', team: normalizeTeam({ lead: 'alpha', members: ['beta'] }), rounds: 0, gates: 'node gate.js' });
  assert.equal(res.tasks[0].status, 'done');
  assert.deepEqual(res.tasks[0].gate, { ok: true, attempts: 2 });
  assert.equal(calls().filter((c) => c[1] === 'beta').length, 2, 'the member ran again to fix it');
  assert.ok(readLog(root).some((m) => /gate `node gate\.js` failed; beta fixes it/.test(m.text)));

  const bad = repo(['alpha', 'beta']);
  bad.put('plan.json', { tasks: [{ id: 't1', title: 'Change', assignee: 'beta', mode: 'write' }, { id: 'r1', title: 'Look', assignee: 'beta', mode: 'read', dependsOn: [] }] });
  const res2 = await runTeam(bad.root, { goal: 'Gated', team: normalizeTeam({ lead: 'alpha', members: ['beta'] }), rounds: 0, gates: ['node -e "process.exit(3)"'] });
  const byKey = Object.fromEntries(res2.tasks.map((t) => [t.key, t]));
  assert.equal(byKey.t1.status, 'failed');
  assert.match(byKey.t1.error, /quality gate `node -e "process.exit\(3\)"` failed after 1 fix attempt/);
  assert.equal(byKey.r1.status, 'done', 'read tasks are not gated');
});

test('a member\'s effort and tasks-at-once survive normalizing; teamDef gives back a team you can change', async () => {
  const { teamDef } = await import('../src/team.js');
  const lead = normalizeTeam({ lead: { agent: 'alpha', model: 'm', effort: 'high' }, members: [{ agent: 'beta', effort: 'low', parallel: 3, role: 'backend' }, 'gamma:review'], auditor: { agent: 'delta', effort: 'max' } });
  assert.equal(lead.effort, 'high');
  assert.deepEqual([lead.members[0].effort, lead.members[0].parallel], ['low', 3]);
  assert.equal(lead.members[1].parallel, undefined, 'one task at a time unless asked');
  assert.equal(lead.auditor.effort, 'max');
  assert.match(orgChart(lead), /Beta|beta.*low effort · up to 3 tasks at once/);
  const def = teamDef(lead);
  def.members.push({ agent: 'alpha', model: 'x' });
  def.members[0].model = 'fast';
  const again = normalizeTeam(def);
  assert.deepEqual(again.members.map((m) => m.name), ['backend', 'review', 'alpha'], 'names kept, the new one gets its own');
  assert.equal(again.members[0].model, 'fast');
  assert.equal(again.members[0].parallel, 3);
  assert.equal(again.auditor.name, 'auditor');
});

test('runTeam: a member that takes two tasks at once runs them side by side', async () => {
  const { root, put, spans } = repo(['alpha', 'beta']);
  process.env.FAKE_SLEEP = '400';
  try {
    put('plan.json', { tasks: [
      { id: 'a', title: 'Look at one', assignee: 'r', mode: 'read' },
      { id: 'b', title: 'Look at two', assignee: 'r', mode: 'read' },
    ] });
    const team = normalizeTeam({ lead: 'alpha', members: [{ agent: 'beta', name: 'r', role: 'review', parallel: 2 }] });
    const res = await runTeam(root, { goal: 'Two at once', team, rounds: 0 });
    assert.deepEqual(res.tasks.map((t) => t.status), ['done', 'done']);
    const s = spans().filter((x) => x[0] === 'r').map((x) => [Number(x[1]), Number(x[2])]);
    assert.equal(s.length, 2);
    assert.ok(s[0][0] < s[1][1] && s[1][0] < s[0][1], 'the two runs overlap');
  } finally { delete process.env.FAKE_SLEEP; }
});

test('runTeam: a model changed while the team works is used from that member\'s next run', async () => {
  const { root, put, calls } = repo(['alpha', 'beta']);
  const { updateRun } = await import('../src/bus.js');
  put('plan.json', { tasks: [{ id: 'a', title: 'Build it', assignee: 'b', mode: 'write' }] });
  const team = normalizeTeam({ lead: 'alpha', members: [{ agent: 'beta', name: 'b', model: 'old-model' }] });
  const res = await runTeam(root, {
    goal: 'Switch models', team, rounds: 0,
    onEvent: (e) => { if (e.type === 'start') updateRun(root, e.runId, (r) => { r.overrides = { b: { model: 'new-model', effort: '' } }; }); },
  });
  assert.equal(res.status, 'approved');
  assert.ok(calls().some((c) => c[0] === 'beta' && c[4] === 'new-model'), 'the task ran on the new model');
  assert.ok(!calls().some((c) => c[0] === 'beta' && c[4] === 'old-model'));
});
