// A minimal WebSocket (RFC 6455), server and client, so the screen server stays dependency-free
// (Node 18 has no global WebSocket). No extensions (permessage-deflate is not offered), so any RSV
// bit set is a protocol error.
//
//   server  acceptWebSocket(req, socket, head)   from http.Server's 'upgrade' event
//   client  await connectWebSocket('ws://…')     masks its frames, as a client must
//
// A connection emits 'message' (text: string, isBinary: false | data: Buffer, isBinary: true),
// 'close' (code, reason), 'ping', 'pong', and 'error' only when someone listens for it.

import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const OP = { CONTINUATION: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };
export const CONNECTING = 0; export const OPEN = 1; export const CLOSING = 2; export const CLOSED = 3;
const CLOSE_WAIT_MS = 2000; // how long a peer gets to answer our close frame
const MAX_PENDING = 256; // messages kept for a 'message' listener that is not attached yet

/** Sec-WebSocket-Accept for a Sec-WebSocket-Key. */
export const acceptKey = (key) => createHash('sha1').update(key + GUID).digest('base64');

/** One frame. Clients mask (a random key each frame), servers do not. */
export function encodeFrame(opcode, payload = Buffer.alloc(0), { fin = true, mask = false } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  const ext = len < 126 ? 0 : len < 65536 ? 2 : 8;
  const head = Buffer.alloc(2 + ext + (mask ? 4 : 0));
  head[0] = (fin ? 0x80 : 0) | opcode;
  head[1] = (mask ? 0x80 : 0) | (ext === 0 ? len : ext === 2 ? 126 : 127);
  if (ext === 2) head.writeUInt16BE(len, 2);
  else if (ext === 8) head.writeBigUInt64BE(BigInt(len), 2);
  if (!mask) return Buffer.concat([head, data]);
  const key = randomBytes(4);
  key.copy(head, 2 + ext);
  const out = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) out[i] = data[i] ^ key[i & 3];
  return Buffer.concat([head, out]);
}

// Codes a peer may put in a close frame (1004-1006 and 1015 are reserved for reporting only).
const validCloseCode = (c) => (c >= 1000 && c <= 1003) || (c >= 1007 && c <= 1014) || (c >= 3000 && c <= 4999);

export class WebSocketConnection extends EventEmitter {
  constructor(socket, { server, maxPayload = 1 << 20, protocol = null } = {}) {
    super();
    this.socket = socket;
    this.protocol = protocol;
    this.readyState = OPEN;
    this._server = server;
    this._maxPayload = maxPayload;
    this._chunks = []; this._len = 0;
    this._frag = null;
    this._failed = false;
    this._closeSent = false;
    this._closeCode = null; this._closeReason = '';
    this._timer = null;
    this._pending = [];
    this._utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    socket.setNoDelay?.(true);
    socket.setTimeout?.(0);
    socket.on('data', (c) => this._onData(c));
    socket.on('end', () => socket.end());
    socket.on('error', (e) => { if (this.listenerCount('error')) this.emit('error', e); });
    socket.on('close', () => this._onSocketClose());
    // A message that arrives before anyone listens (the server's hello right after the
    // handshake) waits for the first 'message' listener instead of being lost.
    this.on('newListener', (ev) => { if (ev === 'message' && this._pending.length) process.nextTick(() => this._flush()); });
  }

  /** Send a string (text), a Buffer (binary) or anything else as JSON text. */
  send(data) {
    if (this.readyState !== OPEN) return false;
    if (typeof data === 'string') return this._frame(OP.TEXT, Buffer.from(data, 'utf8'));
    if (Buffer.isBuffer(data) || data instanceof Uint8Array) return this._frame(OP.BINARY, Buffer.from(data));
    return this._frame(OP.TEXT, Buffer.from(JSON.stringify(data), 'utf8'));
  }

  ping(data = '') { return this.readyState === OPEN && this._frame(OP.PING, Buffer.from(data).subarray(0, 125)); }

  /** Start the closing handshake; the socket is dropped if the peer does not answer in time. */
  close(code = 1000, reason = '') {
    if (this.readyState !== OPEN) return;
    this.readyState = CLOSING;
    this._sendClose(code, reason);
    this._dropLater();
  }

  /** Drop the connection now, without a closing handshake. */
  terminate() { this.socket.destroy(); }

  // ---------------------------------------------------------------- internals

  _frame(opcode, payload) {
    if (this.socket.destroyed || this.socket.writableEnded) return false;
    this.socket.write(encodeFrame(opcode, payload, { mask: !this._server }));
    return true;
  }

  _sendClose(code, reason) {
    if (this._closeSent) return;
    this._closeSent = true;
    let payload = Buffer.alloc(0);
    if (code) {
      const r = Buffer.from(String(reason || ''), 'utf8').subarray(0, 123); // a control frame holds 125 bytes
      payload = Buffer.alloc(2 + r.length);
      payload.writeUInt16BE(code, 0);
      r.copy(payload, 2);
    }
    this._frame(OP.CLOSE, payload);
  }

  _dropLater() {
    if (this._timer) return;
    this._timer = setTimeout(() => this.socket.destroy(), CLOSE_WAIT_MS);
    this._timer.unref?.();
  }

  // Fail the connection (RFC 6455 7.1.7): say why in a close frame, then hang up.
  _fail(code, reason) {
    this._failed = true;
    if (this._closeCode == null) { this._closeCode = code; this._closeReason = reason; }
    this.readyState = CLOSING;
    this._sendClose(code, reason);
    this.socket.end();
    this._dropLater();
    return false;
  }

  _onSocketClose() {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    clearTimeout(this._timer);
    this._pending = [];
    this.emit('close', this._closeCode ?? 1006, this._closeReason || '');
  }

  _peek(n) {
    if (this._chunks[0].length < n) this._chunks = [Buffer.concat(this._chunks)];
    return this._chunks[0].subarray(0, n);
  }

  _take(n) {
    const b = this._peek(n);
    const first = this._chunks[0];
    if (first.length === n) this._chunks.shift(); else this._chunks[0] = first.subarray(n);
    this._len -= n;
    return b;
  }

  _onData(chunk) {
    if (this._failed || !chunk.length) return;
    this._chunks.push(chunk); this._len += chunk.length;
    while (this._parseOne()) { /* one frame at a time */ }
  }

  _parseOne() {
    if (this._failed || this._len < 2) return false;
    const h = this._peek(Math.min(this._len, 14));
    const fin = (h[0] & 0x80) !== 0;
    const opcode = h[0] & 0x0f;
    const masked = (h[1] & 0x80) !== 0;
    if (h[0] & 0x70) return this._fail(1002, 'reserved bits set');
    // Clients must mask, servers must not (RFC 6455 5.1).
    if (masked !== this._server) return this._fail(1002, this._server ? 'client frames must be masked' : 'server frames must not be masked');
    const control = opcode >= 0x8;
    if (control ? opcode > OP.PONG : opcode > OP.BINARY) return this._fail(1002, `unknown opcode ${opcode}`);
    let len = h[1] & 0x7f;
    let off = 2;
    if (len === 126) {
      if (h.length < 4) return false;
      len = h.readUInt16BE(2); off = 4;
    } else if (len === 127) {
      if (h.length < 10) return false;
      const big = h.readBigUInt64BE(2);
      if (big > BigInt(this._maxPayload)) return this._fail(1009, 'message too big');
      len = Number(big); off = 10;
    }
    if (control && (!fin || len > 125)) return this._fail(1002, 'bad control frame');
    if (!control) {
      if (opcode === OP.CONTINUATION && !this._frag) return this._fail(1002, 'continuation without a message');
      if (opcode !== OP.CONTINUATION && this._frag) return this._fail(1002, 'new message inside a fragmented one');
      // Checked before buffering the payload, so a huge frame is refused without reading it.
      if ((this._frag?.len || 0) + len > this._maxPayload) return this._fail(1009, 'message too big');
    }
    const total = off + (masked ? 4 : 0) + len;
    if (this._len < total) return false;
    const frame = this._take(total);
    const payload = frame.subarray(off + (masked ? 4 : 0));
    if (masked) {
      const key = frame.subarray(off, off + 4);
      for (let i = 0; i < payload.length; i++) payload[i] ^= key[i & 3];
    }
    this._handle(fin, opcode, payload);
    return !this._failed;
  }

  _handle(fin, opcode, payload) {
    if (opcode === OP.PING) { if (!this._closeSent) this._frame(OP.PONG, payload); this.emit('ping', payload); return; }
    if (opcode === OP.PONG) { this.emit('pong', payload); return; }
    if (opcode === OP.CLOSE) { this._onClose(payload); return; }
    if (opcode !== OP.CONTINUATION) this._frag = { opcode, parts: [], len: 0 };
    this._frag.parts.push(payload);
    this._frag.len += payload.length;
    if (!fin) return;
    const { opcode: op, parts } = this._frag;
    this._frag = null;
    const data = parts.length === 1 ? parts[0] : Buffer.concat(parts);
    if (this.readyState !== OPEN) return; // data after our close frame is discarded (RFC 6455 5.5.1)
    if (op === OP.TEXT) {
      let text;
      try { text = this._utf8.decode(data); } catch { this._fail(1007, 'invalid UTF-8'); return; }
      this._deliver(text, false);
    } else this._deliver(data, true);
  }

  _onClose(payload) {
    let code = 1005; let reason = '';
    if (payload.length === 1) { this._fail(1002, 'bad close frame'); return; }
    if (payload.length >= 2) {
      code = payload.readUInt16BE(0);
      if (!validCloseCode(code)) { this._fail(1002, 'bad close code'); return; }
      try { reason = this._utf8.decode(payload.subarray(2)); } catch { this._fail(1007, 'invalid UTF-8 in close reason'); return; }
    }
    if (this._closeCode == null) { this._closeCode = code; this._closeReason = reason; }
    this.readyState = CLOSING;
    this._sendClose(code === 1005 ? 0 : code, ''); // echo the peer's code, unless we already closed
    // Both close frames are out: the TCP connection can go (the server ends it first, RFC 6455 7.1.1).
    this.socket.end();
    this._dropLater();
  }

  _deliver(data, isBinary) {
    if (this.listenerCount('message')) this.emit('message', data, isBinary);
    else if (this._pending.length < MAX_PENDING) this._pending.push([data, isBinary]);
  }

  _flush() {
    while (this._pending.length && this.listenerCount('message')) this.emit('message', ...this._pending.shift());
  }
}

/** Answer an upgrade request with an HTTP error and hang up. */
export function rejectUpgrade(socket, status, message, headers = {}) {
  const body = JSON.stringify({ error: message });
  const lines = [`HTTP/1.1 ${status} ${http.STATUS_CODES[status] || 'Error'}`, 'Connection: close', 'Content-Type: application/json; charset=utf-8', `Content-Length: ${Buffer.byteLength(body)}`];
  for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
  if (!socket.destroyed) socket.end(`${lines.join('\r\n')}\r\n\r\n${body}`);
}

/**
 * Server side of the handshake, from http.Server's 'upgrade' event. Returns the connection, or
 * null after answering a bad handshake (400 / 426) itself.
 *   protocols   subprotocols this server speaks; the first one the client offers is chosen
 */
export function acceptWebSocket(req, socket, head, { protocols = [], maxPayload = 1 << 20 } = {}) {
  const key = req.headers['sec-websocket-key'];
  const connection = String(req.headers.connection || '').toLowerCase().split(',').map((s) => s.trim());
  if (req.method !== 'GET' || String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !connection.includes('upgrade')
    || !key || Buffer.from(key, 'base64').length !== 16) {
    rejectUpgrade(socket, 400, 'Bad WebSocket handshake.');
    return null;
  }
  if (req.headers['sec-websocket-version'] !== '13') {
    rejectUpgrade(socket, 426, 'Only WebSocket version 13 is supported.', { 'Sec-WebSocket-Version': '13' });
    return null;
  }
  const offered = String(req.headers['sec-websocket-protocol'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  const protocol = offered.find((p) => protocols.includes(p)) || null;
  socket.write([
    'HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${acceptKey(key)}`,
    ...(protocol ? [`Sec-WebSocket-Protocol: ${protocol}`] : []), '', '',
  ].join('\r\n'));
  const conn = new WebSocketConnection(socket, { server: true, maxPayload, protocol });
  if (head?.length) setImmediate(() => conn._onData(Buffer.from(head)));
  return conn;
}

/**
 * Client side: open a WebSocket (ws:// or wss://). Rejects with err.status and err.body when the
 * server answers with an HTTP error instead of switching protocols.
 */
export function connectWebSocket(url, { headers = {}, protocols, maxPayload = 1 << 20, timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const secure = u.protocol === 'wss:' || u.protocol === 'https:';
    const key = randomBytes(16).toString('base64');
    const hasHost = Object.keys(headers).some((k) => k.toLowerCase() === 'host');
    const req = (secure ? https : http).request({
      hostname: u.hostname.replace(/^\[|\]$/g, ''),
      port: u.port || (secure ? 443 : 80),
      path: u.pathname + u.search,
      method: 'GET',
      agent: false,
      headers: {
        ...(hasHost ? {} : { Host: u.host }),
        Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13',
        ...(protocols ? { 'Sec-WebSocket-Protocol': [].concat(protocols).join(', ') } : {}),
        ...headers,
      },
    });
    const timer = setTimeout(() => req.destroy(new Error(`WebSocket handshake with ${u.host} timed out.`)), timeoutMs);
    req.on('upgrade', (res, socket, head) => {
      clearTimeout(timer);
      if (res.headers['sec-websocket-accept'] !== acceptKey(key)) { socket.destroy(); reject(new Error('Bad Sec-WebSocket-Accept from the server.')); return; }
      const conn = new WebSocketConnection(socket, { server: false, maxPayload, protocol: res.headers['sec-websocket-protocol'] || null });
      if (head?.length) setImmediate(() => conn._onData(Buffer.from(head)));
      resolve(conn);
    });
    req.on('response', (res) => {
      clearTimeout(timer);
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { if (body.length < 10_000) body += d; });
      res.on('end', () => {
        let message = body;
        try { message = JSON.parse(body).error || body; } catch { /* not JSON */ }
        reject(Object.assign(new Error(`WebSocket refused: ${res.statusCode} ${message}`.trim()), { status: res.statusCode, body }));
      });
    });
    req.on('error', (e) => { clearTimeout(timer); reject(e); });
    req.end();
  });
}

/**
 * Keep a connection honest: ping every `intervalMs`; a peer that has not answered the last ping by
 * the next one is dropped. Returns stop().
 */
export function heartbeat(conn, intervalMs = 30_000) {
  let alive = true;
  const onPong = () => { alive = true; };
  conn.on('pong', onPong);
  const t = setInterval(() => {
    if (!alive) { conn.terminate(); return; }
    alive = false;
    conn.ping();
  }, intervalMs);
  t.unref?.();
  const stop = () => { clearInterval(t); conn.off('pong', onPong); };
  conn.once('close', stop);
  return stop;
}
