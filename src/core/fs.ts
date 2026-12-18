// The part of the File System Access API the core modules use. A real FileSystemDirectoryHandle satisfies it;
// tests use an in-memory fake.

export interface WritableLike {
  write(data: string): Promise<void>;
  close(): Promise<void>;
}

export interface FileHandleLike {
  getFile(): Promise<Blob>;
  createWritable(): Promise<WritableLike>;
}

export interface DirHandle {
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<FileHandleLike>;
  removeEntry(name: string): Promise<void>;
  keys(): AsyncIterable<string>;
}

export const isNotFound = (e: unknown) => e instanceof DOMException && e.name === 'NotFoundError';
