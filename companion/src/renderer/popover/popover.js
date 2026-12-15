// The popover: ask, pick how it acts, watch the steps, answer confirmations, stop. It also hosts
// the push-to-talk recorder (the main process tells it when to start and stop). Everything shown
// comes from the main process as a computed view; server text only ever goes in via textContent.

import { secondsLeft } from '../lib/confirm.js';

const api = window.headagent;
const $ = (id) => document.getElementById(id);
let v = null;
let busy = false;

document.documentElement.classList.toggle('mac', navigator.userAgent.includes('Mac OS X'));

const MODELS = [
  ['', 'Automatic model'],
  ['anthropic:claude-opus-5-5', 'Claude Opus 5.5'],
  ['anthropic:claude-sonnet-5-5', 'Claude Sonnet 5.5'],
  ['openai:gpt-5.5', 'GPT-5.5'],
  ['gemini:gemini-3-pro', 'Gemini 3 Pro'],
  ['ollama:qwen2.5vl', 'Qwen 2.5 VL (local)'],
  ['claude', 'My Claude Code sign-in'],
  ['codex', 'My Codex sign-in'],
];

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function connTone(state) {
  if (state === 'connected') return 'ok';
  if (['connecting', 'reconnecting', 'starting', 'no-token'].includes(state)) return 'busy';
  return 'bad';
}

// ------------------------------------------------------------------ render

function render(view) {
  v = view;
  const c = v.connection;
  $('connDot').className = `dot ${connTone(c.state)}`;
  $('connLabel').textContent = c.label;
  $('conn').title = c.error || (c.version ? `headagent ${c.version}${c.ownServer ? ' · started by this app' : ''}` : c.label);

  const down = c.state !== 'connected';
  const banner = $('banner');
  if (down && ['offline', 'missing', 'failed', 'unauthorized'].includes(c.state)) {
    banner.hidden = false;
    banner.className = 'banner';
    $('bannerText').textContent = c.error || c.label;
    $('bannerBtn').textContent = c.state === 'missing' ? 'Setup' : 'Retry';
  } else {
    banner.hidden = true;
  }

  // Ask + push to talk
  const hk = v.app.hotkeyLabel;
  const hint = $('hint');
  hint.textContent = '';
  if (v.ptt.state === 'recording') {
    hint.append(v.ptt.mode === 'toggle' ? `Listening… press ${hk} again to send` : 'Listening… let go to send');
  } else if (v.ptt.state === 'sending') {
    hint.append('Understanding what you said…');
  } else {
    const k = el('span', 'kbd', hk);
    hint.append(v.app.hookAvailable ? 'Hold ' : 'Press ', k, v.app.hookAvailable ? ' to talk · Enter to start' : ' to talk, again to send · Enter to start');
  }
  const mic = $('micBtn');
  mic.classList.toggle('rec', v.ptt.state === 'recording');
  mic.classList.toggle('busy', v.ptt.state === 'sending');
  mic.disabled = down;
  mic.title = v.ptt.state === 'recording' ? 'Send' : `Talk (${hk})`;
  const heard = $('heard');
  if (v.ptt.error) { heard.hidden = false; heard.className = 'heard err'; heard.textContent = v.ptt.error; }
  else if (v.ptt.transcript) { heard.hidden = false; heard.className = 'heard'; heard.textContent = `“${v.ptt.transcript}”`; }
  else heard.hidden = true;

  // Modes
  const seg = $('seg');
  seg.textContent = '';
  for (const m of v.inputModes) {
    const b = el('button', '', m.label);
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(m.selected));
    b.disabled = !m.enabled || down;
    b.title = m.enabled ? m.hint : m.why;
    b.addEventListener('click', () => setInput(m.id));
    seg.append(b);
  }
  const sel = v.inputModes.find((m) => m.selected) || v.inputModes[0];
  $('modeHint').textContent = v.live ? sel.hint : 'Dry-run only: turn on live input below to let it click and type.';
  const target = $('targetApp');
  target.hidden = v.input !== 'background';
  if (document.activeElement !== target) target.value = v.targetApp || '';

  // Task
  const t = v.task;
  $('task').hidden = !t;
  $('empty').hidden = Boolean(t);
  if (t) renderTask(t);
  renderRecent();

  // Footer
  const live = $('live');
  live.checked = v.live;
  live.disabled = down;
  renderModels();
  const stop = $('stopBtn');
  stop.classList.toggle('idle', !v.busy);
  stop.disabled = down && !v.busy;
  $('stopHint').textContent = v.busy ? v.app.stopHint : '';
}

function renderTask(t) {
  $('taskText').textContent = t.text;
  const badge = $('taskBadge');
  badge.className = `badge ${t.status}`;
  badge.textContent = t.statusLabel;
  const note = $('taskNote');
  note.hidden = !t.downgraded;
  note.textContent = t.downgraded ? `Ran as a dry run: live input is off.` : '';

  const steps = $('steps');
  const keep = new Map([...steps.children].map((li) => [li.dataset.key, li]));
  const want = [];
  for (const s of t.steps) {
    let li = keep.get(s.key);
    if (!li) { li = el('li'); li.dataset.key = s.key; }
    li.className = s.state;
    li.textContent = '';
    const txt = el('div', 'txt', s.text);
    if (s.state === 'done' && !s.live && t.input === 'dry-run') txt.append(el('span', 'dry', 'dry run'));
    if (s.detail) txt.append(el('span', 'detail', s.detail));
    li.append(el('span', 'mark'), txt);
    want.push(li);
  }
  steps.replaceChildren(...want);
  const last = steps.lastElementChild;
  if (last && t.active) last.scrollIntoView({ block: 'nearest' });

  renderConfirms();

  const out = $('taskOut');
  const text = t.error || t.output;
  out.hidden = !text || t.active;
  out.className = `task-out${t.error ? ' err' : ''}`;
  out.textContent = text || '';

  $('taskActions').hidden = t.status !== 'paused';
  $('resumeBtn').hidden = t.status !== 'paused';
}

function renderConfirms() {
  const box = $('confirms');
  box.textContent = '';
  for (const c of v.confirms) {
    const card = el('div', 'confirm');
    card.dataset.id = c.id;
    card.append(el('div', 'ct', c.title));
    if (c.detail) card.append(el('div', 'cd', c.detail));
    const row = el('div', 'row');
    const count = el('span', 'count', c.countdown);
    count.dataset.deadline = String(c.deadline || 0);
    row.append(count);
    if (c.state === 'pending') {
      const no = el('button', '', 'Cancel');
      no.addEventListener('click', () => answer(c.id, false));
      const yes = el('button', 'primary', 'Now');
      yes.addEventListener('click', () => answer(c.id, true));
      row.append(no, yes);
    }
    card.append(row);
    if (c.state === 'pending' && c.timeoutMs) {
      const bar = el('div', 'bar');
      const fill = el('i');
      fill.dataset.deadline = String(c.deadline || 0);
      fill.dataset.total = String(c.timeoutMs);
      bar.append(fill);
      card.append(bar);
    }
    box.append(card);
  }
}

function tickCountdowns() {
  const now = Date.now();
  for (const n of document.querySelectorAll('.confirm .count[data-deadline]')) {
    const d = Number(n.dataset.deadline);
    if (d) n.textContent = `cancels in ${secondsLeft(d - now)} s`;
  }
  for (const n of document.querySelectorAll('.confirm .bar i')) {
    const d = Number(n.dataset.deadline); const total = Number(n.dataset.total);
    if (d && total) n.style.transform = `scaleX(${Math.max(0, Math.min(1, (d - now) / total))})`;
  }
}
setInterval(tickCountdowns, 200);

function renderRecent() {
  const ul = $('recent');
  ul.textContent = '';
  if (v.task) return;
  for (const r of v.recent) {
    const li = el('li');
    li.append(el('span', 't', r.text), el('span', 's', r.statusLabel));
    li.title = 'Ask again';
    li.addEventListener('click', () => { $('ask').value = r.text; $('ask').focus(); });
    ul.append(li);
  }
}

function renderModels() {
  const sel = $('model');
  if (document.activeElement === sel) return;
  const opts = [...MODELS];
  if (v.model && !opts.some(([id]) => id === v.model)) opts.push([v.model, v.model]);
  opts.push(['__setup', 'Other model or API key…']);
  sel.textContent = '';
  for (const [id, label] of opts) {
    const o = el('option', '', label);
    o.value = id;
    sel.append(o);
  }
  sel.value = v.model || '';
}

// ------------------------------------------------------------------ actions

async function guarded(fn) {
  if (busy) return;
  busy = true;
  try {
    const r = await fn();
    if (r && r.ok === false && !r.cancelled) flash(r.error);
    return r;
  } finally { busy = false; }
}

function flash(msg) {
  const heard = $('heard');
  heard.hidden = false;
  heard.className = 'heard err';
  heard.textContent = msg || 'Something went wrong.';
}

async function submit() {
  const text = $('ask').value.trim();
  if (!text || !v) return;
  const r = await guarded(() => api.startTask(text, v.input, $('targetApp').value.trim()));
  if (r && r.ok) $('ask').value = '';
}

function setInput(mode) { guarded(() => api.setSettings({ input: mode })); }

function answer(id, allow) { guarded(() => api.answerConfirm(id, allow)); }

$('askForm').addEventListener('submit', (e) => { e.preventDefault(); submit(); });
$('ask').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
});
$('micBtn').addEventListener('click', () => api.talk());
$('setupBtn').addEventListener('click', () => api.openSetup());
$('conn').addEventListener('click', () => { if (v && v.connection.state !== 'connected') api.retryServer(); });
$('bannerBtn').addEventListener('click', () => { if (v?.connection.state === 'missing') api.openSetup(); else api.retryServer(); });
$('live').addEventListener('change', async (e) => {
  const want = e.target.checked;
  const r = await guarded(() => api.setSettings({ live: want }));
  if (!r || !r.ok) e.target.checked = !want;
});
$('model').addEventListener('change', (e) => {
  const id = e.target.value;
  if (id === '__setup') { e.target.value = v?.model || ''; api.openSetup(); return; }
  guarded(() => api.setSettings({ model: id }));
});
let targetTimer = null;
$('targetApp').addEventListener('input', (e) => {
  clearTimeout(targetTimer);
  targetTimer = setTimeout(() => api.setSettings({ targetApp: e.target.value.trim() }), 500);
});
$('stopBtn').addEventListener('click', () => api.stopAll());
$('resumeBtn').addEventListener('click', () => guarded(() => api.resume()));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !e.defaultPrevented) api.hide();
});

api.onView(render);
api.onFocusAsk(() => { const a = $('ask'); a.focus(); a.select(); });
api.getView().then((r) => { if (r && r.view) render(r.view); });

// ------------------------------------------------------------------ push-to-talk recorder

const rec = { mr: null, stream: null, chunks: [], cancelled: false, stopWanted: false, starting: false };

function pickMime() {
  for (const m of ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']) {
    if (window.MediaRecorder && MediaRecorder.isTypeSupported(m)) return m;
  }
  return '';
}

function releaseStream() {
  if (rec.stream) for (const t of rec.stream.getTracks()) t.stop();
  rec.stream = null;
}

async function startRecording() {
  if (rec.mr || rec.starting) return;
  rec.starting = true;
  rec.cancelled = false;
  rec.stopWanted = false;
  rec.chunks = [];
  try {
    rec.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
    const mime = pickMime();
    const mr = new MediaRecorder(rec.stream, mime ? { mimeType: mime, audioBitsPerSecond: 32000 } : undefined);
    rec.mr = mr;
    mr.ondataavailable = (e) => { if (e.data && e.data.size) rec.chunks.push(e.data); };
    mr.onstop = async () => {
      const type = mr.mimeType || mime || 'audio/webm';
      const chunks = rec.chunks;
      rec.mr = null;
      rec.chunks = [];
      releaseStream();
      if (rec.cancelled) return;
      const blob = new Blob(chunks, { type });
      const bytes = await blob.arrayBuffer();
      api.recorder.sendAudio(bytes, type);
    };
    mr.onerror = (e) => { api.recorder.reportError(e.error?.message || 'The recorder failed.'); };
    mr.start(250);
    if (rec.stopWanted) mr.stop();
  } catch (e) {
    releaseStream();
    rec.mr = null;
    const msg = e && e.name === 'NotAllowedError' ? 'Microphone access was refused.'
      : e && e.name === 'NotFoundError' ? 'No microphone was found.'
        : (e && e.message) || 'The microphone could not be used.';
    api.recorder.reportError(msg);
  } finally {
    rec.starting = false;
  }
}

function stopRecording(cancel) {
  rec.cancelled = Boolean(cancel);
  if (rec.mr && rec.mr.state !== 'inactive') rec.mr.stop();
  else if (rec.starting) rec.stopWanted = true;
  else if (cancel) releaseStream();
}

api.recorder.onCommand((cmd) => {
  if (cmd === 'start') startRecording();
  else if (cmd === 'stop') stopRecording(false);
  else if (cmd === 'cancel') stopRecording(true);
});
