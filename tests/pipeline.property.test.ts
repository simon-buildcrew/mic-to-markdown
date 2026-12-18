import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { transcribeSession } from '../src/core/pipeline';
import { planChunks } from '../src/core/wavHeader';
import { conversation, personAt, readTranscript, sessionOf, spokenAt } from './fixtures/conversation';

const FILES = [400, 400];
const CHUNK_SEC = 300;

// A recording loses speech in the two ways Gemini was seen to: refused seconds, which every request holding
// them is refused for, and one planned chunk's request leaving out a stretch of at least 70 s that any other
// request hears. Pauses of 4 to 30 s, where nobody speaks, can leave the short overlap of two halves silent.
// One planned chunk may get no answer at all, as when every attempt is answered 503.
const faults = fc
  .record({
    overlapSec: fc.integer({ min: 0, max: 120 }),
    refusedSecs: fc.array(fc.integer({ min: 0, max: 799 }), { maxLength: 2 }),
    pauses: fc.array(fc.tuple(fc.integer({ min: 0, max: 780 }), fc.integer({ min: 4, max: 30 })), { maxLength: 6 }),
    drop: fc.option(fc.record({ chunk: fc.nat(), at: fc.double({ min: 0, max: 1, noNaN: true }), len: fc.integer({ min: 70, max: 250 }) })),
    failed: fc.option(fc.nat()),
  })
  .map(({ overlapSec, refusedSecs, pauses, drop, failed }) => {
    const segs = sessionOf(FILES).files.map((f, i) => ({ name: f.name, format: f.header, dataOffset: f.header.dataOffset, dataSize: f.header.dataSize, wallStartSec: i * 400 }));
    const chunks = planChunks(segs, CHUNK_SEC, overlapSec).filter((c) => c.durationSec >= 70);
    const c = drop ? chunks[drop.chunk % chunks.length]! : undefined;
    const len = c && drop ? Math.min(drop.len, c.durationSec) : 0;
    const from = c && drop ? Math.round(c.startSec + drop.at * (c.durationSec - len)) : 0;
    const planned = planChunks(segs, CHUNK_SEC, overlapSec).map((x) => ({ startSec: x.startSec, durationSec: x.durationSec }));
    const failedChunk = failed === null ? undefined : planned[failed % planned.length];
    return { overlapSec, refusedSecs, pauses: pauses.map(([a, len]) => [a, a + len] as [number, number]), planned, chunkStart: c?.startSec, chunkDur: c?.durationSec, dropped: [from, from + len] as [number, number], failedChunk };
  });

describe('transcribeSession recovery properties', () => {
  it('keeps every spoken word outside a noted stretch exactly once, in order, under one person per label', async () => {
    await fc.assert(
      fc.asyncProperty(faults, async (f) => {
        const settings = { chunkDurationSec: CHUNK_SEC, chunkOverlapSec: f.overlapSec, sessionGapSec: 10, minFreeHours: 24, postProcessingEnabled: false, glossary: [] };
        const c = conversation(settings, {
          refusedSecs: f.refusedSecs,
          pauses: f.pauses,
          drop: (r) => (r.startSec === f.chunkStart && r.durationSec === f.chunkDur ? f.dropped : undefined),
          fail: (r) => (r.startSec === f.failedChunk?.startSec && r.durationSec === f.failedChunk.durationSec ? 503 : undefined),
        });
        await transcribeSession(sessionOf(FILES), settings, c.deps, { policy: 'generous', model: 'm' });
        const { words, notes } = readTranscript(c.transcript());
        const secs = words.map((w) => w.sec);

        // In order, and no word twice.
        for (let i = 1; i < secs.length; i++) expect(secs[i]!).toBeGreaterThan(secs[i - 1]!);
        // Every word outside the noted stretches; a note's time is rounded down to the second.
        const noted = (s: number) => notes.some((n) => s >= n.fromSec - 2 && s <= n.toSec + 2);
        const missing = Array.from({ length: 400 }, (_, i) => 2 * i).filter((s) => spokenAt(s, f.pauses) && !noted(s) && !secs.includes(s));
        expect(missing).toEqual([]);
        // No label holds two people.
        const persons = new Map<string, Set<string>>();
        for (const w of words) persons.set(w.label, (persons.get(w.label) ?? new Set()).add(personAt(w.sec)));
        expect([...persons.values()].filter((p) => p.size > 1)).toEqual([]);
        // At most the first request and 16 more per planned chunk. Chunks are sent in order, each starting with
        // its full request, so the requests split at those.
        const perChunk: number[] = [];
        for (const r of c.requests) {
          if (f.planned.some((p) => p.startSec === r.startSec && p.durationSec === r.durationSec)) perChunk.push(0);
          perChunk[perChunk.length - 1]!++;
        }
        expect(perChunk).toHaveLength(f.planned.length);
        expect(Math.max(...perChunk)).toBeLessThanOrEqual(17);
      }),
      { numRuns: 150 },
    );
  });
});
