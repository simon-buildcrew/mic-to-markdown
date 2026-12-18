// One probe run: cuts a WAV file into chunks with the app's planner, encodes each with the app's encoder and,
// when live, sends it to Gemini with the app's client. For every chunk it writes <out>/chunk-<n>.json with the
// chunk plan, the MP3 size, the raw response text and the parsed words, or the error.

import coreURL from '@ffmpeg/core?url';
import wasmURL from '@ffmpeg/core/wasm?url';
import { it } from 'vitest';
import { commands } from 'vitest/browser';
import { ChunkEncoder } from '../src/core/ffmpegWorker';
import { transcribeChunk, type FetchFn } from '../src/core/geminiClient';
import { chunkBlob, parseWavHeader, planChunks } from '../src/core/wavHeader';

declare const __PROBE__: {
  audio: string;
  out: string;
  chunkSec: number;
  overlapSec: number;
  firstChunk: number;
  maxChunks: number;
  /** The run stops before a chunk that would take the audio sent past this many minutes. */
  maxAudioMin: number;
  vocabulary: string[];
  /**
   * The client's attempts per chunk. 4 by default, as in the records of 2026-12-18, so a sweep of 10 chunks fits
   * the hour the test may run; the app makes 20.
   */
  maxAttempts: number;
  live: boolean;
  apiKey: string;
};

it('probe', async () => {
  const p = __PROBE__;
  if (!p.audio || !p.out) throw new Error('PROBE_AUDIO and PROBE_OUT are required');
  if (p.live && (!p.apiKey || !p.maxAudioMin)) throw new Error('a live run needs GEMINI_PROBE_KEY and PROBE_MAX_AUDIO_MIN');

  const name = p.audio.split('/').pop()!;
  const blob = await (await fetch(`/@fs${p.audio}`)).blob();
  const header = parseWavHeader(await blob.slice(0, 65536).arrayBuffer(), blob.size, name);
  const all = planChunks([{ name, format: header, dataOffset: header.dataOffset, dataSize: header.dataSize, wallStartSec: 0 }], p.chunkSec, p.overlapSec);
  const chunks = all.slice(p.firstChunk, p.firstChunk + p.maxChunks);
  const encoder = new ChunkEncoder({ coreURL, wasmURL });
  let sentMin = 0;

  for (const [k, chunk] of chunks.entries()) {
    const index = p.firstChunk + k;
    const record: Record<string, unknown> = { index, of: all.length, audio: name, durationSec: header.durationSec, chunk, vocabulary: p.vocabulary };
    const t0 = performance.now();
    const mp3 = await encoder.encode(chunkBlob(new Map([[name, blob]]), chunk));
    record.encodeMs = Math.round(performance.now() - t0);
    record.mp3Bytes = mp3.byteLength;

    if (p.live) {
      if (sentMin + chunk.durationSec / 60 > p.maxAudioMin) {
        record.skipped = `audio cap of ${p.maxAudioMin} min reached`;
        await commands.writeFile(`${p.out}/chunk-${index}.json`, JSON.stringify(record, null, 2));
        break;
      }
      sentMin += chunk.durationSec / 60;
      // `headers` holds what the browser lets a page read, so it shows whether the app could see a Retry-After.
      const responses: { status: number; at: string; headers: Record<string, string>; body: string }[] = [];
      const recordingFetch: FetchFn = async (url, init) => {
        const res = await fetch(url, init);
        const headers = Object.fromEntries(res.headers.entries());
        responses.push({ status: res.status, at: new Date().toISOString(), headers, body: await res.clone().text() });
        return res;
      };
      const t1 = performance.now();
      try {
        record.words = await transcribeChunk(mp3, { apiKey: p.apiKey, customVocabulary: p.vocabulary, maxAttempts: p.maxAttempts }, recordingFetch);
      } catch (e) {
        record.error = String(e);
      }
      record.requestMs = Math.round(performance.now() - t1);
      record.responses = responses;
    }
    await commands.writeFile(`${p.out}/chunk-${index}.json`, JSON.stringify(record, null, 2));
  }
  encoder.terminate();
  await commands.writeFile(`${p.out}/run.json`, JSON.stringify({ chunksPlanned: all.length, chunksRun: chunks.length, audioMinSent: sentMin, live: p.live }, null, 2));
});
