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

/**
 * Whether reading a chosen file or folder failed because it is gone: unplugged, moved, or changed since it was
 * listed. Matched by the error's text, because ffmpeg.wasm passes its worker's errors on as strings.
 */
export const isGone = (e: unknown) => /\b(NotFound|NotReadable)Error\b/.test(String(e));

export const MIC_UNREACHABLE = 'The microphone or its folder is no longer reachable. Reconnect it and try again.';
