// Reads and writes transcribe-state.json, the record of what has been transcribed, which lives on the mic so
// that every device the mic is plugged into sees it.
//
// Two stores:
// - micFolderStore: the mic folder is writable, the state file is read and written there.
// - fallbackStore: the mic folder is read-only (Android may refuse write access). The mic's file is still read;
//   this browser's own records go to IndexedDB and are shown together with it.

import { isNotFound, type DirHandle } from './fs';
import type { FileRecord, SessionRecord, Settings, State } from './types';

export const STATE_FILE = 'transcribe-state.json';

/** The state file exists but is not one this app may overwrite: unreadable, invalid, or a newer version. */
export class StateFileError extends Error {}

export interface StateStore {
  read(): Promise<State | null>;
  write(state: State): Promise<void>;
}

// ---- validation, mirroring transcribe-state.schema.json (spec section 8) ----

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
    chunkOverlapSec: num(0, 30, true),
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

// ---- serialization: copy known fields by name, so nothing else (an API key) can reach the file ----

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

// ---- stores ----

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

function openDb(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('state');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbRequest<T>(db: IDBDatabase, mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = run(db.transaction('state', mode).objectStore('state'));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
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
  const db = openDb(dbName);
  return {
    async read() {
      const local = (await idbRequest(await db, 'readonly', (s) => s.get('state'))) as State | undefined;
      return mergeStates(await readStateFile(mic), local ?? null);
    },
    async write(state) {
      const clean = JSON.parse(serializeState(state)) as State;
      await idbRequest(await db, 'readwrite', (s) => s.put(clean, 'state'));
    },
  };
}

// ---- status from transcripts in the workspace folder ----

/** The `source_files` list from a transcript's YAML front matter, as `renderMarkdown` writes it. */
function sourceFiles(markdown: string): { sources: string[]; model: string | null } {
  const fm = /^---\n([\s\S]*?)\n---/.exec(markdown);
  if (!fm) return { sources: [], model: null };
  const block = /^source_files:\n((?:[ \t]+- .*\n?)*)/m.exec(fm[1]! + '\n');
  const sources = block ? [...block[1]!.matchAll(/- (.+)/g)].map((m) => m[1]!.trim()) : [];
  const model = /^model:\s*(.+)$/m.exec(fm[1]!)?.[1]?.trim() ?? null;
  return { sources, model };
}

/** What reconciliation needs to know of a recording file on the mic to create its record. */
export interface MicFileInfo {
  sizeBytes: number;
  lastModifiedMs: number;
  durationSec: number;
}

/**
 * Marks every recording that a transcript in the workspace lists as transcribed. This is how a status arrives
 * that the state file lacks:
 * - a transcript written on another device, which reached this one through the workspace's Git repository,
 *   when that device could not write the mic's state file;
 * - a transcript written just before a crash, when the state write after it never happened.
 *
 * A listed file without a record gets one when `micFiles` names it. A transcript with coverage notes marks its
 * files with a note too, so the cleanup asks before deleting them. Only `*_transkript.md` files are read.
 */
export async function reconcileFromTranscripts(workspace: DirHandle, state: State, micFiles: Record<string, MicFileInfo> = {}): Promise<State> {
  const files = { ...state.files };
  for await (const name of workspace.keys()) {
    if (!name.endsWith('_transkript.md')) continue;
    const text = await (await (await workspace.getFileHandle(name)).getFile()).text();
    const { sources, model } = sourceFiles(text);
    const errorMessage = /^> Note \[/m.test(text) ? `${name} has coverage notes; parts of the recording may be missing from it.` : null;
    for (const src of sources) {
      const rec = files[src];
      if (rec && rec.status !== 'transcribed') files[src] = { ...rec, status: 'transcribed', outputFile: name, model, errorMessage };
      else if (!rec && micFiles[src]) files[src] = { ...micFiles[src], status: 'transcribed', outputFile: name, model, errorMessage };
    }
  }
  return { ...state, files };
}
