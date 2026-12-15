// The screen agent's streaming model calls and its decision model. Synthetic only: every API is a
// fake fetch that answers with a stream of SSE chunks; no real API or CLI is called.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildRequest, lineSplitter, makeBrain, parseBrain, sseEvents } from '../src/screen/brain.js';
import { buildDecisionRequest, defaultDecider, makeDecider, parseDecider, parseDecision } from '../src/screen/decide.js';

const enc = new TextEncoder();

/** A Response whose body arrives in these chunks (strings or bytes); `hang` leaves it open after them. */
function sse(chunks, { status = 200, hang = false } = {}) {
  const body = new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(typeof ch === 'string' ? enc.encode(ch) : ch);
      if (!hang) c.close();
    },
  });
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } });
}
const ev = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const data = (d) => `data: ${typeof d === 'string' ? d : JSON.stringify(d)}\n\n`;

/** A fake fetch: answers in order (the last one repeats), and remembers every request. */
function fakeFetch(...answers) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)];
    return typeof a === 'function' ? a(init) : a;
  };
  f.calls = calls;
  return f;
}

const anthropicStream = (texts, { refusal = false } = {}) => [
  ev('message_start', { type: 'message_start', message: { usage: { input_tokens: 100, cache_read_input_tokens: 20, output_tokens: 1 } } }),
  ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
  ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } }),
  ...texts.map((t) => ev('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: t } })),
  ev('message_delta', { type: 'message_delta', delta: { stop_reason: refusal ? 'refusal' : 'end_turn' }, usage: { output_tokens: 42 } }),
  ev('message_stop', { type: 'message_stop' }),
];

const PNG = Buffer.from('PNG');
const ask = { system: 'S', text: 'T', png: PNG };

// ------------------------------------------------------------------ parsers

test('sseEvents: events split anywhere across chunks, \\r\\n, comments, multi-line data, split characters', () => {
  const p = sseEvents();
  const all = [];
  const whole = ': keep-alive\r\nevent: a\r\ndata: {"x":1}\r\n\r\nevent: b\ndata: line1\ndata: line2\n\ndata: ğüş\n\n';
  const bytes = enc.encode(whole);
  // Byte by byte: splits \r from \n and the two bytes of each Turkish letter.
  for (let i = 0; i < bytes.length; i++) all.push(...p.feed(bytes.subarray(i, i + 1)));
  all.push(...p.end());
  assert.deepEqual(all, [{ event: 'a', data: '{"x":1}' }, { event: 'b', data: 'line1\nline2' }, { event: '', data: 'ğüş' }]);

  const q = sseEvents();
  assert.deepEqual(q.feed('data: one\r'), []);
  assert.deepEqual(q.feed('\n\r\ndata: tw'), [{ event: '', data: 'one' }]);
  assert.deepEqual(q.feed('o'), []);
  assert.deepEqual(q.end(), [{ event: '', data: 'two' }], 'a last event without a blank line is not lost');
});

test('lineSplitter: complete lines only, \\r\\n handled, flush gives the rest', () => {
  const lines = [];
  const s = lineSplitter((l) => lines.push(l));
  s.push('# a note\ncli');
  assert.deepEqual(lines, ['# a note']);
  s.push('ck 1 2\r');
  assert.deepEqual(lines, ['# a note']);
  s.push('\ntype "hi"');
  assert.deepEqual(lines, ['# a note', 'click 1 2']);
  s.flush();
  assert.deepEqual(lines, ['# a note', 'click 1 2', 'type "hi"']);
  s.flush();
  assert.equal(lines.length, 3, 'nothing left to flush');
});

// ------------------------------------------------------------------ askStream per vendor

test('askStream: Anthropic text arrives piece by piece; thinking is skipped; usage and time to first token', async () => {
  const fetch = fakeFetch(sse(anthropicStream(['# see', 'n\nclick 1', ' 2\n', 'done "x"']).flatMap((c) => [c.slice(0, 7), c.slice(7)])));
  const b = makeBrain('anthropic:claude-opus-5-5', { env: { ANTHROPIC_API_KEY: 'k' }, fetch });
  const deltas = [];
  const lines = [];
  const split = lineSplitter((l) => lines.push(l));
  const r = await b.askStream({ ...ask, onText: (t) => { deltas.push(t); split.push(t); } });
  split.flush();
  assert.deepEqual(deltas, ['# see', 'n\nclick 1', ' 2\n', 'done "x"']);
  assert.deepEqual(lines, ['# seen', 'click 1 2', 'done "x"']);
  assert.equal(r.text, '# seen\nclick 1 2\ndone "x"');
  assert.deepEqual(r.usage, { inputTokens: 120, outputTokens: 42 });
  assert.equal(typeof r.firstTokenMs, 'number');
  const body = fetch.calls[0].body;
  assert.equal(body.stream, true);
  assert.equal(body.fallbacks, 'default', 'the server-side fallback stays on for Claude 5 models');
  assert.equal(fetch.calls[0].headers['anthropic-beta'], 'server-side-fallback-2026-07-01');
  assert.equal(body.messages[0].content[0].type, 'image');
  // ask() is unchanged: no stream field.
  assert.equal(buildRequest(parseBrain('anthropic:claude-opus-5-5'), { ...ask, env: { ANTHROPIC_API_KEY: 'k' } }).body.stream, undefined);
});

test('askStream: a refusal is the same "declined" error as ask(); a stream error after text is not retried', async () => {
  const env = { ANTHROPIC_API_KEY: 'k' };
  const refused = makeBrain('anthropic:claude-opus-5-5', { env, fetch: fakeFetch(sse(anthropicStream([], { refusal: true }))) });
  await assert.rejects(refused.askStream(ask), /declined/);

  const fetch = fakeFetch(sse([...anthropicStream(['click 1 2\n']).slice(0, 4), ev('error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })]));
  const late = makeBrain('anthropic:claude-opus-5-5', { env, fetch });
  const got = [];
  await assert.rejects(late.askStream({ ...ask, onText: (t) => got.push(t) }), /overloaded_error: Overloaded/);
  assert.deepEqual(got, ['click 1 2\n']);
  assert.equal(fetch.calls.length, 1, 'text was already handed out: no second request');
});

test('askStream: busy before the first byte is tried again (HTTP 529, or an overloaded event before any text)', async () => {
  const env = { ANTHROPIC_API_KEY: 'k' };
  const fetch = fakeFetch(
    new Response('{"error":{"message":"busy"}}', { status: 529 }),
    sse([ev('error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })]),
    sse(anthropicStream(['done "ok"'])),
  );
  const b = makeBrain('anthropic:claude-opus-5-5', { env, fetch });
  const r = await b.askStream(ask);
  assert.equal(r.text, 'done "ok"');
  assert.equal(fetch.calls.length, 3);

  const bad = makeBrain('anthropic:claude-opus-5-5', { env, fetch: fakeFetch(new Response('{"error":{"message":"invalid x-api-key"}}', { status: 401 })) });
  await assert.rejects(bad.askStream(ask), /401: invalid x-api-key/);
});

test('askStream: OpenAI-compatible chunks, [DONE], usage; a server that rejects stream_options is asked again without it', async () => {
  const chunks = [
    data({ choices: [{ delta: { role: 'assistant' } }] }),
    data({ choices: [{ delta: { content: 'click 3 4\n' } }] }),
    data({ choices: [{ delta: { content: 'done "y"' } }] }),
    data({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, cost: 0.001 } }),
    data('[DONE]'),
  ];
  const fetch = fakeFetch(new Response('{"error":{"message":"Unrecognized request argument supplied: stream_options"}}', { status: 400 }), sse(chunks));
  const b = makeBrain('ollama:qwen2.5vl', { env: {}, fetch });
  const got = [];
  const r = await b.askStream({ ...ask, onText: (t) => got.push(t) });
  assert.deepEqual(got, ['click 3 4\n', 'done "y"']);
  assert.equal(r.text, 'click 3 4\ndone "y"');
  assert.deepEqual(r.usage, { inputTokens: 7, outputTokens: 3, costUsd: 0.001 });
  assert.equal(fetch.calls.length, 2);
  assert.deepEqual(fetch.calls[0].body.stream_options, { include_usage: true });
  assert.equal(fetch.calls[0].body.stream, true);
  assert.equal(fetch.calls[1].body.stream_options, undefined);
  assert.equal(fetch.calls[1].body.stream, true);
  assert.equal(fetch.calls[0].url, 'http://127.0.0.1:11434/v1/chat/completions');
});

test('askStream: Gemini streams from streamGenerateContent?alt=sse', async () => {
  const fetch = fakeFetch(sse([
    data({ candidates: [{ content: { parts: [{ text: 'thinking…', thought: true }, { text: 'click 5' }] } }] }),
    data({ candidates: [{ content: { parts: [{ text: ' 6\ndone "z"' }] } }], usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4 } }),
  ]));
  const b = makeBrain('gemini:gemini-3-pro', { env: { GEMINI_API_KEY: 'g' }, fetch });
  const r = await b.askStream(ask);
  assert.match(fetch.calls[0].url, /models\/gemini-3-pro:streamGenerateContent\?alt=sse$/);
  assert.equal(r.text, 'click 5 6\ndone "z"');
  assert.deepEqual(r.usage, { inputTokens: 9, outputTokens: 4 });
});

test('askStream: aborting cancels a stream that is still open', async () => {
  const ctl = new AbortController();
  const fetch = fakeFetch(sse(anthropicStream(['click 1 1\n']).slice(0, 4), { hang: true }));
  const b = makeBrain('anthropic:claude-opus-5-5', { env: { ANTHROPIC_API_KEY: 'k' }, fetch });
  const got = [];
  await assert.rejects(b.askStream({ ...ask, signal: ctl.signal, onText: (t) => { got.push(t); setTimeout(() => ctl.abort(), 5); } }), { name: 'AbortError' });
  assert.deepEqual(got, ['click 1 1\n']);
});

test('askStream: the fake streams line by line (with a delay); CLI brains hand the whole answer over once', async () => {
  const b = makeBrain('fake', { delayMs: 30 });
  const seen = [];
  const t0 = Date.now();
  const r = await b.askStream({ text: 'x', onText: (t) => seen.push([t, Date.now() - t0]) });
  assert.equal(r.text, 'done "fake"');
  assert.deepEqual(seen.map((s) => s[0]), ['done "fake"']);

  const { writeFileSync, mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'headagent-brain-test-'));
  writeFileSync(join(dir, 'replies.json'), JSON.stringify(['# a\nclick 1 2\ntype "hi"']));
  const f = makeBrain(`fake:${join(dir, 'replies.json')}`, { delayMs: 30 });
  const pieces = [];
  const start = Date.now();
  await f.askStream({ text: 'x', onText: (t) => pieces.push([t, Date.now() - start]) });
  assert.deepEqual(pieces.map((p) => p[0]), ['# a\n', 'click 1 2\n', 'type "hi"']);
  assert.ok(pieces[0][1] < 25 && pieces[2][1] >= 50, 'the first line comes at once, the rest after the delay');

  const cli = makeBrain('claude', { runAgent: async () => ({ ok: true, output: 'click 1 1\ndone "seen"' }) });
  const got = [];
  const c = await cli.askStream({ system: 'S', text: 'T', png: PNG, dir, onText: (t) => got.push(t) });
  assert.deepEqual(got, ['click 1 1\ndone "seen"']);
  assert.equal(typeof c.firstTokenMs, 'number');
});

// ------------------------------------------------------------------ decision model

const json = (j) => new Response(JSON.stringify(j), { status: 200 });
const anthropicAnswer = (text) => json({ content: [{ type: 'thinking', thinking: '' }, { type: 'text', text }], usage: { input_tokens: 5, output_tokens: 5 } });

test('decide: names and defaults', () => {
  assert.deepEqual(parseDecider('local'), { vendor: 'local', model: null });
  assert.deepEqual(parseDecider('anthropic:claude-haiku-5-5'), { vendor: 'anthropic', model: 'claude-haiku-5-5' });
  assert.deepEqual(parseDecider('ollama:qwen3'), { vendor: 'ollama', model: 'qwen3' });
  assert.throws(() => parseDecider('acme:x'), /Unknown screen model/);

  assert.equal(defaultDecider({ env: {}, brain: parseBrain('anthropic:claude-opus-5-5') }), 'anthropic:claude-haiku-5-5');
  assert.equal(defaultDecider({ env: {}, brain: makeBrain('openai:gpt-5.5', { env: {} }) }), 'openai:gpt-5.5', 'a brain object works too');
  assert.equal(defaultDecider({ env: {}, brain: parseBrain('ollama:qwen2.5vl') }), 'ollama:qwen2.5vl');
  assert.equal(defaultDecider({ env: {}, brain: parseBrain('claude') }), 'local');
  assert.equal(defaultDecider({ env: {}, brain: parseBrain('fake') }), 'local');
  assert.equal(defaultDecider({ env: {} }), 'local');
  assert.equal(defaultDecider({ env: {}, config: { screen: { decider: 'ollama:qwen3' } }, brain: parseBrain('anthropic') }), 'ollama:qwen3');
  assert.equal(defaultDecider({ env: {}, manifest: { screen: { decider: 'local' } }, brain: parseBrain('anthropic') }), 'local');
  assert.equal(defaultDecider({ env: { HEADAGENT_SCREEN_DECIDER: 'gemini:gemini-3-flash' }, config: { screen: { decider: 'local' } } }), 'gemini:gemini-3-flash');
});

test('decide: Anthropic asks Haiku for JSON with structured output and low effort, nothing it rejects', async () => {
  const fetch = fakeFetch(() => anthropicAnswer('{"answer": true, "confidence": 0.9, "reason": "the order button"}'));
  const d = makeDecider('anthropic:claude-haiku-5-5', { env: { ANTHROPIC_API_KEY: 'k' }, fetch });
  assert.equal(d.label, 'anthropic:claude-haiku-5-5');
  const r = await d.decide({ question: 'risky', action: { line: 'click 300 200', label: 'Place order' } });
  assert.equal(r.answer, true);
  assert.equal(r.confidence, 0.9);
  assert.equal(r.reason, 'the order button');
  assert.equal(typeof r.ms, 'number');
  const { body, headers } = fetch.calls[0];
  assert.equal(body.model, 'claude-haiku-5-5');
  assert.equal(body.max_tokens, 1024);
  assert.equal(body.output_config.effort, 'low');
  assert.equal(body.output_config.format.type, 'json_schema');
  assert.deepEqual(body.output_config.format.schema.required, ['answer', 'confidence', 'reason']);
  assert.equal(body.output_config.format.schema.additionalProperties, false);
  for (const k of ['thinking', 'temperature', 'fallbacks', 'stream']) assert.equal(body[k], undefined, `no ${k}`);
  assert.equal(headers['anthropic-beta'], undefined);
  assert.deepEqual(body.messages[0].content.map((c) => c.type), ['text'], 'no screenshot given: text only');
  assert.match(body.messages[0].content[0].text, /click 300 200 \(target: Place order\)/);

  // With a screenshot, the image goes first.
  await d.decide({ question: 'done', task: 'open settings', context: 'clicked Settings', png: PNG });
  assert.deepEqual(fetch.calls[1].body.messages[0].content.map((c) => c.type), ['image', 'text']);
});

test('decide: OpenAI response_format and Gemini responseSchema', async () => {
  const of = fakeFetch(json({ choices: [{ message: { content: '{"answer":false,"confidence":0.8,"reason":"talking to a colleague"}' } }] }));
  const o = makeDecider('openai:gpt-5.5', { env: { OPENAI_API_KEY: 'k' }, fetch: of });
  const r = await o.decide({ question: 'for-me', context: 'Ahmet, lunch at one?' });
  assert.deepEqual({ answer: r.answer, confidence: r.confidence }, { answer: false, confidence: 0.8 });
  const rf = of.calls[0].body.response_format;
  assert.equal(rf.type, 'json_schema');
  assert.equal(rf.json_schema.strict, true);
  assert.equal(rf.json_schema.name, 'decision');
  assert.equal(rf.json_schema.schema.properties.answer.type, 'boolean');

  const gf = fakeFetch(json({ candidates: [{ content: { parts: [{ text: '{"answer":true,"confidence":0.7,"reason":"a dialog covers it"}' }] } }] }));
  const g = makeDecider('gemini:gemini-3-flash', { env: { GEMINI_API_KEY: 'g' }, fetch: gf });
  const s = await g.decide({ question: 'stale', context: 'click 10 10\ntype "x"', png: PNG });
  assert.equal(s.answer, true);
  assert.match(gf.calls[0].url, /:generateContent$/);
  assert.equal(gf.calls[0].body.generationConfig.responseMimeType, 'application/json');
  assert.equal(gf.calls[0].body.generationConfig.responseSchema.properties.answer.type, 'BOOLEAN');
});

test('decide: a server that rejects structured output is asked once more without it; JSON is then read out of text', async () => {
  const fetch = fakeFetch(
    new Response('{"error":{"message":"response_format json_schema is not supported by this model"}}', { status: 400 }),
    json({ choices: [{ message: { content: 'Sure.\n```json\n{"answer": true, "confidence": 85, "reason": "the report is open"}\n```' } }] }),
  );
  const d = makeDecider('vllm:qwen3-vl', { env: {}, fetch });
  const r = await d.decide({ question: 'done', task: 'open the report', png: PNG });
  assert.equal(fetch.calls.length, 2);
  assert.ok(fetch.calls[0].body.response_format);
  assert.equal(fetch.calls[1].body.response_format, undefined);
  assert.deepEqual({ answer: r.answer, confidence: r.confidence, reason: r.reason }, { answer: true, confidence: 0.85, reason: 'the report is open' });

  const a = fakeFetch(new Response('{"error":{"message":"output_config.effort: not supported on this model"}}', { status: 400 }), anthropicAnswer('{"answer":false,"confidence":0.6,"reason":"r"}'));
  const ad = makeDecider('anthropic:claude-haiku-4-5', { env: { ANTHROPIC_API_KEY: 'k' }, fetch: a });
  assert.equal((await ad.decide({ question: 'risky', action: 'click 1 1' })).answer, false);
  assert.equal(a.calls[1].body.output_config, undefined);

  // Any other 400, or a sign-in problem, is an error.
  const bad = makeDecider('openai:gpt-5.5', { env: { OPENAI_API_KEY: 'k' }, fetch: fakeFetch(new Response('{"error":{"message":"Incorrect API key"}}', { status: 401 })) });
  await assert.rejects(bad.decide({ question: 'done', task: 't' }), /401: Incorrect API key/);
  await assert.rejects(makeDecider('openai:gpt-5.5', { env: {} }).decide({ question: 'done', task: 't' }), /OPENAI_API_KEY/);
  await assert.rejects(makeDecider('local').decide({ question: 'why' }), /Unknown decision/);
});

test('decide: an answer it cannot read is safe: risky says yes, the rest say no', async () => {
  const env = { ANTHROPIC_API_KEY: 'k' };
  const d = (text) => makeDecider('anthropic:claude-haiku-5-5', { env, fetch: fakeFetch(anthropicAnswer(text)) });
  for (const q of ['done', 'for-me', 'stale']) {
    assert.deepEqual((await d('I am not sure what you mean.').decide({ question: q, context: 'x' })).answer, false, q);
  }
  const risky = await d('{"answer": "maybe"}').decide({ question: 'risky', action: 'click 1 1' });
  assert.deepEqual({ answer: risky.answer, confidence: risky.confidence, reason: risky.reason }, { answer: true, confidence: 0, reason: 'unreadable answer' });
  // A refusal is not an error either.
  const refused = makeDecider('anthropic:claude-haiku-5-5', { env, fetch: fakeFetch(json({ stop_reason: 'refusal', content: [] })) });
  const rr = await refused.decide({ question: 'risky', action: 'click 1 1' });
  assert.equal(rr.answer, true);
  assert.equal(rr.confidence, 0);

  assert.deepEqual(parseDecision('No. The page still loads.', 'done'), { answer: false, confidence: 0.4, reason: 'The page still loads.' });
  assert.deepEqual(parseDecision('{"answer":"yes","reason":"ok"}', 'done'), { answer: true, confidence: 0.5, reason: 'ok' });
});

test('decide: CLI and fake deciders go through a brain; the prompt asks for JSON', async () => {
  let got;
  const brainFactory = (spec) => ({ async ask(o) { got = { spec, ...o }; return { text: 'Here you go: {"answer": true, "confidence": 0.75, "reason": "done"}' }; } });
  const d = makeDecider('claude', { brainFactory });
  const r = await d.decide({ question: 'done', task: 'open mail' });
  assert.equal(r.answer, true);
  assert.equal(r.confidence, 0.75);
  assert.equal(got.spec.vendor, 'claude');
  assert.match(got.system, /JSON only/);
  assert.ok(Buffer.isBuffer(got.png), 'a CLI brain always gets an image file');
  assert.ok(got.dir);
});

test('decide: the local decider answers offline', async () => {
  const d = makeDecider('local');
  assert.equal(d.label, 'local');
  const risky = (action) => d.decide({ question: 'risky', action }).then((r) => r.answer);
  assert.equal(await risky({ line: 'click 300 200', label: 'Send' }), true);
  assert.equal(await risky({ line: 'click 300 200', label: 'Gönder' }), true);
  assert.equal(await risky({ line: 'click 1 1', label: 'SİL' }), true);
  assert.equal(await risky({ line: 'click 1 1', label: 'Ödemeyi tamamla' }), true);
  assert.equal(await risky({ line: 'click 1 1', label: 'SATIN AL' }), true);
  assert.equal(await risky({ line: 'click 1 1', label: 'Yayınla' }), true);
  assert.equal(await risky({ line: 'click 1 1', label: 'Siparişi onayla' }), true);
  assert.equal(await risky({ line: 'click 1 1', label: 'Confirm order' }), true);
  assert.equal(await risky({ line: 'click 1 1', label: 'Delete account' }), true);
  assert.equal(await risky('Click the Publish button'), true);
  assert.equal(await risky('confirm "sends the email"'), true);
  assert.equal(await risky('press ctrl+enter'), true);
  assert.equal(await risky({ line: 'click 1 1', label: 'Search' }), false);
  assert.equal(await risky({ line: 'click 1 1', label: 'Ödev' }), false, 'ödev (homework) is not öde (pay)');
  assert.equal(await risky({ line: 'click 1 1', label: 'Silgi' }), false);
  assert.equal(await risky('type "how to delete a file"'), false, 'typed text is not an action');
  assert.equal(await risky('press delete'), false, 'a key name is not an action');
  assert.equal(await risky('click 10 10'), false);

  assert.deepEqual(await d.decide({ question: 'done', task: 't' }).then((r) => [r.answer, r.confidence]), [true, 0.3]);
  assert.equal((await d.decide({ question: 'for-me', context: 'open the mail' })).answer, true);
  assert.equal((await d.decide({ question: 'for-me', context: '  ' })).answer, false);
  assert.equal((await d.decide({ question: 'stale', context: 'click 1 1' })).answer, false);
});

test('decide: request shape helper keeps the brain request and adds only the structured output', () => {
  const plain = buildDecisionRequest(parseBrain('ollama:qwen3'), { system: 'S', text: 'T', env: {}, structured: false });
  assert.equal(plain.body.response_format, undefined);
  assert.deepEqual(plain.body.messages[1].content, [{ type: 'text', text: 'T' }]);
  const opus = buildDecisionRequest(parseBrain('anthropic:claude-opus-5-5'), { system: 'S', text: 'T', env: { ANTHROPIC_API_KEY: 'k' } });
  assert.equal(opus.body.max_tokens, 1024);
  assert.equal(opus.body.fallbacks, 'default', 'a Claude 5 decider keeps its server-side fallback');
});
