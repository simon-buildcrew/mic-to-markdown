import 'fake-indexeddb/auto';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import schema from '../src/core/transcribe-state.schema.json';
import {
  STATE_FILE,
  StateFileError,
  fallbackStore,
  micFolderStore,
  readTranscripts,
  reconcileFromTranscripts,
  serializeState,
  validateState,
} from '../src/core/stateStore';
import { renderTopic } from '../src/core/markdown';
import type { State } from '../src/core/types';
import example from './fixtures/spec-example-state.json';
import { FakeDir } from './fixtures/fakeDir';

const ajv = addFormats(new Ajv2020({ strict: false }));
const schemaValid = ajv.compile(schema);
const clone = <T>(x: T): T => structuredClone(x);
const EXAMPLE = example as State;

describe('validateState', () => {
  it("accepts the spec's example state, as the schema does", () => {
    expect(schemaValid(EXAMPLE)).toBe(true);
    expect(validateState(EXAMPLE)).toEqual({ ok: true, state: EXAMPLE });
  });

  it.each([
    ['an unknown top-level field', (s: any) => (s.apiKey = 'x')],
    ['an unknown file field', (s: any) => (s.files['audio_261211_090000_32bit_orig.wav'].note = 'x')],
    ['schemaVersion 2', (s: any) => (s.schemaVersion = 2)],
    ['an unknown status', (s: any) => (s.files['audio_261211_090000_32bit_orig.wav'].status = 'done')],
    ['a missing required setting', (s: any) => delete s.settings.glossary],
    ['a session without source files', (s: any) => (s.sessions['2026-12-11_09-00'].sourceFiles = [])],
  ])('rejects %s, as the schema does', (_label, mutate) => {
    const s = clone(EXAMPLE);
    mutate(s);
    expect(schemaValid(s)).toBe(false);
    expect(validateState(s).ok).toBe(false);
  });
});

describe('validateState at the schema bounds', () => {
  const fields = ['chunkDurationSec', 'chunkOverlapSec', 'sessionGapSec', 'minFreeHours'] as const;
  // Each bound, its neighbours, and a fraction inside every range, which the integer fields must reject.
  const values = [-1, 0, 0.5, 1, 15.5, 29, 30, 31, 59, 60, 61, 100.5, 119, 120, 121, 299, 300, 301, 839, 840, 841];
  it.each(fields.flatMap((f) => values.map((v) => [f, v] as const)))('settings.%s = %s agrees with the schema', (field, value) => {
    const s: any = clone(EXAMPLE);
    s.settings[field] = value;
    expect(validateState(s).ok).toBe(schemaValid(s));
  });
});

// Speakers are linked across chunks only where they talk inside the overlap; in a two-person dialogue both
// usually do within a minute, so 60 s is the default and overlaps up to 120 s stay allowed for measurement.
describe('chunk overlap setting', () => {
  it('defaults to 60 s and accepts up to 120 s', () => {
    expect(schema.properties.settings.properties.chunkOverlapSec.default).toBe(60);
    for (const [value, ok] of [[60, true], [120, true], [121, false]] as const) {
      const s: any = clone(EXAMPLE);
      s.settings.chunkOverlapSec = value;
      expect([value, validateState(s).ok, schemaValid(s)]).toEqual([value, ok, ok]);
    }
  });
});

describe('serializeState', () => {
  it('drops fields the schema does not know, so an API key placed anywhere never reaches the file', () => {
    const s: any = clone(EXAMPLE);
    s.apiKey = 'AIza-SECRET-1';
    s.settings.apiKey = 'AIza-SECRET-2';
    s.files['audio_261211_090000_32bit_orig.wav'].apiKey = 'AIza-SECRET-3';
    const text = serializeState(s);
    expect(text).not.toMatch(/apiKey|AIza-SECRET/);
    expect(schemaValid(JSON.parse(text))).toBe(true);
    expect(JSON.parse(text)).toEqual(EXAMPLE);
  });
});

describe('micFolderStore', () => {
  it('reads null when the folder has no state file yet', async () => {
    expect(await micFolderStore(new FakeDir()).read()).toBeNull();
  });

  it('round-trips a state through the file', async () => {
    const dir = new FakeDir();
    const store = micFolderStore(dir);
    await store.write(EXAMPLE);
    expect(await store.read()).toEqual(EXAMPLE);
    expect(dir.writes).toBe(1);
  });

  it.each([
    ['not JSON', '{ broken'],
    ['schemaVersion 2', JSON.stringify({ ...EXAMPLE, schemaVersion: 2 })],
    ['an unknown field', JSON.stringify({ ...EXAMPLE, futureField: true })],
  ])('reports a state file with %s and never overwrites it', async (_label, content) => {
    const dir = new FakeDir({ [STATE_FILE]: content });
    const store = micFolderStore(dir);
    await expect(store.read()).rejects.toBeInstanceOf(StateFileError);
    await expect(store.write(EXAMPLE)).rejects.toBeInstanceOf(StateFileError);
    expect(dir.files.get(STATE_FILE)).toBe(content);
  });
});

describe('fallbackStore', () => {
  it("shows the mic's records together with this browser's, and writes only to IndexedDB", async () => {
    const micText = serializeState(EXAMPLE);
    const mic = new FakeDir({ [STATE_FILE]: micText }, false);
    const store = fallbackStore(mic, `test-${Math.random()}`);

    const local = clone(EXAMPLE);
    local.files['audio_261211_140000_32bit_orig.wav'] = { sizeBytes: 1, lastModifiedMs: 0, durationSec: 1800, status: 'transcribed', transcribedAt: '2026-12-12T10:00:00.000Z' };
    await store.write(local);

    const seen = await store.read();
    expect(Object.keys(seen!.files).sort()).toEqual(['audio_261211_090000_32bit_orig.wav', 'audio_261211_140000_32bit_orig.wav']);
    expect(mic.files.get(STATE_FILE)).toBe(micText);
  });

  it('prefers whichever copy of a file record was transcribed later', async () => {
    const name = 'audio_261211_090000_32bit_orig.wav';
    const micState = clone(EXAMPLE);
    micState.files[name] = { ...micState.files[name]!, status: 'error', transcribedAt: null };
    const mic = new FakeDir({ [STATE_FILE]: serializeState(micState) }, false);
    const store = fallbackStore(mic, `test-${Math.random()}`);
    await store.write(EXAMPLE);
    expect((await store.read())!.files[name]!.status).toBe('transcribed');
  });
});

describe('reconcileFromTranscripts', () => {
  it('marks every file a transcript in the workspace lists as transcribed, and nothing else', async () => {
    const state = clone(EXAMPLE);
    const pending = (n: string) => ({ sizeBytes: 1, lastModifiedMs: 0, durationSec: 1800, status: 'pending' as const });
    state.files = {
      'a_orig.wav': pending('a'),
      'b_orig.wav': pending('b'),
      'c_orig.wav': pending('c'),
    };
    const workspace = new FakeDir({
      '2026-12-12_10-00_transkript.md': '---\ndate: 2026-12-12T10:00:00+01:00\nmodel: gemini-transcribe-1\nsource_files:\n  - a_orig.wav\n  - b_orig.wav\n---\n\n# Transcript\n',
      'notes.md': '---\nsource_files:\n  - c_orig.wav\n---\n',
    });
    const out = reconcileFromTranscripts(await readTranscripts(workspace), state);
    expect(out.files['a_orig.wav']).toMatchObject({ status: 'transcribed', outputFile: '2026-12-12_10-00_transkript.md', model: 'gemini-transcribe-1' });
    expect(out.files['b_orig.wav']!.status).toBe('transcribed');
    expect(out.files['c_orig.wav']!.status).toBe('pending');
  });

  it('creates records for listed files the state has none of, for a crash before the first state write', async () => {
    const state = clone(EXAMPLE);
    state.files = {};
    const workspace = new FakeDir({
      '2026-12-12_10-00_transkript.md': '---\nmodel: gemini-transcribe-1\nsource_files:\n  - a_orig.wav\n  - gone_orig.wav\n---\n\n# Transcript\n',
    });
    const onMic = { 'a_orig.wav': { sizeBytes: 7, lastModifiedMs: 8, durationSec: 9 } };
    const out = reconcileFromTranscripts(await readTranscripts(workspace), state, onMic);
    expect(out.files['a_orig.wav']).toEqual({
      sizeBytes: 7,
      lastModifiedMs: 8,
      durationSec: 9,
      status: 'transcribed',
      outputFile: '2026-12-12_10-00_transkript.md',
      model: 'gemini-transcribe-1',
      errorMessage: null,
    });
    // A file the transcript names but the mic no longer has gets no record.
    expect(out.files['gone_orig.wav']).toBeUndefined();
  });

  it('carries a transcript\'s coverage notes into the records it marks, so the cleanup asks first', async () => {
    const state = clone(EXAMPLE);
    state.files = { 'a_orig.wav': { sizeBytes: 1, lastModifiedMs: 0, durationSec: 1800, status: 'pending' } };
    const workspace = new FakeDir({
      '2026-12-12_10-00_transkript.md': '---\nmodel: m\nsource_files:\n  - a_orig.wav\n---\n\n# Transcript\n\n> Note [00:14:00]: chunk 2 has no words; the transcription may have failed for it.\n',
    });
    const out = reconcileFromTranscripts(await readTranscripts(workspace), state);
    expect(out.files['a_orig.wav']).toMatchObject({ status: 'transcribed', errorMessage: expect.stringMatching(/coverage note/) });
  });
});

describe('reconcileFromTranscripts with topic files', () => {
  const recording = (min: number, files: string[], note = false) => ({
    startedAtMs: new Date(2026, 11, 21, 9, min).getTime(),
    endedAtMs: new Date(2026, 11, 21, 9, min + 5).getTime(),
    files: files.map((name) => ({ name })),
    words: [{ speaker: 'S1', startSec: 1, endSec: 2, text: 'Hello' }],
    links: [],
    warnings: note ? [{ atSec: 60, text: 'missing' }] : [],
  });
  const FILE = '2026-12-21_09-00_transkript.md';
  const topic = (...recordings: ReturnType<typeof recording>[]) => renderTopic({ name: '', model: 'm' }, recordings);
  const done = (outputFile: string, errorMessage: string | null = null) => ({
    sizeBytes: 1,
    lastModifiedMs: 0,
    durationSec: 300,
    status: 'transcribed' as const,
    sessionId: 'x',
    transcribedAt: '2026-12-22T10:00:00.000Z',
    outputFile,
    model: 'm',
    errorMessage,
  });
  const run = async (files: State['files'], transcripts: Record<string, string>) =>
    reconcileFromTranscripts(await readTranscripts(new FakeDir(transcripts)), { ...clone(EXAMPLE), files }).files;
  const pending = { sizeBytes: 1, lastModifiedMs: 0, durationSec: 300, status: 'pending' as const };

  it('puts a note only on the recording whose section has it', async () => {
    const out = await run({ 'a.wav': pending, 'b.wav': pending }, { [FILE]: topic(recording(0, ['a.wav']), recording(10, ['b.wav'], true)) });
    expect(out['a.wav']).toMatchObject({ status: 'transcribed', outputFile: FILE, errorMessage: null });
    expect(out['b.wav']).toMatchObject({ status: 'transcribed', outputFile: FILE, errorMessage: expect.stringMatching(/coverage notes/) });
  });

  it('takes the status back when the recording\'s section was deleted', async () => {
    const both = topic(recording(0, ['a.wav']), recording(10, ['b.wav']));
    const files = { 'a.wav': done(FILE), 'b.wav': done(FILE) };
    expect(await run(files, { [FILE]: both })).toEqual(files);
    const out = await run(files, { [FILE]: both.slice(0, both.indexOf('## Recording 2')) });
    expect(out['a.wav']).toEqual(files['a.wav']);
    expect(out['b.wav']).toEqual({ ...pending, sessionId: null, transcribedAt: null, outputFile: null, model: null, errorMessage: null });
  });

  it('takes the status back when a topic was replaced by a smaller one, or its file is empty', async () => {
    expect((await run({ 'b.wav': done(FILE) }, { [FILE]: topic(recording(0, ['a.wav'])) }))['b.wav']!.status).toBe('pending');
    expect((await run({ 'b.wav': done(FILE) }, { [FILE]: '' }))['b.wav']!.status).toBe('pending');
  });

  it('names another transcript that covers the recording, one without missing words if there is one', async () => {
    const out = await run(
      { 'b.wav': done(FILE, 'old note') },
      { [FILE]: topic(recording(0, ['a.wav'])), 'noted_transkript.md': topic(recording(0, ['b.wav'], true)), 'whole_transkript.md': topic(recording(0, ['b.wav'])) },
    );
    expect(out['b.wav']).toMatchObject({ status: 'transcribed', outputFile: 'whole_transkript.md', errorMessage: null });
  });

  it('keeps the status when the transcript is not in the folder, since it may have been moved', async () => {
    const files = { 'a.wav': done('moved_transkript.md', 'a note') };
    expect(await run(files, { [FILE]: topic(recording(0, ['c.wav'])) })).toEqual(files);
  });

  it('follows a transcript that was renamed', async () => {
    const out = await run({ 'a.wav': done('old name_transkript.md') }, { [FILE]: topic(recording(0, ['a.wav'])) });
    expect(out['a.wav']).toEqual(done(FILE));
  });

  describe('with another transcript that lists the same file name', () => {
    // The microphone's clock was not set, so an old and a new recording have the same file name.
    const NAME = 'audio_000101_000300.wav';
    const [OLD, NEW] = ['old_transkript.md', 'new_transkript.md'];
    const reused = async (transcripts: Record<string, string>) => {
      const session = (outputFile: string, transcribedAt: string) => ({ startedAt: transcribedAt, sourceFiles: [NAME], outputFile, transcribedAt });
      const state: State = {
        ...clone(EXAMPLE),
        files: { [NAME]: done(NEW) },
        sessions: { old: session(OLD, '2026-12-20T10:00:00.000Z'), new: session(NEW, '2026-12-22T10:00:00.000Z') },
      };
      return reconcileFromTranscripts(await readTranscripts(new FakeDir(transcripts)), state).files[NAME];
    };
    const old = topic(recording(0, [NAME]));

    it('keeps the status when its own transcript was moved, since the other one is of an earlier recording', async () => {
      expect(await reused({ [OLD]: old })).toEqual(done(NEW));
    });

    it('takes the status back when its section was deleted, although the earlier transcript has the name', async () => {
      expect(await reused({ [OLD]: old, [NEW]: topic(recording(10, ['x.wav'])) })).toMatchObject({ status: 'pending', outputFile: null });
    });

    it('still follows a renamed transcript beside the earlier one', async () => {
      expect(await reused({ [OLD]: old, 'renamed_transkript.md': old })).toEqual(done('renamed_transkript.md'));
    });
  });

  it('puts the note of an earlier transcript on all its files, and keeps their status', async () => {
    const old = '---\nmodel: m\nsource_files:\n  - a.wav\n  - b.wav\n---\n\n> Note [00:14:00]: missing\n';
    const out = await run({ 'a.wav': pending, 'b.wav': done('old_transkript.md') }, { 'old_transkript.md': old });
    expect(out['a.wav']).toMatchObject({ status: 'transcribed', errorMessage: expect.stringMatching(/coverage notes/) });
    expect(out['b.wav']).toEqual(done('old_transkript.md'));
  });
});

describe('readTranscripts', () => {
  /** A folder in which some files cannot be opened. */
  const folder = (errors: Record<string, DOMException>) => {
    const dir = new FakeDir({ 'a_transkript.md': '', 'b_transkript.md': '', 'c_transkript.md': '' });
    const open = dir.getFileHandle.bind(dir);
    dir.getFileHandle = async (name, opts) => {
      if (errors[name]) throw errors[name];
      return open(name, opts);
    };
    return dir;
  };

  it('names every file that cannot be read', async () => {
    const dir = folder({ 'a_transkript.md': new DOMException('no access', 'NotAllowedError'), 'c_transkript.md': new DOMException('a folder', 'TypeMismatchError') });
    await expect(readTranscripts(dir)).rejects.toThrow('a_transkript.md (no access), c_transkript.md (a folder)');
  });

  it('skips a file that was deleted while the folder was listed', async () => {
    const found = await readTranscripts(folder({ 'b_transkript.md': new DOMException('gone', 'NotFoundError') }));
    expect(found.map((t) => t.fileName)).toEqual(['a_transkript.md', 'c_transkript.md']);
  });
});

describe('an empty state file', () => {
  it('reads as no state and is replaced on the next write, since a failed first write leaves one behind', async () => {
    const dir = new FakeDir({ [STATE_FILE]: '' });
    const store = micFolderStore(dir);
    expect(await store.read()).toBeNull();
    await store.write(EXAMPLE);
    expect(await store.read()).toEqual(EXAMPLE);
  });
});
