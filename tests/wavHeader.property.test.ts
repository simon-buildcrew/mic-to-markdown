import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { chunkBlob, planChunks, subChunk, type Segment } from '../src/core/wavHeader';
import { buildWav } from './fixtures/wav';

// Low sample rates keep the generated files small; the chunk arithmetic is the same at 48 kHz.
const session = fc
  .record({
    sampleRate: fc.integer({ min: 2, max: 50 }),
    chunkSec: fc.integer({ min: 60, max: 840 }),
    overlapSec: fc.integer({ min: 0, max: 30 }),
    // File lengths as a fraction of a chunk, so files both shorter and longer than a chunk occur.
    files: fc.array(
      fc.record({ chunkFraction: fc.double({ min: 0.01, max: 3.5, noNaN: true }), gapSec: fc.integer({ min: 0, max: 10 }), padBytes: fc.integer({ min: 0, max: 40 }) }),
      { minLength: 1, maxLength: 5 },
    ),
  })
  .map(({ sampleRate, chunkSec, overlapSec, files }) => {
    const format = { audioFormat: 3, sampleRate, numChannels: 1, bitsPerSample: 32, blockAlign: 4 };
    let wall = 0;
    const segments: Segment[] = files.map((f, i) => {
      const frames = Math.max(1, Math.round(f.chunkFraction * chunkSec * sampleRate));
      // An even data offset that is not a multiple of blockAlign, as a LIST or bext chunk before data produces.
      const seg = { name: `f${i}.wav`, format, dataOffset: 44 + 2 * f.padBytes, dataSize: frames * 4, wallStartSec: wall };
      wall += frames / sampleRate + f.gapSec;
      return seg;
    });
    return { chunkSec, overlapSec, segments, totalSec: segments.reduce((n, s) => n + s.dataSize / 4 / sampleRate, 0) };
  });

describe('planChunks properties', () => {
  it('covers the whole session with chunks no longer than chunkSec that overlap by exactly overlapSec', () => {
    fc.assert(
      fc.property(session, ({ chunkSec, overlapSec, segments, totalSec }) => {
        const chunks = planChunks(segments, chunkSec, overlapSec);
        const eps = 1e-9;
        expect(chunks[0]!.startSec).toBe(0);
        const last = chunks[chunks.length - 1]!;
        expect(last.startSec + last.durationSec).toBeCloseTo(totalSec, 9);
        for (const c of chunks) expect(c.durationSec).toBeLessThanOrEqual(chunkSec + eps);
        for (let i = 1; i < chunks.length; i++) {
          const prev = chunks[i - 1]!;
          const cur = chunks[i]!;
          // The next chunk starts exactly overlapSec before the previous one ends...
          expect(cur.startSec).toBeCloseTo(prev.startSec + prev.durationSec - overlapSec, 9);
          // ...and reaches further, so no chunk lies wholly inside the one before it.
          expect(cur.startSec + cur.durationSec).toBeGreaterThan(prev.startSec + prev.durationSec);
        }
      }),
    );
  });

  it('cuts every range on a frame boundary relative to its data offset', () => {
    fc.assert(
      fc.property(session, ({ chunkSec, overlapSec, segments }) => {
        const offsets = new Map(segments.map((s) => [s.name, s.dataOffset]));
        for (const c of planChunks(segments, chunkSec, overlapSec)) {
          for (const r of c.ranges) {
            const base = offsets.get(r.name)!;
            expect((r.startByte - base) % 4).toBe(0);
            expect((r.endByte - base) % 4).toBe(0);
          }
        }
      }),
    );
  });

  it('builds each chunk byte for byte as the same stretch cut from the files joined together', async () => {
    await fc.assert(
      fc.asyncProperty(session, async ({ chunkSec, overlapSec, segments }) => {
        // Each file's bytes encode its index and position, so a range from the wrong file or offset shows.
        const files = new Map<string, Blob>();
        const joined: number[] = [];
        segments.forEach((s, i) => {
          const fill = (b: number) => (i * 37 + b) % 256;
          const wav = buildWav({ sampleRate: s.format.sampleRate, frames: s.dataSize / 4, fill });
          const padded = new Uint8Array(s.dataOffset + s.dataSize);
          padded.set(wav.subarray(44), s.dataOffset);
          files.set(s.name, new Blob([padded]));
          for (let b = 0; b < s.dataSize; b++) joined.push(fill(b));
        });
        const bytesPerSec = 4 * segments[0]!.format.sampleRate;
        for (const c of planChunks(segments, chunkSec, overlapSec)) {
          const got = new Uint8Array(await chunkBlob(files, c).arrayBuffer()).subarray(44);
          const from = Math.round(c.startSec * bytesPerSec);
          expect(Array.from(got)).toEqual(joined.slice(from, from + got.length));
          expect(got.length).toBe(Math.round(c.durationSec * bytesPerSec));
        }
      }),
      { numRuns: 50 },
    );
  });

  it('builds each piece of a chunk byte for byte as that stretch of the chunk', async () => {
    const pieceOf = fc.tuple(fc.double({ min: 0, max: 1, noNaN: true }), fc.double({ min: 0, max: 1, noNaN: true }));
    await fc.assert(
      fc.asyncProperty(session, fc.nat(), pieceOf, async ({ chunkSec, overlapSec, segments }, pick, [x, y]) => {
        const files = new Map<string, Blob>();
        segments.forEach((s, i) => {
          const wav = buildWav({ sampleRate: s.format.sampleRate, frames: s.dataSize / 4, fill: (b) => (i * 37 + b) % 256 });
          const padded = new Uint8Array(s.dataOffset + s.dataSize);
          padded.set(wav.subarray(44), s.dataOffset);
          files.set(s.name, new Blob([padded]));
        });
        const chunks = planChunks(segments, chunkSec, overlapSec);
        const chunk = chunks[pick % chunks.length]!;
        const fps = chunk.format.sampleRate;
        const [lo, hi] = [Math.min(x, y), Math.max(x, y)].map((f) => f * chunk.durationSec);
        const piece = subChunk(chunk, lo!, hi!);
        const whole = new Uint8Array(await chunkBlob(files, chunk).arrayBuffer()).subarray(44);
        const got = new Uint8Array(await chunkBlob(files, piece).arrayBuffer()).subarray(44);
        const from = Math.round((piece.startSec - chunk.startSec) * fps) * 4;
        expect(from).toBe(Math.round(lo! * fps) * 4);
        expect(got.length).toBe(Math.round(piece.durationSec * fps) * 4);
        expect(Array.from(got)).toEqual(Array.from(whole.subarray(from, from + got.length)));
      }),
      { numRuns: 50 },
    );
  });
});
