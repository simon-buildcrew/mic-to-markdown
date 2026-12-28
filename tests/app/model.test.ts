import { describe, expect, it, vi } from 'vitest';
import { AppModel, type AppDeps } from '../../src/app/model';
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

  it('keeps the transcript when the target folder cannot be written', async () => {
    const t = await setup();
    t.model.setWorkspace(new FakeDir({}, false));
    await t.model.transcribe(MORNING);
    await settled(t.model, MORNING);
    const job = t.model.jobs.get(MORNING)!;
    expect(job).toMatchObject({ state: 'failed', unsaved: { fileName: `${MORNING}_transkript.md` } });
    expect(job.unsaved!.text).toContain('Hello');
    expect(t.state()).toBeNull();
  });

  it('shows the reason and the wait of a retry until the request is answered', async () => {
    const seen: unknown[] = [];
    const t = await setup({ sleep: async () => void seen.push(t.model.jobs.get(MORNING)?.retry) });
    t.fetchFn.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await t.model.transcribe(MORNING);
    await settled(t.model, MORNING);
    expect(seen).toEqual([expect.objectContaining({ attempt: 2, of: 20, status: 503 })]);
    expect(t.model.jobs.get(MORNING)?.retry).toBeUndefined();
  });
});
