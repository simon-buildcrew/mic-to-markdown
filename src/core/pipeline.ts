// Runs one session from WAV files to a written transcript: plan the chunks, then per chunk cut, encode and
// transcribe, then assemble the words, write the transcript, and only then record the session in the state.
//
// The transcript is written before the state. A crash or cancel between the two leaves a transcript the state
// does not know about, which reconcileFromTranscripts repairs; the reverse order could mark a recording as
// transcribed with no transcript anywhere, and the cleanup would then delete it.

import { isNotFound, type DirHandle } from './fs';
import { renderMarkdown } from './markdown';
import type { StateStore } from './stateStore';
import { assembleTranscript, toWall, type ChunkWords, type LinkPolicy, type Word } from './transcript';
import type { Settings, State } from './types';
import { chunkBlob, planChunks, type Chunk, type Segment, type WavHeader } from './wavHeader';

export class TranscriptExistsError extends Error {
  constructor(readonly fileName: string) {
    super(`${fileName} already exists`);
  }
}

export interface SessionInput {
  id: string;
  /** In recording order. */
  files: { name: string; blob: Blob; header: WavHeader; startedAtMs: number }[];
}

export interface PipelineDeps {
  encode(wav: Blob, signal?: AbortSignal): Promise<Uint8Array>;
  /** Word times are seconds into the chunk's audio. */
  transcribe(mp3: Uint8Array, chunk: Chunk, signal?: AbortSignal): Promise<Word[]>;
  /** Throws TranscriptExistsError rather than replace a transcript, unless built to overwrite. */
  writeTranscript(fileName: string, text: string): Promise<void>;
  store: StateStore;
  now(): Date;
}

/**
 * A chunk whose last word ends more than this long before the chunk does gets a coverage note: the
 * transcription may have stopped early. A chunk with no words counts its whole length, so a short silent last
 * chunk gets none. The note is a hint for a person, not a failure; it does make the cleanup ask before deleting
 * the files that chunk covers.
 */
const COVERAGE_GAP_SEC = 60;

export async function transcribeSession(
  s: SessionInput,
  settings: Settings,
  deps: PipelineDeps,
  opts: { policy: LinkPolicy; model: string; signal?: AbortSignal },
): Promise<{ fileName: string }> {
  const { signal } = opts;
  const first = s.files[0];
  if (!first) throw new Error(`session ${s.id} has no files`);

  const segments: Segment[] = s.files.map((f) => ({
    name: f.name,
    format: f.header,
    dataOffset: f.header.dataOffset,
    dataSize: f.header.dataSize,
    wallStartSec: (f.startedAtMs - first.startedAtMs) / 1000,
  }));
  const blobs = new Map(s.files.map((f) => [f.name, f.blob]));
  const chunks = planChunks(segments, settings.chunkDurationSec, settings.chunkOverlapSec);

  const transcribed: ChunkWords[] = [];
  const warnings: { atSec: number; text: string }[] = [];
  /** The coverage note for each file a noted chunk covers. */
  const notes = new Map<string, string>();
  for (const [i, chunk] of chunks.entries()) {
    signal?.throwIfAborted();
    const mp3 = await deps.encode(chunkBlob(blobs, chunk), signal);
    signal?.throwIfAborted();
    const words = await deps.transcribe(mp3, chunk, signal);
    transcribed.push({ chunk, words });

    const lastEnd = Math.max(0, ...words.map((w) => w.endSec));
    if (chunk.durationSec - lastEnd > COVERAGE_GAP_SEC) {
      const text =
        words.length === 0
          ? `chunk ${i + 1} has no words; the transcription may have failed for it.`
          : `chunk ${i + 1} has no words in its last ${Math.round(chunk.durationSec - lastEnd)} s; the transcription may have stopped early.`;
      warnings.push({ atSec: toWall(chunk, lastEnd), text });
      for (const r of chunk.ranges) notes.set(r.name, notes.has(r.name) ? `${notes.get(r.name)} ${text}` : text);
    }
  }
  signal?.throwIfAborted();

  const { words, links } = assembleTranscript(transcribed, { policy: opts.policy });
  const last = s.files[s.files.length - 1]!;
  const { fileName, text } = renderMarkdown(
    {
      id: s.id,
      startedAtMs: first.startedAtMs,
      endedAtMs: last.startedAtMs + last.header.durationSec * 1000,
      sourceFiles: s.files.map((f) => f.name),
    },
    words,
    { model: opts.model, postProcessed: false, links, warnings },
  );

  await deps.writeTranscript(fileName, text);

  const now = deps.now().toISOString();
  const state: State = (await deps.store.read()) ?? { schemaVersion: 1, updatedAt: now, settings, files: {}, sessions: {} };
  for (const f of s.files) {
    const prev = state.files[f.name];
    state.files[f.name] = {
      ...prev,
      // Size and modified time of the file that was transcribed: the cleanup trusts the status only while the
      // file on the mic still has them.
      sizeBytes: f.blob.size,
      lastModifiedMs: f.blob instanceof File ? f.blob.lastModified : (prev?.lastModifiedMs ?? 0),
      durationSec: f.header.durationSec,
      status: 'transcribed',
      sessionId: s.id,
      transcribedAt: now,
      outputFile: fileName,
      model: opts.model,
      postProcessed: false,
      // On a transcribed file, the coverage note of a chunk that covers it.
      errorMessage: notes.get(f.name) ?? null,
    };
  }
  state.sessions[s.id] = {
    startedAt: new Date(first.startedAtMs).toISOString(),
    sourceFiles: s.files.map((f) => f.name),
    outputFile: fileName,
    transcribedAt: now,
  };
  state.updatedAt = now;
  await deps.store.write(state);
  return { fileName };
}

/** Writes transcripts into the connected workspace folder. */
export function workspaceWriter(dir: DirHandle, opts: { overwrite?: boolean } = {}) {
  return async (fileName: string, text: string): Promise<void> => {
    if (!opts.overwrite) {
      let size = 0;
      try {
        size = (await (await dir.getFileHandle(fileName)).getFile()).size;
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
      // An empty file holds no transcript: a write that failed after creating it leaves one behind.
      if (size > 0) throw new TranscriptExistsError(fileName);
    }
    const w = await (await dir.getFileHandle(fileName, { create: true })).createWritable();
    await w.write(text);
    await w.close();
  };
}
