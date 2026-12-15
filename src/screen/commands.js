// The screen agent's command language: the model answers with one command a line, in the
// coordinates of the screenshot it was shown. Every line is parsed and checked before anything moves.
//
//   move X Y            click X Y [left|right|middle] [xN]     double X Y
//   click #N · double #N · type #N "text" · focus #N   (N: an element from the accessibility list)
//   drag X1 Y1 X2 Y2    scroll X Y DX DY                        type "text"
//   press KEY[+KEY]     wait MS                                 confirm "why this needs a human"
//   done "what you found / did"                                 fail "why it cannot be done"
//
// Lines starting with # are the model's notes; anything else is reported back as not understood.

export const GRAMMAR = [
  'move X Y                      move the pointer',
  'click X Y [left|right|middle] [xN]   click (xN: N clicks)',
  'click #N                      click element N from the element list (more reliable than coordinates)',
  'type #N "text"                put text into element N (a text field)',
  'focus #N                      put the keyboard focus on element N',
  'double X Y                    double-click',
  'drag X1 Y1 X2 Y2              press at X1 Y1, move to X2 Y2, release',
  'scroll X Y DX DY              scroll at X Y: DY > 0 scrolls down, DX > 0 right (in notches)',
  'type "text"                   type text into the focused field (\\n for Enter)',
  'press KEY[+KEY]               a key or shortcut: enter, esc, tab, backspace, delete, up, down, left, right, home, end, pageup, pagedown, space, f1-f12, a-z, 0-9; with ctrl, shift, alt, cmd',
  'wait MS                       wait for the screen to settle (at most 10000)',
  'confirm "why"                 put this right before an action that sends, buys, deletes, publishes or cannot be undone',
  'done "report"                 finished: what you did and what you saw (the answer, for a question)',
  'fail "reason"                 it cannot be done from here: why',
].join('\n');

const BUTTONS = new Set(['left', 'right', 'middle']);
export const MODIFIERS = new Set(['ctrl', 'shift', 'alt', 'cmd']);
const KEY_ALIAS = {
  control: 'ctrl', ctl: 'ctrl', option: 'alt', opt: 'alt', meta: 'cmd', command: 'cmd', super: 'cmd', win: 'cmd', windows: 'cmd',
  return: 'enter', escape: 'esc', del: 'delete', bksp: 'backspace', pgup: 'pageup', pgdn: 'pagedown', pagedn: 'pagedown',
  arrowup: 'up', arrowdown: 'down', arrowleft: 'left', arrowright: 'right', spacebar: 'space', ins: 'insert',
};
export const NAMED_KEYS = new Set(['enter', 'esc', 'tab', 'backspace', 'delete', 'insert', 'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown', 'space',
  ...Array.from({ length: 12 }, (_, i) => `f${i + 1}`)]);
const PUNCT = new Set([...'-=[]\\;\',./`']);

/** "ctrl+Shift+T" → ['ctrl', 'shift', 't'], or null when it is not a key we know. */
export function parseKeys(spec) {
  const parts = String(spec).trim().toLowerCase().split('+').map((k) => k.trim()).filter(Boolean);
  if (!parts.length) return null;
  const keys = parts.map((k) => KEY_ALIAS[k] || k);
  const main = keys.filter((k) => !MODIFIERS.has(k));
  if (main.length > 1) return null;
  for (const k of main) if (!(NAMED_KEYS.has(k) || /^[a-z0-9]$/.test(k) || PUNCT.has(k))) return null;
  const mods = [...new Set(keys.filter((k) => MODIFIERS.has(k)))];
  return [...mods, ...main];
}

/** A quoted argument: "…" with JSON escapes, or the rest of the line. */
function quoted(rest) {
  const s = rest.trim();
  if (s.startsWith('"')) {
    const end = s.lastIndexOf('"');
    if (end > 0) {
      try { return JSON.parse(s.slice(0, end + 1)); } catch { return s.slice(1, end).replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"'); }
    }
  }
  return s.replace(/^'(.*)'$/, '$1');
}

const int = (v) => (/^-?\d+(\.\d+)?$/.test(v) ? Math.round(Number(v)) : NaN);
const refOf = (v) => (/^#\d+$/.test(String(v || '')) ? Number(String(v).slice(1)) : null);

/** One line → an action, a note, or { error }. */
export function parseLine(line) {
  const l = String(line).trim().replace(/^[-*]\s+/, '').replace(/^`+|`+$/g, '').trim();
  if (!l) return null;
  if (l.startsWith('#')) return { op: 'note', text: l.replace(/^#+\s*/, '') };
  const m = l.match(/^([a-z]+)\b\s*(.*)$/i);
  if (!m) return { error: `not a command: ${l}` };
  const op = m[1].toLowerCase();
  const rest = m[2];
  const nums = rest.split(/[\s,]+/).filter(Boolean);
  const need = (n) => nums.length >= n && nums.slice(0, n).every((v) => Number.isFinite(int(v)));
  switch (op) {
    case 'move':
      return need(2) ? { op, x: int(nums[0]), y: int(nums[1]) } : { error: `move needs X Y: ${l}` };
    case 'click': {
      const ref = refOf(nums[0]);
      if (ref == null && !need(2)) return { error: `click needs X Y or #N: ${l}` };
      const a = ref != null ? { op, ref, button: 'left', count: 1 } : { op, x: int(nums[0]), y: int(nums[1]), button: 'left', count: 1 };
      for (const t of nums.slice(ref != null ? 1 : 2).map((v) => v.toLowerCase())) {
        if (BUTTONS.has(t)) a.button = t;
        else if (/^x\d+$/.test(t)) a.count = Math.min(3, Math.max(1, Number(t.slice(1))));
        else return { error: `click: unknown option "${t}": ${l}` };
      }
      return a;
    }
    case 'double':
      if (refOf(nums[0]) != null) return { op: 'click', ref: refOf(nums[0]), button: 'left', count: 2 };
      return need(2) ? { op: 'click', x: int(nums[0]), y: int(nums[1]), button: 'left', count: 2 } : { error: `double needs X Y or #N: ${l}` };
    case 'focus':
      return refOf(nums[0]) != null ? { op, ref: refOf(nums[0]) } : { error: `focus needs #N: ${l}` };
    case 'drag':
      return need(4) ? { op, x: int(nums[0]), y: int(nums[1]), x2: int(nums[2]), y2: int(nums[3]) } : { error: `drag needs X1 Y1 X2 Y2: ${l}` };
    case 'scroll':
      if (!need(4)) return { error: `scroll needs X Y DX DY: ${l}` };
      return { op, x: int(nums[0]), y: int(nums[1]), dx: Math.max(-25, Math.min(25, int(nums[2]))), dy: Math.max(-25, Math.min(25, int(nums[3]))) };
    case 'type': {
      const m2 = rest.trim().match(/^#(\d+)\s+(.*)$/s);
      const text = quoted(m2 ? m2[2] : rest);
      if (!text) return { error: `type needs "text": ${l}` };
      return m2 ? { op, ref: Number(m2[1]), text: text.slice(0, 2000) } : { op, text: text.slice(0, 2000) };
    }
    case 'press': case 'key': case 'hotkey': {
      const keys = parseKeys(rest.replace(/^["']|["']$/g, ''));
      return keys ? { op: 'press', keys } : { error: `press: unknown key "${rest.trim()}"` };
    }
    case 'wait':
      return need(1) ? { op, ms: Math.max(0, Math.min(10_000, int(nums[0]))) } : { error: `wait needs MS: ${l}` };
    case 'confirm': return { op, text: quoted(rest) || 'unspecified' };
    case 'done': return { op, text: quoted(rest) };
    case 'fail': return { op, text: quoted(rest) || 'no reason given' };
    default: return { error: `unknown command "${op}"` };
  }
}

/**
 * A model's whole answer → { actions, notes, errors }. Code fences are ignored; `confirm` marks the
 * action after it as risky (confirmed: "why"), and nothing after done / fail is read.
 */
export function parseCommands(text) {
  const actions = []; const notes = []; const errors = [];
  let pendingConfirm = null;
  for (const raw of String(text || '').split('\n')) {
    if (/^\s*```/.test(raw)) continue;
    const a = parseLine(raw);
    if (!a) continue;
    if (a.error) { errors.push(a.error); continue; }
    if (a.op === 'note') { notes.push(a.text); continue; }
    if (a.op === 'confirm') { pendingConfirm = a.text; continue; }
    if (pendingConfirm) { a.confirm = pendingConfirm; pendingConfirm = null; }
    actions.push(a);
    if (a.op === 'done' || a.op === 'fail') break;
  }
  return { actions, notes, errors };
}

/** An action as a command line again (for logs and reports). */
export function formatAction(a) {
  if (a.ref != null) {
    if (a.op === 'click') return a.count === 2 && a.button === 'left' ? `double #${a.ref}` : `click #${a.ref}${a.button !== 'left' ? ` ${a.button}` : ''}${a.count > 1 ? ` x${a.count}` : ''}`;
    if (a.op === 'type') return `type #${a.ref} ${JSON.stringify(a.text.length > 80 ? `${a.text.slice(0, 79)}…` : a.text)}`;
    if (a.op === 'focus') return `focus #${a.ref}`;
  }
  switch (a.op) {
    case 'move': return `move ${a.x} ${a.y}`;
    case 'click': return a.count === 2 && a.button === 'left' ? `double ${a.x} ${a.y}` : `click ${a.x} ${a.y}${a.button !== 'left' ? ` ${a.button}` : ''}${a.count > 1 ? ` x${a.count}` : ''}`;
    case 'drag': return `drag ${a.x} ${a.y} ${a.x2} ${a.y2}`;
    case 'scroll': return `scroll ${a.x} ${a.y} ${a.dx} ${a.dy}`;
    case 'type': return `type ${JSON.stringify(a.text.length > 80 ? `${a.text.slice(0, 79)}…` : a.text)}`;
    case 'press': return `press ${a.keys.join('+')}`;
    case 'wait': return `wait ${a.ms}`;
    case 'done': return `done ${JSON.stringify(a.text)}`;
    case 'fail': return `fail ${JSON.stringify(a.text)}`;
    default: return a.op;
  }
}

/** Scale an action's coordinates (screenshot pixels → the input system's), plus the display's origin. */
export function scaleAction(a, sx, sy, ox = 0, oy = 0) {
  const out = { ...a };
  for (const k of ['x', 'x2']) if (typeof a[k] === 'number') out[k] = Math.round(a[k] * sx) + ox;
  for (const k of ['y', 'y2']) if (typeof a[k] === 'number') out[k] = Math.round(a[k] * sy) + oy;
  return out;
}
