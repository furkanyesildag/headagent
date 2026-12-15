import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveServeCommand, findOnPath, scriptBehind } from '../src/lib/launcher.js';

const fsOf = (files, links = {}) => ({ exists: (p) => files.includes(p) || p in links, realpath: (p) => links[p] || p });

test('the setting wins; a .js entry runs with the app\'s own runtime as Node', () => {
  const r = resolveServeCommand({ settingPath: '/opt/ha/bin/headagent.js', env: { PATH: '/usr/bin' }, platform: 'linux', execPath: '/app/electron', ...fsOf(['/opt/ha/bin/headagent.js', '/usr/bin/headagent']), extraArgs: ['--port', '9000'], extraEnv: { ANTHROPIC_API_KEY: 'k' } });
  assert.equal(r.how, 'setting');
  assert.equal(r.command, '/app/electron');
  assert.deepEqual(r.args, ['/opt/ha/bin/headagent.js', 'screen', 'serve', '--port', '9000']);
  assert.equal(r.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(r.env.ANTHROPIC_API_KEY, 'k');
});

test('headagent on PATH: an npm symlink resolves to its script', () => {
  const fs = fsOf([], { '/usr/local/bin/headagent': '/usr/local/lib/node_modules/headagent/bin/headagent.js' });
  const r = resolveServeCommand({ env: { PATH: '/usr/bin:/usr/local/bin' }, platform: 'linux', execPath: 'E', ...fs });
  assert.equal(r.how, 'path');
  assert.deepEqual(r.args.slice(0, 3), ['/usr/local/lib/node_modules/headagent/bin/headagent.js', 'screen', 'serve']);
});

test('headagent on PATH that is not a script runs directly', () => {
  const r = resolveServeCommand({ env: { PATH: '/bin' }, platform: 'linux', execPath: 'E', ...fsOf(['/bin/headagent']) });
  assert.deepEqual([r.command, r.args, r.env.ELECTRON_RUN_AS_NODE], ['/bin/headagent', ['screen', 'serve'], undefined]);
});

test('Windows npm shim: finds node_modules/headagent next to the .cmd', () => {
  const dir = 'C:\\Users\\u\\AppData\\Roaming\\npm';
  const fs = fsOf([`${dir}\\headagent.cmd`, `${dir}\\node_modules\\headagent\\bin\\headagent.js`]);
  const r = resolveServeCommand({ env: { Path: `C:\\Windows;${dir}`, PATHEXT: '.EXE;.CMD' }, platform: 'win32', execPath: 'E.exe', ...fs });
  assert.equal(r.how, 'path');
  assert.equal(r.args[0], `${dir}\\node_modules\\headagent\\bin\\headagent.js`);
  assert.equal(findOnPath('headagent', { env: { Path: dir, PATHEXT: '.CMD' }, platform: 'win32', exists: fs.exists }), `${dir}\\headagent.cmd`);
});

test('falls back to the repo bin, else nothing', () => {
  const r = resolveServeCommand({ env: { PATH: '' }, platform: 'linux', execPath: 'E', repoBin: '/repo/bin/headagent.js', ...fsOf(['/repo/bin/headagent.js']) });
  assert.equal(r.how, 'repo');
  assert.equal(resolveServeCommand({ env: {}, platform: 'linux', execPath: 'E', repoBin: '/repo/bin/headagent.js', ...fsOf([]) }), null);
  // A setting that does not exist is skipped.
  assert.equal(resolveServeCommand({ settingPath: '/nope.js', env: {}, platform: 'linux', ...fsOf([]) }), null);
});

test('scriptBehind gives up on an unknown binary', () => {
  assert.equal(scriptBehind('/bin/headagent', { exists: () => false, platform: 'linux' }), null);
  assert.equal(scriptBehind('/x/cli.mjs', { exists: () => false, platform: 'linux' }), '/x/cli.mjs');
});
