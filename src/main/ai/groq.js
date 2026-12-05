// Groq: free tier, very fast inference. Whisper for speech-to-text, open LLMs for answers.
// Model names are discovered from the key's model list, so retirements don't break Diwa.
const BASE = 'https://api.groq.com/openai/v1';
const CACHE_MS = 30 * 60 * 1000;
let cache = { key: '', at: 0, ids: null };

const PREFER = {
    chat: ['openai/gpt-oss-120b', 'qwen/qwen3.6-27b', 'llama-3.3-70b-versatile', 'openai/gpt-oss-20b', 'llama-3.1-8b-instant'],
    stt: ['whisper-large-v3-turbo', 'whisper-large-v3'],
    vision: ['meta-llama/llama-4-scout-17b-16e-instruct', 'meta-llama/llama-4-maverick-17b-128e-instruct', 'qwen/qwen3.6-27b'],
};

class GroqError extends Error {
    constructor(status, body, retryAfter) {
        let msg = body;
        try {
            msg = JSON.parse(body).error?.message || body;
        } catch {
            /* plain text */
        }
        super(`Groq ${status}: ${String(msg).slice(0, 300)}`);
        this.status = status;
        // Prefer the precise "try again in 7.935s" from the body; fall back to the Retry-After header.
        const m = String(msg).match(/try again in (?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/i);
        const fromBody = m ? ((Number(m[1] || 0) * 60 + Number(m[2] || 0)) * 60 + Number(m[3] || 0)) * 1000 : 0;
        this.retryAfterMs = Math.round(fromBody || (retryAfter ? Number(retryAfter) * 1000 : 0));
    }
}

async function request(key, path, init) {
    const res = await fetch(BASE + path, { ...init, headers: { Authorization: `Bearer ${key}`, ...(init?.headers || {}) } });
    if (!res.ok) throw new GroqError(res.status, await res.text(), res.headers.get('retry-after'));
    return res;
}

async function listModels(key, { refresh = false } = {}) {
    if (!refresh && cache.ids && cache.key === key && Date.now() - cache.at < CACHE_MS) return cache.ids;
    const json = await (await request(key, '/models')).json();
    const ids = (json.data || []).filter(m => m.active !== false).map(m => m.id);
    cache = { key, at: Date.now(), ids };
    return ids;
}

function pick(ids, kind, exclude = []) {
    const pool = ids.filter(id => !exclude.includes(id));
    const preferred = PREFER[kind].find(id => pool.includes(id));
    if (preferred) return preferred;
    if (kind === 'stt') return pool.find(id => /whisper/i.test(id)) || null;
    if (kind === 'vision') return pool.find(id => /vision|-vl\b|llama-4|scout|maverick/i.test(id)) || null;
    return pool.find(id => !/whisper|tts|guard|embed|playai|orpheus|compound|prompt-guard|vision/i.test(id)) || null;
}

async function transcribe(key, model, wav, language) {
    const form = new FormData();
    form.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
    form.append('model', model);
    form.append('response_format', 'json');
    form.append('temperature', '0');
    if (language) form.append('language', language);
    const json = await (await request(key, '/audio/transcriptions', { method: 'POST', body: form })).json();
    return String(json.text || '').trim();
}

// Keep reasoning models from "thinking out loud" so the first words arrive fast.
function reasoningOptions(model) {
    if (/gpt-oss/.test(model)) return { include_reasoning: false, reasoning_effort: 'low' };
    if (/qwen3/.test(model)) return { reasoning_format: 'hidden', reasoning_effort: 'none' };
    return {};
}

const stripThink = t => t.replace(/<think>[\s\S]*?(<\/think>|$)/gi, '').trim();

/** Streams a chat completion; calls onText(fullTextSoFar). Returns the final text. */
async function streamChat(key, model, messages, onText, { maxTokens = 700, temperature = 0.5 } = {}) {
    const res = await request(key, '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages, stream: true, temperature, max_completion_tokens: maxTokens, ...reasoningOptions(model) }),
    });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let full = '';
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (data === '[DONE]') continue;
            try {
                const token = JSON.parse(data).choices?.[0]?.delta?.content || '';
                if (token) {
                    full += token;
                    const shown = stripThink(full);
                    if (shown) onText(shown);
                }
            } catch {
                /* partial line */
            }
        }
    }
    return stripThink(full);
}

// Whisper invents these on silence/noise; never treat them as speech.
const HALLUCINATIONS = /^(thank you\.?|thanks( for watching)?[.!]?|you\.?|bye\.?|okay\.?|so\.?|uh+\.?|um+\.?|\.+|subtitles by.*|\[.*\]|\(.*\))$/i;
function isNoise(text) {
    const t = text.trim();
    return !t || t.length < 2 || HALLUCINATIONS.test(t);
}

// Is this worth an answer, or just conversation to keep as context?
const QUESTION_START = /^(what|why|how|when|where|who|whom|which|whose|can|could|would|should|will|do|does|did|is|are|was|were|have|has|tell me|explain|describe|walk me|give me|share|talk about|define|compare|name|list)\b/i;
function looksLikeQuestion(text) {
    const t = text.trim();
    return /\?\s*$/.test(t) || QUESTION_START.test(t) || /\b(tell me|explain|walk me through|describe|what about|how about|can you|could you)\b/i.test(t) || t.split(/\s+/).length >= 14;
}

module.exports = { listModels, pick, transcribe, streamChat, isNoise, looksLikeQuestion, GroqError };
