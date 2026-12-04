// Diwa capture: system audio (loopback) + mic mixed into one 16 kHz PCM stream, and on-demand screenshots.
(function () {
    const SAMPLE_RATE = 16000;
    const CHUNK = SAMPLE_RATE / 10; // 100 ms per packet

    let displayStream = null;
    let micStream = null;
    let ctx = null;
    let pending = new Float32Array(0);
    let video = null;
    let canvas = null;

    function toBase64Pcm16(float32) {
        const pcm = new Int16Array(float32.length);
        for (let i = 0; i < float32.length; i++) {
            const s = Math.max(-1, Math.min(1, float32[i]));
            pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        const bytes = new Uint8Array(pcm.buffer);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        return btoa(bin);
    }

    function onFrames(frame) {
        const merged = new Float32Array(pending.length + frame.length);
        merged.set(pending);
        merged.set(frame, pending.length);
        let offset = 0;
        while (merged.length - offset >= CHUNK) {
            window.diwa.session.audio(toBase64Pcm16(merged.subarray(offset, offset + CHUNK)));
            offset += CHUNK;
        }
        pending = merged.slice(offset);
    }

    async function ensureDisplay() {
        if (displayStream && displayStream.getVideoTracks().some(t => t.readyState === 'live')) return displayStream;
        displayStream = await navigator.mediaDevices.getDisplayMedia({
            video: { frameRate: 1, width: { ideal: 1920 }, height: { ideal: 1080 } },
            audio: true,
        });
        return displayStream;
    }

    async function buildAudioGraph(sources) {
        ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
        let tap;
        try {
            await ctx.audioWorklet.addModule('pcm-worklet.js');
            tap = new AudioWorkletNode(ctx, 'diwa-pcm-tap');
            tap.port.onmessage = e => onFrames(e.data);
        } catch {
            // Fallback for environments without AudioWorklet.
            tap = ctx.createScriptProcessor(4096, 1, 1);
            tap.onaudioprocess = e => onFrames(new Float32Array(e.inputBuffer.getChannelData(0)));
        }
        const mix = ctx.createGain();
        for (const stream of sources) ctx.createMediaStreamSource(stream).connect(mix);
        const mute = ctx.createGain();
        mute.gain.value = 0; // keep the graph pulling without playing audio back
        mix.connect(tap);
        tap.connect(mute);
        mute.connect(ctx.destination);
    }

    async function start(audioMode) {
        stop();
        const sources = [];
        const warnings = [];

        try {
            const ds = await ensureDisplay();
            if (audioMode !== 'mic') {
                const tracks = ds.getAudioTracks();
                if (tracks.length) sources.push(new MediaStream(tracks));
                else warnings.push('System audio is unavailable on this platform; using microphone.');
            }
        } catch (e) {
            warnings.push(`Screen capture unavailable: ${e.message}`);
        }

        if (audioMode !== 'system' || sources.length === 0) {
            try {
                micStream = await navigator.mediaDevices.getUserMedia({
                    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
                    video: false,
                });
                sources.push(micStream);
            } catch (e) {
                warnings.push(`Microphone unavailable: ${e.message}`);
            }
        }

        if (!sources.length) throw new Error(warnings.join(' ') || 'No audio source available');
        await buildAudioGraph(sources);
        return { warnings };
    }

    function stop() {
        if (ctx) ctx.close().catch(() => {});
        ctx = null;
        pending = new Float32Array(0);
        if (micStream) micStream.getTracks().forEach(t => t.stop());
        micStream = null;
        if (displayStream) displayStream.getTracks().forEach(t => t.stop());
        displayStream = null;
        if (video) video.srcObject = null;
        video = null;
    }

    const QUALITY = { low: [1280, 0.55], medium: [1600, 0.72], high: [2200, 0.9] };

    async function screenshot(quality = 'medium') {
        const ds = await ensureDisplay();
        if (!video || video.srcObject !== ds) {
            video = document.createElement('video');
            video.muted = true;
            video.srcObject = ds;
            await video.play();
        }
        if (video.readyState < 2) await new Promise(r => (video.onloadeddata = r));
        // A fresh frame is only guaranteed after the next paint at 1 fps capture.
        await new Promise(r => (video.requestVideoFrameCallback ? video.requestVideoFrameCallback(() => r()) : setTimeout(r, 300)));

        const [maxW, q] = QUALITY[quality] || QUALITY.medium;
        const scale = Math.min(1, maxW / video.videoWidth);
        canvas = canvas || document.createElement('canvas');
        canvas.width = Math.round(video.videoWidth * scale);
        canvas.height = Math.round(video.videoHeight * scale);
        canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/jpeg', q);
        return dataUrl.slice(dataUrl.indexOf(',') + 1);
    }

    window.DiwaCapture = { start, stop, screenshot, isCapturing: () => Boolean(ctx) };
})();
