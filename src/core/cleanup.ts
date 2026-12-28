// Frees space on the mic by deleting its oldest recordings, never an untranscribed one without confirmation.
//
// The browser cannot read the volume's free space, so free space is estimated as the configured capacity minus
// the size of all WAV files. The reserve is `minFreeHours` of recording at `estimatedBytesPerHour`.

import { isNotFound } from './fs';
import { DEFAULT_BYTES_PER_HOUR, type FileRecord, type State } from './types';

export interface WavEntry {
  name: string;
  sizeBytes: number;
  startedAtMs: number;
  lastModifiedMs: number;
  durationSec: number;
}

/**
 * What gets deleted together: an `_orig` file and the `_processed` copy the mic writes beside it when dual
 * recording is on. Only the `_orig` file is transcribed, so its status stands for both.
 */
export interface Recording {
  origName: string | null;
  processedName: string | null;
  fileNames: string[];
  sizeBytes: number;
  startedAtMs: number;
  durationSec: number;
  /**
   * - `missing`: no state record that fits this file: none at all, one whose size or modified time differs (a
   *   new recording under a reused name), or a `_processed` file whose `_orig` file is gone;
   * - `incomplete`: transcribed, but the transcript notes a chunk that may have lost words.
   */
  status: FileRecord['status'] | 'missing' | 'incomplete';
}

interface PlanBase {
  freeBytes: number;
  targetFreeBytes: number;
}

export type CleanupPlan =
  | (PlanBase & { kind: 'nothing' })
  | (PlanBase & {
      kind: 'delete' | 'needsConfirmation';
      /** Oldest first. */
      recordings: Recording[];
      /** The queued recordings that are not safely transcribed; empty for `delete`. */
      blocking: Recording[];
      /** False when deleting every recording still leaves less than the reserve. */
      reachesTarget: boolean;
    });

const recordingKey = (name: string) => name.replace(/_(orig|processed)/i, '');

/** A recording's status by its state record; `missing` and `incomplete` are described at `Recording.status`. */
export function recordingStatus(file: Pick<WavEntry, 'sizeBytes' | 'lastModifiedMs'>, rec: FileRecord | undefined): Recording['status'] {
  if (!rec || rec.sizeBytes !== file.sizeBytes || rec.lastModifiedMs !== file.lastModifiedMs) return 'missing';
  if (rec.status === 'transcribed' && rec.errorMessage) return 'incomplete';
  return rec.status;
}

function toRecordings(wavFiles: WavEntry[], statuses: Record<string, FileRecord>): Recording[] {
  const byKey = new Map<string, { orig?: WavEntry; processed?: WavEntry }>();
  for (const f of wavFiles) {
    const entry = byKey.get(recordingKey(f.name)) ?? {};
    if (/_processed/i.test(f.name)) entry.processed = f;
    else entry.orig = f;
    byKey.set(recordingKey(f.name), entry);
  }
  return [...byKey.values()]
    .map(({ orig, processed }): Recording => {
      const files = [orig, processed].filter((f): f is WavEntry => f !== undefined);
      const main = (orig ?? processed)!;
      return {
        origName: orig?.name ?? null,
        processedName: processed?.name ?? null,
        fileNames: files.map((f) => f.name),
        sizeBytes: files.reduce((n, f) => n + f.sizeBytes, 0),
        startedAtMs: main.startedAtMs,
        durationSec: main.durationSec,
        status: orig ? recordingStatus(orig, statuses[orig.name]) : 'missing',
      };
    })
    .sort((a, b) => a.startedAtMs - b.startedAtMs);
}

export function planCleanup(
  wavFiles: WavEntry[],
  statuses: Record<string, FileRecord>,
  settings: { minFreeHours: number; estimatedBytesPerHour?: number },
  capacityBytes: number,
): CleanupPlan {
  const usedBytes = wavFiles.reduce((n, f) => n + f.sizeBytes, 0);
  const freeBytes = capacityBytes - usedBytes;
  const targetFreeBytes = settings.minFreeHours * (settings.estimatedBytesPerHour ?? DEFAULT_BYTES_PER_HOUR);
  if (freeBytes >= targetFreeBytes) return { kind: 'nothing', freeBytes, targetFreeBytes };

  const queue: Recording[] = [];
  let queuedBytes = 0;
  for (const r of toRecordings(wavFiles, statuses)) {
    if (freeBytes + queuedBytes >= targetFreeBytes) break;
    queue.push(r);
    queuedBytes += r.sizeBytes;
  }
  const blocking = queue.filter((r) => r.status !== 'transcribed');
  return {
    kind: blocking.length > 0 ? 'needsConfirmation' : 'delete',
    freeBytes,
    targetFreeBytes,
    recordings: queue,
    blocking,
    reachesTarget: freeBytes + queuedBytes >= targetFreeBytes,
  };
}

/**
 * Deletes the plan's files, then removes their entries from the state file in one write. A file that is
 * already gone counts as deleted. A plan with untranscribed files runs only with `confirmed: true`.
 */
export async function executeCleanup(
  dir: { removeEntry(name: string): Promise<void> },
  plan: CleanupPlan,
  store: { read(): Promise<State | null>; write(state: State): Promise<void> },
  opts: { confirmed?: boolean } = {},
): Promise<void> {
  if (plan.kind === 'nothing') return;
  if (plan.kind === 'needsConfirmation' && !opts.confirmed) {
    throw new Error('this cleanup deletes untranscribed recordings and needs confirmation before it runs');
  }

  const deleted: string[] = [];
  for (const name of plan.recordings.flatMap((r) => r.fileNames)) {
    try {
      await dir.removeEntry(name);
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
    deleted.push(name);
  }

  const state = await store.read();
  if (!state) return;
  const files = { ...state.files };
  for (const name of deleted) delete files[name];
  await store.write({ ...state, files, updatedAt: new Date().toISOString() });
}
