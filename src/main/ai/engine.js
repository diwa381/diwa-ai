// Diwa.ai AI engine.
// - Gemini Live session: streams PCM audio in, receives live transcription of what was heard
//   and the model's answer (as output-audio transcription text).
// - Optional Groq answerer: uses the Live transcription as the question and streams a text answer.
// - Screen analysis + typed questions: Gemini HTTP streaming with the vision model.
const { GoogleGenAI, Modality } = require('@google/genai');
const store = require('../store');
const { buildSystemPrompt, toSpoken, SCREEN_PROMPT } = require('./prompts');
const SPOKEN_TEMPERATURE = 0.8; // a little more variety, so answers don't sound templated
const { listModels, pickBest, isModelUnavailable, isModelBusy, retryAfterMs, fastThinking } = require('./models');
// If a model hasn't produced its first words by now, drop it and try the next one.
const FIRST_WORDS_TIMEOUT_MS = 10000;
const groq = require('./groq');
const local = require('./local');
const path = require('node:path');
const { app } = require('electron');
const { SpeechSegmenter, toWav } = require('./vad');

const MAX_MODEL_ATTEMPTS = 5; // per request: same-model retry + fallbacks to other models
const BUSY_COOLDOWN_MS = 3 * 60 * 1000; // skip a busy model for this long, then try it again
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Groq engine memory sent with each answer request.
const MEMORY_HEARD_LINES = 30; // recent heard lines given as conversation context
// After the other person stops, wait this long for them to continue before answering, so a
// mid-question pause doesn't produce a half-question answer that gets replaced moments later.
const ANSWER_SETTLE_MS = 700;
const MEMORY_QA_PAIRS = 20; // earlier question/answer pairs kept in the chat history
// Groq's free tier allows ~8K tokens/minute per model, and the reply allowance counts against it.
const PROMPT_TOKEN_BUDGET = 2500; // memory is trimmed (oldest first) to stay under this
const REPLY_TOKENS = { spoken: 700, typed: 1500 };
const approxTokens = text => Math.ceil(String(text || '').length / 4);

const AUDIO_MIME = 'audio/pcm;rate=16000';
const MAX_RECONNECTS = 3;
const RECONNECT_DELAY_MS = 1500;
// 1007 = invalid key/arguments, 1008 = policy (quota, model access): retrying won't help.
const FATAL_CLOSE = new Set([1007, 1008]);
const FATAL_MESSAGE = /API key|1007|1008|permission|not found|quota/i;
const GROQ_URL ='https://api.groq.com/openai/v1/chat/completions';

// The SDK nests the API's JSON error inside the message; surface just the human-readable part.
function friendlyError(err) {
    let msg = String(err?.message || err || 'Unknown error');
    for (let i = 0; i < 4; i++) {
        const start = msg.indexOf('{');
        if (start < 0) break;
        try {
            const j = JSON.parse(msg.slice(start));
            const inner = j?.error?.message ?? j?.message;
            if (typeof inner !== 'string' || inner === msg) break;
            msg = inner;
        } catch {
            break;
        }
    }
    return msg.trim();
}

function newId() {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

class DiwaEngine {
    /** @param {(event: object) => void} emit */
    constructor(emit) {
        this.emit = emit;
        this.live = null;
        this.active = false; // true between start() and stop()
        this.connecting = false;
        this.unavailable = new Set(); // models that returned "not found" for this key
        this.busyUntil = new Map(); // model -> timestamp; overloaded models are skipped until then
        this.groqBad = new Set(); // Groq models that turned out to be retired
        this.groqBusyUntil = new Map(); // Groq model -> time its rate limit resets
        this.mode = null; // 'gemini' | 'groq' while a session runs
        this.segmenters = {}; // one speech detector per speaker: them (system audio) and me (mic)
        this.pendingHeard = []; // the other person's lines since the last answer
        this.heardLog = []; // "Them: …" / "Me: …" conversation lines used as context
        this.answerTimer = null;
        this.answerSettleMs = ANSWER_SETTLE_MS;
        this.record = null; // persisted session record
        this.opts = null;
        this.systemPrompt = '';
        this.userClosing = false;
        this.reconnects = 0;
        this.resumeHandle = null;
        this.groqHistory = [];
        this._resetTurn();
    }

    _resetTurn() {
        this.turn = { id: newId(), question: '', answer: '', groqStarted: false };
    }

    _status(state, message = '') {
        this.emit({ type: 'status', state, message });
    }

    get isLive() {
        return Boolean(this.live);
    }

    _settings() {
        return store.getSettings();
    }

    _geminiKey() {
        const key = store.getSecret('geminiApiKey');
        if (!key) throw new Error('Add your Gemini API key in Settings first.');
        return key;
    }

    _useGroq() {
        return this._settings().useGroqForAnswers && Boolean(store.getSecret('groqApiKey'));
    }

    // ---------------------------------------------------------------- session lifecycle
    async start({ profile, language, customContext } = {}) {
        if (this.mode) await this.stop();
        const s = this._settings();
        if (s.engine === 'groq') this._groqKey();
        else this._geminiKey(); // fail fast, before any status change
        this.opts = {
            profile: profile || s.profile,
            language: language || s.language,
            customContext: customContext ?? s.customContext,
        };
        this.systemPrompt = buildSystemPrompt(this.opts.profile, this.opts.customContext, { googleSearch: s.googleSearch, style: 'spoken' });
        this.writtenPrompt = buildSystemPrompt(this.opts.profile, this.opts.customContext, { googleSearch: s.googleSearch, style: 'written' });
        this.record = { id: newId(), startedAt: Date.now(), profile: this.opts.profile, turns: [] };
        this.groqHistory = [];
        this.reconnects = 0;
        this.resumeHandle = null;
        this.userClosing = false;
        this._resetTurn();
        this.emit({ type: 'session', id: this.record.id });
        this.active = true;
        try {
            if (s.engine === 'groq') {
                await this._startGroq();
            } else {
                this.mode = 'gemini';
                await this._connect(false);
            }
        } catch (err) {
            this.active = false;
            this.mode = null;
            let message = friendlyError(err);
            if (s.engine !== 'groq' && /quota|limit|RESOURCE_EXHAUSTED|429/i.test(message)) {
                message += ' Tip: switch Engine to "Groq (free, fastest)" on Home.';
            }
            this._status('error', message);
            throw new Error(message);
        }
        return { sessionId: this.record.id };
    }

    async _connect(isReconnect, attempt = 1) {
        const s = this._settings();
        if (!isReconnect) this._status('connecting', 'Connecting…');
        const model = await this._model('live');
        const client = new GoogleGenAI({ apiKey: this._geminiKey(), httpOptions: { apiVersion: 'v1alpha' } });

        const config = {
            responseModalities: [Modality.AUDIO],
            outputAudioTranscription: {},
            inputAudioTranscription: {},
            proactivity: { proactiveAudio: true },
            contextWindowCompression: { slidingWindow: {} },
            sessionResumption: this.resumeHandle ? { handle: this.resumeHandle } : {},
            speechConfig: { languageCode: this.opts.language },
            systemInstruction: { parts: [{ text: this.systemPrompt }] },
            tools: s.googleSearch ? [{ googleSearch: {} }] : [],
        };

        this.connecting = true;
        try {
            // connect() resolves only after the server acknowledges setup.
            this.live = await client.live.connect({
                model,
                config,
                callbacks: {
                    onmessage: msg => this._onMessage(msg),
                    onerror: e => {
                        if (!this.connecting) this.emit({ type: 'error', message: e?.message || 'Live session error' });
                    },
                    onclose: e => this._onClose(e),
                },
            });
        } catch (err) {
            this.live = null;
            this.connecting = false;
            if (await this._recover('live', model, err, attempt)) return this._connect(isReconnect, attempt + 1);
            const message = friendlyError(err);
            if (!isReconnect) this._status('error', message);
            throw new Error(message);
        }
        this.connecting = false;
        this._status('live', `Listening… (${model})`);

        // Without a resumption handle, seed the new socket with recent turns so context isn't lost.
        if (isReconnect && !this.resumeHandle && this.record.turns.length) {
            const turns = this.record.turns.slice(-10).flatMap(t => [
                { role: 'user', parts: [{ text: t.question }] },
                { role: 'model', parts: [{ text: t.answer }] },
            ]);
            try {
                this.live.sendClientContent({ turns, turnComplete: false });
            } catch {
                /* best effort */
            }
        }
    }

    _onClose(e) {
        if (this.connecting) return; // a failed connect() is reported by its own rejection
        this.live = null;
        if (this.userClosing || !this.active) {
            this.userClosing = false;
            return;
        }
        if (FATAL_CLOSE.has(e?.code)) {
            this.active = false;
            this._status('error', `Disconnected: ${e.reason || `code ${e.code}`}`);
            return;
        }
        this._scheduleReconnect(e?.reason);
    }

    _scheduleReconnect(reason) {
        if (this.reconnects >= MAX_RECONNECTS) {
            this.active = false;
            this._status('error', `Disconnected${reason ? `: ${reason}` : ''}`);
            return;
        }
        this.reconnects += 1;
        this._status('reconnecting', `Reconnecting (${this.reconnects}/${MAX_RECONNECTS})…`);
        setTimeout(() => {
            if (!this.active) return;
            this._connect(true).catch(err => {
                if (FATAL_MESSAGE.test(err.message)) {
                    this.active = false;
                    this._status('error', err.message);
                } else {
                    this._scheduleReconnect(err.message);
                }
            });
        }, RECONNECT_DELAY_MS);
    }

    async stop() {
        this.active = false;
        this.mode = null;
        this.segmenters = {};
        clearTimeout(this.answerTimer);
        this.pendingHeard = [];
        this._finalizeTurn('live');
        if (this.live) {
            this.userClosing = true;
            try {
                this.live.close();
            } catch {
                /* already closed */
            }
            this.live = null;
        }
        this._status('idle', 'Session ended');
    }

    // ---------------------------------------------------------------- live messages
    _onMessage(msg) {
        if (msg.sessionResumptionUpdate?.resumable && msg.sessionResumptionUpdate.newHandle) {
            this.resumeHandle = msg.sessionResumptionUpdate.newHandle;
        }
        if (msg.goAway) {
            // Server will close soon; the onclose handler resumes with the latest handle.
            this._status('reconnecting', 'Refreshing connection…');
        }

        const sc = msg.serverContent;
        if (!sc) return;

        const heard = sc.inputTranscription?.text;
        if (heard && heard.trim()) {
            this.turn.question += heard;
            this.emit({ type: 'transcript', text: this.turn.question.trim() });
        }

        const said = sc.outputTranscription?.text;
        if (said) {
            if (this._useGroq()) {
                this._maybeAskGroq(); // model started replying => the speaker's turn ended
            } else {
                this.turn.answer += said;
                this.emit({ type: 'answer', id: this.turn.id, text: toSpoken(this.turn.answer), done: false, source: 'live' });
            }
        }

        if (sc.generationComplete || sc.interrupted) {
            if (this._useGroq()) this._maybeAskGroq();
        }
        if (sc.turnComplete || sc.interrupted) {
            this._finalizeTurn('live');
            if (this.live) this._status('live', 'Listening…');
        }
    }

    _finalizeTurn(source) {
        const t = this.turn;
        if (!t.groqStarted && t.answer.trim()) {
            this.emit({ type: 'answer', id: t.id, text: toSpoken(t.answer), done: true, source });
            this._saveTurn(t.question, t.answer, source);
        }
        this._resetTurn();
    }

    _saveTurn(question, answer, source) {
        if (!this.record) {
            this.record = { id: newId(), startedAt: Date.now(), profile: this._settings().profile, turns: [] };
        }
        this.record.turns.push({ at: Date.now(), source, question: question.trim(), answer: answer.trim() });
        store.saveSession(this.record);
    }

    // ---------------------------------------------------------------- input
    /** who: 'them' = the other person (system audio, or the mic in person); 'me' = the user's own mic. */
    async sendAudio(base64, who = 'them') {
        if (typeof base64 !== 'string') return;
        if (this.mode === 'groq') {
            const bytes = Buffer.from(base64, 'base64');
            this.segmenters[who]?.push(new Int16Array(new Uint8Array(bytes).buffer)); // copy: Int16 needs aligned memory
            return;
        }
        // Gemini Live takes one stream: send only the other person, so your own answer never triggers it.
        if (!this.live || who === 'me') return;
        try {
            this.live.sendRealtimeInput({ audio: { data: base64, mimeType: AUDIO_MIME } });
        } catch {
            /* dropped frame during reconnect */
        }
    }

    async sendText(text) {
        const q = String(text || '').trim();
        if (!q) return;
        if (this.mode === 'groq' || (!this.mode && this._settings().engine === 'groq') || this._useGroq()) {
            if (this.mode === 'groq') this.heardLog = [...this.heardLog, `Me (typed): ${q}`].slice(-MEMORY_HEARD_LINES);
            return this._askGroq(q, newId(), 'chat');
        }
        if (this.live) {
            this._finalizeTurn('live');
            this.turn.question = q;
            this.emit({ type: 'transcript', text: q });
            this.live.sendRealtimeInput({ text: q });
            return;
        }
        // No live session: answer over HTTP.
        return this._askGemini([{ text: this._contextBlock() + q }], q, 'chat');
    }

    async analyzeScreen(base64Jpeg, prompt) {
        if (typeof base64Jpeg !== 'string' || base64Jpeg.length < 1000) throw new Error('Invalid screenshot');
        const ask = String(prompt || '').trim() || SCREEN_PROMPT;
        const hasGemini = Boolean(store.getSecret('geminiApiKey'));
        if (this._settings().engine === 'groq' && store.getSecret('groqApiKey')) {
            const vision = await this._groqModel('vision').catch(() => null);
            if (vision) {
                try {
                    return await this._askGroq(ask, newId(), 'screen', base64Jpeg);
                } catch (err) {
                    if (!hasGemini) throw err; // otherwise fall through to Gemini
                }
            } else if (!hasGemini) {
                throw new Error('No Groq vision model is available on this key. Add a Gemini key to analyze screens.');
            }
        }
        return this._askGemini([{ inlineData: { mimeType: 'image/jpeg', data: base64Jpeg } }, { text: this._contextBlock() + ask }], `[Screen] ${ask.split('\n')[0]}`, 'screen');
    }

    _contextBlock() {
        const recent = (this.record?.turns || []).slice(-4);
        if (!recent.length) return '';
        const lines = recent.map(t => `Q: ${t.question}\nA: ${t.answer}`).join('\n\n');
        return `Recent conversation for context:\n${lines}\n\n---\n\n`;
    }

    async _askGemini(parts, questionLabel, source, id = newId(), attempt = 1) {
        const s = this._settings();
        const ai = new GoogleGenAI({ apiKey: this._geminiKey() });
        this.emit({ type: 'answer', id, text: '', done: false, source, pending: true });
        let full = '';
        let model = null;
        const abort = new AbortController();
        let slow = null;
        try {
            model = await this._model('text', { fast: source === 'screen' });
            slow = setTimeout(() => abort.abort(new Error(`${model} was too slow to start answering (timeout)`)), FIRST_WORDS_TIMEOUT_MS);
            const config = {
                systemInstruction: this.writtenPrompt || buildSystemPrompt(s.profile, s.customContext, { style: 'written' }),
                tools: s.googleSearch ? [{ googleSearch: {} }] : undefined,
                abortSignal: abort.signal,
            };
            const thinking = fastThinking(model, this.thinkingStep?.get(model) || 0);
            if (thinking) config.thinkingConfig = thinking;
            const stream = await ai.models.generateContentStream({ model, contents: [{ role: 'user', parts }], config });
            for await (const chunk of stream) {
                if (chunk.text) {
                    clearTimeout(slow);
                    full += chunk.text;
                    this.emit({ type: 'answer', id, text: full, done: false, source });
                }
            }
            clearTimeout(slow);
            this.emit({ type: 'answer', id, text: full, done: true, source });
            if (full.trim()) this._saveTurn(questionLabel, full, source);
            return { ok: true };
        } catch (err) {
            clearTimeout(slow);
            // A model that rejects the thinking setting: retry it once without.
            // A model that rejects this thinking level: step down to the next one (minimal, low, none).
            if (model && !full && /thinking/i.test(String(err?.message)) && (this.thinkingStep?.get(model) || 0) < 2 && attempt < MAX_MODEL_ATTEMPTS) {
                (this.thinkingStep ||= new Map()).set(model, (this.thinkingStep.get(model) || 0) + 1);
                return await this._askGemini(parts, questionLabel, source, id, attempt + 1);
            }
            // Too slow to start: park it like a busy model and move on to the next one.
            if (model && !full && abort.signal.aborted && attempt < MAX_MODEL_ATTEMPTS) {
                this.busyUntil.set(model, Date.now() + BUSY_COOLDOWN_MS);
                const next = await this._model('text', { fast: source === 'screen' }).catch(() => null);
                if (next && next !== model) {
                    this.emit({ type: 'notice', message: `${model} was slow to respond, so Diwa switched to ${next}.` });
                    return await this._askGemini(parts, questionLabel, source, id, attempt + 1);
                }
            }
            if (model && !full && (await this._recover('text', model, err, attempt))) {
                return await this._askGemini(parts, questionLabel, source, id, attempt + 1); // await: keep `finally` until the retry settles
            }
            const message = friendlyError(err);
            this.emit({ type: 'answer', id, text: `**Error:** ${message}`, done: true, source });
            throw new Error(message);
        } finally {
            // Clear any "busy, retrying…" status once the outermost attempt settles.
            if (attempt === 1) this._status(this.live ? 'live' : 'idle', this.live ? 'Listening…' : 'Ready');
        }
    }

    // ---------------------------------------------------------------- model selection
    /** Resolve the model for 'live' (real-time audio) or 'text' (screen/chat) answers. */
    async _model(kind, { fast = false } = {}) {
        const key = kind === 'live' ? 'liveModel' : 'visionModel';
        const chosen = String(this._settings()[key] || 'auto').trim();
        const skip = this._skipped();
        if (chosen !== 'auto' && !skip.includes(chosen)) return chosen;
        const models = await listModels(this._geminiKey());
        const pool = kind === 'live' ? models.live : models.text;
        // Prefer a model that isn't busy; if every model is busy, fall back to the best non-retired one.
        const best = pickBest(pool, kind, skip, { preferLite: fast }) || (chosen !== 'auto' && !this.unavailable.has(chosen) ? chosen : pickBest(pool, kind, [...this.unavailable]));
        if (!best) {
            throw new Error(`No ${kind === 'live' ? 'Live (real-time audio)' : 'text/vision'} Gemini model is available for this API key.`);
        }
        return best;
    }

    async _markUnavailable(kind, model) {
        this.unavailable.add(model);
        const key = kind === 'live' ? 'liveModel' : 'visionModel';
        if (this._settings()[key] === model) store.updateSettings({ [key]: 'auto' });
        const next = await this._model(kind);
        this.emit({ type: 'notice', message: `${model} isn't available for your key, so Diwa switched to ${next}.` });
    }

    _skipped() {
        const now = Date.now();
        for (const [m, until] of this.busyUntil) if (until <= now) this.busyUntil.delete(m);
        return [...this.unavailable, ...this.busyUntil.keys()];
    }

    /**
     * Decide whether a failed request should be retried, and on which model.
     * Busy (503/429): retry the same model once after a short pause (spikes are often brief),
     * then put it on a short cooldown and move to the next-best model.
     * Retired (404): drop it for good and move on.
     */
    async _recover(kind, model, err, attempt) {
        if (attempt >= MAX_MODEL_ATTEMPTS) return false;
        if (isModelUnavailable(err)) {
            await this._markUnavailable(kind, model);
            return true;
        }
        if (!isModelBusy(err)) return false;

        const busyState = kind === 'live' ? 'connecting' : 'thinking';
        const wait = retryAfterMs(err);
        const quotaGone = wait > 60 * 1000; // e.g. daily free quota used up: "retry in 12h…"
        if (attempt === 1 && !quotaGone) {
            this._status(busyState, `${model} is busy, retrying…`);
            await sleep(1500);
            return true;
        }
        this.busyUntil.set(model, Date.now() + Math.max(BUSY_COOLDOWN_MS, wait));
        const next = await this._model(kind).catch(() => null);
        if (next && next !== model) {
            const why = quotaGone ? 'has used up its free quota for now' : 'is overloaded right now';
            this.emit({ type: 'notice', message: `${model} ${why}, so Diwa is using ${next} instead.` });
        } else if (quotaGone) {
            return false; // nothing else to try; waiting hours is not an option
        } else {
            this._status(busyState, 'All models are busy, retrying…');
            await sleep(2500 * attempt);
        }
        return true;
    }

    /** For Settings: everything this key can use, plus what 'auto' resolves to. */
    async availableModels() {
        const models = await listModels(this._geminiKey(), { refresh: true });
        const ex = this._skipped();
        const pick = (pool, kind) => pickBest(pool, kind, ex) || pickBest(pool, kind, [...this.unavailable]);
        return { ...models, busy: [...this.busyUntil.keys()], auto: { live: pick(models.live, 'live'), text: pick(models.text, 'text') } };
    }

    // ---------------------------------------------------------------- Groq engine (free, fast)
    _groqKey() {
        const key = store.getSecret('groqApiKey');
        if (!key) throw new Error('Add your free Groq API key in Settings first (console.groq.com/keys).');
        return key;
    }

    async _groqModel(kind, { allowBusy = true } = {}) {
        const s = this._settings();
        const busy = this._groqBusy();
        if (kind === 'chat' && s.groqModel && s.groqModel !== 'auto' && !this.groqBad.has(s.groqModel) && !busy.includes(s.groqModel)) return s.groqModel;
        const ids = await groq.listModels(this._groqKey());
        // Skip models that are rate-limited right now; if all are, use the best non-retired one (unless told not to).
        return groq.pick(ids, kind, [...this.groqBad, ...busy]) || (allowBusy ? groq.pick(ids, kind, [...this.groqBad]) : null);
    }

    // ---------------------------------------------------------------- local backup (Ollama / whisper.cpp)
    async _localModel() {
        const s = this._settings();
        if (!s.localBackup) return null;
        return local.pickChatModel(await local.ollamaModels(), s.localModel);
    }

    /** For Settings: is the local backup ready? */
    async localStatus() {
        const names = await local.ollamaModels();
        const whisper = local.whisperFiles(app.getPath('userData'));
        return {
            ollama: names !== null,
            models: names || [],
            chosen: local.pickChatModel(names, this._settings().localModel),
            speech: whisper ? path.basename(whisper.model) : null,
        };
    }

    _localNotice(message) {
        // Tell the user once per switch, not on every answer.
        if (this.localNoticeAt && Date.now() - this.localNoticeAt < 60000) return;
        this.localNoticeAt = Date.now();
        this.emit({ type: 'notice', message });
    }

    async _answerLocal(model, question, id, source, messages, maxTokens) {
        this._localNotice(`Groq's free limit is reached, so Diwa is answering on this PC with ${model} until it resets.`);
        let full;
        try {
            const spoken = source === 'groq';
            const shape = text => (spoken ? toSpoken(text) : text);
            full = shape(
                await local.streamChat(model, messages, text => this.emit({ type: 'answer', id, text: shape(text), done: false, source: 'local' }), {
                    maxTokens,
                    temperature: spoken ? SPOKEN_TEMPERATURE : 0.5,
                })
            );
        } catch (err) {
            this.emit({ type: 'answer', id, text: `**Error:** ${err.message}`, done: true, source: 'local' });
            throw err;
        }
        this.emit({ type: 'answer', id, text: full || '…', done: true, source: 'local' });
        if (full) {
            this.groqHistory = [...this.groqHistory, { role: 'user', content: question }, { role: 'assistant', content: full }].slice(-MEMORY_QA_PAIRS * 2);
            this._saveTurn(question, full, 'local');
        }
        return { ok: true, local: true };
    }

    _groqBusy() {
        const now = Date.now();
        for (const [m, until] of this.groqBusyUntil) if (until <= now) this.groqBusyUntil.delete(m);
        return [...this.groqBusyUntil.keys()];
    }

    /** On a Groq 429, park that model until its limit resets and report the model to use next. */
    async _groqRateLimited(kind, model, err) {
        this.groqBusyUntil.set(model, Date.now() + Math.max(err.retryAfterMs || 0, 5000));
        const next = await this._groqModel(kind);
        return next && next !== model ? next : null;
    }

    async _startGroq() {
        this._status('connecting', 'Connecting…');
        const [chat, stt] = await Promise.all([this._groqModel('chat'), this._groqModel('stt')]);
        if (!stt) throw new Error('No Whisper speech model is available on this Groq key.');
        if (!chat) throw new Error('No Groq chat model is available on this key.');
        this.mode = 'groq';
        this.pendingHeard = [];
        this.heardLog = [];
        this.sttChain = Promise.resolve();
        const detector = who =>
            new SpeechSegmenter({
                onSpeech: active => {
                    if (who === 'them' && active) clearTimeout(this.answerTimer); // they're still talking: hold the answer
                    this.emit({ type: 'speech', who, active });
                },
                onSegment: pcm => {
                    // Transcribe in order, one at a time, so lines never arrive shuffled.
                    this.sttChain = this.sttChain.then(() => this._onUtterance(pcm, who)).catch(err => this._groqFailure(err));
                },
            });
        this.segmenters = { them: detector('them'), me: detector('me') };
        this._status('live', `Listening… (Groq · ${chat})`);
        this._localModel()
            .then(m => m && local.warmUp(m))
            .catch(() => {});
    }

    async _onUtterance(pcm, who = 'them') {
        if (this.mode !== 'groq') return;
        const wav = toWav(pcm);
        const lang = whisperLanguage(this.opts.language);
        let model = await this._groqModel('stt');
        let text;
        try {
            text = await groq.transcribe(this._groqKey(), model, wav, lang);
        } catch (err) {
            if (err?.status !== 429) throw err;
            model = await this._groqRateLimited('stt', model, err);
            if (model) {
                text = await groq.transcribe(this._groqKey(), model, wav, lang); // other Whisper model, own limit
            } else if (this._settings().localBackup && local.whisperFiles(app.getPath('userData'))) {
                text = await local.transcribe(app.getPath('userData'), wav, lang);
            } else {
                throw err;
            }
        }
        if (this.mode !== 'groq' || groq.isNoise(text)) return;

        if (who === 'me') {
            // Your own words: context for the next answer, never a trigger. Pausing mid-answer changes nothing.
            this.heardLog = [...this.heardLog, `Me: ${text}`].slice(-MEMORY_HEARD_LINES);
            this.emit({ type: 'transcript', who: 'me', text });
            return;
        }

        this.pendingHeard.push(text);
        this.heardLog = [...this.heardLog, `Them: ${text}`].slice(-MEMORY_HEARD_LINES);
        const merged = this.pendingHeard.join(' ');
        this.emit({ type: 'transcript', who: 'them', text: merged });
        // Questions get answered once the other person has finished; statements are kept as context.
        if (groq.looksLikeQuestion(text) || groq.looksLikeQuestion(merged)) this._scheduleAnswer();
    }

    _scheduleAnswer() {
        clearTimeout(this.answerTimer);
        if (this.segmenters.them?.inSpeech) return; // they already continued; decide when that part ends
        this.answerTimer = setTimeout(() => this.answerNow(), this.answerSettleMs);
    }

    /** Answer whatever was heard since the last answer (or the last line), right now. */
    answerNow() {
        if (this.mode !== 'groq') return false;
        clearTimeout(this.answerTimer);
        const lastThem = [...this.heardLog].reverse().find(l => l.startsWith('Them: '));
        const q = this.pendingHeard.join(' ').trim() || (lastThem ? lastThem.slice(6) : '');
        if (!q) return false;
        this.pendingHeard = [];
        this._askGroq(q, newId(), 'groq').catch(err => this._groqFailure(err));
        return true;
    }

    _groqFailure(err) {
        let message = err?.message || String(err);
        if (err?.status === 429) {
            const secs = Math.ceil((err.retryAfterMs || 0) / 1000);
            message = `Groq free-tier limit reached${secs ? `; it resets in about ${secs < 120 ? `${secs}s` : `${Math.ceil(secs / 60)} min`}` : ''}. Diwa keeps listening.`;
        }
        this.emit({ type: 'error', message });
    }

    _maybeAskGroq() {
        const t = this.turn;
        if (t.groqStarted || !t.question.trim()) return;
        t.groqStarted = true;
        this._askGroq(t.question.trim(), t.id).catch(err => this._groqFailure(err));
    }

    async _askGroq(question, id, source = 'groq', imageB64 = null, attempt = 1) {
        const s = this._settings();
        const key = this._groqKey();
        let model = await this._groqModel(imageB64 ? 'vision' : 'chat', { allowBusy: Boolean(imageB64) });
        const localModel = imageB64 ? null : await this._localModel().catch(() => null);
        if (!model && !imageB64 && !localModel) model = await this._groqModel('chat');
        if (!model && !localModel) throw new Error(imageB64 ? 'No Groq vision model is available.' : 'No Groq chat model is available.');

        // Fit memory into the token budget: newest heard lines and Q&A pairs win, oldest are dropped.
        // Heard questions get the spoken (human) style; screen and typed questions keep structure.
        const spoken = source === 'groq';
        const base = spoken
            ? this.systemPrompt || buildSystemPrompt(s.profile, s.customContext, { style: 'spoken' })
            : this.writtenPrompt || buildSystemPrompt(s.profile, s.customContext, { style: 'written' });
        let budget = PROMPT_TOKEN_BUDGET - approxTokens(base) - approxTokens(question);
        const history = [];
        if (!imageB64) {
            const pairs = this.groqHistory.slice(-MEMORY_QA_PAIRS * 2);
            for (let i = pairs.length - 2; i >= 0; i -= 2) {
                const cost = approxTokens(pairs[i].content) + approxTokens(pairs[i + 1]?.content);
                if (cost > budget * 0.6) break; // leave room for heard lines
                budget -= cost;
                history.unshift(pairs[i], pairs[i + 1]);
            }
        }
        const lines = [];
        if (this.mode === 'groq') {
            for (const line of this.heardLog.slice(-MEMORY_HEARD_LINES).reverse()) {
                if (approxTokens(line) > budget) break;
                budget -= approxTokens(line);
                lines.unshift(line);
            }
        }
        const system = base + (lines.length ? `\n\nRecent conversation, oldest first. "Them" is the other person; "Me" is the user you are helping (words they already said, so build on them):\n${lines.join('\n')}` : '');
        const user = imageB64
            ? [
                  { type: 'text', text: this._contextBlock() + question },
                  { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${imageB64}` } },
              ]
            : question;
        const messages = [{ role: 'system', content: system }, ...history, { role: 'user', content: user }];
        const maxTokens = source === 'groq' ? REPLY_TOKENS.spoken : REPLY_TOKENS.typed;
        if (attempt === 1) this.emit({ type: 'answer', id, text: '', done: false, source, pending: true });
        if (!model) return await this._answerLocal(localModel, question, id, source, messages, maxTokens); // all Groq models limited

        try {
            const shape = text => (spoken ? toSpoken(text) : text);
            const full = shape(
                await groq.streamChat(key, model, messages, text => this.emit({ type: 'answer', id, text: shape(text), done: false, source }), {
                    maxTokens,
                    temperature: spoken ? SPOKEN_TEMPERATURE : 0.5,
                })
            );
            this.emit({ type: 'answer', id, text: full || '…', done: true, source });
            if (full) {
                if (!imageB64) this.groqHistory = [...this.groqHistory, { role: 'user', content: question }, { role: 'assistant', content: full }].slice(-MEMORY_QA_PAIRS * 2);
                this._saveTurn(imageB64 ? `[Screen] ${question.split('\n')[0]}` : question, full, source);
            }
            return { ok: true };
        } catch (err) {
            if (err?.status === 429 && attempt < 4) {
                const kind = imageB64 ? 'vision' : 'chat';
                const next = await this._groqRateLimited(kind, model, err);
                if (next) {
                    this.emit({ type: 'notice', message: `${model} hit its per-minute limit, so Diwa answered with ${next}.` });
                    return await this._askGroq(question, id, source, imageB64, attempt + 1);
                }
                if (localModel) return await this._answerLocal(localModel, question, id, source, messages, maxTokens);
                if ((err.retryAfterMs || 0) <= 12000) {
                    this._status('thinking', `Groq limit, retrying in ${Math.ceil((err.retryAfterMs || 3000) / 1000)}s…`);
                    await sleep(err.retryAfterMs || 3000);
                    this._status('live', 'Listening…');
                    return await this._askGroq(question, id, source, imageB64, attempt + 1);
                }
            }
            // No internet / Groq down: answer locally rather than fail.
            if (localModel && !err?.status && /fetch failed|ENOTFOUND|ECONNRESET|ETIMEDOUT|network/i.test(String(err?.message) + String(err?.cause?.code))) {
                return await this._answerLocal(localModel, question, id, source, messages, maxTokens);
            }
            const retired = err?.status === 404 || /decommissioned|does not exist|model_not_found|not found/i.test(err?.message || '');
            if (retired && attempt < 3) {
                this.groqBad.add(model);
                if (s.groqModel === model) store.updateSettings({ groqModel: 'auto' });
                return await this._askGroq(question, id, source, imageB64, attempt + 1);
            }
            this.emit({ type: 'answer', id, text: `**Error:** ${err.message}`, done: true, source });
            throw err;
        }
    }
}

function whisperLanguage(lang) {
    const base = String(lang || '').split('-')[0].toLowerCase();
    return base === 'cmn' ? 'zh' : base;
}

module.exports = { DiwaEngine, friendlyError };
