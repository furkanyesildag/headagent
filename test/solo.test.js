// One maker: one session from the human's own words, one look by a critic, one fix. Fake agents only.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { newManifest, saveBundle } from '../src/bundle.js';
import { readLog, readState, updateRun } from '../src/bus.js';
import { changeSize, isSmall } from '../src/solo.js';
import { converse, followUpRun, normalizeTeam, orgChart, resolveTeam, runTeam, teamDef } from '../src/team.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-agent.js', import.meta.url));
const BIG = 'FAKE_WRITE a.txt 1 FAKE_WRITE b.txt 2 FAKE_WRITE c.txt 3'; // three files: worth a look

function repo({ git = true, ...extra } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'headagent-solo-'));
  const state = mkdtempSync(join(tmpdir(), 'headagent-solo-state-'));
  process.env.FAKE_STATE = state;
  const agents = Object.fromEntries(['alpha', 'beta'].map((n) => [n, { command: [process.execPath, FAKE, n, '{prompt}'], resume: [process.execPath, FAKE, n, '--resume={session}', '{prompt}'], output: 'json:result' }]));
  saveBundle(root, { manifest: { ...newManifest(['agents']), agents, ...extra }, context: '#', rules: [] });
  if (git) {
    const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: root, stdio: 'ignore' });
    g('init'); g('add', '-A'); g('commit', '-m', 'x');
  }
  const calls = () => readFileSync(join(state, 'prompts.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { root, calls, critic: (v) => writeFileSync(join(state, 'critic'), v), who: () => calls().map((c) => c.who), bus: () => readLog(root).map((m) => m.text || '').join('\n') };
}
const solo = (extra = {}) => normalizeTeam({ solo: true, lead: 'alpha', auditor: 'beta', ...extra });

test('one maker: your words come first and unchanged, nothing is planned or split', async () => {
  const { root, calls } = repo();
  const goal = 'Make the app.\n\n- keep "this"  exactly';
  const res = await runTeam(root, { goal, team: solo({ auditor: undefined }) });
  assert.equal(res.status, 'done');
  assert.equal(calls().length, 1);
  assert.ok(calls()[0].prompt.startsWith(`${goal}\n\n<headagent-note>`));
  assert.match(res.review, /alpha did it/);
});

test('the critic finds something: one fix in the same session, and nobody looks again', async () => {
  const { root, calls, critic, who } = repo();
  critic('VERDICT: CHANGES\nSEEN: the home screen\n1. The empty list says nothing.');
  const res = await runTeam(root, { goal: `Build it ${BIG}`, team: solo() });
  assert.deepEqual(who(), ['maker', 'critic', 'maker']);
  const [first, look, fix] = calls();
  assert.equal(fix.session, first.session);
  assert.notEqual(look.session, first.session);
  assert.match(look.prompt, /<request>\nBuild it/);
  assert.match(fix.prompt, /The empty list says nothing/);
  assert.doesNotMatch(fix.prompt, /headagent-note/);
  assert.equal(res.status, 'done');
  const r = readState(root).runs[res.runId];
  assert.equal(r.audit.status, 'FIXED');
  assert.equal(r.tasks.length, 2);
});

test('the critic is happy: approved. It fails: the work stays', async () => {
  const ok = repo();
  assert.equal((await runTeam(ok.root, { goal: BIG, team: solo() })).status, 'approved');
  assert.deepEqual(ok.who(), ['maker', 'critic']);
  const bad = repo();
  bad.critic('fail');
  assert.equal((await runTeam(bad.root, { goal: BIG, team: solo() })).status, 'done');
  assert.ok(existsSync(join(bad.root, 'a.txt')));
});

test('a small change, no change, or a spent budget costs no second look; without git only the first turn gets one', async () => {
  const small = repo();
  await runTeam(small.root, { goal: 'FAKE_WRITE a.txt 1', team: solo() });
  assert.deepEqual(small.who(), ['maker']);
  assert.match(small.bus(), /critic did not need to look: a small change \(1 line/);
  const res = await runTeam(small.root, { goal: 'Why is it so?', team: solo() });
  assert.deepEqual(small.who(), ['maker', 'maker']);
  assert.match(small.bus(), /no files changed/);
  assert.equal(res.status, 'done');
  const broke = repo();
  await runTeam(broke.root, { goal: BIG, team: solo(), budget: 0.005 });
  assert.deepEqual(broke.who(), ['maker']);
  const plain = repo({ git: false });
  const run = await runTeam(plain.root, { goal: BIG, team: solo() });
  await followUpRun(plain.root, { runId: run.runId, feedback: 'and why?' });
  assert.deepEqual(plain.who(), ['maker', 'critic', 'maker']);
});

test('the conversation goes on in the same session with just your words; a lost session starts from what happened', async () => {
  const { root, calls } = repo();
  const { runId } = await runTeam(root, { goal: 'First', team: solo() });
  const c = await converse(root, { runId, text: 'Make it blue' });
  assert.equal(c.reply, null);
  assert.equal(calls()[1].session, calls()[0].session);
  assert.equal(calls()[1].prompt.trim(), 'Make it blue');
  updateRun(root, runId, (r) => { r.leadSession = 'gone-1'; });
  const again = await followUpRun(root, { runId, feedback: 'Make it green' });
  assert.equal(again.status, 'done');
  const last = calls().at(-1);
  assert.match(last.prompt, /<conversation-so-far>[\s\S]*First[\s\S]*<\/conversation-so-far>\n\nMake it green/);
  assert.equal(readState(root).runs[runId].leadSession, last.session);
});

test('gates hold for one maker too: it gets the failure back, and work that still fails is failed', async () => {
  const { root, who } = repo({ gates: [`"${process.execPath}" -e "process.exit(1)"`] });
  const res = await runTeam(root, { goal: BIG, team: solo() });
  assert.equal(res.status, 'failed');
  assert.ok(who().length > 1 && who().every((w) => w === 'maker'), 'no look at work that does not pass');
});

test('add someone and it is a team; take them off and it is one maker again', () => {
  const def = teamDef(solo());
  assert.equal(def.solo, true);
  assert.match(orgChart(normalizeTeam(def)), /does the whole job itself/);
  def.members.push({ agent: 'beta' });
  const team = normalizeTeam(def);
  assert.ok(!team.solo);
  assert.equal(team.name, 'maker', 'the same name, so its session goes on');
  assert.equal(team.auditor.role, 'independent auditor');
  assert.throws(() => normalizeTeam({ lead: 'alpha', members: [] }), /at least one member/);
  assert.throws(() => normalizeTeam({ solo: true, lead: 'screen' }), /cannot do a whole job/);
  const back = normalizeTeam({ ...teamDef(team), solo: true, members: [] });
  assert.ok(back.solo);
});

test('the default critic; --audit none turns it off', () => {
  const { root } = repo();
  const t = resolveTeam(root, { solo: true, lead: 'claude@opus' });
  assert.equal(`${t.auditor.agent}@${t.auditor.model}`, 'claude@sonnet');
  assert.equal(resolveTeam(root, { solo: true, lead: 'claude@opus', audit: 'none' }).auditor, undefined);
  assert.equal(resolveTeam(root, { solo: true, lead: 'alpha', audit: 'beta' }).auditor.agent, 'beta');
});

test('change size: headagent\'s own files do not count, an image does', () => {
  const patch = 'diff --git a/.headagent/x b/.headagent/x\n--- a/x\n+++ b/x\n+a\n+b\ndiff --git a/s.js b/s.js\n--- a/s.js\n+++ b/s.js\n-a\n+b\n';
  assert.deepEqual(changeSize({ files: ['.headagent/x', 's.js'], patch }), { files: 1, lines: 2 });
  assert.ok(!isSmall(changeSize({ files: ['i.png'], patch: 'diff --git a/i.png b/i.png\nGIT binary patch\n' })));
});
