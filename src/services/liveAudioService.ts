export interface LiveAudioCallbacks {
  onReady?: () => void;
  onTranscript?: (text: string, isFinal: boolean) => void;
  onTranslatedTranscript?: (inputText: string | null, outputText: string | null) => void;
  onError?: (message: string) => void;
  onClose?: () => void;
}

function float32ToPcm16Base64(samples: Float32Array): string {
  const buf = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buf);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64Pcm24kToFloat32(base64: string): Float32Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer);
  const count = Math.floor(bytes.length / 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

export class LiveAudioClient {
  private ws: WebSocket | null = null;
  private inputCtx: AudioContext | null = null;
  private outputCtx: AudioContext | null = null;
  private mediaStream: MediaStream | null = null;
  private processor: ScriptProcessorNode | null = null;
  private nextStartTime = 0;
  private active = false;

  async start(
    mode: 'transcribe' | 'translate',
    targetLang: string,
    callbacks: LiveAudioCallbacks,
  ) {
    this.stop();
    this.active = true;

    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const url = `${proto}://${location.host}/ws/live?mode=${encodeURIComponent(mode)}&lang=${encodeURIComponent(targetLang)}`;
    const ws = new WebSocket(url);
    this.ws = ws;

    this.outputCtx = new AudioContext({ sampleRate: 24000 });
    this.nextStartTime = this.outputCtx.currentTime;

    ws.onmessage = (event) => {
      if (!this.active) return;
      try {
        const msg = JSON.parse(event.data) as {
          ready?: boolean;
          error?: string;
          transcript?: string;
          interimTranscript?: string;
          inputTranscript?: string;
          outputTranscript?: string;
          audio?: string;
          interrupted?: boolean;
        };

        if (msg.ready) {
          callbacks.onReady?.();
          this.startMic().catch((err) => {
            callbacks.onError?.(err instanceof Error ? err.message : 'Microphone access denied.');
            this.stop();
          });
        }
        if (msg.error) callbacks.onError?.(msg.error);
        if (msg.interimTranscript) callbacks.onTranscript?.(msg.interimTranscript, false);
        if (msg.transcript) callbacks.onTranscript?.(msg.transcript, true);
        if (msg.inputTranscript || msg.outputTranscript) {
          callbacks.onTranslatedTranscript?.(
            msg.inputTranscript ?? null,
            msg.outputTranscript ?? null,
          );
        }
        if (msg.audio && this.outputCtx) {
          const samples = base64Pcm24kToFloat32(msg.audio);
          const buffer = this.outputCtx.createBuffer(1, samples.length, 24000);
          buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, 0);
          const source = this.outputCtx.createBufferSource();
          source.buffer = buffer;
          source.connect(this.outputCtx.destination);
          const startAt = Math.max(this.outputCtx.currentTime, this.nextStartTime);
          source.start(startAt);
          this.nextStartTime = startAt + buffer.duration;
        }
        if (msg.interrupted && this.outputCtx) {
          this.nextStartTime = this.outputCtx.currentTime;
        }
      } catch {
        // ignore invalid json chunk
      }
    };

    ws.onerror = () => {
      callbacks.onError?.('Live audio connection failed.');
    };

    ws.onclose = () => {
      if (this.active) {
        this.stop();
        callbacks.onClose?.();
      }
    };
  }

  private async startMic() {
    if (!this.active) return;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    this.mediaStream = stream;
    const ctx = new AudioContext({ sampleRate: 16000 });
    this.inputCtx = ctx;
    const source = ctx.createMediaStreamSource(stream);
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    this.processor = processor;
    source.connect(processor);
    processor.connect(ctx.destination);

    processor.onaudioprocess = (e) => {
      if (!this.active || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      const base64 = float32ToPcm16Base64(e.inputBuffer.getChannelData(0));
      this.ws.send(JSON.stringify({ audio: base64 }));
    };
  }

  stop() {
    this.active = false;
    try {
      this.processor?.disconnect();
    } catch {
      // ignore
    }
    this.processor = null;

    if (this.mediaStream) {
      for (const track of this.mediaStream.getTracks()) track.stop();
      this.mediaStream = null;
    }

    try {
      this.inputCtx?.close();
    } catch {
      // ignore
    }
    this.inputCtx = null;

    try {
      this.outputCtx?.close();
    } catch {
      // ignore
    }
    this.outputCtx = null;

    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}
