import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialPtt, pttReduce, MIN_HOLD_MS, MAX_RECORD_MS } from '../src/lib/ptt.js';

function run(events) {
  let s = initialPtt();
  const effects = [];
  for (const e of events) { const r = pttReduce(s, e); s = r.state; effects.push(...r.effects); }
  return { s, effects };
}

test('hold to talk: down starts, up stops, audio uploads, the answer ends it', () => {
  const { s, effects } = run([
    { type: 'down', at: 0 },
    { type: 'down', at: 30 }, // key repeat
    { type: 'up', at: 1200 },
    { type: 'audio', at: 1300, size: 4000 },
    { type: 'uploaded', at: 2000, text: 'open the mail app' },
  ]);
  assert.deepEqual(effects, ['start', 'stop', 'upload']);
  assert.equal(s.state, 'idle');
  assert.equal(s.transcript, 'open the mail app');
});

test('a short tap is not a recording', () => {
  const { s, effects } = run([{ type: 'down', at: 0 }, { type: 'up', at: MIN_HOLD_MS - 1 }]);
  assert.deepEqual(effects, ['start', 'cancel']);
  assert.equal(s.state, 'idle');
});

test('toggle mode (no key-up available): press to start, press again to send', () => {
  const { s, effects } = run([{ type: 'toggle', at: 0 }, { type: 'up', at: 500 }, { type: 'toggle', at: 3000 }]);
  assert.deepEqual(effects, ['start', 'stop']);
  assert.equal(s.state, 'sending');
});

test('a stuck key ends the recording at the maximum length', () => {
  const { s, effects } = run([{ type: 'down', at: 0 }, { type: 'tick', at: 1000 }, { type: 'tick', at: MAX_RECORD_MS }]);
  assert.deepEqual(effects, ['start', 'stop']);
  assert.equal(s.state, 'sending');
});

test('empty audio, recorder errors and failed uploads end in idle with an error', () => {
  assert.equal(run([{ type: 'down', at: 0 }, { type: 'up', at: 900 }, { type: 'audio', size: 0 }]).s.error, 'Nothing was recorded.');
  const r = run([{ type: 'down', at: 0 }, { type: 'recorder-error', error: 'Microphone blocked' }]);
  assert.deepEqual(r.effects, ['start', 'cancel']);
  assert.equal(r.s.error, 'Microphone blocked');
  const f = run([{ type: 'down', at: 0 }, { type: 'up', at: 900 }, { type: 'audio', size: 10 }, { type: 'failed', error: '502' }]);
  assert.deepEqual([f.s.state, f.s.error], ['idle', '502']);
});

test('cancel while recording throws the audio away; audio after a cancel is ignored', () => {
  const r = run([{ type: 'down', at: 0 }, { type: 'cancel' }, { type: 'audio', size: 99 }]);
  assert.deepEqual(r.effects, ['start', 'cancel']);
  assert.equal(r.s.state, 'idle');
});

test('a new press while sending is ignored', () => {
  const r = run([{ type: 'down', at: 0 }, { type: 'up', at: 900 }, { type: 'down', at: 1000 }, { type: 'toggle', at: 1100 }]);
  assert.deepEqual(r.effects, ['start', 'stop']);
});
