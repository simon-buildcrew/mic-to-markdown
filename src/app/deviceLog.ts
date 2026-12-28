// The log of the device test. Every line is stored at once, so that the log survives when the phone ends the page,
// for example for lack of memory.

const KEY = 'device-test-log';
const MAX_LINES = 400;

/** The name of an error says more than its message: `NotReadableError: ...`. ffmpeg.wasm rejects with a string. */
export const describeError = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

export class DeviceLog {
  /** What device this is. It stands above the lines. */
  head: string[] = [];
  private lines: string[] = [];

  constructor(
    private readonly storage: Pick<Storage, 'getItem' | 'setItem'>,
    private readonly now: () => Date = () => new Date(),
    private readonly onChange: () => void = () => {},
  ) {
    try {
      this.lines = storage.getItem(KEY)?.split('\n').filter(Boolean) ?? [];
    } catch {
      // Without a storage the log lasts as long as the page.
    }
  }

  get text(): string {
    return [...(this.head.length ? [...this.head, ''] : []), ...this.lines].join('\n');
  }

  add(line: string): void {
    const at = this.now().toTimeString().slice(0, 8);
    this.lines = [...this.lines, `${at} ${line.replaceAll('\n', ' ')}`].slice(-MAX_LINES);
    this.store();
  }

  clear(): void {
    this.lines = [];
    this.store();
  }

  /** Logs an action before it starts and when it has ended, so that an action that ends the page has a line too. */
  async step<T>(what: string, run: () => Promise<T>, result: (value: T) => string = () => ''): Promise<T> {
    this.add(`${what} ...`);
    const start = this.now().getTime();
    const took = () => `${this.now().getTime() - start} ms`;
    try {
      const value = await run();
      this.add(`${what}: ${['ok', took(), result(value)].filter(Boolean).join(', ')}`);
      return value;
    } catch (e) {
      this.add(`${what}: FAILED after ${took()}, ${describeError(e)}`);
      throw e;
    }
  }

  private store() {
    try {
      this.storage.setItem(KEY, this.lines.join('\n'));
    } catch {
      // As above.
    }
    this.onChange();
  }
}
