// The transcript files: writes a topic's file, reads back what a file covers, and adds or replaces one recording
// in it. A file belongs to the user as soon as it is written, so nothing here changes a byte it need not change.
//
// A topic file has YAML front matter, a table of its recordings, and one `##` section per recording with its
// `Source:` lines, one `**[hh:mm:ss] R1-S1:** text` line per speaker turn, and a `> Note [hh:mm:ss]:` line where
// words are missing. The `Source:` lines alone say which recordings the file covers.

import { hasDate } from './sessionGrouper';
import type { SpeakerLink, Word } from './transcript';

export interface TranscriptSession {
  id: string;
  startedAtMs: number;
  endedAtMs: number;
  sourceFiles: string[];
}

export interface TranscriptMeta {
  model: string;
  postProcessed: boolean;
  links: SpeakerLink[];
  /** Notes placed into the transcript at the given session time, such as a chunk that ends in silence. */
  warnings: { atSec: number; text: string }[];
}

/** A speaker's words are one turn unless they pause for longer than this. */
const TURN_PAUSE_SEC = 10;

const pad = (n: number) => String(n).padStart(2, '0');

function clock(sec: number): string {
  const s = Math.floor(sec);
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

/** Local time with its UTC offset, e.g. 2026-12-11T09:00:00+01:00. */
function localIso(ms: number): string {
  const d = new Date(ms);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`
  );
}

function describeLink(l: SpeakerLink): string {
  const how =
    l.via === 'vote'
      ? `vote, ${l.votes} of ${l.words} overlap words`
      : l.via === 'elimination'
        ? 'elimination: the only speaker left on each side'
        : 'new label; may be a speaker who already has one';
  return `  - "chunk ${l.chunkIndex + 1}: ${l.speaker} = ${l.label} (${how})"`;
}

export const transcriptFileName = (sessionId: string) => `${sessionId}_transkript.md`;

export function renderMarkdown(s: TranscriptSession, words: Word[], meta: TranscriptMeta): { fileName: string; text: string } {
  const start = new Date(s.startedAtMs);
  const lines = [
    '---',
    `date: ${localIso(s.startedAtMs)}`,
    `duration_sec: ${Math.round((s.endedAtMs - s.startedAtMs) / 1000)}`,
    `model: ${meta.model}`,
    'mode: verbatim',
    `post_processed: ${meta.postProcessed}`,
    'source_files:',
    ...s.sourceFiles.map((f) => `  - ${f}`),
    'speaker_labels: session-wide; S1, S2, ... are linked across chunks through their overlap',
    ...(meta.links.length ? ['speaker_links:', ...meta.links.map(describeLink)] : []),
    '---',
    '',
    `# Transcript ${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())} ${pad(start.getHours())}:${pad(start.getMinutes())}`,
    '',
  ];

  type Turn = { speaker: string; startSec: number; lastSec: number; text: string[] };
  const turns: Turn[] = [];
  for (const w of words) {
    const t = turns[turns.length - 1];
    if (t && t.speaker === w.speaker && w.startSec - t.lastSec <= TURN_PAUSE_SEC) {
      t.text.push(w.text);
      t.lastSec = w.endSec;
    } else {
      turns.push({ speaker: w.speaker, startSec: w.startSec, lastSec: w.endSec, text: [w.text] });
    }
  }

  const warnings = [...meta.warnings].sort((a, b) => a.atSec - b.atSec);
  const flushWarnings = (beforeSec: number) => {
    while (warnings.length && warnings[0]!.atSec < beforeSec) {
      const n = warnings.shift()!;
      lines.push(`> Note [${clock(n.atSec)}]: ${n.text}`, '');
    }
  };
  for (const t of turns) {
    flushWarnings(t.startSec);
    lines.push(`**[${clock(t.startSec)}] ${t.speaker}:** ${t.text.join(' ')}`, '');
  }
  flushWarnings(Infinity);

  return { fileName: transcriptFileName(s.id), text: lines.join('\n') };
}

/** One transcribed recording, as a topic file shows it. Times in `words` and `warnings` count from its start. */
export interface TopicRecording {
  startedAtMs: number;
  endedAtMs: number;
  files: { name: string }[];
  /** Speakers are S1, S2, ... within the recording; the file puts the recording's number before them. */
  words: Word[];
  links: SpeakerLink[];
  warnings: { atSec: number; text: string }[];
}

export interface TopicMeta {
  /** Empty for a topic without a name. */
  name: string;
  model: string;
}

/** A file that a recording cannot be added to, or replaced in, without risking what the file holds. */
export class NotExtendableError extends Error {}

const FORMAT = 'topic-1';
/** Names two labels as examples, which `nextNumber` must not take for labels of the file. */
const INTRO = [
  'Each recording has its own section. Speakers are not matched between recordings: R1-S1 and R2-S1 can be the same',
  'person or two different ones. Times count from the start of the recording.',
];
const COLUMNS = ['Recording', 'Date', 'Time', 'Length'];
const UNDATED_TITLE = 'Transcript without a date';

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const dayOf = (ms: number) => localIso(ms).slice(0, 10);
const minuteOf = (ms: number) => localIso(ms).slice(11, 16);

export function lengthText(sec: number): string {
  if (sec < 59.5) return `${Math.round(sec)} s`;
  const min = Math.round(sec / 60);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

/** By time. A recording without a date comes last, since the time it carries is false. */
const inOrder = <T extends { startedAtMs: number }>(recordings: T[]): T[] =>
  [...recordings].sort((a, b) => Number(hasDate(b.startedAtMs)) - Number(hasDate(a.startedAtMs)) || a.startedAtMs - b.startedAtMs);

function titleOf(name: string, startedAtMs: number): string {
  return oneLine(name) || (hasDate(startedAtMs) ? `Transcript ${dayOf(startedAtMs)} ${minuteOf(startedAtMs)}` : UNDATED_TITLE);
}

/** The name a topic was given, from its file's title; empty when the title is the one of a topic without a name. */
export const nameFromTitle = (title: string | null) => (!title || title === UNDATED_TITLE || /^Transcript \d{4}-\d\d-\d\d \d\d:\d\d$/.test(title) ? '' : title);

function fileNamePart(name: string): string {
  return name
    .normalize('NFC')
    .toLowerCase()
    .replace(/[äöüß]/g, (c) => ({ ä: 'ae', ö: 'oe', ü: 'ue', ß: 'ss' })[c]!)
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 61)
    .replace(/^-/, '')
    .slice(0, 60)
    .replace(/-$/, '');
}

/** The name of a new topic file; `n` counts on from 2 when the folder has the names before it. */
export function topicFileName(topic: TopicMeta, recordings: { startedAtMs: number }[], n = 1): string {
  const start = inOrder(recordings)[0]!.startedAtMs;
  const parts = [`${dayOf(start)}_${minuteOf(start).replace(':', '-')}`, fileNamePart(topic.name), n > 1 ? String(n) : ''];
  return `${parts.filter(Boolean).join('_')}_transkript.md`;
}

const span = (r: TopicRecording) => `${minuteOf(r.startedAtMs)} to ${minuteOf(r.endedAtMs)}`;

function tableRow(n: number, r: TopicRecording): string {
  const [date, time] = hasDate(r.startedAtMs) ? [dayOf(r.startedAtMs), span(r)] : ['unknown', 'unknown'];
  return `| ${n} | ${date} | ${time} | ${lengthText((r.endedAtMs - r.startedAtMs) / 1000)} |`;
}

/** The lines of a recording's section, from its heading to its last line of text. */
function sectionLines(n: number, r: TopicRecording): string[] {
  const label = (speaker: string) => `R${n}-${speaker}`;
  const links = r.links.map((l) => {
    const how =
      l.via === 'vote'
        ? `vote, ${l.votes} of ${l.words} overlap words`
        : l.via === 'elimination'
          ? 'elimination: the only speaker left on each side'
          : 'new label; may be a speaker who already has one';
    return `part ${l.chunkIndex + 1}: ${l.speaker} = ${label(l.label)} (${how})`;
  });
  const lines = [
    `## Recording ${n}: ${hasDate(r.startedAtMs) ? `${dayOf(r.startedAtMs)}, ${span(r)}` : 'date and time unknown'}`,
    '',
    ...r.files.map((f) => `Source: ${f.name}`),
    ...(links.length ? [`Speaker links: ${links.join('; ')}`] : []),
  ];

  const turns: { speaker: string; startSec: number; lastSec: number; text: string[] }[] = [];
  for (const w of r.words) {
    const t = turns[turns.length - 1];
    if (t && t.speaker === w.speaker && w.startSec - t.lastSec <= TURN_PAUSE_SEC) {
      t.text.push(w.text);
      t.lastSec = w.endSec;
    } else {
      turns.push({ speaker: w.speaker, startSec: w.startSec, lastSec: w.endSec, text: [w.text] });
    }
  }
  const warnings = [...r.warnings].sort((a, b) => a.atSec - b.atSec);
  const noteBefore = (sec: number) => {
    while (warnings.length && warnings[0]!.atSec < sec) {
      const note = warnings.shift()!;
      lines.push('', `> Note [${clock(note.atSec)}]: ${note.text}`);
    }
  };
  for (const t of turns) {
    noteBefore(t.startSec);
    // A line break inside a word would start a line that no longer belongs to the turn.
    lines.push('', `**[${clock(t.startSec)}] ${label(t.speaker)}:** ${oneLine(t.text.join(' '))}`);
  }
  noteBefore(Infinity);
  return lines;
}

/** The text of a new topic file. */
export function renderTopic(topic: TopicMeta, recordings: TopicRecording[]): string {
  const sorted = inOrder(recordings);
  const start = sorted[0]!.startedAtMs;
  const title = titleOf(topic.name, start);
  return [
    '---',
    // A JSON string is a valid YAML string, whatever the name holds.
    `title: ${JSON.stringify(title)}`,
    ...(hasDate(start) ? [`date: ${localIso(start)}`] : []),
    `model: ${topic.model}`,
    'mode: verbatim',
    'post_processed: false',
    `format: ${FORMAT}`,
    '---',
    '',
    `# ${title}`,
    '',
    ...INTRO,
    '',
    `| ${COLUMNS.join(' | ')} |`,
    `|${' --- |'.repeat(COLUMNS.length)}`,
    ...sorted.map((r, i) => tableRow(i + 1, r)),
    ...sorted.flatMap((r, i) => ['', ...sectionLines(i + 1, r)]),
    '',
  ].join('\n');
}

/** What a transcript in the folder covers. */
export interface ParsedTranscript {
  title: string | null;
  model: string | null;
  /** The recording files whose words it holds. `hasNotes`: the transcript says that words of the file are missing. */
  sources: { name: string; hasNotes: boolean }[];
  /** Whether a recording can be added to the file. */
  extendable: boolean;
}

interface Line {
  /** Without its line end. */
  text: string;
  start: number;
  /** Behind its line end. */
  end: number;
}

function linesOf(text: string, from: number): Line[] {
  const lines: Line[] = [];
  for (let start = from; start < text.length; ) {
    const lf = text.indexOf('\n', start);
    const end = lf < 0 ? text.length : lf + 1;
    lines.push({ text: text.slice(start, end).replace(/\r?\n$/, ''), start, end });
    start = end;
  }
  return lines;
}

/** A plain or quoted YAML string. */
function scalar(raw: string): string {
  const s = raw.trim();
  if (/^".*"$/s.test(s)) {
    try {
      return String(JSON.parse(s));
    } catch {
      return s.slice(1, -1);
    }
  }
  return /^'.*'$/s.test(s) ? s.slice(1, -1).replaceAll("''", "'") : s;
}

/** The `source_files` list, as this app wrote it or in the forms that YAML editors turn it into. */
function sourceFilesList(front: string): string[] {
  const flow = /^source_files:\s*\[/m.exec(front);
  if (flow) {
    const names: string[] = [];
    const item = /\s*("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,\]]*)\s*([,\]])/y;
    item.lastIndex = flow.index + flow[0].length;
    for (let m = item.exec(front); m; m = m[2] === ']' ? null : item.exec(front)) if (m[1]!.trim()) names.push(scalar(m[1]!));
    return names;
  }
  const block = /^source_files:[ \t]*\n((?:[ \t]*- .*(?:\n|$))*)/m.exec(front);
  return block ? [...block[1]!.matchAll(/^[ \t]*- (.+)$/gm)].map((m) => scalar(m[1]!)) : [];
}

const sourceOf = (line: string) => /^Source:[ \t]*(\S.*?\.wav)[ \t]*$/i.exec(line)?.[1];
const isNote = (line: string) => line.startsWith('> Note [');
const HAS_CONFLICT = /^(?:<{7}|>{7})(?: |\r?$)/m;

/** A text's front matter, with LF line ends, and where the text below it starts. */
function frontMatter(text: string): { front: string; bodyStart: number } {
  const m = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  return m ? { front: m[1]!.replaceAll('\r\n', '\n'), bodyStart: m[0].length } : { front: '', bodyStart: 0 };
}

export function parseTranscript(text: string): ParsedTranscript {
  const { front, bodyStart } = frontMatter(text);
  const field = (name: string) => {
    const m = new RegExp(`^${name}:[ \\t]*(\\S.*)$`, 'm').exec(front);
    return m ? scalar(m[1]!) : null;
  };
  const body = linesOf(text, bodyStart).map((l) => l.text);
  const title = field('title') ?? body.find((l) => l.startsWith('# '))?.slice(2).trim() ?? null;
  const model = field('model');
  const isTopic = field('format') === FORMAT;

  if (!isTopic) {
    const hasNotes = body.some(isNote);
    return { title, model, sources: sourceFilesList(front).map((name) => ({ name, hasNotes })), extendable: false };
  }

  const sources = new Map<string, boolean>();
  /** The files of the `Source:` lines above the current line, which a note there is about. */
  let group: string[] = [];
  let groupOpen = false;
  let noteAboveAll = false;
  for (const line of body) {
    const source = sourceOf(line);
    if (source) {
      if (!groupOpen) group = [];
      groupOpen = true;
      group.push(source);
      if (!sources.has(source)) sources.set(source, false);
    } else if (isNote(line)) {
      groupOpen = false;
      if (group.length === 0) noteAboveAll = true;
      for (const name of group) sources.set(name, true);
    } else if (/^(?:#+ |\*\*\[)/.test(line)) {
      // Only a heading or spoken words end a group: with a remark between two `Source:` lines, a note still is
      // about both files.
      groupOpen = false;
    }
  }
  return {
    title,
    model,
    sources: [...sources].map(([name, hasNotes]) => ({ name, hasNotes: hasNotes || noteAboveAll })),
    extendable: !HAS_CONFLICT.test(text),
  };
}

function requireExtendable(text: string): ParsedTranscript {
  const parsed = parseTranscript(text);
  if (HAS_CONFLICT.test(text)) throw new NotExtendableError('has unresolved Git conflicts');
  if (!parsed.extendable) throw new NotExtendableError('is not a topic file');
  return parsed;
}

/** Throws `NotExtendableError` when recordings with these files cannot be added to the text. */
export function checkExtendable(text: string, files: { name: string }[]): void {
  const { sources } = requireExtendable(text);
  const covered = files.find((f) => sources.some((s) => s.name === f.name));
  if (covered) throw new NotExtendableError(`already covers ${covered.name}`);
}

const lineEndOf = (text: string) => (/\r?\n/.exec(text)?.[0] === '\r\n' ? '\r\n' : '\n');
const cellsOf = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

/** The first table below the front matter: its header's cells and the lines of its rows. */
function firstTable(text: string): { header: string[]; delimiter: Line; rows: Line[] } | null {
  const lines = linesOf(text, frontMatter(text).bodyStart);
  const at = lines.findIndex((l, i) => /^\s*\|/.test(l.text) && /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/.test(lines[i + 1]?.text ?? ''));
  if (at < 0) return null;
  const rows = lines.slice(at + 2);
  const after = rows.findIndex((l) => !/^\s*\|/.test(l.text));
  return { header: cellsOf(lines[at]!.text), delimiter: lines[at + 1]!, rows: after < 0 ? rows : rows.slice(0, after) };
}

/**
 * One more than the highest number a recording of the file has: in a heading, in the table or in a speaker label.
 * Each of the three can be gone after an edit, and a number given twice would give two people one label.
 */
function nextNumber(text: string): number {
  const own = text.replace('R1-S1 and R2-S1 can', '');
  const marks = [
    /^#+ .*?\bRecording (\d{1,6})\b/gm,
    /^\*\*\[[\d:]+\] R(\d{1,6})-/gm,
    /\bR(\d{1,6})-S\d/g,
    // A row as `tableRow` writes it, also when a blank line has cut it off from the table.
    /^\| (\d{1,6}) \| \S+ \| (?:unknown|[\d:]+ to [\d:]+) \|/gm,
  ];
  const found = marks.flatMap((mark) => [...own.matchAll(mark)].map((m) => Number(m[1])));
  const table = firstTable(text);
  if (table && table.header[0] === COLUMNS[0]) found.push(...table.rows.map((r) => Number(/^\d{1,6}$/.exec(cellsOf(r.text)[0]!)?.[0] ?? 0)));
  return found.reduce((a, b) => Math.max(a, b), 0) + 1;
}

/**
 * The text with the recordings' sections at its end, and their rows in the table while it has the columns it was
 * written with. Every other byte stays.
 */
export function extendTopic(text: string, recordings: TopicRecording[]): string {
  checkExtendable(text, recordings.flatMap((r) => r.files));
  const eol = lineEndOf(text);
  const first = nextNumber(text);
  const added = inOrder(recordings).map((r, i) => ({ n: first + i, r }));
  let out = text.endsWith('\n') ? text : text + eol;

  const table = firstTable(out);
  if (table && table.header.join('|') === COLUMNS.join('|')) {
    const at = (table.rows[table.rows.length - 1] ?? table.delimiter).end;
    out = out.slice(0, at) + added.map(({ n, r }) => tableRow(n, r) + eol).join('') + out.slice(at);
  }
  for (const { n, r } of added) out += (/\n\r?\n$/.test(out) ? '' : eol) + sectionLines(n, r).join(eol) + eol;
  return out;
}

/** The section that holds the recording with these files, from its `##` heading to the next heading of its level or above. */
function sectionOf(text: string, files: { name: string }[]): { start: number; end: number } {
  requireExtendable(text);
  type Section = { start: number; end: number; hasHeading: boolean; sources: string[] };
  const { bodyStart } = frontMatter(text);
  const sections: Section[] = [{ start: bodyStart, end: bodyStart, hasHeading: false, sources: [] }];
  for (const l of linesOf(text, bodyStart)) {
    if (/^##? /.test(l.text)) sections.push({ start: l.start, end: l.end, hasHeading: l.text.startsWith('## '), sources: [] });
    const section = sections[sections.length - 1]!;
    section.end = l.end;
    const source = sourceOf(l.text);
    if (source) section.sources.push(source);
  }
  const names = files.map((f) => f.name);
  const own = sections.filter((s) => s.sources.some((x) => names.includes(x)));
  if (own.length === 0) throw new NotExtendableError('does not cover this recording');
  if (own.length > 1) throw new NotExtendableError('has this recording in more than one section');
  const { start, end, hasHeading, sources } = own[0]!;
  if (!hasHeading) throw new NotExtendableError('has no heading above the Source lines of this recording');
  if (sources.some((s) => !names.includes(s))) throw new NotExtendableError('has another recording in the same section');
  return { start, end };
}

/** The section that `replaceSection` would replace. */
export function sectionText(text: string, files: { name: string }[]): string {
  const { start, end } = sectionOf(text, files);
  return text.slice(start, end);
}

/** The text with a recording that was transcribed again in the place of its section, under its old number. */
export function replaceSection(text: string, recording: TopicRecording): string {
  const { start, end } = sectionOf(text, recording.files);
  const eol = lineEndOf(text);
  const old = text.slice(start, end);
  const n = /^## .*?\bRecording (\d{1,6})\b/.exec(old)?.[1] ?? /\bR(\d{1,6})-S\d/.exec(old)?.[1];
  const section = sectionLines(n ? Number(n) : nextNumber(text), recording).join(eol) + eol;
  return text.slice(0, start) + section + (end < text.length ? eol : '') + text.slice(end);
}
