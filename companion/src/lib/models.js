// The models the screen agent can use (headagent's src/screen/brain.js), for the picker and for
// passing API keys from secure storage to the brain as environment variables.

export const VENDORS = [
  { id: 'anthropic', label: 'Anthropic', env: 'ANTHROPIC_API_KEY', models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'], keyUrl: 'https://console.anthropic.com/settings/keys', keyHint: 'sk-ant-…' },
  { id: 'openai', label: 'OpenAI', env: 'OPENAI_API_KEY', models: ['gpt-5.5'], keyUrl: 'https://platform.openai.com/api-keys', keyHint: 'sk-…' },
  { id: 'gemini', label: 'Google Gemini', env: 'GEMINI_API_KEY', models: ['gemini-3-pro'], keyUrl: 'https://aistudio.google.com/apikey', keyHint: 'AIza…' },
  { id: 'openrouter', label: 'OpenRouter', env: 'OPENROUTER_API_KEY', models: ['anthropic/claude-opus-5-5', 'openai/gpt-5.5'], custom: true, keyUrl: 'https://openrouter.ai/keys', keyHint: 'sk-or-…' },
  { id: 'ollama', label: 'Ollama (on this computer)', env: null, models: ['qwen2.5vl'], custom: true, local: true },
  { id: 'lmstudio', label: 'LM Studio (on this computer)', env: null, models: [], custom: true, local: true },
  { id: 'claude', label: 'My Claude Code sign-in', env: null, models: [], signin: true },
  { id: 'codex', label: 'My Codex sign-in', env: null, models: [], signin: true },
];

export const vendorById = (id) => VENDORS.find((v) => v.id === id) || null;

/** { vendor: 'anthropic', model: 'claude-opus-5-5' } → "anthropic:claude-opus-5-5"; sign-ins are the bare vendor. */
export function modelId(vendor, model) {
  const v = vendorById(vendor);
  if (!v) throw new Error(`Unknown vendor "${vendor}".`);
  if (v.signin) return v.id;
  const m = String(model || '').trim() || v.models[0];
  if (!m) throw new Error(`Say which ${v.label} model to use.`);
  return `${v.id}:${m}`;
}

/** "anthropic:claude-opus-5-5" / "openrouter/anthropic/x" / "claude" → { vendor, model } (null when empty). */
export function parseModel(s) {
  const t = String(s || '').trim();
  if (!t) return null;
  const m = /^([a-z-]+)[:/](.+)$/.exec(t);
  if (m) return { vendor: m[1], model: m[2] };
  return { vendor: t, model: '' };
}

/** API keys by vendor → environment for the brain. Unknown vendors and empty keys are skipped. */
export function keyEnv(keys = {}) {
  const env = {};
  for (const [vendor, key] of Object.entries(keys)) {
    const v = vendorById(vendor);
    if (v?.env && typeof key === 'string' && key.trim()) env[v.env] = key.trim();
  }
  return env;
}

/** A short, safe way to show a stored key: "sk-ant-…9f3c". */
export function maskKey(key) {
  const k = String(key || '');
  if (k.length < 12) return k ? '••••' : '';
  return `${k.slice(0, 6)}…${k.slice(-4)}`;
}
