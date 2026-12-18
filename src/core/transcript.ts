// Turns per-chunk transcription results into one session transcript.
//
// Consecutive chunks of a run share `overlap` seconds of audio, so both transcribe those seconds:
// - the doubled words are removed at the middle of the overlap, word by word, so an utterance that runs
//   across a chunk boundary keeps every word;
// - the same doubled words tell which speaker of one chunk is which speaker of the next. Gemini numbers
//   speakers anew in every request, so `spk_1` of two chunks need not be one person.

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
}

/**
 * How speakers that the overlap vote leaves unlinked are treated:
 * - cautious: they get new labels, so two people never share one, but one person may get two;
 * - generous: when exactly one speaker on each side is left, those two are linked as well.
 */
export type LinkPolicy = 'cautious' | 'generous';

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

/** The overlap between chunk `a` and the next chunk `b` of the same run, in run-audio seconds, or null. */
function overlapOf(a: Chunk, b: Chunk): { from: number; to: number } | null {
  if (a.runIndex !== b.runIndex) return null;
  const to = a.startSec + a.durationSec;
  return b.startSec < to ? { from: b.startSec, to } : null;
}

const firstAppearance = (words: Word[]) => [...new Set(words.map((w) => w.speaker))];

export function linkSpeakers(chunks: ChunkWords[], policy: LinkPolicy): { labels: Record<string, string>[]; links: SpeakerLink[] } {
  let next = 1;
  const fresh = () => `S${next++}`;
  const labels: Record<string, string>[] = [];
  const links: SpeakerLink[] = [];

  chunks.forEach((cur, i) => {
    const map: Record<string, string> = {};
    const prev = i > 0 ? chunks[i - 1] : undefined;
    const ov = prev ? overlapOf(prev.chunk, cur.chunk) : null;

    if (prev && ov) {
      const inOverlap = (c: ChunkWords) =>
        c.words.map((w) => ({ ...w, run: c.chunk.startSec + w.startSec })).filter((w) => w.run >= ov.from && w.run < ov.to);
      const prevWords = inOverlap(prev);
      const curWords = inOverlap(cur);

      // Votes: for each speaker here, which earlier speaker said the same words at the same time.
      const candidates: { speaker: string; label: string; votes: number; words: number }[] = [];
      for (const speaker of firstAppearance(curWords)) {
        const own = curWords.filter((w) => w.speaker === speaker);
        const tally = new Map<string, number>();
        for (const w of own) {
          const match = prevWords.find((p) => norm(p.text) === norm(w.text) && Math.abs(p.run - w.run) <= MATCH_TOLERANCE_SEC);
          if (match) tally.set(match.speaker, (tally.get(match.speaker) ?? 0) + 1);
        }
        for (const [prevSpeaker, votes] of tally) {
          if (votes >= MIN_VOTES && votes * 2 > own.length) {
            candidates.push({ speaker, label: labels[i - 1]![prevSpeaker]!, votes, words: own.length });
          }
        }
      }
      // Strongest evidence first; a label goes to one speaker only.
      candidates.sort((a, b) => b.votes - a.votes);
      const used = new Set<string>();
      for (const c of candidates) {
        if (map[c.speaker] || used.has(c.label)) continue;
        map[c.speaker] = c.label;
        used.add(c.label);
        links.push({ chunkIndex: i, speaker: c.speaker, label: c.label, via: 'vote', votes: c.votes, words: c.words });
      }

      if (policy === 'generous') {
        // A speaker whose overlap words matched a label that a stronger match took is still that label's
        // person, Gemini having split them in two, so it never pairs with someone else by elimination.
        const voted = new Set(candidates.map((c) => c.speaker));
        const leftHere = firstAppearance(cur.words).filter((s) => !map[s] && !voted.has(s));
        const leftBefore = [...new Set(Object.values(labels[i - 1]!))].filter((l) => !used.has(l));
        if (leftHere.length === 1 && leftBefore.length === 1) {
          map[leftHere[0]!] = leftBefore[0]!;
          links.push({ chunkIndex: i, speaker: leftHere[0]!, label: leftBefore[0]!, via: 'elimination' });
        }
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
 * The words that stay in the transcript, each with the index of the chunk it came from, in chunk time and with
 * Gemini's per-chunk speaker id. The middle of each overlap divides its words between the two chunks.
 */
export function keptWords(chunks: ChunkWords[]): { chunkIndex: number; word: Word }[] {
  const out: { chunkIndex: number; word: Word }[] = [];
  chunks.forEach((cur, i) => {
    const before = i > 0 ? overlapOf(chunks[i - 1]!.chunk, cur.chunk) : null;
    const after = i + 1 < chunks.length ? overlapOf(cur.chunk, chunks[i + 1]!.chunk) : null;
    for (const w of cur.words) {
      const run = cur.chunk.startSec + w.startSec;
      if (before && run < (before.from + before.to) / 2) continue;
      if (after && run >= (after.from + after.to) / 2) continue;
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
