// Encodes one chunk of WAV audio into the MP3 that is sent to Gemini, with single-threaded ffmpeg.wasm. The
// multi-threaded core needs cross-origin isolation headers, which GitHub Pages cannot set.

import { FFmpeg, FFFSType } from '@ffmpeg/ffmpeg';

/**
 * The most bytes ffmpeg reads from the recording at once, and the largest value its WAV reader accepts. Without it
 * ffmpeg asks for 32 KB at a time, about 4,900 requests for a 14-minute chunk. With the microphone attached to a phone
 * by USB such a chunk took three to five minutes.
 */
export const READ_BYTES = 4 * 1024 * 1024;

/**
 * The spec's command: remove rumble below 80 Hz, even out loud and quiet speakers (dynaudnorm, at most 20 dB
 * of gain from m=10), then mono 16 kHz MP3 at 64 kbit/s.
 */
export function ffmpegArgs(input: string, output: string): string[] {
  return [
    '-max_size', String(READ_BYTES),
    '-i', input,
    '-af', 'highpass=f=80,dynaudnorm=f=150:g=15:p=0.9:m=10',
    '-ac', '1',
    '-ar', '16000',
    '-c:a', 'libmp3lame',
    '-b:a', '64k',
    output,
  ];
}

const IN_DIR = '/in';
const OUT_FILE = '/out.mp3';
/** ffmpeg's last log lines go into the error message when it exits with an error. */
const LOG_LINES_KEPT = 20;

/**
 * Loads the ffmpeg core once and reuses it for every chunk.
 *
 * The chunk is mounted with WORKERFS rather than copied in with writeFile: a 14-minute chunk of the mic's
 * 32-bit float audio is about 160 MB, and WORKERFS reads it from the Blob as ffmpeg asks for it, so it never
 * occupies the core's 2 GiB heap. WORKERFS is read-only, so the MP3 is written outside the mount.
 */
export class ChunkEncoder {
  private ff: FFmpeg | null = null;
  private log: string[] = [];

  constructor(private readonly urls: { coreURL: string; wasmURL: string }) {}

  async encode(wav: Blob, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    // ffmpeg.wasm's own signal option only rejects the promise; the worker keeps encoding. Terminating the
    // worker is what stops it, and the next encode loads a fresh one.
    const stop = () => this.terminate();
    signal?.addEventListener('abort', stop, { once: true });
    try {
      const ff = await this.load();
      signal?.throwIfAborted();
      this.log = [];
      await ff.createDir(IN_DIR);
      await ff.mount(FFFSType.WORKERFS, { blobs: [{ name: 'chunk.wav', data: wav }] }, IN_DIR);
      try {
        const code = await ff.exec(ffmpegArgs(`${IN_DIR}/chunk.wav`, OUT_FILE));
        if (code !== 0) throw new Error(`ffmpeg exited with ${code}:\n${this.log.join('\n')}`);
        const mp3 = (await ff.readFile(OUT_FILE)) as Uint8Array;
        await ff.deleteFile(OUT_FILE);
        return mp3;
      } finally {
        if (this.ff === ff) {
          await ff.unmount(IN_DIR);
          await ff.deleteDir(IN_DIR);
        }
      }
    } catch (e) {
      // A failed run can leave its mount or directory in the core's file system, where it would fail every
      // later chunk; the next encode loads a fresh core instead.
      this.terminate();
      if (signal?.aborted) throw signal.reason;
      throw e;
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  }

  terminate(): void {
    this.ff?.terminate();
    this.ff = null;
  }

  private async load(): Promise<FFmpeg> {
    if (this.ff) return this.ff;
    const ff = new FFmpeg();
    ff.on('log', ({ message }) => {
      this.log.push(message);
      if (this.log.length > LOG_LINES_KEPT) this.log.shift();
    });
    await ff.load(this.urls);
    this.ff = ff;
    return ff;
  }
}
