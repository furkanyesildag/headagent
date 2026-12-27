import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { newManifest, saveBundle } from '../src/bundle.js';
import { grillPrompt, interpretAnswer, parseGrill, runBrief } from '../src/brief.js';
import { PARSERS } from '../src/models.js';
import { select, selectKey } from '../src/prompt.js';
import { askRound } from '../src/start.js';
import { normalizeTeam, runTeam } from '../src/team.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-agent.js', import.meta.url));

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'headagent-brief-'));
  const state = join(root, '.state');
  mkdirSync(state);
  process.env.FAKE_STATE = state;
  const agents = Object.fromEntries(['alpha', 'beta'].map((n) => [n, { command: [process.execPath, FAKE, n, '{prompt}'], output: 'json:result' }]));
  saveBundle(root, { manifest: { ...newManifest(['agents']), agents }, context: '#', rules: [] });
  return { root, state, manifest: { agents } };
}

/** A fake terminal: answers are fed line by line, output is collected. */
function io(lines) {
  const inp = new PassThrough();
  const out = new PassThrough();
  let text = '';
  out.on('data', (d) => { text += d; });
  let i = 0;
  const feed = () => { if (i < lines.length) setTimeout(() => { inp.write(`${lines[i++]}\n`); }, 5); };
  out.on('data', (d) => { if (/›|\? |: $/.test(String(d))) feed(); });
  return { inp, out, text: () => text, start: feed };
}

test('parseGrill: questions, a finished brief, or nothing', () => {
  const q = parseGrill('```json\n{"questions":[{"title":"Empty input","question":"What for \\"\\"?","options":["a","b"],"recommended":"a"}]}\n```');
  assert.equal(q.questions.length, 1);
  assert.deepEqual(q.questions[0], { id: 'q1', title: 'Empty input', question: 'What for ""?', options: ['a', 'b'], recommended: 'a' });
  assert.deepEqual(parseGrill('```json\n{"done":true,"brief":"## Brief\\n- [ ] x"}\n```'), { brief: '## Brief\n- [ ] x' });
  assert.equal(parseGrill('no json here'), null);
  const many = parseGrill(JSON.stringify({ questions: Array.from({ length: 9 }, (_, i) => ({ question: `q${i}` })) }));
  assert.equal(many.questions.length, 5, 'at most five per round');
});

test('interpretAnswer: Enter takes the recommendation, a number picks an option, ? leaves it to the lead', () => {
  const q = { options: ['empty string', 'throw'], recommended: 'empty string' };
  assert.equal(interpretAnswer(q, ''), 'empty string');
  assert.equal(interpretAnswer(q, 'evet'), 'empty string');
  assert.equal(interpretAnswer(q, '2'), 'throw');
  assert.match(interpretAnswer(q, '?'), /your call/);
  assert.equal(interpretAnswer(q, 'return null'), 'return null');
});

test('grillPrompt: facts are the lead\'s job, decisions the human\'s; the last round must finish', () => {
  const lead = normalizeTeam({ lead: 'alpha', members: ['beta'] });
  const p = grillPrompt({ goal: 'Add slugify', lead, round: 1, maxRounds: 3 });
  assert.match(p, /never ask the human for them/);
  assert.match(p, /round 1 of at most 3/);
  assert.match(grillPrompt({ goal: 'x', lead, round: 3, maxRounds: 3, history: [[{ title: 'A', question: 'B', answer: 'C', recommended: 'C' }]] }), /Answer: C \(your recommendation\)[\s\S]*the last one: do not ask anything more/);
});

test('runBrief + runTeam: the lead asks, the human answers, the brief reaches the plan and the report', async () => {
  const { root, state, manifest } = repo();
  const lead = normalizeTeam({ lead: 'alpha', members: ['beta'] });
  const asked = [];
  const b = await runBrief(root, { goal: 'Add slugify', lead, manifest, ask: async (qs) => { asked.push(...qs); return ['throw', '']; } });
  assert.equal(asked.length, 2);
  assert.match(b.brief, /Decisions: throw \| yes/);
  assert.equal(b.history.length, 1);
  assert.equal(b.usage.costUsd, 0.02);

  const res = await runTeam(root, { goal: 'Add slugify', team: lead, rounds: 0, brief: b.brief, briefQa: b.history, briefUsage: b.usage });
  assert.equal(res.status, 'approved');
  assert.ok(existsSync(join(state, 'saw-brief.log')), 'the plan prompt carried the brief');
  const report = readFileSync(res.report, 'utf8');
  assert.match(report, /## Brief\n\n## Brief\nDecisions: throw \| yes/);
  assert.match(report, /\*\*Empty input\*\* What should slugify return for an empty string\?\n {2}→ throw/);
});

test('runBrief: stopping early still ends with a brief', async () => {
  const { root, manifest } = repo();
  const lead = normalizeTeam({ lead: 'alpha', members: ['beta'] });
  const b = await runBrief(root, { goal: 'X', lead, manifest, ask: async () => null });
  assert.match(b.brief, /your call/);
});

test('askRound: reads one answer per question from the terminal', async () => {
  const t = io(['', '2', 'done']);
  const qs = [
    { title: 'A', question: 'First?', options: [], recommended: 'rec-a' },
    { title: 'B', question: 'Second?', options: ['x', 'y'], recommended: 'x' },
    { title: 'C', question: 'Third?', options: [], recommended: 'rec-c' },
  ];
  const p = askRound(qs, { round: 1, maxRounds: 3 }, { inp: t.inp, out: t.out });
  t.start();
  const answers = await p;
  assert.deepEqual(answers.slice(0, 2), ['rec-a', 'y']);
  assert.match(answers[2], /your call/);
  assert.match(t.text().replace(/\x1b\[[0-9;]*m/g, ''), /Q2 {2}B/);
});

test('select: arrow keys and space, and a numbered fallback without a TTY', async () => {
  let s = { index: 0, picked: new Set(), multi: true, count: 3 };
  s = selectKey(s, '\u001b[B');
  s = selectKey(s, ' ');
  s = selectKey(s, '\u001b[A');
  s = selectKey(s, '\u001b[A');
  assert.equal(s.index, 2, 'wraps around');
  s = selectKey(s, '\r');
  assert.ok(s.done);
  assert.deepEqual([...s.picked], [1]);
  assert.ok(selectKey(s, '\u0003').cancel);

  const t = io(['2']);
  const p = select('Pick', [{ label: 'a', value: 'A' }, { label: 'b', value: 'B' }], { inp: t.inp, out: t.out });
  t.start();
  assert.equal(await p, 'B');
});

test('model lists: Codex, Antigravity and OpenCode output parse into choices', () => {
  assert.deepEqual(PARSERS.codex(JSON.stringify({ models: [{ slug: 'gpt-x', visibility: 'list', description: 'fast' }, { slug: 'hidden', visibility: 'hide' }] })), [{ id: 'gpt-x', label: 'fast' }]);
  assert.deepEqual(PARSERS.antigravity('Fetching available models...\ngemini-4-low\tGemini 4 (Low)\n'), [{ id: 'gemini-4-low', label: 'Gemini 4 (Low)' }]);
  const oc = PARSERS.opencode('opencode/paid-model\nopencode/free-one-free\nollama/qwen:14b\n');
  assert.deepEqual(oc.map((m) => m.id), ['ollama/qwen:14b', 'opencode/free-one-free', 'opencode/paid-model']);
  assert.equal(PARSERS.codex('not json').length, 0);
});

test('runBrief: going back a round; the same answers bring the next round back without asking the lead again', async () => {
  const { root, state, manifest } = repo();
  const lead = normalizeTeam({ lead: 'alpha', members: ['beta'] });
  const leadCalls = () => (existsSync(join(state, 'calls.log')) ? readFileSync(join(state, 'calls.log'), 'utf8').split('\n').filter((l) => l.startsWith('alpha|')).length : 0);
  const seen = [];
  const script = [
    (qs, m) => { assert.equal(m.canGoBack, false); return ['throw', 'yes']; },
    (qs, m) => { assert.equal(qs[0].id, 'q3'); assert.equal(m.canGoBack, true); return { back: true }; },
    (qs, m) => { assert.equal(qs[0].id, 'q1'); assert.deepEqual(m.answers, ['throw', 'yes'], 'the earlier answers are filled in'); return ['throw', 'yes']; },
    (qs, m) => { assert.equal(qs[0].id, 'q3', 'the waiting round, as it was'); return ['80']; },
  ];
  const b = await runBrief(root, { goal: 'Add slugify FAKE_TWO_ROUNDS', lead, manifest, ask: async (qs, m) => { seen.push(m.round); return script[seen.length - 1](qs, m); } });
  assert.deepEqual(seen, [1, 2, 1, 2]);
  assert.match(b.brief, /Decisions: throw \| yes[^|]* \| 80/);
  assert.equal(leadCalls(), 3, 'round 1, round 2, the brief: going back cost no extra call');
});

test('runBrief: a changed earlier answer sends the lead the new answers', async () => {
  const { root, manifest } = repo();
  const lead = normalizeTeam({ lead: 'alpha', members: ['beta'] });
  let n = 0;
  const b = await runBrief(root, { goal: 'Add slugify FAKE_TWO_ROUNDS', lead, manifest, ask: async (qs) => {
    n++;
    if (n === 1) return ['throw', 'yes'];
    if (n === 2) return { back: true };
    if (n === 3) return ['empty string', 'no'];
    return [qs[0].recommended];
  } });
  assert.match(b.brief, /Decisions: empty string[^|]* \| no \| no cap/);
  assert.match(grillPrompt({ goal: 'g', lead, manifest, history: [], revised: true }), /went back and changed earlier answers/);
});

test('the interview starts from the idea, and the brief carries it to the team', () => {
  const p = grillPrompt({ goal: 'an app', lead: normalizeTeam({ lead: 'claude', members: ['claude'] }), manifest: {} });
  assert.match(p, /first round is about the idea/);
  assert.match(p, /two or three genuinely different concepts/);
  assert.match(p, /the idea: the concept, its feel/);
});
