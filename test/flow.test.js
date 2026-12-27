import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { App, homeScreen } from '../src/app.js';
import { newManifest, saveBundle } from '../src/bundle.js';
import { editText, fieldLines, interviewScreen, lookScreen, newRunScreen, quickTaskScreen, settingsScreen, skillsScreen } from '../src/flow.js';
import { normalizeTeam } from '../src/team.js';
import { stripAnsi, theme } from '../src/theme.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-agent.js', import.meta.url));
const until = async (fn, ms = 5000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 25)); } };

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'headagent-flow-'));
  const state = join(root, '.state');
  mkdirSync(state);
  process.env.FAKE_STATE = state;
  process.env.HEADAGENT_HOME = mkdtempSync(join(tmpdir(), 'headagent-flow-home-'));
  const agents = Object.fromEntries(['alpha', 'beta'].map((n) => [n, { command: [process.execPath, FAKE, n, '{prompt}'], resume: [process.execPath, FAKE, n, '--resume={session}', '{prompt}'], output: 'json:result' }]));
  saveBundle(root, { manifest: { ...newManifest(['agents']), agents }, context: '#', rules: [] });
  const out = { columns: 130, rows: 30, write() {}, on() {}, off() {} };
  const app = new App(root, { out, input: { isTTY: false }, version: 't' });
  app.suspend = async (fn) => { await fn?.(); };
  app.data.agents = () => [{ id: 'alpha', label: 'Alpha', bin: 'node', installed: true }, { id: 'beta', label: 'Beta', bin: 'node', installed: true }];
  app.push(homeScreen());
  const keys = (...ks) => ks.forEach((k) => app.onKey(k));
  const type = (s) => [...s].forEach((c) => app.onKey(c));
  const screen = () => stripAnsi(app.render());
  return { root, app, keys, type, screen };
}

test('editText: typing, cursor moves, delete, paste with newlines, submit and cancel', () => {
  let f = { value: '', cursor: 0 };
  for (const c of 'helo') f = editText(f, c).f;
  f = editText(f, '\u001b[D').f;
  f = editText(f, 'l').f;
  assert.deepEqual({ value: f.value, cursor: f.cursor }, { value: 'hello', cursor: 4 });
  f = editText(f, '\u001b[F').f;
  f = editText(f, ' wor\nld').f;
  assert.equal(f.value, 'hello wor ld', 'a pasted newline becomes a space and does not submit');
  f = editText(f, '\u0017').f;
  assert.equal(f.value, 'hello wor ');
  f = editText(f, '\u0015').f;
  assert.equal(f.value, '');
  assert.ok(editText(f, '\r').submit);
  assert.ok(editText(f, '\u001b').cancel);
  const lines = fieldLines(theme(false), { value: 'x'.repeat(25), cursor: 25 }, 10);
  assert.equal(lines.length, 3);
  for (const l of lines) assert.ok([...stripAnsi(l)].length <= 10);
});

test('run form: one maker is the default; it starts at once, with no questions and no plan', async () => {
  const { app, keys, type, screen } = setup();
  app.push(newRunScreen(app));
  type('Add slugify');
  keys('\r');
  await until(() => /‹ /.test(screen()));
  assert.match(screen(), /Who does it\?/);
  keys('\r');
  assert.match(screen(), /Any helpers\?/);
  assert.match(screen(), /none: one maker/);
  keys('\r');
  assert.match(screen(), /A second look at the end\?/);
  keys('\r');
  assert.match(screen(), /It asks me first/);
  assert.doesNotMatch(screen(), /plan/i);
  keys('\r');
  assert.match(screen(), /★ maker.*does the whole job itself/);
  assert.match(screen(), /◎ critic/);
  assert.match(screen(), /questions first no/);
  for (const l of app.render().split('\n')) assert.ok([...stripAnsi(l)].length <= 129);
});

test('run form: saving with helpers keeps the team for next time', async () => {
  const { app, keys, type, screen } = setup();
  const { loadConfig } = await import('../src/config.js');
  app.push(newRunScreen(app));
  type('Do it');
  keys('\r', '3', ' ', '6', 's');
  assert.equal(loadConfig().team, true);
  app.pop();
  app.push(newRunScreen(app));
  type('Do it');
  keys('\r', '3');
  assert.match(screen(), /1 member /);
  keys(' ', '6', 's');
  assert.equal(loadConfig().team, false);
});

test('new team run form: six steps with a live org chart; enter on review starts the interview', async () => {
  const { app, keys, type, screen } = setup();
  app.top.onKey?.('x', app); // home ignores it
  app.push(newRunScreen(app));
  assert.match(screen(), /What do you want done\?/);
  keys('\r');
  assert.match(screen(), /Type a goal first/, 'cannot leave step 1 empty');
  type('Add slugify');
  keys('\r');
  await until(() => /‹ /.test(screen()));
  keys('\r', ' ');
  assert.match(screen(), /Who is on the team\?/);
  assert.match(screen(), /1 member /);
  keys('\u001b[B', ' ');
  assert.match(screen(), /2 members/);
  keys('e'); type('tests'); keys('\r');
  assert.match(screen(), /· tests/);
  keys('\r');
  assert.match(screen(), /An auditor\?/);
  keys('\u001b[A');
  keys('\r');
  assert.match(screen(), /How should they work\?/);
  keys('\r');
  assert.match(screen(), /Press enter to start/);
  assert.match(screen(), /★ lead {2}alpha/);
  assert.doesNotMatch(screen(), /◎ auditor/, 'no auditor was picked');
  keys('3');
  assert.match(screen(), /Who is on the team\?/, 'number keys jump between steps');
  keys('6', '\r');
  assert.match(screen(), /The lead (is getting ready|asks)/);
  for (const l of app.render().split('\n')) assert.ok([...stripAnsi(l)].length <= 129);
});

test('new team run form: m gives a member several models; the team carries them and saving remembers them', async () => {
  const { app, keys, type, screen } = setup();
  const { loadConfig } = await import('../src/config.js');
  // Claude Code's models are a known list, so nothing is spawned to ask for them.
  app.data.agents = () => [{ id: 'claude', label: 'Claude Code', installed: true }, { id: 'alpha', label: 'Alpha', installed: true }];
  app.push(newRunScreen(app));
  type('Do it');
  keys('\r', '\r'); // goal → lead → team
  await until(() => !/models…/.test(screen()));
  keys('m');
  assert.match(screen(), /Pick the models Claude Code may use/);
  // Claude Code's aliases come first (each always the newest of its family), then the full names.
  assert.match(screen(), /☑ opus\s+default\s+the newest Opus/);
  assert.match(screen(), /☐ claude-opus-5-6/);
  keys('\u001b[B', '\u001b[B', ' ');
  assert.match(screen(), /☑ sonnet\s+#2/);
  assert.match(screen(), /2 models: the lead routes each task/);
  keys('d'); // sonnet becomes the default
  assert.match(screen(), /☑ sonnet\s+default/);
  keys('\r');
  assert.match(screen(), /sonnet \+1/);
  keys('6');
  assert.match(screen(), /claude: sonnet \(default\) · opus/, "the review shows both");
  keys('s');
  assert.deepEqual(loadConfig().models.claude, ['sonnet', 'opus']);
});

test('interview: the lead\'s questions as cards, answers by arrow and enter, then the brief', async () => {
  const { app, keys, screen } = setup();
  app.push(interviewScreen(app, { goal: 'Add slugify', team: normalizeTeam({ lead: 'alpha', members: ['beta'] }), worktrees: false, after: 'none' }));
  await until(() => /ROUND 1\/3/.test(screen()));
  assert.match(screen(), /Empty input/);
  assert.match(screen(), /❯ 1 {2}empty string {2}★ recommended/);
  keys('\u001b[B', '\r');
  assert.match(screen(), /question 2 of 2/);
  keys('\r');
  await until(() => /The brief/.test(screen()));
  assert.match(screen(), /Decisions: throw \| yes/);
  assert.match(screen(), /enter accept and start the team/);
});

test('quick task: pick an agent, type, run; the answer shows when it is done', async () => {
  const { app, type, keys, screen } = setup();
  app.push(quickTaskScreen(app));
  assert.match(screen(), /Ask one agent/);
  type('Say hi');
  keys('\r');
  await until(() => /✓ answered/.test(screen()));
  assert.match(screen(), /alpha did it/);
});

test('settings: toggling a default agent saves it', async () => {
  const { app, keys, screen } = setup();
  app.push(settingsScreen(app));
  assert.match(screen(), /Agents headagent uses by default/);
  assert.match(screen(), /Look +Graphite · thin, rounded lines/);
  keys('\u001b[B', '\u001b[B', ' ');
  const { loadConfig } = await import('../src/config.js');
  assert.ok(Array.isArray(loadConfig().agents));
  assert.match(screen(), /default agents saved/);
});

test('look: moving through themes changes the whole app; enter saves it, esc puts the old one back', async () => {
  const { app, keys, screen } = setup();
  const { currentLook, applyLook, THEMES } = await import('../src/theme.js');
  const { loadConfig } = await import('../src/config.js');
  applyLook({});
  app.push(lookScreen(app));
  assert.match(screen(), /Color theme/);
  assert.match(screen(), /◉ 1 Graphite/);
  keys('\u001b[B');
  assert.equal(currentLook().theme, 'ember', 'the app uses it while you look');
  keys('\t', '3');
  assert.equal(currentLook().lines, 'heavy');
  assert.match(screen(), /┏━/, 'thick lines on screen');
  keys('\u001b');
  assert.deepEqual(currentLook(), { theme: 'graphite', lines: 'round' }, 'esc puts it back');
  app.push(lookScreen(app));
  keys('3', '\r');
  assert.equal(loadConfig().look.theme, Object.keys(THEMES)[2]);
  applyLook({});
});

test('skills: the library and yours are listed; space turns one on here, writes it where agents look, off removes it', async () => {
  const { root, app, keys, screen } = setup();
  const { existsSync, readFileSync } = await import('node:fs');
  app.data.agents = () => [{ id: 'claude', label: 'Claude Code', installed: true }, { id: 'alpha', label: 'Alpha', installed: true }];
  app.push(skillsScreen(app));
  assert.match(screen(), /headagent's library/);
  assert.match(screen(), /code-review/);
  keys(' ');
  assert.match(screen(), /On in this project/);
  assert.match(screen(), /Who uses/, 'turning one on asks which agents use it');
  keys('\r'); // every agent
  const name = readFileSync(join(root, '.headagent', 'skills', readdirSync(join(root, '.headagent', 'skills')).find((d) => !d.startsWith('.')), 'SKILL.md'), 'utf8').match(/name: (.+)/)[1];
  assert.ok(existsSync(join(root, '.claude', 'skills', name, 'SKILL.md')));
  assert.ok(existsSync(join(root, '.agents', 'skills', name, 'SKILL.md')));
  assert.match(readFileSync(join(root, 'AGENTS.md'), 'utf8'), new RegExp(`## Skills[\\s\\S]*\\*\\*${name}\\*\\*`), 'listed in the agent files');
  // Just Claude Code: the .agents copy goes, the agent files say so, other agents' members don't see it.
  keys('f', '\u001b[B', ' ', '\r');
  assert.ok(existsSync(join(root, '.claude', 'skills', name, 'SKILL.md')));
  assert.ok(!existsSync(join(root, '.agents', 'skills', name)), 'only where Claude Code looks');
  assert.match(readFileSync(join(root, 'AGENTS.md'), 'utf8'), new RegExp(`\\*\\*${name}\\*\\*.*\\.claude/skills.*for claude only`));
  const { skillsIndex } = await import('../src/skills.js');
  assert.match(skillsIndex(root, 'claude'), new RegExp(name));
  assert.equal(skillsIndex(root, 'alpha'), '');
  assert.match(screen(), /for Claude Code/);
  keys('f', '\u001b'); // back to every agent
  assert.ok(existsSync(join(root, '.agents', 'skills', name, 'SKILL.md')));
  keys(' ');
  assert.ok(!existsSync(join(root, '.claude', 'skills', name)), 'turned off: the copy headagent wrote is gone');
  assert.ok(!existsSync(join(root, '.headagent', 'skills', name)));
});

test('a run from the app opens as a conversation: what was done, the lead answers or takes work to the team, / commands ship it', async () => {
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const { ensureIgnored } = await import('../src/bundle.js');
  const { startRun } = await import('../src/flow.js');
  const { root, app, keys, type, screen } = setup();
  const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' });
  ensureIgnored(root);
  writeFileSync(join(root, '.gitignore'), '.state/\n');
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false'); git('config', 'commit.gpgsign', 'false');
  git('config', 'user.name', 'Flow Tester'); git('config', 'user.email', 'flow@test.local');
  git('add', '-A'); git('commit', '-qm', 'init');
  writeFileSync(join(process.env.FAKE_STATE, 'plan.json'), JSON.stringify({ tasks: [{ id: 'a', title: 'Write it', assignee: 'beta', mode: 'write', prompt: 'FAKE_WRITE greet.js hello' }] }));
  app.suspend = async () => {}; // no live dashboard in a test
  startRun(app, { goal: 'Add greet', team: normalizeTeam({ lead: 'alpha', members: ['beta'] }), worktrees: false, after: 'ask' });
  // The run opens as its conversation, with the run's menu behind it.
  assert.match(screen(), /Add greet › Conversation/);
  await until(() => /APPROVED +the goal · 1\/1 tasks done/.test(screen()), 15000);
  // When it is done you see what was done, by whom, what changed, and the lead's review.
  assert.match(screen(), /What was done[\s\S]*✓ T1 Write it beta/);
  assert.match(screen(), /Changed 1 file greet\.js/);
  assert.match(screen(), /The lead's review/);
  // A question: the lead just answers, in its own session.
  type('Why greet?');
  keys('\r');
  await until(() => /alpha replies to: Why greet\? \(in fake-alpha-/.test(screen()));
  assert.doesNotMatch(screen(), /follow-up 1/, 'no team work for a question');
  // Work: the lead says what it will have the team do, and the team does it right here.
  type('FAKE_TEAM say it in Turkish too');
  keys('\r');
  await until(() => /APPROVED +follow-up 1 · 1\/1 tasks done/.test(screen()), 15000);
  assert.match(screen(), /alpha will have the team do it\.[\s\S]*The lead took it to the team\.[\s\S]*✓ T2 Write it beta/);
  // Slash commands: the menu is a / away, and so is shipping.
  type('/');
  assert.match(screen(), /\/changes +what the team changed/);
  type('team');
  keys('\r');
  assert.match(screen(), /Talk to the team/);
  assert.match(screen(), /2 {2}beta member · beta/);
  // Talk to a member: it continues the session it worked in.
  keys('2');
  assert.match(screen(), /Talking to beta/);
  type('Why?');
  keys('\r');
  await until(() => /beta replies to: Why\? \(in fake-beta-/.test(screen()));
  keys('\u001b', '\u001b');
  assert.match(screen(), /Conversation with lead alpha/);
  type('/ship');
  keys('\r');
  await until(() => /Shipped/.test(screen()));
  assert.match(screen(), /Committed 1 file\(s\) and the conversation notes to headagent\/add-greet/);
  assert.equal(git('branch', '--show-current').trim(), 'headagent/add-greet');
  assert.equal(git('status', '--porcelain').trim(), '');
});

test('skills from a folder: nested SKILL.md folders are found; on in a project, the lead\'s plan prompt lists them', async () => {
  const { writeFileSync, mkdirSync: mk } = await import('node:fs');
  const { skillsFrom, enableSkill, skillsIndex } = await import('../src/skills.js');
  const { planPrompt } = await import('../src/team.js');
  const { root } = setup();
  const lib = mkdtempSync(join(tmpdir(), 'headagent-skilllib-'));
  mk(join(lib, 'pack', 'api-style'), { recursive: true });
  writeFileSync(join(lib, 'pack', 'api-style', 'SKILL.md'), '---\nname: api-style\ndescription: How we name REST endpoints. Use when adding an endpoint.\n---\n\n# API style\n\nPlural nouns.\n');
  mk(join(lib, 'not-a-skill'));
  const { skills, cleanup } = skillsFrom(lib);
  assert.deepEqual(skills.map((s) => s.name), ['api-style']);
  enableSkill(root, skills[0]);
  cleanup();
  assert.match(skillsIndex(root), /\*\*api-style\*\*: How we name REST endpoints/);
  const prompt = planPrompt({ goal: 'g', lead: normalizeTeam({ lead: 'alpha', members: ['beta'] }), manifest: {}, skills: skillsIndex(root) });
  assert.match(prompt, /name in its prompt each skill that fits/);
  assert.match(prompt, /api-style/);
  assert.throws(() => skillsFrom('/no/such/place'), /doesn't look like a git URL/);
});

test('the conversation keeps going when you leave it: the lead\'s answer survives esc, quitting asks first, the form\'s commit choice still ships', async () => {
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const { ensureIgnored } = await import('../src/bundle.js');
  const { startRun } = await import('../src/flow.js');
  const { root, app, keys, type, screen } = setup();
  const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' });
  ensureIgnored(root);
  writeFileSync(join(root, '.gitignore'), '.state/\n');
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false'); git('config', 'commit.gpgsign', 'false');
  git('config', 'user.name', 'Flow Tester'); git('config', 'user.email', 'flow@test.local');
  git('add', '-A'); git('commit', '-qm', 'init');
  writeFileSync(join(process.env.FAKE_STATE, 'plan.json'), JSON.stringify({ tasks: [{ id: 'a', title: 'Write it', assignee: 'beta', mode: 'write', prompt: 'FAKE_WRITE greet.js hello' }] }));
  app.suspend = async () => {};
  // "When it is done: commit to a branch" from the form ships as soon as the run is approved.
  startRun(app, { goal: 'Add greet', team: normalizeTeam({ lead: 'alpha', members: ['beta'] }), worktrees: false, after: 'branch' });
  await until(() => /Shipped/.test(screen()), 15000);
  assert.equal(git('branch', '--show-current').trim(), 'headagent/add-greet');
  keys('\u001b');
  await until(() => /Committed to headagent\/add-greet/.test(screen()));
  // Ask something slow, leave the conversation, come back: it still knows the lead is answering.
  type('FAKE_SLOW 1500 Why greet?');
  keys('\r');
  assert.match(screen(), /lead is answering/);
  keys('\u001b');
  assert.match(screen(), /2 {2}The conversation/, 'the menu knows the lead is busy');
  keys('2');
  assert.match(screen(), /lead is answering/);
  // Quitting while the lead works asks first; the second press would quit.
  keys('\u0003');
  assert.equal(app.done, false);
  assert.match(screen(), /A team is working in this window: quitting stops it/);
  await until(() => /alpha replies to: FAKE_SLOW 1500 Why greet\?/.test(screen()), 10000);
  keys('\u0003');
  assert.equal(app.done, true, 'nothing works any more: quits at once');
});

test('editText: ctrl+z undoes a word at a time, ctrl+y redoes; ↑↓ move a line in wrapped text', () => {
  let f = { value: '', cursor: 0 };
  for (const c of 'hello world') f = editText(f, c).f;
  f = editText(f, '\u001a').f;
  assert.equal(f.value, 'hello ', 'the last word goes in one step');
  f = editText(f, '\u001a').f;
  assert.equal(f.value, 'hello');
  f = editText(f, '\u0019').f;
  assert.equal(f.value, 'hello ');
  f = editText(f, '\u0015').f;
  assert.equal(f.value, '');
  f = editText(f, '\u001a').f;
  assert.equal(f.value, 'hello ', 'ctrl+u can be undone too');
  let g = { value: 'abcdefghijklmnopqrstuvwxy', cursor: 25 };
  g = editText(g, '\u001b[A', { width: 10 }).f;
  assert.equal(g.cursor, 15);
  g = editText(g, '\u001b[A', { width: 10 }).f;
  g = editText(g, '\u001b[A', { width: 10 }).f;
  assert.equal(g.cursor, 0, 'up from the first line goes to the start');
  g = editText(g, '\u001b[B', { width: 10 }).f;
  assert.equal(g.cursor, 10);
  assert.equal(editText({ value: 'ab', cursor: 1 }, '\u001b[A').f.cursor, 1, 'without a width ↑ does nothing');
});

test('app: keys that arrive together are all handled; a paste with a line break does not submit', () => {
  const { app, keys, screen } = setup();
  app.push(newRunScreen(app));
  app.onKey('Add a\r\nthing');
  assert.match(screen(), /Add a thing/);
  assert.match(screen(), /What do you want done\?/, 'still on the goal');
  app.onKey('\u007f\u007f\u007f\u007f\u007f\u007f');
  assert.doesNotMatch(screen(), /Add a thing/, 'held backspace deletes every time');
  assert.match(screen(), /Add a/);
  keys('\r'); // → lead
  app.onKey('\t\t'); // two steps at once
  assert.match(screen(), /A second look at the end\?/);
  app.onKey('\u001b[B\u001b[B'); // a held arrow: both count (from "another vendor" past Alpha to Beta)
  assert.match(screen(), /◉ Beta/);
});

test('new team run form: t sets how hard the lead thinks, + types a model and keeps it, p lets a member take tasks side by side', async () => {
  const { app, keys, type, screen } = setup();
  const { loadConfig } = await import('../src/config.js');
  app.data.agents = () => [{ id: 'claude', label: 'Claude Code', installed: true }, { id: 'alpha', label: 'Alpha', installed: true }];
  app.push(newRunScreen(app));
  type('Do it');
  keys('\r'); // → lead
  await until(() => !/models…/.test(screen()));
  keys('t', 't', 't');
  assert.match(screen(), /opus › · high/);
  keys('+');
  assert.match(screen(), /a model for Claude Code/);
  type('claude-opus-6-0');
  keys('\r');
  assert.match(screen(), /claude-opus-6-0 › · high/);
  assert.deepEqual(loadConfig().customModels.claude, ['claude-opus-6-0']);
  keys('\r'); // → team
  keys('\u001b[B', 'p', 't');
  assert.match(screen(), /Alpha has no thinking setting/);
  assert.match(screen(), /×2/);
  keys('6');
  assert.match(screen(), /alpha.*up to 2 tasks at once/i);
  assert.match(screen(), /claude-opus-6-0 · high effort/);
});

test('interview: going back a question keeps your answer; the first question needs esc twice to leave', async () => {
  const { app, keys, screen } = setup();
  app.push(interviewScreen(app, { goal: 'Add slugify', team: normalizeTeam({ lead: 'alpha', members: ['beta'] }), worktrees: false, after: 'none' }));
  await until(() => /ROUND 1\/3/.test(screen()));
  keys('\u001b[B', '\r'); // q1: throw
  assert.match(screen(), /question 2 of 2/);
  keys('\u001b[D'); // ← back
  assert.match(screen(), /question 1 of 2/);
  assert.match(screen(), /❯ 2 {2}throw/, 'on the answer given before');
  keys('\u001b');
  assert.match(screen(), /esc again leaves the questions/);
  assert.match(screen(), /The lead asks/, 'one esc does not throw the answers away');
});

test('interview: a long answer wraps under its number instead of being cut off', async () => {
  const { app, screen } = setup();
  const sc = interviewScreen(app, { goal: 'X', team: normalizeTeam({ lead: 'alpha', members: ['beta'] }), worktrees: false, after: 'none' });
  app.push(sc);
  await until(() => /ROUND 1\/3/.test(screen()));
  const { choiceFor } = await import('../src/flow.js');
  const q = { title: 'T', question: 'Q', options: ['a'.repeat(30), 'b'], recommended: 'b' };
  assert.equal(choiceFor(q).choice, 1, 'the recommendation by default');
  assert.equal(choiceFor(q, 'my own words').custom.value, 'my own words', 'a typed answer comes back in its box');
});

test('home: back to the run the team works on, and an agent\'s question answered from the conversation', async () => {
  const { updateRun, readState: state } = await import('../src/bus.js');
  const { normalizeTeam: norm, teamNodes } = await import('../src/team.js');
  const { root, app, keys, type, screen } = setup();
  const team = norm({ lead: 'alpha', members: ['beta'] });
  updateRun(root, 'live1', (r) => Object.assign(r, {
    kind: 'team', goal: 'Check the site in Safari', status: 'running', started: new Date().toISOString(), ended: null, team, ...teamNodes(team, {}),
    owner: { pid: process.pid, host: hostname(), at: new Date().toISOString() }, access: 'ask', tasks: [],
    asks: [{ id: 'A1', node: 'beta', task: 'T1', tool: 'Bash', title: 'run a command', detail: 'open -a Safari https://example.test', why: '', keys: ['Bash:open -a'], status: 'pending', at: new Date().toISOString() }],
  }));
  app.data.runs.reset?.();
  assert.match(screen(), /c {2}Back to: Check the site in Safari +⚠ asks you/);
  keys('c');
  assert.match(screen(), /⚠ Waiting for you[\s\S]*beta wants to run a command \(T1\)[\s\S]*open -a Safari/);
  type('/allow'); keys('\r');
  assert.equal(state(root).runs.live1.asks[0].status, 'allowed');
  keys('\u001b');
  assert.match(screen(), /1 {2}Watch the team/, 'esc: the run\'s menu behind the conversation');
});

test('team screen: someone added is named at once and the cursor is on them, so x takes them off again', async () => {
  const { updateRun, readState: state } = await import('../src/bus.js');
  const { teamNodes } = await import('../src/team.js');
  const { openConversation } = await import('../src/flow.js');
  const { root, app, keys, type, screen } = setup();
  const team = normalizeTeam({ lead: 'alpha', members: ['beta'] });
  updateRun(root, 'r9', (r) => Object.assign(r, { kind: 'team', goal: 'g', status: 'approved', started: new Date().toISOString(), ended: new Date().toISOString(), team, ...teamNodes(team, {}), tasks: [] }));
  openConversation(app, { runId: 'r9' });
  type('/models'); keys('\r');
  keys('\u001b[B', '\u001b[B', '\r'); // past beta, onto "+ Alpha"
  const name = state(root).runs.r9.team.members.length === 1 ? (screen().match(/· (alpha\S*)/) || [])[1] : null;
  assert.ok(name, 'the new member shows with its name');
  keys('x');
  assert.match(screen(), new RegExp(`${name} leaves the team`));
  keys('\u001b');
  assert.deepEqual(state(root).runs.r9.team.members.map((m) => m.name), ['beta']);
});
