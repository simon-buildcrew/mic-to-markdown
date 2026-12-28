// The whole path on the real screen in Chromium: real folder handles (from the browser's private file system,
// which needs no picker), real IndexedDB, real ffmpeg. Only the folder pickers and Gemini's answers are fake.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { browserFileActions } from '../../src/app/browser';
import '../../src/app/mic-app';
import { idbRequest } from '../../src/core/idb';
import { buildWavHeader } from '../../src/core/wavHeader';

const REC = 'audio_261227_090000_orig.wav';
const TRANSCRIPT = '2026-12-27_09-00_transkript.md';
const T = { timeout: 30_000 };

let mic: FileSystemDirectoryHandle;
let target: FileSystemDirectoryHandle;
let gemini: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;

const word = (text: string, at: number) => ({ type: 'word_info', text, speaker: 'spk:0', start_offset: `${at}s`, end_offset: `${at + 1}s` });
const answer = () => Response.json({ status: 'completed', steps: [{ content: [{ annotations: [word('Hello', 1), word('world', 3)] }] }] });

function tone(seconds: number): Blob {
  const samples = new Float32Array(48000 * seconds).map((_, i) => 0.3 * Math.sin((2 * Math.PI * 440 * i) / 48000));
  return new Blob([buildWavHeader({ audioFormat: 3, sampleRate: 48000, numChannels: 1, bitsPerSample: 32, blockAlign: 4 }, samples.byteLength), samples.buffer]);
}

async function write(dir: FileSystemDirectoryHandle, name: string, data: Blob | string) {
  const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
  await w.write(data);
  await w.close();
}

const read = async (name: string) => (await (await target.getFileHandle(name)).getFile()).text();

async function listing(dir: FileSystemDirectoryHandle) {
  const out: unknown[] = [];
  for await (const [name, h] of (dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
    const f = h.kind === 'file' ? await (h as FileSystemFileHandle).getFile() : null;
    out.push([name, f?.size, f?.lastModified]);
  }
  return out;
}

const open = () => document.body.replaceChildren(document.createElement('mic-app'));
const button = (name: string | RegExp) => page.getByRole('button', { name, exact: true });
/** The recording's block in its lane. */
const recording = () => button(/^Sun 27 Dec.*, 09:00 to/);
/** The bar at the bottom. The list of topics can have buttons of the same name. */
const inBar = (name: string) => page.getByRole('region', { name: /^(Selection|Topic [A-Z])$/ }).getByRole('button', { name, exact: true });
/** Text that the lane shows as well as the bar. */
const shown = (text: string | RegExp) => page.getByText(text).first();

/** The label of the element that has the focus, inside shadow roots too. */
function focused(): string | null | undefined {
  let e = document.activeElement;
  while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement;
  return e?.getAttribute('aria-label');
}

/** Selects the recording and transcribes it. */
async function transcribe() {
  await recording().click();
  await button('Transcribe').click();
}

async function chooseFolders() {
  await button('Choose recordings folder').click();
  await button('Choose transcripts folder').click();
}

beforeEach(async () => {
  await page.viewport(1280, 800);
  localStorage.clear();
  for (const { name } of await indexedDB.databases()) {
    await new Promise((done) => Object.assign(indexedDB.deleteDatabase(name!), { onsuccess: done, onblocked: done, onerror: done }));
  }
  const root = await navigator.storage.getDirectory();
  const id = crypto.randomUUID();
  mic = await root.getDirectoryHandle(`mic-${id}`, { create: true });
  target = await root.getDirectoryHandle(`target-${id}`, { create: true });
  await write(mic, REC, tone(5));
  vi.stubGlobal('showDirectoryPicker', vi.fn(async (o: { id: string }) => (o.id === 'mic' ? mic : target)));
  gemini = vi.fn(async () => answer());
  const realFetch = window.fetch;
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => (String(url).includes('googleapis.com') ? gemini(url, init) : realFetch(url, init)));
});

afterEach(() => {
  document.body.replaceChildren();
  for (const name of ['canShare', 'share']) Reflect.deleteProperty(navigator, name);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('transcribes a recording into the target folder and leaves the mic untouched', async () => {
  const before = await listing(mic);
  open();
  await chooseFolders();
  await page.getByLabelText('Gemini API key').fill('test-key');
  await recording().click();
  await expect.element(page.getByText(REC, { exact: false })).toBeInTheDocument();
  await button('Transcribe').click();
  await expect.element(shown(TRANSCRIPT), T).toBeVisible();
  const text = await read(TRANSCRIPT);
  expect(text).toMatch(/^---\ntitle: "Transcript 2026-12-27 09:00"\n/);
  expect(text).toMatch(/\nformat: topic-1\n/);
  expect(text).toMatch(/\n## Recording 1: 2026-12-27, 09:00 to 09:00\n\nSource: audio_261227_090000_orig\.wav\n\n\*\*\[00:00:01\] R1-S1:\*\* Hello world\n$/);
  expect(await listing(mic)).toEqual(before);
  expect(window.showDirectoryPicker).toHaveBeenCalledWith(expect.objectContaining({ id: 'mic', mode: 'read' }));
});

it('remembers folders, key and status after a reload', async () => {
  localStorage.setItem('gemini-api-key', 'test-key');
  open();
  await chooseFolders();
  await transcribe();
  await expect.element(shown(TRANSCRIPT), T).toBeVisible();
  open();
  await expect.element(button(/^Sun 27 Dec.*, transcribed$/)).toBeVisible();
  await button('Change').click();
  await expect.element(page.getByLabelText('Gemini API key')).toHaveValue('test-key');
});

it('asks for a click when the browser wants the folder permission again', async () => {
  open();
  await chooseFolders();
  await expect.element(recording()).toBeVisible();
  vi.spyOn(FileSystemHandle.prototype, 'queryPermission').mockResolvedValue('prompt');
  const request = vi.spyOn(FileSystemHandle.prototype, 'requestPermission').mockResolvedValue('granted');
  open();
  await button('Reconnect recordings folder').click();
  await button('Reconnect transcripts folder').click();
  await expect.element(recording()).toBeVisible();
  expect(request.mock.calls).toEqual([[{ mode: 'read' }], [{ mode: 'readwrite' }]]);
});

/** A transcript as the app wrote it before there were topics. */
const EARLIER = `---
date: 2026-12-27T09:00:00+01:00
duration_sec: 5
model: gemini-transcribe-1
mode: verbatim
post_processed: false
source_files:
  - ${REC}
speaker_labels: session-wide; S1, S2, ... are linked across chunks through their overlap
---

# Transcript 2026-12-27 09:00

**[00:00:01] S1:** my edits
`;

it('keeps the status of an earlier transcript, and replaces the file only after a question', async () => {
  localStorage.setItem('gemini-api-key', 'test-key');
  await write(target, TRANSCRIPT, EARLIER);
  open();
  await chooseFolders();
  await recording().click();
  await expect.element(page.getByText(`Transcribed: ${TRANSCRIPT}`)).toBeVisible();
  // The second click of a double-click lands on the button that appears in the same place.
  await inBar('Transcribe again').dblClick({ delay: 60 });
  await expect.element(button('Replace it')).toBeVisible();
  await button('Leave it as it is').click();
  await expect.element(button('Transcribe again')).toBeVisible();
  expect(await read(TRANSCRIPT)).toBe(EARLIER);
  expect(gemini).not.toHaveBeenCalled();
  await inBar('Transcribe again').click();
  await button('Replace it').click();
  await vi.waitFor(async () => expect(await read(TRANSCRIPT)).toMatch(/format: topic-1[^]*Hello world/), T);
  await expect.element(page.getByText('Transcribed', { exact: true }), T).toBeVisible();
});

it('takes a free name beside a file that is not a transcript of the recording', async () => {
  localStorage.setItem('gemini-api-key', 'test-key');
  await write(target, TRANSCRIPT, 'my edits');
  open();
  await chooseFolders();
  await transcribe();
  await expect.element(shown('2026-12-27_09-00_2_transkript.md'), T).toBeVisible();
  expect(await read(TRANSCRIPT)).toBe('my edits');
});

it('offers a new file when the section was edited while the recording was transcribed again', async () => {
  localStorage.setItem('gemini-api-key', 'test-key');
  open();
  await chooseFolders();
  await transcribe();
  await expect.element(shown(TRANSCRIPT), T).toBeVisible();
  const edited = (await read(TRANSCRIPT)).replace('R1-S1:', 'Anna:');
  gemini.mockImplementation(async () => (await write(target, TRANSCRIPT, edited), answer()));
  // The recording alone, not its topic, so that only its section is replaced.
  await recording().click();
  await inBar('Transcribe again').click();
  await expect.element(page.getByText(/replaces its section there/)).toBeVisible();
  await button('Replace it').click();
  await expect.element(page.getByText(/was changed while the recording was transcribed/), T).toBeVisible();
  await expect.element(button('Save again')).toBeVisible();
  await button('Save as a new file').click();
  await expect.element(shown('2026-12-27_09-00_2_transkript.md'), T).toBeVisible();
  expect(await read(TRANSCRIPT)).toBe(edited);
  expect(gemini).toHaveBeenCalledTimes(2);
});

it('shows a recording that was to be transcribed and is no longer on the microphone, until it is removed', async () => {
  localStorage.setItem('gemini-api-key', 'test-key');
  gemini.mockImplementation(async () => Response.json({ error: { message: 'bad key' } }, { status: 400 }));
  open();
  await chooseFolders();
  await transcribe();
  await expect.element(page.getByText(/bad key/), T).toBeVisible();
  await mic.removeEntry(REC);
  await button('Read the folder again').click();
  await expect.element(page.getByText(/A recording of this topic is not on the microphone/)).toBeVisible();
  await expect.element(button('Transcribe')).toBeDisabled();
  await button('Take 09:00 out of topic A').click();
  await expect.element(page.getByText(/not on the microphone/)).not.toBeInTheDocument();
});

it('says that stored topics cannot be read, and leaves them as they are', async () => {
  localStorage.setItem('gemini-api-key', 'test-key');
  const store = <R,>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<R>) => idbRequest('mic-to-markdown-topics', 'topics', mode, run);
  await store('readwrite', (s) => s.put('from a later version', 'drafts'));
  open();
  await chooseFolders();
  await expect.element(page.getByText(/The topics you prepared earlier could not be read/)).toBeVisible();
  await transcribe();
  await expect.element(shown(TRANSCRIPT), T).toBeVisible();
  expect(await store('readonly', (s) => s.get('drafts'))).toBe('from a later version');
});

it('says that Gemini is busy while it waits to try again', async () => {
  localStorage.setItem('gemini-api-key', 'test-key');
  // The second attempt gets no answer, so it is still running when the test looks.
  gemini.mockImplementationOnce(async () => Response.json({}, { status: 503 })).mockImplementation(
    (_url, init) => new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason))),
  );
  open();
  await chooseFolders();
  await transcribe();
  await expect.element(page.getByText(/Gemini is busy.*attempt 2 of 20/), T).toBeVisible();
  await expect.element(page.getByText('Attempt 2 of 20 is running.'), T).toBeVisible();
  await button('Cancel').click();
  await expect.element(page.getByText('Cancelled. Nothing was written.')).toBeVisible();
});

/** Whether the browser would ask before closing the tab. */
const asksBeforeClosing = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

it('offers a transcript it could not save again, warns before closing until then, and sends no new request', async () => {
  localStorage.setItem('gemini-api-key', 'test-key');
  open();
  await chooseFolders();
  await expect.element(recording()).toBeVisible();
  expect(asksBeforeClosing()).toBe(false);
  vi.spyOn(FileSystemFileHandle.prototype, 'createWritable').mockRejectedValueOnce(new DOMException('no space left', 'QuotaExceededError'));
  await transcribe();
  await expect.element(button('Save again'), T).toBeVisible();
  await expect.element(button('Download it')).toBeVisible();
  expect(asksBeforeClosing()).toBe(true);

  // Its recording is no longer listed.
  await mic.removeEntry(REC);
  await button('Read the folder again').click();
  await expect.element(page.getByText('No WAV recordings in this folder.')).toBeVisible();
  await expect.element(page.getByText(TRANSCRIPT, { exact: false })).toBeVisible();

  await write(target, TRANSCRIPT, 'my edits');
  await button('Save again').click();
  await expect.element(button('Save again')).not.toBeInTheDocument();
  expect(await read(TRANSCRIPT)).toBe('my edits');
  expect(await read('2026-12-27_09-00_2_transkript.md')).toMatch(/Hello world/);
  expect(gemini).toHaveBeenCalledTimes(1);
  expect(asksBeforeClosing()).toBe(false);
});

it('offers the transcript as a download, after which closing needs no warning', async () => {
  localStorage.setItem('gemini-api-key', 'test-key');
  open();
  await chooseFolders();
  vi.spyOn(FileSystemFileHandle.prototype, 'createWritable').mockRejectedValueOnce(new DOMException('no space left', 'QuotaExceededError'));
  await transcribe();
  await expect.element(button('Download it'), T).toBeVisible();
  let link: HTMLAnchorElement | undefined;
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    link = this;
  });
  await button('Download it').click();
  await expect.element(page.getByText(/was downloaded/)).toBeVisible();
  expect(link!.download).toBe(TRANSCRIPT);
  expect(await (await fetch(link!.href)).text()).toMatch(/Hello world/);
  expect(asksBeforeClosing()).toBe(false);
  await expect.element(button('Save again')).toBeVisible();
});

it('keeps the screen on and warns before closing while a job runs, and only then', async () => {
  localStorage.setItem('gemini-api-key', 'test-key');
  const release = vi.fn(async () => {});
  const request = vi.spyOn(navigator.wakeLock, 'request').mockImplementation(async () => ({ released: false, release }) as unknown as WakeLockSentinel);
  let reply = (_: Response) => {};
  gemini.mockImplementation(() => new Promise((r) => (reply = r)));
  open();
  await chooseFolders();
  await expect.element(recording()).toBeVisible();
  expect(request).not.toHaveBeenCalled();
  await transcribe();
  await expect.element(shown('Transcribing part 1 of 1'), T).toBeVisible();
  await expect.element(page.getByText(/Keep this tab in front and the computer plugged in/)).toBeVisible();
  expect(request).toHaveBeenCalledTimes(1);
  expect(release).not.toHaveBeenCalled();
  expect(asksBeforeClosing()).toBe(true);
  reply(answer());
  await expect.element(page.getByText('Transcribed', { exact: true }), T).toBeVisible();
  await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
  expect(asksBeforeClosing()).toBe(false);
});

it('says that the microphone is unreachable when a recording is gone at the time it is read', async () => {
  localStorage.setItem('gemini-api-key', 'test-key');
  open();
  await chooseFolders();
  await recording().click();
  // After the second folder's scan, which would drop the recording from the list.
  await expect.element(page.getByText(target.name)).toBeVisible();
  await expect.element(button('Read the folder again')).toBeVisible();
  await mic.removeEntry(REC);
  await button('Transcribe').click();
  await expect.element(page.getByText(/The microphone or its folder is no longer reachable\. Reconnect it/), T).toBeVisible();
  expect(gemini).not.toHaveBeenCalled();
});

it('warns when two files of a recording hold the same time, and lists both', async () => {
  const stereo = REC.replace('.wav', '_stereo.wav');
  await write(mic, REC, tone(20));
  await write(mic, stereo, tone(20));
  open();
  await chooseFolders();
  await button(/its files overlap in time$/).click();
  await expect.element(page.getByText(/These files overlap in time/)).toBeVisible();
  await expect.element(page.getByText(stereo, { exact: false }).first()).toBeInTheDocument();
});

it('names the transcripts folder, and still lists the recordings, when that folder is gone', async () => {
  open();
  await chooseFolders();
  await expect.element(recording()).toBeVisible();
  await (await navigator.storage.getDirectory()).removeEntry(target.name, { recursive: true });
  await button('Read the folder again').click();
  await expect.element(page.getByText(/The transcripts folder could not be read/)).toBeVisible();
  await expect.element(recording()).toBeVisible();
});

it('says what is missing when a recording is to be transcribed without a key, and keeps the selection', async () => {
  open();
  await chooseFolders();
  await recording().click();
  await page.getByLabelText('Name', { exact: true }).fill('Kitchen');
  await button('Transcribe').click();
  await expect.element(page.getByText('Enter your Gemini API key first.')).toBeVisible();
  await expect.element(page.getByLabelText('Name', { exact: true })).toHaveValue('Kitchen');
  // The cards go with the click after the key; the click still lands.
  await page.getByLabelText('Gemini API key').fill('test-key');
  await button('Transcribe').click();
  await expect.element(shown('2026-12-27_09-00_kitchen_transkript.md'), T).toBeVisible();
  await expect.element(page.getByLabelText('Gemini API key')).not.toBeInTheDocument();
});

it('says that a new file is needed because the transcript was moved away', async () => {
  localStorage.setItem('gemini-api-key', 'test-key');
  open();
  await chooseFolders();
  await transcribe();
  await expect.element(shown(TRANSCRIPT), T).toBeVisible();
  await target.removeEntry(TRANSCRIPT);
  await button('Read the folder again').click();
  await recording().click();
  await inBar('Transcribe again').click();
  await expect.element(page.getByText(`${TRANSCRIPT} is not in the transcripts folder. The recording is sent again into a new file.`)).toBeVisible();
  await button('Transcribe into a new file').click();
  await expect.element(shown(TRANSCRIPT), T).toBeVisible();
  expect(await read(TRANSCRIPT)).toMatch(/Hello world/);
});

it('plays a recording with its button and with the P key, and stops', async () => {
  await write(mic, REC, tone(15));
  open();
  await chooseFolders();
  await recording().click();
  await button('Play 10 s').click();
  await expect.element(page.getByText('Playing Sun 27 Dec, 09:00, 0:00 to 0:10')).toBeVisible();
  await button('Play from 0:10').click();
  await expect.element(page.getByText('Playing Sun 27 Dec, 09:00, 0:10 to 0:15')).toBeVisible();
  await button('Stop').click();
  await expect.element(page.getByText(/^Playing/)).not.toBeInTheDocument();
  // Not selected, and it still says what plays.
  await userEvent.keyboard('{Escape}');
  await expect.poll(focused).toMatch(/^Sun 27 Dec, 09:00/);
  await userEvent.keyboard('p');
  await expect.element(page.getByText('Playing Sun 27 Dec, 09:00, 0:00 to 0:10')).toBeVisible();
});

it('folds a day of short recordings, and opens it again', async () => {
  await write(mic, 'audio_261227_100000_orig.wav', tone(3));
  open();
  await chooseFolders();
  await expect.element(page.getByText('2 recordings, each under 2 min')).toBeVisible();
  await expect.element(recording()).not.toBeInTheDocument();
  await button(/^Show all 2 recordings/).click();
  await expect.element(recording()).toBeVisible();
  await button(/^Hide the recordings/).click();
  await expect.element(recording()).not.toBeInTheDocument();
});

it('says why a recording cannot be played, also when it is not selected', async () => {
  open();
  await chooseFolders();
  await recording().click();
  await userEvent.keyboard('{Escape}');
  await mic.removeEntry(REC);
  await userEvent.keyboard('p');
  await expect.element(page.getByText(/no longer reachable/)).toBeVisible();
});

it('takes a double-click on "Keep as a topic" as one click, whatever then stands there', async () => {
  localStorage.setItem('gemini-api-key', 'test-key');
  open();
  await chooseFolders();
  await recording().click();
  await button('Keep as a topic').dblClick({ delay: 60 });
  await expect.element(page.getByLabelText('Name of topic A')).toBeVisible();
  await button('Dissolve the topic').dblClick({ delay: 60 });
  await expect.element(recording()).toBeVisible();
  expect(gemini).not.toHaveBeenCalled();
});

it('closes the bar with Escape on a narrow screen without changing a row or jumping to the top', async () => {
  await page.viewport(390, 844);
  for (const day of ['261226', '261225', '261224', '261223', '261222']) await write(mic, `audio_${day}_090000_orig.wav`, tone(1));
  open();
  await chooseFolders();
  const row = page.getByRole('checkbox', { name: /^Tue 22 Dec/ });
  await row.click();
  await expect.element(page.getByRole('heading', { name: '1 recording, 1 s' })).toBeVisible();
  expect(document.scrollingElement!.scrollTop).toBeGreaterThan(0);
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('heading', { name: '1 recording, 1 s' })).not.toBeInTheDocument();
  await expect.element(row).not.toBeChecked();
  await row.click();
  await button('Clear').click();
  await expect.poll(focused).toMatch(/^Tue 22 Dec/);
  await expect.element(row).toBeInViewport();
});

it('keeps a topic name that is being typed while the screen changes', async () => {
  await write(mic, REC, tone(3));
  open();
  await chooseFolders();
  await recording().click();
  await button('Keep as a topic').click();
  await button('Play 09:00').click();
  const name = page.getByLabelText('Name of topic A');
  await name.click();
  await userEvent.keyboard('Kitchen');
  await expect.element(page.getByText(/^Playing/)).toBeInTheDocument();
  await expect.element(page.getByText(/^Playing/)).not.toBeInTheDocument();
  await expect.element(name).toHaveValue('Kitchen');
  await button('Close').click();
  await expect.element(button(/^A Kitchen/)).toBeVisible();
  await button('Undo').click();
  await expect.element(button(/^A 27 Dec/)).toBeVisible();
});

it('goes on to the bar with Enter when there is no name to type', async () => {
  await write(target, TRANSCRIPT, EARLIER);
  open();
  await chooseFolders();
  await recording().click();
  await expect.element(inBar('Transcribe again')).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.poll(focused).toMatch(/^Sun 27 Dec, 09:00/);
  await userEvent.keyboard('{Enter}');
  await expect.poll(focused).toBe('Selection');
});

/** The three buttons of one transcript. */
const waysOut = (name: string) => page.getByRole('group', { name });
const canShare = (answer: boolean | undefined) => {
  const share = vi.fn(async (_: ShareData) => {});
  Object.defineProperty(navigator, 'canShare', { configurable: true, value: answer === undefined ? undefined : (data: ShareData) => answer && data.files![0]!.name.endsWith('.txt') && data.files![0]!.type === 'text/plain' });
  Object.defineProperty(navigator, 'share', { configurable: true, value: share });
  return share;
};

it('offers a transcript to copy, share and download, and lists it apart while its recording is away', async () => {
  const share = canShare(true);
  const copied = vi.spyOn(navigator.clipboard, 'write').mockImplementation(async ([item]) => void (await item!.getType('text/plain')));
  let link: HTMLAnchorElement | undefined;
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    link = this;
  });
  await write(target, TRANSCRIPT, EARLIER);
  open();
  await button('Choose transcripts folder').click();
  // Before any microphone was chosen.
  const others = page.getByRole('region', { name: 'Transcripts without a recording' });
  await expect.element(others.getByRole('heading', { name: 'Transcript 2026-12-27 09:00' })).toBeVisible();
  await others.getByRole('button', { name: 'Copy' }).click();
  await expect.element(page.getByText('Copied.')).toBeVisible();
  expect(await (await copied.mock.calls[0]![0][0]!.getType('text/plain')).text()).toBe(EARLIER);

  await button('Choose recordings folder').click();
  await expect.element(recording()).toBeVisible();
  await expect.element(others).not.toBeInTheDocument();
  const buttons = waysOut(TRANSCRIPT);
  await write(target, TRANSCRIPT, `${EARLIER}\nAdded by hand.\n`);
  await buttons.getByRole('button', { name: 'Download' }).click();
  await expect.element(page.getByText('Downloaded.')).toBeVisible();
  expect(link!.download).toBe(TRANSCRIPT);
  expect(await (await fetch(link!.href)).text()).toMatch(/Added by hand\.\n$/);
  await buttons.getByRole('button', { name: 'Share' }).click();
  await vi.waitFor(() => expect(share).toHaveBeenCalledTimes(1));
  expect(await share.mock.calls[0]![0].files![0]!.text()).toMatch(/Added by hand\.\n$/);
  await expect.element(page.getByText('Downloaded.')).not.toBeInTheDocument();

  await target.removeEntry(TRANSCRIPT);
  await buttons.getByRole('button', { name: 'Copy' }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent(`${TRANSCRIPT} is no longer in the transcripts folder, or the folder is not reachable.`);
});

it.each([['refuses text files', false], ['has no canShare', undefined]] as const)('has no Share button in a browser that %s', async (_, answer) => {
  canShare(answer);
  await write(target, TRANSCRIPT, EARLIER);
  open();
  await chooseFolders();
  await expect.element(waysOut(TRANSCRIPT).getByRole('button', { name: 'Copy' })).toBeVisible();
  await expect.element(waysOut(TRANSCRIPT).getByRole('button', { name: 'Share' })).not.toBeInTheDocument();
});

it('names a transcripts folder that cannot be read when there is no microphone', async () => {
  await (await navigator.storage.getDirectory()).removeEntry(target.name, { recursive: true });
  open();
  await button('Choose transcripts folder').click();
  await expect.element(page.getByText(/The transcripts folder could not be read/)).toBeVisible();
});

it('leaves no error unhandled when the clipboard gives up before the text fails', async () => {
  vi.spyOn(navigator.clipboard, 'write').mockRejectedValue(new DOMException('refused', 'NotAllowedError'));
  const unhandled: unknown[] = [];
  const onUnhandled = (e: PromiseRejectionEvent) => {
    e.preventDefault();
    unhandled.push(e.reason);
  };
  window.addEventListener('unhandledrejection', onUnhandled);
  await expect(browserFileActions().copy(Promise.reject(new Error('the file is gone')))).rejects.toThrow('refused');
  await new Promise((r) => setTimeout(r, 100));
  window.removeEventListener('unhandledrejection', onUnhandled);
  expect(unhandled).toEqual([]);
});
