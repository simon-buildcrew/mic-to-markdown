// What the tests of the built app share: the build, folders without a picker, invented recordings and a Gemini that
// answers when it is told to.

import type { Page } from 'playwright';
import { build } from 'vite';

/** Builds the app into `outDir` as `version`, which the page then carries. */
export const buildVersion = (outDir: string, version = 'one') =>
  build({
    logLevel: 'error',
    build: { outDir, emptyOutDir: true },
    plugins: [{ name: 'version', transformIndexHtml: () => [{ tag: 'meta', attrs: { name: 'version', content: version } }] }],
  });

export const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true });

/** Runs in the page before its own scripts: folders without a picker, and a Gemini that answers when it is told to. */
export function fakes() {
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

export const answerGemini = (page: Page) => page.evaluate(() => (window as unknown as { answerGemini(): void }).answerGemini());

/** Puts silent recordings on the fake mic. */
export const record = (page: Page, recordings: { name: string; seconds: number; rate?: number }[]) =>
  page.evaluate(async (all) => {
    const mic = await (await navigator.storage.getDirectory()).getDirectoryHandle('mic', { create: true });
    for (const { name, seconds, rate = 8000 } of all) {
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
      const file = await (await mic.getFileHandle(name, { create: true })).createWritable();
      await file.write(wav.buffer as ArrayBuffer);
      await file.close();
    }
  }, recordings);
