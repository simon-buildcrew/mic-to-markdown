import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PartsStore, partsKey, recordingKey } from '../src/core/partsStore';
import type { Part } from '../src/core/pipeline';
import type { Chunk } from '../src/core/wavHeader';

const chunk = { runIndex: 0, startSec: 0, durationSec: 60, ranges: [] } as unknown as Chunk;
const part = (text: string, failed = false): Part => ({
  cw: { chunk, words: [{ speaker: 'spk:0', startSec: 0, endSec: 1, text }], mayRepeat: [] },
  holes: failed ? [{ piece: chunk, fromSec: 10, toSec: 20, why: 'failed', status: 503 }] : [],
});
let dbs = 0;
const DAY = 24 * 3600_000;
const NOW = Date.parse('2026-12-28T10:00:00Z');
const open = (dbName: string, at = NOW) => new PartsStore(dbName, () => new Date(at));

afterEach(() => vi.restoreAllMocks());

describe('PartsStore', () => {
  it('brings the parts of each recording back in a new tab', async () => {
    const db = `p${dbs++}`;
    const tab = open(db);
    await tab.of('a').set(0, part('one'));
    await tab.of('a').set(1, part('two', true));
    await tab.of('b').set(0, part('other'));
    const next = open(db);
    expect(next.finished('a')).toBe(0);
    await next.load();
    expect(next.of('a').get(0)).toEqual(part('one'));
    expect(next.of('a').get(1)).toEqual(part('two', true));
    // A part with a failed request is sent again, so it does not count.
    expect([next.finished('a'), next.finished('b'), next.untilClosed('a')]).toEqual([1, 1, false]);
  });

  it('forgets the parts of the recordings it is told to, and only those', async () => {
    const db = `p${dbs++}`;
    const tab = open(db);
    await tab.of('a').set(0, part('one'));
    await tab.of('a').set(12, part('last'));
    await tab.of('ab').set(0, part('other'));
    await tab.drop(['a', 'never stored']);
    expect([tab.finished('a'), tab.finished('ab')]).toEqual([0, 1]);
    const next = open(db);
    await next.load();
    expect([next.finished('a'), next.finished('ab')]).toEqual([0, 1]);
  });

  it('deletes parts older than 30 days', async () => {
    const db = `p${dbs++}`;
    await open(db, NOW - 31 * DAY).of('old').set(0, part('one'));
    await open(db, NOW - 29 * DAY).of('new').set(0, part('two'));
    const tab = open(db);
    await tab.load();
    expect([tab.finished('old'), tab.finished('new')]).toEqual([0, 1]);
    // They are gone from the database too.
    const earlier = open(db, NOW - 20 * DAY);
    await earlier.load();
    expect(earlier.finished('old')).toBe(0);
  });

  it('reads the parts that are still good when an expired one cannot be deleted', async () => {
    const db = `p${dbs++}`;
    await open(db, NOW - 31 * DAY).of('a').set(0, part('one'));
    await open(db).of('b').set(0, part('two'));
    vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(() => {
      throw new DOMException('disk full', 'QuotaExceededError');
    });
    const tab = open(db);
    await tab.load();
    expect([tab.finished('a'), tab.finished('b')]).toEqual([0, 1]);
  });

  it('forgets every recording it is told to when the first one cannot be deleted, also after the next read', async () => {
    const db = `p${dbs++}`;
    const tab = open(db);
    for (const key of ['a', 'b', 'c']) await tab.of(key).set(0, part(key));
    const refused = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementationOnce(() => {
      throw new DOMException('disk full', 'QuotaExceededError');
    });
    await expect(tab.drop(['a', 'b'])).rejects.toThrow('disk full');
    expect(['a', 'b', 'c'].map((k) => tab.finished(k))).toEqual([0, 0, 1]);
    refused.mockImplementation(() => {
      throw new DOMException('disk full', 'QuotaExceededError');
    });
    await tab.load();
    expect(['a', 'b', 'c'].map((k) => tab.finished(k))).toEqual([0, 0, 1]);
    // What a new run finishes stays apart from the old parts.
    await tab.of('a').set(1, part('new'));
    expect([tab.finished('a'), tab.untilClosed('a')]).toEqual([1, true]);
    refused.mockRestore();
    const next = open(db);
    await tab.of('a').set(1, part('new'));
    await next.load();
    expect([next.of('a').get(0), next.of('a').get(1), next.finished('b')]).toEqual([undefined, part('new'), 0]);
  });

  it('keeps the parts in memory when the browser refuses to store them, and says so', async () => {
    const db = `p${dbs++}`;
    const tab = open(db);
    const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
      throw new DOMException('no space left', 'QuotaExceededError');
    });
    await tab.of('a').set(0, part('one'));
    put.mockRestore();
    await tab.of('a').set(1, part('two'));
    expect([tab.finished('a'), tab.untilClosed('a'), tab.untilClosed('b')]).toEqual([2, true, false]);
    // Reading the folder again loses nothing.
    await tab.load();
    expect(tab.finished('a')).toBe(2);
    await tab.drop(['a']);
    expect([tab.finished('a'), tab.untilClosed('a')]).toEqual([0, false]);
  });

  it('fails to load when the database cannot be read', async () => {
    vi.spyOn(indexedDB, 'open').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    await expect(open(`p${dbs++}`).load()).rejects.toThrow('denied');
  });
});

describe('partsKey', () => {
  const file = { name: 'a.wav', sizeBytes: 10, lastModifiedMs: 5000 };
  const settings = { chunkDurationSec: 840, chunkOverlapSec: 60, sessionGapSec: 10, minFreeHours: 24, postProcessingEnabled: false, glossary: [] };

  it('tells recordings apart by name, size and modified time, and the settings', () => {
    const keys = [
      partsKey(recordingKey([file]), settings),
      partsKey(recordingKey([file]), { ...settings, chunkOverlapSec: 30 }),
      partsKey(recordingKey([{ ...file, sizeBytes: 11 }]), settings),
      partsKey(recordingKey([{ ...file, lastModifiedMs: 6000 }]), settings),
      partsKey(recordingKey([file, { ...file, name: 'b.wav' }]), settings),
    ];
    expect(new Set(keys).size).toBe(keys.length);
    expect(partsKey(recordingKey([{ ...file }]), { ...settings })).toBe(keys[0]);
  });
});
