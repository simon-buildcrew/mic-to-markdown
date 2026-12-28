// The buttons of a transcript in the built app, with real clicks, a real clipboard and real downloads. Only the folder
// pickers and the share menu are fake; the share menu refuses, like the real one, once the click is too long ago.

import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { preview, type PreviewServer } from 'vite';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { buildVersion, button, fakes, record } from './app';

const outDir = 'node_modules/.cache/built-app-transcripts';
const RECORDED = '2026-12-21_09-00_heating-repair_transkript.md';
const AWAY = '2026-11-02_14-30_a-long-name-for-a-topic-about-the-new-kitchen-and-its-many-cupboards_transkript.md';
const text = (title: string, source: string) =>
  `---\ntitle: "${title}"\nmodel: gemini-transcribe-1\nformat: topic-1\n---\n\n# ${title}\n\n## Recording 1\n\nSource: ${source}\n\n**[00:00:02] R1-S1:** Grüße aus der Küche.\n`;
const FILES = {
  [RECORDED]: text('Heating repair', 'audio_261221_090000_orig.wav'),
  [AWAY]: text('A long name for a topic about the new kitchen and its many cupboards', 'audio_261102_143000_orig.wav'),
};

let browser: Browser;
let context: BrowserContext;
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
afterEach(() => context?.close());

/** Runs in the page: a share menu, and files that take `slowMs` to open. */
function shareAndSlowFiles() {
  const w = window as unknown as { shared: { name: string; type: string; text: string }[]; slowMs: number };
  w.shared = [];
  w.slowMs = 0;
  const isText = ({ files = [] }: ShareData) => files.every((f) => f.name.endsWith('.txt') && f.type === 'text/plain');
  Object.defineProperty(navigator, 'canShare', { value: isText });
  Object.defineProperty(navigator, 'share', {
    value: async (data: ShareData) => {
      if (!navigator.userActivation.isActive) throw new DOMException('Must be handling a user gesture', 'NotAllowedError');
      for (const f of data.files!) w.shared.push({ name: f.name, type: f.type, text: await f.text() });
    },
  });
  const { getFile } = FileSystemFileHandle.prototype;
  FileSystemFileHandle.prototype.getFile = async function () {
    if (w.slowMs) await new Promise((r) => setTimeout(r, w.slowMs));
    return getFile.call(this);
  };
}

async function open(options: Parameters<Browser['newContext']>[0], { connect = true } = {}): Promise<Page> {
  context = await browser.newContext({ timezoneId: 'Europe/Berlin', ...options });
  await context.addInitScript(fakes);
  await context.addInitScript(shareAndSlowFiles);
  const page = await context.newPage();
  await page.goto(server.resolvedUrls!.local[0]!);
  await record(page, [{ name: 'audio_261221_090000_orig.wav', seconds: 150 }]);
  await page.evaluate(async (files) => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('workspace', { create: true });
    for (const [name, content] of Object.entries(files)) {
      const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
      await w.write(content);
      await w.close();
    }
  }, FILES);
  await button(page, 'Choose transcripts folder').click();
  if (connect) {
    await button(page, 'Choose recordings folder').click();
    await page.getByRole('heading', { name: 'Topics' }).waitFor();
  }
  return page;
}

const buttonsOf = (page: Page, name: string) => page.getByRole('group', { name });
const slow = (page: Page, ms: number) => page.evaluate((n) => void ((window as unknown as { slowMs: number }).slowMs = n), ms);

for (const width of [380, 750]) {
  it(`has buttons for a finger that fit a screen of ${width} pixels, with and without a microphone`, async () => {
    const page = await open({ viewport: { width, height: 800 }, hasTouch: true, isMobile: true }, { connect: false });
    const check = async () => {
      for (const name of [RECORDED, AWAY])
        for (const label of ['Copy', 'Share', 'Download']) {
          const box = (await buttonsOf(page, name).getByRole('button', { name: label, exact: true }).boundingBox())!;
          expect(box.height).toBeGreaterThanOrEqual(44);
          expect(box.x).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width).toBeLessThanOrEqual(width);
        }
      // A card without the colour of a topic has a border on every side too.
      expect(await page.locator('.topics > .card').evaluateAll((cards) => cards.map((c) => parseFloat(getComputedStyle(c).borderLeftWidth)).filter((w) => !(w > 0)))).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    };
    await page.getByText('No microphone has been read').waitFor();
    await check();
    await button(page, 'Choose recordings folder').tap();
    await page.getByRole('heading', { name: 'Topics' }).waitFor();
    await page.getByText(/^Their recordings are not on the microphone/).waitFor();
    await check();
  });
}

it('downloads the file under its name, unchanged', async () => {
  const page = await open({ viewport: { width: 1280, height: 800 } });
  const [download] = await Promise.all([page.waitForEvent('download'), buttonsOf(page, AWAY).getByRole('button', { name: 'Download' }).click()]);
  expect(download.suggestedFilename()).toBe(AWAY);
  expect(await page.evaluate(async (url) => (await fetch(url)).text(), download.url())).toBe(FILES[AWAY]);
  await page.getByText('Downloaded.').waitFor();
});

// Chromium forgets a click after 5 seconds and then refuses to copy. The permission to write, which the headless browser
// needs, does not change that. The permission to read would, so it is granted after the copy.
it('copies and shares a file that takes longer to read than a click counts', async () => {
  const page = await open({ viewport: { width: 1280, height: 800 }, permissions: ['clipboard-write'] });
  await slow(page, 6000);
  // Any look at the page through Playwright counts as a click, so the test looks only when the file is read.
  const untilRead = () => page.waitForTimeout(6500);
  await buttonsOf(page, RECORDED).getByRole('button', { name: 'Copy' }).click();
  await untilRead();
  await page.getByText('Copied.').waitFor();
  await context.grantPermissions(['clipboard-read']);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(FILES[RECORDED]);

  const share = buttonsOf(page, AWAY).getByRole('button', { name: 'Share' });
  const shared = () => page.evaluate(() => (window as unknown as { shared: unknown[] }).shared);
  await share.click();
  await untilRead();
  await page.getByText('Press Share again.').waitFor();
  expect(await shared()).toEqual([]);
  await share.click();
  await expect.poll(shared).toEqual([{ name: AWAY.replace(/md$/, 'txt'), type: 'text/plain', text: FILES[AWAY] }]);
  expect(await page.getByText('Press Share again.').count()).toBe(0);
});

it('has the text of the latest press on the clipboard when an earlier file is still being read', async () => {
  const page = await open({ viewport: { width: 1280, height: 800 }, permissions: ['clipboard-write'] });
  const copy = (name: string) => buttonsOf(page, name).getByRole('button', { name: 'Copy' }).click();
  await slow(page, 1500);
  await copy(RECORDED);
  await slow(page, 0);
  await copy(AWAY);
  await page.waitForTimeout(2000);
  await context.grantPermissions(['clipboard-read']);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(FILES[AWAY]);
  expect(await page.getByText('Copied.').count()).toBe(1);
});
