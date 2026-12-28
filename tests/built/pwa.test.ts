// The production build in Chromium, served under /mic-to-markdown/ as on GitHub Pages: it opens without a network
// after one visit, and a new version waits for a click and for a running job. Real service worker, real ffmpeg;
// only the folder pickers and Gemini's answers are fake.

import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { preview, type PreviewServer } from 'vite';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { answerGemini, buildVersion as buildApp, button, fakes, record } from './app';

const REC = 'audio_261227_090000_orig.wav';
const TRANSCRIPT = '2026-12-27_09-00_transkript.md';
const outDir = 'node_modules/.cache/built-app';

let browser: Browser;
let context: BrowserContext;
let server: PreviewServer;
let url: string;

/** Builds the app as `version` over the version that is being served. */
const buildVersion = (version: string) => buildApp(outDir, version);

const versionOf = (page: Page) => page.locator('meta[name=version]').getAttribute('content');

/** Selects the recording and transcribes it. */
async function transcribe(page: Page) {
  await button(page, /27 Dec.*, 09:00 to/).click();
  await button(page, 'Transcribe').click();
}

/** The first visit: folders chosen, and the app stored for offline use. */
async function firstVisit(seconds = 5, rate = 48000): Promise<Page> {
  const page = await context.newPage();
  await page.goto(url);
  await record(page, [{ name: REC, seconds, rate }]);
  await button(page, 'Choose recordings folder').click();
  await button(page, 'Choose transcripts folder').click();
  await button(page, /27 Dec.*, 09:00 to/).waitFor();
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
  await transcribe(page);
  await page.getByText('You are offline. Transcribing needs the internet.').waitFor();

  // Back online, with the app's own server still gone: ffmpeg and its core come from the stored app.
  await context.setOffline(false);
  await answerGemini(page);
  await button(page, 'Transcribe').click();
  await page.getByText(TRANSCRIPT).first().waitFor();

  await page.goto(`${url}device-test.html`);
  expect(await page.title()).toBe('Device test, Mic-to-Markdown');
});

it('keeps the finished parts of a failed run through a reload, and sends only what is missing', async () => {
  // 20 minutes are two parts; a low rate makes them quick to encode.
  const page = await firstVisit(1200, 8000);
  await page.evaluate(() => localStorage.setItem('fail-request', '2'));
  await answerGemini(page);
  await transcribe(page);
  await page.getByText(/no more today/).waitFor();
  await page.reload();
  await page.getByText('1 finished part is kept. Transcribing again continues from there.').waitFor();
  await answerGemini(page);
  await button(page, 'Transcribe').click();
  await page.getByText(TRANSCRIPT).first().waitFor();
  expect(await page.evaluate(() => localStorage.getItem('requests'))).toBe('3');
  expect(await page.getByText(/finished part/).count()).toBe(0);
});

it('offers a new version, and loads it only on a click and in no tab with a running job', async () => {
  await (await firstVisit()).close();
  const working = await context.newPage();
  await working.goto(url);
  await transcribe(working);
  await working.getByText('Transcribing part 1 of 1').first().waitFor();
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
  await working.getByText(TRANSCRIPT).first().waitFor();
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
