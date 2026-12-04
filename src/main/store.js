// Diwa.ai persistent storage: settings, encrypted API keys, and session history.
// Everything lives under Electron's userData folder (e.g. %APPDATA%\Diwa.ai).
const { app, safeStorage } = require('electron');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const SETTINGS_VERSION = 3;

const DEFAULT_SETTINGS = {
    version: SETTINGS_VERSION,
    onboarded: false,
    // AI: 'groq' = free & fastest (Whisper + open LLMs); 'gemini' = Gemini Live.
    engine: 'groq',
    // 'auto' = best model this API key can use, discovered at runtime
    liveModel: 'auto',
    visionModel: 'auto',
    groqModel: 'auto',
    localBackup: true, // answer on this PC (Ollama) when Groq's free limits are hit
    localModel: 'auto',
    useGroqForAnswers: false,
    googleSearch: false,
    // Session
    profile: 'interview',
    language: 'en-US',
    customContext: '',
    audioMode: 'system', // 'system' | 'mic' | 'both'
    imageQuality: 'medium', // 'low' | 'medium' | 'high'
    // Window
    contentProtection: true,
    opacity: 0.85,
    fontSize: 15,
};

const SECRET_KEYS = ['geminiApiKey', 'groqApiKey'];

function dir() {
    return app.getPath('userData');
}
function file(name) {
    return path.join(dir(), name);
}
function historyDir() {
    const d = path.join(dir(), 'history');
    fs.mkdirSync(d, { recursive: true });
    return d;
}

function readJson(p, fallback) {
    try {
        return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
        return fallback;
    }
}

function writeJson(p, data) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = p + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, p);
}

// ---------- settings ----------
// v1 saved hardcoded model names that Google has since retired for new keys.
const V1_MODEL_DEFAULTS = { liveModel: 'gemini-3.1-flash-live-preview', visionModel: 'gemini-2.5-flash' };

function getSettings() {
    const saved = readJson(file('settings.json'), {});
    const from = saved.version || 1;
    if (from < SETTINGS_VERSION) {
        if (from < 2) for (const [k, old] of Object.entries(V1_MODEL_DEFAULTS)) if (saved[k] === old) saved[k] = 'auto';
        if (from < 3 && saved.groqModel === 'openai/gpt-oss-120b') saved.groqModel = 'auto';
        saved.version = SETTINGS_VERSION;
        if (Object.keys(saved).length > 1) writeJson(file('settings.json'), { ...DEFAULT_SETTINGS, ...saved });
    }
    return { ...DEFAULT_SETTINGS, ...saved, version: SETTINGS_VERSION };
}

function updateSettings(patch) {
    if (!patch || typeof patch !== 'object') throw new Error('Invalid settings patch');
    const allowed = Object.keys(DEFAULT_SETTINGS);
    const next = getSettings();
    for (const [k, v] of Object.entries(patch)) {
        if (!allowed.includes(k) || k === 'version') continue;
        if (typeof v !== typeof DEFAULT_SETTINGS[k]) continue; // type-guard every field
        next[k] = v;
    }
    writeJson(file('settings.json'), next);
    return next;
}

// ---------- secrets (encrypted with Windows DPAPI / OS keychain via safeStorage) ----------
// Decrypted once at startup by loadSecrets(); kept in memory so reads stay synchronous.
const secretCache = new Map();

function readSecrets() {
    return readJson(file('secrets.json'), {});
}

// Windows: encrypt with DPAPI (bound to this Windows user) and write to disk at once.
// Electron's safeStorage keeps its master key in "Local State", which Chromium writes lazily:
// stopping the app with Ctrl+C right after saving lost that key, and with it every saved API key.
function dpapi(action, base64) {
    const script =
        'Add-Type -AssemblyName System.Security;' +
        '$d=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());' +
        `$r=[Security.Cryptography.ProtectedData]::${action}($d,$null,'CurrentUser');` +
        '[Console]::Out.Write([Convert]::ToBase64String($r))';
    return new Promise((resolve, reject) => {
        // The secret travels over stdin, never on a command line other processes can read.
        const child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 15000 }, (err, stdout) =>
            err ? reject(err) : resolve(stdout.trim())
        );
        child.stdin.end(base64);
    });
}

async function encryptEntry(v) {
    if (process.platform === 'win32') {
        return { enc: 'dpapi', value: await dpapi('Protect', Buffer.from(v, 'utf8').toString('base64')) };
    }
    if (await safeStorage.isAsyncEncryptionAvailable()) {
        return { enc: true, value: (await safeStorage.encryptStringAsync(v)).toString('base64') };
    }
    return { enc: false, value: v };
}

async function decryptEntry(entry) {
    if (!entry.enc) return { value: entry.value, migrate: process.platform === 'win32' };
    if (entry.enc === 'dpapi') return { value: Buffer.from(await dpapi('Unprotect', entry.value), 'base64').toString('utf8'), migrate: false };
    const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(Buffer.from(entry.value, 'base64'));
    return { value: result, migrate: shouldReEncrypt || process.platform === 'win32' }; // move old keys to DPAPI
}

async function loadSecrets() {
    const secrets = readSecrets();
    await Promise.all(
        SECRET_KEYS.map(async name => {
            const entry = secrets[name];
            if (!entry) return;
            try {
                const { value, migrate } = await decryptEntry(entry);
                if (!value) return;
                secretCache.set(name, value);
                if (migrate) await setSecret(name, value);
            } catch {
                /* unreadable (different user/machine, or lost key): treat as unset */
            }
        })
    );
}

function getSecret(name) {
    return SECRET_KEYS.includes(name) ? secretCache.get(name) || '' : '';
}

async function setSecret(name, value) {
    if (!SECRET_KEYS.includes(name)) throw new Error('Unknown secret');
    const secrets = readSecrets();
    const v = String(value || '').trim();
    if (!v) {
        delete secrets[name];
        secretCache.delete(name);
    } else {
        secrets[name] = await encryptEntry(v);
        secretCache.set(name, v);
    }
    writeJson(file('secrets.json'), secrets);
}

function secretStatus() {
    return Object.fromEntries(SECRET_KEYS.map(k => [k, Boolean(getSecret(k))]));
}

// ---------- history ----------
const SAFE_ID = /^[0-9a-z-]{6,64}$/i;

function saveSession(session) {
    if (!session || !SAFE_ID.test(session.id)) return;
    writeJson(path.join(historyDir(), `${session.id}.json`), session);
}

function listSessions() {
    const d = historyDir();
    return fs
        .readdirSync(d)
        .filter(f => f.endsWith('.json'))
        .map(f => readJson(path.join(d, f), null))
        .filter(Boolean)
        .map(s => ({
            id: s.id,
            startedAt: s.startedAt,
            profile: s.profile,
            turns: (s.turns || []).length,
            preview: (s.turns || [])[0]?.question?.slice(0, 120) || '',
        }))
        .sort((a, b) => b.startedAt - a.startedAt);
}

function getSession(id) {
    if (!SAFE_ID.test(id)) return null;
    return readJson(path.join(historyDir(), `${id}.json`), null);
}

function deleteSession(id) {
    if (!SAFE_ID.test(id)) return;
    fs.rmSync(path.join(historyDir(), `${id}.json`), { force: true });
}

function clearHistory() {
    fs.rmSync(historyDir(), { recursive: true, force: true });
}

module.exports = {
    DEFAULT_SETTINGS,
    getSettings,
    updateSettings,
    loadSecrets,
    getSecret,
    setSecret,
    secretStatus,
    saveSession,
    listSessions,
    getSession,
    deleteSession,
    clearHistory,
};
