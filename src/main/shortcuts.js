// Diwa.ai global shortcuts (work even when the overlay is not focused).
const { globalShortcut, screen } = require('electron');

const MOD = process.platform === 'darwin' ? 'Command' : 'Control';

const SHORTCUTS = [
    { id: 'toggleVisibility', keys: `${MOD}+\\`, label: 'Show / hide Diwa' },
    { id: 'clickThrough', keys: `${MOD}+M`, label: 'Toggle click-through' },
    { id: 'askScreen', keys: `${MOD}+Enter`, label: 'Start session / analyze screen' },
    { id: 'answerNow', keys: `${MOD}+Shift+Enter`, label: 'Answer what was just heard (Groq)' },
    { id: 'prevAnswer', keys: `${MOD}+[`, label: 'Previous answer' },
    { id: 'nextAnswer', keys: `${MOD}+]`, label: 'Next answer' },
    { id: 'scrollUp', keys: `${MOD}+Shift+Up`, label: 'Scroll answer up' },
    { id: 'scrollDown', keys: `${MOD}+Shift+Down`, label: 'Scroll answer down' },
    { id: 'moveUp', keys: `${MOD}+Up`, label: 'Move window up' },
    { id: 'moveDown', keys: `${MOD}+Down`, label: 'Move window down' },
    { id: 'moveLeft', keys: `${MOD}+Left`, label: 'Move window left' },
    { id: 'moveRight', keys: `${MOD}+Right`, label: 'Move window right' },
];

function registerShortcuts(win, sendToRenderer) {
    globalShortcut.unregisterAll();
    let clickThrough = false;
    const { workAreaSize } = screen.getPrimaryDisplay();
    const step = Math.floor(Math.min(workAreaSize.width, workAreaSize.height) * 0.08);

    const move = (dx, dy) => {
        if (win.isDestroyed() || !win.isVisible()) return;
        const [x, y] = win.getPosition();
        win.setPosition(x + dx, y + dy);
    };

    const actions = {
        toggleVisibility: () => (win.isVisible() ? win.hide() : win.showInactive()),
        clickThrough: () => {
            clickThrough = !clickThrough;
            win.setIgnoreMouseEvents(clickThrough, { forward: true });
            sendToRenderer({ type: 'click-through', enabled: clickThrough });
        },
        askScreen: () => sendToRenderer({ type: 'shortcut', action: 'askScreen' }),
        answerNow: () => sendToRenderer({ type: 'shortcut', action: 'answerNow' }),
        prevAnswer: () => sendToRenderer({ type: 'shortcut', action: 'prevAnswer' }),
        nextAnswer: () => sendToRenderer({ type: 'shortcut', action: 'nextAnswer' }),
        scrollUp: () => sendToRenderer({ type: 'shortcut', action: 'scrollUp' }),
        scrollDown: () => sendToRenderer({ type: 'shortcut', action: 'scrollDown' }),
        moveUp: () => move(0, -step),
        moveDown: () => move(0, step),
        moveLeft: () => move(-step, 0),
        moveRight: () => move(step, 0),
    };

    const failed = [];
    for (const s of SHORTCUTS) {
        try {
            if (!globalShortcut.register(s.keys, actions[s.id])) failed.push(s.keys);
        } catch {
            failed.push(s.keys);
        }
    }
    return failed;
}

function shortcutList() {
    return SHORTCUTS.map(({ keys, label }) => ({ keys: keys.replace('Control', 'Ctrl').replace('Command', 'Cmd'), label }));
}

module.exports = { registerShortcuts, shortcutList };
