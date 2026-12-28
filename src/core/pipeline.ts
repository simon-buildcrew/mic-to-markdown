// Runs recordings from WAV files to a written transcript: per recording plan the chunks, cut, encode and transcribe
// each, and assemble the words; then write them into the topic's file, and only then record them in the state.
//
// The transcript is written before the state. A crash or cancel between the two leaves a transcript the state
// does not know about, which reconcileFromTranscripts repairs; the reverse order could mark a recording as
// transcribed with no transcript anywhere, and the cleanup would then delete it.

import { isGone, isNotFound, MIC_UNREACHABLE, readExactly, type DirHandle } from './fs';
import { GeminiError, MAX_ATTEMPTS, isRefusal, transcribeChunk, type FetchFn, type RetryEvents, type TranscriptionOptions } from './geminiClient';
import {
  checkExtendable,
  extendTopic,
  NotExtendableError,
  parseTranscript,
  renderTopic,
  replaceSection,
  sectionText,
  topicFileName,
  type TopicMeta,
  type TopicRecording,
} from './markdown';
import { partsKey, recordingKey, type FileId, type PartsStore } from './partsStore';
import type { StateStore } from './stateStore';
import { assembleTranscript, firstAppearance, keptWords, linkPair, sameWord, toWall, type ChunkWords, type LinkPolicy, type Word } from './transcript';
import type { Settings, State } from './types';
import { chunkBlob, planChunks, subChunk, type Chunk, type Segment, type WavHeader } from './wavHeader';

/** One recording's files, in the order they were recorded. */
export interface RecordingInput {
  files: { name: string; blob: Blob; header: WavHeader; startedAtMs: number }[];
}

/** The audio of a recording's files, for `planChunks`. */
export const segmentsOf = ({ files }: RecordingInput): Segment[] =>
  files.map((f) => ({
    name: f.name,
    format: f.header,
    dataOffset: f.header.dataOffset,
    dataSize: f.header.dataSize,
    wallStartSec: (f.startedAtMs - files[0]!.startedAtMs) / 1000,
  }));

export interface PipelineDeps {
  encode(wav: Blob, signal?: AbortSignal): Promise<Uint8Array>;
  /**
   * Word times are seconds into the chunk's audio. `maxAttempts`: attempts in all, the first included, for a
   * request answered 429, 5xx or not at all. `geminiTranscriber` forwards it.
   */
  transcribe(mp3: Uint8Array, chunk: Chunk, signal?: AbortSignal, opts?: { maxAttempts: number }): Promise<Word[]>;
}

/**
 * A stretch of a transcribed piece longer than this without a word is sent again on its own: Gemini can answer
 * `completed` and leave out minutes of speech, and a shorter request of the same audio brings most of it back.
 * It is only noted when that request would be the whole piece, and inside a request that was itself sent to fill
 * a stretch.
 */
const COVERAGE_GAP_SEC = 60;
/** A refused piece is halved until it is this short; then it is left out of the transcript, with a note. */
const MIN_PIECE_SEC = 30;
/**
 * The overlap of a refused piece's two halves, at most: enough shared words to link their speakers, and short,
 * so the refused spot seldom lies in both halves and doubles the requests.
 */
const HALVES_OVERLAP_SEC = 10;
/** Requests per chunk beyond its first, so a chunk Gemini refuses throughout cannot use up the day's quota. */
const MAX_EXTRA_REQUESTS = 16;
/**
 * Attempts for each request beyond a chunk's first, which gets the client's MAX_ATTEMPTS, about 20 minutes. A
 * chunk can send 16 of them, so 20 minutes each could hold one chunk for hours.
 */
const EXTRA_MAX_ATTEMPTS = 4;

/** What a recording is doing. `extra` counts a chunk's further requests; it is 0 for its first. */
export interface ChunkProgress {
  step: 'encoding' | 'transcribing';
  chunk: number;
  of: number;
  extra: number;
}

/** What a topic is doing: `recording` is the number of the current one, out of `recordings`. */
export type Progress = (ChunkProgress & { recording: number; recordings: number }) | { step: 'writing' };

/** A stretch of a chunk the transcript lacks, with the note that says so. Times are seconds into `piece`. */
export interface Gap {
  piece: Chunk;
  fromSec: number;
  toSec: number;
  text: string;
}

/**
 * A stretch of a piece no request transcribed, and why. Times are seconds into `piece`.
 *
 * - `refused`: Gemini refused it, and the piece was too short to halve or the extra requests were used up;
 * - `capped`: a stretch without words that was not sent again, because the extra requests were used up;
 * - `failed`: Gemini failed a request after the client's retries, with HTTP `status`;
 * - `silent`: no words, and not sent again, because that request would be the whole piece;
 * - `silentAgain`: no words, also when sent again.
 */
export interface Hole {
  piece: Chunk;
  fromSec: number;
  toSec: number;
  why: 'refused' | 'capped' | 'failed' | 'silent' | 'silentAgain';
  status?: number;
}

/**
 * A piece's words, times in seconds into the piece, and the stretches of it no request could transcribe.
 * `cw.mayRepeat` is always set: the speakers of further requests that no link tied to the piece's others.
 */
export interface Part {
  cw: ChunkWords & { mayRepeat: string[] };
  holes: Hole[];
}

/**
 * What earlier runs of a recording got, by chunk index, so that a run continues where the last one ended. It fits
 * only a recording with the same files, settings and policy.
 */
export type KeptParts = Map<number, Part>;

/** Where a run finds those parts and puts its own. `set` may resolve once the part is stored; a `KeptParts` does as well. */
export interface RecordingParts {
  get(chunk: number): Part | undefined;
  set(chunk: number, part: Part): unknown;
}

/** How much of a part is missing because Gemini failed a request, in seconds. */
const failedSec = (p: Part) => p.holes.reduce((n, h) => (h.why === 'failed' ? n + h.toSec - h.fromSec : n), 0);

/** Whether no request of the chunk failed. Otherwise the next run sends it again, which may bring what is missing. */
export const isFinished = (p: Part) => failedSec(p) === 0;

/** Stretches of more than COVERAGE_GAP_SEC without a word: before the first word, between two, after the last. */
function silentSpans(words: Word[], durationSec: number): [number, number][] {
  const spans: [number, number][] = [];
  let last = 0;
  for (const w of [...words].sort((a, b) => a.startSec - b.startSec)) {
    if (w.startSec - last > COVERAGE_GAP_SEC) spans.push([last, w.startSec]);
    last = Math.max(last, w.endSec);
  }
  if (durationSec - last > COVERAGE_GAP_SEC) spans.push([last, durationSec]);
  return spans;
}

/** The parts of the stretch `[from, to]` that none of `cut` covers. */
function without([from, to]: [number, number], cut: { fromSec: number; toSec: number }[]): [number, number][] {
  let parts: [number, number][] = from < to ? [[from, to]] : [];
  for (const c of cut) {
    parts = parts.flatMap(([a, z]): [number, number][] =>
      c.toSec <= a || c.fromSec >= z ? [[a, z]] : ([[a, c.fromSec], [c.toSec, z]] as [number, number][]).filter(([x, y]) => y > x),
    );
  }
  return parts;
}

/** `words` of `piece` on the clock of `onto`, a piece that contains it. */
function shiftOnto(words: Word[], piece: Chunk, onto: Chunk): Word[] {
  const d = piece.startSec - onto.startSec;
  return words.map((w) => ({ ...w, startSec: w.startSec + d, endSec: w.endSec + d }));
}

/**
 * Ties the speakers of `words` to those of `onto` with `linkPair`, over the audio both heard (`shared`); both
 * lists are on one clock. Elimination runs only when neither list has `mayRepeat` speakers and a vote linked
 * someone: two halves share 10 s at most, often a pause, and without a vote there, pairing the leftovers rests
 * on nothing.
 *
 * - `rename` gives a word its tied speaker of `onto`, or keeps its own;
 * - `untied` lists the speakers of `words` that kept their own id while `onto` has speakers they may repeat.
 */
function tieSpeakers(
  onto: { words: Word[]; mayRepeat: string[] },
  words: { words: Word[]; mayRepeat: string[] },
  shared: (w: Word) => boolean,
  policy: LinkPolicy,
): { rename: (w: Word) => Word; untied: string[] } {
  const timed = (ws: Word[]) => ws.filter(shared).map((w) => ({ speaker: w.speaker, text: w.text, at: w.startSec }));
  const pairPolicy = onto.mayRepeat.length || words.mayRepeat.length ? 'cautious' : policy;
  let links = linkPair(timed(onto.words), timed(words.words), firstAppearance(onto.words), firstAppearance(words.words), pairPolicy);
  if (!links.some((l) => l.via === 'vote')) links = [];
  const to = new Map(links.map((l) => [l.speaker, l.to]));
  return {
    rename: (w) => ({ ...w, speaker: to.get(w.speaker) ?? w.speaker }),
    untied: onto.words.length ? firstAppearance(words.words).filter((s) => !to.has(s)) : [],
  };
}

export interface RecoverContext {
  blobs: Map<string, Blob>;
  overlapSec: number;
  deps: Pick<PipelineDeps, 'encode' | 'transcribe'>;
  policy: LinkPolicy;
  signal?: AbortSignal;
  /** Called before each request is encoded and before it is sent. */
  onRequest?: (step: 'encoding' | 'transcribing', extra: number) => void;
}

/** Whether the first bytes a piece takes from each of its files can still be read. */
async function readable(blobs: Map<string, Blob>, piece: Chunk): Promise<boolean> {
  try {
    for (const r of piece.ranges) await blobs.get(r.name)!.slice(r.startByte, r.startByte + 1).arrayBuffer();
    return true;
  } catch {
    return false;
  }
}

/**
 * Transcribes one planned chunk as one `ChunkWords`, recovering what Gemini refuses or leaves out. Its pieces
 * are merged here, so assembly still sees one entry per planned chunk.
 *
 * - Refused: the piece is halved, the halves overlapping, and each half recovered the same way. A piece of at
 *   most MIN_PIECE_SEC, or one refused once the MAX_EXTRA_REQUESTS are used up, is left out with a note.
 * - Answered with a silent span: the span, with up to `overlapSec` of audio on each side, is sent again on its
 *   own, and its words fill the span. A request sent to fill a span is never re-sent for its own silent spans,
 *   and a span whose request would be the whole piece is only noted: identical audio gets an identical answer.
 * - A further request that fails leaves its stretch out with a note. The chunk's first request does so only
 *   when its error is `transient` (503, 429, the network, after the client's retries); then the note covers
 *   the whole chunk. Any other error on the first request fails the recording, since every request of the same
 *   audio would fail alike.
 *
 * A further request's speakers are mapped onto the chunk's by `linkPair` over the audio both heard. One that
 * cannot be mapped keeps an id of its own, `<id>#<request number>`.
 */
export async function recoverChunk(chunk: Chunk, ctx: RecoverContext): Promise<Part> {
  const { overlapSec, deps, policy, signal } = ctx;
  let requests = 0;

  const capped = () => requests > MAX_EXTRA_REQUESTS;

  /** The words of one request, or why there are none. */
  const send = async (piece: Chunk): Promise<Word[] | 'refused' | 'capped' | { status?: number }> => {
    if (capped()) return 'capped';
    const n = requests++;
    signal?.throwIfAborted();
    ctx.onRequest?.('encoding', n);
    const mp3 = await deps.encode(chunkBlob(ctx.blobs, piece), signal).catch(async (e: unknown) => {
      signal?.throwIfAborted();
      // The encoder is what reads the recording, and its error seldom says that the file was the reason.
      throw isGone(e) || !(await readable(ctx.blobs, piece)) ? new Error(MIC_UNREACHABLE, { cause: e }) : e;
    });
    signal?.throwIfAborted();
    ctx.onRequest?.('transcribing', n);
    try {
      const words = await deps.transcribe(mp3, piece, signal, { maxAttempts: n === 0 ? MAX_ATTEMPTS : EXTRA_MAX_ATTEMPTS });
      return n === 0 ? words : words.map((w) => ({ ...w, speaker: `${w.speaker}#${n}` }));
    } catch (e) {
      signal?.throwIfAborted();
      if (isRefusal(e)) return 'refused';
      if (e instanceof GeminiError && (n > 0 || e.transient)) return { status: e.status };
      throw e;
    }
  };

  /** Two overlapping halves of `piece` as one part, cut at the overlap as two chunks are. */
  const merge = (piece: Chunk, left: Part, right: Part): Part => {
    const from = right.cw.chunk.startSec - piece.startSec;
    const to = left.cw.chunk.startSec - piece.startSec + left.cw.chunk.durationSec;
    const { rename, untied } = tieSpeakers(
      { words: shiftOnto(left.cw.words, left.cw.chunk, piece), mayRepeat: left.cw.mayRepeat },
      { words: shiftOnto(right.cw.words, right.cw.chunk, piece), mayRepeat: right.cw.mayRepeat },
      (w) => w.startSec >= from && w.startSec < to,
      policy,
    );
    const halves = [left.cw, { chunk: right.cw.chunk, words: right.cw.words.map(rename) }];
    const words = keptWords(halves).map(({ chunkIndex, word }) => shiftOnto([word], halves[chunkIndex]!.chunk, piece)[0]!);
    return { cw: { chunk: piece, words, mayRepeat: [...left.cw.mayRepeat, ...untied] }, holes: [...left.holes, ...right.holes] };
  };

  const recover = async (piece: Chunk, fillSpans: boolean): Promise<Part> => {
    const res = await send(piece);
    if (res === 'refused' && piece.durationSec > MIN_PIECE_SEC && !capped()) {
      const o = Math.min(overlapSec, HALVES_OVERLAP_SEC, piece.durationSec / 8);
      const mid = piece.durationSec / 2;
      const left = await recover(subChunk(piece, 0, mid + o / 2), fillSpans);
      const right = await recover(subChunk(piece, mid - o / 2, piece.durationSec), fillSpans);
      return merge(piece, left, right);
    }
    if (!Array.isArray(res)) {
      const hole: Hole =
        typeof res === 'string' ? { piece, fromSec: 0, toSec: piece.durationSec, why: res } : { piece, fromSec: 0, toSec: piece.durationSec, why: 'failed', status: res.status };
      return { cw: { chunk: piece, words: [], mayRepeat: [] }, holes: [hole] };
    }
    return fillSpans ? fill(piece, res) : { cw: { chunk: piece, words: res, mayRepeat: [] }, holes: [] };
  };

  const fill = async (piece: Chunk, original: Word[]): Promise<Part> => {
    let words = original;
    const mayRepeat: string[] = [];
    const holes: Hole[] = [];
    for (const [g0, g1] of silentSpans(original, piece.durationSec)) {
      const b0 = Math.max(0, g0 - overlapSec);
      const b1 = Math.min(piece.durationSec, g1 + overlapSec);
      if (b0 === 0 && b1 === piece.durationSec) {
        holes.push({ piece, fromSec: g0, toSec: g1, why: 'silent' });
        continue;
      }
      const b = await recover(subChunk(piece, b0, b1), false);
      // Two requests' clocks differ by up to a word's length, so a word next to the span can fall inside it.
      const inSpan = (w: Word) => w.startSec >= g0 && w.startSec < g1 && !original.some((o) => sameWord(o, w));
      const bWords = shiftOnto(b.cw.words, b.cw.chunk, piece);
      const tie = tieSpeakers(
        { words, mayRepeat },
        { words: bWords, mayRepeat: b.cw.mayRepeat },
        (w) => w.startSec >= b0 && w.startSec < b1 && !inSpan(w),
        policy,
      );
      const added = bWords.filter(inSpan).map(tie.rename);
      mayRepeat.push(...tie.untied.filter((s) => added.some((w) => w.speaker === s)));
      words = [...words, ...added].sort((x, y) => x.startSec - y.startSec);
      // `b`'s own notes, on the piece's clock. Outside the span the piece's first answer has words, so only the
      // part inside it is missing.
      const noted = b.holes
        .map((h) => {
          const d = h.piece.startSec - piece.startSec;
          return { ...h, piece, fromSec: Math.max(g0, h.fromSec + d), toSec: Math.min(g1, h.toSec + d) };
        })
        .filter((h) => h.toSec > h.fromSec);
      holes.push(...noted);
      // Note what of the span stays silent after `b`, apart from what `b`'s notes already cover.
      for (const [a, z] of silentSpans(words, piece.durationSec)) {
        for (const [x, y] of without([Math.max(a, g0), Math.min(z, g1)], noted)) {
          if (y - x > COVERAGE_GAP_SEC) holes.push({ piece, fromSec: x, toSec: y, why: 'silentAgain' });
        }
      }
    }
    return { cw: { chunk: piece, words, mayRepeat }, holes };
  };

  return recover(chunk, true);
}

/**
 * The stretch a note of chunk `i`, a chunk without words, covers, on its clock:
 *
 * - from the end of the previous chunk in its run, if that one has words: next to a chunk without words, a
 *   neighbour keeps all its words of the overlap, so a note there would mark words the transcript has;
 * - up to where the next chunk in its run starts: that chunk's words or its own note cover the rest.
 *
 * A stretch of up to COVERAGE_GAP_SEC without words at a neighbour's edge is not noted, as anywhere else.
 */
function unheard(cws: ChunkWords[], i: number): [number, number] {
  const { chunk } = cws[i]!;
  const inRun = (n: ChunkWords | undefined): n is ChunkWords => n?.chunk.runIndex === chunk.runIndex;
  const prev = cws[i - 1];
  const next = cws[i + 1];
  const from = inRun(prev) && prev.words.length > 0 ? prev.chunk.startSec + prev.chunk.durationSec - chunk.startSec : 0;
  const to = inRun(next) ? next.chunk.startSec - chunk.startSec : chunk.durationSec;
  return [Math.max(0, from), Math.min(chunk.durationSec, to)];
}

/**
 * The notes for a chunk's holes, on the chunk's clock, inside `within`. Holes of one kind that overlap or touch
 * become one note: the two halves of a refused piece overlap, so their refused ends would otherwise give two
 * notes for one spot.
 */
export function notesOf(chunk: Chunk, index: number, noWords: boolean, holes: Hole[], within: [number, number] = [0, chunk.durationSec]): Gap[] {
  const onChunk = holes
    .map((h) => ({ ...h, fromSec: h.fromSec + h.piece.startSec - chunk.startSec, toSec: h.toSec + h.piece.startSec - chunk.startSec }))
    .sort((a, b) => a.fromSec - b.fromSec);
  const merged: typeof onChunk = [];
  for (const h of onChunk) {
    const last = merged[merged.length - 1];
    if (last && last.why === h.why && last.status === h.status && h.fromSec <= last.toSec) last.toSec = Math.max(last.toSec, h.toSec);
    else merged.push({ ...h });
  }
  const kept = merged
    .map((h) => ({ ...h, fromSec: Math.max(h.fromSec, within[0]), toSec: Math.min(h.toSec, within[1]) }))
    .filter((h) => h.toSec > h.fromSec);
  return kept.map((h) => {
    const len = Math.round(h.toSec - h.fromSec);
    const text = {
      refused: `Gemini refused to transcribe the next ${len} s; that part is missing.`,
      capped: `no words for the next ${len} s, not sent again: Gemini refused parts of chunk ${index + 1}, and its ${MAX_EXTRA_REQUESTS} extra requests are used up.`,
      failed: `Gemini did not answer for the next ${len} s (${h.status ? `HTTP ${h.status}` : 'no response'}); that part is missing.`,
      silent: noWords
        ? `chunk ${index + 1} has no words for the next ${len} s; the transcription may have failed for it.`
        : `no words for the next ${len} s; the transcription may be incomplete.`,
      silentAgain: `no words for the next ${len} s, also when sent again; the transcription may be incomplete.`,
    }[h.why];
    return { piece: chunk, fromSec: h.fromSec, toSec: h.toSec, text };
  });
}

/** A recording file with what the state records about it. */
export interface TranscribedFile extends FileId {
  /** With `lastModifiedMs`, of the file that was transcribed: the cleanup trusts the status only while the file on
   * the mic still has them. */
  sizeBytes: number;
  durationSec: number;
  /** The notes of the stretches in this file that the transcript lacks; the cleanup asks before deleting a file
   * that has one. */
  note: string | null;
}

export interface TranscribedRecording extends TopicRecording {
  files: TranscribedFile[];
}

export interface RecordingOptions {
  policy: LinkPolicy;
  signal?: AbortSignal;
  onProgress?: (p: ChunkProgress) => void;
  /**
   * Finished chunks in it are not sent again; every chunk this run gets is added to it, also when the run then
   * fails or is cancelled.
   */
  kept?: RecordingParts;
}

/** Transcribes one recording. It writes nothing. */
export async function transcribeRecording(r: RecordingInput, settings: Settings, deps: PipelineDeps, opts: RecordingOptions): Promise<TranscribedRecording> {
  const { signal, kept = new Map() as KeptParts } = opts;
  const first = r.files[0];
  if (!first) throw new Error('a recording without files');

  const blobs = new Map(r.files.map((f) => [f.name, f.blob]));
  const chunks = planChunks(segmentsOf(r), settings.chunkDurationSec, settings.chunkOverlapSec);

  const parts: Part[] = [];
  for (const [i, chunk] of chunks.entries()) {
    const earlier = kept.get(i);
    if (earlier && isFinished(earlier)) {
      parts.push(earlier);
      continue;
    }
    const onRequest: RecoverContext['onRequest'] = (step, extra) => opts.onProgress?.({ step, chunk: i + 1, of: chunks.length, extra });
    const part = await recoverChunk(chunk, { blobs, overlapSec: settings.chunkOverlapSec, deps, policy: opts.policy, signal, onRequest });
    // Sent again after a failed request, a chunk can fail worse than before.
    const best = earlier && failedSec(earlier) < failedSec(part) ? earlier : part;
    await kept.set(i, best);
    parts.push(best);
  }
  signal?.throwIfAborted();
  const transcribed = parts.map((p) => p.cw);
  // Offline, after a used-up quota or in an outage, every chunk fails; a transcript of notes alone would mark
  // every file transcribed. A recording that is silent throughout is still written.
  const failed = parts.flatMap((p) => p.holes).find((h) => h.why === 'failed');
  if (failed && transcribed.every((cw) => cw.words.length === 0)) {
    const why = failed.status ? `HTTP ${failed.status}` : 'no response';
    throw new GeminiError(`Gemini transcribed no word of the recording (${why}); nothing was written.`, failed.status, undefined, true);
  }

  const warnings: { atSec: number; text: string }[] = [];
  /** The notes for each file a noted stretch lies in. */
  const notes = new Map<string, string>();
  for (const [i, { cw, holes }] of parts.entries()) {
    const noWords = cw.words.length === 0;
    const gaps = notesOf(cw.chunk, i, noWords, holes, noWords ? unheard(transcribed, i) : undefined);
    // Speakers are linked only between neighbouring chunks, so nobody after a chunk without words is tied to
    // anybody before it.
    const last = gaps[gaps.length - 1];
    if (noWords && last && transcribed.slice(i + 1).some((c) => c.words.length > 0)) last.text += ' Speakers after it have new labels.';
    for (const g of gaps) {
      warnings.push({ atSec: toWall(g.piece, g.fromSec), text: g.text });
      for (const r of subChunk(g.piece, g.fromSec, g.toSec).ranges) {
        notes.set(r.name, notes.has(r.name) ? `${notes.get(r.name)} ${g.text}` : g.text);
      }
    }
  }

  const { words, links } = assembleTranscript(transcribed, { policy: opts.policy });
  return {
    startedAtMs: first.startedAtMs,
    endedAtMs: Math.max(...r.files.map((f) => f.startedAtMs + f.header.durationSec * 1000)),
    words,
    links,
    warnings,
    files: r.files.map((f) => ({ ...fileId(f), durationSec: f.header.durationSec, note: notes.get(f.name) ?? null })),
  };
}

const fileId = ({ name, blob }: RecordingInput['files'][number]): FileId => ({
  name,
  sizeBytes: blob.size,
  lastModifiedMs: blob instanceof File ? blob.lastModified : undefined,
});

/**
 * Transcribes a topic's recordings one after another. The first one that fails ends the run; `parts` keeps what is
 * finished, so the next run sends only what is missing.
 */
export async function transcribeTopic(
  recordings: RecordingInput[],
  settings: Settings,
  deps: PipelineDeps,
  opts: { policy: LinkPolicy; parts: PartsStore; signal?: AbortSignal; onProgress?: (p: Progress) => void },
): Promise<TranscribedRecording[]> {
  const done: TranscribedRecording[] = [];
  for (const [i, r] of recordings.entries()) {
    done.push(
      await transcribeRecording(r, settings, deps, {
        policy: opts.policy,
        signal: opts.signal,
        kept: opts.parts.of(partsKey(recordingKey(r.files.map(fileId)), settings)),
        onProgress: (p) => opts.onProgress?.({ ...p, recording: i + 1, recordings: recordings.length }),
      }),
    );
  }
  return done;
}

/** Where a transcript goes: into a new file, to the end of a file, or into the place of a section or of a whole file. */
export type Destination = Target | { kind: 'replaceSection' | 'replaceFile'; fileName: string };

/** A destination that was looked at. `discards` is the text it replaces; when that has changed, nothing is written. */
export type Target = { kind: 'new' } | { kind: 'extend'; fileName: string } | { kind: 'replaceSection' | 'replaceFile'; fileName: string; discards: string };

/**
 * Recordings that are transcribed but not yet written. The text is made only when it is written, because the file it
 * goes into may have changed since.
 */
export interface FinishedTranscript extends TopicMeta {
  recordings: TranscribedRecording[];
  target: Target;
}

/** Puts the file's name before the reason that `markdown.ts` gives. */
function about<T>(fileName: string, run: () => T): T {
  try {
    return run();
  } catch (e) {
    throw e instanceof NotExtendableError ? new NotExtendableError(`${fileName} ${e.message}.`) : e;
  }
}

/** The text of a transcript that is about to be changed, every byte of it. */
async function currentText(dir: DirHandle, fileName: string): Promise<string> {
  let text: string | null;
  try {
    text = await readExactly(dir, fileName);
  } catch (e) {
    if (isNotFound(e)) throw new NotExtendableError(`${fileName} is not in the transcripts folder.`);
    throw e;
  }
  if (text === null) throw new NotExtendableError(`${fileName} is not UTF-8 text.`);
  return text;
}

/**
 * Looks at the file a transcript is meant for, before anything is sent. Throws `NotExtendableError` when the
 * recording with these files cannot go there, or when `want` is a target looked at earlier and the text it discards
 * has changed since.
 */
export async function openTarget(want: Destination, files: { name: string }[], dir: DirHandle): Promise<Target> {
  if (want.kind === 'new') return { kind: 'new' };
  const { kind, fileName } = want;
  const text = await currentText(dir, fileName);
  return about(fileName, () => {
    if (kind === 'extend') {
      checkExtendable(text, files);
      return { kind, fileName };
    }
    const agreed = (discards: string): Target => {
      if ('discards' in want && want.discards !== discards) throw new NotExtendableError('was changed after you agreed to replace it');
      return { kind, fileName, discards };
    };
    if (kind === 'replaceSection') return agreed(sectionText(text, files));
    const { sources } = parseTranscript(text);
    // Without any source it is no transcript of ours, whatever its name says.
    if (sources.length === 0) throw new NotExtendableError('covers no recording');
    if (sources.some((s) => !files.some((f) => f.name === s.name))) throw new NotExtendableError('also covers other recordings');
    return agreed(text);
  });
}

/**
 * Why a recording that is transcribed again cannot take its place in the transcript that covered it: the transcript
 * is not in the folder, no longer covers the recording, or has it together with something that must stay.
 */
export type WhyNew = 'absent' | 'dropped' | 'shared';

/**
 * How a recording with these files that is transcribed again can take its place in a transcript: in its section, or,
 * when the file covers nothing else, in the place of the whole file. Otherwise the new words need a file of their
 * own, and `whyNew` is set.
 */
export async function replacementFor(fileName: string, files: { name: string }[], dir: DirHandle): Promise<{ target: Target; whyNew?: WhyNew }> {
  for (const kind of ['replaceSection', 'replaceFile'] as const) {
    try {
      return { target: await openTarget({ kind, fileName }, files, dir) };
    } catch (e) {
      if (!(e instanceof NotExtendableError)) throw e;
    }
  }
  const target: Target = { kind: 'new' };
  try {
    const text = await readExactly(dir, fileName);
    const covers = text === null || parseTranscript(text).sources.some((s) => files.some((f) => f.name === s.name));
    return { target, whyNew: covers ? 'shared' : 'dropped' };
  } catch (e) {
    if (isNotFound(e)) return { target, whyNew: 'absent' };
    throw e;
  }
}

function textFor({ target, recordings, ...topic }: FinishedTranscript, old: string): string {
  if (target.kind === 'extend') return extendTopic(old, recordings);
  if (target.kind === 'new') return renderTopic(topic, recordings);
  const files = recordings.flatMap((r) => r.files);
  if ((target.kind === 'replaceFile' ? old : sectionText(old, files)) !== target.discards) {
    throw new NotExtendableError('was changed while the recording was transcribed');
  }
  return target.kind === 'replaceFile' ? renderTopic(topic, recordings) : replaceSection(old, recordings[0]!);
}

export interface WrittenTranscript {
  fileName: string;
  /** Every recording file the transcript now covers. */
  sources: string[];
}

/**
 * Writes a finished transcript. A new one never replaces a file; it takes the first free name. Throws
 * `NotExtendableError` when the file it was meant for can no longer take it.
 */
export async function writeTranscript(finished: FinishedTranscript, dir: DirHandle): Promise<WrittenTranscript> {
  const { target, recordings } = finished;
  let fileName: string;
  let text: string;
  if (target.kind === 'new') {
    let n = 1;
    do fileName = topicFileName(finished, recordings, n++);
    while (await transcriptExists(dir, fileName));
    text = textFor(finished, '');
  } else {
    fileName = target.fileName;
    const old = await currentText(dir, fileName);
    text = about(fileName, () => textFor(finished, old));
  }
  const w = await (await dir.getFileHandle(fileName, { create: true })).createWritable();
  await w.write(text);
  await w.close();
  return { fileName, sources: parseTranscript(text).sources.map((s) => s.name) };
}

/**
 * Marks the new recordings of a transcript as transcribed. Call it only once the transcript is written.
 *
 * `followed` are the files whose records followed this transcript when it was renamed. They get its name now, since a
 * record no longer follows a transcript once the state has a session of it.
 */
export async function recordTranscript(finished: FinishedTranscript, written: WrittenTranscript, settings: Settings, store: StateStore, at: Date, followed: string[] = []): Promise<void> {
  const { fileName, sources } = written;
  const now = at.toISOString();
  const state: State = (await store.read()) ?? { schemaVersion: 1, updatedAt: now, settings, files: {}, sessions: {} };
  const id = fileName.replace(/_transkript\.md$/, '');
  for (const name of followed) {
    const rec = state.files[name];
    if (rec?.status === 'transcribed' && sources.includes(name)) state.files[name] = { ...rec, sessionId: id, outputFile: fileName };
  }
  for (const f of finished.recordings.flatMap((r) => r.files)) {
    const prev = state.files[f.name];
    state.files[f.name] = {
      ...prev,
      sizeBytes: f.sizeBytes,
      lastModifiedMs: f.lastModifiedMs ?? prev?.lastModifiedMs ?? 0,
      durationSec: f.durationSec,
      status: 'transcribed',
      sessionId: id,
      transcribedAt: now,
      outputFile: fileName,
      model: finished.model,
      postProcessed: false,
      errorMessage: f.note,
    };
  }
  // A file that was added to keeps the start it was first written with, as its `date` does.
  const earlier = finished.target.kind === 'new' ? undefined : state.sessions[id];
  state.sessions[id] = {
    startedAt: earlier?.startedAt ?? new Date(Math.min(...finished.recordings.map((r) => r.startedAtMs))).toISOString(),
    sourceFiles: sources,
    outputFile: fileName,
    transcribedAt: now,
  };
  state.updatedAt = now;
  await store.write(state);
}

/** Whether the folder holds this transcript. An empty file does not count: a failed write leaves one behind. */
export async function transcriptExists(dir: DirHandle, fileName: string): Promise<boolean> {
  try {
    return (await (await dir.getFileHandle(fileName)).getFile()).size > 0;
  } catch (e) {
    if (isNotFound(e)) return false;
    throw e;
  }
}

/**
 * `PipelineDeps.transcribe` for the Gemini API: `transcribeChunk` with the attempts the pipeline asks for, a
 * chunk's first request many, its further requests few.
 */
export function geminiTranscriber(
  opts: TranscriptionOptions & { apiKey: string; sleep?: (ms: number) => Promise<void> } & RetryEvents,
  fetchFn: FetchFn,
): PipelineDeps['transcribe'] {
  return (mp3, _chunk, signal, attempts) => transcribeChunk(mp3, { ...opts, signal, maxAttempts: attempts?.maxAttempts }, fetchFn);
}
