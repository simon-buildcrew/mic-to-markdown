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

export const readBytes = async (dir: DirHandle, name: string): Promise<ArrayBuffer> => (await (await dir.getFileHandle(name)).getFile()).arrayBuffer();

/**
 * A file's text with every byte of it, a byte order mark included, so that it can be written back with a change. Null
 * for a file that is not UTF-8: decoding it anyway would replace its umlauts for good.
 */
export async function readExactly(dir: DirHandle, name: string): Promise<string | null> {
  const bytes = await readBytes(dir, name);
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Whether reading a chosen file or folder failed because it is gone: unplugged, moved, or changed since it was
 * listed. Matched by the error's text, because ffmpeg.wasm passes its worker's errors on as strings.
 */
export const isGone = (e: unknown) => /\b(NotFound|NotReadable)Error\b/.test(String(e));

export const MIC_UNREACHABLE = 'The microphone or its folder is no longer reachable. Reconnect it and try again.';
