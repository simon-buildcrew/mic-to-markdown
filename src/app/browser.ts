// What the app takes from the browser: the folder pickers, the remembered folders and key, the clipboard, the share
// menu, downloads, and the wake lock.

import coreURL from '@ffmpeg/core?url';
import wasmURL from '@ffmpeg/core/wasm?url';
import { ChunkEncoder } from '../core/ffmpegWorker';
import { idbRequest } from '../core/idb';
import { PartsStore } from '../core/partsStore';
import { fallbackStore } from '../core/stateStore';
import type { AppDeps, MicDir } from './model';
import { topicStore } from './topicStore';
import type { FileActions } from './ways-out';

export type FolderKind = 'mic' | 'workspace';

/** The mic is opened read-only: the app cannot change or delete a recording. */
const MODE = { mic: 'read', workspace: 'readwrite' } as const;

export const isSupported = () => 'showDirectoryPicker' in window;

const inStore = <T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>) => idbRequest('mic-to-markdown-folders', 'handles', mode, run);

/** Opens the folder picker and remembers the choice. Returns null when the user closes the picker. */
export async function pickFolder(kind: FolderKind): Promise<FileSystemDirectoryHandle | null> {
  let handle: FileSystemDirectoryHandle;
  try {
    handle = await window.showDirectoryPicker({ id: kind, mode: MODE[kind] });
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') return null;
    throw e;
  }
  await inStore('readwrite', (s) => s.put(handle, kind));
  return handle;
}

/** The folder chosen on an earlier visit. `granted` is false when the browser wants a click to allow it again. */
export async function rememberedFolder(kind: FolderKind): Promise<{ handle: FileSystemDirectoryHandle; granted: boolean } | null> {
  const handle = await inStore<FileSystemDirectoryHandle | undefined>('readonly', (s) => s.get(kind));
  return handle ? { handle, granted: (await handle.queryPermission({ mode: MODE[kind] })) === 'granted' } : null;
}

/** Asks the browser to allow a remembered folder again. Works only during a click. */
export async function reconnectFolder(kind: FolderKind, handle: FileSystemDirectoryHandle): Promise<boolean> {
  return (await handle.requestPermission({ mode: MODE[kind] })) === 'granted';
}

const KEY = 'gemini-api-key';
export const loadKey = () => localStorage.getItem(KEY) ?? '';
export const saveKey = (key: string) => (key ? localStorage.setItem(KEY, key) : localStorage.removeItem(KEY));

export function browserDeps(): AppDeps {
  const encoder = new ChunkEncoder({ coreURL, wasmURL });
  const now = () => new Date();
  return {
    encode: (wav, signal) => encoder.encode(wav, signal),
    fetch: (url, init) => fetch(url, init),
    apiKey: loadKey,
    isOnline: () => navigator.onLine,
    now,
    openStore: (mic: MicDir) => fallbackStore(mic, 'mic-to-markdown-state'),
    parts: new PartsStore('mic-to-markdown-parts', now),
    topics: topicStore('mic-to-markdown-topics'),
  };
}

export function browserFileActions(): FileActions {
  // Some browsers have `share` without `canShare`, and then share no files.
  const canShare = !!navigator.share && !!navigator.canShare?.({ files: [new File(['text'], 'transcript.txt', { type: 'text/plain' })] });
  return {
    canShare,
    async copy(text) {
      const blob = text.then((t) => new Blob([t], { type: 'text/plain' }));
      // Without this, a failed read is reported as unhandled when the clipboard gave up first.
      blob.catch(() => {});
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]);
    },
    share: (file) => navigator.share({ files: [file] }),
    download(fileName, file) {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(file);
      a.download = fileName;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
    },
  };
}

/** Keeps the screen on, so the computer does not fall asleep during a job. */
export class ScreenLock {
  private wanted = false;
  private lock?: WakeLockSentinel;

  constructor() {
    // The browser drops the lock whenever the tab is hidden.
    document.addEventListener('visibilitychange', () => void this.update());
  }

  set(on: boolean) {
    if (on === this.wanted) return;
    this.wanted = on;
    void this.update();
  }

  private async update() {
    if (!this.wanted) {
      await this.lock?.release();
      this.lock = undefined;
    } else if (document.visibilityState === 'visible' && (!this.lock || this.lock.released)) {
      // Refused on low battery, for example; the job runs without it.
      const lock = await navigator.wakeLock?.request('screen').catch(() => undefined);
      this.lock = lock;
      if (!this.wanted) await lock?.release();
    }
  }
}
