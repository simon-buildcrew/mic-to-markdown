// The production build in Chromium, served under /mic-to-markdown/ as on GitHub Pages: it opens without a network
// after one visit, and a new version waits for a click and for a running job. Real service worker, real ffmpeg;
// only the folder pickers and Gemini's answers are fake.

import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { build, preview, type PreviewServer } from 'vite';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';

const REC = 'audio_261227_090000_orig.wav';
const TRANSCRIPT = '2026-12-27_09-00_transkript.md';
const outDir = 'node_modules/.cache/built-app';

let browser: Browser;
let context: BrowserContext;
let server: PreviewServer;
let url: string;

/** Builds the app as `version`, which the page then carries, over the version that is being served. */
const buildVersion = (version: string) =>
  build({
    logLevel: 'error',
    build: { outDir, emptyOutDir: true },
    plugins: [{ name: 'version', transformIndexHtml: () => [{ tag: 'meta', attrs: { name: 'version', content: version } }] }],
  });

const versionOf = (page: Page) => page.locator('meta[name=version]').getAttribute('content');
const button = (page: Page, name: string) => page.getByRole('button', { name });

/** Runs in the page before its own scripts: folders without a picker, and a Gemini that answers when it is told to. */
function fakes() {
  const w = window as unknown as Record<string, unknown>;
  w.showDirectoryPicker = async ({ id }: { id: string }) => (await navigator.storage.getDirectory()).getDirectoryHandle(id, { create: true });
  const word = (text: string, at: number) => ({ type: 'word_info', text, speaker: 'spk:0', start_offset: `${at}s`, end_offset: `${at + 1}s` });
  const answered = new Promise<void>((resolve) => (w.answerGemini = resolve));
  const realFetch = window.fetch;
  window.fetch = async (input, init) => {
    if (!String(input).includes('googleapis.com')) return realFetch(input, init);
    // Counted in the storage, so that a reload goes on counting.
    const n = Number(localStorage.getItem('requests')) + 1;
    localStorage.setItem('requests', String(n));
    if (n === Number(localStorage.getItem('fail-request'))) return Response.json({ error: { message: 'no more today' } }, { status: 400 });
    await answered;
    return Response.json({ status: 'completed', steps: [{ content: [{ annotations: [word('Hello', 1), word('world', 3)] }] }] });
  };
  localStorage.setItem('gemini-api-key', 'test-key');
}

const answerGemini = (page: Page) => page.evaluate(() => (window as unknown as { answerGemini(): void }).answerGemini());

/** Puts a silent recording on the fake mic. */
const record = (page: Page, seconds = 5, rate = 48000) =>
  page.evaluate(async ({ name, seconds, rate }) => {
    const bytes = rate * seconds * 2;
    const wav = new DataView(new ArrayBuffer(44 + bytes));
    const text = (at: number, s: string) => [...s].forEach((c, i) => wav.setUint8(at + i, c.charCodeAt(0)));
    text(0, 'RIFF');
    wav.setUint32(4, 36 + bytes, true);
    text(8, 'WAVEfmt ');
    wav.setUint32(16, 16, true);
    wav.setUint16(20, 1, true);
    wav.setUint16(22, 1, true);
    wav.setUint32(24, rate, true);
    wav.setUint32(28, rate * 2, true);
    wav.setUint16(32, 2, true);
    wav.setUint16(34, 16, true);
    text(36, 'data');
    wav.setUint32(40, bytes, true);
    const mic = await (await navigator.storage.getDirectory()).getDirectoryHandle('mic', { create: true });
    const file = await (await mic.getFileHandle(name, { create: true })).createWritable();
    await file.write(wav.buffer as ArrayBuffer);
    await file.close();
  }, { name: REC, seconds, rate });

/** The first visit: folders chosen, and the app stored for offline use. */
async function firstVisit(seconds?: number, rate?: number): Promise<Page> {
  const page = await context.newPage();
  await page.goto(url);
  await record(page, seconds, rate);
  await button(page, 'Choose recordings folder').click();
  await button(page, 'Choose transcripts folder').click();
  await page.getByText(REC).waitFor({ state: 'attached' });
  const stored = await page.evaluate(() =>
    Promise.race([navigator.serviceWorker.ready.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 10_000))]),
  );
  expect(stored, 'a service worker stored the app').toBe(true);
  return page;
}

/** What a tab does when the user comes back to it. */
const returnTo = (page: Page) => page.evaluate(() => void document.dispatchEvent(new Event('visibilitychange')));

/** Counts the times a page starts over, or tries to: a running job makes the browser ask first. */
function countReloads(page: Page) {
  const seen = { reloads: 0 };
  page.on('dialog', (d) => {
    seen.reloads++;
    void d.dismiss();
  });
  page.on('domcontentloaded', () => seen.reloads++);
  return seen;
}

beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(() => browser?.close());

beforeEach(async () => {
  await buildVersion('one');
  server = await preview({ logLevel: 'error', build: { outDir }, preview: { port: 0, host: '127.0.0.1' } });
  url = server.resolvedUrls!.local[0]!;
  expect(url).toMatch(/\/mic-to-markdown\/$/);
  context = await browser.newContext();
  await context.addInitScript(fakes);
});
afterEach(async () => {
  await context?.close();
  await server?.close();
});

it('opens and lists recordings without a network after one visit, with everything a transcription needs', async () => {
  await (await firstVisit()).close();
  await server.close();
  await context.setOffline(true);

  const page = await context.newPage();
  await page.goto(url);
  await page.getByRole('heading', { name: 'Sun, 27 Dec 2026, 09:00 to 09:00' }).waitFor();
  await page.getByText(REC).waitFor({ state: 'attached' });
  await button(page, 'Transcribe').click();
  await page.getByText('You are offline. Transcribing needs the internet.').waitFor();

  // Back online, with the app's own server still gone: ffmpeg and its core come from the stored app.
  await context.setOffline(false);
  await answerGemini(page);
  await button(page, 'Transcribe').click();
  await page.getByText(TRANSCRIPT).waitFor();

  await page.goto(`${url}m1-android-probe.html`);
  expect(await page.title()).toBe('Mic folder access probe');
});

it('keeps the finished parts of a failed run through a reload, and sends only what is missing', async () => {
  // 20 minutes are two parts; a low rate makes them quick to encode.
  const page = await firstVisit(1200, 8000);
  await page.evaluate(() => localStorage.setItem('fail-request', '2'));
  await answerGemini(page);
  await button(page, 'Transcribe').click();
  await page.getByText(/no more today/).waitFor();
  await page.reload();
  await page.getByText('1 finished part is kept. Transcribing again continues from there.').waitFor();
  await answerGemini(page);
  await button(page, 'Transcribe').click();
  await page.getByText(TRANSCRIPT).waitFor();
  expect(await page.evaluate(() => localStorage.getItem('requests'))).toBe('3');
  expect(await page.getByText(/finished part/).count()).toBe(0);
});

it('offers a new version, and loads it only on a click and in no tab with a running job', async () => {
  await (await firstVisit()).close();
  const working = await context.newPage();
  await working.goto(url);
  await button(working, 'Transcribe').click();
  await working.getByText('Transcribing part 1 of 1').waitFor();
  const idle = await context.newPage();
  await idle.goto(url);
  const seen = { working: countReloads(working), idle: countReloads(idle) };

  await buildVersion('two');
  await returnTo(working);
  for (const page of [working, idle]) await page.getByText('A new version is ready.').waitFor();
  expect(await button(working, 'Reload').isDisabled()).toBe(true);
  await working.getByText('You can load it when the transcription is finished.').waitFor();
  expect([seen.working.reloads, seen.idle.reloads]).toEqual([0, 0]);

  // Accepted in the idle tab, which activates the new version for both.
  await button(idle, 'Reload').click();
  await idle.locator('meta[name=version][content=two]').waitFor({ state: 'attached' });
  expect(await idle.getByText('A new version is ready.').count()).toBe(0);
  await working.waitForTimeout(500);
  expect(seen.working.reloads).toBe(0);
  expect(await versionOf(working)).toBe('one');

  await answerGemini(working);
  await working.getByText(TRANSCRIPT).waitFor();
  expect([seen.working.reloads, await versionOf(working)]).toEqual([0, 'one']);
  await button(working, 'Reload').click();
  await working.locator('meta[name=version][content=two]').waitFor({ state: 'attached' });
});

it('loads a new version from the page of the very first visit, which no service worker controls yet', async () => {
  const page = await firstVisit();
  expect(await page.evaluate(() => navigator.serviceWorker.controller)).toBeNull();
  await buildVersion('two');
  await returnTo(page);
  await button(page, 'Reload').click();
  await page.locator('meta[name=version][content=two]').waitFor({ state: 'attached' });
});

it('can be installed', async () => {
  const page = await firstVisit();
  const cdp = await context.newCDPSession(page);
  const { errors, url: manifest } = await cdp.send('Page.getAppManifest');
  expect(manifest).toBe(`${url}manifest.webmanifest`);
  expect(errors).toEqual([]);
  const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors');
  // A test context counts as incognito, where no app can be installed.
  expect(installabilityErrors.map((e) => e.errorId).filter((id) => id !== 'in-incognito')).toEqual([]);
});
