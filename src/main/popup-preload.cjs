'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('downlyPopup', {
  getInitialDownload: (id) => ipcRenderer.invoke('popup:get-download', id),
  pause: (id) => ipcRenderer.invoke('engine:pause', id),
  resume: (id) => ipcRenderer.invoke('engine:resume', id),
  cancel: (id) => ipcRenderer.invoke('engine:remove', { id, deleteFile: true }),
  openFile: (filePath) => ipcRenderer.invoke('shell:open-file', filePath),
  showInFolder: (filePath) => ipcRenderer.invoke('shell:show-in-folder', filePath),
  setAlwaysOnTop: (flag) => ipcRenderer.invoke('popup:set-pin', Boolean(flag)),
  setHeight: (height) => ipcRenderer.invoke('popup:set-height', Number(height)),
  minimize: () => ipcRenderer.invoke('popup:minimize'),
  close: () => ipcRenderer.invoke('popup:close'),
  updateAutoClose: (enabled) => ipcRenderer.invoke('engine:update-settings', { autoClosePopup: Boolean(enabled) }),
  onDownloadUpdated: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('popup:download-updated', handler);
    return () => ipcRenderer.removeListener('popup:download-updated', handler);
  },
  onSwitchDownload: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('popup:switch-download', handler);
    return () => ipcRenderer.removeListener('popup:switch-download', handler);
  }
});
