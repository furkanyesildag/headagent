// Client for `headagent screen serve` (spec/screen-protocol.md, protocol 1).
//
// Everything that talks to the server lives in the main process: the token never reaches a
// renderer. This module is pure JavaScript with its I/O injected (fetch, WebSocket, timers), so the
// message handling and the reconnect logic are tested with plain node.
//
//   const c = new ScreenClient({ getToken: () => token });
//   c.on('status', (s) => …)  // { state: 'connecting' | 'connected' | 'reconnecting' | 'offline' | 'unauthorized' | 'no-token' | 'closed', attempt, retryInMs, error }
//   c.on('event', (msg) => …) // every server message, after it was applied to c.mirror
//   c.on('change', (mirror) => …)
//   c.connect();

import { EventEmitter } from 'node:events';
import { backoffDelay } from './backoff.js';

export const PROTOCOL = 1;
export const DEFAULT_PORT = 8765;
const MAX_TASKS = 50;
const MAX_LOGS = 200;

export class HttpError extends Error {
  constructor(message, status, data) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.data = data;
  }
}

/** True when an error means nothing listens there (so the app may start the brain itself). */
export function isOffline(err) {
  if (!err) return false;
  if (err instanceof HttpError) return false;
  const code = err.code || err.cause?.code || err.cause?.errors?.[0]?.code;
  return ['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENOTFOUND', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)
    || err.name === 'TimeoutError' || err.name === 'AbortError' || /fetch failed|ECONNREFUSED/.test(String(err.message));
}

export function emptyMirror() {
  return {
    version: null,
    protocol: null,
    settings: null,
    tasks: [],          // newest first
    phase: 'idle',
    phaseTaskId: null,
    message: null,
    confirms: [],       // raw `confirm` events still open, with receivedAt
    transcript: null,   // { text, final }
    lastTarget: null,   // last `target` event
    logs: [],
  };
}

function upsertTask(m, task) {
  if (!task || !task.id) return;
  const i = m.tasks.findIndex((t) => t.id === task.id);
  if (i === -1) {
    m.tasks.unshift({ steps: [], ...task });
    if (m.tasks.length > MAX_TASKS) m.tasks.length = MAX_TASKS;
    return;
  }
  const old = m.tasks[i];
  const steps = Array.isArray(task.steps) && task.steps.length >= (old.steps?.length || 0) ? task.steps : old.steps || [];
  m.tasks[i] = { ...old, ...task, steps };
}

/**
 * Apply one server message to the mirror (mutates and returns it). Unknown types are ignored,
 * so a newer server with more event types does not break the app.
 */
export function applyEvent(m, msg, now = Date.now()) {
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return m;
  switch (msg.type) {
    case 'hello': {
      m.version = msg.version ?? null;
      m.protocol = msg.protocol ?? null;
      if (msg.settings) m.settings = { ...msg.settings };
      if (Array.isArray(msg.tasks)) {
        m.tasks = msg.tasks.slice(0, MAX_TASKS).map((t) => ({ steps: [], ...t }));
      }
      if (Array.isArray(msg.confirms)) {
        // The server lists the confirmations still open, with the time each has left.
        m.confirms = msg.confirms.filter((c) => c && c.id).map((c) => ({ id: c.id, taskId: c.taskId, action: c.action, reason: c.reason, timeoutMs: c.timeoutMs, x: c.x, y: c.y, receivedAt: now }));
      } else {
        // An older server: keep the ones whose task still waits.
        const waiting = new Set(m.tasks.filter((t) => t.status === 'waiting').map((t) => t.id));
        m.confirms = m.confirms.filter((c) => !c.taskId || waiting.has(c.taskId));
      }
      break;
    }
    case 'state':
      m.phase = msg.phase || 'idle';
      m.phaseTaskId = msg.taskId ?? null;
      m.message = msg.message ?? null;
      break;
    case 'task':
      upsertTask(m, msg.task);
      break;
    case 'step': {
      const t = m.tasks.find((x) => x.id === msg.taskId);
      if (!t) break;
      const step = { step: msg.step, thought: msg.thought, actions: Array.isArray(msg.actions) ? msg.actions : [], live: Boolean(msg.live) };
      t.steps = Array.isArray(t.steps) ? t.steps : [];
      const i = t.steps.findIndex((s) => s.step === msg.step);
      if (i === -1) t.steps.push(step); else t.steps[i] = step;
      t.steps.sort((a, b) => (a.step ?? 0) - (b.step ?? 0));
      break;
    }
    case 'target':
      m.lastTarget = { taskId: msg.taskId, x: msg.x, y: msg.y, action: msg.action, phase: msg.phase, at: msg.at };
      break;
    case 'confirm':
      if (msg.id && !m.confirms.some((c) => c.id === msg.id)) {
        m.confirms.push({ id: msg.id, taskId: msg.taskId, action: msg.action, reason: msg.reason, timeoutMs: msg.timeoutMs, x: msg.x, y: msg.y, receivedAt: now });
      }
      break;
    case 'confirm-resolved':
      m.confirms = m.confirms.filter((c) => c.id !== msg.id);
      break;
    case 'transcript':
      m.transcript = { text: String(msg.text ?? ''), final: Boolean(msg.final) };
      break;
    case 'settings':
      if (msg.settings) m.settings = { ...(m.settings || {}), ...msg.settings };
      break;
    case 'log':
      m.logs.push({ level: msg.level, message: msg.message, at: msg.at });
      if (m.logs.length > MAX_LOGS) m.logs.splice(0, m.logs.length - MAX_LOGS);
      break;
    default:
      break;
  }
  return m;
}

export function eventsUrl({ host, port, token }) {
  return `ws://${host}:${port}/v1/events?token=${encodeURIComponent(token)}`;
}

export class ScreenClient extends EventEmitter {
  constructor({
    host = '127.0.0.1',
    port = DEFAULT_PORT,
    getToken = () => null,
    fetchImpl = globalThis.fetch,
    WebSocketImpl = globalThis.WebSocket,
    clock = { setTimeout, clearTimeout, setInterval, clearInterval, now: Date.now },
    random = Math.random,
    pingMs = 20_000,
    staleMs = 45_000,
    backoff = {},
  } = {}) {
    super();
    this.host = host;
    this.port = port;
    this.getToken = getToken;
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;
    this.clock = clock;
    this.random = random;
    this.pingMs = pingMs;
    this.staleMs = staleMs;
    this.backoffOpts = backoff;
    this.mirror = emptyMirror();
    this.ws = null;
    this.wanted = false;
    this.attempt = 0;
    this.status = { state: 'closed' };
    this.retryTimer = null;
    this.pingTimer = null;
    this.lastMessageAt = 0;
    this.gotHello = false;
  }

  get baseUrl() { return `http://${this.host}:${this.port}`; }

  get connected() { return this.status.state === 'connected'; }

  // ------------------------------------------------------------------ HTTP

  async request(method, path, { body, raw = false, contentType, timeoutMs = 15_000 } = {}) {
    const token = this.getToken();
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    let payload;
    if (body !== undefined) {
      if (raw) { payload = body; headers['content-type'] = contentType || 'application/octet-stream'; }
      else { payload = JSON.stringify(body); headers['content-type'] = 'application/json'; }
    }
    const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined;
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, { method, headers, body: payload, signal });
    const text = await res.text();
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch { data = { raw: text }; } }
    if (!res.ok) throw new HttpError(data?.error || `${res.status} ${res.statusText || ''}`.trim(), res.status, data);
    return data;
  }

  health() { return this.request('GET', '/v1/health', { timeoutMs: 3_000 }); }
  doctor() { return this.request('GET', '/v1/doctor'); }
  /** Wire headagent's MCP server into Claude Code / Codex (what `headagent setup` does). */
  connectAgents(agents) { return this.request('POST', '/v1/agents/connect', { body: { agents }, timeoutMs: 60_000 }); }
  getSettings() { return this.request('GET', '/v1/settings'); }
  setSettings(patch) { return this.request('POST', '/v1/settings', { body: patch }); }
  observe() { return this.request('GET', '/v1/observe', { timeoutMs: 30_000 }); }
  listTasks() { return this.request('GET', '/v1/tasks'); }
  getTask(id) { return this.request('GET', `/v1/tasks/${encodeURIComponent(id)}`); }

  startTask({ text, input, mode, model, targetApp, maxSteps } = {}) {
    const body = { text };
    if (input) body.input = input;
    if (mode) body.mode = mode;
    if (model) body.model = model;
    if (targetApp) body.targetApp = targetApp;
    if (maxSteps) body.maxSteps = maxSteps;
    return this.request('POST', '/v1/tasks', { body });
  }

  /** Send recorded speech. With run, the server also starts a task from what was said. */
  voice(bytes, { mime = 'audio/webm', run = true, input } = {}) {
    const q = new URLSearchParams();
    if (run) q.set('run', '1');
    if (run && input) q.set('input', input);
    const qs = q.toString();
    // The server takes audio/webm (also for webm;codecs=opus); strip parameters.
    const contentType = String(mime).split(';')[0].trim() || 'audio/webm';
    return this.request('POST', `/v1/voice${qs ? `?${qs}` : ''}`, { body: bytes, raw: true, contentType, timeoutMs: 120_000 });
  }

  // ------------------------------------------------------------------ actions (WS first, HTTP fallback)

  send(msg) {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1 || !this.gotHello) return false;
    try { ws.send(JSON.stringify(msg)); return true; } catch { return false; }
  }

  async stop(taskId) {
    if (this.send(taskId ? { type: 'stop', taskId } : { type: 'stop' })) return { ok: true, via: 'ws' };
    if (taskId) return this.request('POST', `/v1/tasks/${encodeURIComponent(taskId)}/stop`, { body: {} });
    return this.request('POST', '/v1/stop', { body: {} });
  }

  async answerConfirm(id, allow) {
    if (this.send({ type: 'confirm', id, allow: Boolean(allow) })) return { ok: true, via: 'ws' };
    return this.request('POST', '/v1/confirm', { body: { id, allow: Boolean(allow) } });
  }

  /** The human touched the mouse or keyboard. WebSocket only (the protocol has no HTTP route). */
  pause() { return this.send({ type: 'pause' }); }
  resume() { return this.send({ type: 'resume' }); }

  // ------------------------------------------------------------------ WebSocket

  setStatus(state, extra = {}) {
    this.status = { state, attempt: this.attempt, ...extra };
    this.emit('status', this.status);
  }

  connect() {
    this.wanted = true;
    if (this.ws) return;
    this.clearRetry();
    this.open();
  }

  /** Reconnect at once (after a token change or a server start). */
  reconnectNow() {
    this.attempt = 0;
    this.clearRetry();
    this.wanted = true;
    if (this.ws) { this.dropSocket(); }
    this.open();
  }

  close() {
    this.wanted = false;
    this.clearRetry();
    this.dropSocket();
    this.setStatus('closed');
  }

  clearRetry() {
    if (this.retryTimer) { this.clock.clearTimeout(this.retryTimer); this.retryTimer = null; }
  }

  dropSocket() {
    const ws = this.ws;
    this.ws = null;
    this.gotHello = false;
    if (this.pingTimer) { this.clock.clearInterval(this.pingTimer); this.pingTimer = null; }
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      try { ws.close(); } catch { /* already closed */ }
    }
  }

  open() {
    const token = this.getToken();
    if (!token) {
      this.scheduleRetry('no-token', 'No token yet: the server writes it on its first start.');
      return;
    }
    if (typeof this.WebSocketImpl !== 'function') {
      this.setStatus('closed', { error: 'This runtime has no WebSocket.' });
      return;
    }
    this.setStatus(this.attempt ? 'reconnecting' : 'connecting');
    let ws;
    try {
      ws = new this.WebSocketImpl(eventsUrl({ host: this.host, port: this.port, token }));
    } catch (e) {
      this.scheduleRetry('offline', e.message);
      return;
    }
    this.ws = ws;
    this.gotHello = false;
    ws.onopen = () => {
      this.lastMessageAt = this.clock.now();
      this.pingTimer = this.clock.setInterval(() => this.keepAlive(), this.pingMs);
    };
    ws.onmessage = (ev) => this.handleText(typeof ev?.data === 'string' ? ev.data : String(ev?.data ?? ''));
    ws.onerror = () => { /* onclose follows */ };
    ws.onclose = () => {
      const hadHello = this.gotHello;
      this.dropSocket();
      this.emit('disconnected', { hadHello });
      if (!this.wanted) return;
      if (hadHello) { this.scheduleRetry('reconnecting'); return; }
      // It never said hello: find out why, so the app can say it (or start the server).
      this.classify().then((why) => this.scheduleRetry(why.state, why.error));
    };
  }

  async classify() {
    try {
      await this.health();
      return { state: 'reconnecting' };
    } catch (e) {
      if (e instanceof HttpError && e.status === 401) return { state: 'unauthorized', error: 'The server refused the token.' };
      if (e instanceof HttpError) return { state: 'reconnecting', error: e.message };
      return { state: 'offline', error: e.message };
    }
  }

  scheduleRetry(state, error) {
    if (!this.wanted) return;
    const delay = backoffDelay(this.attempt, { random: this.random, ...this.backoffOpts });
    this.attempt += 1;
    this.setStatus(state, { retryInMs: delay, error });
    this.clearRetry();
    this.retryTimer = this.clock.setTimeout(() => { this.retryTimer = null; if (this.wanted && !this.ws) this.open(); }, delay);
  }

  keepAlive() {
    if (!this.ws) return;
    if (this.clock.now() - this.lastMessageAt > this.staleMs) {
      // Silent for too long: drop it and reconnect.
      const ws = this.ws;
      const onclose = ws.onclose;
      if (typeof onclose === 'function') onclose.call(ws, { code: 4000 });
      else this.dropSocket();
      return;
    }
    try { if (this.ws.readyState === 1) this.ws.send(JSON.stringify({ type: 'ping' })); } catch { /* close follows */ }
  }

  handleText(text) {
    this.lastMessageAt = this.clock.now();
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'pong') return;
    if (msg.type === 'hello') {
      this.gotHello = true;
      this.attempt = 0;
      applyEvent(this.mirror, msg, this.clock.now());
      this.setStatus('connected', { version: msg.version, protocol: msg.protocol });
      if (msg.protocol != null && msg.protocol !== PROTOCOL) {
        this.emit('warning', `The server speaks protocol ${msg.protocol}; this app speaks ${PROTOCOL}.`);
      }
    } else {
      applyEvent(this.mirror, msg, this.clock.now());
    }
    this.emit('event', msg);
    this.emit('change', this.mirror);
  }
}
