// Transcribes one chunk with gemini-transcribe-1 over the Gemini Developer API's Interactions endpoint, straight
// from the browser (the endpoint answers CORS preflights). The request and response shapes follow
// https://aistudio.google.com/docs/transcribe; the audio goes inline as base64, which that page allows but shows
// no example of.

import type { Word } from './transcript';

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export const TRANSCRIBE_MODEL = 'gemini-transcribe-1';
const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/interactions';

/**
 * Attempts in all, the first included, unless the caller passes `maxAttempts`. 429, 5xx, network errors and an
 * unreadable body are retried; any other error is not. gemini-transcribe-1 answers 503 "high demand" to about
 * 45% of attempts, in spells of several minutes, so the attempts are spread over about 22 minutes.
 */
export const MAX_ATTEMPTS = 20;
/** The wait before the first retry; each later wait doubles up to MAX_BACKOFF_MS, plus up to a second of jitter. */
const BACKOFF_BASE_MS = 5000;
const MAX_BACKOFF_MS = 75_000;
/**
 * A 429 that asks for a longer wait than this is taken to be a quota no wait inside a session ends, and is not
 * retried. A per-day quota is also recognised by its quota id, since its error can name a delay of a second.
 */
const MAX_SERVER_DELAY_MS = 10 * 60_000;

export class GeminiError extends Error {
  constructor(
    message: string,
    /** The HTTP status; undefined when no complete answer came. */
    readonly status?: number,
    /** `error.code` of the response body when it is a word, such as `safety`; numeric codes repeat the status. */
    readonly code?: string,
    /**
     * The request failed for reasons of the moment (503, 429, the network) on every attempt, so a later request
     * of the same audio may succeed. False when the request or its answer is at fault, or a quota is used up.
     */
    readonly transient = false,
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

/** A request about to be repeated. `status` is the HTTP status it failed with, undefined when no complete answer came. */
export interface Retry {
  /** The number of the coming attempt; the first attempt is 1. */
  attempt: number;
  of: number;
  waitMs: number;
  status?: number;
}

export interface RetryEvents {
  /** Called before the wait for a further attempt. */
  onRetry?: (r: Retry) => void;
  /** Called after that wait, when the attempt is sent. */
  onRetryStart?: (r: Retry) => void;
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

/** `error` of a Gemini API error response, as far as the client reads it. */
interface ErrorBody {
  message?: string;
  code?: unknown;
  details?: { '@type'?: string; retryDelay?: string; violations?: { quotaId?: string }[] }[];
}

/**
 * The wait an error response asks for, in ms: a `RetryInfo` detail's `retryDelay` such as "37s", or else
 * "retry in 37s" in the message, as the Gemini API's quota errors carry.
 */
function serverDelayMs(error: ErrorBody | undefined): number | undefined {
  const info = error?.details?.find((d) => d['@type']?.endsWith('RetryInfo'))?.retryDelay;
  const m = (info && /^(\d+(?:\.\d+)?)s$/.exec(info)) || /retry in (\d+(?:\.\d+)?)s/i.exec(error?.message ?? '');
  return m ? Number(m[1]) * 1000 : undefined;
}

/** Whether a `QuotaFailure` detail names a per-day quota, such as `GenerateRequestsPerDayPerProjectPerModel-FreeTier`. */
function perDayQuota(error: ErrorBody | undefined): boolean {
  return !!error?.details?.some((d) => d['@type']?.endsWith('QuotaFailure') && d.violations?.some((v) => v.quotaId?.includes('PerDay')));
}

export async function transcribeChunk(
  mp3: Uint8Array,
  opts: TranscriptionOptions & { apiKey: string; signal?: AbortSignal; sleep?: (ms: number) => Promise<void>; maxAttempts?: number } & RetryEvents,
  fetchFn: FetchFn,
): Promise<Word[]> {
  const { signal, maxAttempts = MAX_ATTEMPTS } = opts;
  const sleep = opts.sleep ?? ((ms: number) => wait(ms, signal));
  const body = JSON.stringify(buildTranscriptionRequest(mp3, opts));
  let lastError: GeminiError | undefined;
  /** The wait the last error response asked for. */
  let asked: number | undefined;
  let retry: Retry | undefined;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) {
      const backoff = Math.min(BACKOFF_BASE_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS) + Math.random() * 1000;
      const waitMs = Math.max(backoff, asked ?? 0);
      retry = { attempt: attempt + 1, of: maxAttempts, waitMs, status: lastError?.status };
      opts.onRetry?.(retry);
      await sleep(waitMs);
      asked = undefined;
    }
    signal?.throwIfAborted();
    if (retry) opts.onRetryStart?.(retry);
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
      lastError = new GeminiError(`network error: ${String(e)}`, undefined, undefined, true);
      continue;
    }
    if (res.ok) {
      let body: unknown;
      try {
        body = await res.json();
      } catch (e) {
        if (signal?.aborted) throw signal.reason;
        // A body cut off mid-transfer: a network failure, retried and reported like one, so without the status 200.
        lastError = new GeminiError(`unreadable response body: ${String(e)}`, undefined, undefined, true);
        continue;
      }
      return parseTranscription(body);
    }
    const { detail, code, delay, perDay } = await res.text().then(
      (t) => {
        try {
          const error = (JSON.parse(t) as { error?: ErrorBody }).error;
          const code = typeof error?.code === 'string' ? error.code : undefined;
          return { detail: error?.message ?? t, code, delay: serverDelayMs(error), perDay: perDayQuota(error) };
        } catch {
          return { detail: t, code: undefined, delay: undefined, perDay: false };
        }
      },
      () => ({ detail: '', code: undefined, delay: undefined, perDay: false }),
    );
    const quota = res.status === 429 && (perDay || (delay ?? 0) > MAX_SERVER_DELAY_MS);
    const again = retryable(res.status) && !quota;
    lastError = new GeminiError(`Gemini API ${res.status}: ${detail}`, res.status, code, again);
    if (!again) throw lastError;
    asked = delay;
  }
  throw lastError!;
}
