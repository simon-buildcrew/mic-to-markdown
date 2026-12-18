// Runs one session from WAV files to a written transcript: plan the chunks, then per chunk cut, encode and
// transcribe, then assemble the words, write the transcript, and only then record the session in the state.
//
// The transcript is written before the state. A crash or cancel between the two leaves a transcript the state
// does not know about, which reconcileFromTranscripts repairs; the reverse order could mark a recording as
// transcribed with no transcript anywhere, and the cleanup would then delete it.

import { isNotFound, type DirHandle } from './fs';
import { isRefusal } from './geminiClient';
import { renderMarkdown } from './markdown';
import type { StateStore } from './stateStore';
import { assembleTranscript, keptWords, linkPair, sameWord, toWall, type ChunkWords, type LinkPolicy, type Word } from './transcript';
import type { Settings, State } from './types';
import { chunkBlob, planChunks, subChunk, type Chunk, type Segment, type WavHeader } from './wavHeader';

export class TranscriptExistsError extends Error {
  constructor(readonly fileName: string) {
    super(`${fileName} already exists`);
  }
}

export interface SessionInput {
  id: string;
  /** In recording order. */
  files: { name: string; blob: Blob; header: WavHeader; startedAtMs: number }[];
}

export interface PipelineDeps {
  encode(wav: Blob, signal?: AbortSignal): Promise<Uint8Array>;
  /** Word times are seconds into the chunk's audio. */
  transcribe(mp3: Uint8Array, chunk: Chunk, signal?: AbortSignal): Promise<Word[]>;
  /** Throws TranscriptExistsError rather than replace a transcript, unless built to overwrite. */
  writeTranscript(fileName: string, text: string): Promise<void>;
  store: StateStore;
  now(): Date;
}

/**
 * A stretch of a transcribed piece this long without a word is sent again on its own: Gemini can answer
 * `completed` and leave out minutes of speech, and a shorter request of the same audio brings most of it back.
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

/** A stretch of a piece the transcript lacks, with the note that says so. Times are seconds into `piece`. */
export interface Gap {
  piece: Chunk;
  fromSec: number;
  toSec: number;
  text: string;
  refused: boolean;
}

/**
 * A piece's words, times in seconds into the piece, and the stretches of it no request could transcribe.
 * `cw.mayRepeat` is always set: the speakers of further requests that no vote tied to the piece's others.
 */
export interface Part {
  cw: ChunkWords & { mayRepeat: string[] };
  gaps: Gap[];
}

const speakersOf = (words: Word[]) => [...new Set(words.map((w) => w.speaker))];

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

/** `words` of `piece` on the clock of `onto`, a piece that contains it. */
function shiftOnto(words: Word[], piece: Chunk, onto: Chunk): Word[] {
  const d = piece.startSec - onto.startSec;
  return words.map((w) => ({ ...w, startSec: w.startSec + d, endSec: w.endSec + d }));
}

/**
 * Ties the speakers of `words` to those of `onto` with `linkPair`, over the audio both heard (`shared`). Both
 * lists are on one clock; speakers in a list's `mayRepeat` are linked by a vote only.
 *
 * - `rename` gives a word its tied speaker of `onto`, or keeps its own;
 * - `untied` lists the speakers of `words` that kept their own id.
 */
function tieSpeakers(
  onto: { words: Word[]; mayRepeat: string[] },
  words: { words: Word[]; mayRepeat: string[] },
  shared: (w: Word) => boolean,
  policy: LinkPolicy,
): { rename: (w: Word) => Word; untied: string[] } {
  const timed = (ws: Word[]) => ws.filter(shared).map((w) => ({ speaker: w.speaker, text: w.text, at: w.startSec }));
  const distinct = (c: { words: Word[]; mayRepeat: string[] }) => speakersOf(c.words).filter((s) => !c.mayRepeat.includes(s));
  const to = new Map(linkPair(timed(onto.words), timed(words.words), distinct(onto), distinct(words), policy).map((l) => [l.speaker, l.to]));
  return {
    rename: (w) => ({ ...w, speaker: to.get(w.speaker) ?? w.speaker }),
    untied: speakersOf(words.words).filter((s) => !to.has(s)),
  };
}

export interface RecoverContext {
  blobs: Map<string, Blob>;
  overlapSec: number;
  deps: PipelineDeps;
  policy: LinkPolicy;
  signal?: AbortSignal;
}

/**
 * Transcribes one planned chunk as one `ChunkWords`, recovering what Gemini refuses or leaves out. Its pieces
 * are merged here, so assembly still sees one entry per planned chunk.
 *
 * - Refused: the piece is halved, the halves overlapping, and each half recovered the same way. A piece of at
 *   most MIN_PIECE_SEC, or one past MAX_EXTRA_REQUESTS, is left out with a note.
 * - Answered with a silent span: the span, with up to one overlap of the words around it, is sent again on its
 *   own, and its words fill the span. A request sent to fill a span is never re-sent for its own silent spans,
 *   and a span whose request would be the whole piece is only noted: identical audio gets an identical answer.
 *
 * A further request's speakers are mapped onto the chunk's by `linkPair` over the audio both heard. One that
 * cannot be mapped keeps an id of its own, `<id>#<request number>`.
 */
export async function recoverChunk(chunk: Chunk, index: number, ctx: RecoverContext): Promise<Part> {
  const { overlapSec, deps, policy, signal } = ctx;
  let requests = 0;

  const send = async (piece: Chunk): Promise<Word[] | 'refused' | 'capped'> => {
    if (requests > MAX_EXTRA_REQUESTS) return 'capped';
    const n = requests++;
    signal?.throwIfAborted();
    const mp3 = await deps.encode(chunkBlob(ctx.blobs, piece), signal);
    signal?.throwIfAborted();
    try {
      const words = await deps.transcribe(mp3, piece, signal);
      return n === 0 ? words : words.map((w) => ({ ...w, speaker: `${w.speaker}#${n}` }));
    } catch (e) {
      if (isRefusal(e)) return 'refused';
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
    return { cw: { chunk: piece, words, mayRepeat: [...left.cw.mayRepeat, ...untied] }, gaps: [...left.gaps, ...right.gaps] };
  };

  const recover = async (piece: Chunk, fillSpans: boolean): Promise<Part> => {
    const res = await send(piece);
    if (res === 'refused' && piece.durationSec > MIN_PIECE_SEC) {
      const o = Math.min(overlapSec, HALVES_OVERLAP_SEC, piece.durationSec / 8);
      const mid = piece.durationSec / 2;
      const left = await recover(subChunk(piece, 0, mid + o / 2), fillSpans);
      const right = await recover(subChunk(piece, mid - o / 2, piece.durationSec), fillSpans);
      return merge(piece, left, right);
    }
    if (res === 'refused' || res === 'capped') {
      const len = Math.round(piece.durationSec);
      const text =
        res === 'refused'
          ? `Gemini refused to transcribe the next ${len} s; that part is missing.`
          : `the next ${len} s were not transcribed: Gemini refused parts of chunk ${index + 1}, and its ${MAX_EXTRA_REQUESTS} extra requests are used up.`;
      return { cw: { chunk: piece, words: [], mayRepeat: [] }, gaps: [{ piece, fromSec: 0, toSec: piece.durationSec, text, refused: true }] };
    }
    return fillSpans ? fill(piece, res) : { cw: { chunk: piece, words: res, mayRepeat: [] }, gaps: [] };
  };

  const fill = async (piece: Chunk, original: Word[]): Promise<Part> => {
    let words = original;
    const mayRepeat: string[] = [];
    const gaps: Gap[] = [];
    const silent = (a: number, b: number, sentAgain: boolean): Gap => ({
      piece,
      fromSec: a,
      toSec: b,
      text:
        piece === chunk && original.length === 0
          ? `chunk ${index + 1} has no words for the next ${Math.round(b - a)} s; the transcription may have failed for it.`
          : `no words for the next ${Math.round(b - a)} s${sentAgain ? ', also when sent again' : ''}; the transcription may be incomplete.`,
      refused: false,
    });
    for (const [g0, g1] of silentSpans(original, piece.durationSec)) {
      const b0 = Math.max(0, g0 - overlapSec);
      const b1 = Math.min(piece.durationSec, g1 + overlapSec);
      if (b0 === 0 && b1 === piece.durationSec) {
        gaps.push(silent(g0, g1, false));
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
      const refused = b.gaps.map((g) => ({ ...g, fromSec: g.fromSec + g.piece.startSec - piece.startSec, toSec: g.toSec + g.piece.startSec - piece.startSec, piece }));
      gaps.push(...refused);
      // What of the span the second request did not fill either, unless a refusal there is noted already.
      for (const [a, z] of silentSpans(words, piece.durationSec)) {
        if (z <= g0 || a >= g1 || refused.some((g) => g.fromSec < z && g.toSec > a)) continue;
        gaps.push(silent(Math.max(a, g0), Math.min(z, g1), true));
      }
    }
    return { cw: { chunk: piece, words, mayRepeat }, gaps };
  };

  return recover(chunk, true);
}

export async function transcribeSession(
  s: SessionInput,
  settings: Settings,
  deps: PipelineDeps,
  opts: { policy: LinkPolicy; model: string; signal?: AbortSignal },
): Promise<{ fileName: string }> {
  const { signal } = opts;
  const first = s.files[0];
  if (!first) throw new Error(`session ${s.id} has no files`);

  const segments: Segment[] = s.files.map((f) => ({
    name: f.name,
    format: f.header,
    dataOffset: f.header.dataOffset,
    dataSize: f.header.dataSize,
    wallStartSec: (f.startedAtMs - first.startedAtMs) / 1000,
  }));
  const blobs = new Map(s.files.map((f) => [f.name, f.blob]));
  const chunks = planChunks(segments, settings.chunkDurationSec, settings.chunkOverlapSec);

  const transcribed: ChunkWords[] = [];
  const warnings: { atSec: number; text: string }[] = [];
  /** The notes for each file a noted stretch lies in. */
  const notes = new Map<string, string>();
  for (const [i, chunk] of chunks.entries()) {
    const { cw, gaps } = await recoverChunk(chunk, i, { blobs, overlapSec: settings.chunkOverlapSec, deps, policy: opts.policy, signal });
    transcribed.push(cw);
    for (const g of gaps) {
      warnings.push({ atSec: toWall(g.piece, g.fromSec), text: g.text });
      for (const r of subChunk(g.piece, g.fromSec, g.toSec).ranges) {
        notes.set(r.name, notes.has(r.name) ? `${notes.get(r.name)} ${g.text}` : g.text);
      }
    }
  }
  signal?.throwIfAborted();

  const { words, links } = assembleTranscript(transcribed, { policy: opts.policy });
  const last = s.files[s.files.length - 1]!;
  const { fileName, text } = renderMarkdown(
    {
      id: s.id,
      startedAtMs: first.startedAtMs,
      endedAtMs: last.startedAtMs + last.header.durationSec * 1000,
      sourceFiles: s.files.map((f) => f.name),
    },
    words,
    { model: opts.model, postProcessed: false, links, warnings },
  );

  await deps.writeTranscript(fileName, text);

  const now = deps.now().toISOString();
  const state: State = (await deps.store.read()) ?? { schemaVersion: 1, updatedAt: now, settings, files: {}, sessions: {} };
  for (const f of s.files) {
    const prev = state.files[f.name];
    state.files[f.name] = {
      ...prev,
      // Size and modified time of the file that was transcribed: the cleanup trusts the status only while the
      // file on the mic still has them.
      sizeBytes: f.blob.size,
      lastModifiedMs: f.blob instanceof File ? f.blob.lastModified : (prev?.lastModifiedMs ?? 0),
      durationSec: f.header.durationSec,
      status: 'transcribed',
      sessionId: s.id,
      transcribedAt: now,
      outputFile: fileName,
      model: opts.model,
      postProcessed: false,
      // On a transcribed file, the coverage note of a chunk that covers it.
      errorMessage: notes.get(f.name) ?? null,
    };
  }
  state.sessions[s.id] = {
    startedAt: new Date(first.startedAtMs).toISOString(),
    sourceFiles: s.files.map((f) => f.name),
    outputFile: fileName,
    transcribedAt: now,
  };
  state.updatedAt = now;
  await deps.store.write(state);
  return { fileName };
}

/** Writes transcripts into the connected workspace folder. */
export function workspaceWriter(dir: DirHandle, opts: { overwrite?: boolean } = {}) {
  return async (fileName: string, text: string): Promise<void> => {
    if (!opts.overwrite) {
      let size = 0;
      try {
        size = (await (await dir.getFileHandle(fileName)).getFile()).size;
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
      // An empty file holds no transcript: a write that failed after creating it leaves one behind.
      if (size > 0) throw new TranscriptExistsError(fileName);
    }
    const w = await (await dir.getFileHandle(fileName, { create: true })).createWritable();
    await w.write(text);
    await w.close();
  };
}
