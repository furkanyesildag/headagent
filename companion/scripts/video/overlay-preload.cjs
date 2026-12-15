// For the video only: gives the companion's real overlay page (in an iframe) the same small API
// the app's preload does, fed by messages from the page around it instead of the main process,
// and puts both pages on the video's virtual clock (vclock.cjs).
const { contextBridge } = require('electron');
const { install } = require('./vclock.cjs');

// The same moment in both pages: Tue 10:24, as on the made-up desktop's clock.
const ORIGIN = Date.UTC(2026, 0, 6, 10, 24);
contextBridge.executeInMainWorld({ func: install, args: [ORIGIN] });

if (location.protocol === 'app:') {
  const listeners = [];
  window.addEventListener('message', (e) => { for (const cb of listeners) cb(e.data); });
  contextBridge.exposeInMainWorld('overlay', {
    onMessage: (cb) => { listeners.push(cb); return () => {}; },
    ready: async () => ({ ok: true }),
    reportRects: async () => ({ ok: true }),
    hover: async () => ({ ok: true }),
    answerConfirm: async () => ({ ok: true }),
  });
}
