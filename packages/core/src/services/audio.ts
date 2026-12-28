import { Service, type ServiceContext } from './service.js';

interface Output {
  node: AudioWorkletNode | null;
  stopped: boolean;
}

/** The engine renders all sound at this rate (AudioDestinationWasm). */
const ENGINE_SAMPLE_RATE = 48000;
// Let a disconnected worklet receive its stop message before suspending or freeing its ring.
const STOP_DELAY_MS = 500;

/**
 * Web Audio of the pages through an AudioWorklet of the host: the engine renders into a ring
 * buffer in shared memory, the worklet plays it. Host browsers allow sound only after a user
 * gesture; until then the engine keeps rendering silently. Safari starts an AudioContext only
 * inside a gesture, so the first gesture creates it already (suspended again while no page
 * plays sound); after that it may start at any time.
 */
export class AudioService extends Service {
  readonly features = ['audio'] as const;

  constructor() {
    super('audio');
  }

  setup(ctx: ServiceContext): void {
    const workletUrl = new URL('../audio-worklet.js', import.meta.url).href;
    let context: AudioContext | null = null;
    let workletReady: Promise<void> | null = null;
    const outputs = new Map<number, Output>();
    let lastPeak = 0;

    const audioContext = (sampleRate: number) => {
      if (!context) {
        context = new AudioContext({ sampleRate, latencyHint: 'interactive' });
        workletReady = context.audioWorklet.addModule(workletUrl);
      }
      return context;
    };

    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const suspendWhenIdle = () => {
      if (outputs.size || ctx.signal.aborted) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(async () => {
        const audio = context;
        if (audio?.state !== 'running') return;
        await audio.suspend().catch(() => {});
        // An output may have connected while the context still reported running.
        if (outputs.size && !ctx.signal.aborted) resume(audio);
      }, STOP_DELAY_MS);
    };

    // A new context can already be running when the first gesture creates it.
    let started = false;
    const resumed = () => {
      started = true;
      suspendWhenIdle();
    };
    const resume = (audio: AudioContext) => {
      if (audio.state === 'running') resumed();
      else if (audio.state === 'suspended') audio.resume().then(resumed, () => {});
    };
    const gesture = () => {
      if (!started || outputs.size) resume(audioContext(ENGINE_SAMPLE_RATE));
    };

    const stopOutput = (id: number) => {
      const output = outputs.get(id);
      if (!output) return;
      output.stopped = true;
      if (output.node) {
        output.node.port.postMessage('stop');
        output.node.disconnect();
      }
      outputs.delete(id);
      suspendWhenIdle();
    };

    const startOutput = async (
      id: number,
      ptr: number,
      capacity: number,
      channels: number,
      sampleRate: number,
    ) => {
      stopOutput(id);
      clearTimeout(idleTimer);
      const output: Output = { node: null, stopped: false };
      outputs.set(id, output);
      try {
        const audio = audioContext(sampleRate);
        await workletReady;
        if (output.stopped || ctx.signal.aborted) return;
        output.node = new AudioWorkletNode(audio, 'engine-audio-player', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
          processorOptions: { buffer: ctx.module.blHeap().buffer, ptr, capacity, channels },
        });
        output.node.port.onmessage = (event) => {
          lastPeak = event.data.peak;
        };
        output.node.connect(audio.destination);
        resume(audio);
      } catch (error) {
        console.warn('[browser-lite] audio not available:', error);
      }
    };

    ctx.module.onEngineAudio = (type, id, ptr, capacity, channels, sampleRate) => {
      if (type === 'start') startOutput(id, ptr, capacity, channels, sampleRate);
      else if (type === 'stop') stopOutput(id);
      else if (type === 'close') {
        stopOutput(id);
        // The worklet may still be reading
        setTimeout(() => {
          if (!ctx.signal.aborted) ctx.module._free(ptr);
        }, STOP_DELAY_MS);
      }
    };
    ctx.onUserGesture(gesture);
    ctx.debugState('audio', () => ({
      state: (context as AudioContext | null)?.state ?? 'none',
      outputs: outputs.size,
      peak: lastPeak,
    }));
    ctx.signal.addEventListener('abort', () => {
      clearTimeout(idleTimer);
      for (const id of [...outputs.keys()]) stopOutput(id);
      (context as AudioContext | null)?.close().catch(() => {});
    });
  }
}
