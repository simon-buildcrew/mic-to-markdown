import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { groupSessions, type RecordingFile } from '../src/core/sessionGrouper';

const pad = (n: number) => String(n).padStart(2, '0');

// Recordings on one December day (no daylight-saving change), named as the mic names them.
const day = fc
  .array(fc.record({ startSec: fc.integer({ min: 0, max: 80_000 }), durationSec: fc.integer({ min: 1, max: 1800 }) }), {
    minLength: 1,
    maxLength: 30,
    size: 'max',
  })
  .map((recs) => {
    const seen = new Set<number>();
    return recs
      .filter((r) => !seen.has(r.startSec) && seen.add(r.startSec))
      .map(({ startSec, durationSec }): RecordingFile => {
        const h = Math.floor(startSec / 3600);
        const m = Math.floor((startSec % 3600) / 60);
        const s = startSec % 60;
        return { name: `audio_261211_${pad(h)}${pad(m)}${pad(s)}_32bit_orig.wav`, sizeBytes: 1, lastModifiedMs: 0, durationSec };
      });
  });

describe('groupSessions properties', () => {
  it('puts every file in exactly one session, with more than gapSec between sessions', () => {
    fc.assert(
      fc.property(day, fc.integer({ min: 1, max: 300 }), (files, gapSec) => {
        const sessions = groupSessions(files, gapSec);
        const names = sessions.flatMap((s) => s.files.map((f) => f.name)).sort();
        expect(names).toEqual(files.map((f) => f.name).sort());
        expect(new Set(sessions.map((s) => s.id)).size).toBe(sessions.length);
        // Newest first; each older session ends more than gapSec before the next one starts.
        for (let i = 1; i < sessions.length; i++) {
          const newer = sessions[i - 1]!;
          const older = sessions[i]!;
          expect(older.startedAtMs).toBeLessThan(newer.startedAtMs);
          expect(newer.startedAtMs - older.files[older.files.length - 1]!.endedAtMs).toBeGreaterThan(gapSec * 1000);
        }
        // Inside a session, each file starts at most gapSec after the previous one ends.
        for (const s of sessions) {
          for (let j = 1; j < s.files.length; j++) {
            expect(s.files[j]!.startedAtMs - s.files[j - 1]!.endedAtMs).toBeLessThanOrEqual(gapSec * 1000);
          }
        }
      }),
    );
  });
});

describe('test environment', () => {
  it('runs in Europe/Berlin, which the daylight-saving cases rely on', () => {
    expect(new Date(2026, 11, 11).getTimezoneOffset()).toBe(-60);
    expect(new Date(2026, 6, 11).getTimezoneOffset()).toBe(-120);
  });
});
