// Onboarding preload: the setup steps' calls. Keys go one way (in), they are never read back.
const { contextBridge, ipcRenderer } = require('electron');

const call = (channel, arg) => ipcRenderer.invoke(channel, arg);

contextBridge.exposeInMainWorld('setup', {
  getView: () => call('view:get'),
  onView: (cb) => {
    const fn = (_e, v) => cb(v);
    ipcRenderer.on('view', fn);
    return () => ipcRenderer.removeListener('view', fn);
  },
  doctor: () => call('onb:doctor'),
  models: () => call('onb:models'),
  saveModel: (vendor, model, key) => call('onb:save-model', { vendor, model, key }),
  deleteKey: (vendor) => call('onb:delete-key', { vendor }),
  openPane: (pane) => call('onb:open-pane', { pane }),
  openKeyPage: (vendor) => call('onb:open-key-page', { vendor }),
  askMicrophone: () => call('onb:mic'),
  askAccessibility: () => call('onb:accessibility'),
  setSettings: (patch) => call('settings:set', patch),
  appSettings: () => call('app:settings'),
  setApp: (patch) => call('app:set', patch),
  retryServer: () => call('server:retry'),
  openLogs: () => call('app:open-logs'),
  dryRun: () => call('onb:dry-run'),
  stopAll: () => call('task:stop-all'),
  finish: () => call('onb:finish'),
});
