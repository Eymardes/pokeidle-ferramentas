const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('coletor', {
  enviar: (cmd) => ipcRenderer.send('painel', cmd),
  dados: () => ipcRenderer.invoke('dados'),
  consultar: (q) => ipcRenderer.invoke('consultar', q),
  aoEvento: (fn) => ipcRenderer.on('evento', (_e, ev) => fn(ev)),
});
