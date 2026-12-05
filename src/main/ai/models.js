// Discovers which Gemini models this API key can use, and picks the best one for each job.
// Google retires model names for new keys over time, so Diwa never relies on a hardcoded name.
const { GoogleGenAI } = require('@google/genai');

const CACHE_MS = 30 * 60 * 1000;
let cache = { key: '', at: 0, models: null };

// Not suitable for chat/screen answers or live listening.
const EXCLUDE = /image|tts|embedding|aqa|robotics|computer-use|veo|imagen|lyria|learnlm|gemma/i;

async function listModels(apiKey, { refresh = false } = {}) {
    if (!refresh && cache.models && cache.key === apiKey && Date.now() - cache.at < CACHE_MS) return cache.models;
    const ai = new GoogleGenAI({ apiKey });
    const text = [];
    const live = [];
    const pager = await ai.models.list({ config: { pageSize: 200 } });
    for await (const m of pager) {
        const name = String(m.name || '').replace(/^models\//, '');
        if (!name.startsWith('gemini') || EXCLUDE.test(name)) continue;
        const actions = m.supportedActions || [];
        if (actions.includes('bidiGenerateContent')) live.push(name);
        else if (actions.includes('generateContent') && !/live|native-audio/i.test(name)) text.push(name);
    }
    cache = { key: apiKey, at: Date.now(), models: { text, live } };
    return cache.models;
}

// Higher is better: newest version first, then a speed tier suited to real-time answers.
function score(name, kind) {
    const v = Number((name.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
    let s = v * 100;
    if (/flash-lite/.test(name)) s += 10;
    else if (/flash/.test(name)) s += 20;
    else if (/pro/.test(name)) s += kind === 'text' ? 12 : 0;
    if (kind === 'live' && /live|native-audio/.test(name)) s += 5;
    if (/preview|exp/.test(name)) s -= 1; // prefer stable when versions tie
    if (/-\d{2}-\d{4}$|-\d{3}$/.test(name)) s -= 0.5; // prefer the alias over dated snapshots
    return s;
}

/** preferLite: screen reading wants speed, and Flash-Lite answers in ~3 s while Flash can take far longer. */
function pickBest(names, kind, exclude = [], { preferLite = false } = {}) {
    let pool = names.filter(n => !exclude.includes(n));
    if (preferLite) {
        const lite = pool.filter(n => /flash-lite/.test(n));
        if (lite.length) pool = lite;
    }
    // Flash / Flash-Lite are the families with free-tier quota; newer "pro" or other tiers are often
    // paid-only (free limit 0). Only consider other families if no Flash model is left.
    const flash = pool.filter(n => /flash/.test(n));
    if (flash.length) pool = flash;
    return pool.sort((a, b) => score(b, kind) - score(a, kind))[0] || null;
}

// Retired, unknown, or not usable by this key at all (a free-tier quota of 0 means "paid only").
function isModelUnavailable(err) {
    const msg = String(err?.message || err || '');
    return /NOT_FOUND|\b404\b|no longer available|is not found|not supported for|unsupported model|model .* (does not exist|not available)|limit: 0\b/i.test(msg);
}

// "Please retry in 12h29m49.1s" / "retry in 41.2s" / retryDelay "41s" -> milliseconds (0 if absent).
function retryAfterMs(err) {
    const msg = String(err?.message || err || '');
    const m = msg.match(/retry in ((?:\d+h)?(?:\d+m)?(?:[\d.]+s)?)/i) || msg.match(/retryDelay\W+([\d.]+s)/i);
    if (!m || !m[1]) return 0;
    const part = unit => Number((m[1].match(new RegExp(`([\\d.]+)${unit}`)) || [])[1] || 0);
    return Math.round((part('h') * 3600 + part('m') * 60 + part('s')) * 1000);
}

// Temporary capacity/rate problems (HTTP 503 / 429): worth retrying or trying another model.
function isModelBusy(err) {
    const msg = String(err?.message || err || '');
    return /\b(503|429|1013)\b|UNAVAILABLE|RESOURCE_EXHAUSTED|overloaded|high demand|try again later|rate.?limit|too many requests/i.test(msg);
}

// Newer Gemini Flash models "think" before answering by default, which made screen answers take
// 40-60 s. Ask for the minimum: thinkingLevel on Gemini 3+, a zero budget on 2.x.
// step: 0 = fastest setting, 1 = next one if the model rejects it, 2 = none. Never full default thinking first.
function fastThinking(model, step = 0) {
    const v = Number((String(model).match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
    if (!v) return undefined;
    if (v >= 3) return [{ thinkingLevel: 'MINIMAL' }, { thinkingLevel: 'LOW' }][step];
    return step === 0 ? { thinkingBudget: 0 } : undefined;
}

module.exports = { fastThinking, listModels, pickBest, isModelUnavailable, isModelBusy, retryAfterMs };
