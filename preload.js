// preload.js
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  // 原有监听
  onMatchDataUpdate: (callback) =>
    ipcRenderer.on('matches-data-update', (_event, value) => callback(value)),

  onStatusUpdate: (callback) =>
    ipcRenderer.on('scraping-status-update', (_event, value) => callback(value)),

  requestInitialData: () => ipcRenderer.send('get-initial-data'),

  // ✅ 新增：发送收藏列表到主进程
  send: (channel, ...args) => {
    const allow = ['update-favorites'];
    if (allow.includes(channel)) ipcRenderer.send(channel, ...args);
  },
  onFavoriteDataUpdate: (callback) => ipcRenderer.on('favorite-matches-update', (_event, value) => callback(value))
});