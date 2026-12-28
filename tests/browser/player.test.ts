// Playback in Chromium with real Web Audio. The test listens at the end of the audio graph.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Player } from '../../src/app/player';
import type { RecordingInput } from '../../src/core/pipeline';
import { buildWavHeader, parseWavHeader } from '../../src/core/wavHeader';

/** A tone in 32-bit float, as the microphone writes it, at this level. */
function tone(name: string, seconds: number, level: number, hz = 440): RecordingInput {
  const samples = new Float32Array(48000 * seconds).map((_, i) => level * Math.sin((2 * Math.PI * hz * i) / 48000));
  const header = buildWavHeader({ audioFormat: 3, sampleRate: 48000, numChannels: 1, bitsPerSample: 32, blockAlign: 4 }, samples.byteLength);
  const blob = new File([header, samples.buffer], name);
  return { files: [{ name, blob, header: parseWavHeader(header.buffer, blob.size), startedAtMs: 0 }] };
}

let ear: AnalyserNode | undefined;
let player: Player;

beforeEach(async () => {
  // Without a click on the page the browser plays nothing.
  await userEvent.click(document.body);
  const real = Object.getOwnPropertyDescriptor(BaseAudioContext.prototype, 'destination')!.get!;
  vi.spyOn(BaseAudioContext.prototype, 'destination', 'get').mockImplementation(function (this: AudioContext) {
    if (!ear) (ear = this.createAnalyser()).connect(real.call(this) as AudioNode);
    return ear as unknown as AudioDestinationNode;
  });
  player = new Player();
});

afterEach(() => {
  player.stop();
  ear = undefined;
  vi.restoreAllMocks();
});

/** The loudest sample of the moment. */
function heard(): number {
  if (!ear) return 0;
  const now = new Float32Array(ear.fftSize);
  ear.getFloatTimeDomainData(now);
  return now.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
}

it('plays a very quiet 32-bit float recording audibly, and falls silent when it is stopped', async () => {
  await player.press('a', tone('a.wav', 25, 0.0005));
  expect(player.playing).toEqual({ key: 'a', fromSec: 0, toSec: 10 });
  await vi.waitFor(() => expect(heard()).toBeGreaterThan(0.1));
  expect(heard()).toBeLessThanOrEqual(0.61);
  player.stop();
  expect(player.playing).toBeUndefined();
  // A suspended context plays nothing and leaves the sound device alone.
  await vi.waitFor(() => expect(ear!.context.state).toBe('suspended'));
});

it('leaves the sound device alone after the end of a stretch, and plays again', async () => {
  const b = tone('b.wav', 1, 0.1);
  await player.press('b', b);
  await vi.waitFor(() => expect(ear!.context.state).toBe('suspended'), { timeout: 4000 });
  await player.press('b', b);
  await vi.waitFor(() => expect([ear!.context.state, heard() > 0.1]).toEqual(['running', true]));
});

it('reads only the ten seconds it plays', async () => {
  const a = tone('a.wav', 60, 0.1);
  const { blob } = a.files[0]!;
  const slice = vi.spyOn(blob, 'slice');
  const whole = vi.spyOn(blob, 'arrayBuffer');
  await player.press('a', a);
  await player.press('a', a);
  expect(player.playing).toEqual({ key: 'a', fromSec: 10, toSec: 20 });
  const [header, bytes] = [a.files[0]!.header.dataOffset, 10 * 48000 * 4];
  expect(slice.mock.calls).toEqual([[header, header + bytes], [header + bytes, header + 2 * bytes]]);
  expect(whole).not.toHaveBeenCalled();
});

it('plays 24-bit recordings with two channels', async () => {
  const [rate, seconds] = [48000, 2];
  const data = new DataView(new ArrayBuffer(rate * seconds * 6));
  for (let i = 0; i < rate * seconds * 2; i++) {
    const v = Math.round(0.001 * 0x7fffff * Math.sin((2 * Math.PI * 440 * (i >> 1)) / rate));
    data.setUint8(i * 3, v & 0xff);
    data.setInt16(i * 3 + 1, v >> 8, true);
  }
  const header = buildWavHeader({ audioFormat: 1, sampleRate: rate, numChannels: 2, bitsPerSample: 24, blockAlign: 6 }, data.byteLength);
  const blob = new File([header, data.buffer as ArrayBuffer], 'a.wav');
  await player.press('a', { files: [{ name: 'a.wav', blob, header: parseWavHeader(header.buffer, blob.size), startedAtMs: 0 }] });
  expect(player.error).toBeUndefined();
  await vi.waitFor(() => expect(heard()).toBeGreaterThan(0.1));
});

it('plays the next ten seconds with each press, and starts over after the last', async () => {
  const a = tone('a.wav', 25, 0.1);
  const played = [];
  for (let i = 0; i < 4; i++) {
    await player.press('a', a);
    played.push([player.playing!.fromSec, player.playing!.toSec]);
  }
  expect(played).toEqual([[0, 10], [10, 20], [20, 25], [0, 10]]);
});

it('stops one recording for another, and starts the first one again from its beginning', async () => {
  const a = tone('a.wav', 25, 0.1);
  await player.press('a', a);
  await player.press('b', tone('b.wav', 1, 0.1));
  expect(player.playing).toEqual({ key: 'b', fromSec: 0, toSec: 1 });
  await vi.waitFor(() => expect(player.playing).toBeUndefined(), { timeout: 4000 });
  await player.press('a', a);
  expect(player.playing).toEqual({ key: 'a', fromSec: 0, toSec: 10 });
});

it('plays only the last of two recordings that are pressed at once', async () => {
  await Promise.all([player.press('a', tone('a.wav', 25, 0.1)), player.press('b', tone('b.wav', 25, 0.1))]);
  expect(player.playing).toMatchObject({ key: 'b' });
});

it('says that the microphone is gone when the recording cannot be read', async () => {
  const a = tone('a.wav', 5, 0.1);
  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle('gone.wav', { create: true });
  const w = await handle.createWritable();
  await w.write(a.files[0]!.blob);
  await w.close();
  a.files[0]!.blob = await handle.getFile();
  await root.removeEntry('gone.wav');
  await player.press('a', a);
  expect(player.playing).toBeUndefined();
  expect(player.error).toEqual({ key: 'a', text: expect.stringMatching(/no longer reachable/) });
});

/** The pitch of what is heard, in Hz. */
function pitch(): number {
  const bins = new Float32Array(ear!.frequencyBinCount);
  ear!.getFloatFrequencyData(bins);
  return (bins.indexOf(Math.max(...bins)) * ear!.context.sampleRate) / ear!.fftSize;
}

it('plays a gap in the second file from its place on the clock, up to its end, and then again', async () => {
  // 440 Hz for 20 s, a break of 5 s, then 880 Hz: on the clock the gap starts at 27 s, in the audio at 22 s.
  const [a, b] = [tone('a.wav', 20, 0.1), tone('b.wav', 30, 0.1, 880)];
  const both: RecordingInput = { files: [a.files[0]!, { ...b.files[0]!, startedAtMs: 25_000 }] };
  const gap = { atSec: 27, lengthSec: 15 };
  const played = [];
  for (let i = 0; i < 3; i++) {
    await player.press('x', both, gap);
    played.push([player.playing!.fromSec, player.playing!.toSec]);
  }
  expect(played).toEqual([[27, 37], [37, 42], [27, 37]]);
  await vi.waitFor(() => expect([Math.abs(pitch() - 880) < 60, Math.abs(pitch() - 440) < 60]).toEqual([true, false]));
  await player.press('x', both, { atSec: 2, lengthSec: 15 });
  expect(player.playing).toMatchObject({ fromSec: 2, toSec: 12 });
  await vi.waitFor(() => expect(Math.abs(pitch() - 440)).toBeLessThan(60));
  expect(player.nextSec('x', 50)).toBe(0);
  await player.press('x', both);
  expect(player.playing).toMatchObject({ fromSec: 0, toSec: 10 });
});

it('plays a gap without a length on to the end of the recording', async () => {
  const a = tone('a.wav', 25, 0.1);
  const played = [];
  for (let i = 0; i < 3; i++) {
    await player.press('a', a, { atSec: 12 });
    played.push([player.playing!.fromSec, player.playing!.toSec]);
  }
  expect(played).toEqual([[12, 22], [22, 25], [12, 22]]);
});
