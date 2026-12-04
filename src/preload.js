// Diwa.ai preload: the only bridge between the sandboxed UI and the main process.
const { contextBridge, ipcRenderer } = require('electron');

const invoke = async (channel, ...args) => {
    const res = await ipcRenderer.invoke(channel, ...args);
    if (!res.ok) throw new Error(res.error);
    return res.data;
};

contextBridge.exposeInMainWorld('diwa', {
    platform: process.platform,
    settings: {
        get: () => invoke('settings:get'),
        update: patch => invoke('settings:update', patch),
        setKey: (name, value) => invoke('keys:set', name, value),
        models: () => invoke('models:list'),
        localStatus: () => invoke('local:status'),
    },
    session: {
        start: opts => invoke('session:start', opts),
        stop: () => invoke('session:stop'),
        answerNow: () => invoke('session:answer-now'),
        text: text => invoke('session:text', text),
        screen: (jpegBase64, prompt) => invoke('session:screen', jpegBase64, prompt),
        audio: (base64, who) => ipcRenderer.send('session:audio', base64, who === 'me' ? 'me' : 'them'),
    },
    history: {
        list: () => invoke('history:list'),
        get: id => invoke('history:get', id),
        remove: id => invoke('history:delete', id),
        clear: () => invoke('history:clear'),
    },
    window: {
        hide: () => invoke('window:hide'),
        quit: () => invoke('window:quit'),
        openExternal: url => invoke('window:open-external', url),
    },
    onEvent: cb => {
        const listener = (_e, event) => cb(event);
        ipcRenderer.on('diwa:event', listener);
        return () => ipcRenderer.removeListener('diwa:event', listener);
    },
});
