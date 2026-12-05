// Screen-reading speed test: times every vision model your saved keys can use, on a real screenshot.
// Run:  npm run speedtest      (keys are read from Diwa's settings and never printed)
const { app, desktopCapturer, screen } = require('electron');
const path = require('node:path');

app.setName('Diwa.ai');
app.setPath('userData', path.join(app.getPath('appData'), 'Diwa.ai'));

const src = path.join(__dirname, '..', 'src', 'main');

app.whenReady().then(async () => {
    try {
        const store = require(path.join(src, 'store'));
        const groq = require(path.join(src, 'ai', 'groq'));
        const { listModels, pickBest, fastThinking } = require(path.join(src, 'ai', 'models'));
        const { GoogleGenAI } = require('@google/genai');
        await store.loadSecrets();
        console.log('keys saved:', JSON.stringify(store.secretStatus()));

        const { width, height } = screen.getPrimaryDisplay().size;
        const scale = Math.min(1, 1600 / width);
        const [shot] = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: Math.round(width * scale), height: Math.round(height * scale) } });
        const jpeg = shot.thumbnail.toJPEG(72).toString('base64');
        console.log(`screenshot: ${Math.round((jpeg.length * 0.75) / 1024)} KB`);
        const ask = 'In one sentence, what is on this screen?';

        const groqKey = store.getSecret('groqApiKey');
        if (groqKey) {
            const ids = await groq.listModels(groqKey, { refresh: true });
            console.log('Groq picks for vision:', groq.pick(ids, 'vision'));
            const candidates = ids.filter(i => /llama-4|scout|maverick|vision|-vl|qwen3\.6|gemma/i.test(i));
            console.log('Groq models that might read images:', candidates.join(', ') || '(none)');
            for (const model of candidates.slice(0, 4)) {
                const t0 = Date.now();
                let first = 0;
                try {
                    const out = await groq.streamChat(groqKey, model, [{ role: 'user', content: [{ type: 'text', text: ask }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpeg}` } }] }], () => (first = first || Date.now() - t0), { maxTokens: 80 });
                    console.log(`  OK   groq ${model}: first words ${first} ms, total ${Date.now() - t0} ms | ${out.slice(0, 90)}`);
                } catch (e) {
                    console.log(`  FAIL groq ${model} after ${Date.now() - t0} ms: ${e.message.slice(0, 160)}`);
                }
            }
        }

        const geminiKey = store.getSecret('geminiApiKey');
        if (geminiKey) {
            const t = Date.now();
            const models = await listModels(geminiKey, { refresh: true });
            console.log(`Gemini model list: ${Date.now() - t} ms; auto picks: ${pickBest(models.text, 'text')}; screen picks: ${pickBest(models.text, 'text', [], { preferLite: true })}`);
            const ai = new GoogleGenAI({ apiKey: geminiKey });
            for (const model of [pickBest(models.text, 'text', [], { preferLite: true }), pickBest(models.text, 'text'), ...models.text.filter(m => /flash-lite/.test(m))].filter((m, i, a) => m && a.indexOf(m) === i).slice(0, 3)) {
                const t0 = Date.now();
                let first = 0;
                try {
                    // Same settings Diwa uses: minimal thinking, 10 s first-words timeout.
                    const abort = new AbortController();
                    const timer = setTimeout(() => abort.abort(), 10000);
                    const stream = await ai.models.generateContentStream({ model, contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/jpeg', data: jpeg } }, { text: ask }] }], config: { thinkingConfig: fastThinking(model), abortSignal: abort.signal } });
                    let out = '';
                    for await (const c of stream) if (c.text) clearTimeout(timer), (first = first || Date.now() - t0), (out += c.text);
                    clearTimeout(timer);
                    console.log(`  OK   gemini ${model}: first words ${first} ms, total ${Date.now() - t0} ms | ${out.slice(0, 90).replace(/\s+/g, ' ')}`);
                } catch (e) {
                    console.log(`  FAIL gemini ${model} after ${Date.now() - t0} ms: ${String(e.message).slice(0, 160)}`);
                }
            }
        }
    } catch (e) {
        console.log('speedtest error:', e.message);
    } finally {
        console.log('SPEEDTEST DONE');
        app.quit();
    }
});
