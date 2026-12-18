import { describe, expect, it } from 'vitest';
import { TranscriptExistsError, transcribeSession, workspaceWriter, type PipelineDeps, type SessionInput } from '../src/core/pipeline';
import { FakeDir } from './fixtures/fakeDir';
import { serializeState, type StateStore } from '../src/core/stateStore';
import type { State } from '../src/core/types';
import { buildWav } from './fixtures/wav';
import { parseWavHeader, type Chunk } from '../src/core/wavHeader';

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

  it('adds a note where a chunk falls silent more than 60 s before its end', async () => {
    const f = fakes({ silentFrom: 0 });
    const long = { ...SETTINGS, chunkDurationSec: 120 };
    await transcribeSession(session(), long, f.deps, { policy: 'cautious', model: 'm' });
    expect([...f.written.values()][0]).toMatch(/> Note \[00:00:00\]: chunk 1 has no words/);
  });
});

describe('transcribeSession coverage notes', () => {
  it('notes where a chunk with words falls silent more than 60 s before its end', async () => {
    const f = fakes({ silentFrom: 30 });
    await transcribeSession(session(), { ...SETTINGS, chunkDurationSec: 120 }, f.deps, { policy: 'cautious', model: 'm' });
    // Chunk 1 is 120 s long and its last word, w28, ends at 28.5 s: 91.5 s of silence.
    expect([...f.written.values()][0]).toMatch(/> Note \[00:00:28\]: chunk 1 has no words in its last 92 s/);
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
