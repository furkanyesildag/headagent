// For the video only: gives the companion's real overlay page (in an iframe) the same small API
// the app's preload does, fed by messages from the page around it instead of the main process.
const { contextBridge } = require('electron');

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
