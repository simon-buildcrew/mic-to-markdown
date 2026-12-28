// Plays a recording ten seconds at a time: from its start, so that the user can tell which one it is, or from a place
// without words, to hear whether something was said there.

import { errorText } from '../core/errorText';
import { isGone, MIC_UNREACHABLE } from '../core/fs';
import { segmentsOf, type RecordingInput } from '../core/pipeline';
import { fromWall } from '../core/transcript';
import { chunkBlob, planChunks, subChunk, type Chunk } from '../core/wavHeader';

const PART_SEC = 10;

/** The level that speech is brought to, as a root mean square; 1 is the loudest a speaker plays. */
const TARGET_LEVEL = 0.1;
/** 60 dB. The microphone records 32-bit float without setting a level, so speech can be far below what is audible. */
const MAX_GAIN = 1000;
/** Louder samples are pressed together, up to the limit: a knock in a quiet recording must not hurt. */
const KNEE = 0.35;
const LIMIT = 0.6;
const WINDOW_SEC = 0.05;

const limited = (v: number) => (Math.abs(v) <= KNEE ? v : Math.sign(v) * (KNEE + (LIMIT - KNEE) * Math.tanh((Math.abs(v) - KNEE) / (LIMIT - KNEE))));

/**
 * The samples of each channel at a level that is easy to hear, whatever level they were recorded at. The level is
 * taken from the louder moments, not from the loudest sample, which can be a knock.
 */
export function audible(channels: Float32Array[], sampleRate: number): Float32Array<ArrayBuffer>[] {
  const clean = channels.map((samples) => {
    const finite = new Float32Array(samples.length).map((_, i) => (Number.isFinite(samples[i]) ? samples[i]! : 0));
    // An offset is inaudible, but would count as sound.
    const mean = finite.reduce((n, v) => n + v, 0) / (finite.length || 1);
    return finite.map((v) => v - mean);
  });
  const size = Math.max(1, Math.round(WINDOW_SEC * sampleRate));
  const levels: number[] = [];
  for (const samples of clean) {
    for (let at = 0; at < samples.length; at += size) {
      const window = samples.subarray(at, at + size);
      levels.push(Math.sqrt(window.reduce((n, v) => n + v * v, 0) / window.length));
    }
  }
  levels.sort((a, b) => b - a);
  // Speech of half a second in ten counts; a knock is shorter.
  const level = levels[Math.floor(levels.length * 0.04)] || levels[0] || 0;
  const gain = level > 0 ? Math.min(MAX_GAIN, TARGET_LEVEL / level) : 1;
  return clean.map((samples) => samples.map((v) => limited(v * gain)));
}

/** The recording in stretches of ten seconds, which go on across its files. */
export const partsOf = (recording: RecordingInput): Chunk[] => planChunks(segmentsOf(recording), PART_SEC, 0);

/** A stretch of a recording, from a time on the clock since its start. Without a length it goes on to the end. */
export interface Stretch {
  atSec: number;
  lengthSec?: number;
}

/** A stretch in parts of ten seconds. */
export function partsOfStretch(recording: RecordingInput, { atSec, lengthSec = Infinity }: Stretch): Chunk[] {
  // One chunk for all files, or one for each format when the files differ in it.
  const all = planChunks(segmentsOf(recording), Number.MAX_SAFE_INTEGER / 1e6, 0);
  const chunk = all.findLast((c) => c.ranges[0]!.wallStartSec <= atSec) ?? all[0]!;
  // A place at the very end would leave nothing to play.
  const from = Math.min(fromWall(chunk, atSec), Math.max(0, chunk.durationSec - 1));
  const to = Math.min(from + lengthSec, chunk.durationSec);
  // Without the tolerance a rounding error could add a part of no length.
  return Array.from({ length: Math.max(1, Math.ceil((to - from) / PART_SEC - 1e-6)) }, (_, i) => subChunk(chunk, from + i * PART_SEC, Math.min(from + (i + 1) * PART_SEC, to)));
}

const positionOf = (key: string, stretch?: Stretch) => (stretch ? `${key} ${stretch.atSec}` : key);

/** Sends `change` when what is playing changes. */
export class Player extends EventTarget {
  /** The stretch that is playing, in seconds from the start of the recording. */
  playing?: { key: string; fromSec: number; toSec: number };
  error?: { key: string; text: string };
  /** What the last press played: a recording or a stretch of it, and which of its parts of ten seconds, counted from 0. */
  private last?: { of: string; part: number };
  private context?: AudioContext;
  private source?: AudioBufferSourceNode;
  /** Counts the presses, so that a slow read does not start after a later press. */
  private presses = 0;

  /** Plays the start of a recording or stretch, and with each further press its next ten seconds; after the last, the start. */
  async press(key: string, recording: RecordingInput, stretch?: Stretch): Promise<void> {
    this.stop();
    const press = this.presses;
    const parts = stretch ? partsOfStretch(recording, stretch) : partsOf(recording);
    const of = positionOf(key, stretch);
    const part = this.last?.of === of ? (this.last.part + 1) % parts.length : 0;
    this.last = { of, part };
    try {
      // Made during the click: without one the browser keeps it silent.
      const context = (this.context ??= new AudioContext());
      void context.resume();
      const wav = await chunkBlob(new Map(recording.files.map((f) => [f.name, f.blob])), parts[part]!).arrayBuffer();
      const decoded = await context.decodeAudioData(wav);
      if (press !== this.presses) return;
      const channels = audible(Array.from({ length: decoded.numberOfChannels }, (_, i) => decoded.getChannelData(i)), decoded.sampleRate);
      channels.forEach((samples, i) => decoded.copyToChannel(samples, i));
      const source = context.createBufferSource();
      source.buffer = decoded;
      source.connect(context.destination);
      source.onended = () => {
        if (press === this.presses) this.stop();
      };
      source.start();
      this.source = source;
      const fromSec = (stretch?.atSec ?? 0) + part * PART_SEC;
      this.playing = { key, fromSec, toSec: Math.round(fromSec + parts[part]!.durationSec) };
    } catch (e) {
      if (press !== this.presses) return;
      this.last = undefined;
      void this.context?.suspend();
      this.error = { key, text: isGone(e) ? MIC_UNREACHABLE : `This recording cannot be played: ${errorText(e)}` };
    }
    this.dispatchEvent(new Event('change'));
  }

  /** Where the next press of this recording starts, in seconds. A stretch that was played does not count. */
  nextSec(key: string, durationSec: number): number {
    const next = this.last?.of === key ? (this.last.part + 1) * PART_SEC : 0;
    return next < durationSec ? next : 0;
  }

  stop(): void {
    this.presses++;
    this.source?.stop();
    this.source = undefined;
    // A running context keeps the sound device awake, also in silence.
    void this.context?.suspend();
    const { playing, error } = this;
    this.playing = this.error = undefined;
    if (playing || error) this.dispatchEvent(new Event('change'));
  }
}
