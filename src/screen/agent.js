// The screen agent's loop: look (a screenshot, shrunk to a size the model takes as it is, plus the
// target app's accessibility elements when there are any), ask the model for the next commands,
// pass each through the safety gate, act, and look again until the model says done or fail.
//
// Commands run as they arrive: with a streaming model the first click happens while the model is
// still writing the second line. A quick decision model (optional) double-checks "done" and the
// steps that could send or delete something.
//
// Input:
//   dry run      live input is off: it plans and reports, nothing moves
//   drive        the real mouse and keyboard, like a person (move the mouse yourself and it stops)
//   background   inside the target app only, through its accessibility API (press, focus, set
//                value) or input sent to that app's window: the pointer never moves
//
// Safe by default:
//   - no real input unless the human turned it on (headagent screen live on, --live, or
//     HEADAGENT_SCREEN_LIVE=1)
//   - read mode only looks; sends, deletes and destructive commands wait for a human (yolo
//     excepted): with a companion app attached the human answers right there, else the task stops
//   - with a target app, everything outside its windows is blacked out before the model sees it
//   - one screen agent at a time on a machine (a lock), a cap on steps and actions

import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatAction, GRAMMAR, parseLine, scaleAction } from './commands.js';
import { findWindows } from './drivers.js';
import { gate, isInput } from './gate.js';
import * as png from './png.js';

const { decodePng, encodePng, fitSize, resize } = png;
const OS_NAME = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' };
const MAX_ACTIONS_A_STEP = 8;
const SETTLE_MS = 500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Windows of `app` (name, title or pid), case-insensitive; drivers.js may offer its own. */
/** The target app's windows: the best match (drivers.findWindows), and the other windows of that same app. */
function matchWindows(windows, app) {
  if (!String(app || '').trim()) return [];
  const found = findWindows(windows || [], app);
  if (!found.length) return [];
  const top = found[0];
  return found.filter((w) => (top.pid != null ? w.pid === top.pid : w.app === top.app));
}

/**
 * One frame: capture, black out what is outside `keep` (screen rectangles), shrink to the
 * model's size. { png, width, height, screen: { x, y, width, height }, ms: { capture, encode } }
 */
export async function look(driver, { dir, tier, display, keep } = {}) {
  const raw = join(dir, `capture-${process.pid}.png`);
  try { unlinkSync(raw); } catch { /* none yet */ }
  const t0 = Date.now();
  await driver.capture(raw, display != null ? { display } : undefined);
  let img;
  try { img = decodePng(readFileSync(raw)); } catch (e) { throw new Error(`The screenshot could not be read (${e.message}).`); } finally { try { unlinkSync(raw); } catch { /* gone */ } }
  const t1 = Date.now();
  // Input coordinates: the driver's own screen size (points on a Retina Mac, logical pixels), else the image's.
  const s = (await driver.size(display != null ? { display } : undefined).catch(() => null)) || {};
  const screen = { x: s.x || 0, y: s.y || 0, width: s.width || img.width, height: s.height || img.height };
  if (keep && png.maskOutside) {
    const kx = img.width / screen.width; const ky = img.height / screen.height;
    img = png.maskOutside(img, keep.map((r) => ({ x: Math.round((r.x - screen.x) * kx), y: Math.round((r.y - screen.y) * ky), width: Math.round(r.width * kx), height: Math.round(r.height * ky) })));
  }
  const size = fitSize(img.width, img.height, tier);
  const small = resize(img, size.width, size.height);
  const out = encodePng(small);
  return { png: out, width: small.width, height: small.height, screen, ms: { capture: t1 - t0, encode: Date.now() - t1 } };
}

export function systemPrompt({ mode, live, input = 'drive', elements = false, platform = process.platform }) {
  return [
    'You are a screen agent: you see the computer\'s screen as a screenshot and act with the mouse and keyboard to do the task you are given.',
    `The computer runs ${OS_NAME[platform] || platform}. Use its shortcuts (${platform === 'darwin' ? 'cmd' : 'ctrl'}+c to copy, etc.).`,
    '',
    'Answer with commands, one per line, and nothing else. You may start with one short line beginning with # that says what you see and what you are about to do.',
    'Coordinates are pixels in the screenshot you were given, from its top-left corner: aim at the middle of the thing you click.',
    ...(elements ? ['When an element list comes with the screenshot, prefer its elements (click #N, type #N "…") over coordinates: they hit exactly.'] : []),
    'Commands:',
    GRAMMAR,
    '',
    'Rules:',
    '- Each command runs as soon as you write its line. Give the few commands that make sense on this screen (at most 8), then stop: you get a fresh screenshot after they run and continue from there. Click a field before typing into it.',
    '- Check your work on the next screenshot before you say done. done is your report: what you did and what you saw; when the task asks a question, the answer.',
    '- Use only what is on the screen and in the task. Never type passwords, keys or personal data that the task did not give you.',
    '- Put confirm "…" right before anything that sends a message, buys, deletes, publishes, submits a form to the outside or cannot be undone. Do not try to get around a refusal.',
    mode === 'read'
      ? '- You are in READ mode: look only. Do not click, type or press keys: answer from what is on the screen (wait, then look again, is allowed).'
      : !live ? '- This is a DRY RUN: your commands are recorded, not performed, so the screen will not change. Plan the whole task from this screenshot as far as you can, then end with done describing what you would do.'
        : input === 'background' ? '- BACKGROUND mode: you act inside the target app without the mouse pointer. Use element commands (click #N, type #N "…", focus #N); typing and keys go to the target app. Clicks at coordinates may be refused.' : '',
  ].filter(Boolean).join('\n');
}

function stepPrompt({ task, frame, step, maxSteps, history, mode, live, input, elementsText, targetApp }) {
  const lines = [
    `<task>\n${task.trim()}\n</task>`,
    '',
    `Screenshot ${step} of at most ${maxSteps}: ${frame.width}×${frame.height} pixels.${targetApp ? ` Target app: ${targetApp} (everything else is blacked out).` : ''} ${mode === 'read' ? 'Read mode: look only.' : !live ? 'Dry run: nothing you do changes the screen.' : input === 'background' ? 'Background mode: your commands go to the target app.' : 'Your commands run for real.'}`,
  ];
  if (elementsText) lines.push('', 'Elements on this screen (screenshot pixels: x,y of the middle, then width×height):', elementsText);
  if (history.length) {
    lines.push('', 'What happened so far (oldest first):');
    for (const h of history.slice(-12)) lines.push(`- step ${h.step}: ${h.text}`);
  }
  lines.push('', 'Your commands for this screen:');
  return lines.join('\n');
}

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/** Complete lines out of a stream of text. */
function splitLines(onLine) {
  let buf = '';
  return {
    push(delta) { buf += delta; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1); onLine(l); } },
    flush() { if (buf.trim()) onLine(buf); buf = ''; },
  };
}

// ------------------------------------------------------------------ one screen agent at a time

function lockPath(env) { return join(env.HEADAGENT_SCREEN_LOCK_DIR || tmpdir(), 'headagent-screen.lock'); }
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** Take the machine's screen lock, waiting up to `waitMs`. Returns release(), or throws. */
export async function lockScreen({ env = process.env, waitMs = 10 * 60_000, signal, what = 'screen task' } = {}) {
  const p = lockPath(env);
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = openSync(p, 'wx');
      writeSync(fd, JSON.stringify({ pid: process.pid, what, at: new Date().toISOString() }));
      closeSync(fd);
      return () => { try { if (JSON.parse(readFileSync(p, 'utf8')).pid === process.pid) unlinkSync(p); } catch { /* gone */ } };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let holder = null;
      try { holder = JSON.parse(readFileSync(p, 'utf8')); } catch { /* half written: try again */ }
      if (holder && !alive(holder.pid)) { try { unlinkSync(p); } catch { /* someone else did */ } continue; }
      if (Date.now() > until || signal?.aborted) throw new Error(`Another screen agent is using the screen${holder ? ` (pid ${holder.pid}: ${holder.what})` : ''}.`);
      await sleep(1000);
    }
  }
}

// ------------------------------------------------------------------ the loop

/** Actions worth a second opinion from the decision model: they can submit or send something. */
const mightCommit = (a) => a.op === 'click' || (a.op === 'press' && a.keys.includes('enter')) || (a.op === 'type' && /\n/.test(a.text));

/**
 * Run a screen task.
 *   driver    from pickDriver()           brain     from makeBrain() (askStream used when present)
 *   mode      read | check | write | yolo (check and write act alike: the screen agent edits no files)
 *   live      perform input for real (otherwise: a dry run)
 *   input     drive (default) | background (needs targetApp and an accessibility backend or window input)
 *   targetApp only this app: its windows are the only thing the model sees; background acts inside it
 *   ax        { snapshot({ app }), act({ snapshot, id, action, value }), format(snapshot, { toImage }) }: the accessibility tree
 *   decider   { decide({ question, task, png, action, context, signal }) }: quick checks (done? risky?)
 *   confirm   async ({ action, reason, x, y }) → boolean: a human answers risky steps (else the task stops)
 *   control   { paused }: while true, no new action starts
 *   trace     { mark(event, fields), span(name) }: timings (trace.js)
 *   onEvent   ({ type: 'step' | 'target' | 'state', … }) as it goes
 * @returns {{ ok, output, steps, actions, usage, live, input, status: 'done'|'failed'|'approval'|'took-over'|'out-of-steps'|'stopped'|'error' }}
 */
export async function runScreenTask({
  task, driver, brain, mode = 'check', live = false, input = 'drive', targetApp = null, display, ax = null, decider = null, confirm = null, control = null,
  trace = null, stream = true, maxSteps = 20, onEvent, signal, framesDir = null, platform = process.platform, settleMs = SETTLE_MS, lock = true, env = process.env,
} = {}) {
  if (!task?.trim()) throw new Error('No task given.');
  const isLive = live && mode !== 'read';
  const bg = isLive && input === 'background';
  const steps = isLive || mode === 'read' ? Math.max(1, maxSteps) : Math.min(2, Math.max(1, maxSteps)); // a dry run plans from one screen
  const dir = mkdtempSync(join(tmpdir(), 'headagent-screen-'));
  if (framesDir) mkdirSync(framesDir, { recursive: true });
  const emit = (e) => { try { onEvent?.(e); } catch { /* a viewer must not stop the agent */ } };
  const mark = (event, fields) => { try { trace?.mark(event, fields); } catch { /* timing is best effort */ } };
  const history = [];
  const record = [];
  let usage;
  let lastPos = null;
  let verified = false; // the decision model gets one chance to send a premature "done" back
  let release = () => {};
  const finish = (status, ok, output) => {
    emit({ type: 'state', phase: ok ? 'done' : status === 'stopped' ? 'idle' : 'error', message: output.split('\n')[0] });
    return { ok, status, output, steps: history.length, actions: record, usage, live: isLive, input: isLive ? input : 'dry-run' };
  };
  if (bg && !targetApp) return finish('failed', false, 'Background mode needs a target app (--app <name>): it acts inside that app only.');

  try {
    if (lock && isLive) release = await lockScreen({ env, signal, what: task.trim().split('\n')[0].slice(0, 80) });
    for (let step = 1; step <= steps; step++) {
      if (signal?.aborted) return finish('stopped', false, report('Stopped before finishing.', record, isLive));
      const tStep = Date.now();
      // You moved the mouse since our last action: you have taken over (drive only: background leaves the pointer alone).
      if (isLive && !bg && lastPos && driver.canTrackCursor) {
        const now = await driver.cursor().catch(() => null);
        if (now && dist(now, lastPos) > 6) return finish('took-over', false, report('Stopped: you moved the mouse, so you have the screen back.', record, isLive));
      }

      // ---- look
      emit({ type: 'state', phase: 'thinking' });
      let windows = null;
      if (targetApp && driver.listWindows) {
        windows = matchWindows(await driver.listWindows().catch(() => []), targetApp);
        if (!windows.length) return finish('failed', false, report(`${targetApp} has no window on the screen: open it first.`, record, isLive));
      }
      const frame = await look(driver, { dir, tier: brain.tier, display, keep: windows?.map((w) => ({ x: w.x, y: w.y, width: w.width, height: w.height })) });
      mark('capture', { step, ms: frame.ms.capture });
      mark('encode', { step, ms: frame.ms.encode, width: frame.width, height: frame.height });
      if (framesDir) writeFileSync(join(framesDir, `step-${String(step).padStart(2, '0')}.png`), frame.png);
      const sx = frame.screen.width / frame.width;
      const sy = frame.screen.height / frame.height;
      const toImage = (x, y) => ({ x: Math.round((x - frame.screen.x) / sx), y: Math.round((y - frame.screen.y) / sy) });
      let snap = null;
      if (ax && (targetApp || bg)) {
        try { snap = await ax.snapshot({ app: targetApp || undefined, signal }); } catch (e) { mark('ax', { step, error: e.message }); }
      }
      const elementsText = snap?.elements?.length ? ax.format(snap, { toImage }) : '';
      const system = systemPrompt({ mode, live: isLive, input, elements: Boolean(elementsText), platform });
      const text = stepPrompt({ task, frame, step, maxSteps: steps, history, mode, live: isLive, input, elementsText, targetApp });

      // ---- act on each line as it arrives
      const shown = []; const results = []; let thought = '';
      let end = null; let approval = null; let refused = 0; let stopped = null; let count = 0; let done = false; let moved = false;
      const inner = new AbortController();
      const onOuter = () => inner.abort();
      signal?.addEventListener('abort', onOuter, { once: true });
      const stopReading = () => { done = true; inner.abort(); };

      const elementOf = (ref) => snap?.elements?.find((e) => e.id === ref) || null;
      const centerOf = (el) => toImage(el.x + el.w / 2, el.y + el.h / 2);

      const handle = async (raw) => {
        if (done) return;
        const a = parseLine(raw);
        if (!a) return;
        if (a.error) { results.push(`not understood: ${a.error}`); return; }
        if (a.op === 'note') { if (!thought) thought = a.text; return; }
        if (a.op === 'confirm') { handle.pending = a.text; return; }
        if (handle.pending) { a.confirm = handle.pending; handle.pending = null; }
        if (!count) mark('first-line', { step, ms: Date.now() - t0 });
        if (a.op === 'done' || a.op === 'fail') { end = a; stopReading(); return; }
        if (count >= MAX_ACTIONS_A_STEP) { results.push(`only the first ${MAX_ACTIONS_A_STEP} commands of a step run`); stopReading(); return; }
        count++;
        // An element in drive mode, or a dry run, is clicked at its middle.
        const el = a.ref != null ? elementOf(a.ref) : null;
        // Positions relative to the window (Wayland): fine for the accessibility API, not for the pointer.
        if (el && !bg && snap?.coords === 'window') { results.push(`refused ${raw.trim()}: elements have no screen position here; click by coordinates, or run with --input background`); refused++; return; }
        if (el && !bg && a.op === 'click') Object.assign(a, centerOf(el));
        const line = formatAction(a);
        let g = gate(a, { mode, live: isLive, bounds: { width: frame.width, height: frame.height }, elements: snap?.elements || [] });
        if (g.verdict === 'run' && isInput(a) && decider && mightCommit(a)) {
          const t = Date.now();
          const d = await decider.decide({ question: 'risky', task, png: frame.png, action: `${line}${el?.name ? ` (on "${el.name}")` : ''}`, signal: inner.signal }).catch(() => null);
          mark('decide', { step, question: 'risky', ms: Date.now() - t, answer: d?.answer });
          if (d?.answer && d.confidence >= 0.5) g = mode === 'yolo' ? g : { verdict: 'approval', reason: d.reason || 'the decision model thinks this step cannot be undone' };
        }
        mark('gate', { step, action: line, verdict: g.verdict, reason: g.reason });
        if (g.verdict === 'refuse') { results.push(`refused ${line}: ${g.reason}`); refused++; stopReading(); return; }
        if (g.verdict === 'approval') {
          if (!isLive) { approval = { action: line, reason: g.reason }; stopReading(); return; }
          const at = a.x != null ? scaleAction(a, sx, sy, frame.screen.x, frame.screen.y) : el ? { x: el.x + el.w / 2, y: el.y + el.h / 2 } : {};
          if (!confirm) { approval = { action: line, reason: g.reason }; stopReading(); return; }
          emit({ type: 'state', phase: 'waiting', message: `${line}: ${g.reason}` });
          const ok = await confirm({ action: line, reason: g.reason, x: at.x, y: at.y }).catch(() => false);
          if (!ok) { stopped = `You cancelled ${line} (${g.reason}).`; stopReading(); return; }
        }
        if (g.verdict === 'dry' || (a.op === 'wait' && !isLive && mode !== 'read')) {
          shown.push(line); record.push({ step, action: line, done: false });
          if (a.x != null) emit({ type: 'target', ...pick(scaleAction(a, sx, sy, frame.screen.x, frame.screen.y)), action: line, phase: 'aim' });
          return;
        }
        // ---- run it
        while (control?.paused && !inner.signal.aborted) { emit({ type: 'state', phase: 'paused' }); await sleep(200); }
        if (inner.signal.aborted) return;
        shown.push(line);
        if (a.op === 'wait') { await sleep(a.ms); return; }
        const t = Date.now();
        await act(a, el, line);
        moved = true;
        mark('dispatch', { step, action: line, ms: Date.now() - t });
        record.push({ step, action: line, done: true });
      };

      const act = async (a, el, line) => {
        if (bg) {
          // Inside the target app, pointer untouched: its accessibility API first, else its window.
          if (el && ax) {
            emit({ type: 'target', x: Math.round(el.x + el.w / 2), y: Math.round(el.y + el.h / 2), action: line, phase: 'act' });
            const action = a.op === 'type' ? 'setValue' : a.op === 'focus' ? 'focus' : 'press';
            await ax.act({ snapshot: snap, id: el.id, action, value: a.text, signal });
            return;
          }
          const win = windows?.[0];
          if (!driver.performTo || !win || !driver.backgroundInput?.keys) throw new Error(`background mode cannot do "${line}" here${driver.backgroundInput?.note ? ` (${driver.backgroundInput.note})` : ''}: name an element (#N)`);
          if ((a.x != null || a.op === 'scroll' || a.op === 'drag') && !driver.backgroundInput?.mouse) throw new Error(`background mode cannot click at coordinates on this system: use an element (#N) instead of "${line}"`);
          await driver.performTo({ windowId: win.id, pid: win.pid }, [scaleAction(a, sx, sy, frame.screen.x, frame.screen.y)]);
          return;
        }
        if (a.ref != null && a.op !== 'click') {
          // Drive mode, type/focus on an element: click it first, then type.
          const c = centerOf(el);
          const pre = scaleAction({ op: 'click', ...c, button: 'left', count: 1 }, sx, sy, frame.screen.x, frame.screen.y);
          emit({ type: 'target', ...pick(pre), action: line, phase: 'act' });
          await driver.perform(a.op === 'type' ? [pre, { op: 'type', text: a.text }] : [pre]);
        } else {
          const s = scaleAction(a, sx, sy, frame.screen.x, frame.screen.y);
          if (s.x != null) emit({ type: 'target', ...pick(s), action: line, phase: 'act' });
          await driver.perform([s]);
        }
        if (driver.canTrackCursor) lastPos = await driver.cursor().catch(() => null);
      };

      emit({ type: 'state', phase: 'working' });
      let chain = Promise.resolve();
      let failure = null;
      const queue = (l) => { chain = chain.then(() => handle(l)).catch((e) => { failure ||= e; stopReading(); }); };
      const lines = splitLines(queue);
      const t0 = Date.now();
      try {
        const args = { system, text, png: frame.png, dir, signal: inner.signal };
        const reply = stream && brain.askStream ? await brain.askStream({ ...args, onText: (d) => lines.push(d) }) : await brain.ask(args);
        if (!(stream && brain.askStream)) lines.push(reply.text);
        usage = addUsage(usage, reply.usage);
      } catch (e) {
        // We stopped reading on purpose (done, a refusal, a full step): not an error.
        if (!(done && inner.signal.aborted && !signal?.aborted)) { signal?.removeEventListener('abort', onOuter); throw e; }
      }
      lines.flush();
      await chain;
      signal?.removeEventListener('abort', onOuter);
      mark('inference', { step, ms: Date.now() - t0 });
      if (failure) {
        results.push(`failed: ${failure.message}`);
        refused++;
      }
      if (signal?.aborted) return finish('stopped', false, report('Stopped before finishing.', record, isLive));

      if (moved && settleMs) { const t = Date.now(); await sleep(settleMs); mark('settle', { step, ms: Date.now() - t }); }
      emit({ type: 'step', step, thought, actions: shown, live: isLive });
      mark('step', { step, ms: Date.now() - tStep, thought, actions: shown });
      history.push({ step, text: [thought && `you said: ${thought}`, shown.length ? `${isLive ? 'ran' : 'would run'}: ${shown.join(' · ')}` : 'no commands', ...results].filter(Boolean).join(' — ') });

      if (stopped) return finish('stopped', false, report(stopped, record, isLive, thought));
      if (approval) {
        if (!isLive) { record.push({ step, action: approval.action, done: false, approval: approval.reason }); return finish('done', true, report(`Dry run: the plan reaches a step that would need your OK: ${approval.action} (${approval.reason}).`, record, isLive, thought)); }
        return finish('approval', false, report(`Waiting for a human: the next step is ${approval.action}, and ${approval.reason}. Do it yourself, or run this again in yolo mode to let the screen agent do it.`, record, isLive, thought));
      }
      if (end) {
        // A "done" after real actions gets checked once on a fresh screenshot by the decision model.
        if (end.op === 'done' && decider && isLive && !verified && record.some((r) => r.done)) {
          verified = true;
          if (settleMs) await sleep(settleMs);
          const after = await look(driver, { dir, tier: brain.tier, display, keep: windows?.map((w) => ({ x: w.x, y: w.y, width: w.width, height: w.height })) });
          const t = Date.now();
          const d = await decider.decide({ question: 'done', task, png: after.png, context: `${end.text}\n\nWhat was done:\n${record.filter((r) => r.done).map((r) => r.action).join('\n')}`, signal }).catch(() => null);
          mark('decide', { step, question: 'done', ms: Date.now() - t, answer: d?.answer });
          if (d && d.answer === false && d.confidence >= 0.6) {
            history.push({ step, text: `you said done, but a check of the screen says it is not: ${d.reason || 'not finished'}. Look again and finish the task.` });
            continue;
          }
        }
        const out = end.text || thought || (end.op === 'done' ? 'Done.' : 'Could not do it.');
        return finish(end.op === 'done' ? 'done' : 'failed', end.op === 'done', report(out, record, isLive));
      }
      if (!isLive && mode !== 'read' && step === steps) return finish('done', true, report(thought || 'Dry run: this is what it would do.', record, isLive));
      if (refused && history.filter((h) => /refused|failed:/.test(h.text)).length >= 3) return finish('failed', false, report('Stopped: three of its commands were refused or failed.', record, isLive, thought));
    }
    return finish('out-of-steps', false, report(`Ran out of steps (${steps}) before the task was done.`, record, isLive));
  } catch (e) {
    if (e.name === 'AbortError' || signal?.aborted) return finish('stopped', false, report('Stopped before finishing.', record, isLive));
    return { ...finish('error', false, report(`Error: ${e.message}`, record, isLive)), error: e.message };
  } finally {
    release();
    rmSync(dir, { recursive: true, force: true });
  }
}

const pick = (a) => ({ x: a.x, y: a.y });

function addUsage(a, b) {
  if (!b) return a;
  const u = a || { inputTokens: 0, outputTokens: 0 };
  return { inputTokens: u.inputTokens + (b.inputTokens || 0), outputTokens: u.outputTokens + (b.outputTokens || 0), ...((u.costUsd ?? b.costUsd) !== undefined ? { costUsd: (u.costUsd || 0) + (b.costUsd || 0) } : {}) };
}

/** The final answer: the model's report, then what was done (or would be). */
function report(summary, record, live, thought = '') {
  const lines = [summary.trim()];
  if (thought && !summary.includes(thought)) lines.push('', `Last look: ${thought}`);
  if (record.length) {
    lines.push('', live ? 'What it did on the screen:' : 'Dry run (live input is off; turn it on with `headagent screen live on`). It would:');
    let last = 0;
    for (const r of record.slice(-40)) {
      lines.push(`${r.step !== last ? `- step ${r.step}: ` : '  '}${r.action}${r.approval ? `   ← needs your OK: ${r.approval}` : ''}`);
      last = r.step;
    }
  }
  return lines.join('\n');
}
