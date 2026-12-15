import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { configDir, tokenPath, readToken } from '../src/lib/token.js';

const home = '/home/u';

test('config dir follows the spec: HEADAGENT_HOME, then XDG_CONFIG_HOME, then ~/.config', () => {
  assert.equal(configDir({}, home), join(home, '.config', 'headagent'));
  assert.equal(configDir({ XDG_CONFIG_HOME: '/x' }, home), join('/x', 'headagent'));
  assert.equal(configDir({ HEADAGENT_HOME: '/h', XDG_CONFIG_HOME: '/x' }, home), join('/h', '.config', 'headagent'));
  assert.equal(tokenPath({}, home), join(home, '.config', 'headagent', 'screen-token'));
});

test('the env token wins over the file, trimmed', () => {
  const r = readToken({ env: { HEADAGENT_SCREEN_TOKEN: '  abc \n' }, home, readFile: () => 'file' });
  assert.deepEqual([r.token, r.source], ['abc', 'env']);
});

test('the token file is read and trimmed; a missing or empty file is no token', () => {
  const files = { [join(home, '.config', 'headagent', 'screen-token')]: 'tok123\n' };
  const readFile = (p) => { if (!(p in files)) throw Object.assign(new Error('nope'), { code: 'ENOENT' }); return files[p]; };
  assert.deepEqual(readToken({ env: {}, home, readFile }).token, 'tok123');
  assert.equal(readToken({ env: { XDG_CONFIG_HOME: '/elsewhere' }, home, readFile }).token, null);
  assert.equal(readToken({ env: { HEADAGENT_SCREEN_TOKEN: '   ' }, home, readFile: () => '  ' }).source, 'none');
});
