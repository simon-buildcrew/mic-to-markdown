---
kind: plan
date: 2026-12-18
code_repo: simon-buildcrew/mic-to-markdown
code_sha: see the commit that last changed this file
status: implemented
---

# Retrying Gemini's "high demand" answers for longer

## The problem

`gemini-transcribe-1` often answers HTTP 503 with `{"error":{"message":"gemini-transcribe-1 is currently
experiencing high demand, spikes in demand are usually temporary. Please try again later.","code":
"service_unavailable"}}`. The client (`transcribeChunk` in `src/core/geminiClient.ts`) makes at most
`MAX_ATTEMPTS` = 4 attempts, waiting 2, 4 and 8 s plus up to 1 s of jitter each: 14 to 17 s of waiting in all.
When all four fail on a chunk's first request, `transcribeSession` throws, and the session gets no transcript.

What the records show (`docs/probes/2026-12-18*/**/chunk-N.json`, field `responses`, 113 records):

- 201 attempts were made and 90 were answered 503: 45%. Every other answer was a 200; no 429 was seen.
- Attempts until an answer: 59 records needed one, 30 two, 14 three, 8 four; 2 got four 503s and no answer.
- In the AMI sweep's first pass, 14 of 96 chunk requests failed all four attempts (15%). The reruns replaced
  those records, so this count comes from the sweep's log, not the records. If attempts failed independently at
  45%, four in a row would happen 4% of the time, so failures come in spells.
- The failures follow the time, not the audio. IS1000b's first 14 minutes (the chunk at 0 s, identical in
  every run) got four 503s on each of three passes of the 8 s run, were answered in the 30, 60, 90 and 120 s
  runs, and again at 12:05 UTC after one 503 (`docs/probes/2026-12-18-retry/IS1000b-chunk0/`).
- A 503 took 5.5 to 9 s to arrive: the two records with four 503s took 39 and 49 s, of which 14 to 17 s was
  waiting.
- Neither the 503 nor the 200 carries a `Retry-After` header the browser can read, and the 503 body has no
  retry delay. The 12:05 UTC probe recorded every readable header: `content-encoding`, `content-length`,
  `content-type`, `date`, `server`, `vary`.
- The free tier allows 30 requests and 100,000 input tokens per minute and 300 requests per day for this model;
  a 14-minute chunk is about 21,000 input tokens. Whether a 503 counts against these limits is not documented.

## Decisions (Simon, 2026-12-18)

- A chunk's request is retried with a slow exponential backoff: about 20 attempts spread over about
  20 minutes. Transcription may take longer for it.
- If all of them fail, the transcript is still written, and the stretch that is missing is marked with a note
  that says how many seconds are missing.
- If no chunk of the session got a single word and one got no answer (offline, a used-up quota, an outage),
  nothing is written and the session fails, so it can run again.

## Design

### 1. The client: 20 attempts over about 20 minutes

- `transcribeChunk` takes `maxAttempts` (default `MAX_ATTEMPTS` = 20) and retries 429, 5xx, network errors and
  an unreadable 200 body, as today, up to that many attempts. A count needs no clock: a 503 arrives in 6 to 8 s,
  so the waits decide the elapsed time.
- The wait starts at `BACKOFF_BASE_MS` = 5 s, doubles, and is capped at `MAX_BACKOFF_MS` = 75 s, plus up to 1 s
  of jitter: 5, 10, 20, 40, 75, 75, ... s. The 19 waits before the 20th attempt add up to 1,200 s; with 20
  answers of 5.5 to 9 s, the last attempt starts after 22 to 23 minutes.
- Starting at 5 s keeps the first minute to about four attempts of 21,000 tokens, under the 100,000 tokens per
  minute even if failed requests count.
- An error response that names a delay (`error.details[]` with `@type` ending in `RetryInfo` and `retryDelay`
  like `"37s"`, or a message containing "retry in 37s") waits at least that long.
- A 429 for a per-day quota is thrown at once, not transient: no wait in the session fixes it. It is
  recognised by a `QuotaFailure` detail whose `quotaId` contains "PerDay", since such an error was reported with
  a `retryDelay` of 1 s on other Gemini models, and by a delay over `MAX_SERVER_DELAY_MS` (10 minutes).
- The shape follows Gemini's documented error details and `_extract_retry_delay` in bc-eval-library's
  `gemini_voter.py`; no 429 from this endpoint has been seen, so the tests fix the shape.
- Other errors are not retried, as today; a refusal (400 `safety`) still fails at once.
- At 45% per attempt and 20 attempts, independent failures would leave 1 chunk request in 8 million
  unanswered. Spells make it more; a spell would have to last over 20 minutes.

### 2. Which requests wait that long

- Only a chunk's first request gets the 20 attempts. The further requests `recoverChunk` sends (halves of a
  refused piece, stretches sent again) get `EXTRA_MAX_ATTEMPTS` = 4, as today: there can be 16 of them per
  chunk, and 16 long windows would hold one chunk for hours and spend half a day's requests. A further request
  that fails gets a note, as it does now.
- `PipelineDeps.transcribe(mp3, chunk, signal, { maxAttempts })` passes the count through.
  `geminiTranscriber(opts, fetch)` builds that function from `transcribeChunk`, so the app's wiring cannot drop
  the count.
- The probes keep 4 attempts unless `PROBE_MAX_ATTEMPTS` says otherwise, so a sweep of 10 chunks fits the
  hour its test may run and its records compare with the earlier ones.

### 3. When a chunk's first request still fails

- `recoverChunk` treats it like a failed further request: no words, and a "failed" hole over the whole chunk.
  The session goes on and the transcript is written.
- The note covers only what no neighbour heard. Its neighbours keep their overlap words (`cutBetween` cuts
  nothing next to a chunk without words), so `transcribeSession` cuts every note of a chunk without words:
  - from the previous chunk's end, if that chunk has words;
  - to the next chunk's start, always: that chunk's words or its own note cover the rest, so two neighbouring
    chunks without words get notes that meet and do not overlap.

  A 14-minute chunk with 60 s overlaps gets a note of 12 minutes: "Gemini did not answer for the next 720 s
  (HTTP 503); that part is missing. Speakers after it have new labels."
- The last sentence is added when words follow: speakers are linked only between neighbouring chunks, so
  nobody after the chunk is tied to anybody before it.
- A stretch of up to 60 s without words at a neighbour's edge stays unnoted, as anywhere else in a chunk.
- The same cut applies to every chunk without words: one refused throughout, or one answered without words.
- The files the note falls in keep it in `errorMessage`, so the cleanup asks before deleting them. Running the
  session again needs the existing transcript overwritten (`TranscriptExistsError`, as today).
- When no chunk has a word and one got no answer, `transcribeSession` throws a transient `GeminiError` with
  that chunk's status and writes neither transcript nor state. A recording silent throughout is still written.
- An error that is not retryable on the first request (a 400 that is not a refusal, an answer that cannot be
  parsed) still fails the session: it would fail again on every request.

## Bounds

- Time: one chunk in a spell waits up to about 22 minutes. A session wholly inside a spell waits that long per
  chunk: a 2-hour recording has 9 chunks.
- Requests: up to 20 per chunk's first request, plus up to 16 further requests of up to 4 attempts each. If
  503s count against the daily 300, one chunk in a long spell can use 20 of them.
- The user sees no progress while a request waits; progress reporting belongs to the UI milestone.
- A session in which every chunk fails (offline, a quota, a spell of hours) still waits about 22 minutes per
  chunk before it fails.

## Tests, written first

- `geminiClient.test.ts`, with the fake `sleep` that records its waits and `Math.random` fixed at 0:
  - 503 nineteen times and then 200: the words come back after 20 attempts, with waits 5, 10, 20, 40 and then
    75 s fifteen times;
  - 503 every time: the 20th 503 is thrown, and no 21st attempt is made;
  - `maxAttempts: 4`: three waits, then the 503;
  - a 429 with `RetryInfo.retryDelay` "37s" waits 37 s before the next attempt; one with "3600s" is thrown
    after one attempt;
  - the two existing tests that assert the 4-attempt rule ("at most 4 attempts in all", "waits longer before
    each retry") are rewritten to the new schedule; a 400, cancelling during a wait and the refusal keep their
    tests.
- `pipeline.test.ts`:
  - the first request of the second chunk fails with 503: the transcript is written, every word of the other
    chunks is in it, and one note covers the stretch between the neighbours' ends with its length in seconds;
  - the first chunk's first request fails: the note starts at 0 s and ends where the second chunk starts;
  - a chunk answered without words gets its note cut the same way;
  - a chunk's first request is sent with `maxAttempts` 20 and a further request with 4;
  - a 400 without code `safety` on a first request still rejects the session;
  - cancelling while a first request fails rejects with the abort, and nothing is written;
  - no chunk answered: the session rejects with a transient 503 and nothing is written.
- `pipeline.property.test.ts`: one planned chunk may get no answer at all; every spoken word is still in the
  transcript or inside a note.

## Docs

- `docs/plans/2026-12-18-0214-milestone-2-core-modules.md`, client section: the retry rule.
- `docs/plans/2026-12-18-1010-recover-lost-speech.md`: "Not in this plan" points here; step 4 covers a first
  request too.
- `docs/probes/2026-12-18-probes.md`: the attempt counts above, and the header probe.
