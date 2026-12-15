// The overlay page for one display: draws the companion where main says, its phase, a caption,
// the trail when it flies to a target, and confirm pills (the only clickable part: their
// rectangles go to main, which stops ignoring the mouse while the pointer is over one).

import { placePill } from '../lib/coords.js';
import { secondsLeft } from '../lib/confirm.js';

const ov = window.overlay;
const comp = document.getElementById('companion');
const caption = document.getElementById('caption');
const pillsEl = document.getElementById('pills');
const pulses = document.getElementById('pulses');
const canvas = document.getElementById('trail');
const ctx = canvas.getContext('2d');

const TIP = { x: 4, y: 3 }; // the arrow's tip inside its 30×30 box
const PHASES = ['idle', 'listening', 'thinking', 'working', 'waiting', 'paused', 'error', 'done'];

const state = {
  phase: 'idle',
  idleMode: 'follow',
  here: false,            // the companion is on this display
  cur: null,              // where it is drawn
  goal: null,             // where it is heading
  fly: null,              // { from, ctrl, to, t0, dur, act }
  trail: [],
  captionTimer: null,
  pills: new Map(),       // id → { el, x, y, deadline, timeoutMs, state }
  hovering: false,
  accent: '#e8794f',
};

function readAccent() {
  state.accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || state.accent;
}
readAccent();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', readAccent);

function resize() {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(innerWidth * dpr);
  canvas.height = Math.round(innerHeight * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  layoutPills();
}
addEventListener('resize', resize);
resize();

// ------------------------------------------------------------------ phase and visibility

function visible() {
  if (!state.here || !state.cur) return false;
  if (state.phase === 'idle' && state.idleMode === 'hide') return caption.classList.contains('show');
  return true;
}

function applyVisibility() { comp.classList.toggle('gone', !visible()); }

function setPhase(phase) {
  const p = PHASES.includes(phase) ? phase : 'idle';
  const was = state.phase;
  state.phase = p;
  for (const x of PHASES) comp.classList.toggle(x, x === p);
  if (p === 'error' && was !== 'error') once('shake');
  if (p === 'done' && was !== 'done') once('land');
  applyVisibility();
}

function once(cls) {
  comp.classList.remove(cls);
  void comp.offsetWidth; // restart the animation
  comp.classList.add(cls);
  comp.addEventListener('animationend', () => comp.classList.remove(cls), { once: true });
  setTimeout(() => comp.classList.remove(cls), 900);
}

function showCaption(text, ttlMs = 3500, tone = 'info') {
  clearTimeout(state.captionTimer);
  if (!text || !ttlMs) { caption.classList.remove('show'); applyVisibility(); return; }
  caption.textContent = text;
  caption.className = `caption show ${tone}`;
  placeCaption();
  applyVisibility();
  state.captionTimer = setTimeout(() => { caption.classList.remove('show'); applyVisibility(); }, ttlMs);
}

function placeCaption() {
  const p = state.cur || { x: 0, y: 0 };
  caption.classList.toggle('left', p.x > innerWidth - 360);
  caption.classList.toggle('up', p.y > innerHeight - 90);
}

// ------------------------------------------------------------------ motion

const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

function bezier(a, c, b, t) {
  const u = 1 - t;
  return { x: u * u * a.x + 2 * u * t * c.x + t * t * b.x, y: u * u * a.y + 2 * u * t * c.y + t * t * b.y };
}

function moveTo(x, y, how, extra = {}) {
  const to = { x, y };
  const firstHere = !state.here;
  state.here = true;
  if (!state.cur || how === 'jump' || how === 'jump-fly' || firstHere) {
    state.cur = { ...to };
    state.goal = { ...to };
    state.fly = null;
    state.trail = [];
    if (extra.phase) mark(to, extra.phase);
  } else if (how === 'fly') {
    const from = { ...state.cur };
    const dx = to.x - from.x; const dy = to.y - from.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 2) { if (extra.phase) mark(to, extra.phase); }
    else {
      // An arc: bend sideways a little, more on long flights.
      const bend = Math.min(140, dist * 0.22);
      const ctrl = { x: (from.x + to.x) / 2 - (dy / dist) * bend, y: (from.y + to.y) / 2 + (dx / dist) * bend - bend * 0.3 };
      const dur = Math.max(320, Math.min(900, 240 + dist * 0.4));
      state.fly = { from, ctrl, to, t0: performance.now(), dur, phase: extra.phase };
    }
    state.goal = { ...to };
  } else {
    state.goal = { ...to }; // follow: eased in frame()
  }
  applyVisibility();
  kick();
}

function mark(p, phase) {
  const d = document.createElement('div');
  d.className = `pulse${phase === 'aim' ? ' aim' : ''}`;
  d.style.left = `${p.x}px`;
  d.style.top = `${p.y}px`;
  pulses.append(d);
  setTimeout(() => d.remove(), 1200);
}

let raf = 0;
function kick() { if (!raf) raf = requestAnimationFrame(frame); }

function frame(now) {
  raf = 0;
  let moving = false;
  if (state.fly) {
    const f = state.fly;
    const t = Math.min(1, (now - f.t0) / f.dur);
    state.cur = bezier(f.from, f.ctrl, f.to, ease(t));
    state.trail.push({ ...state.cur, at: now });
    if (t >= 1) { state.fly = null; if (f.phase) mark(f.to, f.phase); } else moving = true;
  } else if (state.goal && state.cur) {
    const dx = state.goal.x - state.cur.x; const dy = state.goal.y - state.cur.y;
    if (Math.abs(dx) > 0.3 || Math.abs(dy) > 0.3) {
      state.cur = { x: state.cur.x + dx * 0.16, y: state.cur.y + dy * 0.16 };
      moving = true;
    } else state.cur = { ...state.goal };
  }
  if (state.cur) comp.style.transform = `translate(${state.cur.x - TIP.x}px, ${state.cur.y - TIP.y}px)`;
  const trailing = drawTrail(now);
  if (moving) placeCaption();
  if (moving || trailing) kick();
}

function drawTrail(now) {
  ctx.clearRect(0, 0, innerWidth, innerHeight);
  const life = 380;
  state.trail = state.trail.filter((p) => now - p.at < life);
  if (state.trail.length < 2) return state.trail.length > 0;
  ctx.lineCap = 'round';
  for (let i = 1; i < state.trail.length; i++) {
    const a = state.trail[i - 1]; const b = state.trail[i];
    const k = 1 - (now - b.at) / life;
    ctx.strokeStyle = state.accent;
    ctx.globalAlpha = Math.max(0, k * 0.55);
    ctx.lineWidth = 1 + k * 5;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  return true;
}

// ------------------------------------------------------------------ confirm pills

function pillSize(el) { const r = el.getBoundingClientRect(); return { width: r.width || 320, height: r.height || 110 }; }

function layoutPills() {
  for (const p of state.pills.values()) {
    const pos = placePill({ x: p.x, y: p.y }, pillSize(p.el), { width: innerWidth, height: innerHeight });
    p.el.style.left = `${pos.x}px`;
    p.el.style.top = `${pos.y}px`;
  }
  reportRects();
}

function reportRects() {
  const rects = [];
  for (const [id, p] of state.pills) {
    const r = p.el.getBoundingClientRect();
    rects.push({ id, x: r.left, y: r.top, width: r.width, height: r.height });
  }
  ov.reportRects(rects);
  if (!rects.length && state.hovering) { state.hovering = false; ov.hover(false); }
}

function addPill(m) {
  if (state.pills.has(m.id)) { updatePill(m); return; }
  const el = document.createElement('div');
  el.className = 'pill';
  el.setAttribute('role', 'alertdialog');
  const head = document.createElement('div'); head.className = 'pill-head';
  const icon = document.createElement('span'); icon.className = 'pill-icon'; icon.textContent = '!';
  const title = document.createElement('div'); title.className = 'pill-title';
  head.append(icon, title);
  const detail = document.createElement('div'); detail.className = 'pill-detail';
  const row = document.createElement('div'); row.className = 'pill-row';
  const count = document.createElement('span'); count.className = 'pill-count';
  const no = document.createElement('button'); no.textContent = 'Cancel';
  const yes = document.createElement('button'); yes.className = 'primary'; yes.textContent = 'Now';
  no.addEventListener('click', () => answer(m.id, false));
  yes.addEventListener('click', () => answer(m.id, true));
  row.append(count, no, yes);
  const bar = document.createElement('div'); bar.className = 'pill-bar';
  const fill = document.createElement('i'); bar.append(fill);
  el.append(head, detail, row, bar);
  pillsEl.append(el);
  state.pills.set(m.id, { el, title, detail, count, fill, x: m.x, y: m.y, deadline: m.deadline, timeoutMs: m.timeoutMs, state: 'pending' });
  updatePill(m);
  layoutPills();
  // Pills can appear under a pointer that does not move: let main check right away.
  tickPills();
}

function updatePill(m) {
  const p = state.pills.get(m.id);
  if (!p) return;
  if (m.title != null) p.title.textContent = m.title;
  if (m.detail != null) { p.detail.textContent = m.detail; p.detail.hidden = !m.detail; }
  if (m.state) p.state = m.state;
  p.el.classList.toggle('answering', p.state === 'answering');
  p.el.classList.toggle('expired', p.state === 'expired');
  if (p.state !== 'pending') { p.count.textContent = m.countdown || (p.state === 'expired' ? 'cancelled' : ''); p.fill.style.transform = 'scaleX(0)'; }
  layoutPills();
}

function removePill(id, by) {
  const p = state.pills.get(id);
  if (!p) return;
  state.pills.delete(id);
  if (by === 'timeout') { p.state = 'expired'; p.detail.textContent = 'Cancelled: no answer in time'; p.el.classList.add('expired'); }
  setTimeout(() => { p.el.classList.add('out'); setTimeout(() => p.el.remove(), 260); }, by === 'timeout' ? 1400 : 0);
  reportRects();
}

function tickPills() {
  const now = Date.now();
  for (const p of state.pills.values()) {
    if (p.state !== 'pending') continue;
    const left = Math.max(0, p.deadline - now);
    p.count.textContent = `cancels in ${secondsLeft(left)} s`;
    if (p.timeoutMs) p.fill.style.transform = `scaleX(${Math.min(1, left / p.timeoutMs)})`;
  }
}
setInterval(tickPills, 200);

async function answer(id, allow) {
  const p = state.pills.get(id);
  if (!p || p.state !== 'pending') return;
  p.state = 'answering';
  p.el.classList.add('answering');
  p.count.textContent = allow ? 'Going ahead…' : 'Cancelling…';
  const r = await ov.answerConfirm(id, allow);
  if (r && r.ok === false) { p.count.textContent = r.error || 'Could not answer'; }
}

// Forwarded mouse moves (macOS, Windows): tell main at once when the pointer enters or leaves a pill.
document.addEventListener('mousemove', (e) => {
  if (!state.pills.size && !state.hovering) return;
  const over = Boolean(e.target && e.target.closest && e.target.closest('.pill'));
  if (over !== state.hovering) { state.hovering = over; ov.hover(over); }
});
document.addEventListener('mouseleave', () => { if (state.hovering) { state.hovering = false; ov.hover(false); } });

// ------------------------------------------------------------------ messages from main

ov.onMessage((m) => {
  if (!m || typeof m !== 'object') return;
  switch (m.kind) {
    case 'init':
      state.idleMode = m.idleMode || 'follow';
      if (m.platform === 'darwin') document.documentElement.classList.add('mac');
      setPhase(m.phase);
      break;
    case 'idle-mode':
      state.idleMode = m.idleMode;
      applyVisibility();
      break;
    case 'phase':
      setPhase(m.phase);
      break;
    case 'move':
      moveTo(m.x, m.y, m.how, { phase: m.phase, action: m.action });
      break;
    case 'leave':
      state.here = false;
      state.fly = null;
      state.trail = [];
      applyVisibility();
      kick();
      break;
    case 'caption':
      showCaption(m.text, m.ttlMs, m.tone);
      break;
    case 'confirm':
      addPill(m);
      break;
    case 'confirm-update':
      updatePill(m);
      break;
    case 'confirm-done':
      removePill(m.id, m.by);
      break;
    default:
      break;
  }
});

ov.ready();
