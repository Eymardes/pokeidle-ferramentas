// Ponte segura entre a barra do topo (barra.html) e o processo principal.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('launcher', {
  enviar: (cmd) => ipcRenderer.send('barra', cmd),
  aoTesteNtfy: (fn) => ipcRenderer.on('teste-ntfy', (_e, ok) => fn(ok)),
  aoMudarEstado: (fn) => ipcRenderer.on('estado', (_e, estado) => fn(estado)),
});
