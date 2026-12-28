// Groups the mic's recording files into sessions. The mic starts a new file every 30 minutes of a continuous
// recording, so one meeting is several files whose start follows the previous file's end within seconds.

export interface RecordingFile {
  name: string;
  sizeBytes: number;
  lastModifiedMs: number;
  durationSec: number;
}

export interface PlacedFile extends RecordingFile {
  startedAtMs: number;
  endedAtMs: number;
}

/** Consecutive recording files that become one transcript. */
export interface Session {
  /** The local start as YYYY-MM-DD_HH-MM, with _2, _3 … for further sessions starting in the same minute. */
  id: string;
  startedAtMs: number;
  endedAtMs: number;
  files: PlacedFile[];
}

/**
 * Whether a file name matches the user's glob pattern (`*` matches anything, case-insensitive).
 * Dual-recording `_processed` copies and Chromium's `.crswap` write files never count, whatever the pattern.
 */
export function isRecordingFile(name: string, pattern: string): boolean {
  if (/_processed/i.test(name) || /\.crswap$/i.test(name)) return false;
  const regex = new RegExp(`^${pattern.split('*').map(escapeRegExp).join('.*')}$`, 'i');
  return regex.test(name);
}

const escapeRegExp = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

/** The start time encoded in a name like `audio_261211_143000_…`, read as the browser's local time. */
export function nameTimestampMs(name: string): number | null {
  const m = /(\d{2})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/.exec(name);
  if (!m) return null;
  const [yy, mo, dd, hh, mi, ss] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  const date = new Date(2000 + yy, mo - 1, dd, hh, mi, ss);
  // Date rolls invalid fields over (month 13 becomes January); a rolled-over date means no timestamp.
  if (date.getMonth() !== mo - 1 || date.getDate() !== dd || date.getHours() !== hh || date.getMinutes() !== mi) {
    return null;
  }
  return date.getTime();
}

/** False for a time before 2020, which means that the microphone's clock was not set. */
export const hasDate = (ms: number) => new Date(ms).getFullYear() >= 2020;

function place(file: RecordingFile): PlacedFile {
  const durationMs = file.durationSec * 1000;
  const startedAtMs = nameTimestampMs(file.name) ?? file.lastModifiedMs - durationMs;
  return { ...file, startedAtMs, endedAtMs: startedAtMs + durationMs };
}

const pad = (n: number) => String(n).padStart(2, '0');

function minuteId(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}`;
}

function makeSession(files: PlacedFile[], id = minuteId(files[0]!.startedAtMs)): Session {
  const sorted = [...files].sort((a, b) => a.startedAtMs - b.startedAtMs || a.name.localeCompare(b.name));
  return {
    id,
    startedAtMs: sorted[0]!.startedAtMs,
    endedAtMs: Math.max(...sorted.map((f) => f.endedAtMs)),
    files: sorted,
  };
}

/** Sessions newest first. A file joins the previous one's session when the gap between them is at most `gapSec`. */
export function groupSessions(files: RecordingFile[], gapSec: number): Session[] {
  const placed = files.map(place).sort((a, b) => a.startedAtMs - b.startedAtMs || a.name.localeCompare(b.name));
  const groups: PlacedFile[][] = [];
  for (const f of placed) {
    const group = groups[groups.length - 1];
    const prev = group?.[group.length - 1];
    if (group && prev && f.startedAtMs - prev.endedAtMs <= gapSec * 1000) group.push(f);
    else groups.push([f]);
  }

  const taken = new Map<string, number>();
  const sessions = groups.map((g) => {
    const base = minuteId(g[0]!.startedAtMs);
    const n = (taken.get(base) ?? 0) + 1;
    taken.set(base, n);
    return makeSession(g, n === 1 ? base : `${base}_${n}`);
  });
  return sessions.reverse();
}

/** Files of one recording can overlap by a moment: names carry whole seconds, and lengths are rounded. */
const OVERLAP_TOLERANCE_SEC = 5;

/**
 * The names of the session's files that hold the same time as another one, such as a mono and a stereo file of
 * one recording. Files are transcribed one after another, so speech in both appears twice in the transcript.
 */
export function overlappingFiles(s: Session): string[] {
  const names = new Set<string>();
  /** Of the files so far, the one that ends last. */
  let latest: PlacedFile | undefined;
  for (const f of s.files) {
    if (latest && latest.endedAtMs - f.startedAtMs > OVERLAP_TOLERANCE_SEC * 1000) names.add(latest.name).add(f.name);
    if (!latest || f.endedAtMs > latest.endedAtMs) latest = f;
  }
  return [...names];
}

/** One session holding both sessions' files, under the id of the one that starts first. */
export function mergeSessions(a: Session, b: Session): Session {
  const first = a.startedAtMs <= b.startedAtMs ? a : b;
  return makeSession([...a.files, ...b.files], first.id);
}

/** Two sessions: the files before `atFile`, and `atFile` with the files after it. */
export function splitSession(s: Session, atFile: string): [Session, Session] {
  const i = s.files.findIndex((f) => f.name === atFile);
  if (i < 0) throw new Error(`${atFile} is not in session ${s.id}`);
  if (i === 0) throw new Error(`cannot split session ${s.id} at its first file`);
  return [makeSession(s.files.slice(0, i), s.id), makeSession(s.files.slice(i))];
}

/** The session without `name`. The id stays, so state and transcript keep referring to the same session. */
export function excludeFile(s: Session, name: string): Session {
  const files = s.files.filter((f) => f.name !== name);
  if (files.length === s.files.length) throw new Error(`${name} is not in session ${s.id}`);
  if (files.length === 0) throw new Error(`excluding ${name} would leave session ${s.id} empty`);
  return makeSession(files, s.id);
}
