// Voice activity detection: turns a stream of 100 ms PCM16 chunks into spoken utterances.
// Adaptive noise floor, so it works with quiet mics and loud system audio alike.
const SR = 16000;
const CHUNK_MS = 100;

class SpeechSegmenter {
    constructor({ onSegment, onSpeech, endSilenceMs = 800, maxMs = 20000, minSpeechMs = 400 } = {}) {
        this.onSegment = onSegment || (() => {});
        this.onSpeech = onSpeech || (() => {});
        this.endChunks = Math.round(endSilenceMs / CHUNK_MS);
        this.maxChunks = Math.round(maxMs / CHUNK_MS);
        this.minVoiced = Math.round(minSpeechMs / CHUNK_MS);
        this.noise = 0.004;
        this.reset();
    }

    reset() {
        this.pre = []; // short pre-roll so word onsets aren't clipped
        this.buf = [];
        this.inSpeech = false;
        this.voiced = 0;
        this.silent = 0;
        this.run = 0;
        this.energy = 0;
    }

    static rms(pcm) {
        let sum = 0;
        for (let i = 0; i < pcm.length; i++) sum += (pcm[i] / 32768) ** 2;
        return Math.sqrt(sum / (pcm.length || 1));
    }

    push(pcm) {
        const level = SpeechSegmenter.rms(pcm);
        const threshold = Math.max(0.01, this.noise * 3);
        const loud = level > threshold;
        if (!loud) this.noise = this.noise * 0.95 + level * 0.05; // track the noise floor in quiet parts

        if (!this.inSpeech) {
            this.pre.push(pcm);
            if (this.pre.length > 3) this.pre.shift();
            this.run = loud ? this.run + 1 : 0;
            if (this.run >= 2) {
                this.inSpeech = true;
                this.buf = [...this.pre];
                this.voiced = this.run;
                this.energy = level;
                this.silent = 0;
                this.onSpeech(true);
            }
            return;
        }

        this.buf.push(pcm);
        if (loud) {
            this.voiced++;
            this.silent = 0;
            this.energy = Math.max(this.energy, level);
        } else {
            this.silent++;
        }
        if (this.silent >= this.endChunks || this.buf.length >= this.maxChunks) this._finish();
    }

    flush() {
        if (this.inSpeech) this._finish();
    }

    _finish() {
        const chunks = this.buf;
        const voiced = this.voiced;
        this.reset();
        this.onSpeech(false);
        if (voiced < this.minVoiced) return; // a cough or click, not speech
        const total = chunks.reduce((n, c) => n + c.length, 0);
        const pcm = new Int16Array(total);
        let o = 0;
        for (const c of chunks) {
            pcm.set(c, o);
            o += c.length;
        }
        this.onSegment(pcm);
    }
}

function toWav(pcm, sampleRate = SR) {
    const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const h = Buffer.alloc(44);
    h.write('RIFF', 0);
    h.writeUInt32LE(36 + data.length, 4);
    h.write('WAVE', 8);
    h.write('fmt ', 12);
    h.writeUInt32LE(16, 16);
    h.writeUInt16LE(1, 20); // PCM
    h.writeUInt16LE(1, 22); // mono
    h.writeUInt32LE(sampleRate, 24);
    h.writeUInt32LE(sampleRate * 2, 28);
    h.writeUInt16LE(2, 32);
    h.writeUInt16LE(16, 34);
    h.write('data', 36);
    h.writeUInt32LE(data.length, 40);
    return Buffer.concat([h, data]);
}

module.exports = { SpeechSegmenter, toWav };
