// Finds the recordings on the mic. The one mic looked at so far keeps them in its top folder; nobody has checked
// others, or this one with dual recording on, so subfolders are searched too.

import { errorText } from '../core/errorText';
import { isGone, MIC_UNREACHABLE } from '../core/fs';
import { isRecordingFile, type RecordingFile } from '../core/sessionGrouper';
import { parseWavHeader, type WavHeader } from '../core/wavHeader';

interface ScanFile {
  kind: 'file';
  getFile(): Promise<File>;
}

/** The part of a FileSystemDirectoryHandle the scan uses. */
export interface ScanDir {
  kind: 'directory';
  entries(): AsyncIterable<readonly [string, ScanFile | ScanDir]>;
}

export interface MicRecording extends RecordingFile {
  file: File;
  header: WavHeader;
}

export interface MicScan {
  recordings: MicRecording[];
  /** WAV files that cannot be transcribed and folders that cannot be listed (ending in `/`), by their path. */
  unreadable: { name: string; reason: string }[];
}

/**
 * Any WAV file. The one mic looked at so far has `_orig` in every name; nobody has checked that for its other
 * recording modes, and a too narrow pattern would hide recordings.
 */
const PATTERN = '*.wav';
const MAX_DEPTH = 3;
/** Header bytes to read: the first size holds a usual header, the second one with long metadata before the audio. */
const HEADER_BYTES = [64 * 1024, 4 * 1024 * 1024];

const reasonOf = (e: unknown) => (isGone(e) ? MIC_UNREACHABLE : errorText(e));

async function readHeader(file: File): Promise<WavHeader> {
  let error: unknown;
  for (const n of HEADER_BYTES) {
    try {
      return parseWavHeader(await file.slice(0, n).arrayBuffer(), file.size, file.name);
    } catch (e) {
      error = e;
      if (file.size <= n) break;
    }
  }
  throw error;
}

export async function scanMic(dir: ScanDir): Promise<MicScan> {
  const recordings: MicRecording[] = [];
  const unreadable: MicScan['unreadable'] = [];

  const visit = async (folder: ScanDir, path: string, depth: number): Promise<void> => {
    for await (const [name, entry] of folder.entries()) {
      if (name.startsWith('.')) continue;
      if (entry.kind === 'directory') {
        if (depth === MAX_DEPTH) continue;
        const sub = `${path}${name}/`;
        // Systems keep folders on a drive that nobody may open; they must not hide the recordings beside them.
        await visit(entry, sub, depth + 1).catch((e) => unreadable.push({ name: sub, reason: reasonOf(e) }));
        continue;
      }
      if (!isRecordingFile(name, PATTERN)) continue;
      try {
        const file = await entry.getFile();
        const header = await readHeader(file);
        if (header.durationSec === 0) throw new Error('holds no audio');
        // A recording's status is kept under its bare file name.
        if (recordings.some((r) => r.name === name)) throw new Error('another folder has a recording of the same name');
        recordings.push({ name, file, header, sizeBytes: file.size, lastModifiedMs: file.lastModified, durationSec: header.durationSec });
      } catch (e) {
        unreadable.push({ name: path + name, reason: reasonOf(e) });
      }
    }
  };
  await visit(dir, '', 0);
  return { recordings, unreadable };
}
