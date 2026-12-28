import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import type { Draft } from '../../src/app/topics';
import { topicStore } from '../../src/app/topicStore';
import { idbRequest } from '../../src/core/idb';

let dbs = 0;
const name = () => `topics-${dbs++}`;
const DRAFTS: Draft[] = [
  { id: 'one', name: 'Kitchen', recordings: [{ key: 'a', startedAtMs: 1, durationSec: 60 }] },
  { id: 'two', name: '', recordings: [{ key: 'b', startedAtMs: 2, durationSec: 60 }], extends: 'x_transkript.md' },
];

describe('topicStore', () => {
  it('reads no drafts before the first write, and then what was written', async () => {
    const db = name();
    expect(await topicStore(db).read()).toEqual([]);
    await topicStore(db).write(DRAFTS);
    expect(await topicStore(db).read()).toEqual(DRAFTS);
  });

  it.each([
    ['something else', 'drafts'],
    ['a draft without recordings', [{ id: 'one', name: '' }]],
    ['a recording without a key', [{ id: 'one', name: '', recordings: [{ startedAtMs: 1, durationSec: 1 }] }]],
    ['a draft that adds to something unknown', [{ ...DRAFTS[0], extends: 7 }]],
  ])('refuses to read %s', async (_label, value) => {
    const db = name();
    await idbRequest(db, 'topics', 'readwrite', (s) => s.put(value, 'drafts'));
    await expect(topicStore(db).read()).rejects.toThrow(/not in a form/);
  });
});
