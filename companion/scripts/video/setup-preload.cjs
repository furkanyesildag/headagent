// For scripts/setup-shots.mjs only: the setup page's API with made-up answers (no brain, no keys).
const { contextBridge, ipcRenderer } = require('electron');
const view = {
  connection: { state: 'connected', label: 'Connected', version: '0.8.0', ownServer: true },
  app: { hotkeyLabel: 'Ctrl+Space' }, live: false,
  task: null,
};
let viewCb = null;
const vendors = [
  { id: 'anthropic', label: 'Anthropic', env: 'ANTHROPIC_API_KEY', models: ['claude-opus-5-5'], keyUrl: 'x', keyHint: 'sk-ant-…' },
  { id: 'openai', label: 'OpenAI', env: 'OPENAI_API_KEY', models: ['gpt-5.5'], keyUrl: 'x' },
  { id: 'gemini', label: 'Google Gemini', env: 'GEMINI_API_KEY', models: ['gemini-3-pro'], keyUrl: 'x' },
  { id: 'openrouter', label: 'OpenRouter', env: 'OPENROUTER_API_KEY', models: ['anthropic/claude-opus-5-5'], custom: true, keyUrl: 'x' },
  { id: 'ollama', label: 'Ollama (on this computer)', env: null, models: ['qwen2.5vl'], custom: true, local: true },
  { id: 'lmstudio', label: 'LM Studio (on this computer)', env: null, models: [], custom: true, local: true },
  { id: 'claude', label: 'My Claude Code sign-in', env: null, models: [], signin: true },
  { id: 'codex', label: 'My Codex sign-in', env: null, models: [], signin: true },
];
const p = (v) => Promise.resolve(v);
contextBridge.exposeInMainWorld('setup', {
  getView: () => p({ view }),
  onView: (cb) => { viewCb = cb; return () => {}; },
  doctor: () => p({ doctor: { driver: { label: 'Linux X11', capturer: 'maim', missing: [], canTrackCursor: true }, brain: 'claude (your sign-in)', agents: [{ id: 'claude', label: 'Claude Code', installed: true, wired: true }, { id: 'codex', label: 'Codex CLI', installed: true, wired: true }] }, local: null, panes: ['microphone'] }),
  models: () => p({ ok: true, vendors, current: '', stored: [], envKeys: [], encryption: { available: true } }),
  saveModel: () => p({ ok: true, model: 'anthropic:claude-opus-5-5' }),
  deleteKey: () => p({}), openPane: () => p({}), openKeyPage: () => p({}),
  askMicrophone: () => p({ granted: true }), askAccessibility: () => p({}),
  setSettings: () => p({ ok: true }),
  appSettings: () => p({ ok: true, settings: { hotkey: 'Ctrl+Space', companionIdle: 'follow' }, inputMode: 'hook' }),
  setApp: () => p({ ok: true }), retryServer: () => p({}), openLogs: () => p({}),
  dryRun: () => {
    setTimeout(() => {
      view.task = { id: 't1', active: true, statusLabel: 'Looking at your screen', steps: [
        { state: 'done', text: 'Took a screenshot', detail: '1920×1080 → 1280×720' },
        { state: 'done', text: 'Found the search field', detail: '#12 · Search · top bar' },
        { state: 'current', text: 'Would click #12' },
      ] };
      viewCb && viewCb(view);
    }, 50);
    return p({ ok: true, id: 't1' });
  },
  connectAgents: () => p({ ok: true, results: [{ id: 'claude', label: 'Claude Code', status: 'added', detail: 'added' }], agents: [{ id: 'claude', label: 'Claude Code', installed: true, wired: true }, { id: 'codex', label: 'Codex CLI', installed: false, wired: false }] }),
  stopAll: () => p({}), finish: () => p({}), close: () => p({}), minimize: () => p({}),
  platform: 'linux',
});
