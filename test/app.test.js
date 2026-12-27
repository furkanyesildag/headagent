import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { App, homeScreen, listRuns, renderMarkdown, sessionTitle } from '../src/app.js';
import { stripAnsi, theme } from '../src/theme.js';

// Never the real config of whoever runs the tests.
process.env.HEADAGENT_HOME = mkdtempSync(join(tmpdir(), 'headagent-app-home-'));

function fakeApp(cols = 120, rows = 30, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'headagent-app-'));
  const runs = join(root, '.headagent', 'runs');
  mkdirSync(join(runs, 'r1'), { recursive: true });
  const run = { id: 'r1', goal: 'Add a pad helper', status: 'approved', started: new Date(Date.now() - 60_000).toISOString(), ended: new Date().toISOString(), costUsd: 0.42,
    nodes: { lead: { name: 'lead', agent: 'claude', label: 'Claude Code · claude-fable-5-2', depth: 0 }, api: { name: 'api', agent: 'codex', label: 'Codex CLI', depth: 1 } }, tasks: [{ id: 'T1', status: 'done' }] };
  writeFileSync(join(runs, 'r1.timeline.jsonl'), JSON.stringify({ t: 1, seq: 1, run }) + '\n');
  writeFileSync(join(runs, 'r1-team.md'), '---\ngoal: x\n---\n# Team run\n\n| Task | Member |\n|---|---|\n| T1 pad | api |\n\n```\ncode\n```\n- a bullet\n');
  writeFileSync(join(runs, 'r1', 'T1.patch'), 'diff --git a/src/pad.js b/src/pad.js\n+export const pad = 1;\n');
  const calls = [];
  const commands = new Proxy({}, { get: (_, name) => async (args) => { calls.push([name, args]); } });
  const out = { columns: cols, rows, write() {}, on() {}, off() {} };
  const app = new App(root, { commands, version: '9.9.9', out, input: { isTTY: false }, ...extra });
  app.suspend = async (fn) => { await fn(); };
  app.push(homeScreen());
  const screen = () => stripAnsi(app.render());
  return { app, root, calls, screen, keys: (...ks) => ks.forEach((k) => app.onKey(k)) };
}

test('app: every screen fits the terminal, at several sizes', () => {
  for (const [c, r] of [[140, 40], [100, 30], [80, 24], [60, 18]]) {
    const { screen, keys } = fakeApp(c, r);
    const visit = (label) => {
      const lines = screen().split('\n');
      assert.equal(lines.length, r, `${label} at ${c}x${r}: fills the height`);
      for (const l of lines) assert.ok([...l].length <= c - 1, `${label} at ${c}x${r}: "${l}" is too wide`);
    };
    visit('home');
    keys('3'); visit('runs');
    keys('\r'); visit('conversation');
    for (const c of '/ch') keys(c);
    visit('conversation with command hints');
    keys('\u001b', '\u001b'); visit('run');
    keys('3'); visit('report');
    keys('\u001b', '4'); visit('changes');
    keys('\u001b', '\u001b', '\u001b', '4'); visit('agents');
    keys('\u001b', '5'); visit('quick');
    keys('\u001b', '6'); visit('sessions');
    keys('\u001b', '7'); visit('rules');
    keys('\u001b', '?'); visit('help');
  }
});

test('app: numbers jump, enter opens, esc goes back, q quits; actions call the commands', async () => {
  const { app, calls, screen, keys } = fakeApp();
  assert.match(screen(), /1 {2}Start a team run[\s\S]*9 {2}Try the demo/);
  keys('3');
  assert.match(screen(), /Home › Conversations/);
  assert.match(screen(), /APPROVED .*Add a pad helper/);
  keys('\r');
  // A run opens as its conversation: what the team did, then a chat with the lead.
  assert.match(screen(), /Home › Conversations › Add a pad helper › Conversation/);
  assert.match(screen(), /you the goal[\s\S]*Add a pad helper/);
  assert.match(screen(), /APPROVED +the goal · 1\/1 tasks done/);
  assert.match(screen(), /What was done/);
  assert.match(screen(), /Type what is next/);
  keys('q');
  assert.equal(app.done, false, 'q is typed into the message, it does not quit');
  keys('\u001b');
  assert.doesNotMatch(screen(), /▏?q\b.*what next/, 'esc clears what you typed first');
  keys('\u001b');
  assert.match(screen(), /Home › Conversations › Add a pad helper/);
  assert.match(screen(), /APPROVED/);
  assert.match(screen(), /2 {2}Continue the conversation/);
  assert.match(screen(), /3 {2}Talk to the team/);
  keys('5');
  assert.match(screen(), /\+export const pad = 1;/);
  keys('\u001b', '3');
  assert.match(screen(), /1 {2}lead +lead · claude/);
  assert.match(screen(), /2 {2}api +member · codex/);
  keys('\u001b', '4');
  assert.match(screen(), /Team run/);
  assert.doesNotMatch(screen(), /goal: x|```|\|---\|/, 'markdown is rendered, not shown raw');
  keys('\u001b', '\u001b', '\u001b');
  assert.match(screen(), /Home {2}/);
  keys('9');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls.at(-1), ['team', { _: [], demo: true }]);
  keys('1');
  assert.match(screen(), /Home › New team run/);
  assert.match(screen(), /What should the team do\?/);
  for (const c of 'Add x') keys(c);
  assert.match(screen(), /Add x/);
  keys('q');
  assert.ok(!app.done, 'q is text while typing the goal');
  keys('\u001b');
  assert.match(screen(), /Home {2}/);
  let quit = false;
  app.resolve = () => { quit = true; };
  keys('q');
  assert.ok(quit && app.done);
});

test('app: flash messages show even when the key hints are long', () => {
  const { app, screen } = fakeApp(80, 24);
  app.say('No recorded changes for this run, it was read-only or older than diffs.');
  assert.match(screen().split('\n').at(-1), /No recorded changes/);
});

test('app: runs come from the bus and from older timelines; markdown and session titles', () => {
  const { root } = fakeApp();
  assert.deepEqual(listRuns(root).map((r) => r.id), ['r1']);
  const md = renderMarkdown(theme(false), '---\na: 1\n---\n## Hi\n| A | B |\n|---|---|\n| 1 | 2 |\n- item', 60).map(stripAnsi);
  assert.deepEqual(md, ['Hi', 'A  B', '────', '1  2', '• item']);
  const f = join(root, 's.jsonl');
  writeFileSync(f, [JSON.stringify({ type: 'user', isMeta: true, message: { content: '<command>x</command>' } }), JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'Fix the login bug please' }] } })].join('\n'));
  assert.equal(sessionTitle(f), 'Fix the login bug please');
});

test('guide: help <topic> prints a page; <command> --help opens its page; ? in the app lists every page', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const bin = fileURLToPath(new URL('../bin/headagent.js', import.meta.url));
  const run = (...a) => spawnSync(process.execPath, [bin, ...a], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  const models = run('help', 'models');
  assert.equal(models.status, 0);
  assert.match(models.stdout, /Several models for one member/);
  assert.match(models.stdout, /press m on a member/);
  assert.match(run('team', '--help').stdout, /How a team run works/);
  assert.match(run('help').stdout, /headagent help <topic>[\s\S]*skills\s+Skills/);
  assert.equal(run('help', 'nope').status, 2);
  const { TOPICS } = await import('../src/guide.js');
  for (const t of TOPICS) assert.doesNotMatch(t.body, /\p{Extended_Pictographic}/u, `no emoji in ${t.id}`);
  const app = new App(mkdtempSync(join(tmpdir(), 'headagent-guide-')), { out: { columns: 130, rows: 34, write() {}, on() {}, off() {} }, input: { isTTY: false }, version: 't' });
  app.push(homeScreen());
  app.onKey('?');
  assert.match(stripAnsi(app.render()), /Guide[\s\S]*Getting started[\s\S]*Skills/);
  app.onKey('3'); // Models
  assert.match(stripAnsi(app.render()), /Several models for one member/);
});
