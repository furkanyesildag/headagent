// What the popover and onboarding show, computed in the main process from the server mirror and
// the app's own state, so the renderers stay dumb and this stays testable.

import { pillText } from './confirm.js';

export const INPUT_MODES = [
  { id: 'dry-run', label: 'Dry-run', hint: 'Shows where it would act. Nothing is clicked or typed.' },
  { id: 'background', label: 'Background', hint: 'Works inside one app through its accessibility API. Your pointer stays yours.' },
  { id: 'drive', label: 'Drive', hint: 'Uses the real mouse and keyboard, like a person. Move the mouse to take over.' },
];

const STATUS_LABEL = {
  queued: 'Waiting in line',
  running: 'Working',
  paused: 'Paused: you touched the mouse or keyboard',
  waiting: 'Waiting for you',
  done: 'Done',
  failed: 'Failed',
  approval: 'Needs your approval',
  'took-over': 'You took over',
  'out-of-steps': 'Ran out of steps',
  stopped: 'Stopped',
  error: 'Error',
};

export const ACTIVE_STATUSES = new Set(['queued', 'running', 'paused', 'waiting', 'approval']);

const CONNECTION_LABEL = {
  connecting: 'Connecting…',
  connected: 'Connected',
  reconnecting: 'Reconnecting…',
  offline: 'Not running',
  starting: 'Starting headagent…',
  unauthorized: 'The server refused the token',
  'no-token': 'Waiting for the server token',
  closed: 'Disconnected',
  missing: 'headagent not found',
};

export function statusLabel(status) { return STATUS_LABEL[status] || status || ''; }

export function connectionLabel(state, retryInMs) {
  const base = CONNECTION_LABEL[state] || state;
  if ((state === 'reconnecting' || state === 'offline' || state === 'unauthorized') && retryInMs > 0) {
    return `${base} · retry in ${Math.max(1, Math.round(retryInMs / 1000))} s`;
  }
  return base;
}

/** The task the popover shows: the running one, else the newest. */
export function currentTask(tasks = []) {
  return tasks.find((t) => t.status === 'running' || t.status === 'waiting' || t.status === 'paused')
    || tasks.find((t) => t.status === 'queued')
    || tasks[0] || null;
}

function stepText(s) {
  const acts = (s.actions || []).filter(Boolean);
  if (acts.length) return acts.join(' · ');
  return s.thought || `Step ${s.step}`;
}

/**
 * Steps with their state: 'done' for each finished look → act step, then one 'current' (working)
 * or 'waiting' (a confirmation) row while the task is live.
 */
export function taskSteps(task, { phase, message, confirms = [] } = {}) {
  if (!task) return [];
  const rows = (task.steps || []).map((s) => ({
    key: `s${s.step}`,
    state: 'done',
    text: stepText(s),
    detail: (s.actions || []).length ? s.thought || '' : '',
    live: Boolean(s.live),
  }));
  const waiting = confirms.find((c) => c.taskId === task.id);
  if (task.status === 'waiting' || waiting) {
    rows.push({ key: 'wait', state: 'waiting', text: waiting ? `Waiting for you: ${waiting.action || 'confirm'}` : 'Waiting for you', detail: waiting?.reason || '' });
  } else if (task.status === 'running') {
    const text = message || (phase === 'thinking' ? 'Looking at the screen…' : phase === 'working' ? 'Acting…' : 'Working…');
    rows.push({ key: 'cur', state: 'current', text, detail: '' });
  } else if (task.status === 'paused') {
    rows.push({ key: 'paused', state: 'waiting', text: 'Paused until you resume', detail: '' });
  }
  return rows;
}

/**
 * buildView({ connection, mirror, confirms, ptt, app }) → the popover's whole state.
 *   connection: { state, retryInMs, error, ownServer }
 *   confirms:   the confirm tracker's list()
 *   app:        { hotkeyLabel, hookAvailable, keysStored: [vendor], onboarded, platform }
 */
export function buildView({ connection = {}, mirror = {}, confirms = [], ptt = {}, app = {} }) {
  const settings = mirror.settings || {};
  const live = Boolean(settings.live);
  const input = settings.input || 'dry-run';
  const task = currentTask(mirror.tasks || []);
  const active = Boolean(task && ACTIVE_STATUSES.has(task.status));
  const queued = (mirror.tasks || []).filter((t) => t.status === 'queued').length;
  return {
    connection: {
      state: connection.state || 'closed',
      label: connectionLabel(connection.state || 'closed', connection.retryInMs),
      error: connection.error || null,
      ownServer: Boolean(connection.ownServer),
      version: mirror.version || null,
    },
    live,
    input,
    targetApp: settings.targetApp || '',
    model: settings.model || '',
    confirmTimeoutMs: settings.confirmTimeoutMs || null,
    inputModes: INPUT_MODES.map((m) => ({
      ...m,
      enabled: m.id === 'dry-run' || live,
      why: m.id === 'dry-run' || live ? '' : 'Turn on live input first: until then every run is a dry run.',
      selected: m.id === input,
    })),
    phase: mirror.phase || 'idle',
    message: mirror.message || null,
    task: task ? {
      id: task.id,
      text: task.text,
      status: task.status,
      statusLabel: statusLabel(task.status),
      input: task.input,
      downgraded: Boolean(task.downgraded),
      model: task.model || '',
      output: task.output || '',
      error: task.error || '',
      active,
      steps: taskSteps(task, { phase: mirror.phase, message: mirror.message, confirms }),
    } : null,
    busy: active,
    queued,
    confirms: confirms.map((c) => ({ id: c.id, taskId: c.taskId, ...pillText(c, c.remainingMs), remainingMs: c.remainingMs, timeoutMs: c.timeoutMs, deadline: c.deadline })),
    recent: (mirror.tasks || []).filter((t) => !task || t.id !== task.id).slice(0, 5).map((t) => ({ id: t.id, text: t.text, status: t.status, statusLabel: statusLabel(t.status) })),
    ptt: { state: ptt.state || 'idle', transcript: ptt.transcript ?? mirror.transcript?.text ?? null, error: ptt.error || null, mode: ptt.mode || 'hold' },
    app: {
      hotkeyLabel: app.hotkeyLabel || 'Ctrl+Space',
      hookAvailable: Boolean(app.hookAvailable),
      inputWhy: app.inputWhy || '',
      keysStored: app.keysStored || [],
      onboarded: Boolean(app.onboarded),
      platform: app.platform || 'linux',
      stopHint: app.hookAvailable ? 'Esc twice stops it' : (app.stopShortcutLabel ? `${app.stopShortcutLabel} stops it` : ''),
    },
  };
}

/** The overlay's companion phase: a local push-to-talk recording wins, then the server's phase. */
export function companionPhase(mirror = {}, ptt = {}) {
  if (ptt.state === 'recording') return 'listening';
  if (ptt.state === 'sending') return 'thinking';
  return mirror.phase || 'idle';
}
