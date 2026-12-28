// The whole path on the real screen in Chromium: real folder handles (from the browser's private file system,
// which needs no picker), real IndexedDB, real ffmpeg. Only the folder pickers and Gemini's answers are fake.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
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
const button = (name: string | RegExp) => page.getByRole('button', { name });

async function chooseFolders() {
  await button('Choose recordings folder').click();
  await button('Choose transcripts folder').click();
}

beforeEach(async () => {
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('transcribes a recording into the target folder and leaves the mic untouched', async () => {
  const before = await listing(mic);
  open();
  await chooseFolders();
  await page.getByLabelText('Gemini API key').fill('test-key');
  await expect.element(page.getByText(REC, { exact: false })).toBeInTheDocument();
  await button('Transcribe').click();
  await expect.element(page.getByText(TRANSCRIPT), T).toBeVisible();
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
  await button('Transcribe').click();
  await expect.element(page.getByText(TRANSCRIPT), T).toBeVisible();
  open();
  await expect.element(page.getByText('Transcribed', { exact: true })).toBeVisible();
  await expect.element(page.getByLabelText('Gemini API key')).toHaveValue('test-key');
});

it('asks for a click when the browser wants the folder permission again', async () => {
  open();
  await chooseFolders();
  await expect.element(page.getByText(REC, { exact: false })).toBeInTheDocument();
  vi.spyOn(FileSystemHandle.prototype, 'queryPermission').mockResolvedValue('prompt');
  const request = vi.spyOn(FileSystemHandle.prototype, 'requestPermission').mockResolvedValue('granted');
  open();
  await button('Reconnect recordings folder').click();
  await button('Reconnect transcripts folder').click();
  await expect.element(page.getByText(REC, { exact: false })).toBeInTheDocument();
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
  await expect.element(page.getByText('Transcribed', { exact: true })).toBeVisible();
  // The second click of a double-click lands on the button that appears in the same place.
  await button('Transcribe again').dblClick({ delay: 60 });
  await expect.element(button('Replace it')).toBeVisible();
  await button('Leave it as it is').click();
  await expect.element(button('Transcribe again')).toBeVisible();
  expect(await read(TRANSCRIPT)).toBe(EARLIER);
  expect(gemini).not.toHaveBeenCalled();
  await button('Transcribe again').click();
  await button('Replace it').click();
  await vi.waitFor(async () => expect(await read(TRANSCRIPT)).toMatch(/format: topic-1[^]*Hello world/), T);
  await expect.element(page.getByText('Transcribed', { exact: true }), T).toBeVisible();
});

it('takes a free name beside a file that is not a transcript of the recording', async () => {
  localStorage.setItem('gemini-api-key', 'test-key');
  await write(target, TRANSCRIPT, 'my edits');
  open();
  await chooseFolders();
  await button('Transcribe').click();
  await expect.element(page.getByText('2026-12-27_09-00_2_transkript.md'), T).toBeVisible();
  expect(await read(TRANSCRIPT)).toBe('my edits');
});

it('offers a new file when the section was edited while the recording was transcribed again', async () => {
  localStorage.setItem('gemini-api-key', 'test-key');
  open();
  await chooseFolders();
  await button('Transcribe').click();
  await expect.element(page.getByText(TRANSCRIPT), T).toBeVisible();
  const edited = (await read(TRANSCRIPT)).replace('R1-S1:', 'Anna:');
  gemini.mockImplementation(async () => (await write(target, TRANSCRIPT, edited), answer()));
  await button('Transcribe again').click();
  await button('Replace it').click();
  await expect.element(page.getByText(/was changed while the recording was transcribed/), T).toBeVisible();
  await expect.element(button('Save again')).toBeVisible();
  await button('Save as a new file').click();
  await expect.element(page.getByText('2026-12-27_09-00_2_transkript.md'), T).toBeVisible();
  expect(await read(TRANSCRIPT)).toBe(edited);
  expect(gemini).toHaveBeenCalledTimes(2);
});

it('shows a recording that was to be transcribed and is no longer on the microphone, until it is removed', async () => {
  localStorage.setItem('gemini-api-key', 'test-key');
  gemini.mockImplementation(async () => Response.json({ error: { message: 'bad key' } }, { status: 400 }));
  open();
  await chooseFolders();
  await button('Transcribe').click();
  await expect.element(page.getByText(/bad key/), T).toBeVisible();
  await mic.removeEntry(REC);
  await button('Read the folder again').click();
  await expect.element(page.getByText(/This recording is not on the microphone/)).toBeVisible();
  await button('Remove it from the list').click();
  await expect.element(page.getByText(/This recording is not on the microphone/)).not.toBeInTheDocument();
});

it('says that stored topics cannot be read, and leaves them as they are', async () => {
  localStorage.setItem('gemini-api-key', 'test-key');
  const store = <R,>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<R>) => idbRequest('mic-to-markdown-topics', 'topics', mode, run);
  await store('readwrite', (s) => s.put('from a later version', 'drafts'));
  open();
  await chooseFolders();
  await expect.element(page.getByText(/The topics you prepared earlier could not be read/)).toBeVisible();
  await button('Transcribe').click();
  await expect.element(page.getByText(TRANSCRIPT), T).toBeVisible();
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
  await button('Transcribe').click();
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
  await expect.element(button('Transcribe')).toBeVisible();
  expect(asksBeforeClosing()).toBe(false);
  vi.spyOn(FileSystemFileHandle.prototype, 'createWritable').mockRejectedValueOnce(new DOMException('no space left', 'QuotaExceededError'));
  await button('Transcribe').click();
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
  await button('Transcribe').click();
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
  await expect.element(button('Transcribe')).toBeVisible();
  expect(request).not.toHaveBeenCalled();
  await button('Transcribe').click();
  await expect.element(page.getByText('Transcribing part 1 of 1'), T).toBeVisible();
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
  await expect.element(button('Transcribe')).toBeVisible();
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
  await expect.element(page.getByText(/overlap in time/)).toBeVisible();
  await expect.element(page.getByText(stereo, { exact: false }).first()).toBeInTheDocument();
});

it('names the transcripts folder, and still lists the recordings, when that folder is gone', async () => {
  open();
  await chooseFolders();
  await expect.element(button('Transcribe')).toBeVisible();
  await (await navigator.storage.getDirectory()).removeEntry(target.name, { recursive: true });
  await button('Read the folder again').click();
  await expect.element(page.getByText(/The transcripts folder could not be read/)).toBeVisible();
  await expect.element(button('Transcribe')).toBeVisible();
});
