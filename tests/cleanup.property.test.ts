import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { planCleanup, type WavEntry } from '../src/core/cleanup';
import type { FileRecord } from '../src/core/types';

const SETTINGS = { minFreeHours: 24, estimatedBytesPerHour: 691_200_000 };

const folder = fc
  .array(
    fc.record({
      sizeBytes: fc.integer({ min: 1, max: 400_000_000 }),
      status: fc.constantFrom<FileRecord['status'] | 'missing'>('transcribed', 'transcribed', 'pending', 'error', 'skipped', 'missing'),
    }),
    { minLength: 1, maxLength: 120 },
  )
  .map((recs) => {
    const files: WavEntry[] = recs.map((r, i) => ({ name: `audio_${String(i).padStart(4, '0')}_orig.wav`, sizeBytes: r.sizeBytes, startedAtMs: i * 1000, durationSec: 1 }));
    const statuses: Record<string, FileRecord> = {};
    recs.forEach((r, i) => {
      if (r.status !== 'missing') statuses[files[i]!.name] = { sizeBytes: r.sizeBytes, lastModifiedMs: 0, durationSec: 1, status: r.status };
    });
    return { files, statuses };
  });

// Capacity is set relative to what the folder uses, so the space missing for the reserve ranges from none
// (nothing to delete) to a few files' worth: short queues, where a single wrong entry matters, come up often.
const TARGET = SETTINGS.minFreeHours * SETTINGS.estimatedBytesPerHour;
const capacityFor = (files: WavEntry[], deficit: number) => files.reduce((n, f) => n + f.sizeBytes, 0) + TARGET - deficit;
const deficit = fc.integer({ min: -500_000_000, max: 2_000_000_000 });

describe('planCleanup properties', () => {
  it('never lets a plan that needs no confirmation contain an untranscribed recording', () => {
    fc.assert(
      fc.property(folder, deficit, ({ files, statuses }, d) => {
        const cap = capacityFor(files, d);
        const plan = planCleanup(files, statuses, SETTINGS, cap);
        if (plan.kind !== 'delete') return;
        for (const r of plan.recordings) expect(statuses[r.origName!]?.status).toBe('transcribed');
      }),
    );
  });

  it('with every file transcribed, deletes the shortest oldest-first list that reaches the reserve', () => {
    fc.assert(
      fc.property(folder, deficit, ({ files }, d) => {
        const cap = capacityFor(files, d);
        const all = Object.fromEntries(files.map((f) => [f.name, { sizeBytes: f.sizeBytes, lastModifiedMs: 0, durationSec: 1, status: 'transcribed' as const }]));
        const plan = planCleanup(files, all, SETTINGS, cap);
        const free = cap - files.reduce((n, f) => n + f.sizeBytes, 0);
        const target = SETTINGS.minFreeHours * SETTINGS.estimatedBytesPerHour;
        if (free >= target) {
          expect(plan.kind).toBe('nothing');
          return;
        }
        expect(plan.kind).toBe('delete');
        if (plan.kind !== 'delete') return;
        const n = plan.recordings.length;
        expect(plan.recordings.map((r) => r.origName)).toEqual(files.slice(0, n).map((f) => f.name));
        const freed = (k: number) => files.slice(0, k).reduce((s, f) => s + f.sizeBytes, 0);
        if (plan.reachesTarget) {
          expect(free + freed(n)).toBeGreaterThanOrEqual(target);
          expect(free + freed(n - 1)).toBeLessThan(target);
        } else {
          expect(n).toBe(files.length);
        }
      }),
    );
  });
});
