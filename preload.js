const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bdticketAPI', {
  getStatus: () => ipcRenderer.invoke('get-status'),
  signRequest: (data) => ipcRenderer.invoke('sign-request', data),
  sendSignedRequest: (data) => ipcRenderer.invoke('send-signed-request', data),
  getBdmsUrl: () => ipcRenderer.invoke('get-bdms-url'),
  bdmsSign: (data) => ipcRenderer.invoke('bdms-sign', data),
  onTriggerFetch: (callback) => ipcRenderer.on('trigger-fetch', (event, data) => callback(data)),
});
