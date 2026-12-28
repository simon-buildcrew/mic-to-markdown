// The gaps of a transcript: stretches of a recording for which Gemini gave no words. A transcript has a
// `> Note [hh:mm:ss]: text` line for each of them, and the user can edit or delete that line.

import type { TranscriptNote } from '../core/markdown';

export interface Gap {
  /** The key of its recording, when that is in the folder and can be played. */
  recording?: string;
  /** The recording files that the note is about. */
  files: string[];
  /** Seconds on the clock since the recording started. Missing when the user has changed the time in the note. */
  atSec?: number;
  lengthSec?: number;
  reason: string;
}

/** Why there are no words, in plain words; for a text that the app did not write, the text. */
export function reasonOf(text: string): string {
  if (text.includes(', not sent again: Gemini refused')) return 'Gemini refused parts near here, so the app stopped asking. Words can be missing.';
  if (text.startsWith('Gemini refused')) return 'Gemini refused this part.';
  if (text.startsWith('Gemini did not answer')) return 'Gemini did not answer for this part.';
  if (/^(?:chunk \d+ has )?no words for the next/.test(text)) return 'Gemini returned no words here. It can be silence.';
  return text;
}

export function lengthOf(text: string): number | undefined {
  const m = /\bthe next (\d+) s\b/.exec(text);
  return m ? Number(m[1]) : undefined;
}

export const gapOf = ({ files, atSec, text }: TranscriptNote, recording: string | undefined): Gap => ({ recording, files, atSec, lengthSec: lengthOf(text), reason: reasonOf(text) });
