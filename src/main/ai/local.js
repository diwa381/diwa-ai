// Local, offline backup: Ollama for answers, whisper.cpp server for speech-to-text.
// Used when Groq's free limits are hit, so Diwa never stops answering. Everything stays on this PC.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const OLLAMA = process.env.DIWA_OLLAMA_URL || 'http://127.0.0.1:11434';
const WHISPER_PORT = 8178;
const LOCAL_CTX = 8192; // context window for the local model (fits a 4 GB GPU with a 4B model)

// Small models that fit a 4 GB GPU well, best first. Anything else installed is used as a last resort.
// "Instruct" models answer directly. Plain qwen3 tags may be thinking-only builds that reason for
// ~10 s before every answer, so they come last.
const PREFER = [/qwen3.*instruct/i, /gemma3.*:4b/i, /llama3\.2.*:3b/i, /phi4-mini/i, /qwen3\.5.*:4b/i, /qwen3.*:4b/i, /qwen3.*:1\.7b/i];
const NOT_CHAT = /embed|bge|nomic|minilm|whisper|vision|-vl\b|llava/i;

async function ollamaModels() {
    try {
        const res = await fetch(`${OLLAMA}/api/tags`, { signal: AbortSignal.timeout(1500) });
        if (!res.ok) return null;
        return ((await res.json()).models || []).map(m => m.name);
    } catch {
        return null; // Ollama not installed or not running
    }
}

function pickChatModel(names, preferred = 'auto') {
    if (!names || !names.length) return null;
    if (preferred && preferred !== 'auto' && names.includes(preferred)) return preferred;
    for (const re of PREFER) {
        const hit = names.find(n => re.test(n));
        if (hit) return hit;
    }
    return names.find(n => !NOT_CHAT.test(n)) || null;
}

/** Load the model into memory ahead of time so the first fallback answer is instant. */
async function warmUp(model) {
    try {
        await fetch(`${OLLAMA}/api/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // Same num_ctx as streamChat, or Ollama reloads the model on the first real question.
            body: JSON.stringify({ model, prompt: '', keep_alive: '30m', options: { num_ctx: LOCAL_CTX } }),
        });
    } catch {
        /* best effort */
    }
}

/** Streams an Ollama chat; calls onText(fullTextSoFar); returns the final text. */
async function streamChat(model, messages, onText, { maxTokens = 700, temperature = 0.5 } = {}) {
    let msgs = messages.map(m => ({ role: m.role, content: typeof m.content === 'string' ? m.content : m.content.map(p => p.text || '').join('\n') }));
    // Qwen3 ignores Ollama's think:false on some builds and reasons in plain text; its own switch is "/no_think".
    if (/qwen3/i.test(model) && !/instruct/i.test(model)) msgs =msgs.map((m, i) => (i === msgs.length - 1 && m.role === 'user' ? { ...m, content: `${m.content} /no_think` } : m));
    const res = await fetch(`${OLLAMA}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model,
            messages: msgs,
            stream: true,
            think: false, // no hidden reasoning: first words arrive fast
            keep_alive: '30m',
            options: { temperature, num_predict: maxTokens, num_ctx: LOCAL_CTX },
        }),
    });
    if (!res.ok) throw new Error(`Local model error ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let full = '';
    // Thinking-only models may stream their reasoning as plain text ending in a lone "</think>".
    // Hold output for those until the answer starts, so reasoning is never shown.
    const thinkingOnly = /qwen3/i.test(model) && !/instruct/i.test(model);
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            try {
                const msg = JSON.parse(line);
                if (msg.error) throw new Error(`Local model: ${msg.error}`);
                const token = msg.message?.content || '';
                if (token) {
                    full += token;
                    if (thinkingOnly && !full.includes('</think>')) continue;
                    const shown = cleanAnswer(full);
                    if (shown) onText(shown);
                }
            } catch (err) {
                if (/Local model/.test(err.message)) throw err;
            }
        }
    }
    return cleanAnswer(full);
}

function cleanAnswer(text) {
    let t = text.replace(/<think>[\s\S]*?(<\/think>|$)/gi, '');
    const close = t.lastIndexOf('</think>'); // reasoning without an opening tag
    if (close >= 0) t = t.slice(close + '</think>'.length);
    return t.trim();
}

// ---------------------------------------------------------------- local speech-to-text (whisper.cpp)
let whisperProc = null;
let whisperReady = null;

/** Finds whisper-server.exe + a ggml model under <userData>/whisper. */
function whisperFiles(baseDir) {
    const dir = path.join(baseDir, 'whisper');
    if (!fs.existsSync(dir)) return null;
    const files = fs.readdirSync(dir, { recursive: true }).map(f => path.join(dir, String(f)));
    const server = files.find(f => /whisper-server(\.exe)?$/i.test(f));
    const model = files.filter(f => /ggml-.*\.bin$/i.test(f)).sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)[0];
    return server && model ? { server, model } : null;
}

async function ensureWhisper(baseDir) {
    if (whisperReady) return whisperReady;
    const files = whisperFiles(baseDir);
    if (!files) return null;
    whisperReady = new Promise((resolve, reject) => {
        // CPU threads only: the GPU stays free for the local answer model.
        whisperProc = spawn(files.server, ['-m', files.model, '--host', '127.0.0.1', '--port', String(WHISPER_PORT), '-t', '6'], {
            cwd: path.dirname(files.server),
            windowsHide: true,
            stdio: 'ignore',
        });
        whisperProc.once('error', err => {
            whisperReady = null;
            reject(err);
        });
        whisperProc.once('exit', () => {
            whisperProc = null;
            whisperReady = null;
        });
        const started = Date.now();
        const poll = async () => {
            try {
                await fetch(`http://127.0.0.1:${WHISPER_PORT}/`, { signal: AbortSignal.timeout(500) });
                resolve(true);
            } catch {
                if (Date.now() - started > 20000) reject(new Error('Local speech model did not start'));
                else setTimeout(poll, 300);
            }
        };
        poll();
    });
    return whisperReady;
}

async function transcribe(baseDir, wav, language) {
    if (!(await ensureWhisper(baseDir))) throw new Error('Local speech-to-text is not installed.');
    const form = new FormData();
    form.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
    form.append('response_format', 'json');
    form.append('temperature', '0');
    if (language) form.append('language', language);
    const res = await fetch(`http://127.0.0.1:${WHISPER_PORT}/inference`, { method: 'POST', body: form });
    if (!res.ok) throw new Error(`Local speech-to-text error ${res.status}`);
    return String((await res.json()).text || '').trim();
}

function stopWhisper() {
    if (whisperProc) whisperProc.kill();
    whisperProc = null;
    whisperReady = null;
}

module.exports = { ollamaModels, pickChatModel, warmUp, streamChat, whisperFiles, transcribe, stopWhisper };
