import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildView, taskSteps, currentTask, companionPhase, connectionLabel } from '../src/lib/view.js';

const task = { id: 't1', text: 'find the search field', status: 'running', input: 'dry-run', steps: [
  { step: 1, thought: 'I see a browser', actions: ['click 400 80'], live: false },
  { step: 2, thought: 'look again', actions: [], live: false },
] };

test('steps: done rows, then the current one while running', () => {
  const rows = taskSteps(task, { phase: 'thinking' });
  assert.deepEqual(rows.map((r) => [r.state, r.text]), [['done', 'click 400 80'], ['done', 'look again'], ['current', 'Looking at the screen…']]);
  assert.equal(rows[0].detail, 'I see a browser');
});

test('steps: a waiting row names the confirmation', () => {
  const rows = taskSteps({ ...task, status: 'waiting' }, { confirms: [{ taskId: 't1', action: 'press Send', reason: 'sends it' }] });
  assert.deepEqual(rows.at(-1), { key: 'wait', state: 'waiting', text: 'Waiting for you: press Send', detail: 'sends it' });
  assert.equal(taskSteps({ ...task, status: 'done' }).length, 2);
  assert.deepEqual(taskSteps(null), []);
});

test('current task: the live one before the newest', () => {
  assert.equal(currentTask([{ id: 'new', status: 'queued' }, { id: 'old', status: 'running' }]).id, 'old');
  assert.equal(currentTask([{ id: 'a', status: 'done' }]).id, 'a');
  assert.equal(currentTask([]), null);
});

test('Drive and Background are disabled until live input is on', () => {
  const off = buildView({ mirror: { settings: { live: false, input: 'dry-run' }, tasks: [] } });
  assert.deepEqual(off.inputModes.map((m) => m.enabled), [true, false, false]);
  assert.match(off.inputModes[2].why, /live input/);
  const on = buildView({ mirror: { settings: { live: true, input: 'drive' }, tasks: [task] }, connection: { state: 'connected' } });
  assert.deepEqual(on.inputModes.map((m) => m.enabled), [true, true, true]);
  assert.equal(on.inputModes[2].selected, true);
  assert.equal(on.task.active, true);
  assert.equal(on.busy, true);
  assert.equal(on.connection.label, 'Connected');
});

test('confirmations in the view carry the pill text', () => {
  const v = buildView({ confirms: [{ id: 'c', taskId: 't1', action: 'press Send', reason: '', state: 'pending', remainingMs: 12_300, timeoutMs: 30_000 }] });
  assert.equal(v.confirms[0].countdown, 'cancels in 13 s');
});

test('connection labels and the companion phase', () => {
  assert.equal(connectionLabel('reconnecting', 4000), 'Reconnecting… · retry in 4 s');
  assert.equal(connectionLabel('offline'), 'Not running');
  assert.equal(companionPhase({ phase: 'working' }, { state: 'recording' }), 'listening');
  assert.equal(companionPhase({ phase: 'working' }, { state: 'idle' }), 'working');
  assert.equal(companionPhase({}, {}), 'idle');
});
