// The device test on the built page, with fake folders and real ffmpeg.

import { chromium, type Browser } from 'playwright';
import { preview, type PreviewServer } from 'vite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { button, buildVersion, fakes, record } from './app';

const outDir = 'node_modules/.cache/built-app-device';
let browser: Browser;
let server: PreviewServer;

beforeAll(async () => {
  browser = await chromium.launch();
  await buildVersion(outDir);
  server = await preview({ logLevel: 'error', build: { outDir }, preview: { port: 0, host: '127.0.0.1' } });
});
afterAll(async () => {
  await server?.close();
  await browser?.close();
});

it('runs every step, copies the log without the key, and keeps the log for the next visit', async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 800 }, permissions: ['clipboard-read', 'clipboard-write'] });
  await context.addInitScript(fakes);
  // The fake picker takes the folder by its id, and the test page has ids of its own.
  await context.addInitScript(() => {
    const w = window as unknown as { showDirectoryPicker(o: { id?: string; mode: string }): Promise<unknown> };
    const pick = w.showDirectoryPicker;
    w.showDirectoryPicker = (o) => pick({ ...o, id: o.mode === 'read' || (window as unknown as { wrong?: boolean }).wrong ? 'mic' : 'workspace' });
  });
  const page = await context.newPage();
  await page.goto(server.resolvedUrls!.local[0]!);
  // 20 minutes are two parts; a low rate makes them quick to encode.
  await record(page, [{ name: 'audio_261221_090000_orig.wav', seconds: 1200 }, { name: 'audio_261221_100000_orig.wav', seconds: 5 }]);
  const [test] = await Promise.all([context.waitForEvent('page'), page.getByRole('link', { name: 'Test whether this device can do it' }).click()]);
  const log = () => test.getByRole('textbox', { name: 'Log' }).inputValue();
  const finished = (n: number) => expect.poll(async () => (await log()).match(/== finished/g)?.length, { timeout: 40_000 }).toBe(n);

  expect(await button(test, 'Compress').isDisabled()).toBe(true);
  // A folder with recordings can be the microphone, so nothing is written there.
  await test.evaluate(() => void ((window as unknown as { wrong: boolean }).wrong = true));
  await button(test, 'Write a test file').click();
  await finished(1);
  expect(await log()).toContain('this folder has recordings, so nothing is written there');
  expect(await test.evaluate(async () => (await (await navigator.storage.getDirectory()).getDirectoryHandle('mic')).getFileHandle('mic-to-markdown-test.md').catch((e: Error) => e.name))).toBe('NotFoundError');
  await test.evaluate(() => void ((window as unknown as { wrong: boolean }).wrong = false));
  await button(test, 'Clear').click();
  await button(test, 'Open the microphone').click();
  await finished(1);
  await button(test, 'Compress').click();
  await finished(2);
  await button(test, 'Write a test file').click();
  await finished(3);
  await test.getByLabel('Choose files').setInputFiles({ name: 'note.txt', mimeType: 'text/plain', buffer: new TextEncoder().encode('x') as never });
  await finished(4);

  await button(test, 'Copy the log').click();
  await test.getByText('Copied.').waitFor();
  const copied = await test.evaluate(() => navigator.clipboard.readText());
  for (const part of ['browser: Mozilla', 'showDirectoryPicker yes', 'folder "mic"', '19200044 bytes, modified', 'same size and time both times', '2 recordings, 0 left out', 'longest: audio_261221_090000_orig.wav, 1200 s', 'read part 2 of 2 in pieces of 4.2 MB: ok', 'compress 840 s of noise made in memory: ok', 'compress part 1 of 2 (840 s', 'compress part 2 of 2 (420 s', 'read it back: ok', 'same text', 'delete it: ok', '1 file chosen'])
    expect(copied).toContain(part);
  expect(copied).toMatch(/compress part 2 of 2 .*: ok, \d+ ms, MP3 of \d/);
  // The headless browser has no screen lock, and the app may be storing ffmpeg at the same time.
  expect(copied.split('\n').filter((l) => l.includes('FAILED') && !/keep the screen on|download ffmpeg:/.test(l))).toEqual([]);
  expect(copied).not.toMatch(/test-key|nobody caught|== stopped/);
  await test.screenshot({ path: 'node_modules/.cache/device-test.png', fullPage: true });
  expect(await test.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  await test.reload();
  await expect.poll(async () => (await log()).match(/--- page opened/g)?.length).toBe(1);
  expect(await log()).toContain('compress part 2 of 2');
  await button(test, 'Clear').click();
  expect(await log()).not.toContain('compress');
  await context.close();
});

/** The device test with a microphone that has one recording. `init` runs in the page before anything else. */
async function devicePage(init?: () => void) {
  const context = await browser.newContext({ viewport: { width: 390, height: 800 } });
  await context.addInitScript(fakes);
  // Picks the folder that the test names by its path.
  await context.addInitScript(() => {
    const w = window as unknown as { pick: string; asked: { mode: string; startIn?: { name: string } }[]; showDirectoryPicker(o: unknown): Promise<unknown> };
    w.asked = [];
    w.showDirectoryPicker = async (o) => {
      w.asked.push(o as { mode: string });
      let dir = await navigator.storage.getDirectory();
      for (const name of w.pick.split('/')) dir = await dir.getDirectoryHandle(name, { create: true });
      return dir;
    };
  });
  if (init) await context.addInitScript(init);
  const page = await context.newPage();
  await page.goto(`${server.resolvedUrls!.local[0]!}device-test.html`);
  await record(page, [{ name: 'audio_261221_090000_orig.wav', seconds: 5 }]);
  const log = () => page.getByRole('textbox', { name: 'Log' }).inputValue();
  const write = () => button(page, 'Write to the microphone');
  const press = async (name: string, pick: string) => {
    await button(page, 'Clear').click();
    await page.evaluate((path) => void ((window as unknown as { pick: string }).pick = path), pick);
    await button(page, name).click();
    await expect.poll(log).toMatch(/== (finished|stopped)/);
    return log();
  };
  /** The files of a folder, by its path. */
  const filesIn = (path: string) => page.evaluate(async (p) => {
    let dir = await navigator.storage.getDirectory();
    for (const name of p.split('/')) dir = await dir.getDirectoryHandle(name, { create: true });
    const found: Record<string, string> = {};
    for await (const [name, h] of (dir as unknown as { entries(): AsyncIterable<[string, FileSystemFileHandle]> }).entries()) if (h.kind === 'file') found[name] = name.endsWith('.md') ? await (await h.getFile()).text() : '';
    return found;
  }, path);

  return { context, page, write, press, filesIn };
}

/**
 * Chrome on Android compares the addresses of the two folders that the user picked, and those differ even when one is
 * inside the other.
 */
function likeAndroid() {
  const { resolve } = FileSystemDirectoryHandle.prototype;
  FileSystemDirectoryHandle.prototype.resolve = async function (other) {
    const path = await resolve.call(this, other);
    return path?.length ? null : path;
  };
}

it('leaves a test file in a folder of the microphone, and only there', async () => {
  const { context, page, write, press, filesIn } = await devicePage();
  // Which folders are on the microphone is known only after step 1.
  expect(await write().isDisabled()).toBe(true);
  await page.getByText(/Copy the recordings off the microphone first/).waitFor();
  await press('Open the microphone', 'mic');

  expect(await press('Write to the microphone', 'phone/Transcripts')).toContain('not a folder of the microphone of step 1, so nothing is written there');
  expect(await filesIn('phone/Transcripts')).toEqual({});
  expect(await press('Write to the microphone', 'mic')).toContain('not a folder of the microphone of step 1, so nothing is written there');
  expect(Object.keys(await filesIn('mic'))).toEqual(['audio_261221_090000_orig.wav']);

  await page.evaluate(async () => {
    const day = await (await (await (await navigator.storage.getDirectory()).getDirectoryHandle('mic')).getDirectoryHandle('REC', { create: true })).getDirectoryHandle('day', { create: true });
    await day.getFileHandle('audio_261220_090000_orig.WAV', { create: true });
  });
  for (const path of ['mic/REC/day', 'mic/REC']) {
    expect(await press('Write to the microphone', path)).toContain('this folder has recordings, so nothing is written there');
    expect(Object.keys(await filesIn(path)).filter((n) => n.endsWith('.md'))).toEqual([]);
  }

  // The second time it finds its own file.
  for (const earlier of [/look for an earlier \S+: ok, \d+ ms, none/, /look for an earlier \S+: ok, \d+ ms, \d+ characters/]) {
    const text = await press('Write to the microphone', 'mic/Transcripts');
    expect(text).toMatch(earlier);
    expect(text).toContain('same text');
    expect(text).toContain('the file is on the microphone');
    expect(text).not.toMatch(/delete it|FAILED/);
    expect(await filesIn('mic/Transcripts')).toEqual({ 'mic-to-markdown-test.md': expect.stringContaining('by the device test') });
  }
  const asked = await page.evaluate(() => (window as unknown as { asked: { mode: string; startIn?: { name: string } }[] }).asked.map((o) => [o.mode, o.startIn?.name]));
  expect(asked.at(-1)).toEqual(['readwrite', 'mic']);
  // Without step 1 the page does not know the folder as one of the microphone. Step 4 still leaves the file there.
  await page.reload();
  expect(await press('Write a test file', 'mic/Transcripts')).toContain('is there and not from this test; it stays as it is');
  expect(Object.keys(await filesIn('mic/Transcripts'))).toEqual(['mic-to-markdown-test.md']);
  await context.close();
});

it('finds the folder on the microphone although Android does not say that it is there', async () => {
  const { context, page, press, filesIn } = await devicePage(likeAndroid);
  await press('Open the microphone', 'mic');
  expect(await press('Write to the microphone', 'phone/Transcripts')).toContain('not a folder of the microphone of step 1, so nothing is written there');
  expect(await filesIn('phone/Transcripts')).toEqual({});

  await filesIn('mic/Transcripts');
  expect(await press('Write to the microphone', 'mic/Transcripts')).toContain('the file is on the microphone');
  expect(Object.keys(await filesIn('mic/Transcripts'))).toEqual(['mic-to-markdown-test.md']);

  // A folder of the same name on the phone: an earlier file on the microphone must not pass for the new one.
  const text = await press('Write to the microphone', 'phone/Transcripts');
  expect(text).toContain('NOT on the microphone');
  expect(text).not.toContain('the file is on the microphone');
  expect(await page.getByRole('button', { name: 'Write to the microphone' }).isEnabled()).toBe(true);
  await context.close();
});

it.each([
  ['the microphone cannot be listed', 'mic', 'stopped'],
  ['step 1 found no recordings', 'Documents', 'finished'],
])('does not offer to write when %s', async (_, folder, end) => {
  const { context, write, press } = await devicePage(() => {
    const p = FileSystemDirectoryHandle.prototype as unknown as { name: string; entries(): unknown };
    const { entries } = p;
    p.entries = function () {
      if (this.name === 'mic') throw new DOMException('A requested file or directory could not be read', 'NotReadableError');
      return entries.call(this);
    };
  });
  expect(await press('Open the microphone', folder)).toContain(`== ${end}`);
  expect(await write().isDisabled()).toBe(true);
  await context.close();
});

it('stops when the text read back is another one', async () => {
  const { context, press } = await devicePage(() => {
    const { getFile } = FileSystemFileHandle.prototype;
    FileSystemFileHandle.prototype.getFile = async function () {
      const file = await getFile.call(this);
      return this.name.endsWith('.md') && file.size ? new File(['garbage'], file.name) : file;
    };
  });
  await press('Open the microphone', 'mic');
  const text = await press('Write to the microphone', 'mic/Transcripts');
  expect(text).toMatch(/read it back: FAILED/);
  expect(text).toContain('== stopped');
  expect(text).not.toContain('record something');
  await context.close();
});
