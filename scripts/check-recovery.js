// Simulates Google's "high demand" (503) and retired-model (404) errors against a fake Gemini client
// and checks that Diwa retries, falls back to another model, and reports clearly. No network calls.
const Module = require('node:module');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'diwa-check-'));
const setEngine = engine => fs.writeFileSync(path.join(tmp, 'settings.json'), JSON.stringify({ version: 3, engine }));
setEngine('gemini');
const BUSY = '{"error":{"code":503,"message":"This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.","status":"UNAVAILABLE"}}';
const GONE = '{"error":{"code":404,"message":"This model models/x is no longer available to new users.","status":"NOT_FOUND"}}';
let behaviour = {}; // model -> 'busy' | 'gone' | 'ok'
const calls = [];

class FakeGenAI {
    constructor() {
        this.models = {
            list: async () => (async function* () {
                for (const name of ['gemini-3.5-flash', 'gemini-3.5-flash-lite']) yield { name: `models/${name}`, supportedActions: ['generateContent'] };
                yield { name: 'models/gemini-3.1-flash-live-preview', supportedActions: ['bidiGenerateContent'] };
                yield { name: 'models/gemini-2.5-flash-native-audio-preview', supportedActions: ['bidiGenerateContent'] };
            })(),
            generateContentStream: async ({ model }) => {
                calls.push(model);
                const b = behaviour[model] || 'ok';
                if (b === 'busy') throw new Error(`got status: 503 Service Unavailable. ${BUSY}`);
                if (b === 'gone') throw new Error(`got status: 404 Not Found. ${GONE}`);
                return (async function* () {
                    yield { text: `answer from ${model}` };
                })();
            },
        };
        this.live = {
            connect: async ({ model }) => {
                calls.push(`live:${model}`);
                if (behaviour[model] === 'busy') throw new Error(`Live connection closed before setup completed (code 1013): ${BUSY}`);
                return { close() {}, sendRealtimeInput() {}, sendClientContent() {} };
            },
        };
    }
}

const realLoad = Module._load;
Module._load = (req, ...a) => {
    if (req === 'electron') return { app: { getPath: () => tmp }, safeStorage: {} };
    if (req === '@google/genai') return { GoogleGenAI: FakeGenAI, Modality: { AUDIO: 'AUDIO' } };
    return realLoad(req, ...a);
};
for (const k of Object.keys(require.cache)) if (k.includes(`${path.sep}src${path.sep}`)) delete require.cache[k];
const { DiwaEngine } = require('../src/main/ai/engine');
Module._load = realLoad;

function engine() {
    const events = [];
    const e = new DiwaEngine(ev => events.push(ev));
    e._geminiKey = () => 'fake-key';
    return { e, events };
}
const assert = (cond, msg) => {
    if (!cond) throw new Error(`recovery check failed: ${msg}`);
};

(async () => {
    // 1) Best model busy -> one same-model retry -> fallback to the next model succeeds.
    behaviour = { 'gemini-3.5-flash': 'busy' };
    calls.length = 0;
    let { e, events } = engine();
    await e.sendText('hello');
    const final = events.filter(x => x.type === 'answer' && x.done).pop();
    assert(final && final.text === 'answer from gemini-3.5-flash-lite', `fallback answer, got ${JSON.stringify(final)}`);
    assert(calls.join(',') === 'gemini-3.5-flash,gemini-3.5-flash,gemini-3.5-flash-lite', `call order ${calls}`);
    assert(events.some(x => x.type === 'notice' && /overloaded/.test(x.message)), 'user is told about the switch');
    assert(events.at(-1).type === 'status' && events.at(-1).state === 'idle', 'status restored after retry: ' + JSON.stringify(events.slice(-3)));
    // The busy model stays on cooldown, so the next question goes straight to the fallback.
    calls.length = 0;
    await e.sendText('again');
    assert(calls.join(',') === 'gemini-3.5-flash-lite', `cooldown respected, got ${calls}`);

    // 2) Retired model (404) -> dropped immediately, next model used without waiting.
    behaviour = { 'gemini-3.5-flash': 'gone' };
    calls.length = 0;
    ({ e, events } = engine());
    await e.sendText('hi');
    assert(calls.join(',') === 'gemini-3.5-flash,gemini-3.5-flash-lite', `404 fallback order ${calls}`);

    // 3) Everything busy -> gives up after a bounded number of attempts with a readable error.
    behaviour = { 'gemini-3.5-flash': 'busy', 'gemini-3.5-flash-lite': 'busy' };
    calls.length = 0;
    ({ e, events } = engine());
    let err = null;
    await e.sendText('hi').catch(x => (err = x));
    assert(err && /high demand/.test(err.message) && !err.message.includes('{'), `readable final error, got ${err && err.message}`);
    assert(calls.length === 5, `bounded attempts, got ${calls.length}`);

    // 4) Live session start: busy live model -> retry -> falls back to the other live model.
    behaviour = { 'gemini-3.1-flash-live-preview': 'busy' };
    calls.length = 0;
    ({ e, events } = engine());
    await e.start({});
    assert(calls.join(',') === 'live:gemini-3.1-flash-live-preview,live:gemini-3.1-flash-live-preview,live:gemini-2.5-flash-native-audio-preview', `live fallback order ${calls}`);
    const st = events.filter(x => x.type === 'status').pop();
    assert(st.state === 'live' && st.message.includes('gemini-2.5-flash-native-audio-preview'), `live status ${JSON.stringify(st)}`);
    await e.stop();

    console.log('recovery checks ok');

    // 5) Groq engine end to end with a fake Groq API: speech -> Whisper -> question check -> streamed answer.
    setEngine('groq');
    const store = require('../src/main/store');
    store.getSecret = name => (name === 'groqApiKey' ? 'gsk_fake' : '');
    let transcripts = [];
    const chats = [];
    global.fetch = async (url, init) => {
        const ok = body => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) });
        if (url.endsWith('/models')) return ok({ data: [{ id: 'whisper-large-v3-turbo' }, { id: 'openai/gpt-oss-120b' }, { id: 'llama-3.1-8b-instant' }] });
        if (url.endsWith('/audio/transcriptions')) {
            assert(init.body.get('model') === 'whisper-large-v3-turbo' && init.body.get('language') === 'en', 'whisper request fields');
            const wav = Buffer.from(await init.body.get('file').arrayBuffer());
            assert(wav.toString('ascii', 0, 4) === 'RIFF' && wav.readUInt32LE(24) === 16000, 'valid 16 kHz WAV');
            return ok({ text: transcripts.shift() });
        }
        if (url.endsWith('/chat/completions')) {
            const body = JSON.parse(init.body);
            chats.push(body);
            const enc = new TextEncoder();
            const NL = String.fromCharCode(10);
            const lines = ['data: {"choices":[{"delta":{"content":"**Token "}}]}' + NL, 'data: {"choices":[{"delta":{"content":"bucket.**"}}]}' + NL, 'data: [DONE]' + NL];
            let i = 0;
            return { ok: true, status: 200, headers: { get: () => null }, body: { getReader: () => ({ read: async () => (i < lines.length ? { done: false, value: enc.encode(lines[i++]) } : { done: true }) }) } };
        }
        throw new Error('unexpected fetch ' + url);
    };
    ({ e, events } = engine());
    await e.start({});
    assert(e.mode === 'groq', 'groq mode active');
    e.answerSettleMs = 60; // shorter than real (700 ms) to keep the test fast
    const chunk = amp => {
        const pcm = new Int16Array(1600);
        for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(Math.sin(i / 3) * amp * (0.7 + 0.3 * Math.sin(i / 50)));
        return Buffer.from(pcm.buffer).toString('base64');
    };
    const speak = async (ms, gapMs = 1000, who = 'them') => {
        for (let t = 0; t < 1000; t += 100) await e.sendAudio(chunk(30), who); // room noise (sets the floor)
        for (let t = 0; t < ms; t += 100) await e.sendAudio(chunk(9000), who); // voice
        for (let t = 0; t < gapMs; t += 100) await e.sendAudio(chunk(30), who); // pause ends the utterance
        await e.sttChain;
        await sleep(100); // past the answer settle delay
    };
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    transcripts = ['Thank you.']; // Whisper hallucination on noise: ignored
    await speak(800);
    transcripts = ['I worked at a fintech startup for three years.']; // statement: context only, no answer
    await speak(1500);
    assert(chats.length === 0, 'no answer for hallucination or plain statement');
    transcripts = ['How would you design a rate limiter?'];
    await speak(1500);
    await sleep(50);
    assert(chats.length === 1, 'question triggers exactly one answer, got ' + chats.length);
    assert(chats[0].model === 'openai/gpt-oss-120b' && chats[0].include_reasoning === false, 'fast chat model w/o reasoning output');
    assert(/fintech startup/.test(chats[0].messages[0].content), 'earlier statement passed as context');
    assert(chats[0].messages.at(-1).content === 'I worked at a fintech startup for three years. How would you design a rate limiter?', 'pending lines merged into the question');
    const ans = events.filter(x => x.type === 'answer' && x.done).pop();
    assert(ans && ans.text === 'Token bucket.', 'spoken answer has no Markdown: ' + JSON.stringify(ans));
    assert(/real person talking/.test(chats[0].messages[0].content) && !chats[0].messages[0].content.includes("Use Markdown"), 'heard question uses the spoken style');
    assert(chats[0].temperature === 0.8, 'spoken temperature');
    assert(events.some(x => x.type === 'speech' && x.active) && events.some(x => x.type === 'speech' && !x.active), 'speech indicator events');
    // YOUR OWN SPEECH (mic) never triggers or replaces an answer, even question-like words or pauses.
    chats.length = 0;
    transcripts = ['So what I did was, um, I used a token bucket.'];
    await speak(1500, 1000, 'me');
    transcripts = ['How would that scale? Well, I would shard it by user ID.'];
    await speak(1500, 1000, 'me'); // a pause mid-answer, then more of your answer
    assert(chats.length === 0, 'my own speech must not trigger answers, got ' + chats.length);
    assert(events.some(x => x.type === 'transcript' && x.who === 'me'), 'my speech shown as You');
    assert(e.heardLog.includes('Me: So what I did was, um, I used a token bucket.'), 'my words kept as context');

    // THE OTHER PERSON pauses mid-question: one answer for the full question, not two.
    transcripts = ['Okay, and how would you handle', 'a sudden spike in traffic?'];
    for (let t = 0; t < 1000; t += 100) await e.sendAudio(chunk(30), 'them');
    for (let t = 0; t < 1200; t += 100) await e.sendAudio(chunk(9000), 'them');
    for (let t = 0; t < 900; t += 100) await e.sendAudio(chunk(30), 'them'); // pause: first part ends
    await e.sttChain; // "how would you handle" looks like a question -> answer is scheduled...
    for (let t = 0; t < 1200; t += 100) await e.sendAudio(chunk(9000), 'them'); // ...but they keep talking
    for (let t = 0; t < 1000; t += 100) await e.sendAudio(chunk(30), 'them');
    await e.sttChain;
    await sleep(150);
    assert(chats.length === 1, 'one answer for a paused question, got ' + chats.length);
    assert(chats[0].messages.at(-1).content === 'Okay, and how would you handle a sudden spike in traffic?', 'full question answered: ' + chats[0].messages.at(-1).content);
    assert(/Me: So what I did was/.test(chats[0].messages[0].content), 'my earlier answer given as context');

    // Answer-now forces an answer for the last line even without a question.
    transcripts = ['We mostly use Postgres.'];
    await speak(1200);
    assert(chats.length === 1 && e.answerNow() === true, 'answer now available');
    await sleep(50);
    assert(chats.length === 2, 'answer now sent');
    // Reply allowance is small for spoken answers (it counts against Groq's tokens-per-minute).
    assert(chats[0].max_completion_tokens === 700, 'spoken reply allowance ' + chats[0].max_completion_tokens);

    // The user's real 429: gpt-oss-120b out of TPM -> answer immediately with the next model.
    const realFetch = global.fetch;
    const TPM = 'Rate limit reached for model `openai/gpt-oss-120b` in organization org_x service tier on_demand on tokens per minute (TPM): Limit 8000, Used 6349, Requested 2709. Please try again in 7.935s.';
    global.fetch = async (url, init) => {
        if (url.endsWith('/chat/completions') && JSON.parse(init.body).model === 'openai/gpt-oss-120b') {
            return { ok: false, status: 429, headers: { get: h => (h === 'retry-after' ? '8' : null) }, text: async () => JSON.stringify({ error: { message: TPM, type: 'tokens', code: 'rate_limit_exceeded' } }) };
        }
        return realFetch(url, init);
    };
    chats.length = 0;
    events.length = 0;
    transcripts = ['What is your biggest weakness?'];
    await speak(1500);
    await sleep(50);
    assert(chats.length === 1 && chats[0].model === 'llama-3.1-8b-instant', 'fell back to other model: ' + chats.map(c => c.model));
    assert(events.some(x => x.type === 'notice' && /per-minute limit/.test(x.message)), 'user told about the switch');
    const ok429 = events.filter(x => x.type === 'answer' && x.done).pop();
    assert(ok429 && !/Error/.test(ok429.text), 'answer delivered despite 429');
    const parked = e.groqBusyUntil.get('openai/gpt-oss-120b') - Date.now();
    assert(parked > 7000 && parked <= 7935, 'parked for the reset time from the message: ' + parked);
    global.fetch = realFetch;

    // Token budget: a huge memory gets trimmed, newest kept.
    e.groqHistory = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i} ` + 'x'.repeat(800) }));
    e.groqBusyUntil.clear();
    chats.length = 0;
    await e.sendText('Quick check?');
    const sent = chats[0].messages;
    const approx = sent.reduce((n, m) => n + Math.ceil(String(m.content).length / 4), 0);
    assert(approx <= 2600, 'prompt within budget, approx tokens ' + approx);
    assert(sent.at(-2).content.startsWith('turn 39'), 'newest history kept');
    assert(chats[0].max_completion_tokens === 1500, 'typed reply allowance');

    // Local backup: every Groq chat model is rate-limited -> answer comes from Ollama on this PC.
    const realFetch2 = global.fetch;
    const ollamaCalls = [];
    global.fetch = async (url, init) => {
        if (url.endsWith('/chat/completions')) {
            return { ok: false, status: 429, headers: { get: () => null }, text: async () => JSON.stringify({ error: { message: 'Rate limit reached ... Please try again in 40s.' } }) };
        }
        if (url.endsWith('/api/tags')) return { ok: true, json: async () => ({ models: [{ name: 'nomic-embed-text:latest' }, { name: 'qwen3:4b' }] }) };
        if (url.endsWith('/api/generate')) return { ok: true, json: async () => ({}) };
        if (url.endsWith('/api/chat')) {
            const body = JSON.parse(init.body);
            ollamaCalls.push(body);
            const NL = String.fromCharCode(10);
            const lines = [JSON.stringify({ message: { content: 'Local ' } }) + NL, JSON.stringify({ message: { content: 'answer.' } }) + NL, JSON.stringify({ done: true }) + NL];
            let i = 0;
            const enc = new TextEncoder();
            return { ok: true, body: { getReader: () => ({ read: async () => (i < lines.length ? { done: false, value: enc.encode(lines[i++]) } : { done: true }) }) } };
        }
        return realFetch2(url, init);
    };
    e.groqBusyUntil.clear();
    events.length = 0;
    await e.sendText('Are you there?');
    assert(ollamaCalls.length === 1 && ollamaCalls[0].model === 'qwen3:4b' && ollamaCalls[0].think === false, 'local model used: ' + JSON.stringify(ollamaCalls.map(c => c.model)));
    const loc = events.filter(x => x.type === 'answer' && x.done).pop();
    assert(loc.text === 'Local answer.' && loc.source === 'local', 'local answer delivered: ' + JSON.stringify(loc));
    assert(events.some(x => x.type === 'notice' && /on this PC/.test(x.message)), 'user told it is answering locally');
    // While Groq stays limited, the next answer goes straight to local without hitting Groq again.
    let groqHits = 0;
    const f3 = global.fetch;
    global.fetch = async (url, init) => {
        if (url.endsWith('/chat/completions')) groqHits++;
        return f3(url, init);
    };
    await e.sendText('Still there?');
    assert(groqHits === 0 && ollamaCalls.length === 2, 'skips limited Groq models: groqHits=' + groqHits);
    global.fetch = realFetch2;

    await e.stop();
    console.log('groq engine checks ok');
    fs.rmSync(tmp, { recursive: true, force: true });
})().catch(err => {
    console.error(err.message);
    process.exit(1);
});
