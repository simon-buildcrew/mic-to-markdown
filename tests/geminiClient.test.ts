import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import amiResponse from './fixtures/gemini-transcribe-ami-en2002a.json';
import { GeminiError, base64, buildTranscriptionRequest, isRefusal, parseTranscription, transcribeChunk, type FetchFn } from '../src/core/geminiClient';

// The first 60 words of a real response to AMI meeting EN2002a; the fixture's _source field says how it was made.
const AMI_RESPONSE = amiResponse as unknown as {
  steps: { content: { annotations: { start_offset: string }[] }[] }[];
};

// The response example from https://aistudio.google.com/docs/transcribe, "Parsing transcription output".
const DOC_EXAMPLE = {
  id: 'interactions/abc123xyz',
  status: 'completed',
  steps: [
    {
      id: 'step_001',
      type: 'model_output',
      content: [
        {
          type: 'text',
          text: 'Hello world',
          annotations: [
            { type: 'word_info', text: 'Hello', speaker: 'spk:0', language_code: 'en', start_offset: '0.100s', end_offset: '0.400s' },
            { type: 'word_info', text: 'world', speaker: 'spk:0', language_code: 'en', start_offset: '0.500s', end_offset: '0.800s' },
          ],
        },
      ],
    },
  ],
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function fakeFetch(responses: (Response | Error)[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    calls.push({ url: String(url), init: init! });
    const next = responses.shift();
    if (!next) throw new Error('no more responses');
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetchFn, calls };
}

const noSleep = async () => {};
const OPTS = { apiKey: 'test-key', sleep: noSleep };

describe('base64', () => {
  it('encodes known bytes exactly', () => {
    expect(base64(new Uint8Array([]))).toBe('');
    expect(base64(new Uint8Array([0xfb, 0xff]))).toBe('+/8=');
    expect(base64(new TextEncoder().encode('Mic to Markdown'))).toBe('TWljIHRvIE1hcmtkb3du');
  });

  it('round-trips 7 MB, the size of a 14-minute MP3, without overflowing the call stack', () => {
    for (const n of [1, 2, 3, 0x8001, 7_000_000]) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 7919) % 256);
      const back = Uint8Array.from(atob(base64(bytes)), (c) => c.charCodeAt(0));
      expect(back).toEqual(bytes);
    }
  });
});

describe('buildTranscriptionRequest', () => {
  it('asks for verbatim text with speakers and word timestamps, the audio inline', () => {
    const body = buildTranscriptionRequest(new Uint8Array([1, 2, 3]), {});
    expect(body).toEqual({
      model: 'gemini-transcribe-1',
      input: [{ type: 'audio', mime_type: 'audio/mp3', data: 'AQID' }],
      generation_config: {
        transcription_config: { mode: { type: 'verbatim', diarization_mode: 'speaker', timestamp_granularities: ['word'] } },
      },
    });
  });

  it('adds a vocabulary only when given', () => {
    const body = buildTranscriptionRequest(new Uint8Array([1]), { customVocabulary: ['Insta360'] });
    expect(body.generation_config.transcription_config).toMatchObject({ custom_vocabulary: ['Insta360'] });
  });
});

describe('parseTranscription', () => {
  it('reads the documented example into words with times in seconds', () => {
    expect(parseTranscription(DOC_EXAMPLE)).toEqual([
      { speaker: 'spk:0', startSec: 0.1, endSec: 0.4, text: 'Hello' },
      { speaker: 'spk:0', startSec: 0.5, endSec: 0.8, text: 'world' },
    ]);
  });

  // A real response writes whole seconds as "1s", with no fraction, which the documented example never shows.
  it('reads a real response, including offsets in whole seconds', () => {
    const words = parseTranscription(AMI_RESPONSE);
    expect(words).toHaveLength(60);
    expect(words[0]).toEqual({ speaker: 'spk:0', startSec: 1, endSec: 1.08, text: 'I' });
    const whole = AMI_RESPONSE.steps[0]!.content[0]!.annotations.filter((a) => !a.start_offset.includes('.'));
    expect(whole.length).toBeGreaterThan(0);
    for (const a of whole) expect(words).toContainEqual(expect.objectContaining({ startSec: Number(a.start_offset.slice(0, -1)) }));
    for (const w of words) expect(w.speaker).toMatch(/^spk:\d+$/);
  });

  it('reads words from every step and content part, skipping other annotations', () => {
    const two = structuredClone(DOC_EXAMPLE);
    two.steps.push({ ...structuredClone(DOC_EXAMPLE.steps[0]!), id: 'step_002' });
    (two.steps[1]!.content[0]!.annotations as object[]).push({ type: 'citation', text: 'x' });
    two.steps[1]!.content[0]!.annotations[0]!.speaker = 'spk:1';
    const words = parseTranscription(two);
    expect(words).toHaveLength(4);
    expect(words[2]).toMatchObject({ speaker: 'spk:1', text: 'Hello' });
  });

  it('refuses a response whose status is not completed', () => {
    expect(() => parseTranscription({ ...DOC_EXAMPLE, status: 'failed' })).toThrow(/failed/);
  });

  it('refuses words without times, since word timestamps were asked for', () => {
    const bad = structuredClone(DOC_EXAMPLE);
    delete (bad.steps[0]!.content[0]!.annotations[0] as { start_offset?: string }).start_offset;
    expect(() => parseTranscription(bad)).toThrow(/start_offset/);
  });

  it('refuses an offset that is not seconds with an s suffix', () => {
    const bad = structuredClone(DOC_EXAMPLE);
    bad.steps[0]!.content[0]!.annotations[0]!.start_offset = '100ms';
    expect(() => parseTranscription(bad)).toThrow(/100ms/);
  });
});

describe('transcribeChunk', () => {
  it('posts to the interactions endpoint with the key in a header, never in the URL', async () => {
    const f = fakeFetch([json(200, DOC_EXAMPLE)]);
    const words = await transcribeChunk(new Uint8Array([1]), OPTS, f.fetchFn);
    expect(words).toHaveLength(2);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
    expect(f.calls[0]!.url).not.toContain('test-key');
    expect(f.calls[0]!.init.method).toBe('POST');
    expect(new Headers(f.calls[0]!.init.headers).get('x-goog-api-key')).toBe('test-key');
  });

  it('retries 429, 5xx and network errors, and gives up after 20 attempts', async () => {
    const ok = fakeFetch([json(429, {}), json(503, {}), new TypeError('network'), json(200, DOC_EXAMPLE)]);
    await expect(transcribeChunk(new Uint8Array([1]), OPTS, ok.fetchFn)).resolves.toHaveLength(2);
    expect(ok.calls).toHaveLength(4);

    const fail = fakeFetch([...Array.from({ length: 20 }, () => json(503, {})), json(200, DOC_EXAMPLE)]);
    const err = await transcribeChunk(new Uint8Array([1]), OPTS, fail.fetchFn).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GeminiError);
    expect((err as GeminiError).status).toBe(503);
    expect(fail.calls).toHaveLength(20);
  });

  describe('with the jitter at zero', () => {
    beforeEach(() => void vi.spyOn(Math, 'random').mockReturnValue(0));
    afterEach(() => vi.restoreAllMocks());

    // The waits add up to 1,200 s; with a 503 taking 5.5 to 9 s to arrive, the 20 attempts span about 22 minutes.
    it('waits 5 s, doubling up to 75 s, before each of 19 retries', async () => {
      const waits: number[] = [];
      const f = fakeFetch([...Array.from({ length: 19 }, () => json(503, {})), json(200, DOC_EXAMPLE)]);
      await expect(transcribeChunk(new Uint8Array([1]), { ...OPTS, sleep: async (ms) => void waits.push(ms) }, f.fetchFn)).resolves.toHaveLength(2);
      expect(waits).toEqual([5000, 10000, 20000, 40000, ...Array.from({ length: 15 }, () => 75000)]);
      expect(waits.reduce((a, b) => a + b)).toBe(1_200_000);
    });

    it('reports each retry before its wait, with the reason and the wait it then sleeps', async () => {
      const log: unknown[] = [];
      const f = fakeFetch([json(503, {}), new TypeError('offline'), json(200, DOC_EXAMPLE)]);
      await transcribeChunk(
        new Uint8Array([1]),
        { ...OPTS, maxAttempts: 4, onRetry: (r) => void log.push(r), sleep: async (ms) => void log.push(ms) },
        f.fetchFn,
      );
      expect(log).toEqual([
        { attempt: 2, of: 4, waitMs: 5000, status: 503 },
        5000,
        { attempt: 3, of: 4, waitMs: 10000, status: undefined },
        10000,
      ]);
    });

    it('makes only as many attempts as asked', async () => {
      const waits: number[] = [];
      const f = fakeFetch(Array.from({ length: 5 }, () => json(503, {})));
      const err = await transcribeChunk(new Uint8Array([1]), { ...OPTS, maxAttempts: 4, sleep: async (ms) => void waits.push(ms) }, f.fetchFn).catch((e: unknown) => e);
      expect((err as GeminiError).status).toBe(503);
      expect(f.calls).toHaveLength(4);
      expect(waits).toEqual([5000, 10000, 20000]);
    });

    // The shape of a quota error from the Gemini API: a RetryInfo detail, and the same delay in the message.
    const quota = (delay: string) =>
      json(429, {
        error: {
          code: 429,
          message: `You exceeded your current quota. Please retry in ${delay}.`,
          status: 'RESOURCE_EXHAUSTED',
          details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: delay }],
        },
      });

    it('waits as long as a 429 asks, when that is longer than the backoff', async () => {
      const waits: number[] = [];
      const f = fakeFetch([quota('37s'), json(200, DOC_EXAMPLE)]);
      await transcribeChunk(new Uint8Array([1]), { ...OPTS, sleep: async (ms) => void waits.push(ms) }, f.fetchFn);
      expect(waits).toEqual([37000]);
    });

    it('reads the delay from the message when the 429 has no RetryInfo', async () => {
      const waits: number[] = [];
      const f = fakeFetch([json(429, { error: { code: 429, message: 'Quota exceeded. Please retry in 12.5s.' } }), json(200, DOC_EXAMPLE)]);
      await transcribeChunk(new Uint8Array([1]), { ...OPTS, sleep: async (ms) => void waits.push(ms) }, f.fetchFn);
      expect(waits).toEqual([12500]);
    });

    it('never waits less than the backoff when a response names a shorter delay', async () => {
      const waits: number[] = [];
      const f = fakeFetch([json(503, {}), quota('1s'), json(200, DOC_EXAMPLE)]);
      await transcribeChunk(new Uint8Array([1]), { ...OPTS, sleep: async (ms) => void waits.push(ms) }, f.fetchFn);
      expect(waits).toEqual([5000, 10000]);
    });

    it('waits a named delay only once, not again after a later error that names none', async () => {
      const waits: number[] = [];
      const f = fakeFetch([quota('37s'), new TypeError('network'), json(200, DOC_EXAMPLE)]);
      await transcribeChunk(new Uint8Array([1]), { ...OPTS, sleep: async (ms) => void waits.push(ms) }, f.fetchFn);
      expect(waits).toEqual([37000, 10000]);
    });

    it('waits out a long delay that a 503 names, rather than giving up', async () => {
      const waits: number[] = [];
      const f = fakeFetch([json(503, { error: { code: 503, message: 'busy', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '900s' }] } }), json(200, DOC_EXAMPLE)]);
      await expect(transcribeChunk(new Uint8Array([1]), { ...OPTS, sleep: async (ms) => void waits.push(ms) }, f.fetchFn)).resolves.toHaveLength(2);
      expect(waits).toEqual([900000]);
    });

    // A per-day quota error can name a delay of a second (seen on other Gemini models); its quota id tells it
    // from a per-minute one. No 429 from gemini-transcribe-1 has been recorded.
    it('fails at once, as not transient, when a 429 is for a per-day quota', async () => {
      const f = fakeFetch([
        json(429, {
          error: {
            code: 429,
            message: 'You exceeded your current quota. Please retry in 1s.',
            details: [
              { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] },
              { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '1s' },
            ],
          },
        }),
        json(200, DOC_EXAMPLE),
      ]);
      const err = await transcribeChunk(new Uint8Array([1]), OPTS, f.fetchFn).catch((e: unknown) => e);
      expect((err as GeminiError).transient).toBe(false);
      expect(f.calls).toHaveLength(1);
    });

    // A wait that long is taken to be a quota that no wait inside a session ends.
    it('fails at once, as not transient, when a 429 asks for more than 10 minutes', async () => {
      const f = fakeFetch([quota('3600s'), json(200, DOC_EXAMPLE)]);
      const err = await transcribeChunk(new Uint8Array([1]), OPTS, f.fetchFn).catch((e: unknown) => e);
      expect((err as GeminiError).status).toBe(429);
      expect((err as GeminiError).transient).toBe(false);
      expect(f.calls).toHaveLength(1);
    });
  });

  // `transient`: whether a later request of the same audio may succeed.
  it.each([
    { name: 'a 503 on every attempt', responses: () => Array.from({ length: 4 }, () => json(503, {})), transient: true },
    { name: 'a network error on every attempt', responses: () => Array.from({ length: 4 }, () => new TypeError('network')), transient: true },
    { name: 'an unreadable body on every attempt', responses: () => Array.from({ length: 4 }, () => new Response('{"st', { status: 200 })), transient: true },
    { name: 'a 400', responses: () => [json(400, { error: { code: 400, message: 'Invalid audio' } })], transient: false },
    { name: 'an answer that is not completed', responses: () => [json(200, { status: 'failed' })], transient: false },
  ])('marks $name as transient: $transient', async ({ responses, transient }) => {
    const f = fakeFetch(responses());
    const err = await transcribeChunk(new Uint8Array([1]), { ...OPTS, maxAttempts: 4 }, f.fetchFn).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GeminiError);
    expect((err as GeminiError).transient).toBe(transient);
  });

  it('fails at once on a 400 and carries the API message', async () => {
    const f = fakeFetch([json(400, { error: { code: 400, message: 'Invalid audio', status: 'INVALID_ARGUMENT' } })]);
    const err = await transcribeChunk(new Uint8Array([1]), OPTS, f.fetchFn).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GeminiError);
    expect((err as GeminiError).status).toBe(400);
    expect((err as Error).message).toContain('Invalid audio');
    expect(f.calls).toHaveLength(1);
  });

  // The body is the one gemini-transcribe-1 sent for a refused chunk of a recorded conversation (Santa Barbara
  // corpus SBC044), message shortened. Its code is a string; other errors carry the HTTP status as a number.
  it('reads a safety refusal as a refusal, after one attempt', async () => {
    const f = fakeFetch([json(400, { error: { message: 'The model output could not be generated. This output contains sensitive words.', code: 'safety' } })]);
    const err = await transcribeChunk(new Uint8Array([1]), OPTS, f.fetchFn).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GeminiError);
    expect((err as GeminiError).code).toBe('safety');
    expect(isRefusal(err)).toBe(true);
    expect(f.calls).toHaveLength(1);
  });

  it('does not read other 400s as a refusal', async () => {
    const f = fakeFetch([json(400, { error: { code: 400, message: 'Invalid audio', status: 'INVALID_ARGUMENT' } })]);
    const err = await transcribeChunk(new Uint8Array([1]), OPTS, f.fetchFn).catch((e: unknown) => e);
    expect((err as GeminiError).code).toBeUndefined();
    expect(isRefusal(err)).toBe(false);
    expect(isRefusal(new Error('safety'))).toBe(false);
  });

  it('does not retry once cancelled', async () => {
    const controller = new AbortController();
    const f = fakeFetch([json(503, {}), json(200, DOC_EXAMPLE)]);
    const sleep = async () => controller.abort();
    await expect(transcribeChunk(new Uint8Array([1]), { ...OPTS, sleep, signal: controller.signal }, f.fetchFn)).rejects.toThrow(/abort/i);
    expect(f.calls).toHaveLength(1);
  });

  it('retries a 200 response whose body is not JSON, as a connection cut mid-body leaves', async () => {
    const f = fakeFetch([new Response('{"status": "compl', { status: 200 }), json(200, DOC_EXAMPLE)]);
    await expect(transcribeChunk(new Uint8Array([1]), OPTS, f.fetchFn)).resolves.toHaveLength(2);
    expect(f.calls).toHaveLength(2);
  });

  it('names no HTTP status for an unreadable body, since the connection failed and not Gemini', async () => {
    const seen: (number | undefined)[] = [];
    const f = fakeFetch([new Response('{"st', { status: 200 }), new Response('{"st', { status: 200 })]);
    const err = await transcribeChunk(new Uint8Array([1]), { ...OPTS, maxAttempts: 2, onRetry: (r) => seen.push(r.status) }, f.fetchFn).catch((e: unknown) => e);
    expect(seen).toEqual([undefined]);
    expect((err as GeminiError).status).toBeUndefined();
  });

  it('reports the start of a repeated attempt after its wait, and none for the first attempt', async () => {
    const log: string[] = [];
    const f = fakeFetch([json(503, {}), json(200, DOC_EXAMPLE)]);
    const fetchFn: FetchFn = (url, init) => (log.push('request'), f.fetchFn(url, init));
    await transcribeChunk(
      new Uint8Array([1]),
      { ...OPTS, sleep: async () => void log.push('wait'), onRetry: (r) => log.push(`retry ${r.attempt}`), onRetryStart: (r) => log.push(`start ${r.attempt} of ${r.of}`) },
      fetchFn,
    );
    expect(log).toEqual(['request', 'retry 2', 'wait', 'start 2 of 20', 'request']);
  });

  it('stops at once when cancelled while an error response is read, without waiting out the backoff', async () => {
    const controller = new AbortController();
    const fetchFn: FetchFn = async () => {
      controller.abort();
      return json(503, {});
    };
    const t0 = Date.now();
    // The real wait: the first backoff is at least 5 s.
    await expect(transcribeChunk(new Uint8Array([1]), { apiKey: 'k', signal: controller.signal }, fetchFn)).rejects.toThrow(/abort/i);
    expect(Date.now() - t0).toBeLessThan(500);
  });
});
