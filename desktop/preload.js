const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('vireliaDesktop', {
  getConfig: () => ipcRenderer.invoke('virelia:get-config'),
  connect: (url) => ipcRenderer.invoke('virelia:connect', url),
});
