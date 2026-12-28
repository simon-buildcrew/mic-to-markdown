import { describe, expect, it } from 'vitest';
import { audible, partsOf, partsOfStretch } from '../../src/app/player';
import type { RecordingInput } from '../../src/core/pipeline';
import { parseWavHeader } from '../../src/core/wavHeader';
import { buildWav } from '../fixtures/wav';

const RATE = 8000;
const speech = (level: number, sec = 10) => new Float32Array(sec * RATE).map((_, i) => level * Math.sin((2 * Math.PI * 200 * i) / RATE));
const rms = (x: Float32Array, from = 0, to = x.length) => Math.sqrt(x.subarray(from, to).reduce((n, v) => n + v * v, 0) / (to - from));
const peak = (x: Float32Array) => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);

describe('audible', () => {
  it.each([0.0002, 0.01, 0.3, 5])('brings speech recorded at %s to the same level, and never above 0.6', (level) => {
    const [out] = audible([speech(level)], RATE);
    expect(rms(out!)).toBeGreaterThan(0.08);
    expect(rms(out!)).toBeLessThan(0.12);
    expect(peak(out!)).toBeLessThan(0.6001);
  });

  it('raises quiet speech also when a loud knock comes before it, and keeps the knock below the limit', () => {
    const samples = speech(0.002);
    for (let i = 0; i < RATE / 100; i++) samples[i] = i % 2 ? 1 : -1;
    const [out] = audible([samples], RATE);
    expect(rms(out!, RATE)).toBeGreaterThan(0.08);
    expect(peak(out!)).toBeLessThan(0.6001);
  });

  it('raises short speech in a silent stretch', () => {
    const samples = new Float32Array(10 * RATE);
    samples.set(speech(0.002, 0.5), 4 * RATE);
    expect(rms(audible([samples], RATE)[0]!, 4 * RATE, 4.5 * RATE)).toBeGreaterThan(0.08);
  });

  it('is not misled by a constant offset, leaves silence silent, and drops values that are no numbers', () => {
    const [out] = audible([speech(0.002).map((v) => v + 0.2)], RATE);
    const mean = out!.reduce((n, v) => n + v, 0) / out!.length;
    expect(rms(out!.map((v) => v - mean))).toBeGreaterThan(0.08);
    expect(peak(audible([new Float32Array(RATE)], RATE)[0]!)).toBe(0);
    const broken = speech(0.1);
    broken[5] = NaN;
    broken[6] = Infinity;
    expect(audible([broken], RATE)[0]!.every(Number.isFinite)).toBe(true);
    expect(rms(audible([broken], RATE)[0]!)).toBeGreaterThan(0.08);
  });

  it('keeps the balance of two channels', () => {
    const [left, right] = audible([speech(0.02), speech(0.01)], RATE);
    expect(rms(left!) / rms(right!)).toBeCloseTo(2, 1);
  });
});

describe('partsOf', () => {
  const file = (name: string, sec: number) => {
    const bytes = buildWav({ sampleRate: 100, frames: sec * 100 });
    return { name, blob: new Blob([bytes]), header: parseWavHeader(bytes.buffer, bytes.length), startedAtMs: 0 };
  };

  it('cuts a recording into stretches of ten seconds that go on across its files', () => {
    const recording: RecordingInput = { files: [file('a.wav', 15), file('b.wav', 8)] };
    expect(partsOf(recording).map((p) => [p.durationSec, p.ranges.map((r) => r.name)])).toEqual([[10, ['a.wav']], [10, ['a.wav', 'b.wav']], [3, ['b.wav']]]);
  });
});

describe('partsOfStretch', () => {
  const file = (name: string, sec: number, startSec: number) => {
    const bytes = buildWav({ sampleRate: 100, frames: Math.round(sec * 100) });
    return { name, blob: new Blob([bytes]), header: parseWavHeader(bytes.buffer, bytes.length), startedAtMs: startSec * 1000 };
  };

  it('finds the place on the clock in the audio, which has no breaks', () => {
    // On the clock b runs from 25 to 35 s and c from 40 s. Without the breaks, 27 s would be in b's last seconds.
    const recording: RecordingInput = { files: [file('a.wav', 20, 0), file('b.wav', 10, 25), file('c.wav', 30, 40)] };
    const [part] = partsOfStretch(recording, { atSec: 27, lengthSec: 5 });
    expect(part!.ranges.map((r) => [r.name, (r.startByte - 44) / 400, (r.endByte - 44) / 400])).toEqual([['b.wav', 2, 7]]);
    expect(partsOfStretch(recording, { atSec: 41, lengthSec: 5 })[0]!.ranges.map((r) => r.name)).toEqual(['c.wav']);
  });

  it('has no empty part at the end, whatever fraction of a second the stretch starts at', () => {
    for (let i = 0; i < 100; i++) {
      const recording: RecordingInput = { files: [file('a.wav', 1200 + i / 100, 0), file('b.wav', 1000, 1201 + i / 100)] };
      const parts = partsOfStretch(recording, { atSec: 1230, lengthSec: 840 });
      expect([parts.length, parts.at(-1)!.durationSec]).toEqual([84, 10]);
    }
  });
});
