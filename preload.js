'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('carryover', {
  info: () => ipcRenderer.invoke('info'),
  scan: () => ipcRenderer.invoke('scan'),
  pick: (kind) => ipcRenderer.invoke('pick', kind),
  exportBundle: (opts) => ipcRenderer.invoke('export', opts),
  openBundle: (zip) => ipcRenderer.invoke('open-bundle', zip),
  restoreCode: () => ipcRenderer.invoke('restore-code'),
  readText: (rel) => ipcRenderer.invoke('read-text', rel),
  reveal: (rel) => ipcRenderer.invoke('reveal', rel),
  openPath: (rel) => ipcRenderer.invoke('open-path', rel),
  revealAbs: (p) => ipcRenderer.invoke('reveal-abs', p),
  openDir: (which) => ipcRenderer.invoke('open-dir', which),
  copy: (text) => ipcRenderer.invoke('copy', text),
  openUrl: (url) => ipcRenderer.invoke('open-url', url),
  openTerminal: () => ipcRenderer.invoke('open-terminal'),
  // claude.ai account windows
  accountOpen: (which, url) => ipcRenderer.invoke('account-open', which, url),
  accountOpenExportLink: (url) => ipcRenderer.invoke('account-open-export-link', url),
  accountOpenSigninLink: (which, url) => ipcRenderer.invoke('account-open-signin-link', which, url),
  accountStatus: (which) => ipcRenderer.invoke('account-status', which),
  accountSignOut: (which) => ipcRenderer.invoke('account-signout', which),
  accountSavePdf: () => ipcRenderer.invoke('account-save-pdf'),
  collected: () => ipcRenderer.invoke('collected'),
  addArtifactFolder: () => ipcRenderer.invoke('add-artifact-folder'),
  onProgress: (fn) => ipcRenderer.on('progress', (_e, p) => fn(p)),
  onAccount: (fn) => ipcRenderer.on('account', (_e, p) => fn(p)),
  onDownload: (fn) => ipcRenderer.on('download', (_e, p) => fn(p)),
  onSigninHelp: (fn) => ipcRenderer.on('signin-help', (_e, p) => fn(p)),
});
