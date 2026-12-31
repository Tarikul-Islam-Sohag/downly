'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('novadm', {
  initState: () => ipcRenderer.invoke('app:init-state'),
  probeUrl: (url, headers) => ipcRenderer.invoke('engine:probe-url', { url, headers }),
  addDownload: (payload) => ipcRenderer.invoke('engine:add-download', payload),
  addBatch: (payload) => ipcRenderer.invoke('engine:add-batch', payload),
  pause: (id) => ipcRenderer.invoke('engine:pause', id),
  resume: (id) => ipcRenderer.invoke('engine:resume', id),
  pauseAll: () => ipcRenderer.invoke('engine:pause-all'),
  resumeAll: () => ipcRenderer.invoke('engine:resume-all'),
  remove: (id, deleteFile) => ipcRenderer.invoke('engine:remove', { id, deleteFile }),
  clearCompleted: () => ipcRenderer.invoke('engine:clear-completed'),
  verifyChecksum: (id) => ipcRenderer.invoke('engine:verify-checksum', id),
  grabLinks: (url, headers) => ipcRenderer.invoke('engine:grab-links', { url, headers }),
  expandWildcard: (pattern) => ipcRenderer.invoke('engine:expand-wildcard', pattern),
  probeVideo: (url) => ipcRenderer.invoke('engine:probe-video', url),
  installYtDlp: () => ipcRenderer.invoke('engine:install-ytdlp'),
  updateSettings: (patch) => ipcRenderer.invoke('engine:update-settings', patch),
  startQueue: () => ipcRenderer.invoke('engine:start-queue'),
  stopQueue: () => ipcRenderer.invoke('engine:stop-queue'),
  getBridgeStatus: () => ipcRenderer.invoke('bridge:get-status'),
  chooseFolder: (defaultPath) => ipcRenderer.invoke('shell:choose-folder', defaultPath),
  openFile: (filePath) => ipcRenderer.invoke('shell:open-file', filePath),
  showInFolder: (filePath) => ipcRenderer.invoke('shell:show-in-folder', filePath),
  openExtensionFolder: () => ipcRenderer.invoke('shell:open-extension-folder'),
  exportExtension: () => ipcRenderer.invoke('shell:export-extension'),
  openPopupForDownload: (id) => ipcRenderer.invoke('popup:open-for-download', id),
  copyText: (text) => ipcRenderer.invoke('shell:copy-text', text),
  quitApp: () => ipcRenderer.invoke('app:quit'),

  on: (channel, callback) => {
    const allowed = [
      'engine:download-added',
      'engine:download-updated',
      'engine:download-removed',
      'engine:downloads-cleared',
      'engine:settings-updated',
      'engine:ytdlp-progress',
      'bridge:status',
      'bridge:catch-download',
      'bridge:catch-batch',
      'bridge:media-detected',
      'ui:open-add-modal',
      'ui:open-extension-modal'
    ];
    if (!allowed.includes(channel)) return () => {};
    const handler = (_event, data) => callback(data);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  }
});
