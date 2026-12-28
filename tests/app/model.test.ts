import { describe, expect, it, vi } from 'vitest';
import { AppModel, partsKey, recordingsKey, SETTINGS, type AppDeps } from '../../src/app/model';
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
    now: () => new Date('2026-12-28T10:00:00Z'),
    openStore: () => store,
    sleep: async () => {},
    ...over,
  });
  const workspace = new FakeDir();
  model.setMic(fakeMic(tree));
  model.setWorkspace(workspace);
  await model.scan();
  const status = () => Object.fromEntries(model.sessions.map((s) => [s.session.id, s.status]));
  return { model, workspace, fetchFn, tree, status, state: () => state };
}

const settled = (m: AppModel, id: string) => vi.waitFor(() => expect(['queued', 'running']).not.toContain(m.jobs.get(id)?.state));

describe('AppModel', () => {
  it('lists sessions newest first and transcribes one into the target folder', async () => {
    const t = await setup();
    expect(t.model.sessions.map((s) => s.session.id)).toEqual([NOON, MORNING]);
    await t.model.transcribe(MORNING);
    await settled(t.model, MORNING);
    expect(t.model.jobs.get(MORNING)).toMatchObject({ state: 'done', fileName: `${MORNING}_transkript.md` });
    expect(t.workspace.files.get(`${MORNING}_transkript.md`)).toContain('Hello');
    expect(t.status()).toEqual({ [NOON]: 'pending', [MORNING]: 'transcribed' });
  });

  it('shows a new recording under a reused file name as pending', async () => {
    const t = await setup();
    await t.model.transcribe(MORNING);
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

  it('runs queued sessions one after another', async () => {
    let release = () => {};
    const t = await setup({ encode: () => new Promise((r) => (release = () => r(new Uint8Array([1])))) });
    await t.model.transcribe(MORNING);
    await t.model.transcribe(NOON);
    expect([t.model.jobs.get(MORNING)?.state, t.model.jobs.get(NOON)?.state]).toEqual(['running', 'queued']);
    release();
    await settled(t.model, MORNING);
    await vi.waitFor(() => expect(t.model.jobs.get(NOON)?.state).toBe('running'));
    release();
    await settled(t.model, NOON);
    expect(t.workspace.files.size).toBe(2);
  });

  it('cancels a running and a queued session, writing nothing', async () => {
    const encode: AppDeps['encode'] = (_wav, signal) => new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)));
    const t = await setup({ encode });
    await t.model.transcribe(MORNING);
    await t.model.transcribe(NOON);
    t.model.cancel(NOON);
    t.model.cancel(MORNING);
    await settled(t.model, MORNING);
    expect([t.model.jobs.get(MORNING)?.state, t.model.jobs.get(NOON)?.state]).toEqual(['cancelled', 'cancelled']);
    expect(t.workspace.files.size).toBe(0);
    expect(t.state()).toBeNull();
    expect(t.fetchFn).not.toHaveBeenCalled();
  });

  it('asks before replacing a transcript, without sending a request, and replaces it when told to', async () => {
    const t = await setup();
    t.workspace.files.set(`${MORNING}_transkript.md`, 'my edits');
    await t.model.transcribe(MORNING);
    expect(t.model.jobs.get(MORNING)?.state).toBe('exists');
    expect(t.fetchFn).not.toHaveBeenCalled();
    await t.model.transcribe(MORNING, { overwrite: true });
    await settled(t.model, MORNING);
    expect(t.workspace.files.get(`${MORNING}_transkript.md`)).toContain('Hello');
  });

  it.each([
    { name: 'offline', over: { isOnline: () => false }, error: /offline/i },
    { name: 'without a key', over: { apiKey: () => '' }, error: /API key/ },
  ])('fails at once $name, before any request', async ({ over, error }) => {
    const t = await setup(over);
    await t.model.transcribe(MORNING);
    await settled(t.model, MORNING);
    expect(t.model.jobs.get(MORNING)).toMatchObject({ state: 'failed', error: expect.stringMatching(error) });
    expect(t.fetchFn).not.toHaveBeenCalled();
  });

  it('shows the reason and the wait of a retry, then that the attempt runs, until the request is answered', async () => {
    const seen: unknown[] = [];
    const look = () => void seen.push(t.model.jobs.get(MORNING)?.retry);
    const t = await setup({ sleep: async () => look() });
    t.fetchFn.mockResolvedValueOnce(Response.json({}, { status: 503 })).mockImplementationOnce(async () => (look(), answer()));
    await t.model.transcribe(MORNING);
    await settled(t.model, MORNING);
    expect(seen).toEqual([
      expect.objectContaining({ attempt: 2, of: 20, status: 503, running: false }),
      expect.objectContaining({ attempt: 2, of: 20, running: true }),
    ]);
    expect(t.model.jobs.get(MORNING)?.retry).toBeUndefined();
  });
});

const FILE = 'audio_261227_090000_orig.wav';
const TRANSCRIPT = `${MORNING}_transkript.md`;

describe('a finished transcript that could not be saved', () => {
  /** The morning's transcript is finished, and the target folder refused it. */
  async function unsaved(over: Partial<AppDeps> = {}) {
    const t = await setup(over);
    t.workspace.writable = false;
    await t.model.transcribe(MORNING);
    await settled(t.model, MORNING);
    t.workspace.writable = true;
    const only = () => [...t.model.unsaved.values()][0];
    const key = [...t.model.unsaved.keys()][0]!;
    return { ...t, only, key };
  }

  it('is kept with its text, and the state records nothing', async () => {
    const t = await unsaved();
    expect(t.model.jobs.get(MORNING)).toMatchObject({ state: 'failed', error: 'read-only' });
    expect(t.only()!.transcript).toMatchObject({ fileName: TRANSCRIPT, text: expect.stringContaining('Hello') });
    expect(t.state()).toBeNull();
  });

  it('survives another run that fails or is cancelled, a rescan that drops its session, and other folders', async () => {
    let encode: AppDeps['encode'] = async () => new Uint8Array([1]);
    const t = await unsaved({ encode: (w, s) => encode(w, s) });
    const text = t.only()!.transcript.text;
    t.workspace.writable = false;
    await t.model.transcribe(MORNING);
    await settled(t.model, MORNING);
    expect(t.only()?.transcript.text).toBe(text);
    encode = () => Promise.reject(new Error('broken'));
    await t.model.transcribe(NOON);
    await settled(t.model, NOON);
    delete t.tree[FILE];
    await t.model.scan();
    expect(t.status()).toEqual({ [NOON]: 'pending' });
    expect(t.only()?.transcript.text).toBe(text);
    t.model.setWorkspace(new FakeDir());
    t.model.setMic(fakeMic({}));
    await t.model.scan();
    expect(t.only()?.transcript.text).toBe(text);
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
    expect(t.model.jobs.has(MORNING)).toBe(false);
  });

  it('asks before it replaces an existing file', async () => {
    const t = await unsaved();
    t.workspace.files.set(TRANSCRIPT, 'my edits');
    await t.model.saveAgain(t.key);
    expect(t.workspace.files.get(TRANSCRIPT)).toBe('my edits');
    expect(t.only()).toMatchObject({ exists: true });
    // The question was about this folder; another one is checked anew.
    t.model.setWorkspace(t.workspace);
    expect(t.only()).toMatchObject({ exists: false });
    await t.model.saveAgain(t.key, { overwrite: true });
    expect(t.workspace.files.get(TRANSCRIPT)).toContain('Hello');
    expect(t.model.unsaved.size).toBe(0);
  });

  it('forgets what saving found when another folder was chosen meanwhile', async () => {
    const t = await unsaved();
    t.workspace.files.set(TRANSCRIPT, 'my edits');
    const other = new FakeDir({ [TRANSCRIPT]: 'other edits' });
    const save = t.model.saveAgain(t.key);
    t.model.setWorkspace(other);
    t.model.markDownloaded(t.key);
    await save;
    expect(t.only()).toMatchObject({ exists: false, downloaded: true });
    await t.model.saveAgain(t.key);
    expect(other.files.get(TRANSCRIPT)).toBe('other edits');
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
    await t.model.transcribe(NOON);
    await vi.waitFor(() => expect(t.model.jobs.get(NOON)?.progress).toEqual({ step: 'writing' }));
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
    expect(t.only()).toMatchObject({ error: 'read-only', transcript: { fileName: TRANSCRIPT } });
    expect(t.model.jobs.has(MORNING)).toBe(false);
  });

  it('goes when a later run writes the transcript of the same recordings', async () => {
    const t = await unsaved();
    await t.model.transcribe(MORNING);
    await settled(t.model, MORNING);
    expect(t.workspace.files.get(TRANSCRIPT)).toContain('Hello');
    expect(t.model.unsaved.size).toBe(0);
  });

  it('is not mixed up with other recordings of the same minute', async () => {
    const t = await unsaved();
    t.tree[FILE] = wav(FILE, 90);
    await t.model.scan();
    await t.model.transcribe(MORNING);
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

describe('finished parts of a session', () => {
  // 2000 s in chunks of 840 s with 60 s overlap: chunks at 0, 780 and 1560 s.
  const long = () => ({ [FILE]: wav(FILE, 2000) });
  const quota = () =>
    Response.json({ error: { code: 429, message: 'quota', details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'RequestsPerDay' }] }] } }, { status: 429 });

  /** The daily quota ended the run after two of three parts. */
  async function interrupted(over: Partial<AppDeps> = {}) {
    const t = await setup(over, long());
    t.fetchFn.mockImplementationOnce(async () => answer()).mockImplementationOnce(async () => answer()).mockImplementationOnce(async () => quota());
    await t.model.transcribe(MORNING);
    await settled(t.model, MORNING);
    expect(t.model.jobs.get(MORNING)?.state).toBe('failed');
    t.fetchFn.mockClear();
    const kept = () => t.model.keptParts(t.model.sessions[0]!.session);
    return { ...t, kept };
  }
  const again = async (t: Awaited<ReturnType<typeof setup>>) => {
    await t.model.transcribe(MORNING);
    await settled(t.model, MORNING);
  };

  it('are kept after a late failure, reused by the next run and dropped once it wrote the transcript', async () => {
    const t = await interrupted();
    expect(t.kept()).toBe(2);
    await t.model.scan();
    expect(t.kept()).toBe(2);
    await again(t);
    expect(t.model.jobs.get(MORNING)?.state).toBe('done');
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

  it('belong to the recordings and settings they were made with', async () => {
    const t = await setup();
    const [noon, morning] = t.model.sessions.map((s) => recordingsKey(s.session)) as [string, string];
    expect(recordingsKey(structuredClone(t.model.sessions[0]!.session))).toBe(noon);
    expect(morning).not.toBe(noon);
    expect(partsKey(noon, { ...SETTINGS })).toBe(partsKey(noon, SETTINGS));
    expect(partsKey(noon, { ...SETTINGS, chunkOverlapSec: 30 })).not.toBe(partsKey(noon, SETTINGS));
  });

  it('are kept after a cancel', async () => {
    let encodes = 0;
    const t = await setup(
      { encode: (_w, signal) => (++encodes === 2 ? new Promise((_, no) => signal!.addEventListener('abort', () => no(signal!.reason))) : Promise.resolve(new Uint8Array([1]))) },
      long(),
    );
    await t.model.transcribe(MORNING);
    await vi.waitFor(() => expect(encodes).toBe(2));
    t.model.cancel(MORNING);
    await settled(t.model, MORNING);
    expect(t.model.jobs.get(MORNING)?.state).toBe('cancelled');
    expect(t.model.keptParts(t.model.sessions[0]!.session)).toBe(1);
  });

  it('are kept when the encoder fails, and the queue goes on', async () => {
    let encodes = 0;
    const t = await setup(
      { encode: async () => { if (++encodes === 2) throw new Error('ffmpeg exited with 1'); return new Uint8Array([1]); } },
      { ...long(), 'audio_261227_120000_orig.wav': wav('audio_261227_120000_orig.wav') },
    );
    await t.model.transcribe(MORNING);
    await t.model.transcribe(NOON);
    await settled(t.model, NOON);
    expect(t.model.jobs.get(MORNING)).toMatchObject({ state: 'failed', error: 'ffmpeg exited with 1' });
    expect(t.model.keptParts(t.model.sessions[1]!.session)).toBe(1);
    expect(t.model.jobs.get(NOON)?.state).toBe('done');
    expect([...t.workspace.files.keys()]).toEqual([`${NOON}_transkript.md`]);
  });
});

describe('statuses that cannot be read', () => {
  it('lists the sessions as pending and names the state file, not the recordings folder', async () => {
    const store: StateStore = { read: () => Promise.reject(new Error('transcribe-state.json is not valid JSON')), write: async () => {} };
    const t = await setup({ openStore: () => store });
    expect(t.status()).toEqual({ [NOON]: 'pending', [MORNING]: 'pending' });
    expect(t.model.scanError).toBeUndefined();
    expect(t.model.statusErrors).toEqual([expect.stringMatching(/transcribe-state\.json/)]);
  });

  it('lists the sessions with the statuses it has when the transcripts folder is gone', async () => {
    const t = await setup();
    await t.model.transcribe(MORNING);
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
    await t.model.transcribe(MORNING);
    await vi.waitFor(() => expect(t.model.statusErrors).toHaveLength(1));
    expect(t.model.jobs.get(MORNING)).toMatchObject({ state: 'done', fileName: TRANSCRIPT });
  });

  it('leaves a written transcript done when its status cannot be recorded, and says so', async () => {
    const store: StateStore = { read: async () => null, write: () => Promise.reject(new Error('disk full')) };
    const t = await setup({ openStore: () => store });
    await t.model.transcribe(MORNING);
    await vi.waitFor(() => expect(t.model.statusErrors).toEqual([expect.stringMatching(/disk full/)]));
    expect(t.model.jobs.get(MORNING)?.state).toBe('done');
    expect(t.model.unsaved.size).toBe(0);
    // The transcript itself still brings the status back.
    expect(t.status()[MORNING]).toBe('transcribed');
  });
});

describe('jobs of an earlier folder', () => {
  /** The morning's transcript exists, so its job waits for the answer whether to replace it. */
  async function asked() {
    const t = await setup();
    t.workspace.files.set(TRANSCRIPT, 'my edits');
    await t.model.transcribe(MORNING);
    expect(t.model.jobs.get(MORNING)?.state).toBe('exists');
    return t;
  }

  it('are dropped with the transcripts folder, so the new one is checked before anything is replaced', async () => {
    const t = await asked();
    const other = new FakeDir({ [TRANSCRIPT]: 'other edits' });
    t.model.setWorkspace(other);
    expect(t.model.jobs.has(MORNING)).toBe(false);
    await t.model.transcribe(MORNING);
    expect(t.model.jobs.get(MORNING)?.state).toBe('exists');
    expect(other.files.get(TRANSCRIPT)).toBe('other edits');
  });

  it('are dropped with the mic folder, together with what was said about it', async () => {
    const t = await asked();
    t.tree['broken.wav'] = new File(['x'], 'broken.wav');
    await t.model.scan();
    expect(t.model.unreadable).toHaveLength(1);
    await t.model.transcribe(MORNING);
    t.model.scanError = 'old';
    t.model.setMic(fakeMic({}));
    expect([t.model.jobs.size, t.model.unreadable, t.model.scanError]).toEqual([0, [], undefined]);
  });

  it('are dropped by a completed scan, while one that settled during the scan stays', async () => {
    const t = await asked();
    await t.model.scan();
    expect(t.model.jobs.size).toBe(0);
    const scan = t.model.scan();
    const click = t.model.transcribe(MORNING);
    await Promise.all([scan, click]);
    expect(t.model.jobs.get(MORNING)?.state).toBe('exists');
  });

  it('keep running through a scan and a folder change', async () => {
    let release = () => {};
    const t = await setup({ encode: () => new Promise((r) => (release = () => r(new Uint8Array([1])))) });
    await t.model.transcribe(MORNING);
    await t.model.scan();
    t.model.setWorkspace(new FakeDir());
    expect(t.model.jobs.get(MORNING)?.state).toBe('running');
    release();
    await settled(t.model, MORNING);
    // The folder chosen when the job started gets the transcript.
    expect(t.workspace.files.has(TRANSCRIPT)).toBe(true);
  });
});

it('checks the folder that is chosen when the check ends, not the one before it', async () => {
  const t = await setup();
  const other = new FakeDir({ [TRANSCRIPT]: 'other edits' });
  const click = t.model.transcribe(MORNING);
  t.model.setWorkspace(other);
  await click;
  expect(t.model.jobs.get(MORNING)?.state).toBe('exists');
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
  await t.model.transcribe(MORNING);
  await vi.waitFor(() => expect(t.model.jobs.get(MORNING)?.progress).toEqual({ step: 'writing' }));
  expect(t.model.canCancel(MORNING)).toBe(false);
  t.model.cancel(MORNING);
  await vi.waitFor(() => (release(), expect(t.model.jobs.get(MORNING)?.state).toBe('done')));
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
    await t.model.transcribe(MORNING);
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
    t.workspace.gone = true;
    await t.model.transcribe(MORNING);
    await settled(t.model, MORNING);
    await vi.waitFor(() => expect(t.status()[MORNING]).toBe('transcribed'));
    slow.release();
    await scan;
    expect(t.status()[MORNING]).toBe('transcribed');
  });

  it('keeps the news of a job that ended a second time during a scan', async () => {
    const slow = slowStore();
    const t = await setup({ openStore: () => slow.store, isOnline: () => false });
    await t.model.transcribe(MORNING);
    await settled(t.model, MORNING);
    slow.holdNext();
    const scan = t.model.scan();
    await slow.held();
    await t.model.transcribe(MORNING);
    await settled(t.model, MORNING);
    slow.release();
    await scan;
    expect(t.model.jobs.get(MORNING)).toMatchObject({ state: 'failed', error: expect.stringMatching(/offline/) });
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
    await t.model.transcribe(MORNING);
    await t.model.transcribe(NOON);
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
    await t.model.transcribe(MORNING);
    await settled(t.model, MORNING);
    t.workspace.writable = true;
    return { ...t, key: [...t.model.unsaved.keys()][0]! };
  }

  it('drops an unsaved transcript once a longer session with all its files is written', async () => {
    const t = await withUnsaved();
    const next = 'audio_261227_090142_orig.wav';
    t.tree[next] = wav(next);
    await t.model.scan();
    expect(t.model.unsaved.size).toBe(1);
    await t.model.transcribe(MORNING);
    await settled(t.model, MORNING);
    expect(t.workspace.files.get(TRANSCRIPT)).toContain(next);
    expect(t.model.unsaved.size).toBe(0);
  });

  it('does not start a session whose transcript is just being saved', async () => {
    const t = await withUnsaved();
    const idle = () => {};
    let release = idle;
    const open = t.workspace.getFileHandle.bind(t.workspace);
    t.workspace.getFileHandle = async (name, opts = {}) => {
      if (opts.create) await new Promise<void>((r) => (release = r));
      return open(name, opts);
    };
    const save = t.model.saveAgain(t.key);
    await t.model.transcribe(MORNING);
    expect(t.model.jobs.has(MORNING)).toBe(false);
    await vi.waitFor(() => expect(release).not.toBe(idle));
    release();
    await save;
    expect(t.status()[MORNING]).toBe('transcribed');
    expect(t.model.unsaved.size).toBe(0);
  });

  it('says that it cannot save a transcript whose session is queued again', async () => {
    let release = () => {};
    let block = false;
    const t = await withUnsaved({ encode: async () => (block && (await new Promise<void>((r) => (release = r))), new Uint8Array([1])) });
    expect(t.model.canSave(t.key)).toBe(true);
    block = true;
    await t.model.transcribe(NOON);
    await t.model.transcribe(MORNING);
    expect(t.model.jobs.get(MORNING)?.state).toBe('queued');
    expect(t.model.canSave(t.key)).toBe(false);
    await t.model.saveAgain(t.key);
    expect(t.workspace.files.size).toBe(0);
    t.model.cancel(MORNING);
    expect(t.model.canSave(t.key)).toBe(true);
    release();
  });
});
