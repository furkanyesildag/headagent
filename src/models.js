// Which models each installed agent CLI can use, for the start screen. Asked from the CLIs
// themselves where they can list them; otherwise a short list of well-known names. Every list
// also offers "the CLI's default", and you can always type another name: the ones you type are
// kept (config.json, customModels) and offered first from then on.

import { spawn } from 'node:child_process';
import { loadConfig, saveConfig } from './config.js';
import { resolveWindowsCommand } from './runners.js';

// Claude Code cannot list its models, so: its aliases first (each always means the newest model of
// that family, so a new release shows up without a headagent update), then today's full names.
const KNOWN = {
  claude: [
    { id: 'opus', label: 'the newest Opus' },
    { id: 'fable', label: 'the newest Fable' },
    { id: 'sonnet', label: 'the newest Sonnet' },
    { id: 'haiku', label: 'the newest Haiku' },
    { id: 'claude-opus-5-6', label: '' },
    { id: 'claude-fable-5-2', label: '' },
    { id: 'claude-sonnet-5-6', label: '' },
    { id: 'claude-haiku-5-5', label: '' },
    { id: 'claude-opus-5-5', label: 'older' },
    { id: 'claude-sonnet-5-5', label: 'older' },
  ],
  gemini: [],
};

/** Models you typed for an agent, kept for next time. */
export const customModels = (agentId, env = process.env) => {
  const list = loadConfig(env)?.customModels?.[agentId];
  return Array.isArray(list) ? list.map(String).filter(Boolean) : [];
};

/** Keep a model you typed, so the lists offer it from now on. */
export function addCustomModel(agentId, id, env = process.env) {
  const model = String(id || '').trim();
  if (!model) return;
  const all = loadConfig(env)?.customModels || {};
  saveConfig({ customModels: { ...all, [agentId]: [model, ...customModels(agentId, env).filter((m) => m !== model)].slice(0, 12) } }, env);
}

function run(bin, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let command = bin; let argv = args; let shell = false;
    if (process.platform === 'win32') {
      const r = resolveWindowsCommand(bin, args);
      if (!r) return resolve('');
      ({ command, args: argv } = r); shell = Boolean(r.shell);
    }
    let out = '';
    let child;
    try { child = spawn(command, argv, { shell, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }); } catch { return resolve(''); }
    const t = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => { clearTimeout(t); resolve(''); });
    child.on('close', () => { clearTimeout(t); resolve(out); });
  });
}

/** Parse each CLI's model listing into [{ id, label }]. Exported for tests. */
export const PARSERS = {
  codex(out) {
    try { return JSON.parse(out).models.filter((m) => m.visibility !== 'hide').map((m) => ({ id: m.slug, label: m.description || m.display_name || '' })); } catch { return []; }
  },
  antigravity(out) {
    return out.split('\n').map((l) => l.split('\t')).filter(([id, label]) => id && label && !/^fetching/i.test(id)).map(([id, label]) => ({ id: id.trim(), label: label.trim() }));
  },
  opencode(out) {
    const ids = out.split('\n').map((l) => l.trim()).filter((l) => /^[\w.-]+\/\S+$/.test(l));
    // Local and free models first: those are the ones worth handing grunt work to.
    const rank = (id) => (!id.startsWith('opencode/') ? 0 : /-free$/.test(id) ? 1 : 2);
    return ids.sort((a, b) => rank(a) - rank(b)).slice(0, 14).map((id) => ({ id, label: rank(id) === 0 ? 'local / your provider' : rank(id) === 1 ? 'free' : '' }));
  },
};

const LIST = {
  codex: ['codex', ['debug', 'models']],
  antigravity: ['agy', ['models']],
  opencode: ['opencode', ['models']],
};

export async function modelsFor(agentId) {
  const mine = customModels(agentId).map((id) => ({ id, label: 'yours' }));
  let listed = [];
  if (KNOWN[agentId]) listed = KNOWN[agentId].map((m) => ({ ...m }));
  else if (LIST[agentId]) listed = PARSERS[agentId](await run(...LIST[agentId]));
  return [...mine, ...listed.filter((m) => !mine.some((x) => x.id === m.id))];
}

/** { agentId: [{ id, label }] } for the given agents, fetched in parallel. */
export async function modelsByAgent(agentIds) {
  const lists = await Promise.all(agentIds.map((a) => modelsFor(a).catch(() => [])));
  return Object.fromEntries(agentIds.map((a, i) => [a, lists[i]]));
}
