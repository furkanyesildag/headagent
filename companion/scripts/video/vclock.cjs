// For the video only: a virtual clock, installed in each page's main world before the page's own
// scripts run (the desktop page and the companion's real overlay page). Time stands still until
// the renderer calls __vclock.advance(ms): timers fire in order, animation frames run once, and every
// CSS animation and transition is set to exactly where it should be. So each video frame shows the
// page at an exact moment, however long the machine takes to paint it, and a slow or busy machine
// makes the same video as a fast one.

function install(origin) {
  const realRAF = window.requestAnimationFrame.bind(window);
  let now = 0;
  let seq = 1;
  const timers = new Map();
  const frames = new Map();
  const started = new WeakMap(); // animation → virtual time it started at

  performance.now = () => now;
  Date.now = () => origin + now;
  window.setTimeout = (fn, ms = 0, ...args) => { const id = seq++; timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn, args }); return id; };
  window.setInterval = (fn, ms = 0, ...args) => { const id = seq++; const every = Math.max(1, Number(ms) || 0); timers.set(id, { at: now + every, every, fn, args }); return id; };
  window.clearTimeout = (id) => { timers.delete(id); };
  window.clearInterval = (id) => { timers.delete(id); };
  window.requestAnimationFrame = (cb) => { const id = seq++; frames.set(id, cb); return id; };
  window.cancelAnimationFrame = (id) => { frames.delete(id); };

  // Let promise chains that a timer resolved run (an `await sleep()` loop, say) before time moves on.
  const channel = new MessageChannel();
  const settle = () => new Promise((ok) => { channel.port1.onmessage = () => ok(); channel.port2.postMessage(0); });

  // Take every running animation off the page's own clock and onto ours.
  function adopt() {
    for (const a of document.getAnimations()) {
      if (started.has(a)) continue;
      started.set(a, now - (Number(a.currentTime) || 0));
      a.pause();
    }
  }
  function step() {
    adopt();
    for (const a of document.getAnimations()) {
      const t = now - started.get(a);
      const end = a.effect?.getComputedTiming().endTime;
      if (Number.isFinite(end) && t >= end) a.finish();
      else a.currentTime = t;
    }
  }

  const run = (fn, args) => { try { if (typeof fn === 'function') fn(...args); } catch (e) { console.error(e); } };

  window.__vclock = {
    now: () => now,
    async advance(ms) {
      const end = now + ms;
      adopt();
      for (;;) {
        let next = null;
        for (const [id, t] of timers) if (t.at <= end && (!next || t.at < next.t.at)) next = { id, t };
        if (!next) break;
        now = Math.max(now, next.t.at);
        if (next.t.every) next.t.at += next.t.every; else timers.delete(next.id);
        run(next.t.fn, next.t.args);
        await settle();
        adopt(); // a timer may have started a transition: it starts now, not at the frame's end
      }
      now = end;
      const due = [...frames.values()];
      frames.clear();
      for (const cb of due) run(cb, [now]);
      await settle();
      step();
      // Two real frames, so what was just set has been painted before the frame is taken.
      await new Promise((ok) => realRAF(() => realRAF(ok)));
      return now;
    },
  };
}

module.exports = { install };
