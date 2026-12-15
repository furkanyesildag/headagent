import assert from 'node:assert/strict';
import { mkdtempSync, statSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { acceptKey, acceptWebSocket, connectWebSocket, encodeFrame, OP } from '../src/screen/ws.js';
import { loadOrCreateToken, startServer, tokenPath } from '../src/screen/server.js';

const TOKEN = 'test-token-0123456789';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ a fake engine

// What a task does depends on its text: "quick …" finishes, "block …" waits to be released or
// stopped, "confirm …" asks the human, "pause …" honours control.paused, "throw …" fails.
function fakeEngine({ settings: initial = {} } = {}) {
  let settings = { live: false, model: 'fake:model', decider: null, input: 'dry-run', targetApp: null, confirmTimeoutMs: 30_000, ...initial };
  const releases = new Map();
  const calls = { run: [], act: [], transcribe: [], observe: 0 };
  const waitRelease = (text, signal) => new Promise((resolve) => {
    if (signal.aborted) return resolve('aborted');
    signal.addEventListener('abort', () => resolve('aborted'), { once: true });
    releases.set(text, () => resolve('released'));
  });
  return {
    version: '9.9.9-test',
    calls,
    release(text) { const r = releases.get(text); assert.ok(r, `nothing waits on "${text}"`); releases.delete(text); r(); },
    waiting: (text) => releases.has(text),
    status: () => ({ driver: { id: 'fake', label: 'Fake' }, ready: true, brain: 'fake:model' }),
    settings: () => ({ ...settings }),
    updateSettings(patch) {
      if (patch.model === 'nope') throw Object.assign(new Error('Unknown model nope.'), { status: 400 });
      settings = { ...settings, ...patch };
      return { ...settings };
    },
    async observe() { calls.observe++; return { png: Buffer.from('PNG!'), width: 10, height: 5, screen: { x: 0, y: 0, width: 20, height: 10 } }; },
    async act(commands, { input }) { calls.act.push({ commands, input }); return { live: input !== 'dry-run', results: [{ line: commands, verdict: input === 'dry-run' ? 'dry' : 'run' }] }; },
    async transcribe(buf, { mime }) { calls.transcribe.push({ size: buf.length, mime }); return { text: '  quick open the settings ' }; },
    async run(spec, { signal, onEvent, confirm, control }) {
      calls.run.push(spec);
      const [kind] = spec.text.split(' ');
      const base = { steps: 1, input: spec.input, model: 'fake:model' };
      onEvent({ type: 'state', phase: 'thinking' });
      onEvent({ type: 'target', x: 3, y: 4, action: 'click 3 4', phase: 'aim' });
      onEvent({ type: 'step', step: 1, thought: `looking at ${kind}`, actions: ['click 3 4'], live: spec.input !== 'dry-run' });
      if (kind === 'throw') throw new Error('boom');
      if (kind === 'block') {
        const how = await waitRelease(spec.text, signal);
        return how === 'aborted' ? { ...base, ok: false, status: 'stopped', output: 'Stopped.' } : { ...base, ok: true, status: 'done', output: 'released' };
      }
      if (kind === 'confirm') {
        const allow = await confirm({ action: 'click 5 6', reason: 'it sends a message', x: 5, y: 6 });
        return { ...base, ok: allow, status: allow ? 'done' : 'approval', output: allow ? 'allowed' : 'declined' };
      }
      if (kind === 'pause') {
        await waitRelease(spec.text, signal);
        while (control.paused && !signal.aborted) await sleep(5);
        if (signal.aborted) return { ...base, ok: false, status: 'stopped', output: 'Stopped.' };
        return { ...base, ok: true, status: 'done', output: 'went on' };
      }
      return { ...base, ok: true, status: 'done', output: `did: ${spec.text}` };
    },
  };
}

async function serve(t, opts = {}) {
  const engine = opts.engine || fakeEngine(opts);
  const srv = await startServer({ engine, port: 0, token: TOKEN, ...opts.server });
  t.after(() => srv.close());
  return { srv, engine, port: srv.port };
}

// ------------------------------------------------------------------ HTTP and WS helpers

function request(port, method, path, { body, headers = {}, token = TOKEN } = {}) {
  return new Promise((resolve, reject) => {
    const raw = Buffer.isBuffer(body);
    const data = body === undefined ? null : raw ? body : Buffer.from(JSON.stringify(body));
    const h = { host: `127.0.0.1:${port}`, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(data && !raw ? { 'content-type': 'application/json' } : {}), ...headers };
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: h, agent: false }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, json, text });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

const match = (pred) => (typeof pred === 'string' ? (m) => m.type === pred : pred);

// A WebSocket client that keeps every message, so a test can wait for one that already came.
async function events(port, { token = TOKEN, headers } = {}) {
  const ws = await connectWebSocket(`ws://127.0.0.1:${port}/v1/events?token=${token}`, { headers });
  const seen = []; const waiters = [];
  ws.on('message', (text) => {
    const m = { msg: JSON.parse(text), used: false };
    seen.push(m);
    const w = waiters.find((x) => x.pred(m.msg));
    if (w) { m.used = true; waiters.splice(waiters.indexOf(w), 1); clearTimeout(w.timer); w.resolve(m.msg); }
  });
  ws.seen = () => seen.map((m) => m.msg);
  ws.next = (pred, ms = 3000) => {
    const p = match(pred);
    const m = seen.find((x) => !x.used && p(x.msg));
    if (m) { m.used = true; return Promise.resolve(m.msg); }
    return new Promise((resolve, reject) => {
      const w = { pred: p, resolve, timer: setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); reject(new Error(`no message matching ${pred}`)); }, ms) };
      waiters.push(w);
    });
  };
  ws.closed = new Promise((r) => ws.once('close', (code, reason) => r({ code, reason })));
  return ws;
}

const taskIs = (id, status) => (m) => m.type === 'task' && m.task.id === id && m.task.status === status;

async function waitFor(fn, ms = 3000) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error('timed out waiting');
    await sleep(10);
  }
}

// ------------------------------------------------------------------ ws.js on its own

async function echoServer(t, opts = {}) {
  const server = http.createServer((req, res) => res.end('no'));
  const conns = [];
  server.on('upgrade', (req, socket, head) => {
    const c = acceptWebSocket(req, socket, head, { protocols: ['echo.v1'], ...opts });
    if (!c) return;
    conns.push(c);
    c.on('message', (data, isBinary) => c.send(isBinary ? data : `echo:${data}`));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { for (const c of conns) c.terminate(); return new Promise((r) => server.close(r)); });
  return { port: server.address().port, conns };
}

const nextMessage = (ws) => new Promise((r) => ws.once('message', (d, bin) => r({ d, bin })));

test('ws: the accept key matches RFC 6455\'s example', () => {
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('ws: frames of each length size, text and binary, a subprotocol, masking both ways', async (t) => {
  const { port } = await echoServer(t);
  const ws = await connectWebSocket(`ws://127.0.0.1:${port}/`, { protocols: ['other', 'echo.v1'] });
  assert.equal(ws.protocol, 'echo.v1');
  ws.send('hi ü');
  assert.deepEqual(await nextMessage(ws), { d: 'echo:hi ü', bin: false });
  for (const n of [125, 126, 300, 65535, 70_000]) {
    const buf = Buffer.alloc(n, n % 251);
    ws.send(buf);
    const { d, bin } = await nextMessage(ws);
    assert.equal(bin, true);
    assert.ok(Buffer.isBuffer(d) && d.equals(buf), `binary of ${n} bytes`);
  }
  ws.send({ a: 1 });
  assert.equal((await nextMessage(ws)).d, 'echo:{"a":1}');
  assert.equal(encodeFrame(OP.TEXT, 'x', { mask: true })[1] & 0x80, 0x80, 'client frames carry a mask');
  assert.equal(encodeFrame(OP.TEXT, 'x')[1] & 0x80, 0, 'server frames do not');
  ws.close(1000, 'bye');
  assert.equal((await new Promise((r) => ws.once('close', r))), 1000);
});

test('ws: fragmented messages with a ping in between, pong, close handshake', async (t) => {
  const { port, conns } = await echoServer(t);
  const ws = await connectWebSocket(`ws://127.0.0.1:${port}/`);
  const pong = new Promise((r) => ws.once('pong', (p) => r(p.toString())));
  ws.socket.write(encodeFrame(OP.TEXT, 'hel', { fin: false, mask: true }));
  ws.socket.write(encodeFrame(OP.PING, 'are you there', { mask: true }));
  ws.socket.write(encodeFrame(OP.CONTINUATION, 'lo ', { fin: false, mask: true }));
  ws.socket.write(encodeFrame(OP.CONTINUATION, 'world', { fin: true, mask: true }));
  assert.equal(await pong, 'are you there');
  assert.equal((await nextMessage(ws)).d, 'echo:hello world');
  // The server starts the close; both sides see the code.
  const serverClosed = new Promise((r) => conns[0].once('close', r));
  const clientClosed = new Promise((r) => ws.once('close', (code, reason) => r([code, reason])));
  conns[0].close(4000, 'done here');
  assert.deepEqual(await clientClosed, [4000, 'done here']);
  assert.equal(await serverClosed, 4000);
});

test('ws: protocol errors close the connection with the right code', async (t) => {
  const { port } = await echoServer(t, { maxPayload: 1000 });
  const closeOf = async (frames) => {
    const ws = await connectWebSocket(`ws://127.0.0.1:${port}/`);
    const closed = new Promise((r) => ws.once('close', r));
    for (const f of frames) ws.socket.write(f);
    return closed;
  };
  assert.equal(await closeOf([encodeFrame(OP.TEXT, 'plain', { mask: false })]), 1002, 'unmasked client frame');
  assert.equal(await closeOf([encodeFrame(OP.BINARY, Buffer.alloc(1001), { mask: true })]), 1009, 'over maxPayload');
  assert.equal(await closeOf([encodeFrame(OP.TEXT, Buffer.alloc(600), { fin: false, mask: true }), encodeFrame(OP.CONTINUATION, Buffer.alloc(600), { mask: true })]), 1009, 'fragments add up past maxPayload');
  assert.equal(await closeOf([encodeFrame(OP.TEXT, Buffer.from([0xc3, 0x28]), { mask: true })]), 1007, 'bad UTF-8');
  assert.equal(await closeOf([encodeFrame(OP.CONTINUATION, 'x', { mask: true })]), 1002, 'continuation without a start');
  assert.equal(await closeOf([encodeFrame(OP.PING, 'x', { fin: false, mask: true })]), 1002, 'fragmented control frame');
});

test('ws: a bad handshake is answered with 400', async (t) => {
  const { port } = await echoServer(t);
  const r = await request(port, 'GET', '/', { token: null, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'short' } });
  assert.equal(r.status, 400);
});

// ------------------------------------------------------------------ the token

test('token: env wins, else a 0600 file made once', () => {
  const home = mkdtempSync(join(tmpdir(), 'headagent-screen-token-'));
  const env = { HEADAGENT_HOME: home };
  assert.equal(tokenPath(env), join(home, '.config', 'headagent', 'screen-token'));
  const a = loadOrCreateToken(env);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(loadOrCreateToken(env), a, 'the same token next time');
  if (process.platform !== 'win32') assert.equal(statSync(tokenPath(env)).mode & 0o777, 0o600);
  assert.equal(loadOrCreateToken({ ...env, HEADAGENT_SCREEN_TOKEN: 'from-env' }), 'from-env');
});

// ------------------------------------------------------------------ who may connect

test('auth: no token or a wrong one is 401; header and query both work', async (t) => {
  const { port } = await serve(t);
  assert.equal((await request(port, 'GET', '/v1/health', { token: null })).status, 401);
  assert.equal((await request(port, 'GET', '/v1/health', { token: 'wrong' })).status, 401);
  assert.equal((await request(port, 'GET', '/v1/health', { token: null, headers: { authorization: 'Basic abc' } })).status, 401);
  const r = await request(port, 'GET', '/v1/health');
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal((await request(port, 'GET', `/v1/health?token=${TOKEN}`, { token: null })).status, 200);
  await assert.rejects(connectWebSocket(`ws://127.0.0.1:${port}/v1/events`), (e) => e.status === 401);
  await assert.rejects(connectWebSocket(`ws://127.0.0.1:${port}/v1/events?token=wrong`), (e) => e.status === 401);
  const ws = await connectWebSocket(`ws://127.0.0.1:${port}/v1/events`, { headers: { authorization: `Bearer ${TOKEN}` } });
  ws.terminate();
});

test('Host and Origin checks refuse other sites (403); local origins pass, with CORS', async (t) => {
  const { port } = await serve(t);
  assert.equal((await request(port, 'GET', '/v1/health', { headers: { host: `evil.example:${port}` } })).status, 403);
  assert.equal((await request(port, 'GET', '/v1/health', { headers: { host: '127.0.0.1:1' } })).status, 403, 'the wrong port');
  assert.equal((await request(port, 'GET', '/v1/health', { headers: { host: `localhost:${port}` } })).status, 200);
  assert.equal((await request(port, 'GET', '/v1/health', { headers: { host: `[::1]:${port}` } })).status, 200);
  assert.equal((await request(port, 'GET', '/v1/health', { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await request(port, 'GET', '/v1/health', { headers: { origin: 'http://localhost.evil.example' } })).status, 403);
  for (const origin of ['null', 'file://', 'app://companion', `http://127.0.0.1:${port}`, 'https://localhost']) {
    const r = await request(port, 'GET', '/v1/health', { headers: { origin } });
    assert.equal(r.status, 200, origin);
    assert.equal(r.headers['access-control-allow-origin'], origin);
  }
  const pre = await request(port, 'OPTIONS', '/v1/tasks', { token: null, headers: { origin: 'app://companion' } });
  assert.equal(pre.status, 204);
  assert.match(pre.headers['access-control-allow-headers'], /authorization/);
  await assert.rejects(connectWebSocket(`ws://127.0.0.1:${port}/v1/events?token=${TOKEN}`, { headers: { host: `evil.example:${port}` } }), (e) => e.status === 403);
  await assert.rejects(connectWebSocket(`ws://127.0.0.1:${port}/v1/events?token=${TOKEN}`, { headers: { origin: 'https://evil.example' } }), (e) => e.status === 403);
  await assert.rejects(connectWebSocket(`ws://127.0.0.1:${port}/v1/nope?token=${TOKEN}`), (e) => e.status === 404);
});

// ------------------------------------------------------------------ routes

test('routes: health, doctor, settings, observe, act, 404 / 405, errors as JSON', async (t) => {
  const { port, engine } = await serve(t);
  const h = (await request(port, 'GET', '/v1/health')).json;
  assert.deepEqual(h, { ok: true, version: '9.9.9-test', protocol: 1, driver: 'fake', model: 'fake:model', live: false, input: 'dry-run', busy: false });
  assert.equal((await request(port, 'GET', '/v1/doctor')).json.brain, 'fake:model');
  assert.equal((await request(port, 'GET', '/v1/settings')).json.confirmTimeoutMs, 30_000);

  const ws = await events(port);
  const s = await request(port, 'POST', '/v1/settings', { body: { model: 'other:model', live: true } });
  assert.equal(s.status, 200);
  assert.equal(s.json.model, 'other:model');
  assert.equal((await ws.next('settings')).settings.live, true);
  assert.equal((await request(port, 'POST', '/v1/settings', { body: { colour: 'red' } })).status, 400);
  assert.equal((await request(port, 'POST', '/v1/settings', { body: { live: 'yes' } })).status, 400);
  const bad = await request(port, 'POST', '/v1/settings', { body: { model: 'nope' } });
  assert.deepEqual([bad.status, bad.json], [400, { error: 'Unknown model nope.' }], 'the engine\'s own 400');
  assert.equal((await request(port, 'POST', '/v1/settings', { body: Buffer.from('{oops'), headers: { 'content-type': 'application/json' } })).status, 400);

  const o = (await request(port, 'GET', '/v1/observe')).json;
  assert.deepEqual(o, { png: Buffer.from('PNG!').toString('base64'), width: 10, height: 5, screen: { x: 0, y: 0, width: 20, height: 10 } });

  const a = await request(port, 'POST', '/v1/act', { body: { commands: 'click 1 2', input: 'drive' } });
  assert.deepEqual(a.json, { live: true, results: [{ line: 'click 1 2', verdict: 'run' }] }, 'live is on now');
  assert.equal((await request(port, 'POST', '/v1/act', { body: {} })).status, 400);

  assert.equal((await request(port, 'GET', '/v1/nope')).status, 404);
  const m = await request(port, 'DELETE', '/v1/tasks');
  assert.equal(m.status, 405);
  assert.ok(m.json.error);
  assert.equal((await request(port, 'GET', '/v1/tasks/t_missing')).status, 404);
  assert.equal((await request(port, 'POST', '/v1/tasks/t_missing/stop')).status, 404);
  assert.equal((await request(port, 'POST', '/v1/confirm', { body: { id: 'c_missing', allow: true } })).status, 404);
  assert.equal((await request(port, 'POST', '/v1/tasks', { body: { text: '  ' } })).status, 400);
  assert.equal((await request(port, 'POST', '/v1/tasks', { body: { text: 'x', input: 'teleport' } })).status, 400);
  assert.equal((await request(port, 'POST', '/v1/tasks', { body: { text: 'x', input: 'background' } })).status, 400, 'background needs targetApp');
  assert.equal(engine.calls.run.length, 0);
  ws.terminate();
});

test('body too large: 413', async (t) => {
  const { port } = await serve(t);
  const big = Buffer.from(JSON.stringify({ text: 'x'.repeat(1 << 20) }));
  const r = await request(port, 'POST', '/v1/tasks', { body: big, headers: { 'content-type': 'application/json' } });
  assert.equal(r.status, 413);
  assert.match(r.json.error, /too large/);
});

// ------------------------------------------------------------------ tasks

test('a task runs and reports over the WebSocket: hello, task, state, step, target', async (t) => {
  const { port, engine } = await serve(t);
  const ws = await events(port);
  const hello = await ws.next('hello');
  assert.equal(hello.protocol, 1);
  assert.equal(hello.version, '9.9.9-test');
  assert.deepEqual(hello.tasks, []);
  assert.equal(hello.settings.model, 'fake:model');
  assert.ok(hello.at);
  assert.equal((await ws.next('state')).phase, 'idle');

  const r = await request(port, 'POST', '/v1/tasks', { body: { text: 'quick look around', mode: 'read', maxSteps: 3 } });
  assert.equal(r.status, 202);
  const { id } = r.json;
  await ws.next(taskIs(id, 'queued'));
  await ws.next(taskIs(id, 'running'));
  assert.equal((await ws.next((m) => m.type === 'state' && m.phase === 'working')).taskId, id);
  assert.equal((await ws.next((m) => m.type === 'state' && m.phase === 'thinking')).taskId, id);
  assert.deepEqual((await ws.next('target')), { type: 'target', taskId: id, x: 3, y: 4, action: 'click 3 4', phase: 'aim', at: ws.seen().find((m) => m.type === 'target').at });
  const step = await ws.next('step');
  assert.deepEqual([step.taskId, step.step, step.thought, step.actions, step.live], [id, 1, 'looking at quick', ['click 3 4'], false]);
  const done = (await ws.next(taskIs(id, 'done'))).task;
  assert.equal(done.output, 'did: quick look around');
  assert.equal(done.mode, 'read');
  assert.equal(done.model, 'fake:model');
  assert.equal(done.steps.length, 1);
  assert.ok(done.createdAt && done.startedAt && done.endedAt);
  assert.equal((await ws.next((m) => m.type === 'state' && m.phase === 'done')).message, 'did: quick look around');
  assert.deepEqual(engine.calls.run[0], { text: 'quick look around', input: 'dry-run', mode: 'read', model: 'fake:model', targetApp: undefined, maxSteps: 3 });
  for (const m of ws.seen()) assert.ok(m.type && m.at, `every message has type and at: ${JSON.stringify(m)}`);

  const got = (await request(port, 'GET', `/v1/tasks/${id}`)).json;
  assert.equal(got.status, 'done');
  // A WebSocket task is answered with a task event; a thrown engine error is an error task.
  ws.send({ type: 'task', text: 'throw it' });
  const err = (await ws.next((m) => m.type === 'task' && m.task.text === 'throw it' && m.task.status === 'error')).task;
  assert.equal(err.error, 'boom');
  ws.send({ type: 'ping' });
  await ws.next('pong');
  ws.send({ type: 'teleport' });
  assert.equal((await ws.next((m) => m.type === 'log' && /Unknown message type/.test(m.message))).level, 'warn');
  ws.terminate();
});

test('queue: one task at a time, in order; the list is newest first', async (t) => {
  const { port, engine } = await serve(t);
  const a = (await request(port, 'POST', '/v1/tasks', { body: { text: 'block A' } })).json.id;
  const b = (await request(port, 'POST', '/v1/tasks', { body: { text: 'quick B' } })).json.id;
  await waitFor(() => engine.waiting('block A'));
  assert.equal((await request(port, 'GET', `/v1/tasks/${b}`)).json.status, 'queued', 'the second waits in line');
  assert.equal((await request(port, 'GET', '/v1/health')).json.busy, true);
  assert.deepEqual((await request(port, 'GET', '/v1/tasks')).json.tasks.map((x) => x.id), [b, a]);
  engine.release('block A');
  await waitFor(async () => (await request(port, 'GET', `/v1/tasks/${b}`)).json.status === 'done');
  assert.equal((await request(port, 'GET', `/v1/tasks/${a}`)).json.output, 'released');
  assert.deepEqual(engine.calls.run.map((r) => r.text), ['block A', 'quick B']);
});

test('the task list keeps the last 50', async (t) => {
  const { port } = await serve(t);
  let last;
  for (let i = 0; i < 53; i++) last = (await request(port, 'POST', '/v1/tasks', { body: { text: `quick ${i}` } })).json.id;
  await waitFor(async () => (await request(port, 'GET', `/v1/tasks/${last}`)).json.status === 'done');
  const list = (await request(port, 'GET', '/v1/tasks')).json.tasks;
  assert.equal(list.length, 50);
  assert.equal(list[0].text, 'quick 52');
  assert.equal(list[49].text, 'quick 3');
});

test('stop one task, stop all (HTTP and WebSocket)', async (t) => {
  const { port, engine } = await serve(t);
  const ws = await events(port);
  const a = (await request(port, 'POST', '/v1/tasks', { body: { text: 'block A' } })).json.id;
  await waitFor(() => engine.waiting('block A'));
  assert.deepEqual((await request(port, 'POST', `/v1/tasks/${a}/stop`)).json, { ok: true });
  await ws.next(taskIs(a, 'stopped'));
  assert.equal((await ws.next((m) => m.type === 'state' && m.taskId === a && m.phase !== 'working' && m.phase !== 'thinking')).phase, 'idle');

  const b = (await request(port, 'POST', '/v1/tasks', { body: { text: 'block B' } })).json.id;
  const c = (await request(port, 'POST', '/v1/tasks', { body: { text: 'block C' } })).json.id;
  await waitFor(() => engine.waiting('block B'));
  assert.deepEqual((await request(port, 'POST', '/v1/stop')).json, { ok: true, stopped: 2 });
  await ws.next(taskIs(b, 'stopped'));
  await ws.next(taskIs(c, 'stopped'));
  assert.ok(!engine.calls.run.some((r) => r.text === 'block C'), 'a queued task never starts');

  const d = (await request(port, 'POST', '/v1/tasks', { body: { text: 'block D' } })).json.id;
  await waitFor(() => engine.waiting('block D'));
  ws.send({ type: 'stop' });
  await ws.next(taskIs(d, 'stopped'));
  const e = (await request(port, 'POST', '/v1/tasks', { body: { text: 'block E' } })).json.id;
  await waitFor(() => engine.waiting('block E'));
  ws.send({ type: 'stop', taskId: e });
  await ws.next(taskIs(e, 'stopped'));
  assert.deepEqual((await request(port, 'POST', '/v1/stop')).json, { ok: true, stopped: 0 });
  ws.terminate();
});

// ------------------------------------------------------------------ confirmations

test('confirm over the WebSocket: the task waits, then goes on', async (t) => {
  const { port } = await serve(t);
  const ws = await events(port);
  const id = (await request(port, 'POST', '/v1/tasks', { body: { text: 'confirm send it' } })).json.id;
  const c = await ws.next('confirm');
  assert.deepEqual([c.taskId, c.action, c.reason, c.x, c.y, c.timeoutMs], [id, 'click 5 6', 'it sends a message', 5, 6, 30_000]);
  await ws.next(taskIs(id, 'waiting'));
  assert.equal((await ws.next((m) => m.type === 'state' && m.phase === 'waiting')).taskId, id);
  ws.send({ type: 'confirm', id: c.id, allow: true });
  assert.deepEqual(await ws.next('confirm-resolved'), { type: 'confirm-resolved', id: c.id, allow: true, by: 'human', at: ws.seen().find((m) => m.type === 'confirm-resolved').at });
  assert.equal((await ws.next(taskIs(id, 'done'))).task.output, 'allowed');
  ws.terminate();
});

test('confirm over HTTP, and no answer in time = cancelled', async (t) => {
  const { port } = await serve(t, { server: { confirmTimeoutMs: 60 } });
  const ws = await events(port);
  const a = (await request(port, 'POST', '/v1/tasks', { body: { text: 'confirm one' } })).json.id;
  const c = await ws.next('confirm');
  assert.equal(c.timeoutMs, 60);
  assert.equal((await request(port, 'POST', '/v1/confirm', { body: { id: c.id, allow: 'yes' } })).status, 400);
  assert.deepEqual((await request(port, 'POST', '/v1/confirm', { body: { id: c.id, allow: false } })).json, { ok: true });
  assert.equal((await ws.next('confirm-resolved')).by, 'human');
  const ta = (await ws.next(taskIs(a, 'approval'))).task;
  assert.equal(ta.output, 'declined');

  const b = (await request(port, 'POST', '/v1/tasks', { body: { text: 'confirm two' } })).json.id;
  const c2 = await ws.next('confirm');
  const r = await ws.next('confirm-resolved');
  assert.deepEqual([r.id, r.allow, r.by], [c2.id, false, 'timeout']);
  assert.equal((await ws.next(taskIs(b, 'approval'))).task.output, 'declined');
  assert.equal((await request(port, 'POST', '/v1/confirm', { body: { id: c2.id, allow: true } })).status, 404, 'too late');
  ws.terminate();
});

test('stopping a task that waits for a confirmation resolves it as stop', async (t) => {
  const { port } = await serve(t);
  const ws = await events(port);
  const id = (await request(port, 'POST', '/v1/tasks', { body: { text: 'confirm three' } })).json.id;
  const c = await ws.next('confirm');
  await request(port, 'POST', `/v1/tasks/${id}/stop`);
  const r = await ws.next('confirm-resolved');
  assert.deepEqual([r.id, r.allow, r.by], [c.id, false, 'stop']);
  await ws.next(taskIs(id, 'stopped'));
  ws.terminate();
});

test('the engine\'s confirmTimeoutMs setting is the default', async (t) => {
  const { port } = await serve(t, { settings: { confirmTimeoutMs: 40 } });
  const ws = await events(port);
  await request(port, 'POST', '/v1/tasks', { body: { text: 'confirm four' } });
  assert.equal((await ws.next('confirm')).timeoutMs, 40);
  assert.equal((await ws.next('confirm-resolved')).by, 'timeout');
  ws.terminate();
});

// ------------------------------------------------------------------ pause / resume, live input

test('pause and resume; in drive input a pause is a takeover', async (t) => {
  const { port, engine } = await serve(t, { settings: { live: true } });
  const ws = await events(port);
  const a = (await request(port, 'POST', '/v1/tasks', { body: { text: 'pause A', input: 'background', targetApp: 'Notes' } })).json.id;
  await waitFor(() => engine.waiting('pause A'));
  ws.send({ type: 'pause' });
  await ws.next(taskIs(a, 'paused'));
  assert.equal((await ws.next((m) => m.type === 'state' && m.phase === 'paused')).taskId, a);
  engine.release('pause A');
  await sleep(40);
  assert.equal((await request(port, 'GET', `/v1/tasks/${a}`)).json.status, 'paused', 'held while paused');
  ws.send({ type: 'resume' });
  await ws.next(taskIs(a, 'running'));
  const done = (await ws.next(taskIs(a, 'done'))).task;
  assert.deepEqual([done.output, done.input, done.targetApp, done.downgraded], ['went on', 'background', 'Notes', undefined]);

  const b = (await request(port, 'POST', '/v1/tasks', { body: { text: 'pause B', input: 'drive' } })).json.id;
  await waitFor(() => engine.waiting('pause B'));
  ws.send({ type: 'pause' });
  await ws.next(taskIs(b, 'took-over'));
  ws.terminate();
});

test('background / drive without live input run as a dry run, marked downgraded', async (t) => {
  const { port, engine } = await serve(t);
  const id = (await request(port, 'POST', '/v1/tasks', { body: { text: 'quick drive it', input: 'drive' } })).json.id;
  const task = await waitFor(async () => { const x = (await request(port, 'GET', `/v1/tasks/${id}`)).json; return x.status === 'done' && x; });
  assert.equal(task.input, 'dry-run');
  assert.equal(task.downgraded, true);
  assert.equal(engine.calls.run[0].input, 'dry-run');
  const a = await request(port, 'POST', '/v1/act', { body: { commands: 'click 1 2', input: 'drive' } });
  assert.equal(a.json.live, false);
  assert.equal(engine.calls.act[0].input, 'dry-run');
});

// ------------------------------------------------------------------ voice

test('voice: transcript event, ?run=1 starts a task, wrong type is 415', async (t) => {
  const { port, engine } = await serve(t);
  const ws = await events(port);
  const audio = Buffer.from('RIFF....WAVEfake');
  const plain = await request(port, 'POST', '/v1/voice', { body: audio, headers: { 'content-type': 'audio/wav' } });
  assert.deepEqual(plain.json, { text: 'quick open the settings' });
  assert.deepEqual((await ws.next('transcript')).text, 'quick open the settings');
  assert.deepEqual(engine.calls.transcribe[0], { size: audio.length, mime: 'audio/wav' });
  assert.equal(engine.calls.run.length, 0, 'no task without run=1');

  const r = await request(port, 'POST', '/v1/voice?run=1&input=drive', { body: audio, headers: { 'content-type': 'audio/webm;codecs=opus' } });
  assert.equal(r.json.text, 'quick open the settings');
  assert.ok(r.json.taskId);
  const done = (await ws.next(taskIs(r.json.taskId, 'done'))).task;
  assert.equal(done.text, 'quick open the settings');
  assert.equal(done.downgraded, true, 'drive without live input');
  assert.equal(engine.calls.transcribe[1].mime, 'audio/webm');

  assert.equal((await request(port, 'POST', '/v1/voice', { body: audio, headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await request(port, 'POST', '/v1/voice', { body: Buffer.alloc(0), headers: { 'content-type': 'audio/ogg' } })).status, 400);
  assert.equal((await request(port, 'POST', '/v1/voice?input=teleport', { body: audio, headers: { 'content-type': 'audio/ogg' } })).status, 400);
  ws.terminate();
});

// ------------------------------------------------------------------ the server itself

test('the events socket: oversize messages close with 1009, fragmented JSON works', async (t) => {
  const { port } = await serve(t);
  const ws = await events(port);
  await ws.next('hello');
  ws.socket.write(encodeFrame(OP.TEXT, '{"type":', { fin: false, mask: true }));
  ws.socket.write(encodeFrame(OP.CONTINUATION, '"ping"}', { mask: true }));
  await ws.next('pong');
  ws.send('x'.repeat((1 << 20) + 1));
  assert.equal((await ws.closed).code, 1009);
});

test('close() stops running work, says goodbye to sockets and frees the port; a busy port is a clear error', async (t) => {
  const engine = fakeEngine();
  const srv = await startServer({ engine, port: 0, token: TOKEN });
  await assert.rejects(startServer({ engine, port: srv.port, token: TOKEN }), /already in use/);
  const ws = await events(srv.port);
  const id = (await request(srv.port, 'POST', '/v1/tasks', { body: { text: 'block forever' } })).json.id;
  await waitFor(() => engine.waiting('block forever'));
  await srv.close();
  assert.equal((await ws.closed).code, 1001);
  assert.ok(ws.seen().some(taskIs(id, 'stopped')));
  await assert.rejects(request(srv.port, 'GET', '/v1/health'), /ECONNREFUSED/);
  await assert.rejects(startServer({ engine, port: 0 }), /token/);
});
