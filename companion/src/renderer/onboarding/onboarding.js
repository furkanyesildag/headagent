// First-run setup (re-openable): welcome → access → model → control → a dry run → ready.
// The companion cursor flies to whatever needs you on each step, the same way it does on screen.

import { logoSvg } from './logos.js';

const api = window.setup;
const $ = (id) => document.getElementById(id);
const STEPS = ['welcome', 'permissions', 'model', 'live', 'try', 'done'];
const NEXT_LABEL = { welcome: 'Get started', permissions: 'Looks good', model: 'Continue', live: 'Continue', try: 'Continue', done: 'Open headagent' };
let at = 0;
let view = null;
let models = null;
let pickedVendor = null;
let tryId = null;
let permTimer = null;
const seen = new Set(['welcome']);
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

if (api.platform === 'darwin') document.body.classList.add('mac');

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// Small line icons, drawn as SVG (no fonts, no images).
const ICONS = {
  eye: 'M1.5 9s2.8-5.5 7.5-5.5S16.5 9 16.5 9s-2.8 5.5-7.5 5.5S1.5 9 1.5 9z M9 11.3a2.3 2.3 0 1 0 0-4.6 2.3 2.3 0 0 0 0 4.6z',
  pointer: 'M3 2.5l11 5-4.6 1.4L7.6 14z',
  keys: 'M2 5h14v8H2z M5 8h.01 M8 8h.01 M11 8h.01 M5.5 10.5h7',
  mic: 'M9 2a2.5 2.5 0 0 1 2.5 2.5v4a2.5 2.5 0 0 1-5 0v-4A2.5 2.5 0 0 1 9 2z M4.5 8.5a4.5 4.5 0 0 0 9 0 M9 13v3',
  spark: 'M9 1.5v4 M9 12.5v4 M1.5 9h4 M12.5 9h4 M9 6.5l1 1.5 1.5 1-1.5 1-1 1.5-1-1.5L6.5 9 8 8z',
  brain: 'M6.5 3a2.5 2.5 0 0 0-2.4 3.2A2.6 2.6 0 0 0 4 11a2.5 2.5 0 0 0 2.5 3.5H9V3z M11.5 3a2.5 2.5 0 0 1 2.4 3.2A2.6 2.6 0 0 1 14 11a2.5 2.5 0 0 1-2.5 3.5H9',
  hand: 'M6 9V3.5a1.2 1.2 0 0 1 2.4 0V8 M8.4 7.5V2.8a1.2 1.2 0 0 1 2.4 0V8 M10.8 8V4a1.2 1.2 0 0 1 2.4 0v6a5 5 0 0 1-5 5h-.6a4.5 4.5 0 0 1-3.6-1.8L3 10.4a1.3 1.3 0 0 1 2-1.6L6 10',
};
function icon(name) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 18 18');
  const p = document.createElementNS(NS, 'path');
  p.setAttribute('d', ICONS[name] || ICONS.spark);
  svg.append(p);
  return svg;
}

// ------------------------------------------------------------------ the companion

const buddy = $('buddy');
const trail = $('trail');
const pos = { x: -60, y: -60 };
let flight = null;

function place(x, y, tilt = 0, sc = 1) {
  pos.x = x; pos.y = y;
  buddy.style.transform = `translate(${x - 4}px, ${y - 3}px)`; // the tip is the hotspot
  buddy.style.setProperty('--tilt', `${tilt}deg`);
  buddy.style.setProperty('--sc', String(sc));
}

function mood(state) {
  buddy.classList.remove('idle', 'thinking', 'listening', 'working', 'landed');
  if (state) buddy.classList.add(state);
}

const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

/** Fly along an arc to (x, y): the same flight the on-screen companion makes. */
function flyTo(x, y, { then = 'idle' } = {}) {
  if (flight) cancelAnimationFrame(flight);
  buddy.classList.add('on');
  const from = { ...pos };
  if (from.x < 0 || reduced) { place(x, y); mood(then); return; }
  const dx = x - from.x; const dy = y - from.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 2) { mood(then); return; }
  const dur = Math.min(1200, Math.max(550, (dist / 900) * 1000));
  const lift = Math.min(110, dist * 0.22);
  const ctrl = { x: from.x + dx / 2, y: Math.min(from.y, y) - lift };
  const start = performance.now();
  let lastDot = 0;
  mood('working');
  const step = (now) => {
    const t = Math.min(1, (now - start) / dur);
    const e = easeInOutCubic(t);
    const u = 1 - e;
    const px = u * u * from.x + 2 * u * e * ctrl.x + e * e * x;
    const py = u * u * from.y + 2 * u * e * ctrl.y + e * e * y;
    const tilt = Math.max(-40, Math.min(40, (dx / Math.max(dist, 1)) * 40 * Math.sin(Math.PI * t)));
    place(px, py, tilt, 1 + 0.12 * Math.sin(Math.PI * t));
    if (now - lastDot > 22 && t < 0.95) {
      lastDot = now;
      const d = el('span', 'tdot');
      d.style.left = `${px}px`; d.style.top = `${py}px`;
      trail.append(d);
      setTimeout(() => d.remove(), 520);
    }
    if (t < 1) flight = requestAnimationFrame(step);
    else { flight = null; place(x, y); mood('landed'); setTimeout(() => { if (!flight) mood(then); }, 600); }
  };
  flight = requestAnimationFrame(step);
}

/** Where the companion goes on a step: next to the element that needs you. */
function anchorFor(name) {
  const r = (node, ox = 0.5, oy = 0.5, nx = 0, ny = 0) => {
    if (!node || node.offsetParent === null) return null;
    const b = node.getBoundingClientRect();
    return { x: b.left + b.width * ox + nx, y: b.top + b.height * oy + ny };
  };
  switch (name) {
    case 'permissions': return r(document.querySelector('.v-see .v-btn'), 0.6, 0.6);
    case 'model': return r(document.querySelector('.agent[aria-checked="true"], .vendor[aria-checked="true"]'), 0.9, 0.72);
    case 'live': return r($('liveToggle'), 0.8, 0.7);
    case 'try': return r($('tryBtn').hidden ? document.querySelector('.scope .blip') : $('tryBtn'), 0.5, 0.75);
    case 'done': return r(document.querySelector('.finale .eyebrow'), 1, 0.2, 16, 0);
    default: return null;
  }
}

function settleBuddy(then) {
  const name = STEPS[at];
  if (name === 'welcome') { buddy.classList.remove('on'); pos.x = -60; return; }
  const a = anchorFor(name);
  if (a) flyTo(a.x, a.y, { then });
}

// ------------------------------------------------------------------ navigation

function go(i) {
  const prev = at;
  at = Math.max(0, Math.min(STEPS.length - 1, i));
  const name = STEPS[at];
  seen.add(name);
  for (const s of document.querySelectorAll('.step')) {
    const on = s.dataset.step === name;
    s.hidden = !on;
    s.classList.remove('enter', 'rev');
    if (on) { void s.offsetWidth; s.classList.add('enter'); if (at < prev) s.classList.add('rev'); }
  }
  $('stage').scrollTop = 0;
  for (const li of document.querySelectorAll('#nav li')) {
    li.classList.toggle('on', li.dataset.step === name);
    li.classList.toggle('seen', seen.has(li.dataset.step) && li.dataset.step !== name);
  }
  $('back').hidden = at === 0;
  $('skip').hidden = at === STEPS.length - 1;
  $('nextLabel').textContent = NEXT_LABEL[name];
  clearInterval(permTimer); permTimer = null;
  if (name === 'permissions') { loadPermissions(); permTimer = setInterval(() => loadPermissions({ quiet: true }), 2500); }
  if (name === 'model') loadModels();
  if (name === 'live') loadLive();
  if (name === 'try') renderTry();
  // Let the step lay out (and its entrance start) before the companion picks its spot.
  setTimeout(() => settleBuddy(name === 'model' ? 'thinking' : 'idle'), 320);
}

$('next').addEventListener('click', () => { if (at === STEPS.length - 1) api.finish(); else go(at + 1); });
$('back').addEventListener('click', () => go(at - 1));
$('skip').addEventListener('click', () => api.finish());
$('wcMin').addEventListener('click', () => api.minimize?.());
$('wcClose').addEventListener('click', () => api.close?.());
for (const li of document.querySelectorAll('#nav li')) li.addEventListener('click', () => go(STEPS.indexOf(li.dataset.step)));
window.addEventListener('resize', () => { if (!flight) settleBuddy(); });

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
    ? `Running${v.connection.version ? ` · v${v.connection.version}` : ''}${v.connection.ownServer ? ' · started by this app' : ''}`
    : (v.connection.error || v.connection.label);
  for (const k of document.querySelectorAll('[data-hotkey]')) k.textContent = v.app.hotkeyLabel;
  renderCaps(v.app.hotkeyLabel);
  const lt = $('liveToggle');
  if (document.activeElement !== lt) lt.checked = v.live;
  lt.disabled = v.connection.state !== 'connected';
  document.querySelector('.modes').classList.toggle('live', lt.checked);
  if (STEPS[at] === 'try') renderTry();
}

api.onView(onView);
api.getView().then((r) => { if (r && r.view) onView(r.view); });

$('srvRetry').addEventListener('click', async () => {
  $('srvText').textContent = 'Starting…';
  await api.retryServer();
  loadPermissions();
});

// ------------------------------------------------------------------ access

function permRow({ title, text, fix, status, ic, actions = [] }, i) {
  const row = el('div', `perm is-${status === 'ok' ? 'ok' : status === 'bad' ? 'bad' : 'unk'}`);
  row.style.setProperty('--i', String(i));
  const pic = el('span', 'pic');
  pic.append(icon(ic));
  const body = el('div', 'grow');
  body.append(el('b', '', title));
  if (text) body.append(el('div', 'muted small', text));
  if (fix) body.append(el('div', 'fix', fix));
  const st = el('span', `st ${status === 'ok' ? 'ok' : status === 'bad' ? 'bad' : 'unk'}`, status === 'ok' ? 'Ready' : status === 'bad' ? 'Missing' : 'Check');
  row.append(pic, body, st);
  for (const a of actions) {
    const b = el('button', a.primary ? 'primary' : '', a.label);
    b.addEventListener('click', a.run);
    row.append(b);
  }
  return row;
}

let lastPerms = '';
async function loadPermissions({ quiet = false } = {}) {
  const box = $('perms');
  if (!quiet) { box.textContent = ''; box.append(el('div', 'muted small', 'Checking…')); lastPerms = ''; }
  const [r, app] = await Promise.all([api.doctor(), api.appSettings()]);
  if (STEPS[at] !== 'permissions') return;
  const rows = [];
  const d = r && r.doctor;
  const local = r && r.local;
  const panes = new Set((r && r.panes) || []);
  const open = (pane) => () => api.openPane(pane);
  let note = '';

  if (d && d.driver) {
    const missing = Array.isArray(d.driver.missing) ? d.driver.missing : [];
    rows.push({
      ic: 'eye',
      title: 'Screen and input',
      text: `${d.driver.label || d.driver.id || 'driver'}${d.driver.capturer ? ` · captures with ${d.driver.capturer}` : ''}`,
      fix: missing.length ? `Missing: ${missing.join(', ')}. ${d.driver.fix || ''}` : '',
      status: missing.length ? 'bad' : 'ok',
    });
    if (d.driver.canTrackCursor === false) note = 'On Wayland it cannot see the pointer, so moving the mouse does not stop a task here. Use Esc twice or the Stop button.';
    rows.push({
      ic: 'brain',
      title: 'Model',
      text: d.brain ? `Uses ${d.brain}` : (d.brainError || 'No model yet'),
      status: d.brain ? 'ok' : 'bad',
      actions: d.brain ? [] : [{ label: 'Pick one', primary: true, run: () => go(STEPS.indexOf('model')) }],
    });
  } else {
    rows.push({ ic: 'spark', title: 'headagent is not answering', text: (r && r.error) || 'Start it, then check again.', status: 'bad' });
  }

  if (local) {
    const st = (s) => (s === 'granted' ? 'ok' : s === 'unknown' || s === 'not-determined' ? 'unk' : 'bad');
    rows.push({ ic: 'eye', title: 'Screen Recording', text: 'So it can see what you see.', status: st(local.screen), actions: panes.has('screen') ? [{ label: 'Open settings', run: open('screen') }] : [] });
    rows.push({
      ic: 'pointer',
      title: 'Accessibility',
      text: 'So it can press buttons and type, and so this app hears the talk key and Esc.',
      status: st(local.accessibility),
      actions: [{ label: 'Ask', run: async () => { await api.askAccessibility(); loadPermissions({ quiet: true }); } }, ...(panes.has('accessibility') ? [{ label: 'Open settings', run: open('accessibility') }] : [])],
    });
    rows.push({ ic: 'keys', title: 'Input Monitoring', text: 'So holding the talk key and Esc twice work in every app.', status: 'unk', actions: panes.has('input') ? [{ label: 'Open settings', run: open('input') }] : [] });
    rows.push({
      ic: 'mic',
      title: 'Microphone',
      text: 'It hears you only while you hold the talk key.',
      status: st(local.microphone),
      actions: [{ label: 'Allow', run: async () => { await api.askMicrophone(); loadPermissions({ quiet: true }); } }, ...(panes.has('microphone') ? [{ label: 'Open settings', run: open('microphone') }] : [])],
    });
  } else if (panes.has('microphone')) {
    rows.push({ ic: 'mic', title: 'Microphone', text: 'It hears you only while you hold the talk key. Allow desktop apps to use it.', status: 'unk', actions: [{ label: 'Open settings', run: open('microphone') }] });
  }

  if (app && app.inputMode) {
    const hook = app.inputMode === 'hook';
    rows.push({
      ic: 'hand',
      title: 'Hold to talk, Esc twice to stop',
      text: hook ? 'The key watcher is on. It only listens; it never blocks a key.' : (app.inputWhy || 'Falling back to press to start, press again to send.'),
      status: hook ? 'ok' : 'unk',
    });
  }

  // Re-render only when something changed, so a poll does not replay the entrance.
  const sig = JSON.stringify(rows.map((x) => [x.title, x.text, x.fix, x.status])) + note;
  if (sig === lastPerms) return;
  const settledNow = lastPerms !== '';
  lastPerms = sig;
  box.textContent = '';
  rows.forEach((row, i) => {
    const node = permRow(row, i);
    if (settledNow) node.style.animation = 'none';
    box.append(node);
  });
  $('permsNote').textContent = note;
}

// ------------------------------------------------------------------ model
// Your agents first (Claude Code / Codex sign-in: no key, like the rest of headagent), keys optional.

let agentInfo = [];

function vendorNote(v) {
  if (v.local) return 'On this computer · nothing leaves';
  return v.models[0] || '';
}

function hue(id) {
  const fixed = { anthropic: 18, openai: 160, gemini: 215, openrouter: 265, ollama: 40, lmstudio: 280 };
  if (id in fixed) return fixed[id];
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

const AGENT_TEXT = {
  claude: { name: 'Claude Code', meta: 'Your Claude sign-in looks at the screen.' },
  codex: { name: 'Codex', meta: 'Your ChatGPT / Codex sign-in looks at the screen.' },
};

async function loadModels() {
  const [r, d] = await Promise.all([api.models(), api.doctor()]);
  if (!r || r.ok === false) return;
  models = r;
  agentInfo = (d && d.doctor && Array.isArray(d.doctor.agents)) ? d.doctor.agents : [];
  const cur = (r.current || '').split(/[:/]/)[0];
  if (!pickedVendor) {
    const installed = (id) => agentInfo.find((a) => a.id === id)?.installed;
    pickedVendor = r.vendors.find((v) => v.id === cur)?.id
      || (installed('claude') ? 'claude' : installed('codex') ? 'codex' : 'anthropic');
  }
  const signin = models.vendors.find((v) => v.id === pickedVendor)?.signin;
  $('keyed').open = !signin;
  renderAgents();
  renderVendors();
  renderMcp();
  if (STEPS[at] === 'model') settleBuddy('thinking');
}

function renderAgents() {
  const box = $('agents');
  box.textContent = '';
  for (const id of ['claude', 'codex']) {
    const info = agentInfo.find((a) => a.id === id) || { installed: false, wired: false };
    const t = AGENT_TEXT[id];
    const b = el('button', 'agent');
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(pickedVendor === id));
    const mono = el('span', 'mono');
    const logo = logoSvg(id);
    if (logo) mono.append(logo);
    const tags = el('div', 'tags');
    tags.append(el('span', `tagp ${info.installed ? 'ok' : 'no'}`, info.installed ? 'Installed' : 'Not installed'));
    tags.append(el('span', `tagp ${info.wired ? 'ok' : 'no'}`, info.wired ? 'MCP connected' : 'MCP not connected'));
    tags.append(el('span', 'tagp', 'No API key'));
    const body = el('div');
    body.append(el('b', '', t.name), el('div', 'meta', info.installed ? t.meta : `Install the ${t.name} CLI and sign in to use it.`), tags);
    b.append(mono, body);
    b.disabled = !info.installed;
    b.addEventListener('click', () => useAgent(id));
    box.append(b);
  }
}

async function useAgent(id) {
  pickedVendor = id;
  renderAgents();
  renderVendors();
  settleBuddy('thinking');
  const msg = $('modelMsg');
  msg.className = 'small muted';
  msg.textContent = 'Saving…';
  const r = await api.saveModel(id, '', '');
  if (r && r.ok) {
    msg.className = 'small ok-text';
    msg.textContent = `✓ The screen agent now uses your ${AGENT_TEXT[id].name} sign-in. No key, a little slower than one.`;
    models = (await api.models()) || models;
  } else {
    msg.className = 'small err-text';
    msg.textContent = (r && r.error) || 'Could not save.';
  }
}

function renderMcp() {
  const row = $('mcpRow');
  const installed = agentInfo.filter((a) => a.installed);
  const wired = installed.filter((a) => a.wired);
  const missing = installed.filter((a) => !a.wired);
  row.classList.toggle('wired', installed.length > 0 && missing.length === 0);
  $('mcpTitle').textContent = installed.length && !missing.length ? 'Connected over MCP' : 'Connect over MCP';
  const names = (xs) => xs.map((a) => AGENT_TEXT[a.id]?.name || a.label).join(' and ');
  $('mcpText').textContent = !installed.length
    ? 'Neither Claude Code nor Codex is installed here.'
    : !missing.length
      ? `${names(wired)} can use the screen too, from any chat: headagent_screen_look, _act and _task.`
      : `Connect ${names(missing)} to headagent, so ${missing.length > 1 ? 'they' : 'it'} can use the screen from any chat, like the rest of headagent's tools.`;
  const btn = $('mcpBtn');
  btn.hidden = missing.length === 0;
  btn.textContent = 'Connect';
  btn.disabled = false;
}

$('mcpBtn').addEventListener('click', async () => {
  const btn = $('mcpBtn');
  const ids = agentInfo.filter((a) => a.installed && !a.wired).map((a) => a.id);
  btn.disabled = true;
  btn.textContent = 'Connecting…';
  const r = await api.connectAgents(ids);
  if (r && r.ok !== false && Array.isArray(r.agents)) {
    agentInfo = r.agents;
    const failed = (r.results || []).filter((x) => x.status === 'error');
    renderAgents();
    renderMcp();
    if (failed.length) $('mcpText').textContent = failed.map((x) => `${x.label}: ${x.detail}`).join(' · ');
    else $('mcpText').textContent += ' Restart them to load it.';
  } else {
    btn.disabled = false;
    btn.textContent = 'Connect';
    $('mcpText').textContent = (r && r.error) || 'Could not connect them.';
  }
});

function renderVendors() {
  const box = $('vendors');
  box.textContent = '';
  for (const v of models.vendors.filter((x) => !x.signin)) {
    const b = el('button', 'vendor');
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(v.id === pickedVendor));
    const logo = logoSvg(v.id);
    const mono = el('span', logo ? 'mono logo' : 'mono', logo ? null : (v.label || v.id).replace(/[^A-Za-z0-9]/g, '').slice(0, 1).toUpperCase());
    if (logo) mono.append(logo);
    else mono.style.setProperty('--h', String(hue(v.id)));
    b.append(mono, el('b', '', v.label.replace(/\s*\(.*\)$/, '')), el('span', 'note', vendorNote(v)));
    b.addEventListener('click', () => {
      pickedVendor = v.id;
      renderAgents();
      renderVendors();
      settleBuddy('thinking');
    });
    box.append(b);
  }
  renderModelForm();
}

function renderModelForm() {
  const v = models.vendors.find((x) => x.id === pickedVendor);
  $('modelForm').hidden = !v || Boolean(v.signin);
  if (!v || v.signin) return;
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
  note.textContent = v.local ? 'Runs on this computer. Screenshots never leave it.' : '';
  if (v.env) {
    const stored = models.stored.includes(v.id);
    const inEnv = models.envKeys.includes(v.id);
    key.placeholder = stored ? '•••••••• stored · paste to replace' : `Paste your key (${v.keyHint || v.env})`;
    note.textContent = stored ? '✓ Stored encrypted by your system’s keychain. Never written in plain text.'
      : inEnv ? `${v.env} is already set in your environment; you can leave this empty.`
        : `Kept encrypted by your keychain and passed to headagent as ${v.env}.`;
    if (!models.encryption.available) {
      key.disabled = true;
      key.placeholder = 'Secure storage is not available';
      note.textContent = models.encryption.why;
    }
  }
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
    msg.textContent = `✓ ${r.note || `Using ${r.model}${r.restarted ? ' (headagent restarted with the new key)' : ''}`}`;
    models = (await api.models()) || models;
    mood('landed');
    setTimeout(() => mood('idle'), 700);
  } else {
    msg.className = 'small err-text';
    msg.textContent = (r && r.error) || 'Could not save.';
  }
});
$('keyed').addEventListener('toggle', () => { if (STEPS[at] === 'model' && !flight) settleBuddy('thinking'); });

// ------------------------------------------------------------------ control: live input, the talk key

async function loadLive() {
  const r = await api.appSettings();
  if (!r || r.ok === false) return;
  $('hotkey').value = r.settings.hotkey || 'Ctrl+Space';
  $('idleMode').value = r.settings.companionIdle || 'follow';
  $('haPath').value = r.settings.headagentPath || '';
  $('hotkeyNote').textContent = r.inputMode === 'hook'
    ? 'Hold it, talk, let go. Here it is only practice: nothing is recorded.'
    : `Press it to start talking, press again to send. ${r.inputWhy || ''}`;
}

$('liveToggle').addEventListener('change', async (e) => {
  const want = e.target.checked;
  document.querySelector('.modes').classList.toggle('live', want);
  const r = await api.setSettings({ live: want });
  if (!r || !r.ok) {
    e.target.checked = !want;
    document.querySelector('.modes').classList.toggle('live', !want);
    $('liveNote').textContent = (r && r.error) || 'Could not change it.';
  }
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

// Keycaps for the talk key that light up while it is held: from the app's key watcher (practice
// mode while this window is in front) or, without it, from this window's own key events.
let capsFor = '';
function renderCaps(label) {
  if (!label || label === capsFor) return;
  capsFor = label;
  const parts = label.includes('+') ? label.split('+') : (label.match(/[⌃⌥⇧⌘]|[^⌃⌥⇧⌘]+/g) || [label]);
  const box = $('pttKeys');
  box.textContent = '';
  for (const p of parts) box.append(el('span', 'cap', p));
}
function holdCaps(held) {
  $('ptt').classList.toggle('held', held);
  for (const c of document.querySelectorAll('#pttKeys .cap')) c.classList.toggle('down', held);
  if (STEPS[at] === 'live') mood(held ? 'listening' : 'idle');
}
api.onPractice?.((held) => holdCaps(held));

const MOD = { Ctrl: 'ctrlKey', Control: 'ctrlKey', '⌃': 'ctrlKey', Alt: 'altKey', Option: 'altKey', '⌥': 'altKey', Shift: 'shiftKey', '⇧': 'shiftKey', Super: 'metaKey', Cmd: 'metaKey', Command: 'metaKey', Meta: 'metaKey', '⌘': 'metaKey' };
function matchesHotkey(e) {
  if (!capsFor) return false;
  const parts = capsFor.includes('+') ? capsFor.split('+') : (capsFor.match(/[⌃⌥⇧⌘]|[^⌃⌥⇧⌘]+/g) || []);
  const key = parts[parts.length - 1];
  const mods = new Set(parts.slice(0, -1).map((p) => MOD[p]).filter(Boolean));
  for (const m of ['ctrlKey', 'altKey', 'shiftKey', 'metaKey']) if (Boolean(e[m]) !== mods.has(m)) return false;
  const k = e.code === 'Space' ? 'Space' : e.key.length === 1 ? e.key.toUpperCase() : e.key;
  return k.toLowerCase() === key.toLowerCase();
}
let localHeld = false;
document.addEventListener('keydown', (e) => {
  if (STEPS[at] !== 'live' || e.target.tagName === 'INPUT') return;
  if (matchesHotkey(e)) { e.preventDefault(); if (!localHeld) { localHeld = true; holdCaps(true); } }
});
document.addEventListener('keyup', () => { if (localHeld) { localHeld = false; holdCaps(false); } });
window.addEventListener('blur', () => { if (localHeld) { localHeld = false; holdCaps(false); } });

// ------------------------------------------------------------------ the dry run

let lastTry = '';
function renderTry() {
  const t = view && view.task && (!tryId || view.task.id === tryId) ? view.task : null;
  const running = Boolean(tryId && t && t.active);
  const card = $('tryCard');
  $('tryBtn').hidden = running;
  $('tryStop').hidden = !running;
  $('tryBtn').disabled = !view || view.connection.state !== 'connected';
  $('tryBtn').textContent = tryId && t && !t.active ? 'Run it again' : 'Run the dry run';
  card.classList.toggle('running', running);
  const steps = $('trySteps');
  const out = $('tryOut');
  if (!tryId || !t) {
    steps.textContent = '';
    card.classList.remove('found');
    $('tryStatus').textContent = view && view.connection.state !== 'connected' ? 'headagent is not connected yet.' : 'Ready · nothing will be clicked or typed';
    out.hidden = true;
    lastTry = '';
    return;
  }
  $('tryStatus').textContent = t.statusLabel;
  const sig = JSON.stringify(t.steps);
  if (sig !== lastTry) {
    const had = steps.children.length;
    steps.textContent = '';
    t.steps.forEach((s, i) => {
      const li = el('li', s.state);
      if (i < had) li.style.animation = 'none';
      const txt = el('div', '', s.text);
      if (s.detail) txt.append(el('span', 'detail', s.detail));
      li.append(el('span', 'mark'), txt);
      steps.append(li);
    });
    lastTry = sig;
  }
  const found = t.steps.some((s) => s.state === 'done') || (!t.active && !t.error);
  card.classList.toggle('found', found);
  if (STEPS[at] === 'try') {
    if (running && !found) { mood('thinking'); }
    else if (found) { const a = anchorFor('try'); if (a && !flight && Math.hypot(a.x - pos.x, a.y - pos.y) > 4) flyTo(a.x, a.y); }
  }
  const text = t.error || t.output;
  out.hidden = !text || t.active;
  out.textContent = text || '';
}

$('tryBtn').addEventListener('click', async () => {
  $('tryStatus').textContent = 'Starting…';
  const r = await api.dryRun();
  if (r && r.ok) {
    tryId = r.id || null;
    renderTry();
    const s = document.querySelector('.scope').getBoundingClientRect();
    flyTo(s.left + s.width / 2, s.top + s.height / 2, { then: 'thinking' });
  } else $('tryStatus').textContent = (r && r.error) || 'Could not start it.';
});
$('tryStop').addEventListener('click', () => api.stopAll());

// The floating provider chips over the model step carry their logos too.
for (const chip of document.querySelectorAll('.v-chips [data-logo]')) {
  const svg = logoSvg(chip.dataset.logo);
  if (svg) chip.prepend(svg);
}

go(0);
