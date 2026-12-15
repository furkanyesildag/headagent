import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ScreenClient, applyEvent, emptyMirror, eventsUrl, HttpError, isOffline } from '../src/lib/protocol.js';
import { fakeClock, fakeWebSocketClass, fakeFetch, flush } from './helpers.js';

function setup({ routes = {}, token = 'tok' } = {}) {
  const clock = fakeClock();
  const WS = fakeWebSocketClass();
  const fetchImpl = fakeFetch(routes);
  let tok = token;
  const c = new ScreenClient({ getToken: () => tok, fetchImpl, WebSocketImpl: WS, clock, random: () => 0.5, pingMs: 1000, staleMs: 3000 });
  const statuses = [];
  c.on('status', (s) => statuses.push(s.state));
  return { c, clock, WS, fetchImpl, statuses, setToken: (t) => { tok = t; } };
}

const hello = { type: 'hello', version: '0.9.0', protocol: 1, settings: { live: false, input: 'dry-run', model: 'claude' }, tasks: [] };

test('the WebSocket URL carries the token as a query parameter', () => {
  assert.equal(eventsUrl({ host: '127.0.0.1', port: 8765, token: 'a b&c' }), 'ws://127.0.0.1:8765/v1/events?token=a%20b%26c');
});

test('connects, is connected only after hello, and mirrors settings and tasks', () => {
  const { c, WS, statuses } = setup();
  c.connect();
  assert.equal(WS.instances.length, 1);
  assert.match(WS.instances[0].url, /\/v1\/events\?token=tok$/);
  WS.instances[0].accept();
  assert.equal(c.connected, false);
  WS.instances[0].push({ ...hello, tasks: [{ id: 't1', text: 'x', status: 'done', steps: [] }] });
  assert.equal(c.connected, true);
  assert.deepEqual(statuses, ['connecting', 'connected']);
  assert.equal(c.mirror.settings.model, 'claude');
  assert.equal(c.mirror.tasks[0].id, 't1');
});

test('task, step, state, target, confirm, transcript and settings events update the mirror', () => {
  const m = emptyMirror();
  applyEvent(m, { type: 'task', task: { id: 'a', text: 'find search', status: 'queued' } });
  applyEvent(m, { type: 'task', task: { id: 'a', status: 'running' } });
  assert.equal(m.tasks.length, 1);
  assert.equal(m.tasks[0].text, 'find search');
  assert.equal(m.tasks[0].status, 'running');
  applyEvent(m, { type: 'step', taskId: 'a', step: 2, thought: 'then', actions: ['click 1 2'], live: false });
  applyEvent(m, { type: 'step', taskId: 'a', step: 1, thought: 'first', actions: [], live: false });
  applyEvent(m, { type: 'step', taskId: 'a', step: 1, thought: 'first again', actions: ['type "x"'], live: true });
  assert.deepEqual(m.tasks[0].steps.map((s) => [s.step, s.thought]), [[1, 'first again'], [2, 'then']]);
  // A task event without steps keeps the steps we have.
  applyEvent(m, { type: 'task', task: { id: 'a', status: 'waiting', steps: [] } });
  assert.equal(m.tasks[0].steps.length, 2);
  applyEvent(m, { type: 'state', phase: 'working', taskId: 'a', message: 'Clicking Send' });
  assert.deepEqual([m.phase, m.phaseTaskId, m.message], ['working', 'a', 'Clicking Send']);
  applyEvent(m, { type: 'target', taskId: 'a', x: 10, y: 20, action: 'click', phase: 'aim' });
  assert.deepEqual([m.lastTarget.x, m.lastTarget.phase], [10, 'aim']);
  applyEvent(m, { type: 'confirm', id: 'c1', taskId: 'a', action: 'press Send', reason: 'sends mail', timeoutMs: 30000 });
  applyEvent(m, { type: 'confirm', id: 'c1', taskId: 'a', action: 'dup' });
  assert.equal(m.confirms.length, 1);
  applyEvent(m, { type: 'confirm-resolved', id: 'c1', allow: false, by: 'timeout' });
  assert.equal(m.confirms.length, 0);
  applyEvent(m, { type: 'transcript', text: 'open mail', final: true });
  assert.deepEqual(m.transcript, { text: 'open mail', final: true });
  applyEvent(m, { type: 'settings', settings: { live: true } });
  assert.equal(m.settings.live, true);
  applyEvent(m, { type: 'whatever-new', x: 1 });
  applyEvent(m, null);
  applyEvent(m, { nope: true });
});

test('hello keeps only the confirmations whose task still waits', () => {
  const m = emptyMirror();
  applyEvent(m, { type: 'confirm', id: 'c1', taskId: 'a' });
  applyEvent(m, { type: 'confirm', id: 'c2', taskId: 'b' });
  applyEvent(m, { type: 'hello', protocol: 1, tasks: [{ id: 'a', status: 'waiting' }, { id: 'b', status: 'stopped' }] });
  assert.deepEqual(m.confirms.map((c) => c.id), ['c1']);
});

test('the task list keeps the newest 50', () => {
  const m = emptyMirror();
  for (let i = 0; i < 60; i++) applyEvent(m, { type: 'task', task: { id: `t${i}`, status: 'done' } });
  assert.equal(m.tasks.length, 50);
  assert.equal(m.tasks[0].id, 't59');
});

test('a dropped connection reconnects with growing backoff, reset after hello', async () => {
  const { c, WS, clock, statuses } = setup({ routes: { 'GET /v1/health': { body: { ok: true } } } });
  c.connect();
  WS.instances[0].accept();
  WS.instances[0].push(hello);
  WS.instances[0].drop();               // after hello: straight to a retry
  assert.equal(c.status.state, 'reconnecting');
  assert.equal(c.status.retryInMs, 500);
  clock.advance(499);
  assert.equal(WS.instances.length, 1);
  clock.advance(1);
  assert.equal(WS.instances.length, 2);
  WS.instances[1].drop();               // never said hello: classify via /v1/health, then retry
  await flush();
  assert.equal(c.status.retryInMs, 1000);
  clock.advance(1000);
  assert.equal(WS.instances.length, 3);
  WS.instances[2].accept();
  WS.instances[2].push(hello);
  assert.equal(c.attempt, 0);
  assert.equal(statuses.at(-1), 'connected');
});

test('nothing listening is "offline"; a refused token is "unauthorized"', async () => {
  const off = setup();
  off.c.connect();
  off.WS.instances[0].drop();
  await flush();
  assert.equal(off.c.status.state, 'offline');

  const bad = setup({ routes: { 'GET /v1/health': { status: 401, body: { error: 'bad token' } } } });
  bad.c.connect();
  bad.WS.instances[0].drop();
  await flush();
  assert.equal(bad.c.status.state, 'unauthorized');
});

test('no token yet: waits and retries without opening a socket', () => {
  const s = setup({ token: null });
  s.c.connect();
  assert.equal(s.WS.instances.length, 0);
  assert.equal(s.c.status.state, 'no-token');
  s.setToken('later');
  s.clock.advance(500);
  assert.equal(s.WS.instances.length, 1);
  assert.match(s.WS.instances[0].url, /token=later/);
});

test('pings while open and reconnects when the server goes silent', () => {
  const { c, WS, clock } = setup({ routes: { 'GET /v1/health': { body: { ok: true } } } });
  c.connect();
  WS.instances[0].accept();
  WS.instances[0].push(hello);
  clock.advance(1000);
  assert.deepEqual(WS.instances[0].sent.at(-1), { type: 'ping' });
  WS.instances[0].push({ type: 'pong' });
  clock.advance(3000); // pong was at +1000; at +4000 it is 3000 ms old: not yet stale
  assert.equal(WS.instances.length, 1);
  clock.advance(1000);
  assert.equal(WS.instances[0].closed, true);
  clock.advance(600);
  assert.equal(WS.instances.length, 2);
});

test('close() stops reconnecting', () => {
  const { c, WS, clock } = setup();
  c.connect();
  WS.instances[0].accept();
  WS.instances[0].push(hello);
  c.close();
  clock.advance(60_000);
  assert.equal(WS.instances.length, 1);
  assert.equal(c.status.state, 'closed');
});

test('stop and confirm go over the socket when connected, else over HTTP', async () => {
  const routes = {
    'POST /v1/stop': { body: { ok: true, stopped: 1 } },
    'POST /v1/tasks/t%201/stop': { body: { ok: true } },
    'POST /v1/confirm': { body: { ok: true } },
  };
  const { c, WS, fetchImpl } = setup({ routes });
  await c.stop();
  await c.stop('t 1');
  await c.answerConfirm('c1', 1);
  assert.deepEqual(fetchImpl.calls.map((x) => x.key), ['POST /v1/stop', 'POST /v1/tasks/t%201/stop', 'POST /v1/confirm']);
  assert.deepEqual(JSON.parse(fetchImpl.calls[2].init.body), { id: 'c1', allow: true });
  assert.equal(fetchImpl.calls[0].init.headers.authorization, 'Bearer tok');

  c.connect();
  WS.instances[0].accept();
  WS.instances[0].push(hello);
  await c.stop();
  await c.stop('t9');
  await c.answerConfirm('c2', false);
  assert.equal(c.pause(), true);
  assert.deepEqual(WS.instances[0].sent, [{ type: 'stop' }, { type: 'stop', taskId: 't9' }, { type: 'confirm', id: 'c2', allow: false }, { type: 'pause' }]);
  assert.equal(fetchImpl.calls.length, 3);
});

test('HTTP errors carry the server message and status; offline is recognised', async () => {
  const { c } = setup({ routes: { 'POST /v1/tasks': { status: 400, body: { error: 'text is required' } } } });
  await assert.rejects(c.startTask({ text: '' }), (e) => e instanceof HttpError && e.status === 400 && e.message === 'text is required');
  const err = await c.health().catch((e) => e);
  assert.equal(isOffline(err), true);
  assert.equal(isOffline(new HttpError('x', 500)), false);
});

test('startTask sends only the fields given; voice posts bytes with run and input', async () => {
  const routes = { 'POST /v1/tasks': { status: 202, body: { id: 't1' } }, 'POST /v1/voice': { body: { text: 'hi', taskId: 't2' } } };
  const { c, fetchImpl } = setup({ routes });
  assert.deepEqual(await c.startTask({ text: 'find search', input: 'drive', targetApp: '' }), { id: 't1' });
  assert.deepEqual(JSON.parse(fetchImpl.calls[0].init.body), { text: 'find search', input: 'drive' });
  const bytes = new Uint8Array([1, 2, 3]);
  assert.deepEqual(await c.voice(bytes, { mime: 'audio/webm;codecs=opus', input: 'background' }), { text: 'hi', taskId: 't2' });
  const call = fetchImpl.calls[1];
  assert.equal(call.search, '?run=1&input=background');
  assert.equal(call.init.headers['content-type'], 'audio/webm');
  assert.equal(call.init.body, bytes);
});
