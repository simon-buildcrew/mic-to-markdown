import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { assign, changed, discard, hasDate, NO_CHANGES, remove, rename, suggestGroups, undone, written, type Draft, type DraftRecording, type ListedRecording } from '../../src/app/topics';

const MIN = 60_000;
const NINE = new Date(2026, 11, 21, 9, 0).getTime();
/** A listed recording from `from` to `to`, in minutes after nine. */
const listed = (key: string, from: number, to: number, over: Partial<ListedRecording> = {}): ListedRecording => ({
  key,
  session: { startedAtMs: NINE + from * MIN, endedAtMs: NINE + to * MIN },
  status: 'pending',
  ...over,
});
const keys = (groups: ListedRecording[][]) => groups.map((g) => g.map((r) => r.key));

describe('suggestGroups', () => {
  it('ends a group at a break that is exactly the limit, and not at one that is shorter', () => {
    const at = (gap: number) => keys(suggestGroups([listed('a', 0, 10), listed('b', 10 + gap, 80)], 60));
    expect(at(60)).toEqual([]);
    expect(at(59.99)).toEqual([['a', 'b']]);
  });

  it('leaves out a recording of 2 seconds between two others, and measures the break without it', () => {
    const blip = listed('blip', 40, 40 + 2 / 60);
    expect(keys(suggestGroups([listed('b', 60, 70), blip, listed('a', 0, 10)], 60))).toEqual([['a', 'b']]);
    expect(keys(suggestGroups([listed('b', 80, 90), blip, listed('a', 0, 10)], 60))).toEqual([]);
  });

  it('takes a recording of 10 seconds, and no group of one', () => {
    expect(keys(suggestGroups([listed('a', 0, 10), listed('b', 11, 11 + 10 / 60), listed('c', 300, 310)], 60))).toEqual([['a', 'b']]);
  });

  it('leaves out what is transcribed, in a draft, or without a date', () => {
    const undated = { session: { startedAtMs: new Date(2000, 0, 1).getTime(), endedAtMs: new Date(2000, 0, 1, 1).getTime() } };
    const all = [listed('a', 0, 10), listed('b', 11, 20, { status: 'transcribed' }), listed('c', 21, 30, { status: 'notes' }), listed('d', 31, 40, { draft: 'x' }), listed('e', 0, 0, undated), listed('f', 41, 50)];
    expect(keys(suggestGroups(all, 60))).toEqual([['a', 'f']]);
  });

  it('measures the break from the latest end, when a long recording holds a short one', () => {
    expect(keys(suggestGroups([listed('long', 0, 120), listed('short', 10, 20), listed('next', 130, 140)], 60))).toEqual([['long', 'short', 'next']]);
  });
});

describe('hasDate', () => {
  it('is false before 2020', () => {
    expect([new Date(2000, 0, 1), new Date(2019, 11, 31, 23, 59), new Date(2020, 0, 1)].map((d) => hasDate(d.getTime()))).toEqual([false, false, true]);
  });
});

const r = (key: string, startedAtMs = NINE): DraftRecording => ({ key, startedAtMs, durationSec: 60 });
const shape = (drafts: Draft[]) => Object.fromEntries(drafts.map((d) => [d.id, d.recordings.map((x) => x.key)]));

describe('the changes to drafts', () => {
  it('makes a draft, adds to it in time order, and moves a recording between drafts', () => {
    let d = assign([], [r('b', NINE + 1)], { id: 'one', name: 'Kitchen' });
    d = assign(d, [r('a')], { id: 'one' });
    expect(d).toEqual([{ id: 'one', name: 'Kitchen', recordings: [r('a'), r('b', NINE + 1)] }]);
    d = assign(d, [r('a')], { id: 'two', extends: 'x_transkript.md' });
    expect(shape(d)).toEqual({ one: ['b'], two: ['a'] });
    expect(d[1]).toMatchObject({ name: '', extends: 'x_transkript.md' });
    // The last recording leaves, and the draft with it.
    expect(shape(assign(d, [r('b', NINE + 1)], { id: 'two' }))).toEqual({ two: ['a', 'b'] });
  });

  it('removes, renames and discards, and returns the same list when nothing changes', () => {
    const d = assign([], [r('a'), r('b')], { id: 'one' });
    expect(shape(remove(d, ['a']))).toEqual({ one: ['b'] });
    expect(remove(d, ['a', 'b'])).toEqual([]);
    expect(rename(d, 'one', 'New')[0]!.name).toBe('New');
    expect(discard(d, 'one')).toEqual([]);
    for (const same of [assign(d, [], { id: 'two' }), assign(d, [r('a')], { id: 'one' }), remove(d, ['x']), rename(d, 'one', ''), rename(d, 'x', 'y'), discard(d, 'x')]) expect(same).toBe(d);
  });

  it('drops a written draft from the list and from everything undo can bring back', () => {
    let h = changed(NO_CHANGES, assign([], [r('a')], { id: 'one' }));
    h = changed(h, assign(h.drafts, [r('b')], { id: 'two' }));
    h = changed(h, rename(h.drafts, 'two', 'Later'));
    h = written(h, 'one', ['a'], 'f_transkript.md');
    expect(shape(h.drafts)).toEqual({ two: ['b'] });
    h = undone(h);
    expect(h.drafts).toEqual([{ id: 'two', name: '', recordings: [r('b')] }]);
    expect(shape(undone(h).drafts)).toEqual({});
  });

  it('lets a recording that joined a draft after its transcript was finished go to the same file', () => {
    const h = written(changed(NO_CHANGES, assign([], [r('a'), r('b')], { id: 'one', name: 'Kitchen' })), 'one', ['a'], 'f_transkript.md');
    expect(h.drafts).toEqual([{ id: 'one', name: 'Kitchen', recordings: [r('b')], extends: 'f_transkript.md' }]);
  });
});

describe('random changes', () => {
  const key = fc.constantFrom('a', 'b', 'c', 'd', 'e');
  const id = fc.constantFrom('one', 'two', 'three');
  const action = fc.oneof(
    fc.record({ do: fc.constant('assign' as const), keys: fc.uniqueArray(key), id }),
    fc.record({ do: fc.constant('remove' as const), keys: fc.uniqueArray(key), id }),
    fc.record({ do: fc.constant('rename' as const), keys: fc.uniqueArray(key), id }),
    fc.record({ do: fc.constant('discard' as const), keys: fc.uniqueArray(key), id }),
  );

  it('never put a recording into two drafts or lose one, and undo gives each earlier list', () => {
    fc.assert(
      fc.property(fc.array(action, { maxLength: 20 }), (actions) => {
        let h = NO_CHANGES;
        const seen = [h.drafts];
        /** Where each recording should be. */
        const home = new Map<string, string>();
        for (const a of actions) {
          const before = JSON.stringify(h);
          const d = h.drafts;
          const next =
            a.do === 'assign' ? assign(d, a.keys.map((k) => r(k)), { id: a.id }) : a.do === 'remove' ? remove(d, a.keys) : a.do === 'rename' ? rename(d, a.id, a.keys.join()) : discard(d, a.id);
          const after = changed(h, next);
          expect(JSON.stringify(h)).toBe(before);
          if (after !== h) seen.push(after.drafts);
          h = after;
          if (a.do === 'assign') for (const k of a.keys) home.set(k, a.id);
          if (a.do === 'remove') for (const k of a.keys) home.delete(k);
          if (a.do === 'discard') for (const [k, i] of home) if (i === a.id) home.delete(k);
          const found = h.drafts.flatMap((x) => x.recordings.map((y) => [y.key, x.id]));
          expect(found.sort()).toEqual([...home].sort());
          expect(h.drafts.every((x) => x.recordings.length > 0)).toBe(true);
        }
        for (const earlier of seen.reverse().slice(1)) {
          h = undone(h);
          expect(h.drafts).toEqual(earlier);
        }
        expect(undone(h)).toBe(h);
      }),
    );
  });
});
