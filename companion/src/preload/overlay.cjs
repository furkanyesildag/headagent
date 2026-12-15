// Overlay preload: messages in (where the companion is, its phase, confirm pills), and the few
// things the overlay may say back (ready, the pills' rectangles, hover, a confirm answer).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('overlay', {
  onMessage: (cb) => {
    const fn = (_e, msg) => cb(msg);
    ipcRenderer.on('overlay', fn);
    return () => ipcRenderer.removeListener('overlay', fn);
  },
  ready: () => ipcRenderer.invoke('overlay:ready'),
  reportRects: (rects) => ipcRenderer.invoke('overlay:rects', { rects }),
  hover: (over) => ipcRenderer.invoke('overlay:hover', { over: over === true }),
  answerConfirm: (id, allow) => ipcRenderer.invoke('confirm:answer', { id, allow: allow === true }),
});
