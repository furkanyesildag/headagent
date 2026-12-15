// Where the screen server's token lives (spec/screen-protocol.md, "Token"):
// HEADAGENT_SCREEN_TOKEN, else <config dir>/screen-token, where <config dir> is
// $HEADAGENT_HOME/.config/headagent, $XDG_CONFIG_HOME/headagent or ~/.config/headagent
// (the same rules as headagent's src/config.js). Pure: env, home and readFile are injectable.

import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

export function configDir(env = process.env, home = homedir()) {
  if (env.HEADAGENT_HOME) return join(env.HEADAGENT_HOME, '.config', 'headagent');
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'headagent');
}

export const tokenPath = (env = process.env, home = homedir()) => join(configDir(env, home), 'screen-token');

/** { token, source: 'env' | 'file' | 'none', path } — never throws. */
export function readToken({ env = process.env, home = homedir(), readFile = (p) => readFileSync(p, 'utf8') } = {}) {
  const fromEnv = typeof env.HEADAGENT_SCREEN_TOKEN === 'string' ? env.HEADAGENT_SCREEN_TOKEN.trim() : '';
  const path = tokenPath(env, home);
  if (fromEnv) return { token: fromEnv, source: 'env', path };
  try {
    const t = String(readFile(path)).trim();
    if (t) return { token: t, source: 'file', path };
  } catch { /* not created yet */ }
  return { token: null, source: 'none', path };
}
