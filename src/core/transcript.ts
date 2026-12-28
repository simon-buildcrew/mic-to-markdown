// Turns per-chunk transcription results into one session transcript.
//
// Consecutive chunks of a run share `overlap` seconds of audio, so both transcribe those seconds:
// - the doubled words are removed at a word both chunks heard, so an utterance that runs across a chunk
//   boundary keeps every word;
// - the same doubled words tell which speaker of one chunk is which speaker of the next. Gemini numbers
//   speakers anew in every request, so `spk:0` of two chunks need not be one person.

import type { Chunk } from './wavHeader';

/** One word as transcribed; times are seconds into the chunk's audio, `speaker` is Gemini's per-chunk id. */
export interface Word {
  speaker: string;
  startSec: number;
  endSec: number;
  text: string;
}

export interface ChunkWords {
  chunk: Chunk;
  words: Word[];
  /**
   * Speakers that may be the same person as another speaker of this chunk: the chunk was transcribed in
   * several requests, and no link tied these to the others. Elimination assumes that each of a chunk's speakers
   * is a different person, so it never runs between a chunk that lists any and its neighbour.
   */
  mayRepeat?: string[];
}

/**
 * How speakers that the overlap vote leaves unlinked are treated:
 * - cautious: they get new labels, so two people never share one, but one person may get two;
 * - generous: when exactly one speaker on each side is left, those two are linked as well.
 */
export type LinkPolicy = 'cautious' | 'generous';

/**
 * The policy the app uses. In a two-person dialogue, once the vote links one speaker the other is the only one
 * left on each side, and the generous policy links that pair too.
 */
export const DEFAULT_LINK_POLICY: LinkPolicy = 'generous';

export interface SpeakerLink {
  chunkIndex: number;
  /** Gemini's id inside that chunk. */
  speaker: string;
  /** The session-wide label, S1, S2, … */
  label: string;
  via: 'vote' | 'elimination' | 'new';
  /** For `vote`: overlap words that matched the linked speaker, out of this speaker's overlap words. */
  votes?: number;
  words?: number;
}

/** Two words are the same word when their text matches and they start within this many seconds. */
const MATCH_TOLERANCE_SEC = 0.75;
/** A vote links only with at least this many matching words, and more than half of the speaker's overlap words. */
const MIN_VOTES = 2;

const norm = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** Whether two words, timed on one clock, are the same word heard twice. */
export const sameWord = (a: Word, b: Word) => norm(a.text) === norm(b.text) && Math.abs(a.startSec - b.startSec) <= MATCH_TOLERANCE_SEC;

/** The overlap between chunk `a` and the next chunk `b` of the same run, in run-audio seconds, or null. */
function overlapOf(a: Chunk, b: Chunk): { from: number; to: number } | null {
  if (a.runIndex !== b.runIndex) return null;
  const to = a.startSec + a.durationSec;
  return b.startSec < to ? { from: b.startSec, to } : null;
}

export const firstAppearance = (words: Word[]) => [...new Set(words.map((w) => w.speaker))];

/** A word on a clock shared by the two lists being linked. */
export interface TimedWord {
  speaker: string;
  text: string;
  at: number;
}

export interface PairLink {
  speaker: string;
  /** The earlier list's speaker this one is. */
  to: string;
  via: 'vote' | 'elimination';
  votes?: number;
  words?: number;
}

/**
 * Which speakers of a later word list are speakers of an earlier one, from the words both lists hold:
 * `prevShared` and `curShared` are each list's words inside the audio both heard, on one clock.
 * `prevSpeakers` and `curSpeakers` are every speaker of each list, including those silent in the shared audio,
 * which the generous policy's elimination step counts.
 * `minVotes`: how many of a speaker's shared words must match one earlier speaker before the two are linked.
 */
export function linkPair(
  prevShared: TimedWord[],
  curShared: TimedWord[],
  prevSpeakers: string[],
  curSpeakers: string[],
  policy: LinkPolicy,
  { minVotes = MIN_VOTES }: { minVotes?: number } = {},
): PairLink[] {
  // Votes: for each speaker here, which earlier speaker said the same words at the same time.
  const candidates: { speaker: string; to: string; votes: number; words: number }[] = [];
  for (const speaker of [...new Set(curShared.map((w) => w.speaker))]) {
    const own = curShared.filter((w) => w.speaker === speaker);
    const tally = new Map<string, number>();
    for (const w of own) {
      const match = prevShared.find((p) => norm(p.text) === norm(w.text) && Math.abs(p.at - w.at) <= MATCH_TOLERANCE_SEC);
      if (match) tally.set(match.speaker, (tally.get(match.speaker) ?? 0) + 1);
    }
    for (const [to, votes] of tally) {
      if (votes >= minVotes && votes * 2 > own.length) candidates.push({ speaker, to, votes, words: own.length });
    }
  }
  // Strongest evidence first; an earlier speaker goes to one speaker only.
  candidates.sort((a, b) => b.votes - a.votes);
  const links: PairLink[] = [];
  const linked = new Set<string>();
  const used = new Set<string>();
  for (const c of candidates) {
    if (linked.has(c.speaker) || used.has(c.to)) continue;
    linked.add(c.speaker);
    used.add(c.to);
    links.push({ speaker: c.speaker, to: c.to, via: 'vote', votes: c.votes, words: c.words });
  }

  if (policy === 'generous') {
    // A speaker whose shared words matched an earlier speaker that a stronger match took is still that
    // speaker's person, Gemini having split them in two, so it never pairs with someone else by elimination.
    const voted = new Set(candidates.map((c) => c.speaker));
    const leftHere = curSpeakers.filter((s) => !linked.has(s) && !voted.has(s));
    const leftBefore = prevSpeakers.filter((s) => !used.has(s));
    if (leftHere.length === 1 && leftBefore.length === 1) {
      links.push({ speaker: leftHere[0]!, to: leftBefore[0]!, via: 'elimination' });
    }
  }
  return links;
}

/**
 * `minVotes`: how many of a speaker's overlap words must match one speaker of the previous chunk before the two
 * are linked; a speaker with fewer gets a new label.
 */
export function linkSpeakers(
  chunks: ChunkWords[],
  policy: LinkPolicy,
  { minVotes = MIN_VOTES }: { minVotes?: number } = {},
): { labels: Record<string, string>[]; links: SpeakerLink[] } {
  let next = 1;
  const fresh = () => `S${next++}`;
  const labels: Record<string, string>[] = [];
  const links: SpeakerLink[] = [];

  chunks.forEach((cur, i) => {
    const map: Record<string, string> = {};
    const prev = i > 0 ? chunks[i - 1] : undefined;
    const ov = prev ? overlapOf(prev.chunk, cur.chunk) : null;

    if (prev && ov) {
      const shared = (c: ChunkWords) =>
        c.words
          .map((w) => ({ speaker: w.speaker, text: w.text, at: c.chunk.startSec + w.startSec }))
          .filter((w) => w.at >= ov.from && w.at < ov.to);
      const pairPolicy = prev.mayRepeat?.length || cur.mayRepeat?.length ? 'cautious' : policy;
      const pairs = linkPair(shared(prev), shared(cur), firstAppearance(prev.words), firstAppearance(cur.words), pairPolicy, { minVotes });
      for (const l of pairs) {
        const label = labels[i - 1]![l.to]!;
        map[l.speaker] = label;
        links.push({ chunkIndex: i, speaker: l.speaker, label, via: l.via, ...(l.via === 'vote' ? { votes: l.votes, words: l.words } : {}) });
      }
    }

    for (const speaker of firstAppearance(cur.words)) {
      if (map[speaker]) continue;
      map[speaker] = fresh();
      if (i > 0) links.push({ chunkIndex: i, speaker, label: map[speaker], via: 'new' });
    }
    labels.push(map);
  });
  return { labels, links };
}

/** Wall-clock seconds since the session start for a time inside the chunk's audio. */
export function toWall(chunk: Chunk, t: number): number {
  let range = chunk.ranges[0]!;
  for (const r of chunk.ranges) if (r.chunkOffsetSec <= t) range = r;
  return range.wallStartSec + (t - range.chunkOffsetSec);
}

/**
 * The inverse of `toWall`: seconds into the chunk's audio. A time in the break between two files gives the start of the
 * second one. Where two files overlap in time, the later one counts.
 */
export function fromWall(chunk: Chunk, wallSec: number): number {
  const at = chunk.ranges.findLastIndex((r) => r.wallStartSec <= wallSec);
  if (at < 0) return 0;
  const { chunkOffsetSec, wallStartSec } = chunk.ranges[at]!;
  return Math.min(chunkOffsetSec + wallSec - wallStartSec, chunk.ranges[at + 1]?.chunkOffsetSec ?? chunk.durationSec);
}

/**
 * Where the transcript switches from chunk `prev` to chunk `cur`: which of each chunk's words, by run-audio
 * time on that chunk's own clock, stay.
 *
 * Both chunks transcribe the overlap and time its words independently, so one cut time applied to both clocks
 * can keep a word twice or drop it. The cut is therefore a word both chunks heard, the matched pair nearest the
 * overlap's middle: `prev` keeps it, `cur` starts after it. Without a matched pair, the cut is the middle.
 * A chunk without words in the overlap, such as one whose start Gemini refused, heard nothing to cut against,
 * so its neighbour keeps all of its own words there.
 */
function cutBetween(prev: ChunkWords, cur: ChunkWords): { keepPrev: (run: number) => boolean; keepCur: (run: number) => boolean } | null {
  const ov = overlapOf(prev.chunk, cur.chunk);
  if (!ov) return null;
  const mid = (ov.from + ov.to) / 2;
  // A word at the overlap's edge can fall just outside it by one chunk's clock, so the search reaches a match
  // tolerance beyond both edges.
  const inOverlap = (c: ChunkWords) =>
    c.words
      .map((w) => ({ text: norm(w.text), run: c.chunk.startSec + w.startSec }))
      .filter((w) => w.run >= ov.from - MATCH_TOLERANCE_SEC && w.run < ov.to + MATCH_TOLERANCE_SEC);
  const prevWords = inOverlap(prev);
  const curWords = inOverlap(cur);
  if (prevWords.length === 0 || curWords.length === 0) return null;
  let best: { a: number; b: number; distance: number } | null = null;
  for (const a of prevWords) {
    for (const b of curWords) {
      if (a.text !== b.text || Math.abs(a.run - b.run) > MATCH_TOLERANCE_SEC) continue;
      const distance = Math.abs((a.run + b.run) / 2 - mid);
      if (!best || distance < best.distance) best = { a: a.run, b: b.run, distance };
    }
  }
  if (!best) return { keepPrev: (run) => run < mid, keepCur: (run) => run >= mid };
  const { a, b } = best;
  return { keepPrev: (run) => run <= a, keepCur: (run) => run > b };
}

/**
 * The words that stay in the transcript, each with the index of the chunk it came from, in chunk time and with
 * Gemini's per-chunk speaker id.
 */
export function keptWords(chunks: ChunkWords[]): { chunkIndex: number; word: Word }[] {
  const cuts = chunks.slice(1).map((cur, i) => cutBetween(chunks[i]!, cur));
  const out: { chunkIndex: number; word: Word }[] = [];
  chunks.forEach((cur, i) => {
    const before = i > 0 ? cuts[i - 1] : null;
    const after = i < cuts.length ? cuts[i] : null;
    for (const w of cur.words) {
      const run = cur.chunk.startSec + w.startSec;
      if (before && !before.keepCur(run)) continue;
      if (after && !after.keepPrev(run)) continue;
      out.push({ chunkIndex: i, word: w });
    }
  });
  return out;
}

/** The session's words in order, with session-wide speaker labels and wall-clock times. */
export function assembleTranscript(chunks: ChunkWords[], opts: { policy: LinkPolicy }): { words: Word[]; links: SpeakerLink[] } {
  const { labels, links } = linkSpeakers(chunks, opts.policy);
  const words = keptWords(chunks).map(({ chunkIndex, word: w }) => {
    const chunk = chunks[chunkIndex]!.chunk;
    return { ...w, speaker: labels[chunkIndex]![w.speaker]!, startSec: toWall(chunk, w.startSec), endSec: toWall(chunk, w.endSec) };
  });
  return { words, links };
}
