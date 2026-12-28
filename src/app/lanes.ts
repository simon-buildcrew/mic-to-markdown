// Where the days, their lanes and the blocks in them go, as pure functions.

import { hasDate, type Session } from '../core/sessionGrouper';

export interface LaneRecording {
  key: string;
  session: Pick<Session, 'startedAtMs' | 'endedAtMs'>;
}

/** The hours that all lanes share. */
export interface Axis {
  from: number;
  to: number;
}

/** A recording in its lane, in pixels. */
export interface Block {
  key: string;
  x: number;
  w: number;
  row: number;
}

/** A recording of 2 seconds must stay easy to click. */
export const MIN_BLOCK_PX = 24;
const BLOCK_GAP_PX = 2;
const UNDATED_GAP_PX = 34;
const FOLD_BELOW_SEC = 120;

const HOUR_MS = 3600_000;
const secondsOf = ({ session: s }: LaneRecording) => (s.endedAtMs - s.startedAtMs) / 1000;
const hoursOf = ({ session: s }: LaneRecording) => (s.endedAtMs - s.startedAtMs) / HOUR_MS;
const byStart = (a: LaneRecording, b: LaneRecording) => a.session.startedAtMs - b.session.startedAtMs;

/** The time of day of a recording's start, in hours on the clock. */
export function clockOf({ session }: LaneRecording): number {
  const d = new Date(session.startedAtMs);
  return d.getHours() + d.getMinutes() / 60 + d.getSeconds() / 3600;
}

export function axis(recordings: LaneRecording[]): Axis {
  const dated = recordings.filter((r) => hasDate(r.session.startedAtMs));
  if (dated.length === 0) return { from: 8, to: 18 };
  const from = Math.floor(dated.reduce((min, r) => Math.min(min, clockOf(r)), 24));
  const to = Math.min(24, Math.ceil(dated.reduce((max, r) => Math.max(max, clockOf(r) + hoursOf(r)), 0)));
  return { from, to: Math.max(to, from + 1) };
}

/** For each item the first row where it stays `gap` away from every item before it. */
export function stackRows(items: { x: number; w: number }[], gap: number): number[] {
  const rows: { x: number; w: number }[][] = [];
  return items.map((it) => {
    let row = rows.findIndex((r) => r.every((o) => o.x + o.w + gap <= it.x || it.x + it.w + gap <= o.x));
    if (row < 0) row = rows.push([]) - 1;
    rows[row]!.push(it);
    return row;
  });
}

/** The blocks of a day's recordings. A recording that goes on after midnight ends at the edge of its lane. */
export function layoutDay(recordings: LaneRecording[], { from, to }: Axis, widthPx: number): Block[] {
  const hourPx = widthPx / (to - from);
  const placed = [...recordings].sort(byStart).map((r) => {
    const x = (clockOf(r) - from) * hourPx;
    const w = Math.max(MIN_BLOCK_PX, Math.min(hoursOf(r) * hourPx, widthPx - x));
    return { key: r.key, x: Math.max(0, Math.min(x, widthPx - w)), w };
  });
  const rows = stackRows(placed, BLOCK_GAP_PX);
  return placed.map((b, i) => ({ ...b, row: rows[i]! }));
}

/** The blocks of recordings without a date: one after another, because their times say nothing. */
export function layoutUndated(recordings: LaneRecording[], widthPx: number): Block[] {
  let x = 0;
  let row = 0;
  return [...recordings].sort(byStart).map((r) => {
    if (x > 0 && x + MIN_BLOCK_PX > widthPx) [x, row] = [0, row + 1];
    const block = { key: r.key, x, w: MIN_BLOCK_PX, row };
    x += MIN_BLOCK_PX + UNDATED_GAP_PX;
    return block;
  });
}

export interface Day<R extends LaneRecording> {
  /** YYYY-MM-DD, or `undated`. */
  id: string;
  dated: boolean;
  /** By start. */
  recordings: R[];
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Newest day first; the recordings without a date come last. A recording belongs to the day of its start. */
export function daysOf<R extends LaneRecording>(recordings: R[]): Day<R>[] {
  const days = new Map<string, Day<R>>();
  for (const r of [...recordings].sort(byStart)) {
    const d = new Date(r.session.startedAtMs);
    const dated = hasDate(r.session.startedAtMs);
    const id = dated ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : 'undated';
    const day = days.get(id) ?? { id, dated, recordings: [] };
    day.recordings.push(r);
    days.set(id, day);
  }
  return [...days.values()].sort((a, b) => Number(b.dated) - Number(a.dated) || (a.id < b.id ? 1 : -1));
}

/** Whether a day holds only short recordings, such as tests, that need not take room. */
export const canFold = (day: Day<LaneRecording>) => day.recordings.length > 1 && day.recordings.every((r) => secondsOf(r) < FOLD_BELOW_SEC);
