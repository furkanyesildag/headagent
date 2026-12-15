// The screen agent's loop with its newer parts: commands run as they stream in, accessibility
// elements (#N), background input, confirmations, pause, the decision model, target-app masking.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runScreenTask } from '../src/screen/agent.js';
import { fakeDriver } from '../src/screen/drivers.js';
import { decodePng, TIERS } from '../src/screen/png.js';

const opts = (extra = {}) => ({ settleMs: 0, lock: false, platform: 'linux', ...extra });
// Mail fills the screen, so masking leaves the element tests' pixels alone.
const MAIL = [{ id: 7, app: 'Mail', pid: 42, title: 'Inbox', x: 0, y: 0, width: 1600, height: 1000, focused: true }];

function fakeBrain(replies, { streamDelayMs = null } = {}) {
  let i = 0;
  const seen = [];
  const next = () => replies[Math.min(i++, replies.length - 1)];
  const b = { label: 'fake', tier: TIERS.standard, seen, async ask({ text, png }) { seen.push({ text, png }); return { text: next(), usage: { inputTokens: 1, outputTokens: 1 } }; } };
  if (streamDelayMs != null) {
    b.askStream = async ({ text, png, onText, signal }) => {
      seen.push({ text, png });
      const reply = next();
      for (const l of reply.split('\n')) {
        if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        onText(`${l}\n`);
        await new Promise((r) => setTimeout(r, streamDelayMs));
      }
      return { text: reply, usage: { inputTokens: 1, outputTokens: 1 } };
    };
  }
  return b;
}

// An accessibility tree with a search field (#1) and a Send button (#2), in screen coordinates.
function fakeAx() {
  const calls = [];
  const snapshot = { app: { name: 'Mail', pid: 42 }, elements: [
    { id: 1, role: 'textfield', name: 'Search', x: 100, y: 100, w: 200, h: 30, actions: ['focus', 'setValue'] },
    { id: 2, role: 'button', name: 'Send', x: 800, y: 500, w: 80, h: 30, actions: ['press'] },
  ], ref: {} };
  return {
    calls,
    async snapshot({ app }) { calls.push(['snapshot', app]); return snapshot; },
    async act({ id, action, value }) { calls.push(['act', id, action, value]); },
    format: (s, { toImage }) => s.elements.map((e) => { const p = toImage(e.x, e.y); return `#${e.id} ${e.role} "${e.name}" (${p.x},${p.y})`; }).join('\n'),
  };
}

test('streaming: the first command runs while the model is still writing', async () => {
  const driver = fakeDriver();
  const times = [];
  const perform = driver.perform.bind(driver);
  driver.perform = async (a) => { times.push(Date.now()); return perform(a); };
  const brain = fakeBrain(['# go\nclick 10 10\nwait 1\nwait 1\nwait 1\nclick 20 20', 'done "ok"'], { streamDelayMs: 40 });
  const stream = brain.askStream;
  let replyDone = null;
  brain.askStream = async (o) => { const r = await stream(o); if (replyDone == null) replyDone = Date.now(); return r; };
  const r = await runScreenTask({ task: 't', driver, brain, mode: 'write', live: true, ...opts() });
  assert.equal(r.status, 'done');
  assert.equal(driver.performed.length, 2);
  // Relative, so a busy machine cannot fail it: the first click lands before the reply has ended.
  assert.ok(times[0] < replyDone, `first click ${replyDone - times[0]} ms before the reply was finished`);
});

test('streaming: a done line stops reading; nothing after it runs', async () => {
  const driver = fakeDriver();
  const r = await runScreenTask({ task: 't', driver, brain: fakeBrain(['click 1 1\ndone "finished"\nclick 2 2'], { streamDelayMs: 5 }), mode: 'write', live: true, ...opts() });
  assert.equal(r.status, 'done');
  assert.deepEqual(driver.performed.map((a) => a.x), [Math.round(1 * (1600 / 1456))]);
});

test('elements: the model sees them in screenshot pixels; click #N in drive mode clicks the middle', async () => {
  const driver = fakeDriver({ windows: MAIL });
  const ax = fakeAx();
  const brain = fakeBrain(['click #2', 'done "clicked send"']);
  const r = await runScreenTask({ task: 't', driver, brain, ax, targetApp: 'mail', mode: 'yolo', live: true, ...opts() });
  assert.equal(r.status, 'done');
  assert.match(brain.seen[0].text, /Elements on this screen[\s\S]*#2 button "Send"/);
  // The middle of Send (840, 515) goes through the screenshot and back: within a pixel or two.
  const c = driver.performed[0];
  assert.ok(Math.abs(c.x - 840) <= 2 && Math.abs(c.y - 515) <= 2, JSON.stringify(c));
  const bad = await runScreenTask({ task: 't', driver: fakeDriver({ windows: MAIL }), brain: fakeBrain(['click #9', 'done "x"']), ax, targetApp: 'mail', mode: 'write', live: true, ...opts() });
  assert.match(bad.output, /done|x/);
});

test('elements in drive mode: type #N clicks the field, then types', async () => {
  const driver = fakeDriver({ windows: MAIL });
  const r = await runScreenTask({ task: 't', driver, brain: fakeBrain(['type #1 "jev"', 'done "typed"']), ax: fakeAx(), targetApp: 'mail', mode: 'write', live: true, ...opts() });
  assert.equal(r.status, 'done');
  assert.deepEqual(driver.performed.map((a) => a.op), ['click', 'type']);
  assert.equal(driver.performed[1].text, 'jev');
});

test('background: acts through the accessibility API, never the pointer; needs a target app', async () => {
  const driver = fakeDriver({ windows: MAIL });
  const ax = fakeAx();
  const r = await runScreenTask({ task: 't', driver, brain: fakeBrain(['type #1 "jev"\nclick #2', 'done "sent"']), ax, targetApp: 'mail', input: 'background', mode: 'yolo', live: true, ...opts() });
  assert.equal(r.status, 'done');
  assert.equal(r.input, 'background');
  assert.deepEqual(ax.calls.filter((c) => c[0] === 'act'), [['act', 1, 'setValue', 'jev'], ['act', 2, 'press', undefined]]);
  assert.equal(driver.performed.length, 0);
  const no = await runScreenTask({ task: 't', driver, brain: fakeBrain(['done "x"']), input: 'background', mode: 'write', live: true, ...opts() });
  assert.equal(no.status, 'failed');
  assert.match(no.output, /needs a target app/);
});

test('target app: only its windows are shown to the model; a missing app fails clearly', async () => {
  const driver = fakeDriver();
  driver.listWindows = async () => [{ id: 7, app: 'Mail', pid: 42, title: 'Inbox', x: 0, y: 0, width: 800, height: 500 }];
  const brain = fakeBrain(['done "looked"']);
  await runScreenTask({ task: 't', driver, brain, targetApp: 'mail', mode: 'read', ...opts() });
  const img = decodePng(brain.seen[0].png);
  const px = (x, y) => img.data[(y * img.width + x) * 4];
  assert.equal(px(10, 10), 200, 'inside the window: the screen');
  assert.equal(px(img.width - 5, img.height - 5), 0, 'outside: blacked out');
  const none = await runScreenTask({ task: 't', driver, brain: fakeBrain(['done "x"']), targetApp: 'slack', mode: 'read', ...opts() });
  assert.equal(none.status, 'failed');
  assert.match(none.output, /slack has no window/);
});

test('confirmations: a human allows or cancels the risky step', async () => {
  const d1 = fakeDriver();
  const asked = [];
  const yes = await runScreenTask({ task: 't', driver: d1, brain: fakeBrain(['confirm "sends the mail"\nclick 50 50', 'done "sent"']), confirm: async (c) => { asked.push(c); return true; }, mode: 'write', live: true, ...opts() });
  assert.equal(yes.status, 'done');
  assert.equal(d1.performed.length, 1);
  assert.equal(asked[0].reason, 'sends the mail');
  assert.ok(asked[0].x > 50, 'screen coordinates for the overlay');

  const d2 = fakeDriver();
  const no = await runScreenTask({ task: 't', driver: d2, brain: fakeBrain(['confirm "sends the mail"\nclick 50 50']), confirm: async () => false, mode: 'write', live: true, ...opts() });
  assert.equal(no.status, 'stopped');
  assert.match(no.output, /You cancelled click 50 50/);
  assert.equal(d2.performed.length, 0);
});

test('decision model: a risky click waits for the human; a premature done is sent back once', async () => {
  const decisions = [];
  const decider = { async decide(q) { decisions.push(q.question); return q.question === 'risky' ? { answer: true, confidence: 0.9, reason: 'submits the order' } : { answer: false, confidence: 0.9, reason: 'the cart is still open' }; } };
  const wait = await runScreenTask({ task: 't', driver: fakeDriver(), brain: fakeBrain(['click 5 5']), decider, mode: 'write', live: true, ...opts() });
  assert.equal(wait.status, 'approval');
  assert.match(wait.output, /submits the order/);

  const notDone = { async decide(q) { decisions.push(q.question); return q.question === 'done' ? { answer: false, confidence: 0.9, reason: 'nothing changed' } : { answer: false, confidence: 0.9 }; } };
  const brain = fakeBrain(['wait 1\nmove 3 3\ndone "all good"', 'move 4 4\ndone "really done"']);
  const r = await runScreenTask({ task: 't', driver: fakeDriver(), brain, decider: notDone, mode: 'write', live: true, ...opts() });
  assert.equal(r.status, 'done');
  assert.match(r.output, /^really done/);
  assert.match(brain.seen[1].text, /a check of the screen says it is not: nothing changed/);
});

test('pause holds the next action; events carry steps, targets and states', async () => {
  const control = { paused: true };
  const events = [];
  const driver = fakeDriver();
  setTimeout(() => { control.paused = false; }, 250);
  const t0 = Date.now();
  const r = await runScreenTask({ task: 't', driver, brain: fakeBrain(['click 100 100', 'done "ok"']), control, onEvent: (e) => events.push(e), mode: 'write', live: true, ...opts() });
  assert.equal(r.status, 'done');
  assert.ok(Date.now() - t0 >= 200);
  assert.ok(events.some((e) => e.type === 'state' && e.phase === 'paused'));
  const target = events.find((e) => e.type === 'target');
  assert.equal(target.phase, 'act');
  assert.equal(target.x, driver.performed[0].x);
  assert.ok(events.some((e) => e.type === 'step' && e.actions[0] === 'click 100 100'));
});

test('traces get the timing marks', async () => {
  const marks = [];
  const trace = { mark: (e, f) => marks.push(e) };
  await runScreenTask({ task: 't', driver: fakeDriver(), brain: fakeBrain(['click 1 1', 'done "ok"']), trace, mode: 'write', live: true, ...opts() });
  for (const e of ['step', 'capture', 'encode', 'first-line', 'gate', 'dispatch', 'inference']) assert.ok(marks.includes(e), e);
});
