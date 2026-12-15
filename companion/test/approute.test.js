import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { resolveAppUrl, CSP } from '../src/lib/approute.js';

const dirs = { rendererDir: resolve('/app/src/renderer'), libDir: resolve('/app/src/lib') };

test('serves renderer files and the shared lib modules only', () => {
  assert.equal(resolveAppUrl('app://companion/popover/index.html', dirs), join(dirs.rendererDir, 'popover', 'index.html'));
  assert.equal(resolveAppUrl('app://companion/lib/coords.js', dirs), join(dirs.libDir, 'coords.js'));
  assert.equal(resolveAppUrl('app://companion/lib/token.js', dirs), null);
  // The URL parser folds "..": what is left stays inside the renderer folder.
  assert.equal(resolveAppUrl('app://companion/lib/../main/main.js', dirs), join(dirs.rendererDir, 'main', 'main.js'));
});

test('refuses traversal, other hosts and schemes, and unknown file types', () => {
  const inside = (p) => p === null || p.startsWith(dirs.rendererDir + '/') || p.startsWith(dirs.libDir + '/');
  for (const u of ['app://companion/%2e%2e/%2e%2e/main/main.js', 'app://companion/../../../etc/x.js', 'app://companion/popover/%2e%2e%2f%2e%2e%2fx.js']) {
    assert.ok(inside(resolveAppUrl(u, dirs)), u);
  }
  assert.equal(resolveAppUrl('app://companion/popover/..%2f..%2fmain.js', dirs), null);
  assert.equal(resolveAppUrl('app://companion/popover/a%5c..%5cb.js', dirs), null);
  assert.equal(resolveAppUrl('app://evil/popover/index.html', dirs), null);
  assert.equal(resolveAppUrl('file:///etc/passwd', dirs), null);
  assert.equal(resolveAppUrl('app://companion/popover/secret.txt', dirs), null);
  assert.equal(resolveAppUrl('app://companion/', dirs), null);
  assert.equal(resolveAppUrl('not a url', dirs), null);
});

test('the CSP allows no remote content and no inline script', () => {
  assert.match(CSP, /default-src 'none'/);
  assert.match(CSP, /script-src 'self'(;|$)/);
  assert.doesNotMatch(CSP, /unsafe-inline|unsafe-eval|https?:/);
});
