// Scores speaker linking against a reference that says who said each word, as AMI's manual transcripts do.
//
// Gemini's own diarization errors and the linking's errors are told apart:
// - speakerErrorRateChunkOracle: each chunk's speakers mapped to their true person by majority, the best any
//   linking could do with Gemini's per-chunk speakers;
// - speakerErrorRate: each session label mapped to its true person by majority, what the transcript shows.
// The difference is what the linking adds.

import { keptWords, linkSpeakers, toWall, type ChunkWords, type LinkPolicy, type Word } from '../src/core/transcript';

/** One reference word; `speaker` is the true person, such as AMI's A to D. */
export type RefWord = Word;

/** A transcribed word counts as a reference word when the texts match and the start times are this close. */
const MATCH_SEC = 1.0;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const norm = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** The timed words of one speaker's AMI `*.words.xml`; punctuation and untimed entries are left out. */
export function parseAmiWords(xml: string, speaker: string): RefWord[] {
  const out: RefWord[] = [];
  for (const m of xml.matchAll(/<w\b([^>]*)>([^<]*)<\/w>/g)) {
    const attrs = m[1]!;
    if (/\bpunc="true"/.test(attrs)) continue;
    const start = /\bstarttime="([\d.]+)"/.exec(attrs);
    const end = /\bendtime="([\d.]+)"/.exec(attrs);
    if (!start || !end) continue;
    const text = m[2]!.replace(/&(\w+);/g, (e, name: string) => ENTITIES[name] ?? e);
    out.push({ speaker, startSec: Number(start[1]), endSec: Number(end[1]), text });
  }
  return out;
}

/**
 * The words of a Santa Barbara corpus `.trn` transcript (https://www.linguistics.ucsb.edu/research/santa-barbara-corpus-spoken-american-english).
 *
 * Each line is one intonation unit: start and end in seconds, the speaker (blank: the previous line's speaker),
 * and text with transcription marks. The file gives no word times, so a line's words are spread evenly over it.
 *
 * Dropped:
 * - speakers starting with `>`, such as `>ENV`, which are not people;
 * - vocal noises in parentheses, such as `(H)` or `(SNIFF)`;
 * - laughter `@`, pauses `..`, overlap brackets `[2 2]`, lengthening `=`, `%`, and voice-quality tags `<VOX VOX>`.
 */
export function parseSbcTrn(trn: string): RefWord[] {
  const out: RefWord[] = [];
  let speaker = '';
  for (const line of trn.split(/\r?\n/)) {
    // Start and end are separated by a tab, or by a space in older files.
    const m = /^\s*([\d.]+)\s+([\d.]+)\t([^\t]*)\t(.*)$/.exec(line);
    if (!m) continue;
    const [, start, end, who, text] = m;
    if (who!.trim()) speaker = who!.trim().replace(/:$/, '');
    if (!speaker || speaker.startsWith('>')) continue;
    const words = text!
      .split(/\s+/)
      .map((t) => t.replace(/\[\d*|\d*\]/g, ''))
      .filter((t) => !t.startsWith('(') && !/^<[A-Z]+$|^[A-Z]+>$/.test(t))
      .map((t) => t.replace(/[^\p{L}\p{N}'-]/gu, '').replace(/^-+|-+$/g, ''))
      .filter((t) => t.length > 0);
    const from = Number(start);
    const step = (Number(end) - from) / Math.max(words.length, 1);
    words.forEach((t, i) => {
      const s = Math.round((from + i * step) * 1000) / 1000;
      out.push({ speaker, startSec: s, endSec: Math.round((s + step) * 1000) / 1000, text: t });
    });
  }
  return out;
}

/** The true person who said a word with this text at session time `startSec`, or undefined when unknown. */
export type Truth = (text: string, startSec: number) => string | undefined;

/** Truth from timed reference words: the nearest word with the same text within MATCH_SEC. */
export function wordTruth(ref: RefWord[]): Truth {
  const index = new Map<string, RefWord[]>();
  for (const r of ref) index.set(norm(r.text), [...(index.get(norm(r.text)) ?? []), r]);
  return (text, startSec) => {
    let best: RefWord | undefined;
    for (const r of index.get(norm(text)) ?? []) {
      const d = Math.abs(r.startSec - startSec);
      if (d <= MATCH_SEC && (!best || d < Math.abs(best.startSec - startSec))) best = r;
    }
    return best?.speaker;
  };
}

/** Truth from turns that never overlap, as in synthetic speech: the turn a word starts in. */
export function turnTruth(turns: { speaker: string; startSec: number; endSec: number }[]): Truth {
  return (_text, startSec) => turns.find((t) => startSec >= t.startSec && startSec <= t.endSec)?.speaker;
}

function majority(votes: (string | undefined)[]): string | undefined {
  const counts = new Map<string, number>();
  for (const v of votes) if (v !== undefined) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best: string | undefined;
  for (const [k, n] of counts) if (best === undefined || n > counts.get(best)!) best = k;
  return best;
}

export function scoreLinking(chunks: ChunkWords[], truthOf: Truth, policy: LinkPolicy, linkOptions: { minVotes?: number } = {}) {
  // The true person of each chunk speaker, by majority over all of that speaker's words in the chunk.
  const personOf = chunks.map(({ chunk, words }) => {
    const votes = new Map<string, (string | undefined)[]>();
    for (const w of words) votes.set(w.speaker, [...(votes.get(w.speaker) ?? []), truthOf(w.text, toWall(chunk, w.startSec))]);
    return new Map([...votes].map(([s, v]) => [s, majority(v)]));
  });

  const { labels, links } = linkSpeakers(chunks, policy, linkOptions);

  // A label stands for the person of the chunk speaker that first received it. The first chunk's labels have
  // no link entry, so owners are read from `labels`.
  const labelOwner = new Map<string, string | undefined>();
  labels.forEach((map, i) => {
    for (const [speaker, label] of Object.entries(map)) if (!labelOwner.has(label)) labelOwner.set(label, personOf[i]!.get(speaker));
  });
  let wrongLinks = 0;
  const scoredLinks = links.map((l) => {
    const person = personOf[l.chunkIndex]!.get(l.speaker);
    const owner = labelOwner.get(l.label);
    const wrong = l.via !== 'new' && person !== undefined && owner !== undefined && person !== owner;
    if (wrong) wrongLinks++;
    return { ...l, person, labelOwner: owner, wrong };
  });

  const kept = keptWords(chunks).map(({ chunkIndex, word }) => ({
    label: labels[chunkIndex]![word.speaker]!,
    chunkPerson: personOf[chunkIndex]!.get(word.speaker),
    truth: truthOf(word.text, toWall(chunks[chunkIndex]!.chunk, word.startSec)),
  }));
  const matched = kept.filter((k) => k.truth !== undefined);

  const labelPerson = new Map<string, string | undefined>();
  for (const label of new Set(matched.map((k) => k.label))) {
    labelPerson.set(label, majority(matched.filter((k) => k.label === label).map((k) => k.truth)));
  }
  const labelsPerPerson = new Map<string, number>();
  for (const p of labelPerson.values()) if (p !== undefined) labelsPerPerson.set(p, (labelsPerPerson.get(p) ?? 0) + 1);

  const rate = (wrong: number) => (matched.length ? wrong / matched.length : 0);
  return {
    wrongLinks,
    /** Over all people: the labels each one ended up with, beyond the first. */
    splitPersons: [...labelsPerPerson.values()].reduce((s, n) => s + n - 1, 0),
    speakerErrorRate: rate(matched.filter((k) => labelPerson.get(k.label) !== k.truth).length),
    speakerErrorRateChunkOracle: rate(matched.filter((k) => k.chunkPerson !== k.truth).length),
    labels: labelPerson.size,
    people: labelsPerPerson.size,
    wordsMatched: matched.length,
    wordsKept: kept.length,
    /** Every speaker of the later chunks: the label it got, how, its true person and the label's first owner. */
    links: scoredLinks,
  };
}
