import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAccelerator, toElectronAccelerator, describeHotkey, createHoldMatcher, KEYCODES, MODIFIER_CODES } from '../src/lib/hotkey.js';

test('parses accelerators, including CmdOrCtrl per platform', () => {
  assert.deepEqual(parseAccelerator('Ctrl+Space'), { ctrl: true, alt: false, shift: false, meta: false, key: 'Space' });
  assert.deepEqual(parseAccelerator('CmdOrCtrl+Shift+k', 'darwin'), { ctrl: false, alt: false, shift: true, meta: true, key: 'K' });
  assert.equal(parseAccelerator('CmdOrCtrl+k', 'linux').ctrl, true);
  assert.equal(parseAccelerator('Option+F5').key, 'F5');
  assert.equal(parseAccelerator('Ctrl+Alt+.').key, 'Period');
  assert.throws(() => parseAccelerator('Ctrl'), /needs a key/);
  assert.throws(() => parseAccelerator('Ctrl+A+B'), /two keys/);
  assert.throws(() => parseAccelerator('Ctrl+Nope'), /Unknown key/);
});

test('builds Electron accelerators and labels', () => {
  assert.equal(toElectronAccelerator(parseAccelerator('Ctrl+Space')), 'Control+Space');
  assert.equal(toElectronAccelerator(parseAccelerator('Ctrl+Alt+.')), 'Control+Alt+.');
  assert.equal(describeHotkey(parseAccelerator('Ctrl+Space'), 'linux'), 'Ctrl+Space');
  assert.equal(describeHotkey(parseAccelerator('Ctrl+Space'), 'darwin'), '⌃Space');
});

test('hold matcher: press once, ignore repeats, release on key or modifier up', () => {
  const m = createHoldMatcher(parseAccelerator('Ctrl+Space'));
  const space = { keycode: KEYCODES.Space, ctrlKey: true };
  assert.equal(m.keydown({ keycode: KEYCODES.Space }), null); // no Ctrl
  assert.equal(m.keydown({ ...space, shiftKey: true }), null); // extra modifier
  assert.equal(m.keydown(space), 'press');
  assert.equal(m.keydown(space), null);
  assert.equal(m.keyup({ keycode: KEYCODES.A }), null);
  assert.equal(m.keyup({ keycode: MODIFIER_CODES.ctrl[0] }), 'release');
  assert.equal(m.keyup({ keycode: KEYCODES.Space }), null);
  assert.equal(m.keydown(space), 'press');
  assert.equal(m.keyup({ keycode: KEYCODES.Space }), 'release');
  assert.equal(m.involves(KEYCODES.Space), true);
  assert.equal(m.involves(MODIFIER_CODES.ctrl[1]), true);
  assert.equal(m.involves(KEYCODES.A), false);
});
