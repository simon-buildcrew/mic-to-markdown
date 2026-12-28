import { describe, expect, it } from 'vitest';
import type { RecordingView, TopicView } from '../../src/app/model';
import { Letters, overview } from '../../src/app/overview';

const at = (h: number, m = 0) => new Date(2026, 11, 22, h, m).getTime();
const view = (key: string, h: number, over: Partial<RecordingView> = {}): RecordingView => ({ key, session: { id: key, startedAtMs: at(h), endedAtMs: at(h, 20), files: [] }, status: 'pending', ...over });
const draft = (id: string, keys: [string, number][], over: { name?: string; extends?: string } = {}): TopicView & { kind: 'draft' } => ({
  kind: 'draft', id, missing: [], draft: { id, name: '', recordings: keys.map(([key, h]) => ({ key, startedAtMs: at(h), durationSec: 1200 })), ...over },
});
const file = (id: string, recordings: string[], title: string | null = null): TopicView => ({ kind: 'transcript', id, title, extendable: true, recordings, complete: true, gaps: [] });

describe('overview', () => {
  it('shows a draft that adds to a transcript as one topic with it', () => {
    const recordings = [view('late', 20, { draft: 'd' }), view('b', 19, { status: 'transcribed' }), view('a', 18, { status: 'transcribed' })];
    const { topics, topicOf } = overview(recordings, [draft('d', [['late', 20]], { extends: 'trip_transkript.md' }), file('trip_transkript.md', ['b', 'a'], 'Summer trip')], new Letters());
    expect(topics).toHaveLength(1);
    expect(topics[0]).toMatchObject({ letter: 'A', name: 'Summer trip', label: 'Summer trip', recordings: [{ key: 'a', isNew: false }, { key: 'b', isNew: false }, { key: 'late', isNew: true }] });
    expect(['a', 'b', 'late'].map((k) => topicOf.get(k))).toEqual([topics[0], topics[0], topics[0]]);
  });

  it('names a topic after its start when it has no name, and keeps recordings that are not in the folder', () => {
    const d = { ...draft('d', [['a', 9], ['gone', 8]]), missing: [{ key: 'gone', startedAtMs: at(8), durationSec: 60 }] };
    const { topics } = overview([view('a', 9)], [d], new Letters());
    expect(topics[0]).toMatchObject({ name: '', label: '22 Dec 2026, 08:00', recordings: [{ key: 'gone', isMissing: true }, { key: 'a', isMissing: false }] });
  });

  it('keeps a draft whose transcript is not in the folder, and lists the newest topic first', () => {
    const { topics } = overview([view('b', 12), view('a', 9)], [draft('one', [['a', 9]], { extends: 'moved_transkript.md' }), draft('two', [['b', 12]])], new Letters());
    expect(topics.map((t) => [t.letter, t.draft?.id])).toEqual([['B', 'two'], ['A', 'one']]);
  });

  it('puts a recording that two transcripts cover into the one that its record names', () => {
    const both = [file('x_transkript.md', ['a']), file('y_transkript.md', ['a'])];
    expect(overview([view('a', 9, { status: 'transcribed', outputFile: 'y_transkript.md' })], both, new Letters()).topicOf.get('a')!.transcript!.id).toBe('y_transkript.md');
  });
});

describe('the letter of a topic', () => {
  it('stays when the topic becomes a file, when others come and go, and when a change is undone', () => {
    const letters = new Letters();
    const letterOf = (topics: TopicView[]) => Object.fromEntries(overview([view('a', 9), view('b', 12), view('c', 15)], topics, letters).topics.map((t) => [t.draft?.id ?? t.transcript!.id, t.letter]));
    expect(letterOf([draft('one', [['b', 12]]), draft('two', [['a', 9]])])).toEqual({ two: 'A', one: 'B' });
    expect(letterOf([draft('two', [['a', 9]])])).toEqual({ two: 'A' });
    expect(letterOf([draft('one', [['b', 12]]), file('a_transkript.md', ['a']), draft('three', [['c', 15]])])).toEqual({ one: 'B', 'a_transkript.md': 'A', three: 'C' });
  });

  it('is a new one for a topic that sends a recording of a finished topic again, and the recording shows that one', () => {
    const letters = new Letters();
    const recordings = [view('a', 9, { status: 'transcribed', outputFile: 'a_transkript.md' })];
    overview(recordings, [file('a_transkript.md', ['a'])], letters);
    const { topics, topicOf } = overview(recordings, [draft('again', [['a', 9]]), file('a_transkript.md', ['a'])], letters);
    expect(topics.map((t) => t.letter).sort()).toEqual(['A', 'B']);
    expect(topicOf.get('a')).toMatchObject({ letter: 'B', draft: { id: 'again' } });
  });

  it('is never given twice, also when a topic comes back whose letter went to another one', () => {
    const letters = new Letters();
    const lettersOf = (topics: TopicView[]) => overview([view('a', 9), view('b', 12)], topics, letters).topics.map((t) => t.letter).sort();
    expect(lettersOf([draft('one', [['a', 9], ['b', 12]])])).toEqual(['A']);
    expect(lettersOf([draft('two', [['a', 9]])])).toEqual(['A']);
    expect(lettersOf([draft('one', [['b', 12]]), draft('two', [['a', 9]])])).toEqual(['A', 'B']);
  });

  it('goes on after Z', () => {
    const topics = Array.from({ length: 28 }, (_, i) => draft(`d${i}`, [[`k${i}`, 0]]));
    expect(overview([], topics, new Letters()).topics.map((t) => t.letter)).toEqual(expect.arrayContaining(['Z', '27', '28']));
  });
});
