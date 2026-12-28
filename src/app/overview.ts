// What the screen shows as topics. A draft that adds to a transcript and that transcript are one topic to the user.

import { nameFromTitle } from '../core/markdown';
import { hasDate } from '../core/sessionGrouper';
import type { RecordingView, TopicView } from './model';
import { dateText, timeText } from './texts';

type DraftView = TopicView & { kind: 'draft' };
type TranscriptView = TopicView & { kind: 'transcript' };

export interface TopicRecordingView {
  key: string;
  startedAtMs: number;
  durationSec: number;
  /** Not in the topic's file yet. */
  isNew: boolean;
  /** Not in the recordings folder. */
  isMissing: boolean;
}

export interface Topic {
  /** Its number, which stays the same as long as the tab is open, also when the topic becomes a file. */
  n: number;
  letter: string;
  /** Empty for a topic without a name. */
  name: string;
  /** The name, or the start. */
  label: string;
  draft?: DraftView;
  transcript?: TranscriptView;
  /** In the order of the file. */
  recordings: TopicRecordingView[];
}

const letterOf = (n: number) => (n < 26 ? String.fromCharCode(65 + n) : String(n + 1));

/** Gives every topic a number that no other topic of this tab had. */
export class Letters {
  private readonly numbers = new Map<string, number>();
  /** The recordings each number had when it was last shown. */
  private readonly recordings: string[][] = [];

  /** `topics` by start. A topic under a new id that has recordings of one that is gone is the same topic. */
  assign(topics: { id: string; keys: string[] }[]): number[] {
    const inUse = new Set(topics.map((t) => this.numbers.get(t.id)));
    const numbers = topics.map(({ id, keys }) => {
      let n = this.numbers.get(id);
      if (n === undefined) {
        n = this.recordings.findIndex((earlier, i) => !inUse.has(i) && earlier.some((k) => keys.includes(k)));
        if (n < 0) n = this.recordings.length;
        this.numbers.set(id, n);
        inUse.add(n);
      }
      this.recordings[n] = keys;
      return n;
    });
    return numbers;
  }
}

const startText = (ms: number) => (hasDate(ms) ? `${dateText(ms)}, ${timeText(ms)}` : 'Without a date');
const inOrder = (a: TopicRecordingView, b: TopicRecordingView) => Number(hasDate(b.startedAtMs)) - Number(hasDate(a.startedAtMs)) || a.startedAtMs - b.startedAtMs;

/** The topics, newest first, and the topic of each recording in the folder. */
export function overview(recordings: RecordingView[], views: TopicView[], letters: Letters): { topics: Topic[]; topicOf: Map<string, Topic> } {
  const byKey = new Map(recordings.map((r) => [r.key, r]));
  const drafts = views.filter((t) => t.kind === 'draft');
  const transcripts = views.filter((t) => t.kind === 'transcript');

  const make = (transcript: TranscriptView | undefined, draft: DraftView | undefined): Omit<Topic, 'n' | 'letter'> => {
    const missing = new Set(draft?.missing.map((r) => r.key));
    const written = (transcript?.recordings ?? []).map((key) => {
      const { startedAtMs, endedAtMs } = byKey.get(key)!.session;
      return { key, startedAtMs, durationSec: (endedAtMs - startedAtMs) / 1000, isNew: false, isMissing: false };
    });
    const added = (draft?.draft.recordings ?? []).map((r) => ({ ...r, isNew: true, isMissing: missing.has(r.key) }));
    const all = [...written, ...added].sort(inOrder);
    const name = transcript ? nameFromTitle(transcript.title) : draft!.draft.name.trim();
    return { name, label: name || startText(all[0]!.startedAtMs), draft, transcript, recordings: all };
  };

  const made = [
    ...transcripts.map((t) => make(t, drafts.find((d) => d.draft.extends === t.id))),
    ...drafts.filter((d) => !transcripts.some((t) => t.id === d.draft.extends)).map((d) => make(undefined, d)),
  ].sort((a, b) => inOrder(a.recordings[0]!, b.recordings[0]!));
  const numbers = letters.assign(made.map((t) => ({ id: t.transcript?.id ?? t.draft!.id, keys: t.recordings.map((r) => r.key) })));
  const topics = made.map((t, i) => ({ ...t, n: numbers[i]!, letter: letterOf(numbers[i]!) }));

  const topicOf = new Map<string, Topic>();
  for (const t of topics) for (const { key } of t.recordings) if (!topicOf.has(key) || byKey.get(key)?.outputFile === t.transcript?.id) topicOf.set(key, t);
  // A recording that is transcribed can be in a draft as well, to be sent again; the draft is what the user did last.
  for (const t of topics) for (const { key, isNew } of t.recordings) if (isNew) topicOf.set(key, t);
  return { topics: topics.reverse(), topicOf };
}
