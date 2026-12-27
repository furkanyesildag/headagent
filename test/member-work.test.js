// What a member's work rests on: its own session across tasks, a build that must pass in Xcode
// projects, and a plan that is not cut up for its own sake. A fake xcodebuild, never the real one.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { newManifest, saveBundle } from '../src/bundle.js';
import { readLog, readState, updateRun } from '../src/bus.js';
import { followUpRun, gateOutput, normalizeTeam, planPrompt, runTeam } from '../src/team.js';
import { readConversation } from '../src/conversation.js';
import { isBuildFailure, xcodeGate } from '../src/xcode.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-agent.js', import.meta.url));
const onMac = { skip: process.platform !== 'darwin' && 'Xcode is only on a Mac' };

function repo(extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'headagent-member-'));
  const state = join(root, '.state');
  mkdirSync(state);
  process.env.FAKE_STATE = state;
  const agents = Object.fromEntries(['alpha', 'beta', 'gamma', 'delta'].map((n) => [n, { command: [process.execPath, FAKE, n, '{prompt}'], resume: [process.execPath, FAKE, n, '--resume={session}', '{prompt}'], output: 'json:result' }]));
  saveBundle(root, { manifest: { ...newManifest(['agents']), agents, ...extra }, context: '#', rules: [] });
  const put = (f, v) => writeFileSync(join(state, f), JSON.stringify(v));
  const sessions = (who) => readFileSync(join(state, 'sessions.log'), 'utf8').trim().split('\n').map((l) => l.split('|')).filter((l) => l[0] === who);
  const prompts = (who) => readFileSync(join(state, 'prompts.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c.who === who).map((c) => c.prompt);
  return { root, put, sessions, prompts };
}
const team = (member = 'beta') => normalizeTeam({ lead: 'alpha', members: [member] });
const two = { tasks: [{ id: 't1', title: 'One', assignee: 'beta', mode: 'write' }, { id: 't2', title: 'Two', assignee: 'beta', mode: 'write', dependsOn: ['t1'] }] };

test('a member keeps one session across its tasks and the next follow-up', async () => {
  const { root, put, sessions } = repo();
  put('plan.json', two);
  const res = await runTeam(root, { goal: 'G', team: team(), rounds: 0 });
  assert.deepEqual(sessions('beta').map((s) => s[2]), ['new', 'resume']);
  await followUpRun(root, { runId: res.runId, feedback: 'more', rounds: 0 });
  const all = sessions('beta');
  assert.deepEqual(all.map((s) => s[2]), ['new', 'resume', 'resume', 'resume']);
  assert.equal(new Set(all.map((s) => s[1])).size, 1);
  assert.notEqual(all[0][1], sessions('lead')[0][1]);
});

test('a session that is gone starts fresh; a member that works side by side never shares one', async () => {
  const { root, put, sessions } = repo();
  put('plan.json', { tasks: [two.tasks[0]] });
  const res = await runTeam(root, { goal: 'G', team: team(), rounds: 0 });
  for (const broken of ['gone-1', 'dead-1']) {
    updateRun(root, res.runId, (r) => { r.nodes.beta.work.session = broken; });
    const again = await followUpRun(root, { runId: res.runId, feedback: 'more', rounds: 0 });
    assert.equal(again.tasks.at(-1).status, 'done', broken);
  }
  assert.deepEqual(sessions('beta').map((s) => s[2]), ['new', 'new', 'new']);

  const side = repo();
  side.put('plan.json', two);
  await runTeam(side.root, { goal: 'G', team: team({ agent: 'beta', parallel: 2 }), rounds: 0 });
  assert.deepEqual(side.sessions('beta').map((s) => s[2]), ['new', 'new']);
});

test('the lead orchestrates: every member of a team gets a job; one member gets the whole piece', () => {
  const plan = (members) => planPrompt({ goal: 'g', lead: normalizeTeam({ lead: 'claude', members }), manifest: {} });
  for (const members of [['claude:ui', 'claude:logic'], ['claude:ui', 'codex:logic']]) {
    assert.match(plan(members), /Give each member a different JOB/);
    assert.match(plan(members), /Fresh eyes[\s\S]*Finishing/);
    assert.match(plan(members), /Never cut one piece into screens or layers/);
  }
  assert.match(plan(['claude:ui', 'codex:logic']), /another vendor than the maker/);
  assert.doesNotMatch(plan(['claude:ui', 'claude:logic']), /different vendors/);
  assert.match(plan(['claude']), /You have one member/);
  assert.doesNotMatch(plan(['claude']), /different JOB/);
});

test('the team shares one memory: decisions reach members who do not depend on that task, the lead, later turns and other machines', async () => {
  const { root, put, prompts } = repo();
  put('plan.json', { tasks: [
    { id: 't1', title: 'Direction', assignee: 'beta', mode: 'read', prompt: 'FAKE_NOTE accent=#ff5500' },
    { id: 't2', title: 'Build', assignee: 'gamma', mode: 'write', dependsOn: ['t1'], prompt: 'FAKE_NOTE key=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' },
    { id: 't3', title: 'Docs', assignee: 'delta', mode: 'write', dependsOn: ['t2'] },
  ] });
  const { runId } = await runTeam(root, { goal: 'Make it "really" mine', team: normalizeTeam({ lead: 'alpha', members: ['beta', 'gamma', 'delta'] }), rounds: 0 });
  const [docs] = prompts('delta');
  assert.match(docs, /<request>\nMake it "really" mine\n<\/request>/, 'the human\'s own words');
  assert.match(docs, /beta \(T1\): accent=#ff5500/, 'though it only depends on t2');
  assert.doesNotMatch(docs, /abcdefghijklmnopqrstuvwxyz0123456789[^<]*<\/team-memory>/, 'secrets are redacted');
  assert.match(prompts('lead').at(-1), /<team-memory>[\s\S]*accent=#ff5500/);
  const rec = readState(root).runs[runId];
  assert.doesNotMatch(rec.tasks[0].result, /team-notes/);
  await followUpRun(root, { runId, feedback: 'now darker', rounds: 0 });
  assert.match(prompts('beta').at(-1), /<team-memory>[\s\S]*accent=#ff5500/);
  assert.match(prompts('beta').at(-1), /which is what the team works on now:\nnow darker/);
  const back = readConversation(root, runId);
  assert.deepEqual(back.teamNotes[0], { by: 'beta', task: 'T1', text: 'accent=#ff5500' });
});

test('a long brief reaches every member whole', async () => {
  const { root, put, prompts } = repo();
  put('plan.json', { tasks: [two.tasks[0]] });
  const brief = `# Brief\n${'detail '.repeat(3000)}\n## Acceptance\nthe very last line`;
  const { runId } = await runTeam(root, { goal: 'G', team: team(), rounds: 0, brief });
  assert.match(prompts('beta')[0], /the very last line/);
  assert.match(readState(root).runs[runId].brief, /the very last line/);
});

test('gate output: the compiler errors come first, page-long command lines are cut', () => {
  const out = gateOutput(['A.swift:3:5: error: no such member', ...Array(60).fill('note'), `swift-frontend ${'x'.repeat(9000)}`].join('\n'));
  assert.match(out, /^A\.swift:3:5: error: no such member/);
  assert.ok(out.length < 1500);
});

// A fake Xcode: exits with the code in <root>/xcode-exit (0 when there is none).
function withXcode(root) {
  const bin = mkdtempSync(join(tmpdir(), 'headagent-xcode-'));
  writeFileSync(join(bin, 'xcodebuild'), `#!/bin/sh\necho "$@" >> "${root}/xcode.log"\nif [ -f "${root}/xcode-exit" ]; then echo "V.swift:1:1: error: broken"; exit $(cat "${root}/xcode-exit"); fi\n`);
  chmodSync(join(bin, 'xcodebuild'), 0o755);
  return { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` };
}
function project(root, name = 'My App') {
  const p = join(root, `${name}.xcodeproj`);
  mkdirSync(join(p, 'xcshareddata', 'xcschemes'), { recursive: true });
  writeFileSync(join(p, 'project.pbxproj'), 'SDKROOT = iphoneos;\n');
  for (const s of ['Extra', name]) writeFileSync(join(p, 'xcshareddata', 'xcschemes', `${s}.xcscheme`), '');
}

test('xcodeGate: the build command for the project found, or nothing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'headagent-xc-'));
  const env = withXcode(root);
  assert.equal(await xcodeGate(root, { platform: 'darwin', env }), null, 'no project');
  project(root);
  const cmd = await xcodeGate(root, { platform: 'darwin', env });
  assert.match(cmd, /^xcodebuild -project 'My App\.xcodeproj' -scheme 'My App' -destination 'generic\/platform=iOS Simulator' /);
  assert.equal(await xcodeGate(root, { platform: 'linux', env }), null);
  assert.equal(await xcodeGate(root, { platform: 'darwin', env: { ...env, HEADAGENT_AUTO_GATES: '0' } }), null);
  assert.ok(isBuildFailure({ code: 65, output: 'error: x' }));
  assert.ok(!isBuildFailure({ code: 70, output: 'Unable to find a destination' }) && !isBuildFailure({ code: null, output: '' }));
});

test('an Xcode project must build after a writing task; a machine that cannot build fails nobody', onMac, async () => {
  const saved = process.env.PATH;
  const go = async (exit, extra) => {
    const r = repo(extra);
    project(r.root);
    if (exit) writeFileSync(join(r.root, 'xcode-exit'), String(exit));
    process.env.PATH = withXcode(r.root).PATH;
    r.put('plan.json', { tasks: [two.tasks[0]] });
    try { return { ...r, task: (await runTeam(r.root, { goal: 'G', team: team(), rounds: 0 })).tasks[0] }; } finally { process.env.PATH = saved; }
  };
  const good = await go(0);
  assert.deepEqual([good.task.status, good.task.gate], ['done', { ok: true, attempts: 1 }]);
  const broken = await go(65);
  assert.equal(broken.task.status, 'failed');
  assert.match(broken.task.result, /V\.swift:1:1: error: broken/);
  assert.equal(broken.sessions('beta').length, 2, 'it got one try to fix it');
  const machine = await go(70);
  assert.equal(machine.task.status, 'done');
  assert.match(machine.task.result, /NOT proven to build/);
  assert.ok(readLog(machine.root).some((m) => m.data?.gate === 'skip'));
  const off = await go(65, { gates: [] });
  assert.equal(off.task.status, 'done');
  assert.ok(!existsSync(join(off.root, 'xcode.log')));
  assert.equal(Object.values(readState(off.root).runs)[0].autoGates, false);
});
