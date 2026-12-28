// The texts of the screen that depend on what the model says.

import { lengthText } from '../core/markdown';
import type { Progress } from '../core/pipeline';
import { hasDate } from '../core/sessionGrouper';
import type { AppModel, Job } from './model';
import type { RecordingStatus } from './topics';

const format = (o: Intl.DateTimeFormatOptions) => {
  const f = new Intl.DateTimeFormat('en-GB', o);
  return (ms: number) => f.format(ms);
};
export const timeText = format({ hour: '2-digit', minute: '2-digit' });
export const dateText = format({ day: 'numeric', month: 'short', year: 'numeric' });
const weekday = format({ weekday: 'short' });
const dayMonth = format({ day: 'numeric', month: 'short' });
/** With the year only when it is not the current one. */
export const dayText = (ms: number) => `${weekday(ms)} ${new Date(ms).getFullYear() === new Date().getFullYear() ? dayMonth(ms) : dateText(ms)}`;
/** Which recording, by its start: "Mon 21 Dec, 08:57". */
export const recordingText = (ms: number) => (hasDate(ms) ? `${dayText(ms)}, ${timeText(ms)}` : 'a recording without a date');

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Like `lengthText`, without "0 min" after full hours. */
export const spanText = (sec: number) => lengthText(sec).replace(/ h 0 min$/, ' h');

export const STATUS: Record<RecordingStatus, string> = { pending: 'Not transcribed', transcribed: 'Transcribed', notes: 'Transcribed, gaps to check' };

/** A place in a recording: "12:30", or "1:02:30" after an hour. */
export function clockText(sec: number): string {
  const pad = (n: number) => String(Math.floor(n)).padStart(2, '0');
  return sec < 3600 ? `${Math.floor(sec / 60)}:${pad(sec % 60)}` : `${Math.floor(sec / 3600)}:${pad((sec % 3600) / 60)}:${pad(sec % 60)}`;
}

export function progressText(p: Progress | undefined): string {
  if (!p) return 'Starting';
  if (p.step === 'writing') return 'Writing the transcript';
  const what = p.step === 'encoding' ? 'Compressing' : 'Transcribing';
  const where = p.recordings > 1 ? `Recording ${p.recording} of ${p.recordings}: ` : '';
  return `${where}${what} part ${p.chunk} of ${p.of}${p.extra ? ' again, for a stretch Gemini left out' : ''}`;
}

/** How much of the topic is done, from 0 to 1. */
export function progressValue(p: Progress | undefined): number {
  if (!p) return 0;
  if (p.step === 'writing') return 1;
  return (p.recording - 1 + (p.chunk - 1 + (p.step === 'transcribing' ? 0.5 : 0)) / p.of) / p.recordings;
}

export function retryText(r: NonNullable<Job['retry']>): string {
  if (r.running) return `Attempt ${r.attempt} of ${r.of} is running.`;
  const why = r.status === undefined ? 'No connection to Gemini' : r.status === 429 ? 'Gemini’s request limit is reached' : r.status === 503 ? 'Gemini is busy' : `Gemini answered with error ${r.status}`;
  return `${why}. Waiting ${lengthText(r.waitMs / 1000)}, then attempt ${r.attempt} of ${r.of}.`;
}

/** What happens to the transcript that covers a recording when the job's recordings are transcribed again. */
export function questionText({ question, whyNew, fileName: f, recordings }: Job): { text: string; yes: string } {
  const one = recordings.length === 1;
  switch (question!.kind) {
    case 'replaceSection':
      return { text: `This recording is in ${f}. Transcribing it again replaces its section there and discards any edits in that section.`, yes: 'Replace it' };
    case 'replaceFile':
      return one
        ? { text: `This recording is in ${f}. Transcribing it again replaces that file and discards any edits in it.`, yes: 'Replace it' }
        : { text: `Transcribing the topic again sends its ${recordings.length} recordings again, replaces ${f} and discards any edits in it.`, yes: 'Replace it' };
    case 'extend':
      return { text: `${f} already lists a file of this topic and stays as it is. The topic’s new recordings are sent again.`, yes: 'Send them again' };
    case 'new': {
      const yes = 'Transcribe into a new file';
      if (whyNew === 'absent') return { text: `${f} is not in the transcripts folder. The recording is sent again into a new file.`, yes };
      if (whyNew === 'dropped') return { text: `${f} no longer has this recording and stays as it is. The recording is sent again into a new file.`, yes };
      return one
        ? { text: `${f} already lists a file of this recording and stays as it is. The recording is sent again, and the new transcript gets a file of its own.`, yes }
        : { text: `${f} already lists a file of this topic and stays as it is. All ${recordings.length} recordings are sent again, and the new transcript gets a file of its own.`, yes };
    }
  }
}

export function keptText({ finished, untilClosed }: ReturnType<AppModel['keptParts']>): string {
  const parts = `${finished} finished ${finished === 1 ? 'part is' : 'parts are'} kept`;
  return `${parts}${untilClosed ? ' only until you close this tab, because the browser could not store them' : ''}. Transcribing again continues from there.`;
}
