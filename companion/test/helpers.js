// Test doubles: a manual clock, a fake WebSocket and a fake fetch.

export function fakeClock(start = 1_000_000) {
  let t = start;
  let seq = 0;
  const timers = new Map();
  const clock = {
    now: () => t,
    setTimeout(fn, ms) { const id = ++seq; timers.set(id, { at: t + ms, fn }); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn, ms) { const id = ++seq; timers.set(id, { at: t + ms, fn, every: ms }); return id; },
    clearInterval(id) { timers.delete(id); },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        let next = null;
        for (const [id, x] of timers) if (x.at <= end && (!next || x.at < next[1].at)) next = [id, x];
        if (!next) break;
        const [id, x] = next;
        t = x.at;
        if (x.every) x.at += x.every; else timers.delete(id);
        x.fn();
      }
      t = end;
    },
    get pending() { return timers.size; },
  };
  return clock;
}

export function fakeWebSocketClass() {
  const instances = [];
  class FakeWS {
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; this.closed = false; instances.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; this.closed = true; }
    // server side
    accept() { this.readyState = 1; this.onopen?.(); }
    push(msg) { this.onmessage?.({ data: JSON.stringify({ at: new Date(0).toISOString(), ...msg }) }); }
    drop() { this.readyState = 3; this.onclose?.({ code: 1006 }); }
  }
  FakeWS.instances = instances;
  return FakeWS;
}

/** routes: { 'GET /v1/health': (req) => ({ status, body }) | Error } */
export function fakeFetch(routes = {}) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const u = new URL(url);
    const key = `${init.method || 'GET'} ${u.pathname}`;
    calls.push({ url, key, init, search: u.search });
    const h = routes[key];
    if (!h) { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e; }
    const r = typeof h === 'function' ? h({ url: u, init }) : h;
    if (r instanceof Error) throw r;
    const status = r.status ?? 200;
    return { ok: status >= 200 && status < 300, status, statusText: '', text: async () => (r.body === undefined ? '' : JSON.stringify(r.body)) };
  };
  fn.calls = calls;
  return fn;
}

export const flush = () => new Promise((r) => setImmediate(r));
