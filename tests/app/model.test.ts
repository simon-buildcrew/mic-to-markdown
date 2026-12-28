import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppModel, SETTINGS, type AppDeps } from '../../src/app/model';
import type { Draft } from '../../src/app/topics';
import { topicStore, type TopicStore } from '../../src/app/topicStore';
import { renderTopic } from '../../src/core/markdown';
import { PartsStore } from '../../src/core/partsStore';
import type { StateStore } from '../../src/core/stateStore';
import type { State } from '../../src/core/types';
import { FakeDir } from '../fixtures/fakeDir';
import { fakeMic, type Tree } from '../fixtures/fakeMic';
import { buildWav } from '../fixtures/wav';

const wav = (name: string, seconds = 100) => new File([buildWav({ sampleRate: 10, frames: seconds * 10 })], name, { lastModified: 5000 });
const answer = () =>
  Response.json({
    status: 'completed',
    steps: [{ content: [{ annotations: [{ type: 'word_info', text: 'Hello', speaker: 'spk:0', start_offset: '1s', end_offset: '2s' }, { type: 'word_info', text: 'again', speaker: 'spk:0', start_offset: '55s', end_offset: '56s' }] }] }],
  });

const MORNING = '2026-12-27_09-00';
const NOON = '2026-12-27_12-00';

let dbs = 0;
const now = () => new Date('2026-12-28T10:00:00Z');
/** The app's own databases, as another tab of the same browser opens them. */
const databases = (n = dbs++) => ({ parts: new PartsStore(`parts-${n}`, now), topics: topicStore(`topics-${n}`) });

/** The key of the recording that starts at `id`, also after it left the list. */
const known = new WeakMap<AppModel, Map<string, string>>();
function keyOf(m: AppModel, id: string): string {
  const seen = known.get(m) ?? new Map<string, string>();
  known.set(m, seen);
  for (const r of m.recordings) seen.set(r.session.id, r.key);
  return seen.get(id)!;
}
const start = (m: AppModel, id: string) => m.transcribeRecordings([keyOf(m, id)]);
const jobOf = (m: AppModel, id: string) => m.jobOf(keyOf(m, id))?.job;
const cancel = (m: AppModel, id: string) => m.cancel(m.jobOf(keyOf(m, id))!.id);
/** Answers the question before a recording is transcribed again. */
const confirm = (m: AppModel, id: string) => m.confirm(m.jobOf(keyOf(m, id))!.id);

/** Two recordings on the mic, three hours apart, and a target folder. */
async function setup(over: Partial<AppDeps> = {}, tree: Tree = { 'audio_261227_090000_orig.wav': wav('audio_261227_090000_orig.wav'), 'audio_261227_120000_orig.wav': wav('audio_261227_120000_orig.wav') }) {
  let state: State | null = null;
  const store: StateStore = { read: async () => structuredClone(state), write: async (s) => void (state = structuredClone(s)) };
  const fetchFn = vi.fn<AppDeps['fetch']>(async () => answer());
  const model = new AppModel({
    encode: async () => new Uint8Array([1]),
    fetch: fetchFn,
    apiKey: () => 'key',
    isOnline: () => true,
    now,
    ...databases(),
    openStore: () => store,
    sleep: async () => {},
    ...over,
  });
  const workspace = new FakeDir();
  model.setMic(fakeMic(tree));
  model.setWorkspace(workspace);
  await model.scan();
  const status = () => Object.fromEntries(model.recordings.map((s) => [s.session.id, s.status]));
  return { model, workspace, fetchFn, tree, status, state: () => state };
}

const settled = (m: AppModel, id: string) => vi.waitFor(() => expect(['queued', 'running']).not.toContain(jobOf(m, id)?.state));

describe('AppModel', () => {
  it('lists recordings newest first and transcribes one into the target folder', async () => {
    const t = await setup();
    expect(t.model.recordings.map((s) => s.session.id)).toEqual([NOON, MORNING]);
    await start(t.model, MORNING);
    await settled(t.model, MORNING);
    expect(jobOf(t.model, MORNING)).toMatchObject({ state: 'done', fileName: `${MORNING}_transkript.md` });
    expect(t.workspace.files.get(`${MORNING}_transkript.md`)).toContain('Hello');
    expect(t.status()).toEqual({ [NOON]: 'pending', [MORNING]: 'transcribed' });
  });

  it('shows a new recording under a reused file name as pending', async () => {
    const t = await setup();
    await start(t.model, MORNING);
    await settled(t.model, MORNING);
    t.tree['audio_261227_090000_orig.wav'] = wav('audio_261227_090000_orig.wav', 90);
    await t.model.scan();
    expect(t.status()[MORNING]).toBe('pending');
  });

  it('takes the status from a transcript in the target folder when the browser has none', async () => {
    const t = await setup();
    const doc = (body: string) => `---\nmodel: m\nsource_files:\n  - audio_261227_090000_orig.wav\n---\n${body}`;
    t.workspace.files.set('x_transkript.md', doc('Hello'));
    await t.model.scan();
    expect(t.status()[MORNING]).toBe('transcribed');
    t.workspace.files.set('x_transkript.md', doc('> Note [00:00:10]: missing'));
    await t.model.scan();
    expect(t.status()[MORNING]).toBe('notes');
  });

  it('reads again when a folder is chosen while a scan is running', async () => {
    const t = await setup();
    const other = 'audio_261228_090000_orig.wav';
    const first = t.model.scan();
    t.model.setMic(fakeMic({ [other]: wav(other) }));
    t.workspace.files.set('x_transkript.md', `---\nmodel: m\nsource_files:\n  - ${other}\n---\nHello`);
    await Promise.all([first, t.model.scan()]);
    expect(t.status()).toEqual({ '2026-12-28_09-00': 'transcribed' });
    expect(t.model.scanning).toBe(false);
  });

  it('runs queued recordings one after another', async () => {
    let release = () => {};
    const t = await setup({ encode: () => new Promise((r) => (release = () => r(new Uint8Array([1])))) });
    await start(t.model, MORNING);
    await start(t.model, NOON);
    expect([jobOf(t.model, MORNING)?.state, jobOf(t.model, NOON)?.state]).toEqual(['running', 'queued']);
    release();
    await settled(t.model, MORNING);
    await vi.waitFor(() => expect(jobOf(t.model, NOON)?.state).toBe('running'));
    release();
    await settled(t.model, NOON);
    expect(t.workspace.files.size).toBe(2);
  });

  it('cancels a running and a queued recording, writing nothing', async () => {
    const encode: AppDeps['encode'] = (_wav, signal) => new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)));
    const t = await setup({ encode });
    await start(t.model, MORNING);
    await start(t.model, NOON);
    cancel(t.model, NOON);
    cancel(t.model, MORNING);
    await settled(t.model, MORNING);
    expect([jobOf(t.model, MORNING)?.state, jobOf(t.model, NOON)?.state]).toEqual(['cancelled', 'cancelled']);
    expect(t.workspace.files.size).toBe(0);
    expect(t.state()).toBeNull();
    expect(t.fetchFn).not.toHaveBeenCalled();
  });

  it('never replaces a file for a new topic', async () => {
    const t = await setup();
    t.workspace.files.set(`${MORNING}_transkript.md`, 'my edits');
    await start(t.model, MORNING);
    await settled(t.model, MORNING);
    expect(jobOf(t.model, MORNING)).toMatchObject({ state: 'done', fileName: `${MORNING}_2_transkript.md` });
    expect(t.workspace.files.get(`${MORNING}_transkript.md`)).toBe('my edits');
    expect(t.model.recordings.find((r) => r.session.id === MORNING)).toMatchObject({ status: 'transcribed', outputFile: `${MORNING}_2_transkript.md` });
  });

  it.each([
    { name: 'offline', over: { isOnline: () => false } as Partial<AppDeps>, error: /offline/i },
    { name: 'without a key', over: { apiKey: () => '' }, error: /API key/ },
  ])('fails at once $name, before any request', async ({ over, error }) => {
    const t = await setup(over);
    await start(t.model, MORNING);
    await settled(t.model, MORNING);
    expect(jobOf(t.model, MORNING)).toMatchObject({ state: 'failed', error: expect.stringMatching(error) });
    expect(t.fetchFn).not.toHaveBeenCalled();
    // Offline is found out by the job; without a key there is not even a draft.
    expect(t.model.topics).toHaveLength(over.apiKey ? 0 : 1);
  });

  it('shows the reason and the wait of a retry, then that the attempt runs, until the request is answered', async () => {
    const seen: unknown[] = [];
    const look = () => void seen.push(jobOf(t.model, MORNING)?.retry);
    const t = await setup({ sleep: async () => look() });
    t.fetchFn.mockResolvedValueOnce(Response.json({}, { status: 503 })).mockImplementationOnce(async () => (look(), answer()));
    await start(t.model, MORNING);
    await settled(t.model, MORNING);
    expect(seen).toEqual([
      expect.objectContaining({ attempt: 2, of: 20, status: 503, running: false }),
      expect.objectContaining({ attempt: 2, of: 20, running: true }),
    ]);
    expect(jobOf(t.model, MORNING)?.retry).toBeUndefined();
  });
});

const FILE = 'audio_261227_090000_orig.wav';
const TRANSCRIPT = `${MORNING}_transkript.md`;

describe('a finished transcript that could not be saved', () => {
  /** The morning's transcript is finished, and the target folder refused it. */
  async function unsaved(over: Partial<AppDeps> = {}) {
    const t = await setup(over);
    t.workspace.writable = false;
    await start(t.model, MORNING);
    await settled(t.model, MORNING);
    t.workspace.writable = true;
    const only = () => [...t.model.unsaved.values()][0];
    const key = [...t.model.unsaved.keys()][0]!;
    return { ...t, only, key };
  }

  it('is kept with its text, and the state records nothing', async () => {
    const t = await unsaved();
    expect(jobOf(t.model, MORNING)).toMatchObject({ state: 'failed', error: 'read-only' });
    expect(t.model.asFile(t.key)).toEqual({ fileName: TRANSCRIPT, text: expect.stringContaining('Hello') });
    expect(t.state()).toBeNull();
  });

  it('survives another run that fails or is cancelled, a rescan that drops its recording, and other folders', async () => {
    let encode: AppDeps['encode'] = async () => new Uint8Array([1]);
    const t = await unsaved({ encode: (w, s) => encode(w, s) });
    const { text } = t.model.asFile(t.key)!;
    t.workspace.writable = false;
    await start(t.model, MORNING);
    await settled(t.model, MORNING);
    expect(t.model.asFile(t.key)?.text).toBe(text);
    encode = () => Promise.reject(new Error('broken'));
    await start(t.model, NOON);
    await settled(t.model, NOON);
    delete t.tree[FILE];
    await t.model.scan();
    expect(t.status()).toEqual({ [NOON]: 'pending' });
    expect(t.model.asFile(t.key)?.text).toBe(text);
    t.model.setWorkspace(new FakeDir());
    t.model.setMic(fakeMic({}));
    await t.model.scan();
    expect(t.model.asFile(t.key)?.text).toBe(text);
  });

  it('is saved again without a Gemini request, and its recordings then count as transcribed', async () => {
    const t = await unsaved();
    const sent = t.fetchFn.mock.calls.length;
    await t.model.saveAgain(t.key);
    expect(t.workspace.files.get(TRANSCRIPT)).toContain('Hello');
    expect(t.fetchFn).toHaveBeenCalledTimes(sent);
    expect(t.model.unsaved.size).toBe(0);
    expect(t.status()[MORNING]).toBe('transcribed');
    expect(t.state()!.files[FILE]).toMatchObject({ status: 'transcribed', outputFile: TRANSCRIPT, lastModifiedMs: 5000 });
    expect(jobOf(t.model, MORNING)).toBeUndefined();
  });

  it('takes a free name when the folder has a file of its name', async () => {
    const t = await unsaved();
    t.workspace.files.set(TRANSCRIPT, 'my edits');
    await t.model.saveAgain(t.key);
    expect(t.workspace.files.get(TRANSCRIPT)).toBe('my edits');
    expect(t.workspace.files.get(`${MORNING}_2_transkript.md`)).toContain('Hello');
    expect(t.model.unsaved.size).toBe(0);
  });

  it('forgets what saving found when another folder was chosen meanwhile', async () => {
    const t = await unsaved();
    t.workspace.writable = false;
    const save = t.model.saveAgain(t.key);
    t.model.setWorkspace(new FakeDir());
    t.model.markDownloaded(t.key);
    await save;
    expect(t.only()).toMatchObject({ error: undefined, downloaded: true });
  });

  it('is saved before a job that ends meanwhile writes its own, so neither status is lost', async () => {
    const t = await unsaved();
    let release = () => {};
    const open = t.workspace.getFileHandle.bind(t.workspace);
    t.workspace.getFileHandle = async (name, opts = {}) => {
      if (opts.create && name === TRANSCRIPT) await new Promise<void>((r) => (release = r));
      return open(name, opts);
    };
    const save = t.model.saveAgain(t.key);
    await start(t.model, NOON);
    await vi.waitFor(() => expect(jobOf(t.model, NOON)?.progress).toEqual({ step: 'writing' }));
    expect(t.model.canSave(t.key)).toBe(false);
    expect(t.workspace.files.size).toBe(0);
    release();
    await save;
    await settled(t.model, NOON);
    expect(Object.keys(t.state()!.sessions).sort()).toEqual([MORNING, NOON]);
  });

  it('stays when saving fails again, with the reason', async () => {
    const t = await unsaved();
    t.workspace.writable = false;
    await t.model.saveAgain(t.key);
    expect(t.only()).toMatchObject({ error: 'read-only' });
    expect(t.model.asFile(t.key)!.fileName).toBe(TRANSCRIPT);
    expect(jobOf(t.model, MORNING)).toBeUndefined();
  });

  it('goes when a later run writes the transcript of the same recordings', async () => {
    const t = await unsaved();
    await start(t.model, MORNING);
    await settled(t.model, MORNING);
    expect(t.workspace.files.get(TRANSCRIPT)).toContain('Hello');
    expect(t.model.unsaved.size).toBe(0);
  });

  it('is not mixed up with other recordings of the same minute', async () => {
    const t = await unsaved();
    t.tree[FILE] = wav(FILE, 90);
    await t.model.scan();
    await start(t.model, MORNING);
    await settled(t.model, MORNING);
    expect(t.workspace.files.has(TRANSCRIPT)).toBe(true);
    expect(t.model.unsaved.has(t.key)).toBe(true);
  });

  it('needs no warning before closing once it was downloaded, and goes with the next scan', async () => {
    const t = await unsaved();
    expect(t.model.wouldLose).toBe(true);
    t.model.markDownloaded(t.key);
    expect(t.model.wouldLose).toBe(false);
    expect(t.model.unsaved.size).toBe(1);
    await t.model.scan();
    expect(t.model.unsaved.size).toBe(0);
  });
});

describe('finished parts of a recording', () => {
  // 2000 s in chunks of 840 s with 60 s overlap: chunks at 0, 780 and 1560 s.
  const long = () => ({ [FILE]: wav(FILE, 2000) });
  const quota = () =>
    Response.json({ error: { code: 429, message: 'quota', details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'RequestsPerDay' }] }] } }, { status: 429 });

  /** The daily quota ended the run after two of three parts. */
  async function interrupted(over: Partial<AppDeps> = {}) {
    const t = await setup(over, long());
    t.fetchFn.mockImplementationOnce(async () => answer()).mockImplementationOnce(async () => answer()).mockImplementationOnce(async () => quota());
    await start(t.model, MORNING);
    await settled(t.model, MORNING);
    expect(jobOf(t.model, MORNING)?.state).toBe('failed');
    t.fetchFn.mockClear();
    const kept = () => t.model.keptParts(t.model.recordings[0]!.key).finished;
    return { ...t, kept };
  }
  const again = async (t: Awaited<ReturnType<typeof setup>>) => {
    await start(t.model, MORNING);
    await settled(t.model, MORNING);
  };

  it('are kept after a late failure, reused by the next run and dropped once it wrote the transcript', async () => {
    const t = await interrupted();
    expect(t.kept()).toBe(2);
    await t.model.scan();
    expect(t.kept()).toBe(2);
    await again(t);
    expect(jobOf(t.model, MORNING)?.state).toBe('done');
    expect(t.fetchFn).toHaveBeenCalledTimes(1);
    expect(t.kept()).toBe(0);
  });

  it('are not used for a file with another modified time', async () => {
    const t = await interrupted();
    t.tree[FILE] = new File([t.tree[FILE] as File], FILE, { lastModified: 6000 });
    await t.model.scan();
    expect(t.kept()).toBe(0);
    await again(t);
    expect(t.fetchFn).toHaveBeenCalledTimes(3);
  });

  it('are kept after a cancel', async () => {
    let encodes = 0;
    const t = await setup(
      { encode: (_w, signal) => (++encodes === 2 ? new Promise((_, no) => signal!.addEventListener('abort', () => no(signal!.reason))) : Promise.resolve(new Uint8Array([1]))) },
      long(),
    );
    await start(t.model, MORNING);
    await vi.waitFor(() => expect(encodes).toBe(2));
    cancel(t.model, MORNING);
    await settled(t.model, MORNING);
    expect(jobOf(t.model, MORNING)?.state).toBe('cancelled');
    expect(t.model.keptParts(t.model.recordings[0]!.key).finished).toBe(1);
  });

  it('are kept when the encoder fails, and the queue goes on', async () => {
    let encodes = 0;
    const t = await setup(
      { encode: async () => { if (++encodes === 2) throw new Error('ffmpeg exited with 1'); return new Uint8Array([1]); } },
      { ...long(), 'audio_261227_120000_orig.wav': wav('audio_261227_120000_orig.wav') },
    );
    await start(t.model, MORNING);
    await start(t.model, NOON);
    await settled(t.model, NOON);
    expect(jobOf(t.model, MORNING)).toMatchObject({ state: 'failed', error: 'ffmpeg exited with 1' });
    expect(t.model.keptParts(t.model.recordings[1]!.key).finished).toBe(1);
    expect(jobOf(t.model, NOON)?.state).toBe('done');
    expect([...t.workspace.files.keys()]).toEqual([`${NOON}_transkript.md`]);
  });
});

describe('statuses that cannot be read', () => {
  it('lists the recordings as pending and names the state file, not the recordings folder', async () => {
    const store: StateStore = { read: () => Promise.reject(new Error('transcribe-state.json is not valid JSON')), write: async () => {} };
    const t = await setup({ openStore: () => store });
    expect(t.status()).toEqual({ [NOON]: 'pending', [MORNING]: 'pending' });
    expect(t.model.scanError).toBeUndefined();
    expect(t.model.statusErrors).toEqual([expect.stringMatching(/transcribe-state\.json/)]);
  });

  it('lists the recordings with the statuses it has when the transcripts folder is gone', async () => {
    const t = await setup();
    await start(t.model, MORNING);
    await settled(t.model, MORNING);
    t.workspace.gone = true;
    await t.model.scan();
    expect(t.status()).toEqual({ [NOON]: 'pending', [MORNING]: 'transcribed' });
    expect(t.model.scanError).toBeUndefined();
    expect(t.model.statusErrors).toEqual([expect.stringMatching(/transcripts folder/)]);
    t.workspace.gone = false;
    await t.model.scan();
    expect(t.model.statusErrors).toEqual([]);
  });

  it('leaves a written transcript done when the statuses cannot be read afterwards', async () => {
    const t = await setup({ encode: async () => ((t.workspace.gone = true), new Uint8Array([1])) });
    await start(t.model, MORNING);
    await vi.waitFor(() => expect(t.model.statusErrors).toHaveLength(1));
    expect(jobOf(t.model, MORNING)).toMatchObject({ state: 'done', fileName: TRANSCRIPT });
  });

  it('leaves a written transcript done when its status cannot be recorded, and says so', async () => {
    const store: StateStore = { read: async () => null, write: () => Promise.reject(new Error('disk full')) };
    const t = await setup({ openStore: () => store });
    await start(t.model, MORNING);
    await vi.waitFor(() => expect(t.model.statusErrors).toEqual([expect.stringMatching(/disk full/)]));
    expect(jobOf(t.model, MORNING)?.state).toBe('done');
    expect(t.model.unsaved.size).toBe(0);
    // The transcript itself still brings the status back.
    expect(t.status()[MORNING]).toBe('transcribed');
  });
});

describe('jobs of an earlier folder', () => {
  /** The morning is transcribed, so its next job waits for the answer whether to replace the section. */
  async function asked() {
    const t = await setup();
    await start(t.model, MORNING);
    await settled(t.model, MORNING);
    await vi.waitFor(() => expect(t.status()[MORNING]).toBe('transcribed'));
    await start(t.model, MORNING);
    expect(jobOf(t.model, MORNING)?.state).toBe('exists');
    return t;
  }

  it('are dropped with the transcripts folder, so the new one is checked before anything is replaced', async () => {
    const t = await asked();
    const other = new FakeDir({ [TRANSCRIPT]: 'other edits' });
    t.model.setWorkspace(other);
    expect(jobOf(t.model, MORNING)).toBeUndefined();
    await start(t.model, MORNING);
    // That folder's file of this name does not cover the recording, so it is no question of replacing it.
    expect(jobOf(t.model, MORNING)).toMatchObject({ state: 'exists', question: { kind: 'new' } });
    expect(other.files.get(TRANSCRIPT)).toBe('other edits');
  });

  it('are dropped with the mic folder, together with what was said about it', async () => {
    const t = await asked();
    t.tree['broken.wav'] = new File(['x'], 'broken.wav');
    await t.model.scan();
    expect(t.model.unreadable).toHaveLength(1);
    await start(t.model, MORNING);
    t.model.scanError = 'old';
    t.model.setMic(fakeMic({}));
    expect([t.model.jobs.size, t.model.unreadable, t.model.scanError]).toEqual([0, [], undefined]);
  });

  it('are dropped by a completed scan, while one that settled during the scan stays', async () => {
    const t = await asked();
    await t.model.scan();
    expect(t.model.jobs.size).toBe(0);
    const scan = t.model.scan();
    const click = start(t.model, MORNING);
    await Promise.all([scan, click]);
    expect(jobOf(t.model, MORNING)?.state).toBe('exists');
  });

  it('keep running through a scan and a folder change', async () => {
    let release = () => {};
    const t = await setup({ encode: () => new Promise((r) => (release = () => r(new Uint8Array([1])))) });
    await start(t.model, MORNING);
    await t.model.scan();
    t.model.setWorkspace(new FakeDir());
    expect(jobOf(t.model, MORNING)?.state).toBe('running');
    release();
    await settled(t.model, MORNING);
    // The folder chosen when the job started gets the transcript.
    expect(t.workspace.files.has(TRANSCRIPT)).toBe(true);
  });
});

it('asks about the folder that is chosen when the check ends, not the one before it', async () => {
  const t = await setup();
  await start(t.model, MORNING);
  await settled(t.model, MORNING);
  t.fetchFn.mockClear();
  const click = start(t.model, MORNING);
  t.model.setWorkspace(new FakeDir());
  await click;
  expect(jobOf(t.model, MORNING)).toMatchObject({ state: 'exists', question: { kind: 'new' } });
  expect(t.fetchFn).not.toHaveBeenCalled();
});

it('does not cancel while the transcript is being written', async () => {
  const t = await setup();
  let release = () => {};
  const open = t.workspace.getFileHandle.bind(t.workspace);
  t.workspace.getFileHandle = async (name, opts = {}) => {
    if (opts.create) await new Promise<void>((r) => (release = r));
    return open(name, opts);
  };
  await start(t.model, MORNING);
  await vi.waitFor(() => expect(jobOf(t.model, MORNING)?.progress).toEqual({ step: 'writing' }));
  expect(t.model.canCancel(t.model.jobOf(keyOf(t.model, MORNING))!.id)).toBe(false);
  cancel(t.model, MORNING);
  await vi.waitFor(() => (release(), expect(jobOf(t.model, MORNING)?.state).toBe('done')));
  expect(t.workspace.files.get(TRANSCRIPT)).toContain('Hello');
});

describe('clicks and events at an awkward moment', () => {
  /** A state store whose next read waits for `release`. */
  function slowStore() {
    let state: State | null = null;
    let hold = false;
    let release = () => {};
    const store: StateStore = {
      read: async () => {
        const seen = structuredClone(state);
        if (hold) await ((hold = false), new Promise<void>((r) => (release = r)));
        return seen;
      },
      write: async (s) => void (state = structuredClone(s)),
    };
    return { store, holdNext: () => void (hold = true), release: () => release(), held: () => vi.waitFor(() => expect(hold).toBe(false)) };
  }

  it('transcribes the recording that the clicked row shows, not the one a scan has just found', async () => {
    const slow = slowStore();
    const sizes: number[] = [];
    const t = await setup({ openStore: () => slow.store, encode: async (b) => (sizes.push(b.size), new Uint8Array([1])) });
    t.tree[FILE] = new File([wav(FILE, 200)], FILE, { lastModified: 6000 });
    slow.holdNext();
    const scan = t.model.scan();
    await slow.held();
    await start(t.model, MORNING);
    await settled(t.model, MORNING);
    slow.release();
    await scan;
    // 100 s at 10 Hz with 4 bytes each, and the header.
    expect(sizes).toEqual([4044]);
    // The new file is still to be transcribed, although a transcript lists its name.
    await expect(slow.store.read()).resolves.toMatchObject({ files: { [FILE]: { lastModifiedMs: 5000 } } });
  });

  it('shows the latest read of the statuses when an older one ends after it', async () => {
    const slow = slowStore();
    const t = await setup({ openStore: () => slow.store });
    slow.holdNext();
    const scan = t.model.scan();
    await slow.held();
    await start(t.model, MORNING);
    t.workspace.gone = true;
    await settled(t.model, MORNING);
    await vi.waitFor(() => expect(t.status()[MORNING]).toBe('transcribed'));
    slow.release();
    await scan;
    expect(t.status()[MORNING]).toBe('transcribed');
  });

  it('keeps the news of a job that ended a second time during a scan', async () => {
    const slow = slowStore();
    const t = await setup({ openStore: () => slow.store, isOnline: () => false });
    await start(t.model, MORNING);
    await settled(t.model, MORNING);
    slow.holdNext();
    const scan = t.model.scan();
    await slow.held();
    await start(t.model, MORNING);
    await settled(t.model, MORNING);
    slow.release();
    await scan;
    expect(jobOf(t.model, MORNING)).toMatchObject({ state: 'failed', error: expect.stringMatching(/offline/) });
  });

  it('says that the microphone is unreachable when its folder cannot be listed', async () => {
    const t = await setup();
    const gone = fakeMic({});
    gone.entries = async function* () { throw new DOMException('raw browser text', 'NotFoundError'); };
    t.model.setMic(gone);
    await t.model.scan();
    expect(t.model.scanError).toMatch(/microphone or its folder is no longer reachable/);
  });

  it('keeps saying that a status was not recorded when the next job ends well', async () => {
    let writes = 0;
    const store: StateStore = { read: async () => null, write: async () => { if (++writes === 1) throw new Error('disk full'); } };
    const t = await setup({ openStore: () => store });
    await start(t.model, MORNING);
    await start(t.model, NOON);
    await settled(t.model, NOON);
    await vi.waitFor(() => expect(t.model.busy).toBe(false));
    expect(t.model.statusErrors).toEqual([expect.stringMatching(/disk full/)]);
    await t.model.scan();
    expect(t.model.statusErrors).toEqual([]);
  });

  /** The morning's transcript is finished but not written. */
  async function withUnsaved(over: Partial<AppDeps> = {}) {
    const t = await setup(over);
    t.workspace.writable = false;
    await start(t.model, MORNING);
    await settled(t.model, MORNING);
    t.workspace.writable = true;
    return { ...t, key: [...t.model.unsaved.keys()][0]! };
  }

  it('drops an unsaved transcript once a longer recording with all its files is written', async () => {
    const t = await withUnsaved();
    const next = 'audio_261227_090142_orig.wav';
    t.tree[next] = wav(next);
    await t.model.scan();
    expect(t.model.unsaved.size).toBe(1);
    await start(t.model, MORNING);
    await settled(t.model, MORNING);
    expect(t.workspace.files.get(TRANSCRIPT)).toContain(next);
    expect(t.model.unsaved.size).toBe(0);
  });

  it('does not start a recording whose transcript is just being saved', async () => {
    const t = await withUnsaved();
    const idle = () => {};
    let release = idle;
    const open = t.workspace.getFileHandle.bind(t.workspace);
    t.workspace.getFileHandle = async (name, opts = {}) => {
      if (opts.create) await new Promise<void>((r) => (release = r));
      return open(name, opts);
    };
    const save = t.model.saveAgain(t.key);
    await start(t.model, MORNING);
    expect(jobOf(t.model, MORNING)).toBeUndefined();
    await vi.waitFor(() => expect(release).not.toBe(idle));
    release();
    await save;
    expect(t.status()[MORNING]).toBe('transcribed');
    expect(t.model.unsaved.size).toBe(0);
  });

  it('says that it cannot save a transcript whose recording is queued again', async () => {
    let release = () => {};
    let block = false;
    const t = await withUnsaved({ encode: async () => (block && (await new Promise<void>((r) => (release = r))), new Uint8Array([1])) });
    expect(t.model.canSave(t.key)).toBe(true);
    block = true;
    await start(t.model, NOON);
    await start(t.model, MORNING);
    expect(jobOf(t.model, MORNING)?.state).toBe('queued');
    expect(t.model.canSave(t.key)).toBe(false);
    await t.model.saveAgain(t.key);
    expect(t.workspace.files.size).toBe(0);
    cancel(t.model, MORNING);
    expect(t.model.canSave(t.key)).toBe(true);
    release();
  });
});

/** A transcript in the format before topic files. */
const earlier = (files: string[], body = 'Hello') => `---\ndate: 2026-12-27T09:00:00+01:00\nmodel: m\nsource_files:\n${files.map((f) => `  - ${f}\n`).join('')}---\n\n# Transcript 2026-12-27 09:00\n\n${body}\n`;
const NOON_FILE = 'audio_261227_120000_orig.wav';
const done = async (m: AppModel, id: string) => {
  await settled(m, id);
  await vi.waitFor(() => expect(m.busy).toBe(false));
};

describe('transcribing a recording again', () => {
  it('asks first, then replaces only its section and keeps the edits elsewhere', async () => {
    const t = await setup();
    const id = t.model.assign([keyOf(t.model, MORNING), keyOf(t.model, NOON)], { name: 'Kitchen' })!;
    await t.model.transcribe(id);
    await done(t.model, MORNING);
    const file = [...t.workspace.files.keys()][0]!;
    expect(file).toBe('2026-12-27_09-00_kitchen_transkript.md');
    const edited = t.workspace.files.get(file)!.replaceAll('R1-S1:', 'Anna:').replaceAll('R2-S1:', 'Ben:');
    t.workspace.files.set(file, edited);
    t.fetchFn.mockClear();
    await start(t.model, NOON);
    expect(jobOf(t.model, NOON)).toMatchObject({ state: 'exists', question: { kind: 'replaceSection', fileName: file } });
    expect(jobOf(t.model, MORNING)).toBeUndefined();
    expect(t.fetchFn).not.toHaveBeenCalled();
    await confirm(t.model, NOON);
    await done(t.model, NOON);
    expect(t.fetchFn).toHaveBeenCalledTimes(1);
    expect(t.workspace.files.get(file)).toBe(edited.replaceAll('Ben:', 'R2-S1:'));
    expect(t.workspace.files.size).toBe(1);
  });

  it('keeps the status of an earlier transcript and the file itself, and replaces that file after the question', async () => {
    const t = await setup();
    const old = earlier([FILE]);
    t.workspace.files.set('old_transkript.md', old);
    await t.model.scan();
    expect(t.model.recordings[1]).toMatchObject({ status: 'transcribed', outputFile: 'old_transkript.md' });
    await start(t.model, MORNING);
    expect(jobOf(t.model, MORNING)).toMatchObject({ state: 'exists', question: { kind: 'replaceFile', fileName: 'old_transkript.md' } });
    t.model.dismiss(t.model.jobOf(keyOf(t.model, MORNING))!.id);
    expect(jobOf(t.model, MORNING)).toBeUndefined();
    expect(t.workspace.files.get('old_transkript.md')).toBe(old);
    expect(t.fetchFn).not.toHaveBeenCalled();
    await start(t.model, MORNING);
    await confirm(t.model, MORNING);
    await done(t.model, MORNING);
    expect(t.workspace.files.get('old_transkript.md')).toContain('format: topic-1');
    expect(t.workspace.files.size).toBe(1);
  });

  it('goes into a new file when an earlier transcript also covers a recording that is not sent', async () => {
    const t = await setup();
    const old = earlier([FILE, 'deleted_orig.wav']);
    t.workspace.files.set('old_transkript.md', old);
    await t.model.scan();
    await start(t.model, MORNING);
    expect(jobOf(t.model, MORNING)).toMatchObject({ state: 'exists', question: { kind: 'new' } });
    await confirm(t.model, MORNING);
    await done(t.model, MORNING);
    expect(t.workspace.files.get('old_transkript.md')).toBe(old);
    expect(t.workspace.files.get(TRANSCRIPT)).toContain('Hello');
    expect(t.model.topics.filter((x) => x.kind === 'draft')).toEqual([]);
  });

  it.each([
    ['covers more than this recording', 'shared', (t: FakeDir) => t.files.set('old_transkript.md', earlier([FILE, 'deleted_orig.wav']))],
    ['is not in the folder', 'absent', (t: FakeDir) => t.files.delete('old_transkript.md')],
    ['no longer covers the recording', 'dropped', (t: FakeDir) => t.files.set('old_transkript.md', earlier(['x_orig.wav']))],
  ])('says why it needs a new file when the transcript %s', async (_label, whyNew, change) => {
    const t = await setup();
    t.workspace.files.set('old_transkript.md', earlier([FILE]));
    await t.model.scan();
    change(t.workspace);
    await start(t.model, MORNING);
    expect(jobOf(t.model, MORNING)).toMatchObject({ state: 'exists', fileName: 'old_transkript.md', question: { kind: 'new' }, whyNew });
  });

  it('does not overwrite an edit made in the section while it was transcribed again', async () => {
    let edit = () => {};
    const t = await setup({ encode: async () => (edit(), new Uint8Array([1])) });
    await start(t.model, MORNING);
    await done(t.model, MORNING);
    await start(t.model, MORNING);
    edit = () => void t.workspace.files.set(TRANSCRIPT, t.workspace.files.get(TRANSCRIPT)!.replaceAll('R1-S1:', 'Anna:'));
    await confirm(t.model, MORNING);
    await done(t.model, MORNING);
    expect(jobOf(t.model, MORNING)).toMatchObject({ state: 'failed', error: expect.stringMatching(/was changed/) });
    expect(t.workspace.files.get(TRANSCRIPT)).toContain('Anna:');
    await t.model.saveAgain([...t.model.unsaved.keys()][0]!, { asNew: true });
    expect(t.workspace.files.get(TRANSCRIPT)).toContain('Anna:');
    expect(t.workspace.files.get(`${MORNING}_2_transkript.md`)).toContain('R1-S1:');
  });

  it('sends nothing when the section was edited after the question, while the job waited', async () => {
    let hold: Promise<void> | undefined;
    const t = await setup({ encode: async () => (await hold, new Uint8Array([1])) });
    await start(t.model, MORNING);
    await done(t.model, MORNING);
    let release = () => {};
    hold = new Promise((r) => (release = r));
    await start(t.model, NOON);
    await start(t.model, MORNING);
    await confirm(t.model, MORNING);
    expect(jobOf(t.model, MORNING)?.state).toBe('queued');
    const edited = t.workspace.files.get(TRANSCRIPT)!.replaceAll('R1-S1:', 'Anna:');
    t.workspace.files.set(TRANSCRIPT, edited);
    t.fetchFn.mockClear();
    release();
    await done(t.model, MORNING);
    expect(jobOf(t.model, MORNING)).toMatchObject({ state: 'failed', error: expect.stringMatching(/was changed.*Nothing was sent/) });
    expect(t.workspace.files.get(TRANSCRIPT)).toBe(edited);
    expect(t.fetchFn).toHaveBeenCalledTimes(1);
  });

  it('ends the draft that an earlier failure left for the recording', async () => {
    let online = false;
    const t = await setup({ isOnline: () => online });
    await start(t.model, MORNING);
    await done(t.model, MORNING);
    online = true;
    t.workspace.files.set('old_transkript.md', earlier([FILE]));
    await t.model.scan();
    await start(t.model, MORNING);
    await confirm(t.model, MORNING);
    await done(t.model, MORNING);
    expect(t.model.topics.map((x) => x.kind)).toEqual(['transcript']);
  });

  it('replaces a whole topic only while all its recordings are on the microphone', async () => {
    const t = await setup();
    const id = t.model.assign([keyOf(t.model, MORNING), keyOf(t.model, NOON)], { name: 'Kitchen' })!;
    await t.model.transcribe(id);
    await done(t.model, MORNING);
    const file = '2026-12-27_09-00_kitchen_transkript.md';
    expect(t.model.topics).toEqual([expect.objectContaining({ kind: 'transcript', id: file, title: 'Kitchen', extendable: true, complete: true, recordings: [NOON, MORNING].map((x) => keyOf(t.model, x)) })]);
    t.workspace.files.set(file, t.workspace.files.get(file)!.replaceAll('R1-S1:', 'Anna:'));
    await t.model.transcribe(file);
    expect(t.model.jobs.get(file)).toMatchObject({ state: 'exists', question: { kind: 'replaceFile' } });
    await t.model.confirm(file);
    await done(t.model, MORNING);
    expect(t.workspace.files.get(file)).not.toContain('Anna:');
    expect(t.workspace.files.get(file)).toContain('# Kitchen');
    delete t.tree[NOON_FILE];
    await t.model.scan();
    expect(t.model.topics[0]).toMatchObject({ complete: false });
    await t.model.transcribe(file);
    expect(t.model.jobs.get(file)).toBeUndefined();
  });
});

describe('a transcript that the list does not know about yet', () => {
  it.each([
    ['arrived after the folder was read', async () => {}],
    ['belongs to a file that was copied, so that its modified time differs', async (t: Awaited<ReturnType<typeof setup>>) => {
      await start(t.model, MORNING);
      await done(t.model, MORNING);
      t.tree[FILE] = new File([t.tree[FILE] as File], FILE, { lastModified: 6000 });
      await t.model.scan();
      t.fetchFn.mockClear();
    }],
  ])('%s: asks before anything is sent, and leaves that file alone', async (_label, prepare) => {
    const t = await setup();
    await prepare(t);
    t.workspace.files.set('theirs_transkript.md', earlier([FILE]));
    const before = new Map(t.workspace.files);
    expect(t.status()[MORNING]).toBe('pending');
    await start(t.model, MORNING);
    expect(jobOf(t.model, MORNING)).toMatchObject({ state: 'exists', question: { kind: 'new' } });
    expect(t.fetchFn).not.toHaveBeenCalled();
    await confirm(t.model, MORNING);
    await done(t.model, MORNING);
    expect(t.fetchFn).toHaveBeenCalledTimes(1);
    for (const [name, text] of before) expect(t.workspace.files.get(name)).toBe(text);
    expect(t.workspace.files.size).toBe(before.size + 1);
  });

  it('names the transcript that cannot be read, and sends nothing', async () => {
    const t = await setup();
    t.workspace.files.set('locked_transkript.md', 'x');
    const open = t.workspace.getFileHandle.bind(t.workspace);
    t.workspace.getFileHandle = async (name, opts) => {
      if (name === 'locked_transkript.md') throw new DOMException('no access', 'NotAllowedError');
      return open(name, opts);
    };
    await start(t.model, MORNING);
    expect(jobOf(t.model, MORNING)).toMatchObject({ state: 'failed', error: expect.stringMatching(/locked_transkript\.md/) });
    expect(t.fetchFn).not.toHaveBeenCalled();
  });

  it('sends nothing when the transcripts folder cannot be read', async () => {
    const t = await setup();
    t.workspace.gone = true;
    await start(t.model, MORNING);
    await done(t.model, MORNING);
    expect(jobOf(t.model, MORNING)).toMatchObject({ state: 'failed', error: expect.stringMatching(/transcripts folder could not be read/) });
    expect(t.fetchFn).not.toHaveBeenCalled();
  });

  it('queues a recording once when its button is clicked twice', async () => {
    const t = await setup();
    await Promise.all([start(t.model, MORNING), start(t.model, MORNING)]);
    await done(t.model, MORNING);
    expect(t.fetchFn).toHaveBeenCalledTimes(1);
    expect(t.workspace.files.size).toBe(1);
  });
});

describe('drafts', () => {
  const both = (m: AppModel) => [keyOf(m, MORNING), keyOf(m, NOON)];
  const drafts = (m: AppModel) => m.topics.flatMap((x) => (x.kind === 'draft' ? [x] : []));

  it('survive a reload with their name and recordings', async () => {
    const n = dbs++;
    const t = await setup(databases(n));
    const id = t.model.assign(both(t.model), { name: 'Kitchen' })!;
    t.model.rename(id, 'New kitchen');
    await t.model.draftsStored;
    const again = await setup(databases(n));
    expect(drafts(again.model)).toEqual([expect.objectContaining({ id, missing: [], draft: expect.objectContaining({ name: 'New kitchen' }) })]);
    expect(again.model.recordings.map((r) => r.draft)).toEqual([id, id]);
  });

  it('are not overwritten when they cannot be read; new ones last until the tab is closed', async () => {
    const write = vi.fn<TopicStore['write']>(async () => {});
    const t = await setup({ topics: { ...databases().topics, read: () => Promise.reject(new Error('broken')), write } });
    expect(t.model.draftsError).toMatch(/broken.*until you close this tab/s);
    expect(t.status()).toEqual({ [NOON]: 'pending', [MORNING]: 'pending' });
    t.model.assign(both(t.model));
    await start(t.model, MORNING);
    await done(t.model, MORNING);
    expect(t.workspace.files.size).toBe(1);
    await t.model.scan();
    expect(write).not.toHaveBeenCalled();
    expect(t.model.draftsError).toMatch(/broken/);
  });

  it('say so when they cannot be stored, until they can', async () => {
    let full = true;
    const write = async (_: Draft[]) => {
      if (full) throw new Error('disk full');
    };
    const t = await setup({ topics: { ...databases().topics, write } });
    const id = t.model.assign(both(t.model))!;
    await t.model.draftsStored;
    expect(t.model.draftsError).toMatch(/disk full/);
    full = false;
    t.model.rename(id, 'x');
    await t.model.draftsStored;
    expect(t.model.draftsError).toBeUndefined();
  });

  it('are undone one change at a time, until a transcription starts', async () => {
    const t = await setup();
    const id = t.model.assign([keyOf(t.model, MORNING)])!;
    t.model.assign([keyOf(t.model, NOON)], { draft: id });
    t.model.undo();
    expect(drafts(t.model).map((d) => d.draft.recordings.length)).toEqual([1]);
    t.model.unassign([keyOf(t.model, MORNING)]);
    expect(drafts(t.model)).toEqual([]);
    t.model.undo();
    expect(t.model.canUndo).toBe(true);
    await start(t.model, NOON);
    expect(t.model.canUndo).toBe(false);
    await done(t.model, NOON);
    t.model.undo();
    expect(drafts(t.model).map((d) => d.id)).toEqual([id]);
  });

  it('are made from the selected recordings when these are transcribed, with the name', async () => {
    const t = await setup();
    await t.model.transcribeRecordings(both(t.model), 'Kitchen');
    await done(t.model, MORNING);
    expect([...t.workspace.files.keys()]).toEqual(['2026-12-27_09-00_kitchen_transkript.md']);
    expect(t.workspace.files.get('2026-12-27_09-00_kitchen_transkript.md')).toContain('## Recording 2');
  });

  it('are used again when exactly their recordings are transcribed, and left alone when one of them is', async () => {
    const t = await setup({ isOnline: () => false });
    const id = t.model.assign(both(t.model), { name: 'Kitchen' })!;
    await t.model.transcribeRecordings(both(t.model).reverse());
    await done(t.model, MORNING);
    expect(drafts(t.model).map((d) => [d.id, d.draft.name])).toEqual([[id, 'Kitchen']]);
    await start(t.model, NOON);
    await done(t.model, NOON);
    expect(drafts(t.model).map((d) => [d.draft.name, d.draft.recordings.map((r) => r.key)])).toEqual([['Kitchen', [keyOf(t.model, MORNING)]], ['', [keyOf(t.model, NOON)]]]);
  });

  it('are not made for several recordings without a key', async () => {
    const t = await setup({ apiKey: () => '' });
    await t.model.transcribeRecordings(both(t.model));
    expect(drafts(t.model)).toEqual([]);
    expect(jobOf(t.model, NOON)).toMatchObject({ state: 'failed', error: expect.stringMatching(/API key/) });
  });

  it('say whether they can start', async () => {
    let stop = (_: Error) => {};
    const t = await setup({ encode: () => new Promise((_, no) => (stop = no)) });
    const id = t.model.assign(both(t.model))!;
    expect([t.model.canStart(id), t.model.canStart('unknown')]).toEqual([true, false]);
    const gone = t.tree[NOON_FILE]!;
    delete t.tree[NOON_FILE];
    await t.model.scan();
    expect(t.model.canStart(id)).toBe(false);
    t.tree[NOON_FILE] = gone;
    await t.model.scan();
    await t.model.transcribe(id);
    expect(t.model.canStart(id)).toBe(false);
    stop(new Error('stopped'));
    await done(t.model, MORNING);
    expect(t.model.canStart(id)).toBe(true);
  });

  it('cannot be changed while they are queued or running', async () => {
    let release = () => {};
    const t = await setup({ encode: () => new Promise((r) => (release = () => r(new Uint8Array([1])))) });
    const id = t.model.assign([keyOf(t.model, MORNING)], { name: 'Kitchen' })!;
    await t.model.transcribe(id);
    expect(t.model.assign([keyOf(t.model, NOON)], { draft: id })).toBeUndefined();
    await start(t.model, NOON);
    expect([jobOf(t.model, MORNING)?.state, jobOf(t.model, NOON)?.state]).toEqual(['running', 'queued']);
    const before = drafts(t.model);
    t.model.rename(id, 'x');
    t.model.discard(id);
    t.model.unassign(both(t.model));
    expect(t.model.assign([keyOf(t.model, MORNING)])).toBeUndefined();
    t.model.undo();
    expect(drafts(t.model)).toEqual(before);
    release();
    await settled(t.model, MORNING);
    await vi.waitFor(() => expect(jobOf(t.model, NOON)?.state).toBe('running'));
    release();
    await done(t.model, NOON);
    expect([...t.workspace.files.keys()]).toEqual(['2026-12-27_09-00_kitchen_transkript.md', `${NOON}_transkript.md`]);
  });

  it('cannot start, and leave the other job alone, while one of their recordings is transcribed again', async () => {
    let encodes = 0;
    let stop = (_: Error) => {};
    const t = await setup({ encode: () => (++encodes === 1 ? Promise.resolve(new Uint8Array([1])) : new Promise((_, no) => (stop = no))) });
    await start(t.model, MORNING);
    await done(t.model, MORNING);
    const id = t.model.assign(both(t.model))!;
    delete t.tree[NOON_FILE];
    await t.model.scan();
    await start(t.model, MORNING);
    await confirm(t.model, MORNING);
    expect(jobOf(t.model, MORNING)?.state).toBe('running');
    await t.model.transcribe(id);
    expect(t.model.jobs.get(id)).toBeUndefined();
    expect(jobOf(t.model, MORNING)?.state).toBe('running');
    stop(new Error('stopped'));
  });

  it('ask again when they were changed after the question', async () => {
    const t = await setup();
    t.workspace.files.set('theirs_transkript.md', earlier([FILE]));
    const id = t.model.assign([keyOf(t.model, MORNING)])!;
    await t.model.transcribe(id);
    expect(t.model.jobs.get(id)).toMatchObject({ state: 'exists', recordings: [keyOf(t.model, MORNING)] });
    t.model.assign([keyOf(t.model, NOON)], { draft: id });
    await t.model.confirm(id);
    expect(t.model.jobs.get(id)).toMatchObject({ state: 'exists', recordings: both(t.model) });
    expect(t.fetchFn).not.toHaveBeenCalled();
    await t.model.confirm(id);
    await done(t.model, NOON);
    expect(t.workspace.files.get(TRANSCRIPT)).toContain('## Recording 2');
  });

  it('cannot start while a recording is not on the microphone, until it is removed', async () => {
    const n = dbs++;
    const t = await setup(databases(n));
    const id = t.model.assign(both(t.model))!;
    const missing = keyOf(t.model, NOON);
    const gone = t.tree[NOON_FILE]!;
    delete t.tree[NOON_FILE];
    await t.model.scan();
    expect(drafts(t.model)[0]!.missing.map((r) => r.key)).toEqual([missing]);
    await t.model.transcribe(id);
    expect(t.model.jobs.get(id)).toMatchObject({ state: 'failed', error: expect.stringMatching(/not on the microphone/) });
    expect(t.fetchFn).not.toHaveBeenCalled();
    t.tree[NOON_FILE] = gone;
    await t.model.scan();
    expect(drafts(t.model)[0]!.missing).toEqual([]);
    delete t.tree[NOON_FILE];
    await t.model.scan();
    t.model.unassign([missing]);
    await t.model.transcribe(id);
    await done(t.model, MORNING);
    expect(jobOf(t.model, MORNING)?.state).toBe('done');
  });

  it('keep running when a recording disappears from the list and the topic is started again', async () => {
    let release = () => {};
    const t = await setup({ encode: () => new Promise((r) => (release = () => r(new Uint8Array([1])))) });
    const id = t.model.assign([keyOf(t.model, MORNING)])!;
    await t.model.transcribe(id);
    delete t.tree[FILE];
    await t.model.scan();
    await t.model.transcribe(id);
    expect(t.model.jobs.get(id)?.state).toBe('running');
    release();
    await vi.waitFor(() => expect(t.model.jobs.get(id)?.state).toBe('done'));
  });

  it('give two files to two topics that start in the same minute', async () => {
    const [a, b] = ['audio_261227_090000_orig.wav', 'audio_261227_090030_orig.wav'];
    const t = await setup({}, { [a]: wav(a, 5), [b]: wav(b, 5) });
    const [late, early] = t.model.recordings.map((r) => r.key);
    await t.model.transcribeRecordings([early!]);
    await t.model.transcribeRecordings([late!]);
    await vi.waitFor(() => expect(t.workspace.files.size).toBe(2));
    expect([...t.workspace.files].map(([name, text]) => [name, /Source: (.*)/.exec(text)![1]])).toEqual([[TRANSCRIPT, a], [`${MORNING}_2_transkript.md`, b]]);
  });

  it('keep their finished parts for another tab, and write nothing before the last recording is done', async () => {
    const n = dbs++;
    const t = await setup(databases(n));
    const id = t.model.assign(both(t.model))!;
    t.fetchFn.mockImplementationOnce(async () => answer()).mockImplementationOnce(async () => Response.json({ error: { message: 'bad key' } }, { status: 400 }));
    await t.model.transcribe(id);
    await done(t.model, MORNING);
    expect(t.model.jobs.get(id)).toMatchObject({ state: 'failed' });
    expect(t.workspace.files.size).toBe(0);
    await t.model.draftsStored;
    const tab = await setup(databases(n));
    expect(tab.model.recordings.map((r) => tab.model.keptParts(r.key))).toEqual([{ finished: 0, untilClosed: false }, { finished: 1, untilClosed: false }]);
    await tab.model.transcribe(id);
    await done(tab.model, MORNING);
    expect(tab.fetchFn).toHaveBeenCalledTimes(1);
    expect(tab.workspace.files.get(TRANSCRIPT)).toMatch(/## Recording 1[^]*Hello[^]*## Recording 2[^]*Hello/);
    expect(tab.model.recordings.map((r) => [r.status, r.draft])).toEqual([['transcribed', undefined], ['transcribed', undefined]]);
    expect(drafts(tab.model)).toEqual([]);
  });
});

describe('the break that ends a suggested group', () => {
  it('is 60 minutes, and a chosen one is there after a reload', async () => {
    const n = dbs++;
    const t = await setup(databases(n));
    expect(t.model.breakMin).toBe(60);
    t.model.setBreakMin(120);
    await vi.waitFor(async () => expect(await databases(n).topics.readBreakMin()).toBe(120));
    const again = await setup(databases(n));
    expect(again.model.breakMin).toBe(120);
  });

  it('is 60 minutes when the stored one cannot be read, also beside drafts that cannot be read', async () => {
    const fail = () => Promise.reject(new Error('broken'));
    const t = await setup({ topics: { read: fail, write: fail, readBreakMin: fail, writeBreakMin: fail } });
    expect(t.model.breakMin).toBe(60);
    t.model.setBreakMin(30);
    expect(t.model.breakMin).toBe(30);
  });
});

it('gives the audio of a recording in the folder, and none of another', async () => {
  const t = await setup();
  expect(t.model.audioOf(keyOf(t.model, MORNING))!.files.map((f) => [f.name, f.blob.size, f.header.durationSec])).toEqual([[FILE, 4044, 100]]);
  expect(t.model.audioOf('unknown')).toBeUndefined();
});

describe('adding to a finished topic', () => {
  const TOPIC = 'kitchen_transkript.md';
  const text = () =>
    renderTopic({ name: 'Kitchen', model: 'm' }, [{ startedAtMs: new Date(2026, 11, 27, 9).getTime(), endedAtMs: new Date(2026, 11, 27, 9, 2).getTime(), files: [{ name: FILE }], words: [{ speaker: 'S1', startSec: 0, endSec: 1, text: 'First' }], links: [], warnings: [] }]);

  /** The morning is in a topic file, and the noon recording is in a draft that adds to it. */
  async function extending(over: Partial<AppDeps> = {}) {
    const t = await setup(over);
    t.workspace.files.set(TOPIC, text());
    await t.model.scan();
    const id = t.model.assign([keyOf(t.model, NOON)], { transcript: TOPIC })!;
    return { ...t, id };
  }

  it('appends the recording and keeps the edits', async () => {
    const t = await extending();
    const edited = text().replace('R1-S1:', 'Anna:');
    t.workspace.files.set(TOPIC, edited);
    await t.model.transcribe(t.id);
    await done(t.model, NOON);
    const lines = t.workspace.files.get(TOPIC)!.split('\n');
    expect(edited.split('\n').every((l) => lines.includes(l))).toBe(true);
    expect(t.workspace.files.get(TOPIC)).toMatch(/## Recording 2: 2026-12-27, 12:00[^]*R2-S1:\*\* Hello/);
    expect(t.status()).toEqual({ [NOON]: 'transcribed', [MORNING]: 'transcribed' });
    expect(t.workspace.files.size).toBe(1);
  });

  it('to a renamed file takes the status back from a recording whose section is deleted later', async () => {
    const t = await setup();
    await start(t.model, MORNING);
    await done(t.model, MORNING);
    t.workspace.files.set('renamed_transkript.md', t.workspace.files.get(TRANSCRIPT)!);
    t.workspace.files.delete(TRANSCRIPT);
    await t.model.scan();
    await t.model.transcribe(t.model.assign([keyOf(t.model, NOON)], { transcript: 'renamed_transkript.md' })!);
    await done(t.model, NOON);
    expect(t.model.recordings.map((r) => r.outputFile)).toEqual(['renamed_transkript.md', 'renamed_transkript.md']);
    t.workspace.files.set('renamed_transkript.md', t.workspace.files.get('renamed_transkript.md')!.replace(`Source: ${FILE}`, ''));
    await t.model.scan();
    expect(t.status()).toEqual({ [NOON]: 'transcribed', [MORNING]: 'pending' });
  });

  it('is not offered for an earlier transcript, nor for a recording the topic has', async () => {
    const t = await extending();
    t.workspace.files.set('old_transkript.md', earlier([NOON_FILE]));
    await t.model.scan();
    expect(t.model.assign([keyOf(t.model, MORNING)], { transcript: 'old_transkript.md' })).toBeUndefined();
    expect(t.model.assign([keyOf(t.model, MORNING)], { transcript: TOPIC })).toBeUndefined();
  });

  it('sends nothing when the file can no longer be extended', async () => {
    const t = await extending();
    t.workspace.files.set(TOPIC, `${text()}<<<<<<< HEAD\n`);
    await t.model.transcribe(t.id);
    await done(t.model, NOON);
    expect(t.model.jobs.get(t.id)).toMatchObject({ state: 'failed', error: expect.stringMatching(/kitchen_transkript\.md has unresolved Git conflicts.*Nothing was sent/) });
    expect(t.fetchFn).not.toHaveBeenCalled();
    expect(t.model.unsaved.size).toBe(0);
  });

  it('offers a new file when the file can no longer be extended at the moment of writing', async () => {
    const conflict = `${text()}<<<<<<< HEAD\n`;
    const t = await extending({ encode: async () => (t.workspace.files.set(TOPIC, conflict), new Uint8Array([1])) });
    await t.model.transcribe(t.id);
    await done(t.model, NOON);
    const [key, u] = [...t.model.unsaved][0]!;
    expect(u.transcript.target).toEqual({ kind: 'extend', fileName: TOPIC });
    expect(t.model.wouldLose).toBe(true);
    await t.model.saveAgain(key);
    expect(t.model.unsaved.get(key)!.error).toMatch(/Git conflicts/);
    expect(t.model.asFile(key)).toEqual({ fileName: `${NOON}_kitchen_transkript.md`, text: expect.stringContaining('# Kitchen\n') });
    const sent = t.fetchFn.mock.calls.length;
    await t.model.saveAgain(key, { asNew: true });
    expect(t.fetchFn).toHaveBeenCalledTimes(sent);
    expect(t.workspace.files.get(TOPIC)).toBe(conflict);
    expect(t.workspace.files.get(`${NOON}_kitchen_transkript.md`)).toContain('## Recording 1: 2026-12-27, 12:00');
    expect([t.model.unsaved.size, t.model.topics.filter((x) => x.kind === 'draft').length]).toEqual([0, 0]);
    expect(t.status()[NOON]).toBe('transcribed');
  });
});

describe('parts the browser does not store', () => {
  afterEach(() => vi.restoreAllMocks());

  it('last until the tab is closed, and the recording says so', async () => {
    const t = await setup({}, { [FILE]: wav(FILE, 2000) });
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
      throw new DOMException('no space left', 'QuotaExceededError');
    });
    t.fetchFn.mockImplementationOnce(async () => answer()).mockImplementationOnce(async () => Response.json({}, { status: 400 }));
    await start(t.model, MORNING);
    await done(t.model, MORNING);
    expect(t.model.keptParts(keyOf(t.model, MORNING))).toEqual({ finished: 1, untilClosed: true });
  });

  it('that cannot be read are named, since the next run pays for them again', async () => {
    const parts = new PartsStore(`parts-${dbs++}`, now);
    vi.spyOn(parts, 'load').mockRejectedValue(new Error('denied'));
    const t = await setup({ parts });
    expect(t.model.statusErrors).toEqual([expect.stringMatching(/finished parts.*denied/i)]);
    expect(t.status()).toEqual({ [NOON]: 'pending', [MORNING]: 'pending' });
  });
});

it('does not offer a recording as untranscribed between writing its transcript and reading the statuses anew', async () => {
  const t = await setup();
  const seen: unknown[] = [];
  t.model.addEventListener('change', () => {
    if (t.workspace.files.size && !t.model.busy) return;
    if (t.workspace.files.get(TRANSCRIPT)) seen.push([jobOf(t.model, MORNING)?.state, t.status()[MORNING]]);
  });
  await start(t.model, MORNING);
  await done(t.model, MORNING);
  expect(seen).not.toContainEqual(['done', 'pending']);
});

it('shows a topic without a gap while it goes from a draft to its file', async () => {
  const t = await setup();
  const id = t.model.assign([keyOf(t.model, MORNING), keyOf(t.model, NOON)])!;
  const seen = new Set<string>();
  t.model.addEventListener('change', () => seen.add(t.model.topics.map((x) => x.kind).join()));
  await t.model.transcribe(id);
  await done(t.model, MORNING);
  expect([...seen]).toEqual(['draft', 'transcript']);
});

describe('a file name that the microphone used again', () => {
  it('does not put the new recording into the transcript of the old one', async () => {
    const t = await setup();
    await start(t.model, MORNING);
    await done(t.model, MORNING);
    t.tree[FILE] = wav(FILE, 90);
    await t.model.scan();
    await start(t.model, MORNING);
    await vi.waitFor(() => expect(jobOf(t.model, MORNING)?.state).toBe('exists'));
    await confirm(t.model, MORNING);
    await vi.waitFor(() => expect(jobOf(t.model, MORNING)?.state).toBe('done'));
    const newer = t.model.recordings.find((r) => r.session.id === MORNING)!.outputFile!;
    expect([newer === TRANSCRIPT, t.workspace.files.has(TRANSCRIPT)]).toEqual([false, true]);
    expect(t.model.topics.map((x) => x.id)).toEqual([newer]);
  });

  it('does not offer to transcribe a topic again as a whole when one of its recordings is in a newer file', async () => {
    const t = await setup();
    await t.model.transcribeRecordings([keyOf(t.model, MORNING), keyOf(t.model, NOON)], 'Both');
    await done(t.model, MORNING);
    const old = t.model.topics[0]!;
    expect(old).toMatchObject({ complete: true });
    t.tree[FILE] = wav(FILE, 90);
    await t.model.scan();
    await start(t.model, MORNING);
    await vi.waitFor(() => expect(jobOf(t.model, MORNING)?.state).toBe('exists'));
    await confirm(t.model, MORNING);
    await vi.waitFor(() => expect(jobOf(t.model, MORNING)?.state).toBe('done'));
    expect(t.model.topics.find((x) => x.id === old.id)).toMatchObject({ recordings: [keyOf(t.model, NOON)], complete: false });
  });
});

it.each(['discard', 'unassign'] as const)('forgets the failure of a draft that is gone (%s)', async (how) => {
  const t = await setup({ encode: async () => Promise.reject(new Error('broken')) });
  const id = t.model.assign([keyOf(t.model, MORNING)])!;
  await t.model.transcribe(id);
  await vi.waitFor(() => expect(t.model.jobs.get(id)?.state).toBe('failed'));
  if (how === 'discard') t.model.discard(id);
  else t.model.unassign([keyOf(t.model, MORNING)]);
  expect(t.model.jobs.size).toBe(0);
});

describe('the gaps of a topic', () => {
  const TOPIC = 'gaps_transkript.md';
  const recording = (name: string, h: number, warnings: { atSec: number; text: string }[]) => ({ startedAtMs: new Date(2026, 11, 27, h).getTime(), endedAtMs: new Date(2026, 11, 27, h, 2).getTime(), files: [{ name }], words: [{ speaker: 'S1', startSec: 0, endSec: 1, text: 'First' }], links: [], warnings });
  const NOTE = { atSec: 10, text: 'no words for the next 70 s; the transcription may be incomplete.' };
  const text = () => renderTopic({ name: 'Gaps', model: 'm' }, [recording(FILE, 9, []), recording(NOON_FILE, 12, [NOTE])]);
  async function withGap(body = text()) {
    const t = await setup();
    t.workspace.files.set(TOPIC, body);
    await t.model.scan();
    const gaps = () => t.model.topics.flatMap((x) => (x.kind === 'transcript' ? x.gaps : []));
    return { ...t, gaps };
  }

  it('name the recording, the place, the length and the reason', async () => {
    const t = await withGap();
    expect(t.gaps()).toEqual([{ recording: keyOf(t.model, NOON), files: [NOON_FILE], atSec: 10, lengthSec: 70, reason: expect.stringContaining('can be silence') }]);
    expect(t.status()).toEqual({ [NOON]: 'notes', [MORNING]: 'transcribed' });
  });

  it('end when the user deletes the line, while the record keeps its warning for the cleanup', async () => {
    const t = await setup();
    await start(t.model, NOON);
    await done(t.model, NOON);
    const name = `${NOON}_transkript.md`;
    const message = () => t.state()!.files[NOON_FILE]!.errorMessage;
    t.workspace.files.set(name, `${t.workspace.files.get(name)}\n> Note [00:00:10]: no words for the next 70 s\n`);
    // As a run that found the gap records it.
    t.state()!.files[NOON_FILE]!.errorMessage ??= 'missing words';
    await t.model.scan();
    expect(t.status()[NOON]).toBe('notes');
    t.workspace.files.set(name, t.workspace.files.get(name)!.replace(/^> Note .*$/gm, ''));
    await t.model.scan();
    expect(t.status()[NOON]).toBe('transcribed');
    expect(message()).toBeTruthy();
  });

  it('cannot be played when the recording is not in the folder, or a new one has its file name', async () => {
    const t = await withGap();
    const kept = t.tree[NOON_FILE]!;
    delete t.tree[NOON_FILE];
    await t.model.scan();
    expect(t.gaps()).toMatchObject([{ files: [NOON_FILE], atSec: 10 }]);
    expect(t.gaps()[0]!.recording).toBeUndefined();
    t.tree[NOON_FILE] = kept;
    await t.model.scan();
    expect(t.gaps()[0]!.recording).toBe(keyOf(t.model, NOON));
    t.workspace.files.set('newer_transkript.md', renderTopic({ name: '', model: 'm' }, [recording(NOON_FILE, 12, [])]));
    await t.model.scan();
    expect(t.model.recordings.find((r) => r.session.id === NOON)!.outputFile).toBe('newer_transkript.md');
    expect(t.gaps()).toHaveLength(1);
    expect(t.gaps()[0]!.recording).toBeUndefined();
  });

  it('cannot be played when the note is about two recordings', async () => {
    const t = await withGap(text().replace('| Recording |', '> Note [00:00:00]: mine\n\n| Recording |'));
    expect(t.gaps().map((g) => [g.files.length, g.recording === undefined])).toEqual([[2, true], [1, false]]);
  });
});

describe('transcripts without a recording', () => {
  const doc = (file: string, title = 'Kitchen') => `---\ntitle: "${title}"\nmodel: m\nsource_files:\n  - ${file}\n---\nHello`;
  const OLD = '2026-11-02_08-00_transkript.md';
  const others = (m: AppModel) => m.otherTranscripts.map((t) => t.fileName);

  it('are listed beside the topics, the newest first, until their recording is back', async () => {
    const t = await setup();
    const back = 'audio_261102_080000_orig.wav';
    t.workspace.files.set('2026-10-01_08-00_transkript.md', doc('audio_261001_080000_orig.wav', 'Older'));
    t.workspace.files.set(OLD, doc(back));
    t.workspace.files.set(TRANSCRIPT, doc(FILE));
    await t.model.scan();
    expect(t.model.otherTranscripts).toEqual([{ fileName: OLD, title: 'Kitchen' }, { fileName: '2026-10-01_08-00_transkript.md', title: 'Older' }]);
    expect(t.model.topics).toMatchObject([{ id: TRANSCRIPT }]);
    t.tree[back] = wav(back);
    await t.model.scan();
    expect(others(t.model)).toEqual(['2026-10-01_08-00_transkript.md']);
  });

  /** The app without a recordings folder. */
  function alone(workspace: FakeDir) {
    const model = new AppModel({ encode: async () => new Uint8Array(), fetch: async () => answer(), apiKey: () => '', isOnline: () => true, now, ...databases(), openStore: () => ({ read: async () => null, write: async () => {} }) });
    model.setWorkspace(workspace);
    return model;
  }

  it('are all transcripts while no microphone is chosen, and leave the list when it shows their recording', async () => {
    const model = alone(new FakeDir({ [TRANSCRIPT]: doc(FILE), [OLD]: doc('gone.wav'), 'notes.md': 'mine' }));
    await model.scan();
    expect(others(model)).toEqual([TRANSCRIPT, OLD]);
    expect([model.scanned, model.statusErrors]).toEqual([false, []]);
    model.setMic(fakeMic({ [FILE]: wav(FILE) }));
    await model.scan();
    expect(others(model)).toEqual([OLD]);
  });

  it('are all transcripts when the chosen microphone cannot be read', async () => {
    const t = await setup();
    t.workspace.files.set(TRANSCRIPT, doc(FILE));
    const gone = fakeMic({});
    gone.entries = () => {
      throw new DOMException('gone', 'NotFoundError');
    };
    t.model.setMic(gone);
    await t.model.scan();
    expect(t.model.scanError).toMatch(/no longer reachable/);
    expect(others(t.model)).toEqual([TRANSCRIPT]);
  });

  it('are those of the folder chosen last, and an error names a folder that cannot be read', async () => {
    const first = new FakeDir({ [OLD]: doc('gone.wav') });
    const model = alone(first);
    const slow = model.scan();
    model.setWorkspace(new FakeDir({ [TRANSCRIPT]: doc(FILE) }));
    await Promise.all([slow, model.scan()]);
    expect(others(model)).toEqual([TRANSCRIPT]);
    first.gone = true;
    model.setWorkspace(first);
    await model.scan();
    expect(others(model)).toEqual([]);
    expect(model.statusErrors).toEqual([expect.stringMatching(/transcripts folder could not be read/)]);
    model.setWorkspace(new FakeDir());
    await model.scan();
    expect(model.statusErrors).toEqual([]);
  });

  /** A folder that is listed only when `release` is called. */
  function slowFolder(files: Record<string, string>) {
    const dir = new FakeDir(files);
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    const { keys } = dir;
    dir.keys = async function* () {
      await held;
      yield* keys.call(dir);
    };
    return { dir, release };
  }
  const unplug = (m: AppModel) =>
    vi.spyOn(m.mic!, 'entries').mockImplementation(() => {
      throw new DOMException('gone', 'NotFoundError');
    });

  it('are not those of an earlier folder whose list arrives late', async () => {
    const { dir, release } = slowFolder({ [OLD]: doc('gone.wav') });
    const model = alone(dir);
    const late = model.scan();
    model.setWorkspace(new FakeDir({ [TRANSCRIPT]: doc(FILE) }));
    await model.scan();
    release();
    await late;
    expect(others(model)).toEqual([TRANSCRIPT]);
  });

  it('are not those of an earlier folder that a saved transcript is still reading, with the microphone gone', async () => {
    const t = await setup();
    t.workspace.writable = false;
    await start(t.model, MORNING);
    await settled(t.model, MORNING);
    t.workspace.writable = true;
    const { dir, release } = slowFolder({});
    t.workspace.keys = dir.keys;
    const saved = t.model.saveAgain([...t.model.unsaved.keys()][0]!);
    await vi.waitFor(() => expect(t.workspace.files.size).toBe(1));
    unplug(t.model);
    t.model.setWorkspace(new FakeDir({ [OLD]: doc('gone.wav') }));
    await t.model.scan();
    release();
    await saved;
    expect(others(t.model)).toEqual([OLD]);
  });

  it('do not appear without the microphone when it was chosen during their reading', async () => {
    const { dir, release } = slowFolder({ [TRANSCRIPT]: doc(FILE) });
    const model = alone(dir);
    const late = model.scan();
    model.setMic(fakeMic({ [FILE]: wav(FILE) }));
    release();
    await late;
    expect(others(model)).toEqual([]);
  });

  it('go at once with their folder, and when another microphone is chosen', async () => {
    const model = alone(new FakeDir({ [OLD]: doc('gone.wav') }));
    await model.scan();
    model.setMic(fakeMic({}));
    expect(others(model)).toEqual([]);
    await model.scan();
    expect(others(model)).toEqual([OLD]);
    model.setWorkspace(new FakeDir());
    expect(others(model)).toEqual([]);
  });

  it('follow a folder that is chosen after the microphone was unplugged, and so do the topics', async () => {
    const t = await setup();
    t.workspace.files.set(TRANSCRIPT, doc(FILE));
    await t.model.scan();
    unplug(t.model);
    t.model.setWorkspace(new FakeDir({ [OLD]: doc('gone.wav'), 'new_transkript.md': doc('audio_261227_120000_orig.wav') }));
    await t.model.scan();
    expect(t.model.topics).toMatchObject([{ id: 'new_transkript.md' }]);
    expect(others(t.model)).toEqual([OLD]);
    expect(t.status()).toEqual({ [MORNING]: 'pending', [NOON]: 'transcribed' });
  });

  it('do not include the empty file that a failed write leaves behind', async () => {
    const model = alone(new FakeDir({ [TRANSCRIPT]: '', [OLD]: doc('gone.wav') }));
    await model.scan();
    expect(others(model)).toEqual([OLD]);
  });

  it('are what the buttons of a topic wait for after another folder was chosen', async () => {
    const t = await setup();
    t.workspace.files.set(TRANSCRIPT, doc(FILE));
    await t.model.scan();
    expect(t.model.hasTranscript(TRANSCRIPT)).toBe(true);
    // The same name, but another conversation.
    t.model.setWorkspace(new FakeDir({ [TRANSCRIPT]: doc('gone.wav') }));
    expect(t.model.topics).toMatchObject([{ id: TRANSCRIPT }]);
    expect(t.model.hasTranscript(TRANSCRIPT)).toBe(false);
    await t.model.scan();
    expect(t.model.hasTranscript(TRANSCRIPT)).toBe(true);
    expect(others(t.model)).toEqual([TRANSCRIPT]);
  });

  it('can be gone while an unplugged microphone hides its record, and the recording still counts as transcribed', async () => {
    let state: State | null = null;
    let isGone = false;
    const openStore = (): StateStore => ({
      read: async () => {
        if (isGone) throw new DOMException('gone', 'NotReadableError');
        return structuredClone(state);
      },
      write: async (s) => void (state = structuredClone(s)),
    });
    const t = await setup({ openStore });
    await start(t.model, MORNING);
    await settled(t.model, MORNING);
    t.workspace.files.clear();
    await t.model.scan();
    expect(t.status()[MORNING]).toBe('transcribed');
    isGone = true;
    unplug(t.model);
    await t.model.scan();
    expect(t.status()[MORNING]).toBe('transcribed');
    // Another microphone does not inherit it.
    t.model.setMic(fakeMic({ 'audio_261227_090000_orig.wav': wav('audio_261227_090000_orig.wav') }));
    await t.model.scan();
    expect(t.status()[MORNING]).toBe('pending');
  });

  it('include that of a job that ends while the microphone cannot be read, which still marks its recording', async () => {
    const t = await setup();
    await start(t.model, MORNING);
    await settled(t.model, MORNING);
    await start(t.model, NOON);
    vi.spyOn(t.model.mic!, 'entries').mockImplementation(() => {
      throw new DOMException('gone', 'NotFoundError');
    });
    await t.model.scan();
    await settled(t.model, NOON);
    expect(t.status()).toEqual({ [MORNING]: 'transcribed', [NOON]: 'transcribed' });
    expect(others(t.model)).toEqual([]);
  });
});
