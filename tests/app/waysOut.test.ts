import { expect, it, vi } from 'vitest';
import { WaysOut, type FileActions } from '../../src/app/ways-out';
import { FakeDir } from '../fixtures/fakeDir';

const NAME = '2026-12-27_09-00_kitchen_transkript.md';
const OTHER = '2026-12-27_12-00_transkript.md';
const BOM = [0xef, 0xbb, 0xbf];
/** "Tür" as an old editor saves it: not UTF-8. */
const LATIN1 = [0x54, 0xfc, 0x72];

function setup(text = 'Hello') {
  let folder = new FakeDir({ [NAME]: text, [OTHER]: 'Other' });
  let listing = {};
  let time = 0;
  const shared: File[] = [];
  const downloads: { fileName: string; file: Blob }[] = [];
  const copied: string[] = [];
  const actions = {
    canShare: true,
    copy: vi.fn<FileActions['copy']>(async (t) => void copied.push(await t)),
    share: vi.fn<FileActions['share']>(async (f) => void shared.push(f)),
    download: (fileName: string, file: Blob) => void downloads.push({ fileName, file }),
  };
  const redraw = vi.fn();
  const out = new WaysOut(() => ({ folder, listing }), actions, redraw, () => time);
  return { out, actions, shared, downloads, copied, redraw, folder, change: (f: FakeDir) => void (folder = f), readAgain: () => void (listing = {}), wait: (ms: number) => void (time += ms), said: (name = NAME) => out.outcomeOf(name) };
}
const bytesOf = async (b: Blob) => [...new Uint8Array(await b.arrayBuffer())];
const refused = (name: string) => new DOMException('refused', name);

it('passes on the file as it is at the press', async () => {
  const t = setup();
  t.folder.files.set(NAME, 'my edits, äöü');
  await t.out.copy(NAME);
  expect(t.copied).toEqual(['my edits, äöü']);
  expect(t.said()).toEqual({ text: 'Copied.', isError: false });
  t.folder.files.set(NAME, 'more edits');
  await t.out.download(NAME);
  expect(t.downloads).toMatchObject([{ fileName: NAME, file: { type: 'text/markdown' } }]);
  expect(await t.downloads[0]!.file.text()).toBe('more edits');
  expect(t.said()).toEqual({ text: 'Downloaded.', isError: false });
  t.folder.files.set(NAME, 'the last edits');
  await t.out.share(NAME);
  expect(await t.shared[0]!.text()).toBe('the last edits');
  // Nothing to say: the user saw the share menu.
  expect(t.said()).toBeUndefined();
  expect(t.redraw).toHaveBeenCalled();
});

it('shares a text file, because Chrome refuses .md', async () => {
  const t = setup();
  await t.out.share(NAME);
  expect(t.shared[0]).toMatchObject({ name: '2026-12-27_09-00_kitchen_transkript.txt', type: 'text/plain' });
});

it.each([
  ['a byte order mark', [...BOM, 0x48, 0x69]],
  ['another encoding', LATIN1],
])('shares and downloads the same bytes of a file with %s', async (_, bytes) => {
  const t = setup();
  t.folder.bytes.set(NAME, new Uint8Array(bytes));
  await t.out.share(NAME);
  await t.out.download(NAME);
  expect(await bytesOf(t.shared[0]!)).toEqual(bytes);
  expect(await bytesOf(t.downloads[0]!.file)).toEqual(bytes);
});

it('refuses to copy a file that is not UTF-8', async () => {
  const t = setup();
  t.folder.bytes.set(NAME, new Uint8Array(LATIN1));
  await t.out.copy(NAME);
  expect(t.copied).toEqual([]);
  expect(t.said()).toEqual({ text: expect.stringMatching(/not saved as UTF-8.*Download/), isError: true });
});

it('copies without the byte order mark', async () => {
  const t = setup();
  t.folder.bytes.set(NAME, new Uint8Array([...BOM, 0x48, 0x69]));
  await t.out.copy(NAME);
  expect(t.copied).toEqual(['Hi']);
});

it('calls the clipboard before the file is read, or a slow read would use up the click', () => {
  const t = setup();
  void t.out.copy(NAME);
  expect(t.actions.copy).toHaveBeenCalledTimes(1);
});

it('says that the browser refused to copy', async () => {
  const t = setup();
  t.actions.copy.mockRejectedValueOnce(refused('NotAllowedError'));
  await t.out.copy(NAME);
  expect(t.said()).toEqual({ text: expect.stringMatching(/^The browser refused to copy/), isError: true });
});

it('says nothing when the user closes the share menu', async () => {
  const t = setup();
  t.actions.share.mockRejectedValueOnce(refused('AbortError'));
  await t.out.share(NAME);
  expect(t.said()).toBeUndefined();
});

it('says that the share menu of an earlier press is still open', async () => {
  const t = setup();
  t.actions.share.mockRejectedValueOnce(refused('InvalidStateError'));
  await t.out.share(NAME);
  expect(t.said()).toEqual({ text: 'The share menu is still open.', isError: false });
});

it('shows why sharing failed', async () => {
  const t = setup();
  t.actions.share.mockRejectedValueOnce(new Error('no memory'));
  await t.out.share(NAME);
  expect(t.said()).toEqual({ text: 'no memory', isError: true });
});

it('leaves the clipboard to the latest press on Copy, whichever file is read first', async () => {
  const t = setup();
  const { getFileHandle } = t.folder;
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  vi.spyOn(t.folder, 'getFileHandle').mockImplementation(async (name, opts) => {
    if (name === NAME) await held;
    return getFileHandle.call(t.folder, name, opts);
  });
  const slow = t.out.copy(NAME);
  await t.out.copy(OTHER);
  release();
  await slow;
  expect(t.copied).toEqual(['Other']);
  expect(t.said()).toBeUndefined();
  expect(t.said(OTHER)).toEqual({ text: 'Copied.', isError: false });
});

it('says "Copied." only of the file that is on the clipboard', async () => {
  const t = setup();
  await t.out.copy(NAME);
  await t.out.copy(OTHER);
  expect(t.said()).toBeUndefined();
  expect(t.said(OTHER)).toEqual({ text: 'Copied.', isError: false });
});

it.each([
  ['a minute has passed', (t: ReturnType<typeof setup>) => t.wait(61_000)],
  ['the folder was read again', (t: ReturnType<typeof setup>) => t.readAgain()],
])('reads the file anew for the second press on Share when %s', async (_, happen) => {
  const t = setup();
  t.actions.share.mockRejectedValueOnce(refused('NotAllowedError'));
  await t.out.share(NAME);
  t.folder.files.set(NAME, 'my edits');
  happen(t);
  await t.out.share(NAME);
  expect(await t.shared[0]!.text()).toBe('my edits');
});

it('asks for a second press when reading took too long, and that press shares at once what was read', async () => {
  const t = setup();
  t.actions.share.mockRejectedValueOnce(refused('NotAllowedError'));
  await t.out.share(NAME);
  expect(t.said()).toEqual({ text: 'Press Share again.', isError: false });
  t.folder.files.delete(NAME);
  void t.out.share(NAME);
  expect(t.actions.share).toHaveBeenCalledTimes(2);
  await vi.waitFor(() => expect(t.shared).toHaveLength(1));
  expect(await t.shared[0]!.text()).toBe('Hello');
  expect(t.said()).toBeUndefined();
});

it('says that the browser refused when the second press fails too', async () => {
  const t = setup();
  t.actions.share.mockRejectedValue(refused('NotAllowedError'));
  await t.out.share(NAME);
  await t.out.share(NAME);
  expect(t.said()).toEqual({ text: expect.stringMatching(/^The browser refused to share/), isError: true });
});

it('reads the file anew for Share after another button was pressed', async () => {
  const t = setup();
  t.actions.share.mockRejectedValueOnce(refused('NotAllowedError'));
  await t.out.share(NAME);
  await t.out.copy(NAME);
  t.folder.files.set(NAME, 'my edits');
  await t.out.share(NAME);
  expect(await t.shared[0]!.text()).toBe('my edits');
});

it.each(['copy', 'share', 'download'] as const)('says that the file has left the folder: %s', async (way) => {
  const t = setup();
  t.folder.files.delete(NAME);
  await t.out[way](NAME);
  expect(t.said()).toEqual({ text: `${NAME} is no longer in the transcripts folder, or the folder is not reachable.`, isError: true });
  expect([t.copied, t.shared, t.downloads]).toEqual([[], [], []]);
});

it('forgets what it said and read when another folder is chosen', async () => {
  const t = setup();
  t.actions.share.mockRejectedValueOnce(refused('NotAllowedError'));
  await t.out.share(NAME);
  t.change(new FakeDir({ [NAME]: 'of the other folder' }));
  expect(t.said()).toBeUndefined();
  await t.out.share(NAME);
  expect(await t.shared[0]!.text()).toBe('of the other folder');
});

it('shows the outcome of the latest press, also when an earlier one ends after it', async () => {
  const t = setup();
  let fail = (_: Error) => {};
  t.actions.copy.mockImplementationOnce(() => new Promise((_, no) => (fail = no)));
  const slow = t.out.copy(NAME);
  await t.out.download(NAME);
  fail(new Error('too late'));
  await slow;
  expect(t.said()).toEqual({ text: 'Downloaded.', isError: false });
});
