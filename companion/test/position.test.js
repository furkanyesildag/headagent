import { test } from 'node:test';
import assert from 'node:assert/strict';
import { popoverPosition } from '../src/lib/position.js';

const size = { width: 380, height: 560 };

test('macOS menu bar: centred under the icon, kept on screen', () => {
  const workArea = { x: 0, y: 25, width: 1440, height: 875 };
  assert.deepEqual(popoverPosition({ trayBounds: { x: 1200, y: 0, width: 24, height: 24 }, workArea, size, platform: 'darwin' }), { x: 1022, y: 33 });
  assert.deepEqual(popoverPosition({ trayBounds: { x: 1420, y: 0, width: 20, height: 24 }, workArea, size, platform: 'darwin' }), { x: 1052, y: 33 });
});

test('Windows taskbar at the bottom: above the icon', () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1040 };
  assert.deepEqual(popoverPosition({ trayBounds: { x: 1700, y: 1044, width: 32, height: 32 }, workArea, size, platform: 'win32' }), { x: 1526, y: 472 });
});

test('a taskbar on the left side opens beside it', () => {
  const workArea = { x: 60, y: 0, width: 1860, height: 1080 };
  const p = popoverPosition({ trayBounds: { x: 10, y: 900, width: 40, height: 40 }, workArea, size, platform: 'win32' });
  assert.equal(p.x, 68);
});

test('no tray bounds (Linux): top-right corner; Windows: bottom-right', () => {
  const workArea = { x: 0, y: 32, width: 1920, height: 1048 };
  assert.deepEqual(popoverPosition({ trayBounds: { x: 0, y: 0, width: 0, height: 0 }, workArea, size, platform: 'linux' }), { x: 1532, y: 40 });
  assert.deepEqual(popoverPosition({ trayBounds: null, workArea, size, platform: 'win32' }), { x: 1532, y: 512 });
});
