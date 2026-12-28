// A page that tries on a device, a phone above all, what the app needs there: folders, large files, ffmpeg and writing.
// It sends nothing. The user copies the log and passes it on.

import coreURL from '@ffmpeg/core?url';
import wasmURL from '@ffmpeg/core/wasm?url';
import { css, html, LitElement } from 'lit';
import { ChunkEncoder, READ_BYTES } from '../core/ffmpegWorker';
import { isNotFound } from '../core/fs';
import { segmentsOf } from '../core/pipeline';
import { buildWavHeader, chunkBlob, planChunks } from '../core/wavHeader';
import { DeviceLog, describeError } from './deviceLog';
import { SETTINGS } from './model';
import { scanMic, type MicRecording, type ScanDir } from './scan';
import { shared } from './styles';
import { plural } from './texts';

const ENTRIES_LOGGED = 40;
const CHUNKS_ENCODED = 2;
const NOISE_SEC = 840;
const TEST_FILE = 'mic-to-markdown-test.md';
const TEST_TEXT = 'Written by the device test of Mic-to-Markdown. You can delete this file.\n';
/** Differs from the other text, so that step 4 does not take the file for its own and delete it. */
const MICROPHONE_TEXT = 'Written to the microphone by the device test of Mic-to-Markdown. You can delete this file.';

const megabytes = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;
const fileText = (f: File) => `${f.size} bytes, modified ${f.lastModified} (${new Date(f.lastModified).toLocaleString('sv')})`;

/** Noise like the microphone's recordings, 48 kHz and 32-bit float. One second is repeated, so it needs little memory. */
function noise(seconds: number): Blob {
  const second = new Blob([Float32Array.from({ length: 48_000 }, () => (Math.random() - 0.5) / 5)]);
  const header = buildWavHeader({ audioFormat: 3, sampleRate: 48_000, numChannels: 1, bitsPerSample: 32, blockAlign: 4 }, second.size * seconds);
  return new Blob([header, ...Array<Blob>(seconds).fill(second)]);
}

/** Reads all of a file in pieces and returns how many milliseconds each took, shortest first. */
async function timePieces(blob: Blob): Promise<number[]> {
  const times: number[] = [];
  for (let at = 0; at < blob.size; at += READ_BYTES) {
    const start = performance.now();
    await blob.slice(at, at + READ_BYTES).arrayBuffer();
    times.push(Math.round(performance.now() - start));
  }
  return times.sort((a, b) => a - b);
}

/** Whether a folder or one inside it has a WAV file. */
async function hasWav(dir: ScanDir): Promise<boolean> {
  for await (const [name, entry] of dir.entries()) if (entry.kind === 'directory' ? await hasWav(entry) : /\.wav$/i.test(name)) return true;
  return false;
}

/** Chosen files in the shape of a folder. */
const asFolder = (files: File[]): ScanDir => ({
  kind: 'directory',
  async *entries() {
    for (const f of files) yield [f.name, { kind: 'file' as const, getFile: async () => f }] as const;
  },
});

/** Chrome names every phone "Android 10; K" in the user agent, so the real model and version are asked for. */
async function deviceLines(): Promise<string[]> {
  const nav = navigator as Navigator & { deviceMemory?: number; userAgentData?: { getHighEntropyValues(hints: string[]): Promise<Record<string, unknown>> } };
  const details = await nav.userAgentData?.getHighEntropyValues(['model', 'platform', 'platformVersion', 'fullVersionList']).catch(describeError);
  const storage = await navigator.storage?.estimate().catch(() => undefined);
  const has = { showDirectoryPicker: 'showDirectoryPicker' in window, showOpenFilePicker: 'showOpenFilePicker' in window, wakeLock: 'wakeLock' in navigator, share: 'share' in navigator, usb: 'usb' in navigator };
  return [
    `Mic-to-Markdown device test, ${new Date().toLocaleString('sv')}`,
    `page: ${import.meta.url.split('/').pop()}`,
    `browser: ${navigator.userAgent}`,
    `device: ${JSON.stringify(details ?? 'unknown')}`,
    `memory: ${nav.deviceMemory ?? '?'} GB or more, cores: ${navigator.hardwareConcurrency}, screen: ${screen.width} x ${screen.height}, installed: ${matchMedia('(display-mode: standalone)').matches}`,
    `storage: ${storage ? `${megabytes(storage.usage ?? 0)} of ${megabytes(storage.quota ?? 0)} used` : 'unknown'}`,
    `functions: ${Object.entries(has).map(([k, v]) => `${k} ${v ? 'yes' : 'NO'}`).join(', ')}`,
  ];
}

class DeviceTest extends LitElement {
  private readonly log = new DeviceLog(this.storage(), undefined, () => this.requestUpdate());
  private readonly encoder = new ChunkEncoder({ coreURL, wasmURL });
  private recordings: MicRecording[] = [];
  private microphone?: FileSystemDirectoryHandle;
  /** Whether step 1 has read it and found recordings. */
  private isMicrophoneRead = false;
  private isBusy = false;
  private copied = '';

  private storage(): Pick<Storage, 'getItem' | 'setItem'> {
    // Reading `localStorage` itself can fail.
    return { getItem: (k) => localStorage.getItem(k), setItem: (k, v) => localStorage.setItem(k, v) };
  }

  override connectedCallback() {
    super.connectedCallback();
    this.log.add('--- page opened');
    document.addEventListener('visibilitychange', () => this.log.add(`page is ${document.visibilityState}`));
    window.addEventListener('error', (e) => this.log.add(`error nobody caught: ${e.message}`));
    window.addEventListener('unhandledrejection', (e) => this.log.add(`error nobody caught: ${describeError(e.reason)}`));
    void deviceLines().then((lines) => {
      this.log.head = lines;
      this.requestUpdate();
    });
  }

  /** Runs one button's work. Its failures are in the log already. */
  private async run(title: string, work: () => Promise<void>) {
    if (this.isBusy) return;
    this.isBusy = true;
    this.copied = '';
    this.log.add(`== ${title}`);
    await work().then(
      () => this.log.add('== finished'),
      (e: unknown) => this.log.add(`== stopped: ${describeError(e)}`),
    );
    this.isBusy = false;
    this.requestUpdate();
  }

  private openMicrophone = () =>
    this.run('Open the microphone', async () => {
      const dir = await this.log.step('folder picker', () => window.showDirectoryPicker({ id: 'test-recordings', mode: 'read' }), (d) => `folder "${d.name}"`);
      this.microphone = dir;
      this.isMicrophoneRead = false;
      await this.look(dir as unknown as ScanDir, true);
      this.isMicrophoneRead = this.recordings.length > 0;
    });

  private openFiles = (e: Event) => {
    const input = e.target as HTMLInputElement;
    const files = [...(input.files ?? [])];
    input.value = '';
    return this.run('Choose files', async () => {
      this.log.add(`${plural(files.length, 'file')} chosen`);
      await this.look(asFolder(files), false);
    });
  };

  /**
   * Logs what is in a folder, with the browser's own errors, and then what the app makes of it. `canReopen`: a file is
   * opened anew each time, which a chosen file is not.
   */
  private async look(dir: ScanDir, canReopen: boolean) {
    let n = 0;
    let first: { path: string; open: () => Promise<File> } | undefined;
    const visit = async (folder: ScanDir, path: string, depth: number): Promise<void> => {
      for await (const [name, entry] of folder.entries()) {
        n++;
        if (entry.kind === 'directory') {
          if (n <= ENTRIES_LOGGED) this.log.add(`${path}${name}/`);
          if (depth < 3) await visit(entry, `${path}${name}/`, depth + 1).catch((e: unknown) => this.log.add(`${path}${name}/: ${describeError(e)}`));
        } else if (n <= ENTRIES_LOGGED) {
          await this.log.step(`open ${path}${name}`, () => entry.getFile(), fileText).catch(() => {});
          if (/\.wav$/i.test(name)) first ??= { path: path + name, open: () => entry.getFile() };
        }
      }
    };
    await this.log.step('list the folder', () => visit(dir, '', 0), () => `${n} entries`);
    if (first) {
      const { path, open } = first;
      // The app takes a file with another size or time for a new recording, and would transcribe it again.
      const a = await this.log.step(`open ${path} once more`, open, fileText);
      if (canReopen) {
        const b = await this.log.step('and again', open, fileText);
        this.log.add(a.size === b.size && a.lastModified === b.lastModified ? 'same size and time both times' : 'DIFFERENT size or time');
      }
      await this.log.step('read its first 64 KB', () => a.slice(0, 65536).arrayBuffer(), (bytes) => `${bytes.byteLength} bytes`);
    }
    const scan = await this.log.step('read all recordings as the app does', () => scanMic(dir), (s) => `${s.recordings.length} recordings, ${s.unreadable.length} left out`);
    this.recordings = scan.recordings;
    for (const u of scan.unreadable.slice(0, 5)) this.log.add(`left out: ${u.name}: ${u.reason}`);
    const longest = this.longest;
    if (longest) this.log.add(`longest: ${longest.name}, ${Math.round(longest.durationSec)} s, ${megabytes(longest.sizeBytes)}, ${longest.header.sampleRate} Hz, ${longest.header.bitsPerSample} bit, ${longest.header.numChannels} channel(s)`);
  }

  private get longest(): MicRecording | undefined {
    return this.recordings.reduce<MicRecording | undefined>((best, r) => (best && best.durationSec >= r.durationSec ? best : r), undefined);
  }

  private compress = () =>
    this.run('Compress', async () => {
      const { name, file, header } = this.longest!;
      const lock = await this.log.step('keep the screen on', async () => navigator.wakeLock.request('screen')).catch(() => undefined);
      lock?.addEventListener('release', () => this.log.add('the screen may go off again'));
      try {
        const chunks = planChunks(segmentsOf({ files: [{ name, blob: file, header, startedAtMs: 0 }] }), SETTINGS.chunkDurationSec, SETTINGS.chunkOverlapSec);
        const wavOf = (chunk: (typeof chunks)[number]) => chunkBlob(new Map([[name, file]]), chunk);
        // The last part, because the phone may keep in memory what was read, and the first parts are compressed below.
        await this.log.step(`read part ${chunks.length} of ${chunks.length} in pieces of ${megabytes(READ_BYTES)}`, () => timePieces(wavOf(chunks.at(-1)!)), (ms) => `${plural(ms.length, 'piece')}, shortest ${ms[0]} ms, median ${ms[ms.length >> 1]} ms, longest ${ms.at(-1)} ms`);
        // Loaded apart from the encoding, because the core is 32 MB that may still have to be downloaded.
        const download = async () => (await Promise.all([coreURL, wasmURL].map(async (url) => this.fetched(url)))).reduce((sum, b) => sum + b.size, 0);
        // On a first visit the app stores the same file for use without a network, and Chrome can then fail this download.
        await this.log.step('download ffmpeg', download, megabytes).catch(() => this.log.step('download ffmpeg once more', download, megabytes));
        const second = new Blob([buildWavHeader(header, header.sampleRate * header.blockAlign), new Uint8Array(header.sampleRate * header.blockAlign)]);
        await this.log.step('start ffmpeg with one second of silence', () => this.encoder.encode(second));
        // Tells the computing from the reading, which the parts below do together.
        await this.log.step(`compress ${NOISE_SEC} s of noise made in memory`, () => this.encoder.encode(noise(NOISE_SEC)));
        for (const [i, chunk] of chunks.slice(0, CHUNKS_ENCODED).entries()) {
          const wav = wavOf(chunk);
          await this.log.step(`compress part ${i + 1} of ${chunks.length} (${Math.round(chunk.durationSec)} s, ${megabytes(wav.size)})`, () => this.encoder.encode(wav), (mp3) => `MP3 of ${megabytes(mp3.length)}`);
        }
      } finally {
        this.encoder.terminate();
        await lock?.release();
      }
    });

  private async fetched(url: string): Promise<Blob> {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.blob();
  }

  /** Whether a folder is the microphone, or can be: "Write a test file" writes nothing there. */
  private async hasRecordings(dir: FileSystemDirectoryHandle): Promise<boolean> {
    if (this.microphone && ((await this.microphone.resolve(dir)) || (await dir.resolve(this.microphone)))) return true;
    return hasWav(dir as unknown as ScanDir);
  }

  private write = () =>
    this.run('Write a test file', async () => {
      const { log } = this;
      const dir = await log.step('folder picker', () => window.showDirectoryPicker({ id: 'test-target', mode: 'readwrite' }), (d) => `folder "${d.name}"`);
      if (await log.step('look for recordings', () => this.hasRecordings(dir), String)) return log.add('this folder has recordings, so nothing is written there; choose another one');
      if (await this.writeTestFile(dir, TEST_TEXT, TEST_TEXT)) await log.step('delete it', () => dir.removeEntry(TEST_FILE));
    });

  private writeToMicrophone = () =>
    this.run('Write to the microphone', async () => {
      const { log } = this;
      const microphone = this.microphone!;
      const dir = await log.step('folder picker', () => window.showDirectoryPicker({ id: 'test-microphone', mode: 'readwrite', startIn: microphone }), (d) => `folder "${d.name}"`);
      const sameName = () => microphone.getDirectoryHandle(dir.name).then(
        () => true,
        (e: unknown) => {
          if (isNotFound(e)) return false;
          throw e;
        },
      );
      // Empty for the microphone itself. Android gives null for every other folder, also for one on the microphone;
      // then only the name can be compared here, and the file is looked for on the microphone below.
      const path = await log.step('look where it is', () => microphone.resolve(dir), (p) => (p ? [microphone.name, ...p].join('/') : 'the browser does not say'));
      const isInside = path ? path.length > 0 : await log.step(`look for a folder "${dir.name}" on the microphone`, sameName, String);
      if (!isInside) return log.add('this is not a folder of the microphone of step 1, so nothing is written there; choose another one');
      if (await log.step('look for recordings', () => hasWav(dir as unknown as ScanDir), String)) return log.add('this folder has recordings, so nothing is written there; choose another one');
      // The time tells this file from one that an earlier try left on the microphone.
      const content = `${MICROPHONE_TEXT} ${new Date().toISOString()}\n`;
      if (!(await this.writeTestFile(dir, content, MICROPHONE_TEXT))) return;
      if (!path) {
        const onMicrophone = async () => (await (await (await microphone.getDirectoryHandle(dir.name)).getFileHandle(TEST_FILE)).getFile()).text();
        const found = await log.step('look for the file on the microphone', onMicrophone, (text) => (text === content ? 'same text' : 'another text')).catch(() => undefined);
        if (found !== content) return log.add(`the file is NOT on the microphone, but in another folder "${dir.name}"; you can delete it there`);
      }
      log.add('the file is on the microphone and stays there; eject the microphone, record something, and open it again with step 1');
    });

  /** Writes the test file and reads it back. False when a file of that name is there that does not start with `own`. */
  private async writeTestFile(dir: FileSystemDirectoryHandle, content: string, own: string): Promise<boolean> {
    const { log } = this;
    const read = () => dir.getFileHandle(TEST_FILE).then(async (h) => (await h.getFile()).text()).catch((e: unknown) => {
      if (isNotFound(e)) return undefined;
      throw e;
    });
    const existing = await log.step(`look for an earlier ${TEST_FILE}`, read, (text) => (text === undefined ? 'none' : `${text.length} characters`));
    // An empty one is what an earlier try left that could not write.
    if (existing !== undefined && existing !== '' && !existing.startsWith(own)) {
      log.add(`${TEST_FILE} is there and not from this test; it stays as it is`);
      return false;
    }
    const file = await log.step('create the file', () => dir.getFileHandle(TEST_FILE, { create: true }));
    const writable = await log.step('open it for writing', () => file.createWritable());
    await log.step('write', () => writable.write(content));
    await log.step('close', () => writable.close());
    const readBack = async () => {
      const text = await (await file.getFile()).text();
      if (text !== content) throw new Error(`a DIFFERENT text of ${text.length} characters`);
    };
    await log.step('read it back', readBack, () => 'same text');
    return true;
  }

  private copy = async () => {
    this.copied = await navigator.clipboard.writeText(this.log.text).then(
      () => 'Copied.',
      () => 'The browser refused to copy. Select the text below and copy it.',
    );
    this.requestUpdate();
  };

  private clear = () => {
    this.log.clear();
    this.copied = '';
  };

  override render() {
    const hasPicker = 'showDirectoryPicker' in window;
    const busy = this.isBusy;
    return html`
      <main>
        <h1>Device test</h1>
        <p>Tries whether Mic-to-Markdown can work on this device. Nothing is sent anywhere, and the recordings are only read. Press the buttons from top to bottom, then copy the log. Read step 5 before you press its button.</p>
        <ol>
          <li>
            <h2>1. Open the microphone</h2>
            <p class="hint">Connect the microphone and choose its folder. If the browser refuses it, choose a folder inside it.</p>
            ${hasPicker ? html`<button class="primary" ?disabled=${busy} @click=${this.openMicrophone}>Open the microphone</button>` : html`<p class="warning">This browser cannot open folders. Go on with step 2.</p>`}
          </li>
          <li>
            <h2>2. If that failed: choose files</h2>
            <p class="hint">Choose one or more recordings from the microphone.</p>
            <input type="file" multiple aria-label="Choose files" ?disabled=${busy} @change=${this.openFiles} />
          </li>
          <li>
            <h2>3. Compress a recording</h2>
            <p class="hint">${this.recordings.length ? 'Takes the longest recording that was found. This can take minutes; leave the page open and the screen on.' : 'Needs a recording from step 1 or 2.'}</p>
            <button ?disabled=${busy || !this.recordings.length} @click=${this.compress}>Compress</button>
          </li>
          <li>
            <h2>4. Write a test file</h2>
            <p class="hint">Choose a folder on this device, not on the microphone, where the transcripts could go. The file is deleted at once.</p>
            <button ?disabled=${busy || !hasPicker} @click=${this.write}>Write a test file</button>
          </li>
          <li>
            <h2>5. Write to the microphone</h2>
            <p class="warning">Copy the recordings off the microphone first. Nobody has tried yet whether it still records and plays after something else has written to it.</p>
            <p class="hint">${this.isMicrophoneRead ? 'In the picker, create a folder “Transcripts” directly on the microphone, or choose the one that is there. Do not choose the microphone itself: that would allow this site to change all of it. A small file is written into it and stays. Then eject the microphone, record something, and check with step 1 that the old and the new recordings are there.' : 'Needs a microphone with recordings from step 1.'}</p>
            <button ?disabled=${busy || !this.isMicrophoneRead} @click=${this.writeToMicrophone}>Write to the microphone</button>
          </li>
        </ol>
        <section aria-labelledby="log">
          <h2 id="log">Log</h2>
          <p class="hint">It has the names, sizes and times of files, and what device this is. It has nothing that was said, and no key.</p>
          <div class="actions">
            <button class="primary" @click=${this.copy}>Copy the log</button>
            <button @click=${this.clear}>Clear</button>
            <span role="status">${busy ? 'Working' : this.copied}</span>
          </div>
          <textarea readonly rows="16" aria-label="Log" .value=${this.log.text}></textarea>
        </section>
      </main>
    `;
  }

  static override styles = [
    shared,
    css`
      :host { display: block; }
      main { max-width: 720px; margin: 0 auto; padding: 20px 16px 40px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; }
      h1 { font-size: 1.35rem; }
      ol { margin: 0; padding: 0; list-style: none; display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
      li { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; justify-items: start; background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; }
      input { font: inherit; max-width: 100%; }
      section { display: grid; gap: 8px; }
      textarea { width: 100%; font: 12px/1.45 ui-monospace, monospace; color: inherit; background: var(--card); border: 1px solid var(--line); border-radius: 6px; padding: 8px; }
    `,
  ];
}

customElements.define('device-test', DeviceTest);
