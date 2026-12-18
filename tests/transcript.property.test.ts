import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { assembleTranscript, linkSpeakers, type ChunkWords } from '../src/core/transcript';
import { planChunks, type Segment } from '../src/core/wavHeader';

const FMT = { audioFormat: 3, sampleRate: 10, numChannels: 1, bitsPerSample: 32, blockAlign: 4 };

// A session of one file, spoken words at random times, and what each chunk would transcribe of it:
// the words starting inside the chunk, with times relative to the chunk and speaker ids renumbered per chunk.
const scenario = fc
  .record({
    totalSec: fc.integer({ min: 30, max: 3000 }),
    chunkSec: fc.integer({ min: 60, max: 840 }),
    overlapSec: fc.integer({ min: 0, max: 30 }),
    starts: fc.uniqueArray(fc.integer({ min: 0, max: 29_999 }), { minLength: 200, maxLength: 300 }),
    speakers: fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 300, maxLength: 300 }),
    policy: fc.constantFrom('cautious' as const, 'generous' as const),
    // Two requests time the same word differently; modelled as a clock shift per chunk, in tenths of a second.
    shifts: fc.array(fc.integer({ min: -3, max: 3 }), { minLength: 60, maxLength: 60 }),
  })
  .map(({ totalSec, chunkSec, overlapSec, starts, speakers, policy, shifts }) => {
    const truth = starts
      .map((tenths) => (tenths / 10) % totalSec)
      .sort((a, b) => a - b)
      .filter((t, i, all) => i === 0 || t - all[i - 1]! >= 0.05)
      .map((t, i) => ({ id: `w${i}`, t, speaker: speakers[i % speakers.length]! }));
    const seg: Segment = { name: 'a.wav', format: FMT, dataOffset: 44, dataSize: totalSec * 40, wallStartSec: 0 };
    const chunks: ChunkWords[] = planChunks([seg], chunkSec, overlapSec).map((c, k) => ({
      chunk: c,
      words: truth
        .filter((w) => w.t >= c.startSec && w.t < c.startSec + c.durationSec)
        .map((w) => {
          const t = w.t - c.startSec + shifts[k % shifts.length]! / 10;
          return { speaker: `spk_${(w.speaker + k) % 4}`, startSec: t, endSec: t + 0.04, text: w.id };
        }),
    }));
    return { truth, chunks, policy };
  });

describe('assembleTranscript properties', () => {
  it('keeps every spoken word exactly once and in order, even when each chunk times the words differently', () => {
    fc.assert(
      fc.property(scenario, ({ truth, chunks, policy }) => {
        const { words } = assembleTranscript(chunks, { policy });
        expect(words.map((w) => w.text)).toEqual(truth.map((w) => w.id));
      }),
    );
  });

  it('never gives two speakers of one chunk the same label', () => {
    fc.assert(
      fc.property(scenario, ({ chunks, policy }) => {
        const { words } = assembleTranscript(chunks, { policy });
        expect(words.every((w) => /^S\d+$/.test(w.speaker))).toBe(true);
        // Inside each chunk, distinct Gemini ids must map to distinct labels.
        const { labels } = linkSpeakers(chunks, policy);
        for (const map of labels) expect(new Set(Object.values(map)).size).toBe(Object.keys(map).length);
      }),
    );
  });
});
