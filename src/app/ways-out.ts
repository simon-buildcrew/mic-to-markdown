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

/** Where the files are. `listing` is another object after each reading of the folder. */
export interface Source {
  folder?: DirHandle;
  listing: object;
}

interface Press {
  folder: DirHandle;
  listing: object;
  outcome?: Outcome;
  /** Was read too late for the click. The next press on Share passes it on. */
  kept?: { file: File; at: number };
}

/** Later than this, the user expects Share to pass on what is in the file by then. */
const KEPT_MS = 60_000;

const isNamed = (e: unknown, name: string) => e instanceof DOMException && e.name === name;

export class WaysOut {
  /** By file name. */
  private readonly presses = new Map<string, Press>();
  /** On any file, because there is one clipboard. */
  private latestCopy?: Press;

  constructor(
    private readonly source: () => Source,
    private readonly actions: FileActions,
    private readonly redraw: () => void,
    private readonly now: () => number = Date.now,
  ) {}

  get canShare(): boolean {
    return this.actions.canShare;
  }

  /** What the latest press on this file led to, unless the folder was read again or another one chosen since. */
  outcomeOf(fileName: string): Outcome | undefined {
    return this.latest(fileName)?.outcome;
  }

  private latest(fileName: string): Press | undefined {
    const press = this.presses.get(fileName);
    const { folder, listing } = this.source();
    return press?.folder === folder && press?.listing === listing ? press : undefined;
  }

  /** `run` starts at once, while the click still counts. It returns the message for the card. */
  private async press(fileName: string, run: (press: Press) => Promise<string | undefined>): Promise<void> {
    const { folder, listing } = this.source();
    if (!folder) return;
    const press: Press = { folder, listing };
    this.presses.set(fileName, press);
    this.redraw();
    press.outcome = await run(press).then(
      (text) => (text === undefined ? undefined : { text, isError: false }),
      (e: unknown) => ({ text: isNotFound(e) ? `${fileName} is no longer in the transcripts folder, or the folder is not reachable.` : errorText(e), isError: true }),
    );
    this.redraw();
  }

  copy(fileName: string): Promise<void> {
    return this.press(fileName, async (press) => {
      const isLatest = () => this.latestCopy === press;
      if (this.latestCopy && !this.latestCopy.outcome?.isError) this.latestCopy.outcome = undefined;
      this.latestCopy = press;
      const text = readExactly(press.folder, fileName).then((t) => {
        // A text that arrives now would replace the one copied since.
        if (!isLatest()) throw new Error('Another transcript was copied meanwhile.');
        if (t === null) throw new Error(`${fileName} is not saved as UTF-8, so some letters would be lost. Download it instead.`);
        // The byte order mark belongs to the file, not to its text.
        return t.replace(/^\uFEFF/, '');
      });
      const copied = this.actions.copy(text).catch((e: unknown) => {
        throw isNamed(e, 'NotAllowedError') ? new Error('The browser refused to copy. Keep this tab in front and press Copy again.') : e;
      });
      // When the file cannot be read, both fail, and only the reading knows why.
      await Promise.all([text, copied]).catch((e: unknown) => {
        if (isLatest()) throw e;
      });
      return isLatest() ? 'Copied.' : undefined;
    });
  }

  /** As a `.txt` file, because Chrome does not share `.md`. */
  share(fileName: string): Promise<void> {
    const earlier = this.latest(fileName)?.kept;
    const kept = earlier && this.now() - earlier.at < KEPT_MS ? earlier.file : undefined;
    return this.press(fileName, async (press) => {
      const file = kept ?? new File([await readBytes(press.folder, fileName)], fileName.replace(/\.md$/, '.txt'), { type: 'text/plain' });
      try {
        await this.actions.share(file);
      } catch (e) {
        // The user closed the menu.
        if (isNamed(e, 'AbortError')) return undefined;
        if (isNamed(e, 'InvalidStateError')) return 'The share menu is still open.';
        if (!isNamed(e, 'NotAllowedError')) throw e;
        if (kept) throw new Error('The browser refused to share the file. Download it instead.');
        press.kept = { file, at: this.now() };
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
