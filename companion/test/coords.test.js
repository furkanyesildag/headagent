import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inputToDip, toOverlay, displayAt, hitTest, placePill } from '../src/lib/coords.js';

const single2x = [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }];
const dual = [
  { id: 1, bounds: { x: 0, y: 0, width: 1280, height: 720 }, scaleFactor: 1.5 },
  { id: 2, bounds: { x: 1280, y: 0, width: 1280, height: 720 }, scaleFactor: 1.5 },
];

test('macOS points are DIP already', () => {
  assert.deepEqual(inputToDip({ x: 700, y: 300 }, { platform: 'darwin', displays: single2x }), { x: 700, y: 300 });
});

test('Linux X11 pixels are divided by the scale factor', () => {
  assert.deepEqual(inputToDip({ x: 1400, y: 600 }, { platform: 'linux', displays: single2x }), { x: 700, y: 300 });
  assert.deepEqual(inputToDip({ x: 2880, y: 540 }, { platform: 'linux', displays: dual }), { x: 1920, y: 360 });
  assert.deepEqual(inputToDip({ x: 10, y: 10 }, { platform: 'linux', displays: [] }), { x: 10, y: 10 });
});

test('Windows uses screenToDipPoint when there is one, else the display scale', () => {
  const calls = [];
  const screenToDipPoint = (p) => { calls.push(p); return { x: p.x / 1.25, y: p.y / 1.25 }; };
  assert.deepEqual(inputToDip({ x: 1250, y: 125 }, { platform: 'win32', screenToDipPoint }), { x: 1000, y: 100 });
  assert.equal(calls.length, 1);
  assert.deepEqual(inputToDip({ x: 2880, y: 540 }, { platform: 'win32', displays: dual }), { x: 1920, y: 360 });
});

test('bad input is null', () => {
  assert.equal(inputToDip({ x: 'a', y: 1 }, { platform: 'linux' }), null);
  assert.equal(inputToDip(null, { platform: 'linux' }), null);
  assert.equal(toOverlay(null, dual), null);
});

test('a DIP point maps into its display\'s overlay; off-screen points go to the nearest', () => {
  assert.deepEqual(toOverlay({ x: 1920, y: 360 }, dual), { display: dual[1], displayId: 2, x: 640, y: 360 });
  assert.equal(displayAt({ x: -50, y: 10 }, dual).id, 1);
  assert.equal(displayAt({ x: 9999, y: 10 }, dual).id, 2);
});

test('hit test with padding', () => {
  const rects = [{ x: 100, y: 100, width: 200, height: 60 }];
  assert.equal(hitTest({ x: 150, y: 120 }, rects), true);
  assert.equal(hitTest({ x: 96, y: 120 }, rects), false);
  assert.equal(hitTest({ x: 96, y: 120 }, rects, 6), true);
  assert.equal(hitTest({ x: 1, y: 1 }, []), false);
});

test('the pill sits beside the target and flips at the screen edges', () => {
  const area = { width: 1000, height: 800 };
  const size = { width: 300, height: 90 };
  assert.deepEqual(placePill({ x: 100, y: 100 }, size, area), { x: 118, y: 118 });
  assert.deepEqual(placePill({ x: 950, y: 780 }, size, area), { x: 632, y: 672 });
});
