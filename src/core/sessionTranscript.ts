// One session as a file of its own in the earlier format. The model uses it until it works with topics.

import type { DirHandle } from './fs';
import { renderMarkdown } from './markdown';
import { transcribeRecording, transcriptExists, type KeptParts, type PipelineDeps, type Progress, type RecordingInput } from './pipeline';
import type { StateStore } from './stateStore';
import type { LinkPolicy } from './transcript';
import type { Settings, State } from './types';

export class TranscriptExistsError extends Error {
  constructor(readonly fileName: string) {
    super(`${fileName} already exists`);
  }
}

/** A session's transcript with what the state records about it, so that it can be saved later or again. */
export interface FinishedTranscript {
  sessionId: string;
  startedAtMs: number;
  fileName: string;
  text: string;
  model: string;
  files: {
    name: string;
    /** Size and modified time of the file that was transcribed: the cleanup trusts the status only while the
     * file on the mic still has them. */
    sizeBytes: number;
    lastModifiedMs?: number;
    durationSec: number;
    /** The notes of the stretches in this file that the transcript lacks; the cleanup asks before deleting a
     * file that has one. */
    note: string | null;
  }[];
}

/** Marks a transcript's recordings as transcribed. Call it only once the transcript is written. */
export async function recordTranscript(t: FinishedTranscript, settings: Settings, store: StateStore, at: Date): Promise<void> {
  const now = at.toISOString();
  const state: State = (await store.read()) ?? { schemaVersion: 1, updatedAt: now, settings, files: {}, sessions: {} };
  for (const f of t.files) {
    const prev = state.files[f.name];
    state.files[f.name] = {
      ...prev,
      sizeBytes: f.sizeBytes,
      lastModifiedMs: f.lastModifiedMs ?? prev?.lastModifiedMs ?? 0,
      durationSec: f.durationSec,
      status: 'transcribed',
      sessionId: t.sessionId,
      transcribedAt: now,
      outputFile: t.fileName,
      model: t.model,
      postProcessed: false,
      errorMessage: f.note,
    };
  }
  state.sessions[t.sessionId] = {
    startedAt: new Date(t.startedAtMs).toISOString(),
    sourceFiles: t.files.map((f) => f.name),
    outputFile: t.fileName,
    transcribedAt: now,
  };
  state.updatedAt = now;
  await store.write(state);
}

export async function transcribeSession(
  s: RecordingInput & { id: string },
  settings: Settings,
  deps: PipelineDeps & { writeTranscript(fileName: string, text: string): Promise<void>; store: StateStore; now(): Date },
  opts: { policy: LinkPolicy; model: string; signal?: AbortSignal; onProgress?: (p: Progress) => void; kept?: KeptParts; onFinished?: (t: FinishedTranscript) => void },
): Promise<void> {
  const r = await transcribeRecording(s, settings, deps, { ...opts, onProgress: (p) => opts.onProgress?.({ ...p, recording: 1, recordings: 1 }) });
  const { startedAtMs, endedAtMs, files, words, links, warnings } = r;
  const { fileName, text } = renderMarkdown({ id: s.id, startedAtMs, endedAtMs, sourceFiles: files.map((f) => f.name) }, words, { model: opts.model, postProcessed: false, links, warnings });
  const finished: FinishedTranscript = { sessionId: s.id, startedAtMs, fileName, text, model: opts.model, files };
  opts.onFinished?.(finished);
  opts.onProgress?.({ step: 'writing' });
  await deps.writeTranscript(fileName, text);
  await recordTranscript(finished, settings, deps.store, deps.now());
}

/** Writes transcripts into the connected workspace folder. */
export function workspaceWriter(dir: DirHandle, opts: { overwrite?: boolean } = {}) {
  return async (fileName: string, text: string): Promise<void> => {
    if (!opts.overwrite && (await transcriptExists(dir, fileName))) throw new TranscriptExistsError(fileName);
    const w = await (await dir.getFileHandle(fileName, { create: true })).createWritable();
    await w.write(text);
    await w.close();
  };
}
