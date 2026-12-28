import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { axis, canFold, daysOf, layoutDay, layoutUndated, MIN_BLOCK_PX, stackRows, type LaneRecording } from '../../src/app/lanes';

const MIN = 60_000;
const at = (day: number, h: number, m = 0, s = 0) => new Date(2026, 11, day, h, m, s).getTime();
const rec = (startedAtMs: number, minutes: number, key = String(startedAtMs)): LaneRecording => ({ key, session: { startedAtMs, endedAtMs: startedAtMs + minutes * MIN } });
const undated = (n: number, minutes = 1) => rec(new Date(2000, 0, 1, 0, n).getTime(), minutes);

describe('axis', () => {
  it('goes from the earliest start to the latest end of all days, in full hours', () => {
    expect(axis([rec(at(21, 8, 57), 4), rec(at(22, 19, 12), 18), rec(at(20, 12), 60)])).toEqual({ from: 8, to: 20 });
    expect(axis([rec(at(21, 9), 60)])).toEqual({ from: 9, to: 10 });
  });

  it('does not count recordings without a date, and has hours without any recording', () => {
    expect(axis([rec(at(21, 9, 5), 5), undated(3)])).toEqual({ from: 9, to: 10 });
    expect(axis([undated(3)]).to).toBeGreaterThan(axis([undated(3)]).from);
  });

  it('ends at midnight for a recording that goes on after it', () => {
    expect(axis([rec(at(21, 23, 30), 90)])).toEqual({ from: 23, to: 24 });
  });
});

describe('layoutDay', () => {
  it('places a block by its time and gives a short one the minimum width', () => {
    const [long, short] = layoutDay([rec(at(21, 9), 60, 'long'), rec(at(21, 11), 1 / 30, 'short')], { from: 8, to: 12 }, 400);
    expect(long).toEqual({ key: 'long', x: 100, w: 100, row: 0 });
    expect(short).toEqual({ key: 'short', x: 300, w: MIN_BLOCK_PX, row: 0 });
    expect(MIN_BLOCK_PX).toBe(24);
  });

  it('puts a block that would overlap into the next row, and the one after it back into the first', () => {
    const rows = layoutDay([rec(at(21, 9), 2), rec(at(21, 9, 5), 2), rec(at(21, 9, 30), 2)], { from: 9, to: 11 }, 200).map((b) => b.row);
    expect(rows).toEqual([0, 1, 0]);
  });

  it('ends a recording that goes on after midnight at the edge of its lane', () => {
    const [b] = layoutDay([rec(at(21, 23), 180)], { from: 20, to: 24 }, 400);
    expect(b).toMatchObject({ x: 300, w: 100 });
  });

  const day = fc.array(fc.tuple(fc.integer({ min: 0, max: 86_399 }), fc.integer({ min: 0, max: 200_000 })), { minLength: 1, maxLength: 40 });

  it('never lets two blocks of a row overlap, and keeps every block inside the lane and as wide as the minimum', () => {
    fc.assert(
      fc.property(day, fc.integer({ min: 100, max: 2000 }), (spans, width) => {
        const recs = spans.map(([s, len], i) => rec(at(21, 0, 0, s), len / 60, String(i)));
        const blocks = layoutDay(recs, axis(recs), width);
        expect(blocks.map((b) => b.key).sort()).toEqual(recs.map((r) => r.key).sort());
        for (const b of blocks) {
          expect(b.x).toBeGreaterThanOrEqual(0);
          expect(b.x + b.w).toBeLessThanOrEqual(width + 1e-6);
          expect(b.w).toBeGreaterThanOrEqual(MIN_BLOCK_PX);
          for (const o of blocks) if (o !== b && o.row === b.row) expect(o.x >= b.x + b.w || b.x >= o.x + o.w).toBe(true);
        }
      }),
    );
  });

  it('keeps recordings without a date in their order, in rows that fit the lane', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 60 }), fc.integer({ min: 100, max: 1500 }), (n, width) => {
        const blocks = layoutUndated(Array.from({ length: n }, (_, i) => undated(i)), width);
        expect(blocks).toHaveLength(n);
        blocks.forEach((b, i) => {
          expect(b.x + b.w).toBeLessThanOrEqual(width);
          const next = blocks[i + 1];
          if (next) expect(next.row > b.row || (next.row === b.row && next.x > b.x + b.w)).toBe(true);
        });
      }),
    );
  });
});

describe('stackRows', () => {
  it('uses the first row with enough room', () => {
    const items = [{ x: 0, w: 50 }, { x: 40, w: 50 }, { x: 55, w: 10 }];
    expect(stackRows(items, 5)).toEqual([0, 1, 0]);
    expect(stackRows(items, 6)).toEqual([0, 1, 2]);
  });
});

describe('daysOf', () => {
  it('lists the newest day first, the recordings of a day by time, and those without a date last', () => {
    const recs = [undated(5), rec(at(22, 9), 5), undated(1), rec(at(21, 23, 50), 30), rec(at(22, 8), 5)];
    const days = daysOf(recs);
    expect(days.map((d) => [d.id, d.dated, d.recordings.length])).toEqual([['2026-12-22', true, 2], ['2026-12-21', true, 1], ['undated', false, 2]]);
    expect(days[0]!.recordings.map((r) => r.session.startedAtMs)).toEqual([at(22, 8), at(22, 9)]);
    expect(days[2]!.recordings[0]!.session.startedAtMs).toBeLessThan(days[2]!.recordings[1]!.session.startedAtMs);
  });
});

describe('canFold', () => {
  const fold = (...recs: LaneRecording[]) => canFold(daysOf(recs)[0]!);

  it('folds a day whose recordings are all shorter than 2 minutes', () => {
    expect(fold(rec(at(11, 21), 1.9), rec(at(11, 22), 0.1))).toBe(true);
    expect(fold(rec(at(11, 21), 2), rec(at(11, 22), 0.1))).toBe(false);
  });

  it('does not fold a day with one recording, which would save no room and cost a click', () => {
    expect(fold(rec(at(11, 21), 1))).toBe(false);
  });
});
