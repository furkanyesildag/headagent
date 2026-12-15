// First-run setup (re-openable): welcome → permissions → model → live input → a dry run → done.

const api = window.setup;
const $ = (id) => document.getElementById(id);
const STEPS = ['welcome', 'permissions', 'model', 'live', 'try', 'done'];
let at = 0;
let view = null;
let models = null;
let pickedVendor = null;
let tryId = null;
const seen = new Set(['welcome']);

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// ------------------------------------------------------------------ navigation

function go(i) {
  at = Math.max(0, Math.min(STEPS.length - 1, i));
  const name = STEPS[at];
  seen.add(name);
  for (const s of document.querySelectorAll('.step')) s.hidden = s.dataset.step !== name;
  for (const li of document.querySelectorAll('#nav li')) {
    li.classList.toggle('on', li.dataset.step === name);
    li.classList.toggle('seen', seen.has(li.dataset.step) && li.dataset.step !== name);
  }
  $('back').hidden = at === 0;
  $('skip').hidden = at === STEPS.length - 1;
  $('next').textContent = at === 0 ? 'Get started' : at === STEPS.length - 1 ? 'Open headagent' : 'Continue';
  if (name === 'permissions') loadPermissions();
  if (name === 'model') loadModels();
  if (name === 'live') loadLive();
  if (name === 'try') renderTry();
}

$('next').addEventListener('click', () => { if (at === STEPS.length - 1) api.finish(); else go(at + 1); });
$('back').addEventListener('click', () => go(at - 1));
$('skip').addEventListener('click', () => api.finish());
for (const li of document.querySelectorAll('#nav li')) li.addEventListener('click', () => go(STEPS.indexOf(li.dataset.step)));

// ------------------------------------------------------------------ view (connection, live, the dry run)

function tone(state) {
  if (state === 'connected') return 'ok';
  if (['connecting', 'reconnecting', 'starting', 'no-token'].includes(state)) return 'busy';
  return 'bad';
}

function onView(v) {
  view = v;
  $('connDot').className = `dot ${tone(v.connection.state)}`;
  $('connLabel').textContent = v.connection.label;
  $('srvDot').className = `dot ${tone(v.connection.state)}`;
  $('srvText').textContent = v.connection.state === 'connected'
    ? `Running${v.connection.version ? ` (v${v.connection.version})` : ''}${v.connection.ownServer ? ', started by this app' : ''}.`
    : (v.connection.error || v.connection.label);
  for (const k of document.querySelectorAll('[data-hotkey]')) k.textContent = v.app.hotkeyLabel;
  const lt = $('liveToggle');
  if (document.activeElement !== lt) lt.checked = v.live;
  lt.disabled = v.connection.state !== 'connected';
  if (STEPS[at] === 'try') renderTry();
}

api.onView(onView);
api.getView().then((r) => { if (r && r.view) onView(r.view); });

$('srvRetry').addEventListener('click', async () => {
  $('srvText').textContent = 'Starting…';
  await api.retryServer();
  loadPermissions();
});

// ------------------------------------------------------------------ permissions

function permRow({ title, text, fix, status, actions = [] }) {
  const row = el('div', 'perm');
  const body = el('div', 'grow');
  body.append(el('b', '', title));
  if (text) body.append(el('div', 'muted small', text));
  if (fix) body.append(el('div', 'fix', fix));
  const st = el('span', `st ${status === 'ok' ? 'ok' : status === 'bad' ? 'bad' : 'unk'}`, status === 'ok' ? 'Ready' : status === 'bad' ? 'Missing' : 'Check');
  row.append(body, st);
  for (const a of actions) {
    const b = el('button', a.primary ? 'primary' : '', a.label);
    b.addEventListener('click', a.run);
    row.append(b);
  }
  return row;
}

async function loadPermissions() {
  const box = $('perms');
  box.textContent = '';
  box.append(el('div', 'muted small', 'Checking…'));
  const [r, app] = await Promise.all([api.doctor(), api.appSettings()]);
  box.textContent = '';
  const d = r && r.doctor;
  const local = r && r.local;
  const panes = new Set((r && r.panes) || []);
  const open = (pane) => () => api.openPane(pane);

  if (d && d.driver) {
    const missing = Array.isArray(d.driver.missing) ? d.driver.missing : [];
    box.append(permRow({
      title: 'Screen and input',
      text: `${d.driver.label || d.driver.id || 'driver'}${d.driver.capturer ? ` · captures with ${d.driver.capturer}` : ''}`,
      fix: missing.length ? `Missing: ${missing.join(', ')}. ${d.driver.fix || ''}` : '',
      status: missing.length ? 'bad' : 'ok',
    }));
    if (d.driver.canTrackCursor === false) {
      $('permsNote').textContent = 'On Wayland it cannot see the pointer, so moving the mouse does not stop a task here. Use Esc twice or the Stop button.';
    } else $('permsNote').textContent = '';
    box.append(permRow({
      title: 'Model',
      text: d.brain ? `Uses ${d.brain}` : (d.brainError || 'No model yet'),
      status: d.brain ? 'ok' : 'bad',
      actions: d.brain ? [] : [{ label: 'Pick one', primary: true, run: () => go(STEPS.indexOf('model')) }],
    }));
  } else {
    box.append(permRow({ title: 'headagent is not answering', text: (r && r.error) || 'Start it, then check again.', status: 'bad' }));
  }

  if (local) {
    const st = (s) => (s === 'granted' ? 'ok' : s === 'unknown' || s === 'not-determined' ? 'unk' : 'bad');
    box.append(permRow({ title: 'Screen Recording', text: 'So it can see the screen.', status: st(local.screen), actions: panes.has('screen') ? [{ label: 'Open settings', run: open('screen') }] : [] }));
    box.append(permRow({
      title: 'Accessibility',
      text: 'So it can click and type, and so this app can hear the push-to-talk key and Esc.',
      status: st(local.accessibility),
      actions: [{ label: 'Ask', run: async () => { await api.askAccessibility(); loadPermissions(); } }, ...(panes.has('accessibility') ? [{ label: 'Open settings', run: open('accessibility') }] : [])],
    }));
    box.append(permRow({ title: 'Input Monitoring', text: 'So holding the hotkey and Esc twice work in every app.', status: 'unk', actions: panes.has('input') ? [{ label: 'Open settings', run: open('input') }] : [] }));
    box.append(permRow({
      title: 'Microphone',
      text: 'For push to talk.',
      status: st(local.microphone),
      actions: [{ label: 'Allow', run: async () => { await api.askMicrophone(); loadPermissions(); } }, ...(panes.has('microphone') ? [{ label: 'Open settings', run: open('microphone') }] : [])],
    }));
  } else if (panes.has('microphone')) {
    box.append(permRow({ title: 'Microphone', text: 'For push to talk. Allow desktop apps to use it.', status: 'unk', actions: [{ label: 'Open settings', run: open('microphone') }] }));
  }

  if (app && app.inputMode) {
    const hook = app.inputMode === 'hook';
    box.append(permRow({
      title: 'Hold to talk, Esc twice to stop',
      text: hook ? 'The global key watcher is on (it only listens, it never blocks a key).' : (app.inputWhy || 'Falling back to press-to-start, press-to-send.'),
      status: hook ? 'ok' : 'unk',
    }));
  }
}

// ------------------------------------------------------------------ model

function vendorNote(v) {
  if (v.signin) return 'No key: uses the CLI you are signed in to. Slower.';
  if (v.local) return 'Runs on this computer. Nothing leaves it.';
  return v.models[0] ? `e.g. ${v.models[0]}` : '';
}

async function loadModels() {
  const r = await api.models();
  if (!r || r.ok === false) return;
  models = r;
  const cur = (r.current || '').split(/[:/]/)[0];
  if (!pickedVendor) pickedVendor = r.vendors.find((v) => v.id === cur)?.id || 'anthropic';
  renderVendors();
}

function renderVendors() {
  const box = $('vendors');
  box.textContent = '';
  for (const v of models.vendors) {
    const b = el('button', 'vendor');
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(v.id === pickedVendor));
    b.append(el('b', '', v.label), el('span', '', vendorNote(v)));
    b.addEventListener('click', () => { pickedVendor = v.id; renderVendors(); });
    box.append(b);
  }
  renderModelForm();
}

function renderModelForm() {
  const v = models.vendors.find((x) => x.id === pickedVendor);
  if (!v) return;
  $('modelField').hidden = Boolean(v.signin);
  const list = $('modelList');
  list.textContent = '';
  for (const m of v.models) { const o = el('option'); o.value = m; list.append(o); }
  const current = models.current || '';
  const [cv, ...rest] = current.split(':');
  $('modelName').value = cv === v.id && rest.length ? rest.join(':') : (v.models[0] || '');
  $('modelName').placeholder = v.custom ? 'model name' : (v.models[0] || '');

  const kf = $('keyField');
  kf.hidden = !v.env;
  const note = $('keyNote');
  const key = $('apiKey');
  key.value = '';
  key.disabled = false;
  $('keyLink').hidden = !v.keyUrl;
  if (v.env) {
    const stored = models.stored.includes(v.id);
    const inEnv = models.envKeys.includes(v.id);
    key.placeholder = stored ? 'A key is stored. Paste a new one to replace it.' : `Paste your key (${v.keyHint || v.env})`;
    note.textContent = stored ? 'Stored encrypted by your system’s keychain. It is never written in plain text.'
      : inEnv ? `${v.env} is already set in your environment; you can leave this empty.`
        : `Kept encrypted by your system’s keychain and passed to headagent as ${v.env}.`;
    if (!models.encryption.available) {
      key.disabled = true;
      key.placeholder = 'Secure storage is not available';
      note.textContent = models.encryption.why;
    }
  }
  $('modelMsg').textContent = '';
}

$('keyLink').addEventListener('click', () => { if (pickedVendor) api.openKeyPage(pickedVendor); });
$('saveModel').addEventListener('click', async () => {
  const msg = $('modelMsg');
  msg.className = 'small muted';
  msg.textContent = 'Saving…';
  const r = await api.saveModel(pickedVendor, $('modelName').value.trim(), $('apiKey').value);
  $('apiKey').value = '';
  if (r && r.ok) {
    msg.className = 'small ok-text';
    msg.textContent = r.note || `Using ${r.model}${r.restarted ? ' (headagent restarted with the new key)' : ''}.`;
    models = (await api.models()) || models;
  } else {
    msg.className = 'small err-text';
    msg.textContent = (r && r.error) || 'Could not save.';
  }
});

// ------------------------------------------------------------------ live input and app settings

async function loadLive() {
  const r = await api.appSettings();
  if (!r || r.ok === false) return;
  $('hotkey').value = r.settings.hotkey || 'Ctrl+Space';
  $('idleMode').value = r.settings.companionIdle || 'follow';
  $('haPath').value = r.settings.headagentPath || '';
  $('hotkeyNote').textContent = r.inputMode === 'hook' ? 'Hold it to talk, let go to send.' : 'Press it to start talking, press again to send. ' + (r.inputWhy || '');
}

$('liveToggle').addEventListener('change', async (e) => {
  const want = e.target.checked;
  const r = await api.setSettings({ live: want });
  if (!r || !r.ok) { e.target.checked = !want; $('liveNote').textContent = (r && r.error) || 'Could not change it.'; }
});
$('saveHotkey').addEventListener('click', async () => {
  const r = await api.setApp({ hotkey: $('hotkey').value.trim() });
  $('hotkeyNote').textContent = r && r.ok ? 'Saved.' : (r && r.error) || 'That hotkey does not work.';
});
$('idleMode').addEventListener('change', (e) => api.setApp({ companionIdle: e.target.value }));
$('savePath').addEventListener('click', async () => {
  const r = await api.setApp({ headagentPath: $('haPath').value });
  if (r && r.ok) api.retryServer();
});

// ------------------------------------------------------------------ the dry run

function renderTry() {
  const t = view && view.task && (!tryId || view.task.id === tryId) ? view.task : null;
  const running = Boolean(tryId && t && t.active);
  $('tryBtn').hidden = running;
  $('tryStop').hidden = !running;
  $('tryBtn').disabled = !view || view.connection.state !== 'connected';
  $('tryBtn').textContent = tryId && t && !t.active ? 'Run it again' : 'Run the dry run';
  const steps = $('trySteps');
  steps.textContent = '';
  const out = $('tryOut');
  if (!tryId || !t) {
    $('tryStatus').textContent = view && view.connection.state !== 'connected' ? 'headagent is not connected yet.' : 'Ready';
    out.hidden = true;
    return;
  }
  $('tryStatus').textContent = t.statusLabel;
  for (const s of t.steps) {
    const li = el('li', s.state);
    const txt = el('div', '', s.text);
    if (s.detail) txt.append(el('span', 'detail', s.detail));
    li.append(el('span', 'mark'), txt);
    steps.append(li);
  }
  const text = t.error || t.output;
  out.hidden = !text || t.active;
  out.textContent = text || '';
}

$('tryBtn').addEventListener('click', async () => {
  $('tryStatus').textContent = 'Starting…';
  const r = await api.dryRun();
  if (r && r.ok) { tryId = r.id || null; renderTry(); } else $('tryStatus').textContent = (r && r.error) || 'Could not start it.';
});
$('tryStop').addEventListener('click', () => api.stopAll());

go(0);
