import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';
import { AppModel } from '../../src/app/model';
import { Screen } from '../../src/app/screen';
import { topicStore } from '../../src/app/topicStore';
import { PartsStore } from '../../src/core/partsStore';
import type { State } from '../../src/core/types';
import { FakeDir } from '../fixtures/fakeDir';
import { fakeMic, type Tree } from '../fixtures/fakeMic';
import { buildWav } from '../fixtures/wav';

const NAMES = ['audio_261227_090000_orig.wav', 'audio_261227_120000_orig.wav', 'audio_261227_150000_orig.wav'];
const wav = (name: string, seconds = 100) => new File([buildWav({ sampleRate: 10, frames: seconds * 10 })], name, { lastModified: 5000 });
const answer = () =>
  Response.json({ status: 'completed', steps: [{ content: [{ annotations: [{ type: 'word_info', text: 'Hello', speaker: 'spk:0', start_offset: '1s', end_offset: '2s' }] }] }] });
let dbs = 0;

/** Three recordings, and the screen without its drawing. `hold` keeps the next jobs running. */
async function setup() {
  let state: State | null = null;
  let hold = false;
  let key = 'key';
  const now = () => new Date('2026-12-28T10:00:00Z');
  const tree: Tree = Object.fromEntries(NAMES.map((n) => [n, wav(n)]));
  const model = new AppModel({
    encode: async (_, signal) => {
      if (hold) await new Promise((_, no) => signal!.addEventListener('abort', () => no(signal!.reason)));
      return new Uint8Array([1]);
    },
    fetch: async () => answer(),
    apiKey: () => key,
    isOnline: () => true,
    now,
    openStore: () => ({ read: async () => structuredClone(state), write: async (s) => void (state = structuredClone(s)) }),
    parts: new PartsStore(`screen-parts-${dbs}`, now),
    topics: topicStore(`screen-topics-${dbs++}`),
    sleep: async () => {},
  });
  const folder = new FakeDir();
  model.setMic(fakeMic(tree));
  model.setWorkspace(folder);
  await model.scan();
  const screen: Screen = new Screen(model, () => screen.refresh());
  model.addEventListener('change', () => screen.refresh());
  screen.refresh();
  const [a, b, c] = NAMES.map((n) => model.recordings.find((r) => r.session.files[0]!.name === n)!.key) as [string, string, string];
  /** Selects recordings and presses "Transcribe", until the job has ended. */
  const transcribe = async (...keys: string[]) => {
    screen.clear();
    for (const k of keys) screen.press(k);
    screen.transcribeSelection();
    await vi.waitFor(() => expect(model.jobOf(keys[0]!)?.job.state).toBe('done'));
  };
  const openJobs = () => (screen.openTopic ? screen.jobsOf(screen.openTopic).map(([, job]) => job.state) : []);
  return { model, screen, folder, tree, a, b, c, transcribe, openJobs, holdJobs: () => void (hold = true), setKey: (k: string) => void (key = k) };
}

it('opens the question in the bar when a recording is transcribed again right after it was finished', async () => {
  const t = await setup();
  await t.transcribe(t.a);
  t.screen.clear();
  t.screen.press(t.a);
  t.screen.transcribeSelection();
  await vi.waitFor(() => expect(t.openJobs()).toEqual(['exists']));
});

it('opens the progress in the bar after an attempt without a key', async () => {
  const t = await setup();
  t.setKey('');
  t.screen.press(t.a);
  t.screen.transcribeSelection();
  await vi.waitFor(() => expect(t.screen.selectionJob?.[1].state).toBe('failed'));
  expect([...t.screen.selection.keys]).toEqual([t.a]);
  t.setKey('key');
  t.holdJobs();
  t.screen.transcribeSelection();
  await vi.waitFor(() => expect(t.openJobs()).toEqual(['running']));
});

it('opens the topic that a question is about, not another one that the recording is prepared for', async () => {
  const t = await setup();
  await t.transcribe(t.a);
  t.screen.make([t.a, t.b], 'Kitchen');
  t.screen.clear();
  t.screen.press(t.a);
  t.screen.transcribeSelection();
  await vi.waitFor(() => expect(t.openJobs()).toEqual(['exists']));
  expect(t.screen.openTopic!.transcript).toBeDefined();
  t.holdJobs();
  t.screen.confirm(t.screen.openTopic!.transcript!.id);
  await vi.waitFor(() => expect(t.openJobs()).toEqual(['running']));
});

it('does not open a topic over what the user has selected meanwhile', async () => {
  const t = await setup();
  await t.transcribe(t.a);
  t.screen.clear();
  t.screen.press(t.a);
  t.screen.transcribeSelection();
  t.screen.clear();
  t.screen.press(t.c);
  await vi.waitFor(() => expect(t.model.jobOf(t.a)?.job.state).toBe('exists'));
  await new Promise((r) => setTimeout(r, 20));
  expect([...t.screen.selection.keys]).toEqual([t.c]);
});

it('keeps a running job in sight when the transcript it replaces leaves the folder', async () => {
  const t = await setup();
  await t.transcribe(t.a);
  const file = t.model.recordings.find((r) => r.key === t.a)!.outputFile!;
  t.holdJobs();
  await t.model.transcribe(file);
  await t.model.confirm(file);
  await vi.waitFor(() => expect(t.model.jobs.get(file)?.state).toBe('running'));
  expect(t.screen.homelessJobs).toEqual([]);
  t.folder.files.delete(file);
  await t.model.scan();
  expect(t.screen.homelessJobs.map(([id, job]) => [id, job.state])).toEqual([[file, 'running']]);
});

it('offers no topic whose file already lists a file of the same name, and says so', async () => {
  const t = await setup();
  await t.transcribe(t.a, t.b);
  t.tree[NAMES[1]!] = wav(NAMES[1]!, 90);
  await t.model.scan();
  const again = t.model.recordings.find((r) => r.session.files[0]!.name === NAMES[1])!;
  expect(again.status).toBe('pending');
  t.screen.clear();
  t.screen.press(again.key);
  expect(t.screen.targets).toEqual([]);
  expect(t.screen.refusing.map((x) => x.letter)).toEqual(['A']);
  t.screen.clear();
  t.screen.press(t.c);
  expect([t.screen.targets.length, t.screen.refusing.length]).toEqual([1, 0]);
});
