import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';
import { AppModel } from '../../src/app/model';
import { Screen } from '../../src/app/screen';
import { statusOf } from '../../src/app/topic-list';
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
async function setup(more: Tree = {}) {
  let state: State | null = null;
  let hold = false;
  let key = 'key';
  const now = () => new Date('2026-12-28T10:00:00Z');
  const tree: Tree = { ...Object.fromEntries(NAMES.map((n) => [n, wav(n)])), ...more };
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
  const screen: Screen = new Screen(model, () => screen.refresh(), { canShare: false, copy: async () => {}, share: async () => {}, download: () => {} });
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

it('warns when a recording of a finished topic has a file that is not transcribed', async () => {
  const t = await setup();
  await t.transcribe(t.a);
  expect(statusOf(t.screen, t.screen.topics[0]!).text).toBe('Transcribed, gaps to check');
  // It starts when the first file ends, so the two are one recording.
  t.tree['audio_261227_090140_orig.wav'] = wav('audio_261227_090140_orig.wav');
  await t.model.scan();
  expect(t.model.recordings.map((r) => r.session.files.length)).toEqual([1, 1, 2]);
  expect(statusOf(t.screen, t.screen.topics[0]!)).toEqual({ text: 'Not transcribed completely', tone: 'notes' });
});

const SHORT = 'audio_261227_100000_orig.wav';
const selected = (s: Screen) => s.selected.map((r) => r.session.id.slice(-5));

it('extends the selection by keyboard as a stretch, which leaves out short recordings and shrinks again', async () => {
  const t = await setup({ [SHORT]: wav(SHORT, 2) });
  const short = t.model.recordings.find((r) => r.session.files[0]!.name === SHORT)!.key;
  t.screen.unfolded.add('2026-12-27');
  t.screen.extend(t.a, short);
  expect(selected(t.screen)).toEqual(['09-00', '10-00']);
  t.screen.extend(short, t.b);
  expect(selected(t.screen)).toEqual(['09-00', '12-00']);
  expect(t.screen.leftOut.short).toEqual([short]);
  t.screen.extend(t.b, t.c);
  expect(selected(t.screen)).toEqual(['09-00', '12-00', '15-00']);
  t.screen.extend(t.c, t.b);
  expect(selected(t.screen)).toEqual(['09-00', '12-00']);
});

it('starts a new stretch after the selection was cleared', async () => {
  const t = await setup();
  t.screen.unfolded.add('2026-12-27');
  t.screen.extend(t.a, t.b);
  t.screen.clear();
  t.screen.extend(t.b, t.c);
  expect(selected(t.screen)).toEqual(['12-00', '15-00']);
});

it('does not select recordings of a folded day with Shift', async () => {
  const folded = ['audio_261226_090000_orig.wav', 'audio_261226_100000_orig.wav'];
  const early = 'audio_261225_090000_orig.wav';
  const t = await setup({ ...Object.fromEntries(folded.map((n) => [n, wav(n, 60)])), [early]: wav(early, 200) });
  const first = t.model.recordings.find((r) => r.session.files[0]!.name === early)!.key;
  t.screen.unfolded.add('2026-12-27');
  t.screen.press(first);
  t.screen.press(t.a, true);
  expect(t.screen.selected.map((r) => r.session.id)).toEqual(['2026-12-25_09-00', '2026-12-27_09-00']);
  t.screen.clear();
  t.screen.unfolded.add('2026-12-26');
  t.screen.press(first);
  t.screen.press(t.a, true);
  expect(t.screen.selected).toHaveLength(4);
});

it('knows when the selection is what a finished topic is to be extended with, which takes no name', async () => {
  const t = await setup();
  await t.transcribe(t.a);
  t.screen.clear();
  t.screen.press(t.b);
  expect(t.screen.extending).toBeUndefined();
  t.screen.addTo(t.screen.targets[0]!);
  t.screen.clear();
  t.screen.press(t.b);
  expect(t.screen.extending?.letter).toBe('A');
  t.screen.press(t.c);
  expect(t.screen.extending).toBeUndefined();
});

/** A finished topic of two recordings, with a line in the second one's section. */
async function withNote(note: string) {
  const t = await setup();
  await t.transcribe(t.a, t.b);
  const [name, text] = [...t.folder.files][0]!;
  const second = text.indexOf('## Recording 2');
  t.folder.files.set(name, text.slice(0, second).replace(/^> Note .*$/gm, '') + text.slice(second).replace(/^> Note .*$/gm, '') + `\n${note}\n`);
  await t.model.scan();
  return t;
}

it('says that a topic has gaps to check also when the recording with the gap has left the folder', async () => {
  const t = await withNote('> Note [00:00:10]: no words for the next 70 s');
  delete t.tree[NAMES[1]!];
  await t.model.scan();
  expect(t.model.recordings.find((r) => r.key === t.a)!.status).toBe('transcribed');
  expect(statusOf(t.screen, t.screen.topics[0]!).tone).toBe('notes');
});

it('lists the gaps of a selected recording also when its line was changed or it is in a draft as well', async () => {
  const t = await withNote('> Note [later]: listen again');
  const gaps = (key: string) => t.screen.gapsOf(t.screen.recording(key)!).map((g) => g.reason);
  expect([gaps(t.a), gaps(t.b)]).toEqual([[], ['listen again']]);
  t.screen.make([t.b, t.c], 'Again');
  expect(t.screen.topicOf.get(t.b)!.transcript).toBeUndefined();
  expect(gaps(t.b)).toEqual(['listen again']);
});
