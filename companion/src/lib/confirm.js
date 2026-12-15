// Confirmations: an action waits for the human. The server cancels it when nobody answers within
// timeoutMs; this tracker mirrors that countdown for the pill and the popover, and makes sure an
// answer is sent at most once.
//
// Entry states: pending → answering (we sent allow/deny) → gone on `confirm-resolved`
//                pending → expired   (deadline passed with no answer: shown as cancelled, the
//                                     server cancels it too) → gone on `confirm-resolved` or prune

export const DEFAULT_TIMEOUT_MS = 30_000;
const KEEP_EXPIRED_MS = 4_000;

export function createConfirms({ now = Date.now } = {}) {
  const entries = new Map();

  function add(evt) {
    if (!evt || !evt.id) return null;
    if (entries.has(evt.id)) return entries.get(evt.id);
    const timeoutMs = Number(evt.timeoutMs) > 0 ? Number(evt.timeoutMs) : DEFAULT_TIMEOUT_MS;
    // Restored after a reconnect: count from when it first arrived, not from now.
    const t = Number.isFinite(evt.receivedAt) ? Math.min(evt.receivedAt, now()) : now();
    const e = {
      id: evt.id,
      taskId: evt.taskId ?? null,
      action: evt.action ?? '',
      reason: evt.reason ?? '',
      x: Number.isFinite(evt.x) ? evt.x : null,
      y: Number.isFinite(evt.y) ? evt.y : null,
      timeoutMs,
      createdAt: t,
      deadline: t + timeoutMs,
      state: 'pending',
      allow: null,
      endedAt: null,
    };
    entries.set(e.id, e);
    return e;
  }

  /** The human answered. Returns the message to send, or null when it can no longer be answered. */
  function answer(id, allow) {
    const e = entries.get(id);
    if (!e || e.state !== 'pending') return null;
    if (now() >= e.deadline) { expire(e); return null; }
    e.state = 'answering';
    e.allow = Boolean(allow);
    return { type: 'confirm', id, allow: e.allow };
  }

  function expire(e) {
    e.state = 'expired';
    e.allow = false;
    e.endedAt = now();
  }

  /** `confirm-resolved` from the server: done with it. */
  function resolve(id) {
    const e = entries.get(id);
    entries.delete(id);
    return e || null;
  }

  /** Advance the clock: pending entries past their deadline become expired. Returns ids changed. */
  function tick() {
    const t = now();
    const changed = [];
    for (const e of entries.values()) {
      if (e.state === 'pending' && t >= e.deadline) { expire(e); changed.push(e.id); }
      else if (e.state === 'expired' && t - e.endedAt >= KEEP_EXPIRED_MS) { entries.delete(e.id); changed.push(e.id); }
    }
    return changed;
  }

  /** Drop everything (a stop, or the connection was lost and the server cancels them anyway). */
  function clear() { entries.clear(); }

  function get(id) { return entries.get(id) || null; }

  function list() {
    const t = now();
    return [...entries.values()].map((e) => ({ ...e, remainingMs: Math.max(0, e.deadline - t) }));
  }

  return { add, answer, resolve, tick, clear, get, list, get size() { return entries.size; } };
}

function sentence(s) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  return t[0].toUpperCase() + t.slice(1);
}

function clip(s, n) { return s.length > n ? `${s.slice(0, n - 1)}…` : s; }

/** Whole seconds left, rounded up (29.1 s shows as 30 s, like a countdown should). */
export function secondsLeft(remainingMs) { return Math.max(0, Math.ceil(remainingMs / 1000)); }

/**
 * What the pill says. { title, detail, countdown, state }
 *   pending:   "Press Send"  /  reason  /  "cancels in 30 s"
 *   answering: "Press Send"  /  "Going ahead…" or "Cancelling…"
 *   expired:   "Press Send"  /  "Cancelled: no answer in time"
 */
export function pillText(entry, remainingMs = entry?.remainingMs ?? 0) {
  const title = clip(sentence(entry?.action) || 'Continue?', 80);
  const detail = clip(sentence(entry?.reason), 140);
  if (!entry || entry.state === 'pending') {
    return { title, detail, countdown: `cancels in ${secondsLeft(remainingMs)} s`, state: 'pending' };
  }
  if (entry.state === 'answering') {
    return { title, detail: entry.allow ? 'Going ahead…' : 'Cancelling…', countdown: '', state: 'answering' };
  }
  return { title, detail: 'Cancelled: no answer in time', countdown: '', state: 'expired' };
}
