import { describe, expect, it } from 'vitest';
import { collect, include, isCollected, NOTHING, range, release, toggle, type Candidate } from '../../src/app/selection';

const c = (key: string, over: Partial<Candidate> = {}): Candidate => ({ key, isShort: false, inTopic: false, locked: false, ...over });
const shape = (s: typeof NOTHING) => [[...s.keys].sort(), [...s.leftOut].sort()];

describe('a selection', () => {
  it('takes and releases single recordings, whatever they are', () => {
    let s = toggle(NOTHING, 'a');
    s = toggle(s, 'b');
    expect(shape(toggle(s, 'a'))).toEqual([['b'], []]);
    expect(shape(NOTHING)).toEqual([[], []]);
  });

  it('collects the unsorted recordings of a stretch, and remembers what it left out', () => {
    const day = [c('a'), c('blip', { isShort: true }), c('b'), c('mine', { inTopic: true }), c('busy', { locked: true })];
    const s = collect(NOTHING, day);
    expect(shape(s)).toEqual([['a', 'b'], ['blip', 'mine']]);
    expect(isCollected(s, day)).toBe(true);
    expect(shape(include(s, ['blip']))).toEqual([['a', 'b', 'blip'], ['mine']]);
    expect(shape(release(s, day))).toEqual([[], []]);
  });

  it('collects short recordings when a stretch has nothing else, and sorted ones when all are', () => {
    expect(shape(collect(NOTHING, [c('blip', { isShort: true }), c('mine', { inTopic: true })]))).toEqual([['blip'], ['mine']]);
    expect(shape(collect(NOTHING, [c('mine', { inTopic: true })]))).toEqual([['mine'], []]);
    expect(collect(NOTHING, [c('busy', { locked: true })])).toBe(NOTHING);
  });

  it('adds a second stretch to the first', () => {
    expect(shape(collect(collect(NOTHING, [c('a')]), [c('b')]))).toEqual([['a', 'b'], []]);
  });

  it('extends from the last recording taken, in both directions, and always takes the end', () => {
    const order = [c('a'), c('b'), c('blip', { isShort: true }), c('d')];
    expect(shape(range(toggle(NOTHING, 'b'), order, 'd'))).toEqual([['b', 'd'], ['blip']]);
    expect(shape(range(toggle(NOTHING, 'd'), order, 'a'))).toEqual([['a', 'b', 'd'], ['blip']]);
    expect(shape(range(toggle(NOTHING, 'a'), order, 'blip'))).toEqual([['a', 'b', 'blip'], []]);
    expect(shape(range(NOTHING, order, 'b'))).toEqual([['b'], []]);
  });
});
