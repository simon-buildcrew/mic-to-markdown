// Recordings become topics on the real screen of the built app: with the mouse on lanes, by touch on a narrow screen
// and by keyboard alone. Real folders, ffmpeg and page layout; only the pickers and Gemini's answers are fake.

import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { preview, type PreviewServer } from 'vite';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { answerGemini, buildVersion, button, fakes, record } from './app';

const outDir = 'node_modules/.cache/built-app-topics';
const FILE = '2026-12-21_09-00_heating-repair_transkript.md';
const WIDE = { width: 1280, height: 800 };
/** Three on one morning with a break of more than an hour before the last, and one of the day after. */
const RECORDINGS = ['261221_090000', '261221_093000', '261221_110000', '261222_100000'].map((t) => ({ name: `audio_${t}_orig.wav`, seconds: 150 }));

let browser: Browser;
let context: BrowserContext;
let server: PreviewServer;
/** Errors of the page, which no test expects. */
let errors: string[];

beforeAll(async () => {
  browser = await chromium.launch();
  await buildVersion(outDir);
  server = await preview({ logLevel: 'error', build: { outDir }, preview: { port: 0, host: '127.0.0.1' } });
});
afterAll(async () => {
  await server?.close();
  await browser?.close();
});
beforeEach(() => void (errors = []));
afterEach(async () => {
  await context?.close();
  expect(errors).toEqual([]);
});

async function open(options: Parameters<Browser['newContext']>[0] = { viewport: WIDE }): Promise<Page> {
  context = await browser.newContext({ timezoneId: 'Europe/Berlin', ...options });
  await context.addInitScript(fakes);
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(server.resolvedUrls!.local[0]!);
  await record(page, RECORDINGS);
  await answerGemini(page);
  await button(page, 'Choose recordings folder').click();
  await button(page, 'Choose transcripts folder').click();
  await page.getByRole('heading', { name: /21 Dec/ }).waitFor();
  // The cards for the folders and the key fold up shortly after, and everything below them moves.
  await button(page, 'Change').waitFor();
  return page;
}

const transcripts = (page: Page) => page.evaluate(async () => {
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('workspace');
  const found: Record<string, string> = {};
  for await (const [name, h] of (dir as unknown as { entries(): AsyncIterable<[string, FileSystemFileHandle]> }).entries()) found[name] = await (await h.getFile()).text();
  return found;
});

/** The user corrects the transcript by hand, and adds a line of their own. */
const edit = (page: Page) => page.evaluate(async (name) => {
  const file = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('workspace')).getFileHandle(name);
  const text = (await (await file.getFile()).text()).replace('R1-S1:', 'Anna:') + '\nCall them on Monday.\n';
  const w = await file.createWritable();
  await w.write(text);
  await w.close();
  return text;
}, FILE);

/** The file has both recordings, the third at its end, and every edit. */
async function expectAppended(page: Page, edited: string) {
  await expect.poll(async () => (await transcripts(page))[FILE], { timeout: 30_000 }).toContain('## Recording 3');
  const files = await transcripts(page);
  expect(Object.keys(files)).toEqual([FILE]);
  const row = '| 3 | 2026-12-21 | 11:00 to 11:02 | 3 min |\n';
  const text = files[FILE]!;
  expect(text).toContain(row);
  expect(text.replace(row, '').startsWith(edited)).toBe(true);
  expect(text).toMatch(/Anna:[^]*Call them on Monday\.\n\n## Recording 3: 2026-12-21, 11:00 to 11:02\n\nSource: audio_261221_110000_orig\.wav\n\n\*\*\[00:00:01\] R3-S1:\*\* Hello world\n/);
  expect(await page.evaluate(() => localStorage.getItem('requests'))).toBe('3');
}

const expectTwo = async (page: Page) => {
  await page.getByText(FILE).first().waitFor({ timeout: 30_000 });
  const text = (await transcripts(page))[FILE]!;
  expect(text.match(/^Source: .*$/gm)).toEqual(['Source: audio_261221_090000_orig.wav', 'Source: audio_261221_093000_orig.wav']);
};

/** The name of the element that has the focus. */
const focusedIn = (page: Page) => page.evaluate(() => {
  let e = document.activeElement;
  while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement;
  return e?.getAttribute('aria-label') ?? e?.textContent?.trim() ?? '';
});

const block = (page: Page, time: string) => button(page, new RegExp(`^Mon 21 Dec.*, ${time} to`));

it('makes one file of two recordings selected by dragging, and adds a third one after the file was edited by hand', async () => {
  const page = await open();
  const [a, b] = [(await block(page, '09:00').boundingBox())!, (await block(page, '09:30').boundingBox())!];
  await page.mouse.move(a.x + 2, a.y + 5);
  await page.mouse.down();
  await page.mouse.move(b.x + 5, b.y + 8, { steps: 4 });
  await page.mouse.up();
  await page.getByRole('heading', { name: '2 recordings, 5 min' }).waitFor();
  await page.getByLabel('Name', { exact: true }).fill('Heating repair');
  await button(page, 'Transcribe').click();
  await expectTwo(page);

  const edited = await edit(page);
  await block(page, '11:00').click();
  await button(page, 'Add to A Heating repair, at the end of its file').click();
  await page.getByText('The new recording goes to the end of the file. What the file has stays as it is.').waitFor();
  await button(page, 'Transcribe 1 new recording').click();
  await expectAppended(page, edited);
});

it('does the same by touch at 390 pixels', async () => {
  const page = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const recording = (time: string) => page.getByRole('checkbox', { name: new RegExp(`21 Dec.*, ${time} to`) });
  await recording('09:00').tap();
  await recording('09:30').tap();
  await page.getByLabel('Name', { exact: true }).fill('Heating repair');
  await button(page, 'Transcribe').tap();
  await expectTwo(page);

  const edited = await edit(page);
  await recording('11:00').tap();
  await button(page, 'Add to A Heating repair, at the end of its file').tap();
  await button(page, 'Transcribe 1 new recording').tap();
  await expectAppended(page, edited);
});

it('does the same by keyboard alone', async () => {
  const page = await open();
  const press = async (...keys: string[]) => {
    for (const key of keys) await page.keyboard.press(key);
  };
  const focused = () => focusedIn(page);
  const tabTo = async (name: RegExp) => {
    for (let i = 0; i < 60; i++) {
      if (name.test(await focused())) return;
      await press('Tab');
    }
    throw new Error(`Tab does not reach ${name}`);
  };
  await tabTo(/21 Dec.*, 09:00 to/);
  await press('Shift+ArrowRight', 'Enter');
  await page.keyboard.type('Heating repair');
  await tabTo(/^Transcribe$/);
  await press('Enter');
  await expectTwo(page);

  const edited = await edit(page);
  await press('Escape');
  await expect.poll(focused).toMatch(/09:30 to/);
  await press('ArrowRight', 'Space');
  await tabTo(/^Add to A/);
  await press('Enter');
  await tabTo(/^Transcribe 1 new recording$/);
  await press('Enter');
  await expectAppended(page, edited);
});

it('makes a topic of a suggested group with one click, takes a recording out, and undoes both', async () => {
  const page = await open();
  await page.getByText('1 suggested group', { exact: true }).waitFor();
  await button(page, /^Make a topic of 2 recordings/).click();
  const name = page.getByLabel('Name of topic A');
  await expect.poll(() => name.evaluate((e) => (e.getRootNode() as ShadowRoot).activeElement === e)).toBe(true);
  await page.keyboard.type('Kitchen');
  await button(page, 'Take 09:30 out of topic A').click();
  await button(page, /^A Kitchen 1 recording, not transcribed$/).waitFor();
  await button(page, 'Undo').click();
  await button(page, /^A Kitchen 2 recordings, not transcribed$/).waitFor();
  await button(page, 'Undo').click();
  await button(page, 'Undo').click();
  await button(page, /^Make a topic of 2 recordings/).waitFor();
  expect(await button(page, 'Undo').isDisabled()).toBe(true);
});

it('keeps the focus among the topics when a button there goes away with its recording or topic', async () => {
  const page = await open();
  await button(page, /^Make a topic of 2 recordings/).click();
  await button(page, 'Close').click();
  await button(page, 'Take 09:30 out of topic A').focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => button(page, 'Take 09:30 out of topic A').count()).toBe(0);
  expect(await focusedIn(page)).toBe('Topics');
  await button(page, 'Dissolve the topic').focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => button(page, 'Dissolve the topic').count()).toBe(0);
  expect(await focusedIn(page)).not.toMatch(/^(|Mic-to-Markdown.*)$/s);
});

const storedBreak = () =>
  new Promise((resolve, reject) => {
    const open = indexedDB.open('mic-to-markdown-topics');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const get = open.result.transaction('topics').objectStore('topics').get('breakMin');
      get.onsuccess = () => (open.result.close(), resolve(get.result));
    };
  });

it('changes the suggested groups with the slider, and keeps its value after a reload', async () => {
  const page = await open();
  const slider = page.getByRole('slider', { name: /New group after a break of/ });
  expect(await slider.getAttribute('aria-valuetext')).toBe('1 h');
  await slider.focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await button(page, /^Make a topic of 3 recordings/).waitFor();
  // The screen changes before the value is stored, and a reload in between would lose it.
  await expect.poll(() => page.evaluate(storedBreak)).toBe(120);
  await page.reload();
  await button(page, /^Make a topic of 3 recordings/).waitFor();
  expect(await slider.getAttribute('aria-valuetext')).toBe('2 h');
});

it('reaches every control with Tab and shows where the focus is', async () => {
  const page = await open();
  await button(page, /^Make a topic of 2 recordings/).click();
  await button(page, 'Close').click();
  await block(page, '11:00').click();
  // The arrow keys, not Tab, reach the other recordings of a lane.
  const all = await page.evaluate(() => {
    const found: Element[] = [];
    const visit = (root: ParentNode) => {
      for (const e of root.querySelectorAll('*')) {
        if (e.matches('a[href], button, input, select, summary, [tabindex="0"]') && !(e as HTMLButtonElement).disabled && e.getAttribute('tabindex') !== '-1' && (e as HTMLElement).offsetParent !== null) found.push(e);
        if (e.shadowRoot) visit(e.shadowRoot);
      }
    };
    visit(document);
    (window as unknown as { all: Element[] }).all = found;
    return found.length;
  });
  expect(all).toBeGreaterThan(15);
  const seen = new Set<number>();
  for (let i = 0; i < all + 5; i++) {
    await page.keyboard.press('Tab');
    const at = await page.evaluate(() => {
      let e = document.activeElement;
      while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement;
      const outline = e ? getComputedStyle(e) : undefined;
      return { i: (window as unknown as { all: Element[] }).all.indexOf(e!), outlined: outline?.outlineStyle !== 'none' && parseFloat(outline?.outlineWidth ?? '0') >= 2 };
    });
    if (at.i < 0) continue;
    seen.add(at.i);
    expect(at.outlined).toBe(true);
  }
  expect(seen.size).toBe(all);
});

it('never scrolls sideways, and shows lanes from 700 pixels of width on', async () => {
  const page = await open();
  await button(page, /^Make a topic of 2 recordings/).click();
  for (const width of [320, 390, 699, 700, 1000, 1920]) {
    await page.setViewportSize({ width, height: 800 });
    await expect.poll(() => page.locator('day-lanes').count()).toBe(width < 700 ? 0 : 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  }
});

it('shows where words are missing, plays the place, and forgets it when the line is deleted', async () => {
  const page = await open();
  await block(page, '09:00').click();
  await button(page, 'Transcribe').click();
  await page.getByText('Transcribed, gaps to check').first().waitFor({ timeout: 30_000 });
  const bar = page.getByRole('region', { name: 'Topic A' });
  await bar.getByText('1 gap to check').waitFor();
  await bar.getByText(/^Mon 21 Dec, 09:00, 0:04 into the recording, 2 min long\. Gemini returned no words here\. It can be silence\.$/).waitFor();
  await bar.getByRole('button', { name: 'Play the gap at 0:04' }).click();
  await page.getByText(/^Playing Mon 21 Dec, 09:00, 0:04 to 0:14$/).waitFor();

  await page.evaluate(async () => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('workspace');
    for await (const name of (dir as unknown as { keys(): AsyncIterable<string> }).keys()) {
      const file = await dir.getFileHandle(name);
      const text = (await (await file.getFile()).text()).replace(/^> Note .*$/gm, '');
      const w = await file.createWritable();
      await w.write(text);
      await w.close();
    }
  });
  await button(page, 'Read the folder again').click();
  await expect.poll(() => page.getByText(/gaps? to check/).count()).toBe(0);
  await page.getByText('Transcribed', { exact: true }).first().waitFor();
});
