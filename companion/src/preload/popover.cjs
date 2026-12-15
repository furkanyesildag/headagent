// Popover preload: the only bridge between the popover page and the main process. No token, no
// Node, no raw ipcRenderer: a fixed set of calls, each one a named IPC channel that main checks.
const { contextBridge, ipcRenderer } = require('electron');

const call = (channel, arg) => ipcRenderer.invoke(channel, arg);
const listen = (channel, cb) => {
  const fn = (_e, data) => cb(data);
  ipcRenderer.on(channel, fn);
  return () => ipcRenderer.removeListener(channel, fn);
};

contextBridge.exposeInMainWorld('headagent', {
  getView: () => call('view:get'),
  onView: (cb) => listen('view', cb),
  onFocusAsk: (cb) => listen('focus-ask', () => cb()),
  startTask: (text, input, targetApp) => call('task:start', { text, input, targetApp }),
  stop: (taskId) => call('task:stop', { taskId }),
  stopAll: () => call('task:stop-all'),
  resume: () => call('task:resume'),
  answerConfirm: (id, allow) => call('confirm:answer', { id, allow: allow === true }),
  setSettings: (patch) => call('settings:set', patch),
  retryServer: () => call('server:retry'),
  openSetup: () => call('app:open-setup'),
  openLogs: () => call('app:open-logs'),
  hide: () => call('app:hide'),
  quit: () => call('app:quit'),
  talk: () => call('ptt:toggle'),
  // The recorder for push to talk lives in this page.
  recorder: {
    onCommand: (cb) => listen('recorder', (m) => cb(m && m.cmd)),
    sendAudio: (bytes, mime) => call('recorder:audio', { bytes, mime }),
    reportError: (error) => call('recorder:error', { error: String(error || '') }),
  },
});
