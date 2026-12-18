import { describe, expect, it } from 'vitest';
import { executeCleanup, planCleanup, type WavEntry } from '../src/core/cleanup';
import type { FileRecord, State } from '../src/core/types';

const FILE_BYTES = 345_600_044; // one 30-minute 32-bit float mono file at 48 kHz, as in the spec's example
const SETTINGS = { minFreeHours: 24, estimatedBytesPerHour: 691_200_000 };
const CAPACITY = 31_000_000_000;

const pad = (n: number) => String(n).padStart(2, '0');
/** The i-th recording of a day, 30 minutes apart from 00:00. */
const wav = (i: number, kind: 'orig' | 'processed' = 'orig', sizeBytes = FILE_BYTES): WavEntry => ({
  name: `audio_261211_${pad(Math.floor(i / 2))}${i % 2 ? '30' : '00'}00_32bit_${kind}.wav`,
  sizeBytes,
  startedAtMs: i * 1_800_000,
  lastModifiedMs: i * 1_800_000 + 1_800_000,
  durationSec: 1800,
});
/** The state's record of file `f`, matching it in size and modified time. */
const record = (status: FileRecord['status'], f: WavEntry = wav(0)): FileRecord => ({ sizeBytes: f.sizeBytes, lastModifiedMs: f.lastModifiedMs, durationSec: 1800, status });
const statuses = (files: WavEntry[], status: FileRecord['status'] = 'transcribed') =>
  Object.fromEntries(files.filter((f) => f.name.includes('_orig')).map((f) => [f.name, record(status, f)]));

describe('planCleanup', () => {
  it('plans nothing while free space already meets the reserve', () => {
    const files = Array.from({ length: 20 }, (_, i) => wav(i));
    const plan = planCleanup(files, statuses(files), SETTINGS, CAPACITY);
    expect(plan.kind).toBe('nothing');
    expect(plan.targetFreeBytes).toBe(16_588_800_000);
  });

  it('queues the oldest recordings until the reserve is met, and no more', () => {
    const files = Array.from({ length: 44 }, (_, i) => wav(i));
    const plan = planCleanup(files, statuses(files), SETTINGS, CAPACITY);
    // free = 31e9 - 44 * 345600044 = 15_793_598_064; short by 795_201_936, which takes 3 files.
    expect(plan.kind).toBe('delete');
    if (plan.kind !== 'delete') return;
    expect(plan.recordings.map((r) => r.origName)).toEqual([wav(0).name, wav(1).name, wav(2).name]);
    expect(plan.reachesTarget).toBe(true);
  });

  it('asks for confirmation and names exactly the untranscribed files in the queue', () => {
    const files = Array.from({ length: 44 }, (_, i) => wav(i));
    const st = statuses(files);
    st[wav(1).name] = record('pending', wav(1));
    delete st[wav(2).name];
    const plan = planCleanup(files, st, SETTINGS, CAPACITY);
    expect(plan.kind).toBe('needsConfirmation');
    if (plan.kind !== 'needsConfirmation') return;
    expect(plan.blocking.map((r) => [r.origName, r.status])).toEqual([
      [wav(1).name, 'pending'],
      [wav(2).name, 'missing'],
    ]);
  });

  it('asks before deleting a transcribed recording whose transcript notes a possible gap', () => {
    const files = Array.from({ length: 44 }, (_, i) => wav(i));
    const st = statuses(files);
    st[wav(0).name] = { ...st[wav(0).name]!, errorMessage: 'chunk 2 has no words; the transcription may have failed for it.' };
    const plan = planCleanup(files, st, SETTINGS, CAPACITY);
    expect(plan.kind).toBe('needsConfirmation');
    if (plan.kind !== 'needsConfirmation') return;
    expect(plan.blocking.map((r) => [r.origName, r.status])).toEqual([[wav(0).name, 'incomplete']]);
  });

  it('treats a state record whose size or modified time differs from the file as no record, so a reused name is not trusted', () => {
    const files = Array.from({ length: 44 }, (_, i) => wav(i));
    const st = statuses(files);
    st[wav(0).name] = { ...st[wav(0).name]!, lastModifiedMs: 1 };
    st[wav(1).name] = { ...st[wav(1).name]!, sizeBytes: FILE_BYTES - 4 };
    const plan = planCleanup(files, st, SETTINGS, CAPACITY);
    expect(plan.kind).toBe('needsConfirmation');
    if (plan.kind !== 'needsConfirmation') return;
    expect(plan.blocking.map((r) => [r.origName, r.status])).toEqual([
      [wav(0).name, 'missing'],
      [wav(1).name, 'missing'],
    ]);
  });

  it('uses the spec default of 691 200 000 bytes per hour when the settings name none', () => {
    const files = Array.from({ length: 44 }, (_, i) => wav(i));
    const withDefault = planCleanup(files, statuses(files), { minFreeHours: 24 }, CAPACITY);
    expect(withDefault.targetFreeBytes).toBe(24 * 691_200_000);
  });

  it('deletes a _processed file together with its _orig file and counts both sizes', () => {
    const files = Array.from({ length: 44 }, (_, i) => wav(i));
    files.push(wav(0, 'processed'));
    const plan = planCleanup(files, statuses(files), SETTINGS, CAPACITY);
    expect(plan.kind).toBe('delete');
    if (plan.kind !== 'delete') return;
    expect(plan.recordings[0]).toMatchObject({ origName: wav(0).name, processedName: wav(0, 'processed').name, sizeBytes: 2 * FILE_BYTES });
    // The extra processed file both uses space and frees it: still 3 recordings, now 4 files.
    expect(plan.recordings.flatMap((r) => r.fileNames)).toHaveLength(4);
  });

  it('treats a _processed file without its _orig file as untranscribed', () => {
    const files = [wav(0, 'processed', 20_000_000_000)];
    const plan = planCleanup(files, {}, SETTINGS, CAPACITY);
    expect(plan.kind).toBe('needsConfirmation');
    if (plan.kind !== 'needsConfirmation') return;
    expect(plan.blocking[0]).toMatchObject({ origName: null, processedName: wav(0, 'processed').name, status: 'missing' });
  });

  it('says when even deleting every recording cannot reach the reserve', () => {
    const files = [wav(0)];
    const plan = planCleanup(files, statuses(files), SETTINGS, 16_000_000_000);
    expect(plan.kind).toBe('delete');
    if (plan.kind !== 'delete') return;
    expect(plan.reachesTarget).toBe(false);
  });
});

describe('executeCleanup', () => {
  const baseState = (files: Record<string, FileRecord>): State => ({
    schemaVersion: 1,
    updatedAt: '2026-12-11T00:00:00.000Z',
    settings: { chunkDurationSec: 840, chunkOverlapSec: 8, sessionGapSec: 10, minFreeHours: 24, postProcessingEnabled: false, glossary: [] },
    files,
    sessions: {},
  });

  it('removes every file of the plan, tolerates one already gone, and prunes only those state entries in one write', async () => {
    const files = Array.from({ length: 44 }, (_, i) => wav(i));
    files.push(wav(0, 'processed'));
    const plan = planCleanup(files, statuses(files), SETTINGS, CAPACITY);
    if (plan.kind !== 'delete') throw new Error('expected a delete plan');

    const removed: string[] = [];
    const dir = {
      removeEntry: async (name: string) => {
        if (name === wav(1).name) throw new DOMException('gone', 'NotFoundError');
        removed.push(name);
      },
    };
    let state = baseState(statuses(files));
    const writes: State[] = [];
    await executeCleanup(dir, plan, {
      read: async () => state,
      write: async (s) => {
        writes.push(s);
        state = s;
      },
    });

    expect(removed.sort()).toEqual([wav(0).name, wav(0, 'processed').name, wav(2).name].sort());
    expect(writes).toHaveLength(1);
    expect(Object.keys(state.files)).toHaveLength(41);
    expect(state.files[wav(0).name]).toBeUndefined();
    expect(state.files[wav(1).name]).toBeUndefined();
    expect(state.files[wav(3).name]).toBeDefined();
  });

  it('stops before deleting anything when given a plan that still needs confirmation', async () => {
    const files = Array.from({ length: 44 }, (_, i) => wav(i));
    const plan = planCleanup(files, {}, SETTINGS, CAPACITY);
    const dir = { removeEntry: async () => expect.unreachable('nothing may be deleted') };
    await expect(executeCleanup(dir, plan, { read: async () => null, write: async () => {} })).rejects.toThrow(/confirm/);
  });

  it('deletes a confirmed plan that contains untranscribed files', async () => {
    const files = Array.from({ length: 44 }, (_, i) => wav(i));
    const plan = planCleanup(files, {}, SETTINGS, CAPACITY);
    const removed: string[] = [];
    await executeCleanup({ removeEntry: async (n: string) => void removed.push(n) }, plan, { read: async () => null, write: async () => {} }, { confirmed: true });
    expect(removed).toHaveLength(3);
  });
});
