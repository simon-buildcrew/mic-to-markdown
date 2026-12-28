// A fake transcriber for a recorded two-person conversation, with the two ways gemini-transcribe-1 was seen to
// lose speech: refusing a request, and answering one with a stretch of words missing.
//
// The conversation: person A speaks for 20 s, then person B for 20 s, and so on, one word every 2 s of session
// audio, the word `w<second>`. Like Gemini, every request numbers its speakers anew and times its words with a
// small offset of its own.

import { GeminiError } from '../../src/core/geminiClient';
import { recordTranscript, transcribeRecording, writeTranscript, type FinishedTranscript, type PipelineDeps, type RecordingInput, type RecordingOptions } from '../../src/core/pipeline';
import { serializeState, type StateStore } from '../../src/core/stateStore';
import type { Word } from '../../src/core/transcript';
import type { Settings, State } from '../../src/core/types';
import type { Chunk } from '../../src/core/wavHeader';
import { parseWavHeader } from '../../src/core/wavHeader';
import { FakeDir } from './fakeDir';
import { buildWav } from './wav';

export const personAt = (audioSec: number) => (Math.floor(audioSec / 20) % 2 === 0 ? 'A' : 'B');

/** A recording of back-to-back files at 10 Hz, so wall-clock time equals audio time. */
export function recordingOf(fileSecs: number[]): RecordingInput {
  const start = new Date(2026, 11, 11, 9, 0, 0).getTime();
  let at = 0;
  const files = fileSecs.map((sec, i) => {
    const bytes = buildWav({ sampleRate: 10, frames: sec * 10 });
    const f = { name: `f${i}_orig.wav`, blob: new Blob([bytes]), header: parseWavHeader(bytes.buffer, bytes.length), startedAtMs: start + at * 1000 };
    at += sec;
    return f;
  });
  return { files };
}

/** What the app does with one recording: transcribe it, write it as a topic of its own and record its status. */
export async function transcribeToFile(
  recording: RecordingInput,
  settings: Settings,
  { deps, dir, store }: { deps: PipelineDeps; dir: FakeDir; store: StateStore },
  opts: RecordingOptions,
): Promise<string> {
  const finished: FinishedTranscript = { name: '', model: 'gemini-transcribe-1', recordings: [await transcribeRecording(recording, settings, deps, opts)], target: { kind: 'new' } };
  const written = await writeTranscript(finished, dir);
  await recordTranscript(finished, written, settings, store, new Date('2026-12-12T10:00:00.000Z'));
  return written.fileName;
}

export interface ConversationFaults {
  /** Refuse every request whose audio holds one of these session seconds. */
  refusedSecs?: number[];
  /** For a request, the stretch of session audio, [from, to), whose words it leaves out. */
  drop?: (request: { startSec: number; durationSec: number }) => [number, number] | undefined;
  /** Stretches of session audio, [from, to), where nobody speaks. */
  pauses?: [number, number][];
  /**
   * For a request, the HTTP status Gemini fails it with after its retries, such as 503. 429 and 5xx fail as
   * transient, as the client marks them.
   */
  fail?: (request: { startSec: number; durationSec: number }) => number | undefined;
}

/** Whether someone speaks at a session second, given the conversation's pauses. */
export const spokenAt = (sec: number, pauses: [number, number][] = []) => !pauses.some(([a, b]) => sec >= a && sec < b);

export function conversation(settings: Settings, faults: ConversationFaults = {}) {
  const requests: { startSec: number; durationSec: number; maxAttempts?: number }[] = [];
  const dir = new FakeDir();
  let state: State = { schemaVersion: 1, updatedAt: '2026-12-11T00:00:00.000Z', settings, files: {}, sessions: {} };
  const store: StateStore = {
    read: async () => structuredClone(state),
    write: async (s) => {
      state = JSON.parse(serializeState(s));
    },
  };
  const deps: PipelineDeps = {
    encode: async () => new Uint8Array([1]),
    transcribe: async (_mp3, chunk: Chunk, _signal, opts) => {
      const n = requests.length;
      const end = chunk.startSec + chunk.durationSec;
      requests.push({ startSec: chunk.startSec, durationSec: chunk.durationSec, maxAttempts: opts?.maxAttempts });
      const status = faults.fail?.({ startSec: chunk.startSec, durationSec: chunk.durationSec });
      if (status) throw new GeminiError(`Gemini API ${status}: high demand`, status, undefined, status === 429 || status >= 500);
      if ((faults.refusedSecs ?? []).some((s) => s >= chunk.startSec && s < end)) {
        throw new GeminiError('Gemini API 400: The model output could not be generated.', 400, 'safety');
      }
      const dropped = faults.drop?.({ startSec: chunk.startSec, durationSec: chunk.durationSec });
      const shift = (n % 3) * 0.1;
      const words: Word[] = [];
      for (let audio = Math.ceil(chunk.startSec / 2) * 2; audio < end; audio += 2) {
        if (dropped && audio >= dropped[0] && audio < dropped[1]) continue;
        if (!spokenAt(audio, faults.pauses)) continue;
        const person = personAt(audio) === 'A' ? 0 : 1;
        const t = audio - chunk.startSec + shift;
        words.push({ speaker: `spk:${(person + n) % 2}`, startSec: t, endSec: t + 0.5, text: `w${audio}` });
      }
      return words;
    },
  };
  return { deps, dir, store, requests, transcript: () => [...dir.files.values()][0]!, state: () => state };
}

const seconds = (clock: string) => clock.split(':').reduce((n, p) => n * 60 + Number(p), 0);

/** The transcript's words in order, each with its audio second and label, and its notes as stretches. */
export function readTranscript(text: string) {
  const words: { sec: number; label: string }[] = [];
  const notes: { fromSec: number; toSec: number; text: string }[] = [];
  for (const line of text.split('\n')) {
    const turn = line.match(/^\*\*\[[\d:]+\] R1-(S\d+):\*\* (.*)$/);
    if (turn) for (const w of turn[2]!.split(' ')) words.push({ sec: Number(w.slice(1)), label: turn[1]! });
    const note = line.match(/^> Note \[([\d:]+)\]: (.*)$/);
    if (note) {
      const len = note[2]!.match(/the next (\d+) s/);
      const from = seconds(note[1]!);
      notes.push({ fromSec: from, toSec: from + (len ? Number(len[1]) : 0), text: note[2]! });
    }
  }
  return { words, notes };
}
