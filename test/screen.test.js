import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { decodePng, encodePng, fitSize, resize, TIERS } from '../src/screen/png.js';
import { formatAction, parseCommands, parseKeys } from '../src/screen/commands.js';
import { gate } from '../src/screen/gate.js';
import { driverKind, fakeDriver, pickDriver, planMac, planWayland, planWindows, planX11 } from '../src/screen/drivers.js';
import { buildRequest, defaultBrain, imageTier, makeBrain, parseBrain, readResponse } from '../src/screen/brain.js';
import { lockScreen, runScreenTask } from '../src/screen/agent.js';
import { liveSetting, screenAct, setLive } from '../src/screen/index.js';
import { activityOf, installedAgents, RUNNERS, runAgent } from '../src/runners.js';
import { normalizeTeam, planPrompt } from '../src/team.js';
import { parseAgentSpec } from '../src/spec.js';
import { callTool, TOOLS } from '../src/mcp.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'headagent-screen-test-'));

function fakeBrain(replies) {
  let i = 0;
  const seen = [];
  return { label: 'fake', tier: TIERS.standard, seen, async ask({ text, png }) { seen.push({ text, png }); return { text: replies[Math.min(i++, replies.length - 1)], usage: { inputTokens: 100, outputTokens: 20 } }; } };
}
const opts = (extra = {}) => ({ settleMs: 0, lock: false, platform: 'linux', ...extra });

// ------------------------------------------------------------------ png

test('png: RGB and RGBA round-trip, and shrinking averages each area', () => {
  const data = new Uint8Array(4 * 3 * 4);
  for (let i = 0; i < 12; i++) data.set([i * 10, 255 - i * 10, i, i % 2 ? 128 : 255], i * 4);
  const rgba = decodePng(encodePng({ width: 4, height: 3, data }, { alpha: true }));
  assert.deepEqual([rgba.width, rgba.height], [4, 3]);
  assert.deepEqual([...rgba.data], [...data]);
  const rgb = decodePng(encodePng({ width: 4, height: 3, data }));
  assert.deepEqual([...rgb.data.slice(4, 8)], [10, 245, 1, 255], 'alpha dropped');

  const half = resize({ width: 2, height: 2, data: new Uint8Array([0, 0, 0, 255, 100, 100, 100, 255, 200, 200, 200, 255, 100, 100, 100, 255]) }, 1, 1);
  assert.deepEqual([...half.data], [100, 100, 100, 255]);
  assert.throws(() => decodePng(Buffer.from('nope')), /Not a PNG/);
});

test('png: images are sized so the model takes them as they are (Anthropic vision limits)', () => {
  assert.deepEqual(fitSize(1920, 1080, TIERS.standard), { width: 1456, height: 819 });
  assert.deepEqual(fitSize(1075, 1520, TIERS.standard), { width: 924, height: 1307 });
  assert.deepEqual(fitSize(1920, 1080, TIERS.high), { width: 1920, height: 1080 });
  assert.deepEqual(fitSize(800, 600, TIERS.standard), { width: 800, height: 600 });
  const big = fitSize(2880, 1800, TIERS.high);
  assert.ok(Math.ceil(big.width / 28) * Math.ceil(big.height / 28) <= 4784 && big.width <= 2576);
});

// ------------------------------------------------------------------ commands + gate

test('commands: every verb, notes, confirm, done; bad lines reported', () => {
  const { actions, notes, errors } = parseCommands([
    '# a login form', '```', 'click 10 20', 'click 5 6 right x2', 'double 7 8', 'drag 1 2 3 4', 'scroll 50 60 0 3',
    'type "hello\\nworld"', 'press Ctrl+Shift+T', 'wait 99999', 'jump 1 2', 'confirm "sends the email"', 'click 9 9', 'done "sent"', 'click 1 1',
  ].join('\n'));
  assert.deepEqual(notes, ['a login form']);
  assert.deepEqual(actions.map(formatAction), ['click 10 20', 'click 5 6 right x2', 'double 7 8', 'drag 1 2 3 4', 'scroll 50 60 0 3', 'type "hello\\nworld"', 'press ctrl+shift+t', 'wait 10000', 'click 9 9', 'done "sent"']);
  assert.equal(actions[5].text, 'hello\nworld');
  assert.equal(actions.at(-2).confirm, 'sends the email');
  assert.deepEqual(errors, ['unknown command "jump"']);
  assert.deepEqual(parseKeys('command+return'), ['cmd', 'enter']);
  assert.equal(parseKeys('ctrl+a+b'), null);
  assert.equal(parseKeys('hyper'), null);
});

test('gate: read mode, bounds, blocked shortcuts, risky steps, dry run', () => {
  const bounds = { width: 100, height: 100 };
  const click = { op: 'click', x: 5, y: 5, button: 'left', count: 1 };
  assert.equal(gate(click, { mode: 'read', live: true, bounds }).verdict, 'refuse');
  assert.equal(gate({ ...click, x: 100 }, { mode: 'write', live: true, bounds }).verdict, 'refuse');
  assert.equal(gate({ op: 'press', keys: ['ctrl', 'alt', 'delete'] }, { mode: 'yolo', live: true }).verdict, 'refuse');
  assert.equal(gate({ op: 'press', keys: ['alt', 'f4'] }, { mode: 'write', live: true }).verdict, 'approval');
  assert.equal(gate({ op: 'type', text: 'sudo rm -rf /' }, { mode: 'write', live: true }).verdict, 'approval');
  assert.equal(gate({ ...click, confirm: 'buys it' }, { mode: 'write', live: true, bounds }).verdict, 'approval');
  assert.equal(gate({ ...click, confirm: 'buys it' }, { mode: 'yolo', live: true, bounds }).verdict, 'run');
  assert.equal(gate(click, { mode: 'write', live: false, bounds }).verdict, 'dry');
  assert.equal(gate(click, { mode: 'check', live: true, bounds }).verdict, 'run');
  assert.equal(gate({ op: 'wait', ms: 10 }, { mode: 'read' }).verdict, 'run');
});

// ------------------------------------------------------------------ drivers

const SAMPLE = [
  { op: 'click', x: 10, y: 20, button: 'right', count: 2 }, { op: 'type', text: 'hi\nthere' }, { op: 'press', keys: ['ctrl', 'shift', 't'] },
  { op: 'scroll', x: 5, y: 5, dx: 0, dy: 3 }, { op: 'drag', x: 1, y: 2, x2: 30, y2: 40 }, { op: 'wait', ms: 50 },
];

test('drivers: X11 (xdotool) and Wayland (ydotool) commands', () => {
  const x = planX11(SAMPLE);
  assert.deepEqual(x[0].args, ['mousemove', '10', '20', 'click', '--repeat', '2', '--delay', '90', '3']);
  assert.deepEqual(x[1].args, ['type', '--delay', '12', '--', 'hi\nthere']);
  assert.deepEqual(x[2].args, ['key', '--clearmodifiers', 'ctrl+shift+t']);
  assert.deepEqual(x[3].args, ['mousemove', '5', '5', 'click', '--repeat', '3', '--delay', '30', '5']);
  assert.ok(x[4].args.includes('mousedown') && x[4].args.includes('mouseup'));
  assert.deepEqual(x[5], { sleep: 50 });
  assert.deepEqual(planX11([{ op: 'press', keys: ['cmd', 'pagedown'] }])[0].args.at(-1), 'super+Next');

  const w = planWayland(SAMPLE);
  assert.deepEqual(w[0].args, ['mousemove', '--absolute', '-x', '10', '-y', '20']);
  assert.deepEqual(w[1].args, ['click', '--repeat', '2', '--next-delay', '90', '0xC1']);
  assert.deepEqual(w.find((s) => s.args?.[0] === 'key').args, ['key', '29:1', '42:1', '20:1', '20:0', '42:0', '29:0']);
});

test('drivers: macOS (JXA) and Windows (PowerShell) scripts', () => {
  const [mac] = planMac(SAMPLE);
  assert.equal(mac.cmd, 'osascript');
  assert.match(mac.input, /M\(3, 10, 20, 1, 2\)/); // right button down, second click
  assert.match(mac.input, /se\(\)\.keystroke\("hi"\);\nse\(\)\.keyCode\(36\);\nse\(\)\.keystroke\("there"\);/);
  assert.match(mac.input, /se\(\)\.keystroke\("t", \{ using: \["control down","shift down"\] \}\)/);
  assert.match(mac.input, /W\(-3, 0\)/);

  const [win] = planWindows(SAMPLE);
  assert.equal(win.cmd, 'powershell');
  assert.match(win.input, /SetCursorPos\(10, 20\)/);
  assert.match(win.input, /\[HA\]::Btn\(8\); \[HA\]::Btn\(16\)/);
  assert.match(win.input, /\[HA\]::Text\('hi\nthere'\)/);
  assert.match(win.input, /\[HA\]::Key\(17, \$true, \$false\); \[HA\]::Key\(16, \$true, \$false\); \[HA\]::Key\(84, \$true, \$false\)/);
  assert.match(win.input, /Wheel\(-360, \$false\)/);
  assert.match(planWindows([{ op: 'type', text: "it's" }])[0].input, /Text\('it''s'\)/);
});

test('drivers: picked from the OS and session; missing tools are named with a fix', () => {
  assert.equal(driverKind({ platform: 'darwin', env: {} }), 'macos');
  assert.equal(driverKind({ platform: 'win32', env: {} }), 'windows');
  assert.equal(driverKind({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' } }), 'wayland');
  assert.equal(driverKind({ platform: 'linux', env: { DISPLAY: ':0' } }), 'x11');
  assert.equal(driverKind({ platform: 'linux', env: {} }), 'none');
  const d = pickDriver({ platform: 'linux', env: { DISPLAY: ':0' }, has: (b) => b === 'scrot' });
  assert.equal(d.capturer, 'scrot');
  assert.deepEqual(d.missing, ['xdotool']);
  assert.match(d.fix, /apt install xdotool/);
  assert.equal(pickDriver({ platform: 'linux', env: {} }).id, 'none');
});

// ------------------------------------------------------------------ brains

test('brain: names, defaults, image size per model', () => {
  assert.deepEqual(parseBrain('anthropic:claude-opus-5-5'), { vendor: 'anthropic', model: 'claude-opus-5-5' });
  assert.deepEqual(parseBrain('openrouter/anthropic/claude-haiku-5-5'), { vendor: 'openrouter', model: 'anthropic/claude-haiku-5-5' });
  assert.deepEqual(parseBrain('claude'), { vendor: 'claude', model: null });
  assert.deepEqual(parseBrain('anthropic'), { vendor: 'anthropic', model: 'claude-opus-5-5' });
  assert.throws(() => parseBrain('acme:x'), /Unknown screen model/);
  assert.throws(() => parseBrain('ollama'), /Say which ollama model/);
  // A team member names it as screen@<model>.
  assert.deepEqual(parseBrain(parseAgentSpec('screen@anthropic/claude-opus-5-5').model), { vendor: 'anthropic', model: 'claude-opus-5-5' });

  assert.equal(defaultBrain({ env: { OPENAI_API_KEY: 'k' } }).vendor, 'openai');
  assert.equal(defaultBrain({ env: { ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'k' } }).vendor, 'anthropic');
  assert.equal(defaultBrain({ env: {}, config: { screen: { model: 'ollama:qwen2.5vl' } } }).vendor, 'ollama');
  assert.equal(defaultBrain({ env: {}, has: (b) => b === 'codex' }).vendor, 'codex');
  assert.equal(defaultBrain({ env: {} }), null);

  assert.equal(imageTier(parseBrain('anthropic:claude-opus-5-5')), TIERS.high);
  assert.equal(imageTier(parseBrain('anthropic:claude-opus-4-6')), TIERS.standard);
  assert.equal(imageTier(parseBrain('openai:gpt-5.5')), TIERS.standard);
});

test('brain: request and answer shapes for Anthropic, OpenAI-compatible and Gemini', () => {
  const png = Buffer.from('PNG');
  const a = buildRequest(parseBrain('anthropic:claude-opus-5-5'), { system: 'S', text: 'T', png, env: { ANTHROPIC_API_KEY: 'k' } });
  assert.equal(a.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(a.headers['x-api-key'], 'k');
  assert.equal(a.headers['anthropic-version'], '2023-06-01');
  assert.equal(a.body.fallbacks, 'default');
  assert.deepEqual(a.body.messages[0].content[0], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } });
  assert.equal(a.body.system, 'S');
  assert.throws(() => buildRequest(parseBrain('anthropic'), { system: 'S', text: 'T', png, env: {} }), /ANTHROPIC_API_KEY/);

  const o = buildRequest(parseBrain('ollama:qwen2.5vl'), { system: 'S', text: 'T', png, env: {} });
  assert.equal(o.url, 'http://127.0.0.1:11434/v1/chat/completions');
  assert.deepEqual(o.headers, {});
  assert.match(o.body.messages[1].content[1].image_url.url, /^data:image\/png;base64,/);

  const g = buildRequest(parseBrain('gemini:gemini-3-pro'), { system: 'S', text: 'T', png, env: { GEMINI_API_KEY: 'g' } });
  assert.match(g.url, /models\/gemini-3-pro:generateContent$/);
  assert.equal(g.body.contents[0].parts[0].inline_data.mime_type, 'image/png');

  assert.deepEqual(readResponse('anthropic', { content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'click 1 2' }], usage: { input_tokens: 5, output_tokens: 3 } }), { text: 'click 1 2', usage: { inputTokens: 5, outputTokens: 3 } });
  assert.throws(() => readResponse('anthropic', { stop_reason: 'refusal', content: [] }), /declined/);
  assert.equal(readResponse('openai', { choices: [{ message: { content: 'done "x"' } }] }).text, 'done "x"');
  assert.equal(readResponse('gemini', { candidates: [{ content: { parts: [{ text: 'a' }, { text: 'b' }] } }] }).text, 'ab');
});

test('brain: an overloaded API is tried again; a CLI model gets the screenshot as a file', async () => {
  let calls = 0;
  const fetch = async () => { calls++; return calls === 1 ? new Response('{"error":{"message":"busy"}}', { status: 529 }) : new Response(JSON.stringify({ content: [{ type: 'text', text: 'done "ok"' }] }), { status: 200 }); };
  const b = makeBrain('anthropic:claude-opus-5-5', { env: { ANTHROPIC_API_KEY: 'k' }, fetch });
  assert.equal((await b.ask({ system: 'S', text: 'T', png: Buffer.from('x') })).text, 'done "ok"');
  assert.equal(calls, 2);
  const bad = makeBrain('openai:gpt-5.5', { env: { OPENAI_API_KEY: 'k' }, fetch: async () => new Response('{"error":{"message":"no such model"}}', { status: 404 }) });
  await assert.rejects(bad.ask({ system: 'S', text: 'T', png: Buffer.from('x') }), /404: no such model/);

  const dir = tmp();
  let got;
  const cli = makeBrain('codex:gpt-5.5', { runAgent: async (agent, prompt, o) => { got = { agent, prompt, o }; return { ok: true, output: 'done "seen"' }; } });
  assert.equal((await cli.ask({ system: 'S', text: 'T', png: Buffer.from('img'), dir })).text, 'done "seen"');
  assert.equal(got.agent, 'codex');
  assert.equal(got.o.asTool, true);
  assert.equal(got.o.mode, 'read');
  assert.deepEqual(got.o.images, [join(dir, 'screen.png')]);
  assert.equal(readFileSync(join(dir, 'screen.png'), 'utf8'), 'img');
});

// ------------------------------------------------------------------ the loop

test('screen task, live: clicks land on the real screen, scaled from the screenshot', async () => {
  const driver = fakeDriver();
  const brain = fakeBrain(['# the form\nclick 100 50\ntype "hi"', 'done "typed hi into the form"']);
  const r = await runScreenTask({ task: 'type hi', driver, brain, mode: 'write', live: true, ...opts() });
  assert.equal(r.status, 'done');
  assert.ok(r.ok);
  assert.equal(r.steps, 2);
  const shot = decodePng(brain.seen[0].png);
  assert.deepEqual([shot.width, shot.height], [fitSize(1600, 1000).width, fitSize(1600, 1000).height]);
  assert.deepEqual(driver.performed.map((a) => a.op), ['click', 'type']);
  assert.equal(driver.performed[0].x, Math.round(100 * (1600 / shot.width)));
  assert.match(r.output, /^typed hi into the form/);
  assert.match(r.output, /What it did on the screen:\n- step 1: click 100 50\n {2}type "hi"/);
  assert.match(brain.seen[1].text, /step 1: you said: the form — ran: click 100 50 · type "hi"/);
  assert.deepEqual(r.usage, { inputTokens: 200, outputTokens: 40 });
});

test('screen task, dry run: one look, nothing moves, the plan is reported', async () => {
  const driver = fakeDriver();
  const brain = fakeBrain(['# search box\nclick 10 10\ntype "jev"\npress enter\ndone "would search for jev"']);
  const r = await runScreenTask({ task: 'search jev', driver, brain, mode: 'write', live: false, ...opts() });
  assert.equal(r.ok, true);
  assert.equal(driver.performed.length, 0);
  assert.equal(r.live, false);
  assert.match(r.output, /Dry run \(live input is off/);
  assert.match(r.output, /- step 1: click 10 10\n {2}type "jev"\n {2}press enter/);
});

test('screen task: read mode only looks; risky steps wait for a human unless yolo', async () => {
  const read = await runScreenTask({ task: 'what is shown?', driver: fakeDriver(), brain: fakeBrain(['click 1 1', 'done "a gray screen"']), mode: 'read', live: true, ...opts() });
  assert.equal(read.ok, true);
  assert.match(read.output, /^a gray screen/);

  const d1 = fakeDriver();
  const wait = await runScreenTask({ task: 'send it', driver: d1, brain: fakeBrain(['click 5 5\nconfirm "sends the email to the client"\nclick 9 9']), mode: 'write', live: true, ...opts() });
  assert.equal(wait.status, 'approval');
  assert.equal(wait.ok, false);
  assert.deepEqual(d1.performed.map((a) => a.op), ['click']);
  assert.match(wait.output, /Waiting for a human: the next step is click 9 9, and sends the email/);

  const d2 = fakeDriver();
  const yolo = await runScreenTask({ task: 'send it', driver: d2, brain: fakeBrain(['confirm "sends"\nclick 9 9', 'done "sent"']), mode: 'yolo', live: true, ...opts() });
  assert.equal(yolo.status, 'done');
  assert.equal(d2.performed.length, 1);
});

test('screen task: moving the mouse takes over; running out of steps fails', async () => {
  let n = 0;
  const driver = fakeDriver({ cursor: (pos) => (++n > 1 ? { x: pos.x + 300, y: pos.y } : pos) });
  const r = await runScreenTask({ task: 'x', driver, brain: fakeBrain(['click 10 10', 'click 20 20']), mode: 'write', live: true, ...opts() });
  assert.equal(r.status, 'took-over');
  assert.match(r.output, /you moved the mouse/);

  const out = await runScreenTask({ task: 'x', driver: fakeDriver(), brain: fakeBrain(['wait 1']), mode: 'write', live: true, maxSteps: 2, ...opts() });
  assert.equal(out.status, 'out-of-steps');
});

test('screen lock: one screen agent at a time; a dead holder is cleared', async () => {
  const env = { HEADAGENT_SCREEN_LOCK_DIR: tmp() };
  const release = await lockScreen({ env, waitMs: 0 });
  await assert.rejects(lockScreen({ env, waitMs: 0 }), /Another screen agent is using the screen/);
  release();
  (await lockScreen({ env, waitMs: 0 }))();
  writeFileSync(join(env.HEADAGENT_SCREEN_LOCK_DIR, 'headagent-screen.lock'), JSON.stringify({ pid: 999999999, what: 'old' }));
  (await lockScreen({ env, waitMs: 0 }))();
});

// ------------------------------------------------------------------ settings, runner, team, MCP

test('live input: off by default, on from your config or the environment', () => {
  const home = tmp();
  const env = { HEADAGENT_HOME: home };
  assert.equal(liveSetting({ env }).live, false);
  setLive(true, env);
  assert.equal(liveSetting({ env }).live, true);
  assert.equal(liveSetting({ env: { ...env, HEADAGENT_SCREEN_LIVE: '0' } }).live, false);
  assert.equal(liveSetting({ env: { HEADAGENT_SCREEN_LIVE: '1' } }).live, true);
});

function withEnv(vars, fn) {
  const old = {};
  for (const k of Object.keys(vars)) { old[k] = process.env[k]; process.env[k] = vars[k]; }
  const restore = () => { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  return Promise.resolve().then(fn).finally(restore);
}

test('screen runner: a team member runs headagent screen headlessly, live when you allowed it', async () => {
  const dir = tmp();
  const replies = join(dir, 'replies.json');
  writeFileSync(replies, JSON.stringify(['# a page\nclick 200 100', 'done "the page shows 3 projects"']));
  const log = join(dir, 'actions.jsonl');
  await withEnv({ HEADAGENT_SCREEN_DRIVER: 'fake', HEADAGENT_SCREEN_LIVE: '1', HEADAGENT_SCREEN_FAKE_LOG: log, HEADAGENT_HOME: dir, HEADAGENT_SCREEN_LOCK_DIR: dir }, async () => {
    const out = [];
    const r = await runAgent('screen', 'check the dashboard', { cwd: dir, mode: 'write', model: `fake:${replies}`, onOutput: (s) => out.push(s) });
    assert.equal(r.ok, true, r.error || r.output);
    assert.match(r.output, /^the page shows 3 projects/);
    assert.deepEqual(r.usage, { costUsd: undefined, inputTokens: 20, outputTokens: 10 });
    assert.equal(JSON.parse(readFileSync(log, 'utf8').trim()).op, 'click');
    assert.deepEqual(activityOf('screen', out.join('')), ['› a page', 'click 200 100']);
  });
  assert.deepEqual(RUNNERS.screen.args('P', 'read', { model: 'ollama:llava' }).slice(1), ['screen', 'run', '--json', '--mode', 'read', '--model', 'ollama:llava', '--', 'P']);
});

test('screen agent is opt-in: never picked automatically, described to the lead', () => {
  assert.ok(!installedAgents().some((a) => a.id === 'screen'));
  assert.ok(installedAgents({}, { all: true }).find((a) => a.id === 'screen')?.optIn);
  const lead = normalizeTeam({ lead: 'claude', members: ['codex', 'screen@anthropic/claude-opus-5-5:ui'] });
  const p = planPrompt({ goal: 'g', lead, manifest: {} });
  assert.match(p, /- ui: Screen agent · anthropic\/claude-opus-5-5 — ui — sees the screen and uses the mouse and keyboard/);
  assert.match(p, /The screen agent works on this machine's one screen/);
  assert.doesNotMatch(normalizeTeam({ lead: 'claude', members: ['codex'] }) && planPrompt({ goal: 'g', lead: normalizeTeam({ lead: 'claude', members: ['codex'] }), manifest: {} }), /screen agent/);
});

test('MCP: screen tools are listed; act goes through the gate as a dry run by default', async () => {
  for (const n of ['headagent_screen_look', 'headagent_screen_act', 'headagent_screen_task']) assert.ok(TOOLS.some((t) => t.name === n), n);
  const dir = tmp();
  await withEnv({ HEADAGENT_SCREEN_DRIVER: 'fake', HEADAGENT_SCREEN_LIVE: '0', HEADAGENT_HOME: dir }, async () => {
    const look = await callTool('headagent_screen_look', {});
    assert.equal(look.content[0].type, 'image');
    assert.match(look.content[1].text, /Coordinates for headagent_screen_act/);
    const act = await callTool('headagent_screen_act', { commands: 'click 10 10\npress ctrl+alt+delete' });
    assert.match(act.content[0].text, /- dry run: click 10 10\n- REFUSED: press ctrl\+alt\+delete/);
    assert.match(act.content[0].text, /headagent screen live on/);
    assert.equal(act.isError, true);
    const r = await screenAct('click 10 10', { driver: fakeDriver(), live: true });
    assert.deepEqual(r.results, [{ line: 'click 10 10', verdict: 'run' }]);
  });
});
