// AudioWorklet: forwards mono Float32 frames to the main thread off the UI thread.
class DiwaPcmTap extends AudioWorkletProcessor {
    process(inputs) {
        const ch = inputs[0] && inputs[0][0];
        if (ch && ch.length) this.port.postMessage(ch.slice(0));
        return true;
    }
}
registerProcessor('diwa-pcm-tap', DiwaPcmTap);
