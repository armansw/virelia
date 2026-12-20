const { contextBridge, ipcRenderer } = require('electron');

// The bridge exists only on the bundled server picker (a file:// page). A
// remote Virelia server, or any page it navigates to, never sees it; the main
// process also checks the sender of every call.
if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('vireliaDesktop', {
    getConfig: () => ipcRenderer.invoke('virelia:get-config'),
    connect: (url) => ipcRenderer.invoke('virelia:connect', url),
  });
}
