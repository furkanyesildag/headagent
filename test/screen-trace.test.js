import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bench, createTrace, listTraces, pruneTraces, readTrace, renderBench, renderReplay, stats, stepRows, traceDir } from '../src/screen/trace.js';
import { fakeDriver } from '../src/screen/drivers.js';
import { look } from '../src/screen/agent.js';
import { TIERS } from '../src/screen/png.js';

const home = () => ({ HEADAGENT_HOME: mkdtempSync(join(tmpdir(), 'headagent-trace-test-')) });
const lines = (file) => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

test('trace: traceDir follows HEADAGENT_HOME, then XDG_STATE_HOME', () => {
  assert.equal(traceDir({ HEADAGENT_HOME: '/h' }), join('/h', '.local', 'state', 'headagent', 'screen-runs'));
  assert.equal(traceDir({ XDG_STATE_HOME: '/s' }), join('/s', 'headagent', 'screen-runs'));
  assert.match(traceDir({}), /\.local[\\/]state[\\/]headagent[\\/]screen-runs$/);
});

test('trace: create, mark, span and close write JSONL with steps, redaction and no images', async () => {
  const env = home();
  const tr = createTrace({ env, task: 'log in with OPENAI_API_KEY=sk-proj-abcdefghijklmnop1234 please', meta: { model: 'fake', driver: 'fake', live: false } });
  assert.ok(tr.file.startsWith(traceDir(env)));
  tr.mark('capture', { step: 1, ms: 80 });
  const end = tr.span('encode');
  await pause(5);
  const ms = end({ width: 1280, height: 800, png: Buffer.from('PNGDATA') });
  assert.ok(ms >= 4);
  tr.mark('decide', { thought: 'the token is ghp_abcdefghijklmnopqrstuvwxyz0123', actions: ['type "sk-ant-abcdefghijklmnopqrstu"'], image: 'data:image/png;base64,AAAA' });
  tr.mark('step', { ms: 900 });
  tr.mark('capture', { step: 2, ms: 70 });
  tr.close({ ok: true, status: 'done', output: 'Done. key=sk-abcdefghijklmnopqrstuvwx', steps: 2 });
  tr.mark('late', {});
  tr.close({ status: 'again' });

  const ev = lines(tr.file);
  assert.deepEqual(ev.map((e) => e.event), ['start', 'capture', 'encode', 'decide', 'step', 'capture', 'end']);
  assert.equal(ev[0].t, 0);
  assert.equal(ev[0].id, tr.id);
  assert.equal(ev[0].model, 'fake');
  assert.deepEqual(ev.map((e) => e.step), [undefined, 1, 1, 1, 1, 2, undefined], 'marks without a step belong to the last one');
  assert.ok(ev.every((e, i) => i === 0 || e.t >= ev[i - 1].t));
  assert.ok(ev.every((e) => typeof e.at === 'string'));
  assert.equal(ev[2].ms, ms);
  assert.equal(ev[2].width, 1280);
  const raw = readFileSync(tr.file, 'utf8');
  assert.equal(/sk-proj-abcdefghijklmnop1234|ghp_abcdef|sk-ant-abcdef|sk-abcdefghijklmnop/.test(raw), false, 'secrets redacted');
  assert.match(ev[0].task, /\[REDACTED\]/);
  assert.match(ev[3].thought, /\[REDACTED\]/);
  assert.equal(/PNGDATA|UE5HREFUQQ|data:image/.test(raw), false, 'no images');
  assert.equal(ev[2].png, undefined);
  assert.equal(ev[3].image, undefined);
  assert.equal(ev[6].status, 'done');
  assert.equal(ev[6].steps, 2);
});

test('trace: listTraces newest first, readTrace by id, prefix, last and file', async () => {
  const env = home();
  const a = createTrace({ env, task: 'first' });
  a.mark('step', { step: 1, ms: 10 });
  a.close({ status: 'done', ok: true, steps: 1 });
  await pause(5);
  const b = createTrace({ env, task: 'second' });
  b.mark('capture', { step: 1, ms: 5 });
  b.mark('capture', { step: 2, ms: 5 });

  const list = listTraces(env);
  assert.deepEqual(list.map((t) => [t.task, t.status, t.steps]), [['second', 'unfinished', 2], ['first', 'done', 1]]);
  assert.equal(list[0].id, b.id);
  assert.ok(list[0].startedAt);

  assert.equal(readTrace(a.id, env).meta.task, 'first');
  assert.equal(readTrace('last', env).meta.id, b.id);
  assert.equal(readTrace(b.file, env).events.length, 3);
  assert.equal(readTrace(a.id.slice(0, -2), env).meta.id, a.id);
  assert.throws(() => readTrace('nope', env), /No screen run "nope"/);
  assert.throws(() => readTrace(undefined, home()), /No screen runs recorded yet/);

  writeFileSync(b.file, `${readFileSync(b.file, 'utf8')}{"t": 9, "event": "cut sh`);
  assert.equal(readTrace(b.id, env).events.length, 3, 'a line cut by a crash is skipped');
});

const SYNTHETIC = {
  meta: { id: 'run-1', task: 'open settings and turn on dark mode', model: 'anthropic:claude-opus-5-6', driver: 'x11', live: true },
  events: [
    { t: 0, event: 'start', id: 'run-1' },
    { t: 1, step: 1, event: 'capture', ms: 100 },
    { t: 2, step: 1, event: 'encode', ms: 40 },
    { t: 3, step: 1, event: 'prompt', bytes: 120000 },
    { t: 4, step: 1, event: 'first-line', ms: 700 },
    { t: 5, step: 1, event: 'inference', ms: 1500, inputTokens: 1500, outputTokens: 40 },
    { t: 6, step: 1, event: 'decide', thought: 'the desktop; opening settings', actions: ['click 10 20', 'type "settings"'] },
    { t: 7, step: 1, event: 'gate', verdicts: [{ action: 'click 10 20', verdict: 'run' }] },
    { t: 8, step: 1, event: 'dispatch', ms: 120, actions: ['click 10 20', 'type "settings"'] },
    { t: 9, step: 1, event: 'settle', ms: 500 },
    { t: 10, step: 1, event: 'step', ms: 2300 },
    { t: 11, step: 2, event: 'capture', ms: 300 },
    { t: 12, step: 2, event: 'encode', ms: 60 },
    { t: 13, step: 2, event: 'inference', ms: 2500 },
    { t: 14, step: 2, event: 'decide', thought: 'settings open', actions: ['done "dark mode is on"'] },
    { t: 15, step: 2, event: 'gate', verdicts: [{ action: 'press cmd+q', verdict: 'approval' }] },
    { t: 16, event: 'end', status: 'done', ok: true, output: 'dark mode is on', ms: 5200 },
  ],
};

test('trace: renderReplay shows a row a step, totals, p50/p90 and the slowest clock', () => {
  const out = renderReplay(SYNTHETIC, { width: 120 });
  const text = out.split('\n');
  assert.match(text[0], /^screen run run-1 {2}· {2}done in 5\.20 s {2}· {2}2 steps$/);
  assert.match(out, /task: open settings and turn on dark mode/);
  assert.match(out, /model anthropic:claude-opus-5-6 · driver x11 · live/);
  const head = text.find((l) => l.startsWith('step'));
  for (const h of ['capture', 'encode', '1st line', 'inference', 'dispatch', 'settle', 'total', 'actions']) assert.ok(head.includes(h), h);
  const row1 = text.find((l) => l.startsWith('1 '));
  assert.match(row1, /100 ms\s+40 ms\s+700 ms\s+1\.50 s\s+120 ms\s+500 ms\s+2\.30 s\s+click 10 20 · type "settings"/);
  const row2 = text.find((l) => l.startsWith('2 '));
  assert.match(row2, /300 ms\s+60 ms\s+—\s+2\.50 s\s+—\s+—\s+2\.86 s\s+done "dark mode is on"/, 'no step clock: the sum of the others');
  assert.ok(text.some((l) => /# the desktop; opening settings/.test(l)));
  assert.ok(text.some((l) => /! approval: press cmd\+q/.test(l)));
  assert.match(text.find((l) => l.startsWith('total')), /400 ms\s+100 ms\s+700 ms\s+4\.00 s\s+120 ms\s+500 ms\s+5\.16 s/);
  assert.match(text.find((l) => l.startsWith('p50')), /^p50\s+100 ms\s+40 ms/);
  assert.match(text.find((l) => l.startsWith('p90')), /^p90\s+300 ms\s+60 ms/);
  assert.match(out, /slowest: inference, 78% of the step time/);
  assert.match(out, /result\ndark mode is on/);
  assert.equal(/\x1b\[/.test(out), false, 'no color unless asked');
  assert.match(renderReplay(SYNTHETIC, { color: true }), /\x1b\[33m/);
  assert.ok(out.split('\n').every((l) => l.length <= 120));

  const narrow = renderReplay(SYNTHETIC, { width: 80 });
  assert.ok(narrow.split('\n').every((l) => l.length <= 80), 'fits the width');
  assert.match(renderReplay({ meta: { id: 'x' }, events: [{ t: 0, event: 'start' }] }), /unfinished.*\n[\s\S]*no steps recorded/);
  assert.equal(stepRows(SYNTHETIC.events).length, 2);
});

test('trace: stats are nearest-rank percentiles', () => {
  assert.deepEqual(stats([5, 1, 4, 2, 3]), { n: 5, p50: 3, p90: 5, min: 1, max: 5 });
  assert.deepEqual(stats([10]), { n: 1, p50: 10, p90: 10, min: 10, max: 10 });
  assert.equal(stats([]), null);
});

test('trace: bench times capture, encode and (with a brain) inference', async () => {
  const driver = fakeDriver({ env: {}, width: 320, height: 200 });
  let captures = 0;
  const slow = Object.assign(Object.create(driver), { async capture(file) { captures++; await pause(15); return driver.capture(file); } });
  const asked = [];
  const brain = { label: 'fake', tier: TIERS.standard, async ask(req) { asked.push(req); await pause(5); return { text: 'ok' }; } };
  const r = await bench({ driver: slow, brain, n: 3, look });
  assert.equal(captures, 3);
  assert.equal(r.capture.n, 3);
  assert.ok(r.capture.min >= 14, `capture timed alone (${r.capture.min})`);
  assert.equal(r.encode.n, 3);
  assert.ok(r.encode.min >= 0); // no upper limit: that would time the machine, not the code
  assert.equal(r.inference.n, 3);
  assert.ok(r.inference.min >= 4);
  assert.equal(asked.length, 3);
  assert.ok(Buffer.isBuffer(asked[0].png) && asked[0].png.length > 0, 'the frame goes with the prompt');
  assert.match(asked[0].text, /ok/);
  assert.deepEqual(r.frame && [r.frame.width, r.frame.height], [320, 200]);

  const noBrain = await bench({ driver, n: 2, look });
  assert.equal('inference' in noBrain, false);
  assert.match(renderBench(r, { driver: 'fake', brain: 'fake' }), /capture\s+p50.*\(n=3\)[\s\S]*inference/);

  const ctl = new AbortController(); ctl.abort();
  assert.equal((await bench({ driver, n: 5, look, signal: ctl.signal })).capture, null);
});

test('trace: pruneTraces keeps the newest, and close prunes', () => {
  const env = home();
  const dir = traceDir(env);
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 6; i++) writeFileSync(join(dir, `2026-01-0${i + 1}T00-00-00-000Z-aaaa.jsonl`), `{"t":0,"event":"start","task":"t${i}"}\n`);
  assert.equal(pruneTraces(env, 4), 2);
  assert.deepEqual(readdirSync(dir).sort().map((n) => n.slice(0, 10)), ['2026-01-03', '2026-01-04', '2026-01-05', '2026-01-06']);
  const tr = createTrace({ env, task: 'new', keep: 2 });
  tr.close({ status: 'done' });
  const left = readdirSync(dir).sort();
  assert.equal(left.length, 2);
  assert.ok(left.includes(`${tr.id}.jsonl`), 'the run just closed stays');
});
