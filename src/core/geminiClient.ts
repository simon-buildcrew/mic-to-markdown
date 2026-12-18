// Transcribes one chunk with gemini-transcribe-1 over the Gemini Developer API's Interactions endpoint, straight
// from the browser (the endpoint answers CORS preflights). The request and response shapes follow
// https://aistudio.google.com/docs/transcribe; the audio goes inline as base64, which that page allows but shows
// no example of.

import type { Word } from './transcript';

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export const TRANSCRIBE_MODEL = 'gemini-transcribe-1';
const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/interactions';

/** Attempts in all, the first included. 429, 5xx and network errors are retried; any other error is not. */
const MAX_ATTEMPTS = 4;
/** The wait before the first retry; each later wait doubles, plus up to a second of jitter. */
const BACKOFF_BASE_MS = 2000;

export class GeminiError extends Error {
  constructor(
    message: string,
    /** The HTTP status, when the API answered at all. */
    readonly status?: number,
    /** `error.code` of the response body when it is a word, such as `safety`; numeric codes repeat the status. */
    readonly code?: string,
  ) {
    super(message);
  }
}

/**
 * Gemini declined to transcribe the audio because its output would contain words its policy blocks. Every
 * attempt on the same audio is refused again; shorter stretches of it often are not.
 */
export function isRefusal(e: unknown): boolean {
  return e instanceof GeminiError && e.status === 400 && e.code === 'safety';
}

/** btoa over slices: spreading a 7 MB array into String.fromCharCode at once overflows the call stack. */
export function base64(bytes: Uint8Array): string {
  const SLICE = 0x8000;
  let bin = '';
  for (let i = 0; i < bytes.length; i += SLICE) bin += String.fromCharCode(...bytes.subarray(i, i + SLICE));
  return btoa(bin);
}

export interface TranscriptionOptions {
  /** Names and terms the model should spell this way, at most 1000. */
  customVocabulary?: string[];
}

export function buildTranscriptionRequest(mp3: Uint8Array, opts: TranscriptionOptions) {
  const transcription_config: Record<string, unknown> = {
    mode: { type: 'verbatim', diarization_mode: 'speaker', timestamp_granularities: ['word'] },
  };
  if (opts.customVocabulary?.length) transcription_config.custom_vocabulary = opts.customVocabulary;
  return {
    model: TRANSCRIBE_MODEL,
    input: [{ type: 'audio', mime_type: 'audio/mp3', data: base64(mp3) }],
    generation_config: { transcription_config },
  };
}

/** "0.100s" to 0.1. */
function seconds(offset: unknown, field: string): number {
  const m = typeof offset === 'string' ? /^(\d+(?:\.\d+)?)s$/.exec(offset) : null;
  if (!m) throw new GeminiError(`word without a valid ${field}: ${JSON.stringify(offset)}`);
  return Number(m[1]);
}

interface Annotation {
  type?: string;
  text?: string;
  speaker?: string;
  start_offset?: unknown;
  end_offset?: unknown;
}

/** The words of a completed response, in the order the response lists them; speakers are ids like spk:0. */
export function parseTranscription(response: unknown): Word[] {
  const r = response as { status?: string; steps?: { content?: { annotations?: Annotation[] }[] }[] };
  if (r.status !== 'completed') throw new GeminiError(`transcription status is ${JSON.stringify(r.status)}, not "completed"`);
  const words: Word[] = [];
  for (const step of r.steps ?? [])
    for (const part of step.content ?? [])
      for (const a of part.annotations ?? []) {
        if (a.type !== 'word_info') continue;
        words.push({
          speaker: a.speaker ?? '',
          startSec: seconds(a.start_offset, 'start_offset'),
          endSec: seconds(a.end_offset, 'end_offset'),
          text: a.text ?? '',
        });
      }
  return words;
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  // An abort that happened before the listener exists fires no event, so it is checked here.
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(signal.reason);
    }, { once: true });
  });
}

const retryable = (status: number) => status === 429 || status >= 500;

export async function transcribeChunk(
  mp3: Uint8Array,
  opts: TranscriptionOptions & { apiKey: string; signal?: AbortSignal; sleep?: (ms: number) => Promise<void> },
  fetchFn: FetchFn,
): Promise<Word[]> {
  const { signal } = opts;
  const sleep = opts.sleep ?? ((ms: number) => wait(ms, signal));
  const body = JSON.stringify(buildTranscriptionRequest(mp3, opts));
  let lastError: GeminiError | undefined;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      await sleep(BACKOFF_BASE_MS * 2 ** (attempt - 1) + Math.random() * 1000);
    }
    signal?.throwIfAborted();
    let res: Response;
    try {
      res = await fetchFn(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': opts.apiKey },
        body,
        signal,
      });
    } catch (e) {
      if (signal?.aborted) throw signal.reason;
      lastError = new GeminiError(`network error: ${String(e)}`);
      continue;
    }
    if (res.ok) {
      let body: unknown;
      try {
        body = await res.json();
      } catch (e) {
        if (signal?.aborted) throw signal.reason;
        // A body cut off mid-transfer: a network failure, retried like one.
        lastError = new GeminiError(`unreadable response body: ${String(e)}`, res.status);
        continue;
      }
      return parseTranscription(body);
    }
    const { detail, code } = await res.text().then(
      (t) => {
        try {
          const error = (JSON.parse(t) as { error?: { message?: string; code?: unknown } }).error;
          return { detail: error?.message ?? t, code: typeof error?.code === 'string' ? error.code : undefined };
        } catch {
          return { detail: t, code: undefined };
        }
      },
      () => ({ detail: '', code: undefined }),
    );
    lastError = new GeminiError(`Gemini API ${res.status}: ${detail}`, res.status, code);
    if (!retryable(res.status)) throw lastError;
  }
  throw lastError!;
}
