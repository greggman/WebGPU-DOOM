// AudioWorklet processor: runs the OPL music synth on the audio thread so the
// main thread pays nothing for music (it was ~25% of a core through the old
// ScriptProcessorNode). GENMIDI arrives once via processorOptions; each track's
// MUS score arrives as a port message. Output is mono; generate() fills whatever
// block size the audio system hands us (typically 128 frames).

import { MusicPlayer } from './music.js';

// AudioWorkletGlobalScope declarations (not in the DOM lib).
declare const sampleRate: number;
declare function registerProcessor(name: string, ctor: unknown): void;
declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor();
}

interface PlayMsg { type: 'play'; score: ArrayBuffer; loop: boolean }
interface StopMsg { type: 'stop' }
interface PauseMsg { type: 'pause' }
interface ResumeMsg { type: 'resume' }
type WorkletMsg = PlayMsg | StopMsg | PauseMsg | ResumeMsg;

class MusicProcessor extends AudioWorkletProcessor {
  private player: MusicPlayer;

  constructor(options: { processorOptions: { genmidi: Uint8Array } }) {
    super();
    this.player = new MusicPlayer(options.processorOptions.genmidi, sampleRate);
    this.port.onmessage = (e: MessageEvent<WorkletMsg>): void => {
      const m = e.data;
      switch (m.type) {
        case 'play': this.player.play({ score: new Uint8Array(m.score), instruments: [] }, m.loop); break;
        case 'stop': this.player.stop(); break;
        case 'pause': this.player.pause(); break;
        case 'resume': this.player.resume(); break;
      }
    };
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const ch = outputs[0]?.[0];
    if (ch) this.player.generate(ch);
    return true; // keep the processor alive across track changes
  }
}

registerProcessor('music-processor', MusicProcessor);
