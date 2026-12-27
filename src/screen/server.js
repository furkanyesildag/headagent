// The screen agent's brain as a local server (spec/screen-protocol.md): HTTP for requests, a
// WebSocket (/v1/events) for what happens. This file is transport and bookkeeping only: the task
// line, confirmations, pause / stop and who may connect. The real work (looking, deciding,
// acting, transcribing) goes through an injected engine, so the tests run it with a fake one.
//
// Who may connect: the token (constant-time compare), a Host header naming this machine (DNS
// rebinding) and, when a browser sends one, a local Origin. It listens on 127.0.0.1 unless told
// otherwise.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { configDir } from '../config.js';
import { acceptWebSocket, heartbeat, rejectUpgrade } from './ws.js';

export const PROTOCOL = 1;
const JSON_LIMIT = 1 << 20;
const VOICE_LIMIT = 25 << 20;
const KEEP_TASKS = 50;
const CONFIRM_TIMEOUT_MS = 30_000;
const HEARTBEAT_MS = 30_000;
const INPUTS = ['dry-run', 'background', 'drive'];
const MODES = ['read', 'check', 'write', 'yolo'];
const PHASES = ['idle', 'listening', 'thinking', 'working', 'paused', 'waiting', 'error', 'done'];
const FINAL = new Set(['done', 'failed', 'approval', 'took-over', 'out-of-steps', 'stopped', 'error']);
const AUDIO = ['audio/wav', 'audio/webm', 'audio/ogg', 'audio/mpeg'];
const SETTINGS = ['live', 'model', 'decider', 'input', 'targetApp', 'confirmTimeoutMs'];

// ------------------------------------------------------------------ the token

export const tokenPath = (env = process.env) => join(configDir(env), 'screen-token');

/** HEADAGENT_SCREEN_TOKEN, else <config dir>/screen-token, created (mode 0600) on first use. */
export function loadOrCreateToken(env = process.env) {
  const fromEnv = (env.HEADAGENT_SCREEN_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  const p = tokenPath(env);
  const read = () => { try { return readFileSync(p, 'utf8').trim(); } catch { return ''; } };
  const existing = read();
  if (existing) return existing;
  mkdirSync(configDir(env), { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString('hex');
  try {
    writeFileSync(p, token + '\n', { mode: 0o600, flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    // Another process made it first (keep theirs), or it is there but empty (fill it).
    const theirs = read();
    if (theirs) return theirs;
    writeFileSync(p, token + '\n', { mode: 0o600 });
  }
  return token;
}

// ------------------------------------------------------------------ helpers

const now = () => new Date().toISOString();
const sha = (s) => createHash('sha256').update(String(s)).digest();
const httpError = (status, message) => Object.assign(new Error(message), { status });
const newId = (prefix) => `${prefix}_${randomBytes(6).toString('hex')}`;
const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);
const firstLine = (s) => String(s || '').trim().split('\n')[0].slice(0, 200);

// Wait for `p`, but no longer than `ms` (and leave no timer behind).
function within(p, ms) {
  let t;
  return Promise.race([p, new Promise((r) => { t = setTimeout(r, ms); })]).finally(() => clearTimeout(t));
}

/**
 * Read a body, refusing (413) past `limit`. The refusal waits until the client has sent the rest
 * (dropped as it comes): answering and closing while it still writes resets the connection, and
 * the client never sees the 413. A flood, or a client that stalls, is not waited for.
 */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; let timer = null; const parts = [];
    const answer = () => { clearTimeout(timer); reject(httpError(413, `Body too large (at most ${limit} bytes).`)); };
    const refuse = () => { parts.length = 0; timer = setTimeout(answer, 2000); };
    if (Number(req.headers['content-length']) > limit) refuse();
    req.on('data', (c) => {
      size += c.length;
      if (timer) { if (size > limit * 2 + (1 << 20)) { answer(); req.destroy(); } return; }
      if (size > limit) refuse(); else parts.push(c);
    });
    req.on('end', () => { if (timer) answer(); else resolve(Buffer.concat(parts)); });
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.on('close', () => reject(httpError(400, 'The request was cut off.')));
  });
}

async function readJson(req) {
  const buf = await readBody(req, JSON_LIMIT);
  if (!buf.length) return {};
  let v;
  try { v = JSON.parse(buf.toString('utf8')); } catch { throw httpError(400, 'The body is not valid JSON.'); }
  if (!isObject(v)) throw httpError(400, 'The body must be a JSON object.');
  return v;
}

const originOk = (o) => o === 'null' || /^file:\/\//i.test(o) || /^app:\/\//i.test(o) || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(o);

// ------------------------------------------------------------------ the server

/**
 * Start the server. Resolves once it listens: { url, port, close }.
 *   engine            does the work (see the contract in the tests' fakeEngine and the spec)
 *   token             required (loadOrCreateToken() gives the usual one)
 *   log(line, level)  where server-side notes go (also sent to clients as `log` events)
 *   confirmTimeoutMs  overrides the engine's settings().confirmTimeoutMs (else 30 s)
 */
export async function startServer({ engine, host = '127.0.0.1', port = 8765, token, log = () => {}, confirmTimeoutMs } = {}) {
  if (!engine) throw new Error('startServer needs an engine.');
  if (!token) throw new Error('startServer needs a token (see loadOrCreateToken).');
  const tokenHash = sha(token);

  const tasks = []; // newest first
  const runs = new Map(); // task id → { controller, control, maxSteps, stopped, tookOver }
  const queue = []; // task ids waiting, oldest first
  const confirms = new Map(); // confirmation id → { taskId, finish }
  const clients = new Set();
  const sockets = new Set();
  let current = null; // the running task's id
  let currentRun = null; // its promise, so close() can wait for it
  let phase = 'idle';
  let closing = false;
  let closed = null;
  let allowedHosts = new Set();

  // ---------------------------------------------------------------- events

  function broadcast(type, fields = {}) {
    const msg = { type, ...fields, at: now() };
    for (const c of clients) c.send(msg);
  }
  function say(level, message) {
    try { log(message, level); } catch { /* a logger must not break the server */ }
    broadcast('log', { level, message });
  }
  function setPhase(p, extra = {}) {
    phase = p;
    broadcast('state', { phase: p, ...extra });
  }
  const emitTask = (task) => broadcast('task', { task });
  const findTask = (id) => tasks.find((t) => t.id === id);

  async function settings() { return { ...(await engine.settings()) }; }
  async function confirmTimeout() {
    if (Number(confirmTimeoutMs) > 0) return Number(confirmTimeoutMs);
    try { const s = await settings(); if (Number(s.confirmTimeoutMs) > 0) return Number(s.confirmTimeoutMs); } catch { /* the default */ }
    return CONFIRM_TIMEOUT_MS;
  }

  // ---------------------------------------------------------------- tasks

  // Live input (background / drive) only when the human allowed it; otherwise a dry run, said so.
  function downgrade(task, s) {
    if (task.input !== 'dry-run' && !s.live) { task.input = 'dry-run'; task.downgraded = true; }
  }

  // Keep the last KEEP_TASKS; never drop one that is still queued or running.
  function prune() {
    for (let i = tasks.length - 1; tasks.length > KEEP_TASKS && i >= 0; i--) {
      if (FINAL.has(tasks[i].status)) { runs.delete(tasks[i].id); tasks.splice(i, 1); }
    }
  }

  async function newTask(body) {
    if (!isObject(body)) throw httpError(400, 'Expected a JSON object.');
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) throw httpError(400, 'text is required.');
    const s = await settings();
    const input = body.input ?? s.input ?? 'dry-run';
    if (!INPUTS.includes(input)) throw httpError(400, `input must be one of: ${INPUTS.join(', ')}.`);
    const mode = body.mode ?? 'write';
    if (!MODES.includes(mode)) throw httpError(400, `mode must be one of: ${MODES.join(', ')}.`);
    const model = body.model ?? s.model ?? null;
    if (model != null && typeof model !== 'string') throw httpError(400, 'model must be a string.');
    const targetApp = body.targetApp ?? s.targetApp ?? null;
    if (targetApp != null && typeof targetApp !== 'string') throw httpError(400, 'targetApp must be a string.');
    if (input === 'background' && !targetApp) throw httpError(400, 'background input needs targetApp (the app to act in).');
    const { maxSteps } = body;
    if (maxSteps != null && !(Number.isInteger(maxSteps) && maxSteps > 0 && maxSteps <= 1000)) throw httpError(400, 'maxSteps must be a whole number from 1 to 1000.');
    if (closing) throw httpError(503, 'The server is shutting down.');
    const task = { id: newId('t'), text, status: 'queued', input, mode, model, ...(targetApp ? { targetApp } : {}), createdAt: now(), steps: [] };
    downgrade(task, s);
    tasks.unshift(task);
    runs.set(task.id, { controller: new AbortController(), control: { paused: false }, maxSteps: maxSteps ?? undefined, stopped: false, tookOver: false });
    queue.push(task.id);
    prune();
    emitTask(task);
    say('info', `task ${task.id} queued: ${firstLine(text)}${task.downgraded ? ' (live input is off: a dry run)' : ''}`);
    pump();
    return task;
  }

  // One task at a time, first come first served.
  function pump() {
    if (current || closing) return;
    const id = queue.shift();
    if (!id) return;
    const task = findTask(id);
    if (!task) { pump(); return; }
    current = id;
    currentRun = runTask(task).finally(() => { current = null; currentRun = null; pump(); });
  }

  async function runTask(task) {
    const r = runs.get(task.id);
    let result = null; let error = null;
    try {
      downgrade(task, await settings()); // live may have been turned off while it waited
    } catch { /* keep what it had */ }
    if (!r.stopped) {
      task.status = 'running';
      task.startedAt = now();
      emitTask(task);
      setPhase('working', { taskId: task.id });
      try {
        result = await engine.run(
          { text: task.text, input: task.input, mode: task.mode, model: task.model ?? undefined, targetApp: task.targetApp, maxSteps: r.maxSteps },
          { signal: r.controller.signal, control: r.control, onEvent: (e) => onEngineEvent(task, e), confirm: (c) => askHuman(task, c) },
        );
      } catch (e) { error = e; }
    }
    resolveConfirms(task.id, 'stop');
    if (isObject(result)) {
      if (result.output != null) task.output = String(result.output);
      if (result.error) task.error = String(result.error);
      if (result.model) task.model = result.model;
      if (result.downgraded) { task.downgraded = true; task.input = result.input || 'dry-run'; }
    }
    if (r.tookOver) task.status = 'took-over';
    else if (r.stopped) task.status = 'stopped';
    else if (error) { task.status = error.name === 'AbortError' ? 'stopped' : 'error'; task.error = error.message; }
    else task.status = FINAL.has(result?.status) ? result.status : result?.ok ? 'done' : 'failed';
    task.endedAt = now();
    emitTask(task);
    const p = task.status === 'done' ? 'done' : task.status === 'stopped' || task.status === 'took-over' ? 'idle' : 'error';
    setPhase(p, { taskId: task.id, message: firstLine(task.status === 'error' ? task.error : task.output) || task.status });
    say(task.status === 'error' ? 'error' : 'info', `task ${task.id} ${task.status}`);
    prune();
  }

  function onEngineEvent(task, e) {
    if (!isObject(e) || FINAL.has(task.status)) return; // late news from a finished task is dropped
    if (e.type === 'step') {
      const step = { step: e.step, thought: String(e.thought ?? ''), actions: Array.isArray(e.actions) ? e.actions.map(String) : [], live: Boolean(e.live) };
      task.steps.push(step);
      broadcast('step', { taskId: task.id, ...step });
    } else if (e.type === 'target') {
      broadcast('target', { taskId: task.id, x: e.x, y: e.y, action: e.action, phase: e.phase });
    } else if (e.type === 'state' && PHASES.includes(e.phase)) {
      setPhase(e.phase, { taskId: task.id, ...(e.message ? { message: String(e.message) } : {}) });
    }
  }

  function stopTask(id) {
    const task = findTask(id);
    if (!task) return false;
    const r = runs.get(id);
    const qi = queue.indexOf(id);
    if (qi >= 0) {
      queue.splice(qi, 1);
      r.stopped = true;
      task.status = 'stopped';
      task.endedAt = now();
      emitTask(task);
      return true;
    }
    if (current === id && !r.stopped) {
      r.stopped = true;
      r.controller.abort();
      resolveConfirms(id, 'stop');
      return true;
    }
    return false;
  }

  function stopAll() {
    let n = 0;
    for (const id of [...queue]) if (stopTask(id)) n++;
    if (current && stopTask(current)) n++;
    if (n && !current) setPhase('idle', { message: 'stopped' });
    if (n) say('info', `stopped ${n} task${n === 1 ? '' : 's'}`);
    return n;
  }

  // The human touched the mouse or keyboard. In drive input that is a takeover: the task ends.
  function pause() {
    if (!current) return;
    const task = findTask(current); const r = runs.get(current);
    if (task.input === 'drive') {
      if (r.stopped) return;
      r.tookOver = true; r.stopped = true;
      r.controller.abort();
      resolveConfirms(task.id, 'stop');
      say('info', `task ${task.id}: you took over`);
      return;
    }
    r.control.paused = true;
    if (task.status === 'running') { task.status = 'paused'; emitTask(task); setPhase('paused', { taskId: task.id }); }
  }

  function resume() {
    if (!current) return;
    const task = findTask(current); const r = runs.get(current);
    r.control.paused = false;
    if (task.status === 'paused') { task.status = 'running'; emitTask(task); setPhase('working', { taskId: task.id }); }
  }

  // ---------------------------------------------------------------- confirmations

  async function askHuman(task, c = {}) {
    const r = runs.get(task.id);
    if (!r || r.stopped || closing || r.controller.signal.aborted) return false;
    const timeoutMs = await confirmTimeout();
    if (r.stopped || closing) return false;
    return new Promise((resolve) => {
      const id = newId('c');
      const signal = r.controller.signal;
      let timer;
      const onAbort = () => finish(false, 'stop');
      function finish(allow, by) {
        if (!confirms.has(id)) return;
        confirms.delete(id);
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        broadcast('confirm-resolved', { id, allow, by });
        if (by !== 'stop' && task.status === 'waiting') {
          task.status = r.control.paused ? 'paused' : 'running';
          emitTask(task);
          setPhase(r.control.paused ? 'paused' : 'working', { taskId: task.id });
        }
        resolve(allow);
      }
      const event = {
        id, taskId: task.id, action: String(c.action ?? ''), reason: String(c.reason ?? ''), timeoutMs,
        ...(Number.isFinite(c.x) ? { x: c.x } : {}), ...(Number.isFinite(c.y) ? { y: c.y } : {}),
      };
      confirms.set(id, { taskId: task.id, finish, event, deadline: Date.now() + timeoutMs });
      timer = setTimeout(() => finish(false, 'timeout'), timeoutMs); // no answer = cancelled
      signal.addEventListener('abort', onAbort, { once: true });
      task.status = 'waiting';
      emitTask(task);
      setPhase('waiting', { taskId: task.id, message: String(c.action ?? '') });
      broadcast('confirm', event);
    });
  }

  function answerConfirm(id, allow) {
    if (typeof allow !== 'boolean') throw httpError(400, 'allow must be true or false.');
    const c = confirms.get(id);
    if (!c) throw httpError(404, 'No such confirmation waiting (answered, timed out or stopped).');
    c.finish(allow, 'human');
  }

  function resolveConfirms(taskId, by) {
    for (const c of [...confirms.values()]) if (c.taskId === taskId) c.finish(false, by);
  }

  // ---------------------------------------------------------------- HTTP

  async function health() {
    const s = await settings();
    let driver = null;
    try { const st = await engine.status(); driver = st?.driver?.id ?? st?.driver ?? null; } catch { /* unknown */ }
    return { ok: true, version: engine.version, protocol: PROTOCOL, driver, model: s.model ?? null, live: Boolean(s.live), input: s.input ?? 'dry-run', busy: Boolean(current) };
  }

  async function postSettings(req) {
    const body = await readJson(req);
    const unknown = Object.keys(body).filter((k) => !SETTINGS.includes(k));
    if (unknown.length) throw httpError(400, `Unknown setting: ${unknown.join(', ')} (known: ${SETTINGS.join(', ')}).`);
    if ('live' in body && typeof body.live !== 'boolean') throw httpError(400, 'live must be true or false.');
    if ('input' in body && !INPUTS.includes(body.input)) throw httpError(400, `input must be one of: ${INPUTS.join(', ')}.`);
    if ('confirmTimeoutMs' in body && !(Number.isFinite(body.confirmTimeoutMs) && body.confirmTimeoutMs > 0)) throw httpError(400, 'confirmTimeoutMs must be a positive number.');
    const next = await engine.updateSettings(body);
    broadcast('settings', { settings: next });
    return next;
  }

  async function observe(req, res) {
    const ac = new AbortController();
    res.on('close', () => ac.abort()); // the client gave up: so can the capture
    const f = await engine.observe({ signal: ac.signal });
    return { png: Buffer.from(f.png).toString('base64'), width: f.width, height: f.height, screen: f.screen };
  }

  async function act(req) {
    const body = await readJson(req);
    if (typeof body.commands !== 'string' || !body.commands.trim()) throw httpError(400, 'commands is required (one command a line).');
    const s = await settings();
    let input = body.input ?? s.input ?? 'dry-run';
    if (!INPUTS.includes(input)) throw httpError(400, `input must be one of: ${INPUTS.join(', ')}.`);
    if (input !== 'dry-run' && !s.live) input = 'dry-run';
    return engine.act(body.commands, { input });
  }

  async function voice(req, url) {
    const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!AUDIO.includes(mime)) throw httpError(415, `Send audio as ${AUDIO.join(', ')}.`);
    const run = ['1', 'true', 'yes'].includes(url.searchParams.get('run'));
    const input = url.searchParams.get('input') || undefined;
    if (input && !INPUTS.includes(input)) throw httpError(400, `input must be one of: ${INPUTS.join(', ')}.`);
    const buf = await readBody(req, VOICE_LIMIT);
    if (!buf.length) throw httpError(400, 'No audio in the body.');
    const busy = Boolean(current);
    if (!busy) setPhase('thinking', { message: 'Listening to what you said' });
    let text;
    try {
      text = String((await engine.transcribe(buf, { mime }))?.text ?? '').trim();
    } finally {
      if (!busy && !current && phase === 'thinking') setPhase('idle');
    }
    broadcast('transcript', { text, final: true });
    if (!run || !text) return { text };
    const task = await newTask({ text, ...(input ? { input } : {}) });
    return { text, taskId: task.id };
  }

  const ROUTES = [
    ['GET', /^\/v1\/health$/, () => health()],
    ['GET', /^\/v1\/doctor$/, () => engine.status()],
    ['POST', /^\/v1\/agents\/connect$/, async (req) => {
      if (!engine.connectAgents) throw httpError(404, 'Not supported.');
      return engine.connectAgents((await readJson(req)).agents);
    }],
    ['GET', /^\/v1\/settings$/, () => settings()],
    ['POST', /^\/v1\/settings$/, (req) => postSettings(req)],
    ['GET', /^\/v1\/observe$/, (req, res) => observe(req, res)],
    ['POST', /^\/v1\/tasks$/, async (req) => [202, { id: (await newTask(await readJson(req))).id }]],
    ['GET', /^\/v1\/tasks$/, () => ({ tasks: tasks.slice(0, KEEP_TASKS) })],
    ['GET', /^\/v1\/tasks\/([^/]+)$/, (req, res, url, m) => findTask(m[1]) || Promise.reject(httpError(404, 'No such task.'))],
    ['POST', /^\/v1\/tasks\/([^/]+)\/stop$/, (req, res, url, m) => { if (!findTask(m[1])) throw httpError(404, 'No such task.'); stopTask(m[1]); return { ok: true }; }],
    ['POST', /^\/v1\/stop$/, () => ({ ok: true, stopped: stopAll() })],
    ['POST', /^\/v1\/act$/, (req) => act(req)],
    ['POST', /^\/v1\/confirm$/, async (req) => { const b = await readJson(req); answerConfirm(b.id, b.allow); return { ok: true }; }],
    ['POST', /^\/v1\/voice$/, (req, res, url) => voice(req, url)],
  ];

  const hostOk = (h) => allowedHosts.has(String(h || '').toLowerCase());
  function authorized(req, url) {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization || '');
    const given = m ? m[1] : url.searchParams.get('token');
    return Boolean(given) && timingSafeEqual(sha(given), tokenHash);
  }

  function sendJson(res, status, body, extra = {}) {
    if (res.headersSent) { res.end(); return; }
    const data = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(data), 'cache-control': 'no-store', ...extra });
    res.end(data);
  }

  async function onRequest(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const origin = req.headers.origin;
    // A browser at an allowed origin gets CORS headers, so a companion page can call the API.
    const cors = origin && originOk(origin) ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {};
    try {
      if (!hostOk(req.headers.host)) throw httpError(403, 'Forbidden: this server only answers to 127.0.0.1, localhost or [::1].');
      if (origin !== undefined && !originOk(origin)) throw httpError(403, 'Forbidden origin.');
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { ...cors, 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': 'authorization, content-type', 'access-control-max-age': '600' });
        res.end();
        return;
      }
      if (!authorized(req, url)) throw httpError(401, 'Missing or wrong token.');
      const matches = ROUTES.filter(([, re]) => re.test(url.pathname));
      if (!matches.length) throw httpError(404, `No such route: ${req.method} ${url.pathname}.`);
      const route = matches.find(([method]) => method === req.method);
      if (!route) throw httpError(405, `${url.pathname} takes ${matches.map(([m]) => m).join(' or ')}.`);
      const out = await route[2](req, res, url, route[1].exec(url.pathname));
      const [status, body] = Array.isArray(out) ? out : [200, out];
      sendJson(res, status, body ?? {}, cors);
    } catch (e) {
      const status = Number.isInteger(e.status) && e.status >= 400 && e.status < 600 ? e.status : 500;
      if (status >= 500) say('error', `${req.method} ${url.pathname}: ${e.message}`);
      // After a 413 the rest of the body is not wanted: close the connection once answered.
      sendJson(res, status, { error: e.message || 'Error' }, { ...cors, ...(status === 413 ? { connection: 'close' } : {}) });
    }
  }

  // ---------------------------------------------------------------- WebSocket

  function onUpgrade(req, socket, head) {
    socket.on('error', () => {});
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/v1/events') return rejectUpgrade(socket, 404, 'No such route.');
    if (!hostOk(req.headers.host)) return rejectUpgrade(socket, 403, 'Forbidden host.');
    const origin = req.headers.origin;
    if (origin !== undefined && !originOk(origin)) return rejectUpgrade(socket, 403, 'Forbidden origin.');
    if (!authorized(req, url)) return rejectUpgrade(socket, 401, 'Missing or wrong token.');
    if (closing) return rejectUpgrade(socket, 503, 'The server is shutting down.');
    const conn = acceptWebSocket(req, socket, head, { maxPayload: JSON_LIMIT });
    if (conn) onClient(conn);
  }

  async function onClient(conn) {
    conn.on('error', () => {});
    conn.on('message', (data, isBinary) => onClientMessage(conn, data, isBinary));
    heartbeat(conn, HEARTBEAT_MS);
    let s = {};
    try { s = await settings(); } catch (e) { s = { error: e.message }; }
    if (conn.readyState !== 1) return;
    // Snapshot and join in the same tick, so nothing falls between hello and the first event.
    // Confirmations still open, with the time they have left: a client that reconnects can answer them.
    const open = [...confirms.values()].map((c) => ({ ...c.event, timeoutMs: Math.max(0, c.deadline - Date.now()) }));
    conn.send({ type: 'hello', version: engine.version, protocol: PROTOCOL, settings: s, tasks: tasks.slice(0, KEEP_TASKS), confirms: open, at: now() });
    conn.send({ type: 'state', phase, ...(current ? { taskId: current } : {}), at: now() });
    clients.add(conn);
    conn.on('close', () => clients.delete(conn));
  }

  function onClientMessage(conn, data, isBinary) {
    const warn = (message) => conn.send({ type: 'log', level: 'warn', message, at: now() });
    if (isBinary) { warn('Binary messages are not understood: send JSON text.'); return; }
    let msg;
    try { msg = JSON.parse(data); } catch { warn('Not JSON.'); return; }
    if (!isObject(msg)) { warn('Expected a JSON object.'); return; }
    try {
      switch (msg.type) {
        case 'confirm': answerConfirm(msg.id, msg.allow); break;
        case 'stop':
          if (msg.taskId) { if (!stopTask(msg.taskId)) warn(`No such task running or waiting: ${msg.taskId}.`); } else stopAll();
          break;
        case 'pause': pause(); break;
        case 'resume': resume(); break;
        case 'task': newTask(msg).catch((e) => warn(e.message)); break; // answered by the task event
        case 'ping': conn.send({ type: 'pong', at: now() }); break;
        default: warn(`Unknown message type: ${msg.type}.`);
      }
    } catch (e) { warn(e.message); }
  }

  // ---------------------------------------------------------------- listen / close

  const server = http.createServer((req, res) => { onRequest(req, res); });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  server.on('upgrade', onUpgrade);
  server.on('clientError', (e, socket) => { if (!socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); });

  await new Promise((resolve, reject) => {
    const onError = (e) => {
      if (e.code === 'EADDRINUSE') reject(Object.assign(new Error(`Port ${port} on ${host} is already in use (another headagent screen serve?). Stop it, or pick another port with --port.`), { code: e.code }));
      else if (e.code === 'EACCES') reject(Object.assign(new Error(`Not allowed to listen on ${host}:${port}. Pick a port above 1024 with --port.`), { code: e.code }));
      else reject(e);
    };
    server.once('error', onError);
    server.listen(port, host, () => { server.off('error', onError); resolve(); });
  });
  server.on('error', (e) => say('error', `server: ${e.message}`));

  const bound = server.address().port;
  const wildcard = host === '0.0.0.0' || host === '::';
  const urlHost = wildcard ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host;
  // Also the explicit --host, so a server told to listen there can be reached by that name.
  allowedHosts = new Set([`127.0.0.1:${bound}`, `localhost:${bound}`, `[::1]:${bound}`, ...(wildcard ? [] : [`${urlHost.toLowerCase()}:${bound}`])]);

  async function close() {
    if (closed) return closed;
    closing = true;
    closed = (async () => {
      stopAll();
      if (currentRun) await within(currentRun, 3000); // give the engine a moment to wind down
      const serverClosed = new Promise((r) => server.close(() => r()));
      await within(Promise.all([...clients].map((c) => new Promise((r) => { c.once('close', r); c.close(1001, 'The server is shutting down.'); }))), 1000);
      for (const s of sockets) s.destroy();
      await serverClosed;
    })();
    return closed;
  }

  return { url: `http://${urlHost}:${bound}`, port: bound, close };
}
