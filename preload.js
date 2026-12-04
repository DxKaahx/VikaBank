const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
    loadSettings: () => ipcRenderer.invoke('settings:load'),
    patchSettings: (patch) => ipcRenderer.invoke('settings:patch', patch),
    createRoom: (name) => ipcRenderer.invoke('room:create', { name }),
    joinRoom: (name, code) => ipcRenderer.invoke('room:join', { name, code }),
    leaveRoom: () => ipcRenderer.invoke('room:leave'),
    startSync: () => ipcRenderer.invoke('sync:start'),
    action: (type, payload) => ipcRenderer.invoke('action', { type, payload }),
    minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
    closeWindow: () => ipcRenderer.invoke('window:close'),
    getVersion: () => ipcRenderer.invoke('app:version'),
    getUpdateStatus: () => ipcRenderer.invoke('update:status'),
    checkForUpdates: () => ipcRenderer.invoke('update:check'),
    installUpdate: () => ipcRenderer.invoke('update:install'),
    onUpdateStatus: (callback) => ipcRenderer.on('update:changed', (_, status) => callback(status)),
    onUpdate: (callback) => ipcRenderer.on('sync:update', (_, data) => callback(data)),
    onError: (callback) => ipcRenderer.on('sync:error', (_, message) => callback(message))
});