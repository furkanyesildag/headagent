// How to start the brain (`headagent screen serve`) when nothing answers on the port.
// Order: the path in the app's settings, else `headagent` on PATH, else this repo's
// ../bin/headagent.js (when the app runs from a headagent checkout, not packaged).
// A .js entry runs with the app's own executable and ELECTRON_RUN_AS_NODE=1, so no separate Node
// is needed. Pure: the file system is injected.

import path from 'node:path';

const pathFor = (platform) => (platform === 'win32' ? path.win32 : path.posix);

const SERVE_ARGS = ['screen', 'serve'];

function pathDirs(env, platform) {
  const raw = env.PATH ?? env.Path ?? env.path ?? '';
  return raw.split(platform === 'win32' ? ';' : ':').filter(Boolean);
}

/** `headagent` on PATH → its file, or null. */
export function findOnPath(name, { env = process.env, platform = process.platform, exists }) {
  const exts = platform === 'win32'
    ? ['', ...(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.toLowerCase())]
    : [''];
  for (const dir of pathDirs(env, platform)) {
    for (const ext of exts) {
      const p = pathFor(platform).join(dir, name + ext);
      if (exists(p)) return p;
    }
  }
  return null;
}

/**
 * The JavaScript entry behind a launcher file, when it can be found:
 *   - a .js / .mjs file is itself;
 *   - a symlink (npm on macOS/Linux) resolves to ../lib/node_modules/headagent/bin/headagent.js;
 *   - an npm .cmd / .ps1 shim on Windows sits next to node_modules/headagent/bin/headagent.js.
 */
export function scriptBehind(file, { realpath = (p) => p, exists, platform = process.platform }) {
  const { join, dirname } = pathFor(platform);
  if (/\.(m?js)$/i.test(file)) return file;
  let real = file;
  try { real = realpath(file); } catch { /* keep it */ }
  if (/\.(m?js)$/i.test(real)) return real;
  const shimTarget = join(dirname(file), 'node_modules', 'headagent', 'bin', 'headagent.js');
  if (exists(shimTarget)) return shimTarget;
  return null;
}

/**
 * resolveServeCommand(opts) → { command, args, env, how, entry } or null when there is no headagent.
 *   settingPath: the user's path to headagent (a .js file or an executable)
 *   repoBin:     this repo's bin/headagent.js (pass only when not packaged)
 *   execPath:    process.execPath (Electron)
 *   extraArgs:   e.g. ['--port', '8765']
 *   extraEnv:    API keys from secure storage
 */
export function resolveServeCommand({
  settingPath = '',
  env = process.env,
  platform = process.platform,
  exists,
  realpath,
  repoBin = null,
  execPath = process.execPath,
  extraArgs = [],
  extraEnv = {},
}) {
  const asNode = (entry, how) => ({
    command: execPath,
    args: [entry, ...SERVE_ARGS, ...extraArgs],
    env: { ...env, ...extraEnv, ELECTRON_RUN_AS_NODE: '1' },
    how,
    entry,
  });
  const direct = (file, how) => ({
    command: file,
    args: [...SERVE_ARGS, ...extraArgs],
    env: { ...env, ...extraEnv },
    how,
    entry: file,
    shell: platform === 'win32' && /\.(cmd|bat)$/i.test(file),
  });

  const setting = String(settingPath || '').trim();
  if (setting) {
    const P = pathFor(platform);
    const p = P.isAbsolute(setting) ? setting : P.resolve(setting);
    if (exists(p)) {
      const js = scriptBehind(p, { realpath, exists, platform });
      return js ? asNode(js, 'setting') : direct(p, 'setting');
    }
  }
  const onPath = findOnPath('headagent', { env, platform, exists });
  if (onPath) {
    const js = scriptBehind(onPath, { realpath, exists, platform });
    return js ? asNode(js, 'path') : direct(onPath, 'path');
  }
  if (repoBin && exists(repoBin)) return asNode(repoBin, 'repo');
  return null;
}
