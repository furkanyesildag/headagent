// Reconnect delays: exponential with jitter, capped. attempt 0 is the first retry.

export function backoffDelay(attempt, { base = 500, factor = 2, max = 15_000, jitter = 0.2, random = Math.random } = {}) {
  const n = Math.max(0, Math.floor(Number(attempt) || 0));
  const raw = Math.min(max, base * factor ** Math.min(n, 30));
  const spread = raw * jitter * (random() * 2 - 1);
  return Math.max(0, Math.round(Math.min(max, raw + spread)));
}
