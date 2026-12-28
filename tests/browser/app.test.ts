// The whole path on the real screen in Chromium: real folder handles (from the browser's private file system,
// which needs no picker), real IndexedDB, real ffmpeg. Only the folder pickers and Gemini's answers are fake.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import '../../src/app/mic-app';
import { buildWavHeader } from '../../src/core/wavHeader';

const REC = 'audio_261227_090000_orig.wav';
const TRANSCRIPT = '2026-12-27_09-00_transkript.md';
const T = { timeout: 30_000 };

let mic: FileSystemDirectoryHandle;
let target: FileSystemDirectoryHandle;
let gemini: ReturnType<typeof vi.fn<(url: string) => Promise<Response>>>;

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
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => (String(url).includes('googleapis.com') ? gemini(url) : realFetch(url, init)));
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
  expect(await read(TRANSCRIPT)).toMatch(/Hello world/);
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

it('replaces an existing transcript only after a second click', async () => {
  localStorage.setItem('gemini-api-key', 'test-key');
  await write(target, TRANSCRIPT, 'my edits');
  open();
  await chooseFolders();
  await button('Transcribe').click();
  await expect.element(button('Replace it')).toBeVisible();
  expect(await read(TRANSCRIPT)).toBe('my edits');
  expect(gemini).not.toHaveBeenCalled();
  await button('Replace it').click();
  await expect.element(page.getByText('Transcribed', { exact: true }), T).toBeVisible();
  expect(await read(TRANSCRIPT)).toMatch(/Hello world/);
});

it('says that Gemini is busy while it waits to try again', async () => {
  localStorage.setItem('gemini-api-key', 'test-key');
  gemini.mockImplementation(async () => Response.json({}, { status: 503 }));
  open();
  await chooseFolders();
  await button('Transcribe').click();
  await expect.element(page.getByText(/Gemini is busy.*attempt 2 of 20/), T).toBeVisible();
  await button('Cancel').click();
  await expect.element(page.getByText('Cancelled. Nothing was written.')).toBeVisible();
});
