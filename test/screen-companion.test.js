// The companion app's protocol client (companion/src/lib/protocol.js, plain ESM, no Electron)
// against the real brain server and engine, on the fake screen with a scripted model: the two
// sides were written from the spec, this checks they agree. Never the real screen or a real model.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ScreenClient } from '../companion/src/lib/protocol.js';
import { makeEngine, setLive } from '../src/screen/index.js';
import { startServer } from '../src/screen/server.js';

const until = async (cond, ms = 8000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

test('companion client ↔ brain server: task, confirmation over the socket, voice, stop', { skip: typeof globalThis.WebSocket !== 'function' && 'needs a global WebSocket (Node 22+)' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'headagent-companion-'));
  const replies = join(dir, 'replies.json');
  writeFileSync(replies, JSON.stringify(['confirm "sends the message"\nclick 100 100', 'done "sent"']));
  const env = {
    ...process.env, HEADAGENT_HOME: dir, HEADAGENT_SCREEN_DRIVER: 'fake', HEADAGENT_SCREEN_FAKE_LOG: join(dir, 'input.log'),
    HEADAGENT_SCREEN_DECIDER: 'none', HEADAGENT_STT: 'fake:say hello', HEADAGENT_SCREEN_MODEL: `fake:${replies}`,
  };
  delete env.HEADAGENT_SCREEN_LIVE;
  setLive(true, env); // as the user would, in their own config
  const token = 'companion-test-token';
  const srv = await startServer({ engine: makeEngine({ env }), host: '127.0.0.1', port: 0, token, log: () => {} });
  const client = new ScreenClient({ port: srv.port, getToken: () => token });
  try {
    const health = await client.health();
    assert.equal(health.protocol, 1);
    assert.equal(health.driver, 'fake');

    const confirms = [];
    client.on('event', (m) => { if (m.type === 'confirm') { confirms.push(m); client.answerConfirm(m.id, true); } });
    client.connect();
    await until(() => client.connected);

    const { id } = await client.startTask({ text: 'send the message', mode: 'write' });
    await until(() => client.mirror.tasks.find((t) => t.id === id && t.status === 'done'));
    assert.equal(confirms.length, 1);
    assert.match(confirms[0].reason || confirms[0].action || '', /sends the message|click/);
    const task = await client.getTask(id);
    assert.match(task.output, /sent/);
    assert.ok(client.mirror.lastTarget, 'the overlay got a target event');

    // Live off from the app: the next task is a dry run, whatever it asks for.
    const s = await client.setSettings({ live: false });
    assert.equal(s.live, false);

    // Push to talk: webm bytes → the server's speech to text (fake here) → a task.
    const v = await client.voice(Buffer.from('not really webm'), { mime: 'audio/webm;codecs=opus', run: true });
    assert.equal(v.text, 'say hello');

    assert.ok((await client.stop()).ok);
  } finally {
    client.close();
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('setup connects your agents over MCP: status shows installed / wired, connect wires only what is installed', { skip: process.platform === 'win32' && 'uses a shell script as a fake claude' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'headagent-agents-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  // A fake `claude` whose `mcp add` writes what the real one would (setup points HOME at HEADAGENT_HOME).
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\nprintf \'{"mcpServers":{"headagent":{"command":"headagent","args":["mcp"]}}}\' > "$HOME/.claude.json"\n');
  chmodSync(join(bin, 'claude'), 0o755);
  const saved = { HOME_: process.env.HEADAGENT_HOME, PATH: process.env.PATH, CODEX_HOME: process.env.CODEX_HOME };
  process.env.HEADAGENT_HOME = dir; // setup reads the process environment
  process.env.PATH = bin; // only the fake claude; no codex
  delete process.env.CODEX_HOME;
  const env = { ...process.env, HEADAGENT_SCREEN_DRIVER: 'fake', HEADAGENT_SCREEN_MODEL: 'fake:' };
  const token = 'agents-test-token';
  const srv = await startServer({ engine: makeEngine({ env }), host: '127.0.0.1', port: 0, token, log: () => {} });
  const client = new ScreenClient({ port: srv.port, getToken: () => token });
  try {
    const before = (await client.doctor()).agents;
    assert.deepEqual(before.map((a) => [a.id, a.installed, a.wired]), [['claude', true, false], ['codex', false, false]]);
    const r = await client.connectAgents(['claude', 'codex', 'rm -rf']);
    assert.deepEqual(r.results.map((x) => [x.id, x.status]), [['claude', 'added']]);
    assert.deepEqual(r.agents.map((a) => [a.id, a.wired]), [['claude', true], ['codex', false]]);
    await assert.rejects(client.connectAgents(['nope']), (e) => e.status === 400);
  } finally {
    await srv.close();
    if (saved.HOME_ === undefined) delete process.env.HEADAGENT_HOME; else process.env.HEADAGENT_HOME = saved.HOME_;
    process.env.PATH = saved.PATH;
    if (saved.CODEX_HOME !== undefined) process.env.CODEX_HOME = saved.CODEX_HOME;
    rmSync(dir, { recursive: true, force: true });
  }
});
