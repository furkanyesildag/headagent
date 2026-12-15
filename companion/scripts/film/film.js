// The film's director: every scene, in order, on the page's own (virtual) clock. scripts/film.mjs
// loads this page, steps the clock a frame at a time and records each frame. The companion's lines
// (phases, moves, captions, confirmation pills) are the messages the app's main process sends its
// overlay; the desktop, the apps on it and the film's titles are made up for the film.
/* eslint-env browser */

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const W = 1280; const H = 720;
const ov = (m) => $('overlay').contentWindow.postMessage(m, '*');

// ------------------------------------------------------------------ where things are

/** An element's point in the screen's own coordinates (what the overlay uses), whatever the camera does. */
function at(el, ox = 0.5, oy = 0.5) {
  if (typeof el === 'string') el = $(el);
  const r = el.getBoundingClientRect(); const s = $('screen').getBoundingClientRect(); const k = s.width / W;
  return { x: Math.round((r.left - s.left + r.width * ox) / k), y: Math.round((r.top - s.top + r.height * oy) / k) };
}

// ------------------------------------------------------------------ the camera

const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
let shot = { cx: W / 2, cy: H / 2, z: 1 };
let camRaf = 0;
function applyCam(c) {
  let tx = W / 2 - c.cx * c.z; let ty = H / 2 - c.cy * c.z;
  if (c.z >= 1) { tx = Math.min(0, Math.max(W - W * c.z, tx)); ty = Math.min(0, Math.max(H - H * c.z, ty)); }
  $('rig').style.transform = `translate(${tx.toFixed(2)}px, ${ty.toFixed(2)}px) scale(${c.z.toFixed(4)})`;
  shot = c;
}
/** Frame (cx, cy) of the screen at zoom z, easing there over ms. */
function cam(cx, cy, z, ms = 1200) {
  cancelAnimationFrame(camRaf);
  const from = { ...shot }; const to = { cx, cy, z };
  if (!ms) { applyCam(to); return Promise.resolve(); }
  return new Promise((done) => {
    const t0 = performance.now();
    const step = (now) => {
      const k = Math.min(1, (now - t0) / ms); const e = ease(k);
      applyCam({ cx: from.cx + (to.cx - from.cx) * e, cy: from.cy + (to.cy - from.cy) * e, z: from.z * (to.z / from.z) ** e });
      if (k < 1) camRaf = requestAnimationFrame(step); else done();
    };
    camRaf = requestAnimationFrame(step);
  });
}
/** The screen floating on black, its middle at (x, y) of the frame, under a headline. */
const float = (z = 0.66, x = 640, y = 452) => [640 - (x - W / 2) / z, 360 - (y - H / 2) / z, z];

// ------------------------------------------------------------------ film graphics

function head(h, p) {
  const el = $('head');
  el.classList.remove('show', 'out');
  $('headH').innerHTML = h; $('headP').innerHTML = p || '';
  void el.offsetWidth;
  el.classList.add('show');
}
function headOut() { $('head').classList.add('out'); }

function label(html) { const el = $('label'); if (!html) { el.classList.remove('show'); return; } el.innerHTML = html; el.classList.add('show'); }

async function card(html, { stagger = 180 } = {}) {
  const c = $('card'); const inner = $('cardIn');
  if (c.classList.contains('show') && inner.children.length) {
    for (const l of inner.querySelectorAll('.l')) l.classList.add('gone');
    await sleep(520);
  }
  inner.innerHTML = html;
  c.classList.add('show');
  await sleep(60);
  for (const l of inner.querySelectorAll('.l')) { if (!l.dataset.later) l.classList.add('in'); await sleep(stagger); }
}
const reveal = (sel) => { for (const l of $('cardIn').querySelectorAll(sel)) l.classList.add('in'); };
const cardOff = () => $('card').classList.remove('show');
/** To black, between chapters: the next scene is set up behind it. */
async function dip() { $('cardIn').innerHTML = ''; $('card').classList.add('show'); label(''); headOut(); await sleep(650); }

function scene(id, app) {
  for (const s of document.querySelectorAll('.scene')) s.classList.toggle('on', s.id === id);
  $('barApp').textContent = app;
  ov({ kind: 'leave' });
}

// ------------------------------------------------------------------ the desktop's reactions

function you(x, y, { show = true, ms = 700 } = {}) {
  const el = $('you');
  el.classList.toggle('show', show);
  el.style.transition = ms ? `opacity 0.3s, transform ${ms}ms cubic-bezier(0.3, 0.7, 0.2, 1)` : 'opacity 0.3s';
  el.style.transform = `translate(${x - 5}px, ${y - 2}px)`;
}
function youClick(p) {
  const r = $('ring'); r.style.left = `${p.x}px`; r.style.top = `${p.y}px`;
  r.classList.remove('go'); void r.offsetWidth; r.classList.add('go');
}
function press(id) { $(id).classList.add('press'); setTimeout(() => $(id).classList.remove('press'), 160); }
async function typeInto(el, text, ms, { stop } = {}) {
  const each = ms / text.length;
  for (let i = 1; i <= text.length; i++) { if (stop && stop()) return; el.textContent = text.slice(0, i); await sleep(each); }
}
function flash() { const f = $('flash'); f.classList.remove('go'); void f.offsetWidth; f.classList.add('go'); }
function term(html) { const t = $('term'); const d = document.createElement('div'); d.innerHTML = html; t.append(d); }

// The pill's "Now" button, next to an anchor: where scripts/film.mjs worked out the overlay puts it.
const pills = {};

// ------------------------------------------------------------------ the chapters

async function opening() {
  $('card').classList.add('show');
  await sleep(500);
  await card('<p class="big l">Some work only happens on a screen.</p>');
  await sleep(2100);
  await card('<p class="big l">Now you can just <span class="grad">say it.</span></p>');
  await sleep(2000);
  await card(`<div class="mark l"><svg viewBox="22 10 80 106"><path d="M44 48 V102 M44 86 Q44 66 66 66 Q88 66 88 86 V102" fill="none" stroke="currentColor" stroke-width="15" stroke-linecap="round"/><circle cx="44" cy="25" r="14" fill="#ff6d3f"/></svg><span>headagent</span></div>
    <p class="huge l">Talk.</p><p class="huge l"><span class="grad">It clicks.</span></p><p class="sub l">The screen agent.</p>`, { stagger: 220 });
  await sleep(2400);
}

async function hero() {
  scene('s-main', 'Tasks');
  cam(...float(0.6, 640, 530), 0);
  $('glow').classList.add('on'); $('bloom').classList.add('on');
  cardOff();
  head('Just say it.', 'Hold Ctrl Space, say what you need, and let go.');
  await cam(...float(), 1500);
  await sleep(1300);
  headOut();
  $('glow').classList.remove('on');
  await cam(640, 556, 1.55, 1500);

  const listen = at('hudLabel', 1, 0.5); listen.x += 104;
  $('hud').classList.add('held'); $('hudLabel').textContent = 'Listening';
  ov({ kind: 'move', ...listen, how: 'jump' }); ov({ kind: 'phase', phase: 'listening' });
  ov({ kind: 'caption', text: 'Listening… let go to send', ttlMs: 3000 });
  await sleep(250);
  $('said').classList.add('show');
  const words = 'Add “Record the demo” to my launch list, tick off the PR review, then send Dana the weekly update'.split(' ');
  for (let i = 1; i <= words.length; i++) { $('saidText').textContent = words.slice(0, i).join(' '); await sleep(2500 / words.length); }
  await sleep(350);
  $('hud').classList.remove('held'); $('hudLabel').textContent = 'Hold to talk';
  ov({ kind: 'phase', phase: 'thinking' }); ov({ kind: 'caption', text: 'Got it…', ttlMs: 1000 });
  await sleep(400);
  $('said').classList.remove('show');
  cam(372, 330, 1.42, 1200);
  await sleep(600);

  const input = at('newTask', 0.3, 0.5); const add = at('addBtn'); const box1 = at('t1', 0.05, 0.5);
  ov({ kind: 'phase', phase: 'working' }); ov({ kind: 'caption', text: 'Adding “Record the demo”', ttlMs: 2600 });
  ov({ kind: 'move', ...input, how: 'fly', phase: 'aim' });
  await sleep(800);
  ov({ kind: 'move', ...input, how: 'fly', phase: 'click' }); $('newTask').classList.add('focus', 'has');
  await sleep(200);
  await typeInto($('typed'), 'Record the demo', 750);
  await sleep(250);
  ov({ kind: 'move', ...add, how: 'fly', phase: 'click' });
  await sleep(550);
  press('addBtn');
  const li = document.createElement('li'); li.className = 'fresh';
  li.innerHTML = '<span class="box"></span><span class="txt">Record the demo</span><span class="tag new">new</span>';
  $('list').append(li); $('typed').textContent = ''; $('newTask').classList.remove('has', 'focus'); $('meta').textContent = '4 open · due Friday';
  await sleep(750);
  ov({ kind: 'caption', text: 'Ticking off the PR review', ttlMs: 1600 }); ov({ kind: 'move', ...box1, how: 'fly', phase: 'click' });
  await sleep(800);
  $('t1').classList.add('done'); $('meta').textContent = '3 open · 1 done · due Friday';
  await sleep(600);

  const send = at('sendBtn');
  ov({ kind: 'phase', phase: 'thinking' }); ov({ kind: 'caption', text: 'Now the email to Dana', ttlMs: 1300 });
  cam(985, 395, 1.42, 1300);
  await sleep(800);
  ov({ kind: 'phase', phase: 'working' }); ov({ kind: 'move', ...send, how: 'fly', phase: 'aim' });
  await sleep(800);
  ov({ kind: 'phase', phase: 'waiting' });
  ov({ kind: 'confirm', id: 'c1', x: send.x, y: send.y, deadline: Date.now() + 30_000, timeoutMs: 30_000, title: 'Send the email to Dana?', detail: '“Weekly update” to dana@acme.dev' });
  await sleep(700);
  const now = pills.send;
  you(W - 40, H - 30, { ms: 0 }); await sleep(120); you(now.x, now.y, { ms: 800 });
  await sleep(950);
  youClick(now);
  await sleep(150);
  ov({ kind: 'confirm-update', id: 'c1', state: 'answering', countdown: 'Going ahead…' });
  await sleep(350);
  ov({ kind: 'confirm-done', id: 'c1', by: 'user', allow: true }); ov({ kind: 'phase', phase: 'working' });
  you(now.x + 60, now.y + 120, { show: false });
  await sleep(250);
  ov({ kind: 'move', ...send, how: 'fly', phase: 'click' }); press('sendBtn');
  await sleep(250);
  $('mail').classList.add('is-sent');
  await sleep(700);
  cam(640, 360, 1.0001, 1300);
  await sleep(300);
  ov({ kind: 'phase', phase: 'done' });
  ov({ kind: 'caption', text: 'Done: added the task, ticked off the review and sent Dana the update', ttlMs: 3200, tone: 'ok' });
  await sleep(3000);
}

async function companion() {
  await dip();
  scene('s-macro', 'Finder');
  cam(...float(0.6, 640, 530), 0);
  cardOff();
  head('It shows you where it’s going.', 'A companion cursor marks every step before it happens.');
  $('glow').classList.add('on');
  await cam(...float(), 1400);
  await sleep(900);
  headOut(); $('glow').classList.remove('on');
  await cam(652, 370, 2.4, 1500);

  ov({ kind: 'move', x: 560, y: 404, how: 'jump' });
  ov({ kind: 'phase', phase: 'listening' }); label('Listening');
  await sleep(1700);
  ov({ kind: 'phase', phase: 'thinking' }); label('Thinking');
  await sleep(1600);
  ov({ kind: 'phase', phase: 'working' }); label('On its way');
  ov({ kind: 'move', x: 744, y: 330, how: 'fly', phase: 'click' });
  await sleep(1500);
  ov({ kind: 'phase', phase: 'waiting' }); label('Waiting for you');
  await sleep(1600);
  ov({ kind: 'phase', phase: 'done' }); label('Done');
  await sleep(1400);
}

async function risky() {
  await dip();
  scene('s-shop', 'Safari');
  cam(...float(0.6, 640, 530), 0);
  cardOff();
  head('Anything risky waits for you.', 'Sending, buying and deleting ask first. No answer means no.');
  $('glow').classList.add('on');
  await cam(...float(), 1400);
  await sleep(1100);
  headOut(); $('glow').classList.remove('on');
  await cam(770, 446, 1.25, 1400);

  const order = at('orderBtn');
  ov({ kind: 'move', x: 520, y: 300, how: 'jump' }); ov({ kind: 'phase', phase: 'working' });
  ov({ kind: 'caption', text: 'Placing the order', ttlMs: 1400 });
  await sleep(300);
  ov({ kind: 'move', ...order, how: 'fly', phase: 'aim' });
  await sleep(1000);
  ov({ kind: 'phase', phase: 'waiting' });
  ov({ kind: 'confirm', id: 'c2', x: order.x, y: order.y, deadline: Date.now() + 5_000, timeoutMs: 5_000, title: 'Place the order?', detail: '$1,271.00 to Northwind Supply' });
  await sleep(5000);
  ov({ kind: 'confirm-done', id: 'c2', by: 'timeout' });
  ov({ kind: 'phase', phase: 'paused' });
  await sleep(1500);
  ov({ kind: 'caption', text: 'Cancelled: nothing was ordered', ttlMs: 2200, tone: 'warn' });
  await sleep(2000);
}

async function inCharge() {
  await dip();
  scene('s-doc', 'Pages');
  cam(...float(0.6, 640, 530), 0);
  cardOff();
  head('You’re always in charge.', 'Move the mouse and it stops. Press Esc twice to stop everything.');
  $('glow').classList.add('on');
  await cam(...float(), 1400);
  await sleep(1100);
  headOut(); $('glow').classList.remove('on');
  await cam(560, 330, 1.38, 1400);

  let stopped = false;
  ov({ kind: 'move', ...at('doctext', 0.6, 0.06), how: 'jump' }); ov({ kind: 'phase', phase: 'working' });
  ov({ kind: 'caption', text: 'Writing the release notes', ttlMs: 2600 });
  const writing = typeInto($('docTyped'), 'Highlights\n•  A retry banner when a sync fails\n•  Search across every project, twice as fast\n•  Dark mode for the dashboard and the reports', 4200, { stop: () => stopped });
  await sleep(2300);
  you(W - 30, H - 20, { ms: 0 }); await sleep(100);
  you(820, 470, { ms: 450 });
  await sleep(330);
  stopped = true;
  ov({ kind: 'phase', phase: 'paused' }); ov({ kind: 'caption', text: 'You took over: it stopped', ttlMs: 2600, tone: 'warn' });
  you(845, 452, { ms: 250 }); await sleep(260); you(826, 468, { ms: 250 });
  await writing;
  await sleep(1800);
  $('keys').classList.add('show'); label('Esc twice stops everything');
  await sleep(600);
  $('esc1').classList.add('down'); await sleep(140); $('esc1').classList.remove('down');
  await sleep(220);
  $('esc2').classList.add('down'); await sleep(140); $('esc2').classList.remove('down');
  ov({ kind: 'phase', phase: 'idle' }); ov({ kind: 'caption', text: 'Stopped', ttlMs: 1800, tone: 'warn' });
  await sleep(1900);
  $('keys').classList.remove('show'); you(826, 468, { show: false });
}

async function oneApp() {
  await dip();
  scene('s-apps', 'Chat');
  cam(...float(0.6, 640, 530), 0);
  cardOff();
  head('One app. In the background.', 'It reads the app’s buttons and fields, and clicks them by number, not by guessing pixels. You keep working.');
  $('glow').classList.add('on');
  await cam(...float(), 1400);
  await sleep(1600);
  headOut(); $('glow').classList.remove('on');
  await cam(336, 360, 1.12, 1400);

  // What the model sees: only that app, its controls numbered from the accessibility tree.
  const seen = $('seen'); seen.innerHTML = '';
  const chat = $('chat').getBoundingClientRect(); const s = $('screen').getBoundingClientRect(); const k = s.width / W;
  const mask = document.createElement('div'); mask.className = 'mask';
  Object.assign(mask.style, { left: `${(chat.left - s.left) / k}px`, top: `${(chat.top - s.top) / k}px`, width: `${chat.width / k}px`, height: `${chat.height / k}px` });
  seen.append(mask);
  const controls = [...$('chat').querySelectorAll('[data-ax]')].filter((e) => e.offsetParent && !e.closest('.menu'));
  const badges = new Map();
  controls.forEach((e, i) => {
    const p = at(e, 0, 0); p.x += 2; p.y += 2;
    const b = document.createElement('span'); b.className = 'ax'; b.textContent = `#${12 + i}`;
    b.style.left = `${p.x}px`; b.style.top = `${p.y}px`;
    seen.append(b); badges.set(e, b);
  });
  seen.classList.add('on'); label('What the model sees: one app, every control numbered');
  await sleep(300);
  for (const b of badges.values()) { b.classList.add('show'); await sleep(70); }
  await sleep(1300);
  badges.get($('statusBtn')).classList.add('pick'); label('<span class="mono">click #12</span>&nbsp;&nbsp;Status');
  await sleep(1500);
  seen.classList.remove('on'); label('');
  await cam(640, 360, 1.0001, 1300);

  // Now the real screen: you type your notes while it works inside Chat.
  const notesAt = at('notesText', 0.02, 0.2);
  you(notesAt.x + 40, notesAt.y + 60, { ms: 0 });
  const yourTyping = typeInto($('notesTyped'), 'Call with Dana at 2\n→ walk through the demo script\n→ ask about the pricing page', 5200);
  label('You keep typing in Notes. It works in Chat.');
  ov({ kind: 'move', ...at('statusBtn', 0.5, 0.5), how: 'jump' });
  ov({ kind: 'phase', phase: 'working' }); ov({ kind: 'caption', text: 'Setting your status to Focus', ttlMs: 3000 });
  await sleep(500);
  ov({ kind: 'move', ...at('statusBtn', 0.5, 0.5), how: 'fly', phase: 'click' });
  await sleep(250);
  $('statusBtn').classList.add('hot'); $('statusMenu').classList.add('show');
  await sleep(700);
  ov({ kind: 'move', ...at('focusItem', 0.4, 0.5), how: 'fly', phase: 'aim' });
  await sleep(600);
  $('focusItem').classList.add('hot');
  await sleep(500);
  $('focusItem').classList.remove('hot');
  ov({ kind: 'move', ...at('untilItem', 0.4, 0.5), how: 'fly', phase: 'click' });
  await sleep(500);
  $('untilItem').classList.add('hot');
  await sleep(300);
  $('statusMenu').classList.remove('show'); $('statusBtn').classList.remove('hot');
  $('statusDot').className = 'dot p'; $('statusText').lastChild.textContent = 'Focus until 3:00 PM';
  ov({ kind: 'phase', phase: 'done' }); ov({ kind: 'caption', text: 'Status: Focus until 3:00 PM', ttlMs: 2200, tone: 'ok' });
  await yourTyping;
  await sleep(1200);
  you(0, 0, { show: false, ms: 0 });
}

async function checks() {
  await dip();
  scene('s-main', 'Tasks');
  cam(...float(0.6, 520, 530), 0);
  cardOff();
  head('It checks its own work.', 'A second model asks “is this risky?” before a step, and “is it really done?” after.');
  $('glow').classList.add('on');
  await cam(...float(0.66, 500, 452), 1400);
  await sleep(900);
  ov({ kind: 'move', ...at('t1', 0.6, 0.5), how: 'jump' });
  ov({ kind: 'phase', phase: 'thinking' }); ov({ kind: 'caption', text: 'Is it really done?', ttlMs: 1800 });
  await sleep(1300);
  flash();
  await sleep(500);
  $('verify').classList.add('show');
  await sleep(350);
  for (const r of $('verify').querySelectorAll('.vrow')) { r.classList.add('show'); await sleep(380); }
  ov({ kind: 'phase', phase: 'done' }); ov({ kind: 'caption', text: 'Done, and checked', ttlMs: 2000, tone: 'ok' });
  await sleep(2300);
  $('verify').classList.remove('show');
}

async function agents() {
  await dip();
  scene('s-dash', 'Terminal');
  cam(...float(0.6, 640, 530), 0);
  cardOff();
  head('Your agents can use the screen, too.', 'Claude Code, Codex and others get three tools: look, act and task.');
  $('glow').classList.add('on');
  await cam(...float(), 1400);
  await sleep(1100);
  headOut(); $('glow').classList.remove('on');
  await cam(640, 372, 1.1, 1400);

  term('<span class="dim">~/my-app</span>');
  const line = document.createElement('div'); line.innerHTML = '<span class="p">› </span><span class="you-line" id="ask"></span>'; $('term').append(line);
  await typeInto($('ask'), 'open localhost:3000, log in as demo and check the dashboard shows 3 projects', 1900);
  await sleep(500);
  term(' ');
  term('<span class="tool">● headagent_screen_task</span><span class="dim">(“open localhost:3000, log in as demo…”)</span>');
  label('<span class="mono">headagent_screen_look</span>&nbsp; · &nbsp;<span class="mono">headagent_screen_act</span>&nbsp; · &nbsp;<span class="mono">headagent_screen_task</span>');
  await sleep(400);

  const user = at('user', 0.3); const pass = at('pass', 0.3); const login = at('loginBtn');
  ov({ kind: 'move', x: 940, y: 160, how: 'jump' }); ov({ kind: 'phase', phase: 'working' });
  ov({ kind: 'caption', text: 'Logging in as demo', ttlMs: 2600 });
  ov({ kind: 'move', ...user, how: 'fly', phase: 'click' }); $('user').classList.add('focus');
  await sleep(700);
  await typeInto($('userTyped'), 'demo', 350);
  ov({ kind: 'move', ...pass, how: 'fly', phase: 'click' }); $('user').classList.remove('focus'); $('pass').classList.add('focus');
  await sleep(600);
  await typeInto($('passTyped'), '••••', 350);
  ov({ kind: 'move', ...login, how: 'fly', phase: 'click' }); $('pass').classList.remove('focus');
  await sleep(550);
  press('loginBtn');
  await sleep(250);
  $('s-dash').querySelector('.browser').classList.add('in');
  term('<span class="dim">  ⎿ Logged in as demo.</span>');
  ov({ kind: 'phase', phase: 'thinking' }); ov({ kind: 'caption', text: 'Counting the projects', ttlMs: 1400 });
  ov({ kind: 'move', ...at('dash', 0.5, 0.35), how: 'fly' });
  await sleep(1300);
  term('<span class="dim">  ⎿ The dashboard lists 3 projects: Atlas, Beacon, Comet.</span>');
  ov({ kind: 'phase', phase: 'done' }); ov({ kind: 'caption', text: 'Done: 3 projects on the dashboard', ttlMs: 2200, tone: 'ok' });
  await sleep(500);
  term(' ');
  term('<span class="ok">✓ Checked: the dashboard shows 3 projects.</span>');
  await sleep(2600);
}

async function closing() {
  await dip();
  $('bloom').classList.remove('on');
  await card(`<p class="mid l">No API key needed.</p>
    <p class="sub l">It runs on the Claude Code or Codex sign-in you already have.</p>
    <div class="chips l"><span class="chip hi">Claude Code<small>sign-in</small></span><span class="chip hi">Codex<small>sign-in</small></span><span class="chip">Anthropic</span><span class="chip">OpenAI</span><span class="chip">Gemini</span><span class="chip">OpenRouter</span><span class="chip">Ollama</span><span class="chip">LM Studio</span></div>
    <p class="fine l">Or any model that reads images, even one on your own machine.</p>`);
  await sleep(3400);
  await card(`<p class="big l">Safe by default.</p>
    <div class="stack"><p class="mid l" data-later="1">Dry runs until you say so.</p><p class="mid l" data-later="1">Risky steps wait for you.</p><p class="mid l" data-later="1">You can always take over.</p></div>`);
  for (const l of $('cardIn').querySelectorAll('.stack .l')) { await sleep(650); l.classList.add('in'); }
  await sleep(2200);
  await card('<p class="big l">Linux. macOS. Windows.</p><p class="sub l">Zero dependencies.</p>');
  await sleep(2300);
  await card(`<div class="mark l"><svg viewBox="22 10 80 106"><path d="M44 48 V102 M44 86 Q44 66 66 66 Q88 66 88 86 V102" fill="none" stroke="currentColor" stroke-width="15" stroke-linecap="round"/><circle cx="44" cy="25" r="14" fill="#ff6d3f"/></svg><span>headagent</span></div>
    <p class="huge l">Talk. <span class="grad">It clicks.</span></p>
    <div class="cmd l"><span class="pr">$</span>npm i -g headagent</div>
    <p class="fine l">headagent screen &nbsp;·&nbsp; github.com/furkanyesildag/headagent</p>`, { stagger: 200 });
  await sleep(4200);
}

window.film = {
  /** Where the anchors are, for scripts/film.mjs to work out where the overlay puts its pills. */
  measure() {
    scene('s-main', 'Tasks');
    const send = at('sendBtn');
    scene('s-macro', 'Finder');
    return { send };
  },
  setPills(p) { Object.assign(pills, p); },
  done: false,
  async play() {
    ov({ kind: 'init', idleMode: 'hide', phase: 'idle', platform: 'darwin' });
    await opening();
    await hero();
    await companion();
    await risky();
    await inCharge();
    await oneApp();
    await checks();
    await agents();
    await closing();
    this.done = true;
  },
};
