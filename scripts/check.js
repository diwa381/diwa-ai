// Syntax-checks every JS file and unit-tests the pure helpers (no Electron needed).
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', 'src');
const files = [];
(function walk(d) {
    for (const f of fs.readdirSync(d)) {
        const p = path.join(d, f);
        if (fs.statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.js')) files.push(p);
    }
})(root);
for (const f of files) execFileSync(process.execPath, ['--check', f]);
console.log(`syntax ok: ${files.length} files`);

const { buildSystemPrompt, profileList } = require('../src/main/ai/prompts');
const p = buildSystemPrompt('interview', 'I am a backend engineer', { googleSearch: true });
if (!p.includes('backend engineer') || !p.includes('Google Search')) throw new Error('prompt builder broken');
if (profileList().length < 5) throw new Error('profiles missing');

global.window = {};
require('../src/renderer/markdown.js');
const html = window.DiwaMarkdown.render('**hi** <script>x</script>\n- a\n- b\n```js\nconst x = 1 < 2;\n```');
if (html.includes('<script>')) throw new Error('markdown does not escape HTML');
if (!html.includes('<strong>hi</strong>') || !html.includes('<ul>') || !html.includes('<pre>')) throw new Error('markdown render broken');
const { toSpoken } = require('../src/main/ai/prompts');
const chatty = ['Great question! **I would use a token bucket.**', '', '- It handles bursts', '- It is simple', '', '### Summary', '1. Fast'].join(String.fromCharCode(10));
if (toSpoken(chatty) !== 'I would use a token bucket. It handles bursts It is simple Summary Fast') throw new Error('toSpoken: ' + toSpoken(chatty));
const spokenP = buildSystemPrompt('interview', '', { style: 'spoken' });
const writtenP = buildSystemPrompt('interview', '', { style: 'written' });
if (!/No Markdown/.test(spokenP) || spokenP.includes('**Bold**')) throw new Error('spoken prompt must forbid Markdown');
if (!/Use Markdown/.test(writtenP)) throw new Error('written prompt keeps Markdown for screen/typed');
const dashy = 'It was risky—so I tested it first – and it worked.';
if (toSpoken(dashy) !== 'It was risky, so I tested it first, and it worked.') throw new Error('dash cleanup: ' + toSpoken(dashy));
console.log('unit checks ok');

// model selection
const { pickBest, isModelUnavailable } = require('../src/main/ai/models');
const text = ['gemini-2.0-flash', 'gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-3.5-pro', 'gemini-3-flash-preview'];
if (pickBest(text, 'text') !== 'gemini-3.5-flash') throw new Error('pickBest text: ' + pickBest(text, 'text'));
if (pickBest(text, 'text', ['gemini-3.5-flash']) !== 'gemini-3.5-flash-lite') throw new Error('pickBest exclude');
// The user's real case: a newer non-Flash model with free-tier limit 0 must not win.
if (pickBest(['gemini-4-carbon', 'gemini-3.5-flash', 'gemini-3.5-flash-lite'], 'text') !== 'gemini-3.5-flash') throw new Error('pickBest prefers paid-only model');
if (pickBest(['gemini-4-carbon'], 'text') !== 'gemini-4-carbon') throw new Error('pickBest should still use non-flash when nothing else');
const { retryAfterMs } = require('../src/main/ai/models');
const quotaErr = new Error('Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-4-carbon. Please retry in 12h29m49.157484814s.');
if (!require('../src/main/ai/models').isModelUnavailable(quotaErr)) throw new Error('limit: 0 should mean unavailable for this key');
if (retryAfterMs(quotaErr) !== Math.round((12 * 3600 + 29 * 60 + 49.157484814) * 1000)) throw new Error('retryAfterMs h/m/s: ' + retryAfterMs(quotaErr));
if (retryAfterMs(new Error('Please retry in 41.2s')) !== 41200) throw new Error('retryAfterMs s');
if (retryAfterMs(new Error('nothing here')) !== 0) throw new Error('retryAfterMs none');
const live = ['gemini-2.5-flash-native-audio-preview-09-2025', 'gemini-3.1-flash-live-preview'];
if (pickBest(live, 'live') !== 'gemini-3.1-flash-live-preview') throw new Error('pickBest live');
if (pickBest([], 'text') !== null) throw new Error('pickBest empty');
// Same nesting as the real API error: a JSON string inside a JSON error.
const innerJson = JSON.stringify({ error: { code: 404, message: 'This model models/gemini-2.5-flash is no longer available to new users.', status: 'NOT_FOUND' } }, null, 1);
const userErr = JSON.stringify({ error: { message: innerJson + '\n', code: 404, status: 'Not Found' } });
if (!isModelUnavailable(new Error(userErr))) throw new Error('404 not detected');
if (isModelUnavailable(new Error('API key not valid'))) throw new Error('false positive');
// friendlyError lives in engine.js, which needs electron; load it with a stub.
const Module = require('node:module');
const origLoad = Module._load;
Module._load = (req, ...a) => (req === 'electron' ? { app: {}, safeStorage: {} } : origLoad(req, ...a));
const { friendlyError } = require('../src/main/ai/engine');
Module._load = origLoad;
const f = friendlyError(new Error(userErr));
if (f !== 'This model models/gemini-2.5-flash is no longer available to new users.') throw new Error('friendlyError: ' + f);
console.log('model checks ok');
require('./check-recovery');
