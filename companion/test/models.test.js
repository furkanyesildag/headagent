import { test } from 'node:test';
import assert from 'node:assert/strict';
import { modelId, parseModel, keyEnv, maskKey, VENDORS } from '../src/lib/models.js';

test('model ids follow the brain\'s vendor:model form; sign-ins are bare', () => {
  assert.equal(modelId('anthropic', 'claude-opus-5-5'), 'anthropic:claude-opus-5-5');
  assert.equal(modelId('anthropic'), 'anthropic:claude-opus-5-5');
  assert.equal(modelId('claude', 'ignored'), 'claude');
  assert.equal(modelId('openrouter', 'anthropic/claude-opus-5-5'), 'openrouter:anthropic/claude-opus-5-5');
  assert.throws(() => modelId('lmstudio'), /Say which/);
  assert.throws(() => modelId('nope', 'x'), /Unknown vendor/);
});

test('parseModel reads both separators', () => {
  assert.deepEqual(parseModel('anthropic:claude-opus-5-5'), { vendor: 'anthropic', model: 'claude-opus-5-5' });
  assert.deepEqual(parseModel('openrouter/anthropic/x'), { vendor: 'openrouter', model: 'anthropic/x' });
  assert.deepEqual(parseModel('claude'), { vendor: 'claude', model: '' });
  assert.equal(parseModel(''), null);
});

test('keys become the env vars the brain reads; keys are masked for display', () => {
  assert.deepEqual(keyEnv({ anthropic: ' sk-ant-1 ', openai: '', ollama: 'x', bogus: 'y', gemini: 'g' }), { ANTHROPIC_API_KEY: 'sk-ant-1', GEMINI_API_KEY: 'g' });
  assert.equal(maskKey('sk-ant-api03-abcdefgh1234'), 'sk-ant…1234');
  assert.equal(maskKey('short'), '••••');
  assert.equal(maskKey(''), '');
  assert.ok(VENDORS.every((v) => v.id && v.label));
});
