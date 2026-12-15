// The brain's lifecycle: is `headagent screen serve` answering? If not, start it (with the app's
// own runtime as Node and the API keys from secure storage in its environment), log it to the
// app's logs folder, restart it if it dies, and stop it on quit when the app started it.

import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { existsSync, realpathSync, openSync, closeSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { resolveServeCommand } from '../lib/launcher.js';
import { keyEnv } from '../lib/models.js';
import { HttpError, isOffline, DEFAULT_PORT } from '../lib/protocol.js';
import { backoffDelay } from '../lib/backoff.js';

const HEALTH_WAIT_MS = 25_000;
const MAX_RESTARTS = 5;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class ServerManager extends EventEmitter {
  /**
   * store:   the app store (settings, keys)
   * client:  the ScreenClient (health checks)
   * logDir:  where brain.log goes
   * repoBin: this repo's bin/headagent.js when running unpackaged from a checkout, else null
   */
  constructor({ store, client, logDir, repoBin, log }) {
    super();
    this.store = store;
    this.client = client;
    this.logDir = logDir;
    this.repoBin = repoBin;
    this.log = log;
    this.child = null;
    this.owned = false;
    this.quitting = false;
    this.restarts = 0;
    this.ensuring = null;
    this.state = 'unknown'; // running | starting | offline | unauthorized | missing | failed
    this.lastError = null;
    this.how = null;
  }

  setState(state, error = null) {
    this.state = state;
    this.lastError = error;
    this.emit('state', { state, error, owned: this.owned, how: this.how });
  }

  get logFile() { return join(this.logDir, 'brain.log'); }

  /** Make sure a server answers. Starts one when nothing listens and auto-start is on. */
  ensure({ start = this.store.get('autoStart') } = {}) {
    if (this.ensuring) return this.ensuring;
    this.ensuring = (async () => {
      try {
        await this.client.health();
        this.setState('running');
        return 'running';
      } catch (e) {
        if (e instanceof HttpError && e.status === 401) { this.setState('unauthorized', 'The server is running but refused the token. If you set HEADAGENT_SCREEN_TOKEN for it, set the same for this app.'); return 'unauthorized'; }
        if (e instanceof HttpError) { this.setState('running', e.message); return 'running'; }
        if (!isOffline(e)) this.log?.('health check failed:', e.message);
        if (!start || this.child) { this.setState(this.child ? 'starting' : 'offline', e.message); return this.state; }
        return await this.start();
      } finally {
        this.ensuring = null;
      }
    })();
    return this.ensuring;
  }

  command() {
    const port = Number(this.store.get('port')) || DEFAULT_PORT;
    const host = this.store.get('host') || '127.0.0.1';
    const extraArgs = [];
    if (port !== DEFAULT_PORT) extraArgs.push('--port', String(port));
    if (host !== '127.0.0.1') extraArgs.push('--host', host);
    return resolveServeCommand({
      settingPath: this.store.get('headagentPath'),
      exists: existsSync,
      realpath: realpathSync,
      repoBin: this.repoBin,
      execPath: process.execPath,
      extraArgs,
      extraEnv: keyEnv(this.store.keys()),
    });
  }

  async start() {
    const cmd = this.command();
    if (!cmd) {
      this.setState('missing', 'headagent was not found. Install it (npm i -g headagent) or set its path in Setup.');
      return 'missing';
    }
    this.how = cmd.how;
    this.setState('starting');
    let fd = null;
    try { fd = openSync(this.logFile, 'a'); } catch (e) { this.log?.('cannot open brain.log:', e.message); }
    this.log?.(`starting the brain (${cmd.how}): ${cmd.command} ${cmd.args.join(' ')}`);
    let child;
    try {
      child = spawn(cmd.command, cmd.args, {
        env: cmd.env,
        stdio: ['ignore', fd ?? 'ignore', fd ?? 'ignore'],
        windowsHide: true,
        shell: Boolean(cmd.shell),
      });
    } catch (e) {
      if (fd != null) closeSync(fd);
      this.setState('failed', `Could not start headagent: ${e.message}`);
      return 'failed';
    }
    if (fd != null) closeSync(fd); // the child has its own copy
    this.child = child;
    this.owned = true;
    const startedAt = Date.now();
    child.on('error', (e) => { this.log?.('brain error:', e.message); });
    child.on('exit', (code, signal) => {
      this.log?.(`the brain exited (code ${code}, signal ${signal})`);
      if (this.child === child) this.child = null;
      this.owned = false;
      if (this.quitting) return;
      this.setState('offline', `headagent stopped (code ${code ?? signal}). See ${this.logFile}.`);
      if (Date.now() - startedAt > 60_000) this.restarts = 0;
      if (this.restarts < MAX_RESTARTS) {
        const delay = backoffDelay(this.restarts++, { base: 1000, max: 30_000 });
        setTimeout(() => { if (!this.quitting && !this.child) this.ensure({ start: true }); }, delay);
      } else {
        this.setState('failed', `headagent keeps stopping. See ${this.logFile}.`);
      }
    });

    const deadline = Date.now() + HEALTH_WAIT_MS;
    while (Date.now() < deadline && this.child === child) {
      await sleep(300);
      try {
        await this.client.health();
        this.setState('running');
        this.emit('started');
        return 'running';
      } catch (e) {
        if (e instanceof HttpError && e.status === 401) {
          // The token file is written on first start; the client re-reads it on every request.
          continue;
        }
      }
    }
    if (this.child === child) { this.setState('failed', `headagent did not answer within ${HEALTH_WAIT_MS / 1000} s. See ${this.logFile}.`); return 'failed'; }
    return this.state;
  }

  /** Stop the brain if this app started it. Resolves when it is gone (or after a timeout). */
  async stop({ timeoutMs = 3000 } = {}) {
    const child = this.child;
    if (!child || !this.owned) return;
    await new Promise((resolve) => {
      const done = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, timeoutMs);
      child.once('exit', done);
      try { child.kill('SIGTERM'); } catch { done(); }
    });
    this.child = null;
    this.owned = false;
  }

  /** New API keys: restart the brain so it gets them (only when this app started it). */
  async restartForKeys() {
    if (!this.owned) return false;
    this.quitting = true;
    await this.stop();
    this.quitting = false;
    this.restarts = 0;
    await this.ensure({ start: true });
    return true;
  }

  logSize() { try { return statSync(this.logFile).size; } catch { return 0; } }
}
