// An in-memory mic: folders of binary files, read through the part of FileSystemDirectoryHandle the scan uses.

import type { DirHandle } from '../../src/core/fs';
import type { ScanDir } from '../../src/app/scan';

export type Tree = { [name: string]: File | Tree };

/** `tree` is read on every call, so a test can add, replace or remove files between scans. */
export function fakeMic(tree: Tree): ScanDir & DirHandle {
  const notFound = (name: string) => new DOMException(`${name} not found`, 'NotFoundError');
  const file = (name: string) => {
    const f = tree[name];
    if (!(f instanceof File)) throw notFound(name);
    return { kind: 'file' as const, getFile: async () => f };
  };
  return {
    kind: 'directory',
    async *entries() {
      for (const [name, x] of Object.entries(tree)) yield [name, x instanceof File ? file(name) : fakeMic(x)] as const;
    },
    async *keys() {
      yield* Object.keys(tree);
    },
    getFileHandle: async (name) => ({
      ...file(name),
      createWritable: async () => {
        throw new DOMException('the mic is opened read-only', 'NotAllowedError');
      },
    }),
    removeEntry: async () => {
      throw new DOMException('the mic is opened read-only', 'NotAllowedError');
    },
  };
}
