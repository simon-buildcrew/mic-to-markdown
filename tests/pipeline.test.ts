import { describe, expect, it } from 'vitest';
import { TranscriptExistsError, geminiTranscriber, transcribeSession, workspaceWriter, type KeptParts, type PipelineDeps, type Progress, type SessionInput } from '../src/core/pipeline';
import type { FetchFn } from '../src/core/geminiClient';
import { FakeDir } from './fixtures/fakeDir';
import { serializeState, type StateStore } from '../src/core/stateStore';
import type { State } from '../src/core/types';
import { buildWav } from './fixtures/wav';
import { parseWavHeader, type Chunk } from '../src/core/wavHeader';
import { conversation, personAt, readTranscript, sessionOf, type ConversationFaults } from './fixtures/conversation';

const SETTINGS = { chunkDurationSec: 60, chunkOverlapSec: 8, sessionGapSec: 10, minFreeHours: 24, postProcessingEnabled: false, glossary: [] };
const start = new Date(2026, 11, 11, 9, 0, 0).getTime();

/** A session of two 100 s files at 10 Hz (small, same chunk arithmetic as 48 kHz), with 15 s between them. */
function session(): SessionInput {
  const file = (name: string, offsetSec: number) => {
    const bytes = buildWav({ sampleRate: 10, frames: 1000 });
    return { name, blob: new Blob([bytes]), header: parseWavHeader(bytes.buffer, bytes.length), startedAtMs: start + offsetSec * 1000 };
  };
  return { id: '2026-12-11_09-00', files: [file('a_orig.wav', 0), file('b_orig.wav', 115)] };
}

function emptyState(): State {
  return {
    schemaVersion: 1,
    updatedAt: '2026-12-11T00:00:00.000Z',
    settings: SETTINGS,
    files: {
      'a_orig.wav': { sizeBytes: 1, lastModifiedMs: 0, durationSec: 100, status: 'pending' },
      'b_orig.wav': { sizeBytes: 1, lastModifiedMs: 0, durationSec: 100, status: 'pending' },
    },
    sessions: {},
  };
}

function fakes(opts: { abortAfterEncodes?: number; controller?: AbortController; exists?: boolean; silentFrom?: number | ((c: Chunk) => number | undefined) } = {}) {
  const calls: string[] = [];
  let state = emptyState();
  const written = new Map<string, string>();
  let encodes = 0;
  const store: StateStore = {
    read: async () => structuredClone(state),
    write: async (s) => {
      calls.push('state');
      state = JSON.parse(serializeState(s));
    },
  };
  const deps: PipelineDeps = {
    encode: async () => {
      calls.push('encode');
      encodes++;
      if (opts.abortAfterEncodes && encodes >= opts.abortAfterEncodes) opts.controller!.abort();
      return new Uint8Array([encodes]);
    },
    // spk_1 says one word at every even second of the session's audio, so two chunks hear the same words in
    // their overlap. With `silentFrom`, a chunk hears nothing from that second of its own audio on.
    transcribe: async (_mp3, chunk) => {
      calls.push('transcribe');
      const words = [];
      for (let audio = Math.ceil(chunk.startSec / 2) * 2; audio < chunk.startSec + chunk.durationSec; audio += 2) {
        const t = audio - chunk.startSec;
        const silentFrom = typeof opts.silentFrom === 'function' ? opts.silentFrom(chunk) : opts.silentFrom;
        if (silentFrom !== undefined && t >= silentFrom) break;
        words.push({ speaker: 'spk_1', startSec: t, endSec: t + 0.5, text: `w${audio}` });
      }
      return words;
    },
    writeTranscript: async (fileName, text) => {
      calls.push('transcript');
      if (opts.exists) throw new TranscriptExistsError(fileName);
      written.set(fileName, text);
    },
    store,
    now: () => new Date('2026-12-12T10:00:00.000Z'),
  };
  return { deps, calls, written, getState: () => state };
}

describe('transcribeSession', () => {
  it('writes the transcript first and the state after it, once', async () => {
    const f = fakes();
    const res = await transcribeSession(session(), SETTINGS, f.deps, { policy: 'cautious', model: 'gemini-transcribe-1' });
    expect(res.fileName).toBe('2026-12-11_09-00_transkript.md');
    expect(f.calls.slice(-2)).toEqual(['transcript', 'state']);
    expect(f.calls.filter((c) => c === 'state')).toHaveLength(1);
    // 200 s of audio in 60 s chunks with 8 s overlap: chunks start at 0, 52, 104, 156.
    expect(f.calls.filter((c) => c === 'encode')).toHaveLength(4);
  });

  it('records every source file and the session as transcribed', async () => {
    const f = fakes();
    await transcribeSession(session(), SETTINGS, f.deps, { policy: 'cautious', model: 'gemini-transcribe-1' });
    const st = f.getState();
    expect(st.files['a_orig.wav']).toMatchObject({ status: 'transcribed', sessionId: '2026-12-11_09-00', outputFile: '2026-12-11_09-00_transkript.md', model: 'gemini-transcribe-1', transcribedAt: '2026-12-12T10:00:00.000Z' });
    expect(st.files['b_orig.wav']!.status).toBe('transcribed');
    expect(st.sessions['2026-12-11_09-00']).toEqual({
      startedAt: new Date(start).toISOString(),
      sourceFiles: ['a_orig.wav', 'b_orig.wav'],
      outputFile: '2026-12-11_09-00_transkript.md',
      transcribedAt: '2026-12-12T10:00:00.000Z',
    });
  });

  it('puts the words at wall-clock time, so the 15 s gap between the files shows', async () => {
    const f = fakes();
    await transcribeSession(session(), SETTINGS, f.deps, { policy: 'cautious', model: 'm' });
    const text = [...f.written.values()][0]!;
    // w98 ends at 98.5 s. w100 is the first word of b_orig.wav, which starts 115 s into the session, so the
    // pause before it is 16.5 s, over the 10 s that starts a new line. Counted in audio time the pause would be
    // 1.5 s and no line would start.
    expect(text).toMatch(/\*\*\[00:01:55\] S1:\*\* w100 /);
    expect(text).toMatch(/\*\*\[00:00:00\] S1:\*\* w0 w2 w4/);
    expect(text).not.toContain('S2:**');
  });

  it('stops when cancelled and writes neither transcript nor state', async () => {
    const controller = new AbortController();
    const f = fakes({ abortAfterEncodes: 2, controller });
    await expect(transcribeSession(session(), SETTINGS, f.deps, { policy: 'cautious', model: 'm', signal: controller.signal })).rejects.toThrow(/abort/i);
    expect(f.calls).not.toContain('transcript');
    expect(f.calls).not.toContain('state');
  });

  it('leaves the state alone when the transcript file already exists', async () => {
    const f = fakes({ exists: true });
    await expect(transcribeSession(session(), SETTINGS, f.deps, { policy: 'cautious', model: 'm' })).rejects.toBeInstanceOf(TranscriptExistsError);
    expect(f.calls).not.toContain('state');
    expect(f.getState().files['a_orig.wav']!.status).toBe('pending');
  });

  it('notes a chunk that has no words, up to where the next chunk starts', async () => {
    const f = fakes({ silentFrom: 0 });
    const long = { ...SETTINGS, chunkDurationSec: 120 };
    await transcribeSession(session(), long, f.deps, { policy: 'cautious', model: 'm' });
    // Chunks at 0 and 112 s; the first chunk's note ends where the second, noted on its own, starts.
    expect([...f.written.values()][0]).toMatch(/> Note \[00:00:00\]: chunk 1 has no words for the next 112 s/);
  });
});

describe('transcribeSession coverage notes', () => {
  it('notes what stays silent at the end of a chunk after that stretch was sent again', async () => {
    // Every request hears only its first 30 s. Chunk 1 (0-120 s) ends with w28 at 28.5 s; the stretch sent
    // again starts one overlap (8 s) earlier, at 20.5 s, and hears up to w50, which ends at 50.5 s.
    const f = fakes({ silentFrom: 30 });
    await transcribeSession(session(), { ...SETTINGS, chunkDurationSec: 120 }, f.deps, { policy: 'cautious', model: 'm' });
    const text = [...f.written.values()][0]!;
    expect(text).toMatch(/w48 w50/);
    expect(text).toMatch(/> Note \[00:00:50\]: no words for the next 70 s, also when sent again/);
  });
});

describe('transcribeSession coverage notes in the state', () => {
  it('records the note on exactly the files the noted chunk covers, so the cleanup asks before deleting them', async () => {
    // 90 s chunks over a_orig.wav (audio 0-100 s) and b_orig.wav (100-200 s): 0-90 s, 82-172 s, 164-200 s.
    // Only the first chunk, which lies inside a_orig.wav, hears nothing.
    const f = fakes({ silentFrom: (c) => (c.startSec === 0 ? 0 : undefined) });
    await transcribeSession(session(), { ...SETTINGS, chunkDurationSec: 90 }, f.deps, { policy: 'cautious', model: 'm' });
    const st = f.getState();
    expect(st.files['a_orig.wav']).toMatchObject({ status: 'transcribed', errorMessage: expect.stringMatching(/chunk 1 has no words/) });
    expect(st.files['b_orig.wav']).toMatchObject({ status: 'transcribed', errorMessage: null });
  });

  it('adds no note for a short last chunk with no words, the usual silence after a meeting', async () => {
    // 96 s chunks: 0-96 s, 88-184 s, and a 24 s last chunk at 176-200 s.
    const f = fakes({ silentFrom: (c) => (c.startSec === 176 ? 0 : undefined) });
    await transcribeSession(session(), { ...SETTINGS, chunkDurationSec: 96 }, f.deps, { policy: 'cautious', model: 'm' });
    expect([...f.written.values()][0]).not.toContain('> Note');
    expect(f.getState().files['b_orig.wav']!.errorMessage).toBeNull();
  });
});

describe('workspaceWriter', () => {
  it('writes a new transcript into the folder', async () => {
    const dir = new FakeDir();
    await workspaceWriter(dir)('x_transkript.md', 'hello');
    expect(dir.files.get('x_transkript.md')).toBe('hello');
  });

  it('refuses to replace an existing transcript unless told to', async () => {
    const dir = new FakeDir({ 'x_transkript.md': 'old' });
    await expect(workspaceWriter(dir)('x_transkript.md', 'new')).rejects.toBeInstanceOf(TranscriptExistsError);
    expect(dir.files.get('x_transkript.md')).toBe('old');
    await workspaceWriter(dir, { overwrite: true })('x_transkript.md', 'new');
    expect(dir.files.get('x_transkript.md')).toBe('new');
  });

  it('replaces an empty transcript file, which a failed earlier write leaves behind', async () => {
    const dir = new FakeDir({ 'x_transkript.md': '' });
    await workspaceWriter(dir)('x_transkript.md', 'new');
    expect(dir.files.get('x_transkript.md')).toBe('new');
  });
});

describe('transcribeSession recovers speech Gemini dropped or refused', () => {
  // 800 s of conversation in 300 s chunks with the default 60 s overlap: chunks at 0, 240, 480 and 720 s.
  const SET = { ...SETTINGS, chunkDurationSec: 300, chunkOverlapSec: 60 };
  const run = async (faults: ConversationFaults) => {
    const c = conversation(SET, faults);
    await transcribeSession(sessionOf([400, 400]), SET, c.deps, { policy: 'generous', model: 'm' });
    return { ...c, ...readTranscript(c.transcript()) };
  };
  const spoken = (from: number, to: number) => Array.from({ length: (to - from) / 2 }, (_, i) => from + 2 * i);
  const isFullChunk = (r: { durationSec: number }) => r.durationSec === 300;

  /** Every label belongs to one person: no wrong link. */
  const expectOnePersonPerLabel = (words: { sec: number; label: string }[]) => {
    const persons = new Map<string, Set<string>>();
    for (const w of words) persons.set(w.label, (persons.get(w.label) ?? new Set()).add(personAt(w.sec)));
    for (const [label, p] of persons) expect([label, [...p]]).toEqual([label, [expect.any(String)]]);
  };

  it('halves a refused chunk until the missing stretch is small, and keeps every other word once', async () => {
    const t = await run({ refusedSecs: [437] });
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0]!.text).toMatch(/Gemini refused/);
    expect(t.notes[0]!.toSec - t.notes[0]!.fromSec).toBeLessThanOrEqual(30);
    expect(t.notes[0]!.fromSec).toBeLessThanOrEqual(437);
    expect(t.notes[0]!.toSec).toBeGreaterThanOrEqual(437);
    const secs = t.words.map((w) => w.sec);
    expect(secs).toEqual([...new Set(secs)].sort((a, b) => a - b));
    const outside = spoken(0, 800).filter((s) => s < t.notes[0]!.fromSec - 1 || s > t.notes[0]!.toSec + 1);
    expect(secs).toEqual(expect.arrayContaining(outside));
    expectOnePersonPerLabel(t.words);
    // The file the refused stretch lies in keeps a note, so the cleanup asks before deleting it.
    expect(t.state().files['f1_orig.wav']!.errorMessage).toMatch(/Gemini refused/);
  });

  it('sends a stretch Gemini left out again on its own, and fills it in without a note', async () => {
    // The request for the chunk at 240 s stops hearing words after 330 s; any shorter request hears them.
    const t = await run({ drop: (r) => (isFullChunk(r) && r.startSec === 240 ? [330, 540] : undefined) });
    expect(t.notes).toEqual([]);
    expect(t.words.map((w) => w.sec)).toEqual(spoken(0, 800));
    expect(t.requests).toHaveLength(5);
    expectOnePersonPerLabel(t.words);
    expect(new Set(t.words.map((w) => w.label)).size).toBe(2);
  });

  it('notes a stretch that stays empty when sent again, and keeps the next chunk whole', async () => {
    const t = await run({ drop: () => [330, 470] });
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0]!.text).toMatch(/no words for the next \d+ s, also when sent again/);
    expect(t.notes[0]!.fromSec).toBeLessThanOrEqual(330);
    expect(t.notes[0]!.toSec).toBeGreaterThanOrEqual(468);
    expect(t.words.map((w) => w.sec)).toEqual([...spoken(0, 330), ...spoken(470, 800)]);
    expect(t.requests).toHaveLength(5);
  });

  it('sends nothing more for a chunk that has no words at all', async () => {
    // The meeting ends at 470 s: the chunk at 480 s and the last one hear nothing.
    const t = await run({ drop: () => [470, 800] });
    // One extra request, for the end of the chunk at 240 s; none for the two silent chunks.
    expect(t.requests.filter((r) => !isFullChunk(r) && r.startSec + r.durationSec !== 800)).toHaveLength(1);
    expect(t.requests.filter((r) => r.startSec >= 480)).toEqual([
      { startSec: 480, durationSec: 300, maxAttempts: 20 },
      { startSec: 720, durationSec: 80, maxAttempts: 20 },
    ]);
  });

  it('fills a stretch that starts just after the chunk does', async () => {
    const t = await run({ drop: (r) => (isFullChunk(r) && r.startSec === 240 ? [250, 330] : undefined) });
    expect(t.notes).toEqual([]);
    expect(t.words.map((w) => w.sec)).toEqual(spoken(0, 800));
    expectOnePersonPerLabel(t.words);
  });

  it('fills a stretch without repeating the word after it, when chunks do not overlap', async () => {
    // With no overlap the second request hears no word the first one heard, so nothing aligns the two clocks:
    // the first word after the stretch, w670, can fall inside the stretch on the second request's clock.
    const set = { ...SET, chunkOverlapSec: 0 };
    const c = conversation(set, { drop: (r) => (r.startSec === 600 && r.durationSec === 200 ? [600, 670] : undefined) });
    await transcribeSession(sessionOf([400, 400]), set, c.deps, { policy: 'generous', model: 'm' });
    const t = readTranscript(c.transcript());
    expect(c.requests.map((r) => r.startSec)).toEqual([0, 300, 600, 600]);
    expect(t.words.map((w) => w.sec)).toEqual(spoken(0, 800));
  });

  it('links a speaker that a further request could not tie to the chunk only by a vote', async () => {
    // Refusals near 213 s cut chunks 1 and 2 into pieces with gaps between them, so each chunk keeps speakers
    // that may be a person it already has. Elimination between such leftovers would pair one chunk's id for B
    // with the other's for A.
    const set = { ...SET, chunkOverlapSec: 113 };
    const c = conversation(set, { refusedSecs: [213] });
    await transcribeSession(sessionOf([400, 400]), set, c.deps, { policy: 'generous', model: 'm' });
    expectOnePersonPerLabel(readTranscript(c.transcript()).words);
  });

  it('notes a stretch whose second request Gemini fails, and still writes the transcript', async () => {
    // The full request for the chunk at 240 s leaves out 330-540 s; sending that stretch again gets 503.
    const t = await run({
      drop: (r) => (isFullChunk(r) && r.startSec === 240 ? [330, 540] : undefined),
      fail: (r) => (!isFullChunk(r) && r.startSec >= 240 && r.startSec + r.durationSec <= 540 ? 503 : undefined),
    });
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0]!.text).toMatch(/Gemini did not answer for the next \d+ s \(HTTP 503\)/);
    // The note covers the stretch without words, not the words around it that the first request kept.
    expect(t.notes[0]!.fromSec).toBeGreaterThanOrEqual(328);
    expect(t.notes[0]!.toSec).toBeLessThanOrEqual(542);
    expect(t.words.map((w) => w.sec)).toEqual([...spoken(0, 330), ...spoken(480, 800)]);
  });

  // Chunks at 0, 240, 480 and 720 s. The chunk at 240 s alone hears 300-480 s; its neighbours keep the
  // overlaps they share with it, so only that stretch is missing.
  it('writes the transcript when a chunk gets no answer, and notes only what its neighbours did not hear', async () => {
    const t = await run({ fail: (r) => (r.startSec === 240 && isFullChunk(r) ? 503 : undefined) });
    expect(t.words.map((w) => w.sec)).toEqual([...spoken(0, 300), ...spoken(480, 800)]);
    expect(t.notes).toEqual([
      { fromSec: 300, toSec: 480, text: 'Gemini did not answer for the next 180 s (HTTP 503); that part is missing. Speakers after it have new labels.' },
    ]);
    // 300-480 s lies in both files: f0 holds 0-400 s, f1 400-800 s.
    expect(t.state().files['f0_orig.wav']!.errorMessage).toMatch(/did not answer/);
    expect(t.state().files['f1_orig.wav']!.errorMessage).toMatch(/did not answer/);
  });

  // The chunk at 240 s notes up to where the chunk at 480 s starts, and that one from its start on: the two notes
  // meet, and add up to what is missing.
  it('gives two neighbouring chunks without an answer notes that do not overlap', async () => {
    const t = await run({ fail: (r) => ((r.startSec === 240 || r.startSec === 480) && isFullChunk(r) ? 503 : undefined) });
    expect(t.notes.map(({ fromSec, toSec }) => [fromSec, toSec])).toEqual([
      [300, 480],
      [480, 720],
    ]);
    expect(t.words.map((w) => w.sec)).toEqual([...spoken(0, 300), ...spoken(720, 800)]);
  });

  // Offline, a used-up quota or an outage: a transcript of notes alone would mark every file transcribed.
  it('writes nothing when no chunk got a word and one got no answer, so the session can run again', async () => {
    const c = conversation(SET, { fail: (r) => (isFullChunk(r) || r.startSec === 720 ? 503 : undefined) });
    const err = await transcribeSession(sessionOf([400, 400]), SET, c.deps, { policy: 'generous', model: 'm' }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 503, transient: true });
    expect(c.transcript()).toBeUndefined();
    expect(c.state().sessions).toEqual({});
  });

  it('notes a first chunk without an answer from the start up to where the second chunk begins', async () => {
    const t = await run({ fail: (r) => (r.startSec === 0 && isFullChunk(r) ? 503 : undefined) });
    expect(t.notes).toEqual([{ fromSec: 0, toSec: 240, text: expect.stringMatching(/^Gemini did not answer for the next 240 s/) }]);
    expect(t.words.map((w) => w.sec)).toEqual(spoken(240, 800));
  });

  it('notes only the unheard stretch of a chunk answered without words', async () => {
    const t = await run({ drop: (r) => (isFullChunk(r) && r.startSec === 240 ? [240, 540] : undefined) });
    expect(t.notes).toEqual([{ fromSec: 300, toSec: 480, text: expect.stringMatching(/^chunk 2 has no words for the next 180 s/) }]);
    expect(t.words.map((w) => w.sec)).toEqual([...spoken(0, 300), ...spoken(480, 800)]);
  });

  it('gives the first request of a chunk 20 attempts and each further request 4', async () => {
    const t = await run({ drop: (r) => (isFullChunk(r) && r.startSec === 240 ? [330, 540] : undefined) });
    const first = t.requests.filter(isFullChunk);
    // The planned chunks are the three full ones and the last, 720-800 s.
    const further = t.requests.filter((r) => !isFullChunk(r) && r.startSec !== 720);
    expect(first.map((r) => r.maxAttempts)).toEqual([20, 20, 20]);
    expect(further.length).toBeGreaterThan(0);
    expect(further.every((r) => r.maxAttempts === 4)).toBe(true);
  });

  // A 400 that is not a refusal would fail again for any request of the same audio, so a note would hide a bug.
  it('still fails the session when the first request of a chunk fails with an error that is not transient', async () => {
    const c = conversation(SET, { fail: (r) => (r.startSec === 240 && isFullChunk(r) ? 400 : undefined) });
    await expect(transcribeSession(sessionOf([400, 400]), SET, c.deps, { policy: 'generous', model: 'm' })).rejects.toThrow(/400/);
    expect(c.state().sessions).toEqual({});
  });

  it('stops with the abort, writing nothing, when cancelled while a chunk gets no answer', async () => {
    const controller = new AbortController();
    const c = conversation(SET, {
      fail: (r) => {
        if (r.startSec !== 240) return undefined;
        controller.abort();
        return 503;
      },
    });
    await expect(transcribeSession(sessionOf([400, 400]), SET, c.deps, { policy: 'generous', model: 'm', signal: controller.signal })).rejects.toThrow(/abort/i);
    expect(c.transcript()).toBeUndefined();
    expect(c.state().sessions).toEqual({});
  });

  it('reports every request with its chunk, counts the further ones, and reports writing once at the end', async () => {
    // The chunk at 240 s leaves out 330-540 s, so it sends one further request.
    const c = conversation(SET, { drop: (r) => (isFullChunk(r) && r.startSec === 240 ? [330, 540] : undefined) });
    const events: Progress[] = [];
    await transcribeSession(sessionOf([400, 400]), SET, c.deps, { policy: 'generous', model: 'm', onProgress: (e) => events.push(e) });
    const both = (chunk: number, extra: number) => [
      { step: 'encoding', chunk, of: 4, extra },
      { step: 'transcribing', chunk, of: 4, extra },
    ];
    expect(events).toEqual([...both(1, 0), ...both(2, 0), ...both(2, 1), ...both(3, 0), ...both(4, 0), { step: 'writing' }]);
  });

  it('stops at 16 extra requests for a chunk Gemini refuses throughout, and notes what is left', async () => {
    // Every second up to 240 s is refused: the first chunk and every piece of it, but not the chunk at 240 s.
    const t = await run({ refusedSecs: Array.from({ length: 240 }, (_, i) => i) });
    const first = t.requests.filter((r) => r.startSec + r.durationSec <= 300 && r.startSec < 240);
    expect(first).toHaveLength(17);
    expect(t.notes.every((n) => /Gemini refused/.test(n.text))).toBe(true);
    expect(t.notes[0]!.fromSec).toBe(0);
    expect(t.words.map((w) => w.sec)).toEqual(spoken(240, 800));
  });

  it('gives one refused stretch one note, although the halves that cover it overlap', async () => {
    const t = await run({ refusedSecs: Array.from({ length: 240 }, (_, i) => i) });
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0]!.toSec).toBeGreaterThanOrEqual(239);
  });

  // Two cases the property test found. Each refused spot sits near the end of the session, so the last chunk
  // is cut into pieces whose speakers are not all tied together.
  it.each([
    {
      // Pieces with untied speakers on both sides: elimination would pair a leftover id for person B with a
      // fresh id for person A, because the id B also has under another name was taken by a vote.
      name: 'speakers that may repeat a person on either side',
      overlapSec: 69,
      faults: { refusedSecs: [768] },
    },
    {
      // A pause over the few seconds two halves share: with no vote there, elimination pairs whoever is left.
      name: 'halves that share only a pause',
      overlapSec: 104,
      faults: { refusedSecs: [759], pauses: [[769, 799]] as [number, number][] },
    },
  ])('never links by elimination across $name', async ({ overlapSec, faults }) => {
    const set = { ...SET, chunkOverlapSec: overlapSec };
    const c = conversation(set, faults);
    await transcribeSession(sessionOf([400, 400]), set, c.deps, { policy: 'generous', model: 'm' });
    expectOnePersonPerLabel(readTranscript(c.transcript()).words);
  });

  it('fills a stretch that ends just before the chunk does', async () => {
    const t = await run({ drop: (r) => (isFullChunk(r) && r.startSec === 240 ? [460, 536] : undefined) });
    expect(t.notes).toEqual([]);
    expect(t.words.map((w) => w.sec)).toEqual(spoken(0, 800));
    expectOnePersonPerLabel(t.words);
  });
});

describe('transcribeSession continues after a failure', () => {
  // Chunks at 0, 240, 480 and 720 s, as above.
  const SET = { ...SETTINGS, chunkDurationSec: 300, chunkOverlapSec: 60 };
  const attempt = async (kept: KeptParts, faults: ConversationFaults = {}, signal?: AbortSignal) => {
    const c = conversation(SET, faults);
    const error = await transcribeSession(sessionOf([400, 400]), SET, c.deps, { policy: 'generous', model: 'm', kept, signal }).then(() => null, (e: unknown) => e);
    return { ...c, error, starts: c.requests.map((r) => r.startSec) };
  };

  it('starts at the first unfinished chunk, and writes what an uninterrupted run writes', async () => {
    const kept: KeptParts = new Map();
    const first = await attempt(kept, { fail: (r) => (r.startSec === 480 ? 400 : undefined) });
    expect(first.error).toMatchObject({ status: 400 });
    expect(first.starts).toEqual([0, 240, 480]);
    const second = await attempt(kept);
    expect(second.error).toBeNull();
    expect(second.starts).toEqual([480, 720]);
    const whole = await attempt(new Map());
    expect(readTranscript(second.transcript())).toEqual(readTranscript(whole.transcript()));
  });

  it('keeps the finished chunks when cancelled', async () => {
    const controller = new AbortController();
    const kept: KeptParts = new Map();
    await attempt(kept, { fail: (r) => (r.startSec === 240 ? (controller.abort(), 503) : undefined) }, controller.signal);
    expect((await attempt(kept)).starts).toEqual([240, 480, 720]);
  });

  // An outage: the chunk at 240 s gets no answer and would be left out with a note, then the next chunk fails.
  it('sends a chunk again that got no answer', async () => {
    const kept: KeptParts = new Map();
    await attempt(kept, { fail: (r) => (r.startSec === 240 ? 503 : r.startSec === 480 ? 400 : undefined) });
    const second = await attempt(kept);
    expect(second.starts).toEqual([240, 480, 720]);
    expect(readTranscript(second.transcript()).notes).toEqual([]);
  });

  it('can run again after an outage in which no chunk got an answer', async () => {
    const kept: KeptParts = new Map();
    expect((await attempt(kept, { fail: () => 503 })).error).toMatchObject({ status: 503 });
    const second = await attempt(kept);
    expect(second.error).toBeNull();
    expect(second.starts).toEqual([0, 240, 480, 720]);
  });

  // The chunk at 240 s leaves out 330-540 s, and the request for that stretch fails; the chunk at 480 s fails the
  // run. The next run sends the chunk at 240 s again, and that gets no answer at all.
  it('falls back to what an earlier run got for a chunk when sending it again brings less', async () => {
    const kept: KeptParts = new Map();
    const isFull = (r: { durationSec: number }) => r.durationSec === 300;
    await attempt(kept, {
      drop: (r) => (isFull(r) && r.startSec === 240 ? [330, 540] : undefined),
      fail: (r) => (r.startSec === 480 ? 400 : !isFull(r) && r.startSec >= 240 && r.startSec < 480 ? 503 : undefined),
    });
    const second = await attempt(kept, { fail: (r) => (r.startSec === 240 && isFull(r) ? 503 : undefined) });
    expect(second.starts).toEqual([240, 480, 720]);
    const { words, notes } = readTranscript(second.transcript());
    expect(words.map((w) => w.sec)).toEqual(expect.arrayContaining([300, 310, 328]));
    expect(notes[0]!.fromSec).toBeGreaterThanOrEqual(328);
  });
});

describe('a recording that can no longer be read', () => {
  // As ffmpeg.wasm fails: it rejects with a string of its own.
  const deps = (): PipelineDeps => ({ ...fakes().deps, encode: () => Promise.reject('RuntimeError: abort') });
  const run = (blob: Blob) => {
    const s = sessionOf([100]);
    s.files[0]!.blob = blob;
    return transcribeSession(s, SETTINGS, deps(), { policy: 'cautious', model: 'm' }).catch((e: unknown) => String(e));
  };

  it('is reported as an unreachable microphone', async () => {
    const gone = new Blob(['x']);
    gone.slice = () => ({ arrayBuffer: () => Promise.reject(new DOMException('raw browser text', 'NotReadableError')) }) as Blob;
    expect(await run(gone)).toMatch(/microphone or its folder is no longer reachable.*Reconnect/);
  });

  // The mic can be back by the time the encoder's error arrives, so the error's own name counts too.
  it('is recognised by the error of the encoder, also when the file can be read again', async () => {
    const s = sessionOf([100]);
    const encode = () => Promise.reject("NotFoundError: Failed to execute 'readAsArrayBuffer' on 'FileReaderSync'");
    await expect(transcribeSession(s, SETTINGS, { ...fakes().deps, encode }, { policy: 'cautious', model: 'm' })).rejects.toThrow(/microphone or its folder/);
  });

  it('is not blamed for a failure of the encoder itself', async () => {
    expect(await run(sessionOf([100]).files[0]!.blob)).toBe('RuntimeError: abort');
  });
});

describe('geminiTranscriber', () => {
  it('passes the attempts the pipeline asks for on to the client', async () => {
    let calls = 0;
    const fetchFn: FetchFn = async () => {
      calls++;
      return new Response('{}', { status: 503 });
    };
    const transcribe = geminiTranscriber({ apiKey: 'k', sleep: async () => {} }, fetchFn);
    const chunk = { runIndex: 0, startSec: 0, durationSec: 1 } as Chunk;
    await expect(transcribe(new Uint8Array([1]), chunk, undefined, { maxAttempts: 3 })).rejects.toMatchObject({ status: 503 });
    expect(calls).toBe(3);
  });
});
