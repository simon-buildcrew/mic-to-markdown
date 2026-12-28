// Renders a session's words as the Markdown transcript of spec section 9: YAML front matter, a heading, and
// one `**[hh:mm:ss] speaker:** text` line per speaker turn, timestamps counted from the session's start.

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
