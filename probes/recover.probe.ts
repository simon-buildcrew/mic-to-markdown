// One planned chunk sent live through the app's recovery (`recoverChunk`), with the app's planner, encoder and
// Gemini client: a refused chunk is halved, a stretch without words sent again, as in the app. Every request
// is recorded in the form `probes/transcribe.probe.ts` writes, so `probes/replay-recovery.mjs` can score it:
//
// - <out>/chunk-<n>.json: the chunk's first request;
// - <out>/request-<k>/chunk-0.json: the k-th further request, its `chunk` the piece sent;
// - <out>/run.json: the requests in order, the chunk's word count and its notes.
//
// Started by probes/recover.sh. PROBE_FIRST_CHUNK names the chunk; PROBE_MAX_AUDIO_MIN caps the audio of all
// requests together, and the run fails before a request that would pass it.

import coreURL from '@ffmpeg/core?url';
import wasmURL from '@ffmpeg/core/wasm?url';
import { it } from 'vitest';
import { commands } from 'vitest/browser';
import { ChunkEncoder } from '../src/core/ffmpegWorker';
import type { FetchFn } from '../src/core/geminiClient';
import { geminiTranscriber, notesOf, recoverChunk, type PipelineDeps } from '../src/core/pipeline';
import { parseWavHeader, planChunks } from '../src/core/wavHeader';

declare const __PROBE__: {
  audio: string;
  out: string;
  chunkSec: number;
  overlapSec: number;
  firstChunk: number;
  maxAudioMin: number;
  vocabulary: string[];
  live: boolean;
  apiKey: string;
};

const HOURS = 3600 * 1000;

it(
  'recover',
  async () => {
    const p = __PROBE__;
    if (!p.audio || !p.out || !p.live || !p.apiKey || !p.maxAudioMin) {
      throw new Error('a recovery probe is live only: it needs PROBE_AUDIO, PROBE_OUT, GEMINI_PROBE_KEY and PROBE_MAX_AUDIO_MIN');
    }
    const name = p.audio.split('/').pop()!;
    const blob = await (await fetch(`/@fs${p.audio}`)).blob();
    const header = parseWavHeader(await blob.slice(0, 65536).arrayBuffer(), blob.size, name);
    const all = planChunks([{ name, format: header, dataOffset: header.dataOffset, dataSize: header.dataSize, wallStartSec: 0 }], p.chunkSec, p.overlapSec);
    const chunk = all[p.firstChunk];
    if (!chunk) throw new Error(`the audio has ${all.length} chunks, not ${p.firstChunk + 1}`);

    const encoder = new ChunkEncoder({ coreURL, wasmURL });
    const requests: { k: number; startSec: number; durationSec: number; words?: number; error?: string; attempts: number }[] = [];
    let sentMin = 0;
    const deps: PipelineDeps = {
      encode: (wav, signal) => encoder.encode(wav, signal),
      transcribe: async (mp3, piece, signal, attempts) => {
        const k = requests.length;
        if (sentMin + piece.durationSec / 60 > p.maxAudioMin) throw new Error(`audio cap of ${p.maxAudioMin} min reached before request ${k}`);
        sentMin += piece.durationSec / 60;
        const responses: { status: number; at: string; headers: Record<string, string>; body: string }[] = [];
        const recordingFetch: FetchFn = async (url, init) => {
          const res = await fetch(url, init);
          responses.push({ status: res.status, at: new Date().toISOString(), headers: Object.fromEntries(res.headers.entries()), body: await res.clone().text() });
          return res;
        };
        const record: Record<string, unknown> = { index: 0, of: 1, audio: name, durationSec: piece.durationSec, chunk: piece, vocabulary: p.vocabulary, mp3Bytes: mp3.byteLength };
        const entry: (typeof requests)[number] = { k, startSec: piece.startSec, durationSec: piece.durationSec, attempts: 0 };
        requests.push(entry);
        const t1 = performance.now();
        try {
          const words = await geminiTranscriber({ apiKey: p.apiKey, customVocabulary: p.vocabulary }, recordingFetch)(mp3, piece, signal, attempts);
          record.words = words;
          entry.words = words.length;
          return words;
        } catch (e) {
          record.error = String(e);
          entry.error = String(e).slice(0, 120);
          throw e;
        } finally {
          record.requestMs = Math.round(performance.now() - t1);
          record.responses = responses;
          entry.attempts = responses.length;
          const path = k === 0 ? `${p.out}/chunk-${p.firstChunk}.json` : `${p.out}/request-${k}/chunk-0.json`;
          await commands.writeFile(path, JSON.stringify(record, null, 2));
        }
      },
      writeTranscript: async () => {},
      store: { read: async () => null, write: async () => {} },
      now: () => new Date(),
    };

    try {
      const { cw, holes } = await recoverChunk(chunk, { blobs: new Map([[name, blob]]), overlapSec: p.overlapSec, deps, policy: 'generous' });
      const notes = notesOf(chunk, p.firstChunk, cw.words.length === 0, holes).map((g) => ({ atSec: chunk.startSec + g.fromSec, lengthSec: Math.round(g.toSec - g.fromSec), text: g.text }));
      await commands.writeFile(`${p.out}/run.json`, JSON.stringify({ chunk, audioMinSent: sentMin, requests, words: cw.words.length, mayRepeat: cw.mayRepeat.length, notes }, null, 2));
    } catch (e) {
      await commands.writeFile(`${p.out}/run.json`, JSON.stringify({ chunk, audioMinSent: sentMin, requests, error: String(e) }, null, 2));
      throw e;
    } finally {
      encoder.terminate();
    }
  },
  6 * HOURS,
);
