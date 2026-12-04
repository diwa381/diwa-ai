# Diwa.ai

A personal real-time AI copilot for Windows. Diwa floats over your screen, listens to the conversation (system audio, your mic, or both), and streams short answers you can use right away. Press one key and it reads your screen too: code problems, questions, slides.

## Run it

```powershell
cd C:\diwa.ai
npm install
npm start
```

1. Open **Settings** and paste a free Groq API key (https://console.groq.com/keys). It's stored encrypted with Windows data protection.
2. On **Home**, keep **Engine: Groq (free & fastest)**, pick a mode (Interview, Meeting, Sales, Presentation, Negotiation, Study, General), choose what to listen to, and paste context about yourself.
3. Press **Start session** (or `Ctrl+Enter`).

### Engines

- **Groq (default, free):** voice activity detection cuts speech into utterances, Whisper transcribes each one, and a fast open model streams the answer, usually within about 1–2 s of the speaker stopping. The other person (system audio) and you (mic) are captured as separate streams: only their questions trigger answers, and Diwa waits ~0.7 s for them to finish so a mid-question pause still gets one answer. Your own speech is used only as context, so pausing while you answer never changes the answer on screen. Press **Answer now** (`Ctrl+Shift+Enter`) to force an answer. Screen analysis uses a Groq vision model if your key has one, otherwise Gemini.
- **Local backup (unlimited):** when every Groq model is rate-limited, or the internet drops, answers come from a model running on this PC through [Ollama](https://ollama.com) (`qwen3:4b` by default, which fits a 4 GB GPU). Diwa switches back to Groq automatically when the limit resets. Check it in **Settings → Check local backup**. For offline speech-to-text too, put `whisper-server.exe` and a `ggml-*.bin` model in `%APPDATA%\Diwa.ai\whisper\`.
- **Gemini Live:** streams audio to Gemini's real-time API. `auto` picks only free-tier Flash models, and paid-only models (free limit 0) are skipped automatically.

## Shortcuts (global)

| Action | Keys |
| --- | --- |
| Show / hide Diwa | `Ctrl+\` |
| Start session, or analyze the screen during a session | `Ctrl+Enter` |
| Click-through (mouse passes through the overlay) | `Ctrl+M` |
| Previous / next answer | `Ctrl+[` / `Ctrl+]` |
| Scroll the answer | `Ctrl+Shift+Up/Down` |
| Move the window | `Ctrl+Arrow keys` |

## How it works

```
renderer (sandboxed)                         main process
───────────────────────                      ───────────────────────────────
getDisplayMedia ─ video ─► screenshot JPEG ─► engine.analyzeScreen ─► Gemini (vision, streaming)
               └ loopback audio ┐
getUserMedia (mic) ─────────────┴► mix ► AudioWorklet ► 16 kHz PCM, 100 ms packets
                                                     ─► engine.sendAudio ─► Gemini Live (WebSocket)
                                                           ├ inputTranscription  → "Heard" line
                                                           ├ outputTranscription → streamed answer
                                                           └ (optional) Groq answer from the transcript
◄──────────────── diwa:event (status / transcript / answer) ─────────────────┘
```

| Path | Role |
| --- | --- |
| `src/main/main.js` | App lifecycle, IPC handlers (only the Diwa window is accepted as a sender) |
| `src/main/window.js` | Frameless, transparent, always-on-top overlay; display-capture handler with system-audio loopback; content protection |
| `src/main/shortcuts.js` | Global shortcuts |
| `src/main/ai/engine.js` | Gemini Live session (resumption, context compression, reconnects), Groq streaming, screen and typed questions |
| `src/main/ai/prompts.js` | Mode personas and system prompt builder |
| `src/main/store.js` | Settings, encrypted keys, session history in `%APPDATA%\Diwa.ai` |
| `src/preload.js` | The `window.diwa` bridge (context isolation, sandbox) |
| `src/renderer/*` | UI, safe Markdown renderer, audio and screen capture |

## Settings

- **Models**: both Gemini models default to `auto`. Diwa lists the models your API key can use and picks the newest Flash-class one (Live-capable for listening). If Google retires a model mid-use, Diwa switches to the next best and retries once. **Settings → Detect models** shows what `auto` resolves to and lets you pin a specific one. Groq defaults to `openai/gpt-oss-120b`.
- **Exclude Diwa from screenshots & recordings** (on by default) uses Windows' capture-exclusion flag, so Diwa's own window doesn't show up in its screenshots or in screen shares.
- **Google Search grounding** lets answers use fresh web facts.

## Scripts

- `npm start` runs the app
- `npm run check` runs syntax checks plus unit checks for the prompt builder and the Markdown sanitizer
- `npm run dist` builds a Windows installer (first run `npm i -D electron-builder`)

## Origin

Diwa's architecture came from a static reverse-engineering pass over the open-source `sohzm/cheating-daddy` Electron app: its capture pipeline, Live-session flow, overlay window and shortcut model. All code here is a fresh implementation, and none of the original source was copied. Changes from the original: context isolation and a sandboxed renderer (the original runs with `nodeIntegration`), encrypted key storage, mic and system audio mixed into one stream, an AudioWorklet instead of the deprecated ScriptProcessor, Live session resumption, typed questions without a live session, and history saved to disk.
