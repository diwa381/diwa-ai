// Diwa.ai UI controller.
(function () {
    const $ = sel => document.querySelector(sel);
    const $$ = sel => Array.from(document.querySelectorAll(sel));
    const md = window.DiwaMarkdown.render;
    const api = window.diwa;

    const state = {
        view: 'home',
        settings: null,
        keys: {},
        live: false,
        answers: [], // {id, text, done, source}
        index: -1,
        follow: true,
    };

    // ------------------------------------------------------------------ helpers
    let toastTimer;
    function toast(msg, isError = false) {
        const t = $('#toast');
        t.textContent = msg;
        t.classList.toggle('error', isError);
        t.classList.remove('hidden');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => t.classList.add('hidden'), isError ? 6000 : 2500);
    }

    function setStatus(stateName, text) {
        const el = $('#status');
        el.className = `status ${stateName}`;
        $('#statusText').textContent = text;
    }

    function show(view) {
        state.view = view;
        $$('.view').forEach(v => v.classList.toggle('active', v.id === `view-${view}`));
        $$('.navbtn').forEach(b => b.classList.toggle('active', b.dataset.view === view));
        if (view === 'history') loadHistory();
        if (view === 'live') setTimeout(() => $('#askInput').focus(), 30);
    }

    function applyLook(s) {
        document.documentElement.style.setProperty('--bg-alpha', s.opacity);
        document.documentElement.style.setProperty('--fs', `${s.fontSize}px`);
    }

    // ------------------------------------------------------------------ settings
    async function loadSettings() {
        const { settings, keys, profiles, shortcuts } = await api.settings.get();
        state.settings = settings;
        state.keys = keys;

        $('#profile').innerHTML = profiles.map(p => `<option value="${p.id}">${p.label}</option>`).join('');
        for (const id of ['engine', 'profile', 'language', 'audioMode', 'imageQuality', 'liveModel', 'visionModel', 'groqModel']) $(`#${id}`).value = settings[id];
        $('#customContext').value = settings.customContext;
        for (const id of ['useGroqForAnswers', 'googleSearch', 'contentProtection', 'localBackup']) $(`#${id}`).checked = settings[id];
        $('#localModel').value = settings.localModel;
        $('#opacity').value = settings.opacity;
        $('#fontSize').value = settings.fontSize;
        $('#shortcuts').innerHTML = shortcuts.map(s => `<tr><td>${s.label}</td><td><kbd>${s.keys}</kbd></td></tr>`).join('');
        renderKeyState();
        applyLook(settings);
    }

    function renderKeyState() {
        const k = state.keys;
        $('#geminiKeyState').textContent = k.geminiApiKey ? 'saved' : 'not set';
        $('#geminiKeyState').className = `tag ${k.geminiApiKey ? 'ok' : 'subtle'}`;
        $('#groqKeyState').textContent = k.groqApiKey ? 'saved' : 'not set';
        $('#groqKeyState').className = `tag ${k.groqApiKey ? 'ok' : 'subtle'}`;
        const groqEngine = state.settings?.engine === 'groq';
        const needed = groqEngine ? k.groqApiKey : k.geminiApiKey;
        $('#keyWarningText').textContent = groqEngine ? 'Add your free Groq API key' : 'Add your Gemini API key';
        $('#keyWarning').classList.toggle('hidden', Boolean(needed));
        $('#answerNowBtn').classList.toggle('hidden', !groqEngine);
    }

    async function checkLocal() {
        const info = $('#localInfo');
        info.textContent = 'Checking…';
        try {
            const st = await api.settings.localStatus();
            if (!st.ollama) info.textContent = 'Ollama is not running. Install it from ollama.com, or start it from the Start menu.';
            else if (!st.chosen) info.textContent = 'Ollama is running but has no chat model. Run: ollama pull qwen3:4b';
            else info.textContent = `Ready: answers with ${st.chosen}${st.speech ? ` · local speech: ${st.speech}` : ' · speech stays on Groq'}`;
        } catch (e) {
            info.textContent = e.message;
        }
    }

    async function detectModels() {
        if (!state.keys.geminiApiKey) return toast('Add your Gemini API key first.', true);
        const info = $('#modelsInfo');
        info.textContent = 'Checking your key…';
        try {
            const m = await api.settings.models();
            const fill = (id, names) =>
                $(`#${id}`).replaceChildren(
                    ...['auto', ...names].map(n => {
                        const o = document.createElement('option');
                        o.value = n;
                        return o;
                    })
                );
            fill('liveModelList', m.live);
            fill('textModelList', m.text);
            info.textContent = `auto → live: ${m.auto.live || 'none available'} · screen/chat: ${m.auto.text || 'none available'} (${m.live.length + m.text.length} models found)${m.busy.length ? ` · busy, skipped for a few minutes: ${m.busy.join(', ')}` : ''}`;
        } catch (e) {
            info.textContent = '';
            toast(e.message, true);
        }
    }

    let saveTimer;
    function saveSetting(patch) {
        Object.assign(state.settings, patch);
        applyLook(state.settings);
        clearTimeout(saveTimer);
        saveTimer = setTimeout(async () => {
            try {
                state.settings = await api.settings.update(patch);
                $('#settingsSaved').textContent = 'Saved.';
                setTimeout(() => ($('#settingsSaved').textContent = ''), 1200);
            } catch (e) {
                toast(e.message, true);
            }
        }, 250);
    }

    function bindSettings() {
        for (const id of ['profile', 'language', 'audioMode', 'imageQuality']) $(`#${id}`).addEventListener('change', e => saveSetting({ [id]: e.target.value }));
        $('#engine').addEventListener('change', e => {
            saveSetting({ engine: e.target.value });
            renderKeyState();
        });
        for (const id of ['liveModel', 'visionModel']) {
            $(`#${id}`).addEventListener('change', e => {
                const v = e.target.value.trim() || 'auto';
                e.target.value = v;
                saveSetting({ [id]: v });
            });
        }
        $('#groqModel').addEventListener('change', e => {
            const v = e.target.value.trim() || 'auto';
            e.target.value = v;
            saveSetting({ groqModel: v });
        });
        $('#detectModelsBtn').addEventListener('click', detectModels);
        $('#customContext').addEventListener('input', e => saveSetting({ customContext: e.target.value }));
        for (const id of ['useGroqForAnswers', 'googleSearch', 'contentProtection', 'localBackup']) $(`#${id}`).addEventListener('change', e => saveSetting({ [id]: e.target.checked }));
        $('#localModel').addEventListener('change', e => {
            const v = e.target.value.trim() || 'auto';
            e.target.value = v;
            saveSetting({ localModel: v });
        });
        $('#localCheckBtn').addEventListener('click', checkLocal);
        $('#opacity').addEventListener('input', e => saveSetting({ opacity: Number(e.target.value) }));
        $('#fontSize').addEventListener('input', e => saveSetting({ fontSize: Number(e.target.value) }));

        $('#saveKeysBtn').addEventListener('click', async () => {
            try {
                const g = $('#geminiKey').value.trim();
                const q = $('#groqKey').value.trim();
                if (g) state.keys = await api.settings.setKey('geminiApiKey', g);
                if (q) state.keys = await api.settings.setKey('groqApiKey', q);
                $('#geminiKey').value = '';
                $('#groqKey').value = '';
                renderKeyState();
                toast(g || q ? 'Keys saved securely.' : 'Nothing to save.');
            } catch (e) {
                toast(e.message, true);
            }
        });
    }

    // ------------------------------------------------------------------ answers
    function upsertAnswer(a) {
        let i = state.answers.findIndex(x => x.id === a.id);
        if (i === -1) {
            if (!a.text && !a.pending) return;
            state.answers.push({ ...a });
            i = state.answers.length - 1;
            if (state.follow) state.index = i;
        } else {
            Object.assign(state.answers[i], a);
        }
        if (state.index === i) renderAnswer();
        else renderNav();
    }

    function renderNav() {
        const n = state.answers.length;
        $('#answerIndex').textContent = n ? `${state.index + 1} / ${n}` : '0 / 0';
        $('#prevBtn').disabled = state.index <= 0;
        $('#nextBtn').disabled = state.index >= n - 1;
    }

    const SOURCE_LABEL = { live: 'heard', groq: 'heard · groq', screen: 'screen', chat: 'typed', local: 'on this PC' };

    function renderAnswer() {
        const a = state.answers[state.index];
        const box = $('#answer');
        if (!a) return renderNav();
        const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
        box.innerHTML = a.text ? md(a.text) : '<p class="muted">Thinking…</p>';
        box.classList.toggle('typing', !a.done);
        const last = box.lastElementChild;
        if (last && !a.done) last.classList.add('typing');
        if (atBottom || !a.done) box.scrollTop = box.scrollHeight;
        $('#answerSource').textContent = SOURCE_LABEL[a.source] || '';
        renderNav();
    }

    function step(delta) {
        const n = state.answers.length;
        if (!n) return;
        state.index = Math.max(0, Math.min(n - 1, state.index + delta));
        state.follow = state.index === n - 1;
        $('#answer').scrollTop = 0;
        renderAnswer();
    }

    // ------------------------------------------------------------------ session
    async function startSession() {
        const groqEngine = state.settings.engine === 'groq';
        if (groqEngine ? !state.keys.groqApiKey : !state.keys.geminiApiKey) {
            toast(groqEngine ? 'Add your free Groq API key first.' : 'Add your Gemini API key first.', true);
            return show('settings');
        }
        const btn = $('#startBtn');
        btn.disabled = true;
        try {
            const s = state.settings;
            const cap = await window.DiwaCapture.start(s.audioMode);
            cap.warnings.forEach(w => toast(w, true));
            await api.session.start({ profile: s.profile, language: s.language, customContext: s.customContext });
            state.live = true;
            state.answers = [];
            state.index = -1;
            state.follow = true;
            $('#answer').innerHTML = '<p class="muted">Listening. Answers appear here as people talk. Press <kbd>Ctrl+Enter</kbd> to analyze your screen.</p>';
            $('#transcript').textContent = 'Waiting for the other person…';
            $('#youTranscript').textContent = s.audioMode === 'both' ? 'Listening to your mic for context…' : 'Your mic is off. Choose "Both" to give Diwa your answers as context.';
            renderNav();
            show('live');
        } catch (e) {
            window.DiwaCapture.stop();
            toast(e.message, true);
            setStatus('error', 'Could not start');
        } finally {
            btn.disabled = false;
        }
    }

    async function stopSession() {
        window.DiwaCapture.stop();
        state.live = false;
        try {
            await api.session.stop();
        } catch (e) {
            toast(e.message, true);
        }
        show('home');
    }

    async function analyzeScreen() {
        if (!state.keys.geminiApiKey && !state.keys.groqApiKey) return toast('Add a Groq or Gemini API key first.', true);
        if (state.view !== 'live') show('live');
        state.follow = true;
        setStatus('thinking', 'Reading screen…');
        try {
            const jpeg = await window.DiwaCapture.screenshot(state.settings.imageQuality);
            const prompt = $('#askInput').value.trim();
            $('#askInput').value = '';
            await api.session.screen(jpeg, prompt);
        } catch (e) {
            toast(e.message, true);
        } finally {
            setStatus(state.live ? 'live' : 'idle', state.live ? 'Listening…' : 'Ready');
        }
    }

    async function answerNow() {
        state.follow = true;
        try {
            const ok = await api.session.answerNow();
            if (!ok) toast('Nothing heard yet to answer.');
        } catch (e) {
            toast(e.message, true);
        }
    }

    async function ask(text) {
        state.follow = true;
        try {
            await api.session.text(text);
        } catch (e) {
            toast(e.message, true);
        }
    }

    // ------------------------------------------------------------------ history
    async function loadHistory() {
        $('#historyDetail').classList.add('hidden');
        const list = await api.history.list();
        const el = $('#historyList');
        el.classList.remove('hidden');
        if (!list.length) {
            el.innerHTML = '<p class="muted">No sessions yet.</p>';
            return;
        }
        el.innerHTML = '';
        for (const s of list) {
            const b = document.createElement('button');
            b.className = 'item';
            const when = new Date(s.startedAt).toLocaleString();
            b.innerHTML = `<span></span><span class="meta"></span>`;
            b.firstChild.textContent = s.preview || '(no questions)';
            b.lastChild.textContent = `${when} · ${s.profile} · ${s.turns} answer${s.turns === 1 ? '' : 's'}`;
            b.addEventListener('click', () => openHistory(s.id));
            el.appendChild(b);
        }
    }

    async function openHistory(id) {
        const s = await api.history.get(id);
        if (!s) return;
        $('#historyList').classList.add('hidden');
        const d = $('#historyDetail');
        d.classList.remove('hidden');
        d.innerHTML = `<div class="row between"><button class="ghost small" id="histBack">‹ Back</button><button class="ghost small danger" id="histDel">Delete</button></div>`;
        for (const t of s.turns) {
            const div = document.createElement('div');
            div.className = 'turn answer';
            div.style.border = 'none';
            div.style.background = 'none';
            const q = document.createElement('div');
            q.className = 'q';
            q.textContent = t.question || '(screen)';
            div.appendChild(q);
            div.insertAdjacentHTML('beforeend', md(t.answer));
            d.appendChild(div);
        }
        $('#histBack').addEventListener('click', loadHistory);
        $('#histDel').addEventListener('click', async () => {
            await api.history.remove(id);
            loadHistory();
        });
    }

    // ------------------------------------------------------------------ events from main
    api.onEvent(ev => {
        switch (ev.type) {
            case 'status':
                setStatus(ev.state, ev.message || ev.state);
                if (ev.state === 'error') toast(ev.message, true);
                break;
            case 'transcript': {
                const el = ev.who === 'me' ? $('#youTranscript') : $('#transcript');
                el.textContent = ev.text;
                el.classList.remove('muted');
                break;
            }
            case 'answer':
                upsertAnswer(ev);
                break;
            case 'error':
                toast(ev.message, true);
                break;
            case 'notice':
                toast(ev.message);
                break;
            case 'speech': {
                const tag = ev.who === 'me' ? $('#youTag') : $('#heardTag');
                const name = ev.who === 'me' ? 'You' : 'Them';
                tag.classList.toggle('hearing', ev.active);
                tag.textContent = ev.active ? `${name} speaking…` : name;
                break;
            }
            case 'click-through':
                $('#shell').classList.toggle('click-through', ev.enabled);
                toast(ev.enabled ? 'Click-through on (Ctrl+M to turn off)' : 'Click-through off');
                break;
            case 'shortcut':
                if (ev.action === 'askScreen') {
                    if (!state.live && state.view === 'home') startSession();
                    else analyzeScreen();
                } else if (ev.action === 'answerNow') answerNow();
                else if (ev.action === 'prevAnswer') step(-1);
                else if (ev.action === 'nextAnswer') step(1);
                else if (ev.action === 'scrollUp') $('#answer').scrollBy({ top: -120 });
                else if (ev.action === 'scrollDown') $('#answer').scrollBy({ top: 120 });
                break;
        }
    });

    // ------------------------------------------------------------------ wiring
    function bindUi() {
        $$('.navbtn').forEach(b => b.addEventListener('click', () => show(b.dataset.view)));
        $('#hideBtn').addEventListener('click', () => api.window.hide());
        $('#quitBtn').addEventListener('click', () => api.window.quit());
        $('#startBtn').addEventListener('click', startSession);
        $('#screenOnlyBtn').addEventListener('click', analyzeScreen);
        $('#screenBtn').addEventListener('click', analyzeScreen);
        $('#stopBtn').addEventListener('click', stopSession);
        $('#prevBtn').addEventListener('click', () => step(-1));
        $('#nextBtn').addEventListener('click', () => step(1));
        $('#answerNowBtn').addEventListener('click', answerNow);
        $('#copyBtn').addEventListener('click', () => {
            const a = state.answers[state.index];
            if (a) navigator.clipboard.writeText(a.text).then(() => toast('Copied'));
        });
        $('#askForm').addEventListener('submit', e => {
            e.preventDefault();
            const v = $('#askInput').value.trim();
            if (!v) return;
            $('#askInput').value = '';
            ask(v);
        });
        $('#clearHistoryBtn').addEventListener('click', async () => {
            if (!confirm('Delete all saved sessions? This cannot be undone.')) return;
            await api.history.clear();
            loadHistory();
        });
        document.addEventListener('click', e => {
            const link = e.target.closest('[data-link]');
            if (link) {
                e.preventDefault();
                api.window.openExternal(link.dataset.link).catch(err => toast(err.message, true));
            }
            const go = e.target.closest('[data-goto]');
            if (go) {
                e.preventDefault();
                show(go.dataset.goto);
            }
        });
        document.addEventListener('keydown', e => {
            if (e.key === 'Escape' && state.view !== 'live' && state.live) show('live');
        });
    }

    bindUi();
    bindSettings();
    loadSettings()
        .then(() => setStatus('idle', 'Ready'))
        .catch(e => toast(e.message, true));
})();
