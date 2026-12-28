// Finished parts of transcriptions, kept until their transcript is written. Every part was paid for, and a topic of
// several recordings is hours of work, so the parts live in IndexedDB and outlast a closed tab.

import { idbRequest } from './idb';
import { isFinished, type Part, type RecordingParts } from './pipeline';
import type { Settings } from './types';

export interface FileId {
  name: string;
  sizeBytes: number;
  lastModifiedMs?: number;
}

export const fileKey = (f: FileId) => JSON.stringify([f.name, f.sizeBytes, f.lastModifiedMs]);
/** The same for two recordings exactly when they are the same files. A session id only names a minute. */
export const recordingKey = (files: FileId[]) => files.map(fileKey).join();
/** Finished parts fit another run only when it cuts and links the same recording in the same way. */
export const partsKey = (recording: string, settings: Settings) => recording + JSON.stringify(settings);

/**
 * One part in the database, under `[key, chunk]`. A change to `Part`, or to the model that transcribes, needs a
 * database of another name: the parts of two versions must not end up in one transcript.
 */
interface Stored {
  key: string;
  chunk: number;
  part: Part;
  storedAtMs: number;
}

const MAX_AGE_MS = 30 * 24 * 3600_000;
/** Every chunk of a recording: in IndexedDB's order an array comes after every number. */
const allOf = (key: string) => IDBKeyRange.bound([key], [key, []]);

/** Reads are answered from memory, which `load` fills; every new part goes to the database as well. */
export class PartsStore {
  private readonly parts = new Map<string, Map<number, Part>>();
  /** The recordings with a part that the browser refused to store. */
  private readonly onlyInMemory = new Set<string>();
  /** The recordings whose stored parts are outdated and could not be deleted yet. */
  private readonly undeleted = new Set<string>();

  constructor(
    private readonly dbName: string,
    private readonly now: () => Date,
  ) {}

  private request<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return idbRequest(this.dbName, 'parts', mode, run);
  }

  private chunksOf(key: string): Map<number, Part> {
    const chunks = this.parts.get(key) ?? new Map<number, Part>();
    this.parts.set(key, chunks);
    return chunks;
  }

  private async deleteStored(key: string): Promise<void> {
    this.undeleted.add(key);
    await this.request('readwrite', (s) => s.delete(allOf(key)));
    this.undeleted.delete(key);
  }

  /** Adds what earlier tabs stored, and deletes what is older than 30 days. */
  async load(): Promise<void> {
    const oldest = this.now().getTime() - MAX_AGE_MS;
    const stored = await this.request<Stored[]>('readonly', (s) => s.getAll());
    for (const { key, chunk, part, storedAtMs } of stored) {
      if (storedAtMs >= oldest && !this.undeleted.has(key) && !this.parts.get(key)?.has(chunk)) this.chunksOf(key).set(chunk, part);
    }
    for (const { key, chunk, storedAtMs } of stored) {
      // What cannot be deleted now is tried again at the next load.
      if (storedAtMs < oldest) await this.request('readwrite', (s) => s.delete([key, chunk])).catch(() => {});
    }
  }

  /** The parts of one recording, by the number of the chunk. */
  of(key: string): RecordingParts {
    return {
      get: (chunk) => this.parts.get(key)?.get(chunk),
      set: async (chunk, part) => {
        this.chunksOf(key).set(chunk, part);
        const stored: Stored = { key, chunk, part, storedAtMs: this.now().getTime() };
        try {
          // Beside outdated parts, a new one would become part of an outdated transcript in the next tab.
          if (this.undeleted.has(key)) await this.deleteStored(key);
          await this.request('readwrite', (s) => s.put(stored, [key, chunk]));
        } catch {
          // The part is not lost: it lasts as long as the tab, and the screen says so.
          this.onlyInMemory.add(key);
        }
      },
    };
  }

  /** How many parts the next run does not send again. */
  finished(key: string): number {
    return [...(this.parts.get(key)?.values() ?? [])].filter(isFinished).length;
  }

  /** Whether closing the tab loses parts of this recording. */
  untilClosed(key: string): boolean {
    return this.onlyInMemory.has(key);
  }

  /** Forgets the parts of these recordings. Fails when some stay in the database; this tab does not use them again. */
  async drop(keys: string[]): Promise<void> {
    for (const key of keys) {
      this.parts.delete(key);
      this.onlyInMemory.delete(key);
    }
    const errors: unknown[] = [];
    for (const key of keys) await this.deleteStored(key).catch((e: unknown) => errors.push(e));
    if (errors.length) throw errors[0];
  }
}
