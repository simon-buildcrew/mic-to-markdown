// The drafts, and the break that ends a suggested group, in this browser's IndexedDB. A finished topic is not here:
// it is read from its file.

import { idbRequest } from '../core/idb';
import type { Draft } from './topics';

export interface TopicStore {
  /** Fails when there is something it cannot read, so that the caller does not write over it. */
  read(): Promise<Draft[]>;
  write(drafts: Draft[]): Promise<void>;
  /** In minutes; undefined when none was chosen yet. */
  readBreakMin(): Promise<number | undefined>;
  writeBreakMin(breakMin: number): Promise<void>;
}

const isDraft = (d: Partial<Draft> | null): d is Draft =>
  typeof d?.id === 'string' &&
  typeof d.name === 'string' &&
  (d.extends === undefined || typeof d.extends === 'string') &&
  Array.isArray(d.recordings) &&
  d.recordings.every((r) => typeof r?.key === 'string' && typeof r.startedAtMs === 'number' && typeof r.durationSec === 'number');

export function topicStore(dbName: string): TopicStore {
  return {
    async read() {
      const found = await idbRequest<unknown>(dbName, 'topics', 'readonly', (s) => s.get('drafts'));
      if (found === undefined) return [];
      if (!Array.isArray(found) || !found.every(isDraft)) throw new Error('the stored topics are not in a form this version knows');
      return found;
    },
    async write(drafts) {
      await idbRequest(dbName, 'topics', 'readwrite', (s) => s.put(drafts, 'drafts'));
    },
    async readBreakMin() {
      const found = await idbRequest<unknown>(dbName, 'topics', 'readonly', (s) => s.get('breakMin'));
      return typeof found === 'number' ? found : undefined;
    },
    async writeBreakMin(breakMin) {
      await idbRequest(dbName, 'topics', 'readwrite', (s) => s.put(breakMin, 'breakMin'));
    },
  };
}
