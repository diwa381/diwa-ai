// Diwa.ai overlay window: frameless, transparent, always on top.
const { BrowserWindow, session, desktopCapturer, screen } = require('electron');
const path = require('node:path');
const store = require('./store');

function createOverlayWindow() {
    const settings = store.getSettings();
    const { workArea } = screen.getPrimaryDisplay();
    const width = Math.min(820, workArea.width - 40);
    const height = Math.min(640, workArea.height - 40);

    const win = new BrowserWindow({
        width,
        height,
        x: Math.round(workArea.x + (workArea.width - width) / 2),
        y: workArea.y + 24,
        minWidth: 520,
        minHeight: 300,
        frame: false,
        transparent: true,
        hasShadow: false,
        backgroundColor: '#00000000',
        alwaysOnTop: true,
        show: false,
        title: 'Diwa.ai',
        webPreferences: {
            preload: path.join(__dirname, '..', 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            backgroundThrottling: false,
            spellcheck: false,
        },
    });

    win.setAlwaysOnTop(true, 'screen-saver', 1);
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    applyContentProtection(win, settings.contentProtection);

    // Grant getDisplayMedia(): primary screen video + system audio loopback (Windows/Linux).
    session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
        desktopCapturer
            .getSources({ types: ['screen'] })
            .then(sources => {
                const primaryId = String(screen.getPrimaryDisplay().id);
                const source = sources.find(s => s.display_id === primaryId) || sources[0];
                callback(process.platform === 'darwin' ? { video: source } : { video: source, audio: 'loopback' });
            })
            .catch(() => callback({}));
    });

    // Only allow mic / display capture permissions; deny everything else.
    session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => {
        cb(['media', 'display-capture'].includes(permission));
    });

    // Block navigation away from the app and new windows.
    win.webContents.on('will-navigate', e => e.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

    win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
    win.once('ready-to-show', () => win.show());
    return win;
}

// Content protection keeps the overlay out of screenshots and screen recordings
// (WDA_EXCLUDEFROMCAPTURE on Windows). User-toggleable in Settings.
function applyContentProtection(win, enabled) {
    if (win && !win.isDestroyed()) win.setContentProtection(Boolean(enabled));
}

module.exports = { createOverlayWindow, applyContentProtection };
