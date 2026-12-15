import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDoubleEsc, createTakeover, syntheticWindowMs } from '../src/lib/stop.js';

function clock(t = 0) { return { now: () => t, at: (v) => { t = v; } }; }

test('Esc twice within a second stops; slower presses do not', () => {
  const c = clock();
  const d = createDoubleEsc({ now: c.now });
  assert.equal(d.press(), false); d.release();
  c.at(1200);
  assert.equal(d.press(), false); d.release();
  c.at(1900);
  assert.equal(d.press(), true); d.release();
  c.at(2100); // a third press starts over
  assert.equal(d.press(), false);
});

test('a held Esc (key repeat) is not a double press', () => {
  const c = clock();
  const d = createDoubleEsc({ now: c.now });
  assert.equal(d.press(), false);
  c.at(100);
  assert.equal(d.press(), false); // repeat, never released
  d.release();
  c.at(300);
  assert.equal(d.press(), true);
});

test('takeover: only while active, above the movement threshold, once', () => {
  const c = clock();
  const t = createTakeover({ now: c.now, thresholdPx: 8 });
  assert.equal(t.mouseMove(0, 0), false); // inactive
  assert.equal(t.keyDown(30), false);
  t.setActive(true);
  assert.equal(t.mouseMove(100, 100), false); // first sample: the anchor
  assert.equal(t.mouseMove(103, 104), false); // 5 px of jitter
  assert.equal(t.mouseMove(120, 100), true);
  assert.equal(t.mouseMove(200, 200), false); // already fired
  t.rearm();
  assert.equal(t.mouseDown(), true);
});

test('takeover ignores the app\'s own input right after an act', () => {
  const c = clock(1000);
  const t = createTakeover({ now: c.now });
  t.setActive(true);
  t.mouseMove(0, 0);
  t.markSynthetic(500, 400, 'click 500 400');
  assert.equal(t.mouseMove(500, 400), false);
  assert.equal(t.mouseDown(500, 400), false);
  assert.equal(t.keyDown(30), false);
  c.at(1149);
  assert.equal(t.keyDown(30), false);
  c.at(1150);
  assert.equal(t.mouseMove(503, 402), false); // anchor moved with the synthetic move
  assert.equal(t.keyDown(30), true);
});

test('a move or click onto the announced point is the agent\'s, even after the short window', () => {
  const c = clock(0);
  const t = createTakeover({ now: c.now });
  t.setActive(true);
  t.mouseMove(10, 10);
  t.markSynthetic(800, 600, 'click 800 600'); // aim
  c.at(900);                                  // the OS moved the pointer late
  assert.equal(t.mouseMove(801, 600), false);
  assert.equal(t.mouseDown(801, 600), false);
  assert.equal(t.mouseDown(300, 300), true);  // elsewhere: the human
  c.at(5000);
  t.rearm();
  t.mouseMove(801, 600);
  assert.equal(t.mouseMove(840, 640), true);  // the expectation expired
});

test('typing gets a longer synthetic window; ignored keys never trip', () => {
  assert.equal(syntheticWindowMs('click 1 2'), 150);
  assert.equal(syntheticWindowMs('type "hello"'), 150 + 5 * 40);
  assert.equal(syntheticWindowMs(`type "${'x'.repeat(1000)}"`), 5000);
  const t = createTakeover({ now: () => 0, ignoreKey: (k) => k === 57 });
  t.setActive(true);
  assert.equal(t.keyDown(57), false);
  assert.equal(t.keyDown(30), true);
});
