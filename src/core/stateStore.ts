// Reads and writes transcribe-state.json, the record of what has been transcribed, which lives on the mic so
// that every device the mic is plugged into sees it.
//
// Two stores:
// - micFolderStore: the mic folder is writable, the state file is read and written there.
// - fallbackStore: the mic folder is read-only. The mic's file is still read; this browser's own records go to
//   IndexedDB and are shown together with it.
//
// The app opens the mic read-only everywhere, so it always uses fallbackStore; nothing uses micFolderStore yet.

import { errorText } from './errorText';
import { isNotFound, type DirHandle } from './fs';
import { idbRequest } from './idb';
import { parseTranscript, type ParsedTranscript } from './markdown';
import type { FileRecord, SessionRecord, Settings, State } from './types';

export const STATE_FILE = 'transcribe-state.json';

/** The state file exists but is not one this app may overwrite: unreadable, invalid, or a newer version. */
export class StateFileError extends Error {}

export interface StateStore {
  read(): Promise<State | null>;
  write(state: State): Promise<void>;
}

type Check = (v: unknown, path: string) => string | null;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str: Check = (v, p) => (typeof v === 'string' ? null : `${p} must be a string`);
// RFC 3339, as the schema's `date-time` format requires; Date.parse alone also accepts "2026-12-11" or "Dec 11".
const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})[Tt\s](\d{2}):(\d{2}):(\d{2})(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
const dateTime: Check = (v, p) => {
  const m = typeof v === 'string' ? RFC3339.exec(v) : null;
  const [mo, d, h, mi, s] = m ? m.slice(2, 7).map(Number) : [];
  const ok = m && mo! >= 1 && mo! <= 12 && d! >= 1 && d! <= 31 && h! <= 23 && mi! <= 59 && s! <= 60 && !Number.isNaN(Date.parse(v as string));
  return ok ? null : `${p} must be an RFC 3339 date-time`;
};
const nullable = (c: Check): Check => (v, p) => (v === null ? null : c(v, p));
const bool: Check = (v, p) => (typeof v === 'boolean' ? null : `${p} must be a boolean`);
const num = (min = -Infinity, max = Infinity, integer = false): Check => (v, p) =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max && (!integer || Number.isInteger(v))
    ? null
    : `${p} must be ${integer ? 'an integer' : 'a number'} in [${min}, ${max}]`;
const oneOf = (values: string[]): Check => (v, p) => (values.includes(v as string) ? null : `${p} must be one of ${values.join(', ')}`);
const strArray = (minItems = 0): Check => (v, p) =>
  Array.isArray(v) && v.length >= minItems && v.every((x) => typeof x === 'string') ? null : `${p} must be a list of at least ${minItems} strings`;

function object(fields: Record<string, Check>, required: string[], closed = true): Check {
  return (v, p) => {
    if (!isObj(v)) return `${p} must be an object`;
    for (const r of required) if (!(r in v)) return `${p}.${r} is missing`;
    for (const [k, val] of Object.entries(v)) {
      const check = fields[k];
      if (!check) {
        if (closed) return `${p}.${k} is not a known field`;
        continue;
      }
      const err = check(val, `${p}.${k}`);
      if (err) return err;
    }
    return null;
  };
}

const mapOf = (c: Check): Check => (v, p) => {
  if (!isObj(v)) return `${p} must be an object`;
  for (const [k, val] of Object.entries(v)) {
    const err = c(val, `${p}[${JSON.stringify(k)}]`);
    if (err) return err;
  }
  return null;
};

const settingsCheck = object(
  {
    chunkDurationSec: num(60, 840, true),
    chunkOverlapSec: num(0, 120, true),
    sessionGapSec: num(1, 300, true),
    minFreeHours: num(1),
    estimatedBytesPerHour: num(-Infinity, Infinity, true),
    postProcessingEnabled: bool,
    postProcessingModel: str,
    glossary: strArray(),
  },
  ['chunkDurationSec', 'chunkOverlapSec', 'sessionGapSec', 'minFreeHours', 'postProcessingEnabled', 'glossary'],
);

const fileCheck = object(
  {
    sizeBytes: num(0, Infinity, true),
    lastModifiedMs: num(-Infinity, Infinity, true),
    startedAt: dateTime,
    durationSec: num(0),
    status: oneOf(['pending', 'transcribed', 'skipped', 'error']),
    sessionId: nullable(str),
    transcribedAt: nullable(dateTime),
    outputFile: nullable(str),
    model: nullable(str),
    postProcessed: bool,
    errorMessage: nullable(str),
  },
  ['sizeBytes', 'lastModifiedMs', 'durationSec', 'status'],
);

const sessionCheck = object(
  { startedAt: dateTime, sourceFiles: strArray(1), outputFile: str, transcribedAt: dateTime },
  ['startedAt', 'sourceFiles', 'outputFile', 'transcribedAt'],
);

// The schema leaves `device` open to further fields; only the listed ones are checked.
const deviceCheck = object({ name: str, totalCapacityBytes: num(1, Infinity, true), filePattern: str }, [], false);

const stateCheck = object(
  {
    schemaVersion: (v, p) => (v === 1 ? null : `${p} must be 1`),
    updatedAt: dateTime,
    device: deviceCheck,
    settings: settingsCheck,
    files: mapOf(fileCheck),
    sessions: mapOf(sessionCheck),
  },
  ['schemaVersion', 'updatedAt', 'settings', 'files', 'sessions'],
);

export function validateState(x: unknown): { ok: true; state: State } | { ok: false; reason: string } {
  const err = stateCheck(x, 'state');
  return err ? { ok: false, reason: err } : { ok: true, state: x as State };
}

function pick<T extends object>(src: T, keys: (keyof T)[]): T {
  const out = {} as T;
  for (const k of keys) if (src[k] !== undefined) out[k] = src[k];
  return out;
}

const SETTINGS_KEYS: (keyof Settings)[] = [
  'chunkDurationSec', 'chunkOverlapSec', 'sessionGapSec', 'minFreeHours', 'estimatedBytesPerHour',
  'postProcessingEnabled', 'postProcessingModel', 'glossary',
];
const FILE_KEYS: (keyof FileRecord)[] = [
  'sizeBytes', 'lastModifiedMs', 'startedAt', 'durationSec', 'status', 'sessionId', 'transcribedAt',
  'outputFile', 'model', 'postProcessed', 'errorMessage',
];
const SESSION_KEYS: (keyof SessionRecord)[] = ['startedAt', 'sourceFiles', 'outputFile', 'transcribedAt'];

const mapValues = <A, B>(o: Record<string, A>, f: (a: A) => B) =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, f(v)]));

/** The state file's text. Every field is copied by name, so nothing else, such as an API key, reaches the file. */
export function serializeState(s: State): string {
  const out: State = {
    schemaVersion: 1,
    updatedAt: s.updatedAt,
    ...(s.device ? { device: pick(s.device, ['name', 'totalCapacityBytes', 'filePattern']) } : {}),
    settings: pick(s.settings, SETTINGS_KEYS),
    files: mapValues(s.files, (f) => pick(f, FILE_KEYS)),
    sessions: mapValues(s.sessions, (x) => pick(x, SESSION_KEYS)),
  };
  const check = validateState(out);
  if (!check.ok) throw new StateFileError(`refusing to write an invalid state: ${check.reason}`);
  return JSON.stringify(out, null, 2) + '\n';
}

async function readStateFile(dir: DirHandle): Promise<State | null> {
  let text: string;
  try {
    text = await (await (await dir.getFileHandle(STATE_FILE)).getFile()).text();
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
  // An empty file holds no state to protect: a first write that failed after creating the file leaves one.
  if (text.trim() === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new StateFileError(`${STATE_FILE} is not valid JSON`);
  }
  const check = validateState(parsed);
  if (!check.ok) throw new StateFileError(`${STATE_FILE} cannot be used: ${check.reason}`);
  return check.state;
}

export function micFolderStore(dir: DirHandle): StateStore {
  return {
    read: () => readStateFile(dir),
    async write(state) {
      // Re-read first: a file this app cannot read (newer version, foreign edits) must survive untouched.
      await readStateFile(dir);
      const text = serializeState(state);
      const handle = await dir.getFileHandle(STATE_FILE, { create: true });
      const w = await handle.createWritable();
      await w.write(text);
      await w.close();
    },
  };
}

const timeOf = (iso: string | null | undefined) => (iso ? Date.parse(iso) : -Infinity);
const later = (a: FileRecord, b: FileRecord) => (timeOf(b.transcribedAt) > timeOf(a.transcribedAt) ? b : a);

/** Per file and session, the record with the later `transcribedAt` wins; ties keep the mic's. */
function mergeStates(mic: State | null, local: State | null): State | null {
  if (!mic || !local) return mic ?? local;
  const files = { ...mic.files };
  for (const [k, v] of Object.entries(local.files)) files[k] = files[k] ? later(files[k]!, v) : v;
  const sessions = { ...mic.sessions };
  for (const [k, v] of Object.entries(local.sessions)) {
    const m = sessions[k];
    if (!m || Date.parse(v.transcribedAt) > Date.parse(m.transcribedAt)) sessions[k] = v;
  }
  return { ...mic, files, sessions };
}

export function fallbackStore(mic: DirHandle, dbName: string): StateStore {
  return {
    async read() {
      const local = (await idbRequest(dbName, 'state', 'readonly', (s) => s.get('state'))) as State | undefined;
      return mergeStates(await readStateFile(mic), local ?? null);
    },
    async write(state) {
      const clean = JSON.parse(serializeState(state)) as State;
      await idbRequest(dbName, 'state', 'readwrite', (s) => s.put(clean, 'state'));
    },
  };
}

/** What reconciliation needs to know of a recording file on the mic to create its record. */
export interface MicFileInfo {
  sizeBytes: number;
  lastModifiedMs: number;
  durationSec: number;
}

/** A transcript in the folder, and what it covers. */
export interface TranscriptFile extends ParsedTranscript {
  fileName: string;
  /** Has no bytes. A failed write leaves such a file, and it is no transcript. */
  isEmpty: boolean;
}

/**
 * Reads the transcripts folder. Only `*_transkript.md` files count. One that cannot be read fails the whole read,
 * because what it covers would then count as not transcribed; the error names it.
 */
export async function readTranscripts(workspace: DirHandle): Promise<TranscriptFile[]> {
  const found: TranscriptFile[] = [];
  const unreadable: string[] = [];
  for await (const fileName of workspace.keys()) {
    if (!fileName.endsWith('_transkript.md')) continue;
    try {
      const file = await (await workspace.getFileHandle(fileName)).getFile();
      found.push({ fileName, isEmpty: file.size === 0, ...parseTranscript(await file.text()) });
    } catch (e) {
      // Deleted since the folder was listed.
      if (!isNotFound(e)) unreadable.push(`${fileName} (${errorText(e)})`);
    }
  }
  if (unreadable.length) throw new Error(unreadable.join(', '));
  return found;
}

/**
 * Brings the records in line with the transcripts in the folder.
 *
 * It marks every recording that a transcript covers as transcribed. This is how a status arrives that the state
 * file lacks:
 * - a transcript written on another device, which reached this one through the workspace's Git repository,
 *   when that device could not write the mic's state file;
 * - a transcript written just before a crash, when the state write after it never happened.
 *
 * A record that is transcribed already names its transcript:
 * - It is in the folder and covers the recording: the record stays.
 * - It is in the folder and no longer covers the recording, as after its section was deleted: the status is taken
 *   back.
 * - It is not in the folder: the record stays, because the user may have moved the file.
 *
 * In the last two cases a transcript that covers the recording and that the state has no session of takes its place:
 * the file was renamed. One that the state knows does not. The microphone uses file names again while its clock is not
 * set, so a known file can hold an earlier recording of the same name.
 *
 * Taking a status back matters because the cleanup would otherwise delete a recording whose words are in no file.
 *
 * A covered file without a record gets one when `micFiles` names it. Where the transcript notes missing words, the
 * record gets a note too, so the cleanup asks before deleting the recording.
 */
export function reconcileFromTranscripts(transcripts: TranscriptFile[], state: State, micFiles: Record<string, MicFileInfo> = {}): State {
  const inFolder = new Set(transcripts.map((t) => t.fileName));
  type Cover = { transcript: TranscriptFile; hasNotes: boolean };
  const covers = new Map<string, Cover[]>();
  for (const transcript of transcripts) {
    for (const { name, hasNotes } of transcript.sources) covers.set(name, [...(covers.get(name) ?? []), { transcript, hasNotes }]);
  }
  const known = new Set(Object.values(state.sessions).map((s) => s.outputFile));
  const files = { ...state.files };
  const takenBack = new Set<string>();
  const mark = (rec: MicFileInfo, covering: Cover[]): FileRecord => {
    // Of several transcripts, one that has all the words.
    const { transcript: t, hasNotes } = covering.find((c) => !c.hasNotes) ?? covering[0]!;
    const errorMessage = hasNotes ? `${t.fileName} has coverage notes; parts of the recording may be missing from it.` : null;
    return { ...rec, status: 'transcribed', outputFile: t.fileName, model: t.model, errorMessage };
  };

  for (const [name, rec] of Object.entries(files)) {
    if (rec.status !== 'transcribed' || !rec.outputFile) continue;
    const covering = covers.get(name) ?? [];
    if (covering.some((c) => c.transcript.fileName === rec.outputFile)) continue;
    const renamed = covering.filter((c) => !known.has(c.transcript.fileName));
    if (renamed.length) files[name] = mark(rec, renamed);
    else if (inFolder.has(rec.outputFile)) {
      files[name] = { ...rec, status: 'pending', sessionId: null, transcribedAt: null, outputFile: null, model: null, errorMessage: null };
      takenBack.add(name);
    }
  }
  for (const [name, covering] of covers) {
    const rec = files[name] ?? micFiles[name];
    if (rec && files[name]?.status !== 'transcribed' && !takenBack.has(name)) files[name] = mark(rec, covering);
  }
  return { ...state, files };
}
