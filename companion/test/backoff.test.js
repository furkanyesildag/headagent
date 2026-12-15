import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backoffDelay } from '../src/lib/backoff.js';

test('backoff doubles from the base and caps', () => {
  const mid = () => 0.5; // no jitter
  assert.deepEqual([0, 1, 2, 3, 4].map((a) => backoffDelay(a, { random: mid })), [500, 1000, 2000, 4000, 8000]);
  assert.equal(backoffDelay(10, { random: mid }), 15_000);
  assert.equal(backoffDelay(1000, { random: mid }), 15_000);
});

test('jitter stays within ±20% and never exceeds the cap', () => {
  assert.equal(backoffDelay(2, { random: () => 0 }), 1600);
  assert.equal(backoffDelay(2, { random: () => 1 }), 2400);
  assert.equal(backoffDelay(20, { random: () => 1 }), 15_000);
  assert.equal(backoffDelay(-3, { random: () => 0.5 }), 500);
});
