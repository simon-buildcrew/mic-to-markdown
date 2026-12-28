// Runs the real single-threaded ffmpeg.wasm in Chromium on a synthetic 32-bit float WAV, the format the mic
// records, and checks what the spec's filter chain is there for: loud peaks above full scale come down without
// clipping, and a quiet speaker is lifted.

import coreURL from '@ffmpeg/core?url';
import wasmURL from '@ffmpeg/core/wasm?url';
import { FFFSType, FFmpeg } from '@ffmpeg/ffmpeg';
import { describe, expect, it } from 'vitest';
import { ChunkEncoder, ffmpegArgs } from '../../src/core/ffmpegWorker';
import { buildWavHeader } from '../../src/core/wavHeader';

const SR = 48000;
const SECONDS = 60;

/** 0-20 s a 440 Hz tone peaking at 2.0 (+6 dBFS), 20-40 s the same tone at 0.01 (-40 dBFS), 40-60 s at 0.3; again for each further minute. */
function testWav(minutes = 1): Blob {
  const samples = new Float32Array(SR * SECONDS);
  for (let i = 0; i < samples.length; i++) {
    const t = i / SR;
    const amp = t < 20 ? 2.0 : t < 40 ? 0.01 : 0.3;
    samples[i] = amp * Math.sin(2 * Math.PI * 440 * t);
  }
  const header = buildWavHeader({ audioFormat: 3, sampleRate: SR, numChannels: 1, bitsPerSample: 32, blockAlign: 4 }, samples.byteLength * minutes);
  const minute = new Blob([samples.buffer]);
  return new Blob([header, ...Array<Blob>(minutes).fill(minute)], { type: 'audio/wav' });
}

const rms = (x: Float32Array) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);
const db = (ratio: number) => 20 * Math.log10(ratio);

/**
 * Decodes an MP3 back to 32-bit float samples with a separate ffmpeg instance. `stream` is ffmpeg's description
 * of the MP3's audio stream, such as "Audio: mp3, 16000 Hz, mono, fltp, 64 kb/s".
 */
async function decode(mp3: Uint8Array): Promise<{ samples: Float32Array; stream: string }> {
  const ff = new FFmpeg();
  const log: string[] = [];
  ff.on('log', ({ message }) => log.push(message));
  await ff.load({ coreURL, wasmURL });
  await ff.writeFile('in.mp3', mp3);
  await ff.exec(['-i', 'in.mp3', '-f', 'f32le', 'out.raw']);
  const raw = (await ff.readFile('out.raw')) as Uint8Array;
  ff.terminate();
  const stream = log.find((l) => /Stream #0:0.*Audio:/.test(l)) ?? '';
  return { samples: new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4), stream };
}

// The core is private to the encoder; these tests reach into it to compare commands, and to plant what a failed run can
// leave behind, since no public call produces that state on purpose.
const coreOf = (e: ChunkEncoder) => (e as unknown as { ff: FFmpeg }).ff;

describe('ChunkEncoder in Chromium', () => {
  it('turns a 32-bit float WAV into a mono 16 kHz MP3 that tames the peaks and lifts the quiet part', async () => {
    const encoder = new ChunkEncoder({ coreURL, wasmURL });
    const mp3 = await encoder.encode(testWav());
    encoder.terminate();

    // 64 kbit/s for 60 s is 480 000 bytes; allow for the container and encoder padding.
    expect(mp3.byteLength).toBeGreaterThan(440_000);
    expect(mp3.byteLength).toBeLessThan(520_000);

    const { samples: out, stream } = await decode(mp3);
    // Decoded without resampling, so the sample counts below are the MP3's own 16 kHz.
    expect(stream).toMatch(/Audio: mp3.*16000 Hz, mono/);
    const at = (s: number) => Math.round(s * 16000);
    expect(out.length / 16000).toBeGreaterThan(59.5);
    expect(out.length / 16000).toBeLessThan(60.5);

    // The loud stretch (skipping the first seconds, where the normalizer's window is still filling).
    const loud = out.subarray(at(5), at(18));
    const peak = loud.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    expect(peak).toBeLessThanOrEqual(1.0);
    // A clipped sine shows runs of equal samples at its top; an unclipped one at 16 kHz does not.
    let run = 0;
    let longest = 0;
    for (let i = 1; i < loud.length; i++) {
      run = Math.abs(loud[i]!) > 0.98 * peak && loud[i] === loud[i - 1] ? run + 1 : 0;
      longest = Math.max(longest, run);
    }
    expect(longest).toBeLessThan(3);

    // The quiet stretch, away from both edges: input RMS is 0.01 / sqrt(2).
    const quiet = out.subarray(at(25), at(35));
    expect(db(rms(quiet) / (0.01 / Math.SQRT2))).toBeGreaterThanOrEqual(15);
  }, 120_000);

  it('reads the recording in few large requests, and the MP3 is the same as with small ones', async () => {
    // ffmpeg reads the Blob inside its worker, so the counting has to happen there.
    const reads: number[] = [];
    const channel = new BroadcastChannel('reads');
    channel.onmessage = (e: MessageEvent<number>) => void reads.push(e.data);
    const counting = `{ const channel = new BroadcastChannel('reads'); const read = FileReaderSync.prototype.readAsArrayBuffer;
      FileReaderSync.prototype.readAsArrayBuffer = function (blob) { channel.postMessage(blob.size); return read.call(this, blob); }; }\n`;
    const core = URL.createObjectURL(new Blob([counting, await (await fetch(coreURL)).text()], { type: 'text/javascript' }));
    const encoder = new ChunkEncoder({ coreURL: core, wasmURL: new URL(wasmURL, location.href).href });
    const wav = testWav();
    const mp3 = await encoder.encode(wav);
    const total = () => reads.reduce((sum, n) => sum + n, 0);
    await expect.poll(total).toBeGreaterThanOrEqual(wav.size);
    expect(reads.length).toBeLessThanOrEqual(5);

    const ff = coreOf(encoder);
    await ff.createDir('/in');
    await ff.mount(FFFSType.WORKERFS, { blobs: [{ name: 'chunk.wav', data: wav }] }, '/in');
    reads.length = 0;
    const args = ffmpegArgs('/in/chunk.wav', '/out.mp3');
    expect(await ff.exec(args.slice(args.indexOf('-i')))).toBe(0);
    const small = (await ff.readFile('/out.mp3')) as Uint8Array;
    encoder.terminate();
    await expect.poll(() => reads.length).toBeGreaterThan(300);
    channel.close();
    expect(small.length).toBe(mp3.length);
    expect(small.every((v, i) => v === mp3[i])).toBe(true);
  }, 120_000);

  it('can encode a second chunk with the same encoder, so the mount is cleaned up between chunks', async () => {
    const encoder = new ChunkEncoder({ coreURL, wasmURL });
    const a = await encoder.encode(testWav());
    const b = await encoder.encode(testWav());
    encoder.terminate();
    expect(b.byteLength).toBe(a.byteLength);
  }, 120_000);

  it('stops encoding when cancelled, and the same encoder works again afterwards', async () => {
    const encoder = new ChunkEncoder({ coreURL, wasmURL });
    const long = testWav(40);
    await encoder.encode(testWav()); // loads the core, so the timings below are encoding only
    let t0 = performance.now();
    await encoder.encode(long);
    const full = performance.now() - t0;
    // The abort below must land while ffmpeg is still encoding.
    expect(full).toBeGreaterThan(1000);

    const controller = new AbortController();
    t0 = performance.now();
    const running = encoder.encode(long, controller.signal);
    setTimeout(() => controller.abort(), 300);
    // Compared as a string: a failure message holding the 40-minute MP3 is too large for vitest's browser channel.
    const outcome = await running.then(
      () => 'finished',
      (e: unknown) => String(e),
    );
    expect(outcome).toMatch(/abort/i);
    // Rejecting only after ffmpeg finished would take the full time.
    expect(performance.now() - t0).toBeLessThan(full / 2);

    const mp3 = await encoder.encode(testWav());
    encoder.terminate();
    expect(mp3.byteLength).toBeGreaterThan(440_000);
  }, 120_000);

  // ffmpeg.wasm overwrites an existing output file even without -y; this keeps that true for the command.
  it('overwrites an MP3 that an earlier failed run left in the core', async () => {
    const encoder = new ChunkEncoder({ coreURL, wasmURL });
    await encoder.encode(testWav());
    await coreOf(encoder).writeFile('/out.mp3', new Uint8Array([1, 2, 3]));
    const mp3 = await encoder.encode(testWav());
    encoder.terminate();
    expect(mp3.byteLength).toBeGreaterThan(440_000);
  }, 120_000);

  it('starts a fresh core after a failure, so one failed chunk does not fail every later one', async () => {
    const encoder = new ChunkEncoder({ coreURL, wasmURL });
    await encoder.encode(testWav());
    await coreOf(encoder).createDir('/in');
    const failed = await encoder.encode(testWav()).then(
      () => 'finished',
      (e: unknown) => String(e),
    );
    expect(failed).not.toBe('finished');
    const mp3 = await encoder.encode(testWav());
    encoder.terminate();
    expect(mp3.byteLength).toBeGreaterThan(440_000);
  }, 120_000);
});
