import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createConfirms, pillText, secondsLeft } from '../src/lib/confirm.js';

function clock(t = 0) { return { now: () => t, set: (v) => { t = v; } }; }

test('a confirmation counts down and says it cancels', () => {
  const c = clock(1000);
  const cf = createConfirms({ now: c.now });
  cf.add({ id: 'c1', taskId: 't', action: 'press Send', reason: 'it sends the email', timeoutMs: 30_000, x: 5, y: 6 });
  let [e] = cf.list();
  assert.deepEqual(pillText(e), { title: 'Press Send', detail: 'It sends the email', countdown: 'cancels in 30 s', state: 'pending' });
  c.set(1000 + 29_100);
  [e] = cf.list();
  assert.equal(pillText(e).countdown, 'cancels in 1 s');
  assert.equal(secondsLeft(100), 1);
  assert.equal(secondsLeft(0), 0);
});

test('no answer by the deadline = cancelled; a late answer is not sent', () => {
  const c = clock(0);
  const cf = createConfirms({ now: c.now });
  cf.add({ id: 'c1', action: 'delete file', timeoutMs: 5000 });
  c.set(4999);
  assert.deepEqual(cf.tick(), []);
  c.set(5000);
  assert.deepEqual(cf.tick(), ['c1']);
  assert.equal(cf.get('c1').state, 'expired');
  assert.equal(cf.answer('c1', true), null);
  assert.equal(pillText(cf.list()[0]).detail, 'Cancelled: no answer in time');
  c.set(9000); // the cancelled pill fades away after a few seconds
  cf.tick();
  assert.equal(cf.size, 0);
});

test('an answer is sent once, then the server resolves it', () => {
  const c = clock(0);
  const cf = createConfirms({ now: c.now });
  cf.add({ id: 'c1', action: 'press Buy', timeoutMs: 10_000 });
  assert.deepEqual(cf.answer('c1', true), { type: 'confirm', id: 'c1', allow: true });
  assert.equal(cf.answer('c1', false), null);
  assert.equal(pillText(cf.get('c1')).detail, 'Going ahead…');
  c.set(20_000);
  assert.deepEqual(cf.tick(), []); // answered: it does not expire
  assert.equal(cf.resolve('c1').id, 'c1');
  assert.equal(cf.size, 0);
  assert.equal(cf.answer('nope', true), null);
});

test('duplicates are ignored, a missing timeout gets the default, clear drops all', () => {
  const cf = createConfirms({ now: () => 0 });
  cf.add({ id: 'a', action: 'x' });
  cf.add({ id: 'a', action: 'y' });
  assert.equal(cf.size, 1);
  assert.equal(cf.get('a').timeoutMs, 30_000);
  assert.equal(cf.add({}), null);
  cf.clear();
  assert.equal(cf.size, 0);
});

test('pill text clips long actions and has a fallback title', () => {
  const t = pillText({ state: 'pending', action: 'a'.repeat(200), reason: '' }, 1000);
  assert.equal(t.title.length, 80);
  assert.equal(pillText({ state: 'pending', action: '' }, 0).title, 'Continue?');
  assert.equal(pillText({ state: 'answering', allow: false, action: 'x' }).detail, 'Cancelling…');
});

test('a confirmation restored after a reconnect keeps its original deadline', () => {
  const cf = createConfirms({ now: () => 50_000 });
  const e = cf.add({ id: 'r', action: 'x', timeoutMs: 30_000, receivedAt: 40_000 });
  assert.equal(e.deadline, 70_000);
  assert.equal(cf.list()[0].remainingMs, 20_000);
});
