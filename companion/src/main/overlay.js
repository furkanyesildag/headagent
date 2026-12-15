// The overlay: one transparent, click-through, always-on-top window per display. Main decides
// where the companion is (converting the server's input-system coordinates to DIP and picking the
// display), the overlay renderer only draws. Confirm pills are the only clickable parts: the
// renderer reports their rectangles, and while the pointer is over one, that window stops ignoring
// the mouse. The pointer is watched both ways: forwarded mouse moves (macOS, Windows) and a cheap
// poll of the cursor position (which also covers Linux, where forwarding does not exist).

import { screen } from 'electron';
import { createOverlay } from './windows.js';
import { inputToDip, toOverlay, hitTest, displayAt } from '../lib/coords.js';

const FOLLOW_MS = 33;
const HOVER_MS = 50;
const HIDE_AFTER_MS = 1500;
const FOLLOW_PHASES = new Set(['idle', 'listening']);

export class OverlayManager {
  constructor({ log, idleMode = 'follow', platform = process.platform }) {
    this.log = log;
    this.idleMode = idleMode;
    this.platform = platform;
    this.wins = new Map(); // displayId → { win, ready, queue, rects, over, display }
    this.phase = 'idle';
    this.message = null;
    this.pos = null;       // DIP
    this.displayId = null;
    this.hasTarget = false;
    this.pills = new Map(); // confirm id → displayId
    this.followTimer = null;
    this.hoverTimer = null;
    this.hideTimer = null;
    this.shown = false;
    this.lastCursor = null;
    this.captionUntil = 0;
    this.captionTimer = null;
    this.onDisplays = () => this.sync();
  }

  start() {
    this.sync();
    screen.on('display-added', this.onDisplays);
    screen.on('display-removed', this.onDisplays);
    screen.on('display-metrics-changed', this.onDisplays);
    this.refresh();
  }

  displays() { return screen.getAllDisplays(); }

  sync() {
    const displays = this.displays();
    const ids = new Set(displays.map((d) => d.id));
    for (const [id, entry] of this.wins) {
      if (!ids.has(id)) { if (!entry.win.isDestroyed()) entry.win.destroy(); this.wins.delete(id); }
    }
    for (const d of displays) {
      const entry = this.wins.get(d.id);
      if (!entry) {
        const win = createOverlay(d);
        const e = { win, ready: false, queue: [], rects: [], over: false, display: d };
        win.on('closed', () => { if (this.wins.get(d.id) === e) this.wins.delete(d.id); });
        this.wins.set(d.id, e);
        if (this.shown) win.showInactive();
      } else {
        entry.display = d;
        const b = entry.win.getBounds();
        if (b.x !== d.bounds.x || b.y !== d.bounds.y || b.width !== d.bounds.width || b.height !== d.bounds.height) entry.win.setBounds(d.bounds);
      }
    }
  }

  /** The overlay page finished loading. */
  ready(webContents) {
    for (const entry of this.wins.values()) {
      if (entry.win.webContents !== webContents) continue;
      entry.ready = true;
      this.sendTo(entry, { kind: 'init', platform: this.platform, phase: this.phase, idleMode: this.idleMode, displayId: entry.display.id });
      for (const m of entry.queue.splice(0)) this.sendTo(entry, m);
    }
  }

  entryFor(webContents) {
    for (const entry of this.wins.values()) if (entry.win.webContents === webContents) return entry;
    return null;
  }

  sendTo(entry, msg) {
    if (entry.win.isDestroyed()) return;
    if (!entry.ready) { entry.queue.push(msg); return; }
    entry.win.webContents.send('overlay', msg);
  }

  post(displayId, msg) { const e = this.wins.get(displayId); if (e) this.sendTo(e, msg); }

  broadcast(msg) { for (const e of this.wins.values()) this.sendTo(e, msg); }

  // ------------------------------------------------------------------ visibility

  wantsShown() {
    return this.phase !== 'idle' || this.pills.size > 0 || this.idleMode === 'follow' || Date.now() < this.captionUntil;
  }

  refresh() {
    if (this.wantsShown()) {
      if (this.hideTimer) { clearTimeout(this.hideTimer); this.hideTimer = null; }
      if (!this.shown) {
        this.shown = true;
        for (const e of this.wins.values()) if (!e.win.isDestroyed()) e.win.showInactive();
      }
    } else if (this.shown && !this.hideTimer) {
      // Let the companion fade out, then take the windows away.
      this.hideTimer = setTimeout(() => {
        this.hideTimer = null;
        if (this.wantsShown()) return;
        this.shown = false;
        for (const e of this.wins.values()) if (!e.win.isDestroyed()) e.win.hide();
      }, HIDE_AFTER_MS);
    }
    const follow = this.idleMode === 'follow' || this.phase === 'listening';
    const shouldFollow = follow && (FOLLOW_PHASES.has(this.phase) || (this.phase === 'thinking' && !this.hasTarget));
    if (shouldFollow && !this.followTimer) this.followTimer = setInterval(() => this.followTick(), FOLLOW_MS);
    if (!shouldFollow && this.followTimer) { clearInterval(this.followTimer); this.followTimer = null; this.lastCursor = null; }
    const hover = this.pills.size > 0;
    if (hover && !this.hoverTimer) this.hoverTimer = setInterval(() => this.hoverTick(), HOVER_MS);
    if (!hover && this.hoverTimer) {
      clearInterval(this.hoverTimer);
      this.hoverTimer = null;
      for (const e of this.wins.values()) this.setOver(e, false);
    }
  }

  setIdleMode(mode) {
    this.idleMode = mode === 'hide' ? 'hide' : 'follow';
    this.broadcast({ kind: 'idle-mode', idleMode: this.idleMode });
    this.refresh();
  }

  // ------------------------------------------------------------------ the companion

  setPhase(phase, message = null) {
    if (phase === this.phase && message === this.message) return;
    const was = this.phase;
    this.phase = phase || 'idle';
    this.message = message;
    if (this.phase === 'idle' || (this.phase === 'thinking' && was !== 'thinking' && was !== 'working')) this.hasTarget = false;
    if (!this.pos) {
      const c = screen.getCursorScreenPoint();
      this.moveToDip({ x: c.x + 18, y: c.y + 22 }, 'jump');
    }
    this.broadcast({ kind: 'phase', phase: this.phase, message, displayId: this.displayId });
    this.refresh();
  }

  caption(text, { ttlMs = 3500, tone = 'info' } = {}) {
    if (this.displayId == null) {
      const c = screen.getCursorScreenPoint();
      this.moveToDip({ x: c.x + 18, y: c.y + 22 }, 'jump');
    }
    this.post(this.displayId, { kind: 'caption', text: String(text || ''), ttlMs, tone });
    this.captionUntil = text && ttlMs ? Date.now() + ttlMs + 300 : 0;
    if (this.captionTimer) clearTimeout(this.captionTimer);
    this.captionTimer = this.captionUntil ? setTimeout(() => { this.captionTimer = null; this.refresh(); }, ttlMs + 350) : null;
    this.refresh();
  }

  /** A `target` event: fly there (coordinates in the input system's space). */
  moveToInput(x, y, extra = {}) {
    const dip = inputToDip({ x, y }, {
      platform: this.platform,
      displays: this.displays(),
      screenToDipPoint: this.platform === 'win32' ? (p) => screen.screenToDipPoint(p) : undefined,
    });
    if (!dip) return null;
    this.hasTarget = true;
    this.refresh();
    return this.moveToDip(dip, 'fly', extra);
  }

  moveToDip(dip, how, extra = {}) {
    const loc = toOverlay(dip, this.displays());
    if (!loc) return null;
    if (this.displayId != null && this.displayId !== loc.displayId) this.post(this.displayId, { kind: 'leave' });
    const arriving = this.displayId !== loc.displayId;
    this.displayId = loc.displayId;
    this.pos = dip;
    this.post(loc.displayId, { kind: 'move', x: loc.x, y: loc.y, how: arriving && how === 'fly' ? 'jump-fly' : how, ...extra });
    return loc;
  }

  followTick() {
    const c = screen.getCursorScreenPoint();
    if (this.lastCursor && this.lastCursor.x === c.x && this.lastCursor.y === c.y) return;
    this.lastCursor = c;
    this.moveToDip({ x: c.x + 18, y: c.y + 22 }, 'follow');
  }

  // ------------------------------------------------------------------ confirm pills

  /** entry: a confirm tracker entry (x, y in input coordinates, or null) plus its pill text. */
  showConfirm(entry, text) {
    let loc = null;
    if (Number.isFinite(entry.x) && Number.isFinite(entry.y)) {
      const dip = inputToDip({ x: entry.x, y: entry.y }, {
        platform: this.platform,
        displays: this.displays(),
        screenToDipPoint: this.platform === 'win32' ? (p) => screen.screenToDipPoint(p) : undefined,
      });
      loc = dip && toOverlay(dip, this.displays());
      if (loc) { this.hasTarget = true; this.moveToDip(dip, 'fly', { action: entry.action, phase: 'aim' }); }
    }
    if (!loc) {
      const at = this.pos || (() => { const d = screen.getPrimaryDisplay(); return { x: d.bounds.x + d.bounds.width / 2, y: d.bounds.y + d.bounds.height / 3 }; })();
      loc = toOverlay(at, this.displays());
    }
    if (!loc) return;
    this.pills.set(entry.id, loc.displayId);
    this.post(loc.displayId, { kind: 'confirm', id: entry.id, x: loc.x, y: loc.y, deadline: entry.deadline, timeoutMs: entry.timeoutMs, ...text });
    this.refresh();
  }

  updateConfirm(id, text) {
    const d = this.pills.get(id);
    if (d != null) this.post(d, { kind: 'confirm-update', id, ...text });
  }

  removeConfirm(id, { by = null, allow = null } = {}) {
    const d = this.pills.get(id);
    if (d == null) return;
    this.pills.delete(id);
    this.post(d, { kind: 'confirm-done', id, by, allow });
    const e = this.wins.get(d);
    if (e) e.rects = e.rects.filter((r) => r.id !== id);
    this.refresh();
  }

  setRects(webContents, rects) {
    const e = this.entryFor(webContents);
    if (!e) return;
    e.rects = (Array.isArray(rects) ? rects : []).slice(0, 8)
      .filter((r) => r && [r.x, r.y, r.width, r.height].every(Number.isFinite))
      .map((r) => ({ id: String(r.id || ''), x: r.x, y: r.y, width: r.width, height: r.height }));
    if (!e.rects.length) this.setOver(e, false);
  }

  /** The renderer saw the pointer enter or leave a pill (forwarded mouse moves). */
  hover(webContents, over) {
    const e = this.entryFor(webContents);
    if (e) this.setOver(e, Boolean(over) && e.rects.length > 0);
  }

  setOver(e, over) {
    if (e.over === over || e.win.isDestroyed()) return;
    e.over = over;
    e.win.setIgnoreMouseEvents(!over, { forward: true });
  }

  hoverTick() {
    const c = screen.getCursorScreenPoint();
    const d = displayAt(c, this.displays());
    for (const e of this.wins.values()) {
      if (!e.rects.length) { this.setOver(e, false); continue; }
      const onThis = d && d.id === e.display.id;
      const local = { x: c.x - e.display.bounds.x, y: c.y - e.display.bounds.y };
      this.setOver(e, Boolean(onThis && hitTest(local, e.rects, 4)));
    }
  }

  destroy() {
    screen.removeListener('display-added', this.onDisplays);
    screen.removeListener('display-removed', this.onDisplays);
    screen.removeListener('display-metrics-changed', this.onDisplays);
    for (const t of [this.followTimer, this.hoverTimer]) if (t) clearInterval(t);
    if (this.hideTimer) clearTimeout(this.hideTimer);
    if (this.captionTimer) clearTimeout(this.captionTimer);
    for (const e of this.wins.values()) if (!e.win.isDestroyed()) e.win.destroy();
    this.wins.clear();
  }
}
