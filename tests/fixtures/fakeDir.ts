// An in-memory stand-in for a FileSystemDirectoryHandle, with the subset of the API the app uses.
// Writes become visible only on close(), as with Chromium's createWritable().

import type { DirHandle } from '../../src/core/fs';

export class FakeDir implements DirHandle {
  readonly files = new Map<string, string>();
  /** Stands for the content of a file that is not text in UTF-8. */
  readonly bytes = new Map<string, Uint8Array<ArrayBuffer>>();
  writes = 0;
  /** Listing the folder fails, as when it was deleted or its drive unplugged. */
  gone = false;

  constructor(
    initial: Record<string, string> = {},
    public writable = true,
  ) {
    for (const [k, v] of Object.entries(initial)) this.files.set(k, v);
  }

  async getFileHandle(name: string, opts: { create?: boolean } = {}) {
    if (!this.files.has(name)) {
      if (!opts.create) throw new DOMException(`${name} not found`, 'NotFoundError');
      if (!this.writable) throw new DOMException('read-only', 'NotAllowedError');
      this.files.set(name, '');
    }
    return {
      getFile: async () => new Blob([this.bytes.get(name) ?? this.files.get(name) ?? '']),
      createWritable: async () => {
        if (!this.writable) throw new DOMException('read-only', 'NotAllowedError');
        let pending = '';
        return {
          write: async (data: string) => {
            pending += data;
          },
          close: async () => {
            this.files.set(name, pending);
            this.writes++;
          },
        };
      },
    };
  }

  async removeEntry(name: string) {
    if (!this.writable) throw new DOMException('read-only', 'NotAllowedError');
    if (!this.files.delete(name)) throw new DOMException(`${name} not found`, 'NotFoundError');
  }

  async *keys() {
    if (this.gone) throw new DOMException('the folder is gone', 'NotFoundError');
    yield* this.files.keys();
  }
}
