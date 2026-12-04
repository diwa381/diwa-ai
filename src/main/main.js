// Diwa.ai main process entry.
const { app, ipcMain, globalShortcut, shell } = require('electron');
const store = require('./store');
const { createOverlayWindow, applyContentProtection } = require('./window');
const { registerShortcuts, shortcutList } = require('./shortcuts');
const { DiwaEngine } = require('./ai/engine');
const { profileList } = require('./ai/prompts');

app.setName('Diwa.ai');
if (!app.requestSingleInstanceLock()) app.quit();

let win = null;
const send = event => {
    if (win && !win.isDestroyed()) win.webContents.send('diwa:event', event);
};
const engine = new DiwaEngine(send);

// Only accept IPC from our own window.
function trusted(event) {
    return win && !win.isDestroyed() && event.sender === win.webContents;
}
function handle(channel, fn) {
    ipcMain.handle(channel, async (event, ...args) => {
        if (!trusted(event)) throw new Error('Untrusted sender');
        try {
            return { ok: true, data: await fn(...args) };
        } catch (err) {
            return { ok: false, error: err?.message || String(err) };
        }
    });
}

function setupIpc() {
    // settings & keys
    handle('settings:get', () => ({ settings: store.getSettings(), keys: store.secretStatus(), profiles: profileList(), shortcuts: shortcutList() }));
    handle('settings:update', patch => {
        const next = store.updateSettings(patch);
        applyContentProtection(win, next.contentProtection);
        return next;
    });
    handle('keys:set', async (name, value) => {
        await store.setSecret(name, value);
        return store.secretStatus();
    });
    handle('models:list', () => engine.availableModels());
    handle('local:status', () => engine.localStatus());

    // session
    handle('session:start', opts => engine.start(opts || {}));
    handle('session:stop', () => engine.stop());
    handle('session:answer-now', () => engine.answerNow());
    handle('session:text', text => engine.sendText(text));
    handle('session:screen', (jpegBase64, prompt) => engine.analyzeScreen(jpegBase64, prompt));
    ipcMain.on('session:audio', (event, base64, who) => {
        if (trusted(event)) engine.sendAudio(base64, who === 'me' ? 'me' : 'them');
    });

    // history
    handle('history:list', () => store.listSessions());
    handle('history:get', id => store.getSession(String(id)));
    handle('history:delete', id => store.deleteSession(String(id)));
    handle('history:clear', () => store.clearHistory());

    // window
    handle('window:hide', () => win.hide());
    handle('window:quit', () => app.quit());
    handle('window:open-external', url => {
        const u = new URL(String(url));
        if (u.protocol !== 'https:') throw new Error('Only https links');
        return shell.openExternal(u.toString());
    });
}

app.whenReady().then(async () => {
    await store.loadSecrets();
    setupIpc();
    win = createOverlayWindow();
    win.webContents.once('did-finish-load', () => {
        const failed = registerShortcuts(win, send);
        if (failed.length) send({ type: 'error', message: `Shortcut(s) already in use: ${failed.join(', ')}` });
    });
});

app.on('second-instance', () => {
    if (win) win.show();
});

app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    require('./ai/local').stopWhisper();
    engine.stop().catch(() => {});
});

app.on('window-all-closed', () => app.quit());
