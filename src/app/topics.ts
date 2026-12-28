// Drafts of topics and the changes to them, as pure functions: each returns a new list, or the same one when it
// changes nothing. A recording is in one draft at most, and a draft holds at least one recording.

import { hasDate, type Session } from '../core/sessionGrouper';

/** `notes`: transcribed, but the transcript says that stretches are missing. */
export type RecordingStatus = 'pending' | 'transcribed' | 'notes';

export interface DraftRecording {
  /** Its `recordingKey`. */
  key: string;
  startedAtMs: number;
  durationSec: number;
}

/** A topic whose recordings are not all in its file yet. */
export interface Draft {
  id: string;
  /** Empty for a topic without a name. */
  name: string;
  /** By start. */
  recordings: DraftRecording[];
  /** The transcript that the recordings are added to. */
  extends?: string;
}

/** What the suggestions need to know of a recording in the folder. */
export interface ListedRecording {
  key: string;
  session: Pick<Session, 'startedAtMs' | 'endedAtMs'>;
  status: RecordingStatus;
  /** The id of the draft it is in. */
  draft?: string;
}

/** A shorter recording is a press of the button by mistake. */
const MIN_LENGTH_MS = 10_000;
export const isShort = ({ session: s }: Pick<ListedRecording, 'session'>) => s.endedAtMs - s.startedAtMs < MIN_LENGTH_MS;

/**
 * Recordings that probably belong together, oldest first: two or more that are neither transcribed nor in a draft,
 * with less than `breakMin` minutes between them.
 */
export function suggestGroups<R extends ListedRecording>(recordings: R[], breakMin: number): R[][] {
  const open = recordings
    .filter((r) => r.status === 'pending' && r.draft === undefined && hasDate(r.session.startedAtMs) && !isShort(r))
    .sort((a, b) => a.session.startedAtMs - b.session.startedAtMs);
  const groups: R[][] = [];
  let endMs = -Infinity;
  for (const r of open) {
    if (r.session.startedAtMs - endMs >= breakMin * 60_000) groups.push([]);
    groups[groups.length - 1]!.push(r);
    endMs = Math.max(endMs, r.session.endedAtMs);
  }
  return groups.filter((g) => g.length > 1);
}

function without(drafts: Draft[], keys: Set<string>): Draft[] {
  return drafts
    .map((d) => (d.recordings.some((r) => keys.has(r.key)) ? { ...d, recordings: d.recordings.filter((r) => !keys.has(r.key)) } : d))
    .filter((d) => d.recordings.length > 0);
}

/** Puts the recordings into the draft `to.id`, which is made if there is none, and out of any other. */
export function assign(drafts: Draft[], recordings: DraftRecording[], to: { id: string; name?: string; extends?: string }): Draft[] {
  const known = drafts.find((d) => d.id === to.id);
  const added = recordings.filter((r) => !known?.recordings.some((x) => x.key === r.key));
  if (added.length === 0) return drafts;
  const draft = known ?? { id: to.id, name: to.name ?? '', recordings: [], ...(to.extends === undefined ? {} : { extends: to.extends }) };
  const grown = { ...draft, recordings: [...draft.recordings, ...added].sort((a, b) => a.startedAtMs - b.startedAtMs) };
  const others = without(drafts, new Set(added.map((r) => r.key)));
  return known ? others.map((d) => (d.id === to.id ? grown : d)) : [...others, grown];
}

export function remove(drafts: Draft[], keys: string[]): Draft[] {
  const gone = new Set(keys);
  return drafts.some((d) => d.recordings.some((r) => gone.has(r.key))) ? without(drafts, gone) : drafts;
}

export function rename(drafts: Draft[], id: string, name: string): Draft[] {
  return drafts.some((d) => d.id === id && d.name !== name) ? drafts.map((d) => (d.id === id ? { ...d, name } : d)) : drafts;
}

export function discard(drafts: Draft[], id: string): Draft[] {
  return drafts.some((d) => d.id === id) ? drafts.filter((d) => d.id !== id) : drafts;
}

/** The drafts and their earlier states, the latest last. */
export interface History {
  drafts: Draft[];
  past: Draft[][];
}

export const NO_CHANGES: History = { drafts: [], past: [] };

export const changed = (h: History, drafts: Draft[]): History => (drafts === h.drafts ? h : { drafts, past: [...h.past, h.drafts] });

export const undone = (h: History): History => (h.past.length ? { drafts: h.past[h.past.length - 1]!, past: h.past.slice(0, -1) } : h);

/**
 * Takes the recordings `keys` of the draft `id` out, because the transcript `fileName` now holds them. A recording
 * that joined the draft meanwhile stays in it and goes to the same file. Undo ends here, or it would bring back a
 * topic that is finished.
 */
export function written({ drafts }: History, id: string, keys: string[], fileName: string): History {
  const gone = new Set(keys);
  const settled = drafts.flatMap((d) => {
    if (d.id !== id) return [d];
    const recordings = d.recordings.filter((r) => !gone.has(r.key));
    return recordings.length ? [{ ...d, recordings, extends: fileName }] : [];
  });
  return { drafts: settled, past: [] };
}
