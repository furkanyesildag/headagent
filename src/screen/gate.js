// The safety gate: every action the screen agent wants passes here before it reaches the mouse or
// keyboard. Decisions:
//   run       perform it
//   dry       live input is off: record what would happen, move nothing
//   refuse    not allowed (read mode, off the screen, a blocked shortcut): the model is told why
//   approval  risky (sends, deletes, buys, a destructive command): stop and hand it to a human,
//             unless the task runs in yolo mode

import { formatAction } from './commands.js';

const INPUT_OPS = new Set(['move', 'click', 'drag', 'scroll', 'type', 'press', 'focus']);

// Never, in any mode: locking the session, killing processes, logging out, the secure attention keys.
const BLOCKED_KEYS = [
  ['ctrl', 'alt', 'delete'], ['ctrl', 'alt', 'backspace'], ['ctrl', 'shift', 'esc'],
  ['cmd', 'l'], // Windows / Linux desktops: lock the screen (as super+l)
  ['ctrl', 'cmd', 'q'], ['cmd', 'alt', 'esc'], ['cmd', 'shift', 'q'], ['cmd', 'alt', 'shift', 'esc'],
];
// Closing an app or a window loses work the human may have open: a human decides.
const RISKY_KEYS = [['alt', 'f4'], ['cmd', 'q'], ['cmd', 'w'], ['ctrl', 'w'], ['ctrl', 'q'], ['cmd', 'delete'], ['shift', 'delete']];

// Typed text that would do damage if it lands in a terminal.
const RISKY_TEXT = [
  /\brm\s+-[a-z]*[rf]/i, /\bsudo\b/, /\bmkfs\b/, /\bdd\s+if=/, /\b(shutdown|reboot|halt|poweroff)\b/i, /:\(\)\s*\{/,
  /\b(curl|wget|iwr|irm)\b[^|\n]*\|\s*(sh|bash|zsh|iex|powershell)/i, /\bformat\s+[a-z]:/i, /\bdel\s+\/[sq]/i, /\bRemove-Item\b.*-Recurse/i,
  /\bgit\s+push\b.*--force/, /\bgit\s+reset\s+--hard/, /\bdrop\s+(table|database)\b/i,
];

const sameKeys = (a, b) => a.length === b.length && b.every((k) => a.includes(k));

export const isInput = (a) => INPUT_OPS.has(a.op);

/** Why an action is risky, or null. */
export function riskOf(a) {
  if (a.confirm) return a.confirm;
  if (a.op === 'press' && RISKY_KEYS.some((k) => sameKeys(a.keys, k))) return `${a.keys.join('+')} closes an app or a window`;
  if (a.op === 'type') {
    const hit = RISKY_TEXT.find((re) => re.test(a.text));
    if (hit) return `typing a destructive command (${formatAction(a)})`;
  }
  return null;
}

/**
 * Decide one action. `bounds` is the screenshot size the coordinates refer to; `elements` the
 * accessibility elements an action may name as #N.
 * @returns {{ verdict: 'run'|'dry'|'refuse'|'approval', reason?: string }}
 */
export function gate(a, { mode = 'check', live = false, bounds = null, elements = null } = {}) {
  if (!isInput(a)) return { verdict: 'run' }; // wait, done, fail
  if (mode === 'read') return { verdict: 'refuse', reason: 'read mode: look only, no mouse or keyboard input' };
  if (a.ref != null && !(elements || []).some((e) => e.id === a.ref)) return { verdict: 'refuse', reason: `there is no element #${a.ref} in the element list for this screen` };
  if (bounds) {
    const pts = [[a.x, a.y], [a.x2, a.y2]].filter(([x, y]) => typeof x === 'number' && typeof y === 'number');
    const off = pts.find(([x, y]) => x < 0 || y < 0 || x >= bounds.width || y >= bounds.height);
    if (off) return { verdict: 'refuse', reason: `${off[0]},${off[1]} is off the screenshot (${bounds.width}×${bounds.height})` };
  }
  if (a.op === 'press' && BLOCKED_KEYS.some((k) => sameKeys(a.keys, k))) return { verdict: 'refuse', reason: `${a.keys.join('+')} is never sent (it locks, logs out or kills things)` };
  const risk = riskOf(a);
  if (risk && mode !== 'yolo') return { verdict: 'approval', reason: risk };
  return { verdict: live ? 'run' : 'dry' };
}
