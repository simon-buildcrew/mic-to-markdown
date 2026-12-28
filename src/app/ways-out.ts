// Copy, Share and Download of a transcript in the folder, and what came of them. No DOM here: the browser's part is
// passed in.

import { errorText } from '../core/errorText';
import { isNotFound, readBytes, readExactly, type DirHandle } from '../core/fs';

/** What the browser does with a file. */
export interface FileActions {
  /** Whether this browser shares text files. */
  canShare: boolean;
  /** To be called during the click. The text can come later. */
  copy(text: Promise<string>): Promise<void>;
  /** Refused with `NotAllowedError` some seconds after the click. */
  share(file: File): Promise<void>;
  download(fileName: string, file: Blob): void;
}

export interface Outcome {
  text: string;
  isError: boolean;
}

interface Press {
  folder: DirHandle;
  outcome?: Outcome;
  /** Was read too late for the click. The next press on Share passes it on. */
  file?: File;
}

const isRefused = (e: unknown) => e instanceof DOMException && e.name === 'NotAllowedError';
/** The user closed the share menu, or it is still open from an earlier press. */
const isNoFailure = (e: unknown) => e instanceof DOMException && (e.name === 'AbortError' || e.name === 'InvalidStateError');

export class WaysOut {
  /** The latest press on each file. */
  private readonly presses = new Map<string, Press>();

  constructor(
    private readonly folder: () => DirHandle | undefined,
    private readonly actions: FileActions,
    private readonly redraw: () => void,
  ) {}

  get canShare(): boolean {
    return this.actions.canShare;
  }

  /** What the latest press on this file led to, unless another folder was chosen since. */
  outcomeOf(fileName: string): Outcome | undefined {
    return this.latest(fileName)?.outcome;
  }

  private latest(fileName: string): Press | undefined {
    const press = this.presses.get(fileName);
    return press?.folder === this.folder() ? press : undefined;
  }

  /** Runs one press, up to its first wait during the click. `run` returns what to say. */
  private async press(fileName: string, run: (press: Press) => Promise<string | undefined>): Promise<void> {
    const folder = this.folder();
    if (!folder) return;
    const press: Press = { folder };
    this.presses.set(fileName, press);
    this.redraw();
    press.outcome = await run(press).then(
      (text) => (text === undefined ? undefined : { text, isError: false }),
      (e: unknown) => ({ text: isNotFound(e) ? `${fileName} is no longer in the transcripts folder, or the folder is not reachable.` : errorText(e), isError: true }),
    );
    this.redraw();
  }

  copy(fileName: string): Promise<void> {
    return this.press(fileName, async ({ folder }) => {
      const text = readExactly(folder, fileName).then((t) => {
        if (t === null) throw new Error(`${fileName} is not saved as UTF-8, so some letters would be lost. Download it instead.`);
        // The byte order mark belongs to the file, not to its text.
        return t.replace(/^\uFEFF/, '');
      });
      const copied = this.actions.copy(text).catch((e: unknown) => {
        throw isRefused(e) ? new Error('The browser refused to copy. Keep this tab in front and press Copy again.') : e;
      });
      // When the file cannot be read, both fail, and only the reading knows why.
      await Promise.all([text, copied]);
      return 'Copied.';
    });
  }

  /** As a `.txt` file, because Chrome does not share `.md`. */
  share(fileName: string): Promise<void> {
    const kept = this.latest(fileName)?.file;
    return this.press(fileName, async (press) => {
      const file = kept ?? new File([await readBytes(press.folder, fileName)], fileName.replace(/\.md$/, '.txt'), { type: 'text/plain' });
      try {
        await this.actions.share(file);
      } catch (e) {
        if (isNoFailure(e)) return undefined;
        if (!isRefused(e)) throw e;
        if (kept) throw new Error('The browser refused to share the file. Download it instead.');
        press.file = file;
        return 'Press Share again.';
      }
      return undefined;
    });
  }

  download(fileName: string): Promise<void> {
    return this.press(fileName, async ({ folder }) => {
      this.actions.download(fileName, new Blob([await readBytes(folder, fileName)], { type: 'text/markdown' }));
      return 'Downloaded.';
    });
  }
}
