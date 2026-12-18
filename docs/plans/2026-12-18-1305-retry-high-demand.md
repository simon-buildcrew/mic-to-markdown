---
kind: plan
date: 2026-12-18
code_repo: simon-buildcrew/mic-to-markdown
code_sha: see the commit that last changed this file
status: draft
---

# Retrying Gemini's "high demand" answers for longer

## The problem

`gemini-transcribe-1` often answers HTTP 503 with `{"error":{"message":"gemini-transcribe-1 is currently
experiencing high demand, spikes in demand are usually temporary. Please try again later.","code":
"service_unavailable"}}`. The client (`transcribeChunk` in `src/core/geminiClient.ts`) makes at most
`MAX_ATTEMPTS` = 4 attempts, waiting 2, 4 and 8 s plus up to 1 s of jitter between them: about 17 s of waiting
in all. When all four fail on a chunk's first request, `transcribeSession` throws, and the session gets no
transcript.

What the records show (`docs/probes/2026-12-18*/**/chunk-N.json`, field `responses`):

- Across the 112 committed chunk records, 199 attempts were made and 89 were answered 503: 45%.
- Attempts per record until an answer: 59 records needed one, 29 two, 14 three, 8 four; 2 got four 503s and no
  answer.
- In the AMI sweep's first pass, 14 of 96 chunk requests failed all four attempts (15%). If attempts failed
  independently at 45%, four in a row would happen 4% of the time, so failures come in spells.
- The failures are not tied to the audio. IS1000b's first 14 minutes failed all attempts on three passes of
  the 8 s run, while the same audio, encoded to an MP3 of the same 6,721,101 bytes, was answered in the 30, 60, 90 and 120 s runs
  between 06:27 and 06:33 UTC, and again at 12:05 UTC after one 503.
- The 503 carries no `Retry-After` header the browser can read, and its body has no retry delay. The 12:05 UTC
  probe (`docs/probes/2026-12-18-retry/IS1000b-chunk0/`) recorded every header: `content-encoding`, `content-length`, `content-type`, `date`, `server`, `vary`.
- 429 was never seen. The free tier allows 30 requests per minute and 300 per day for this model. Whether a
  503 counts against the 300 is not documented.

## Design

### 1. The client retries for a time, not a count

- `transcribeChunk` keeps retrying 429, 5xx and network errors until `RETRY_WINDOW_MS` (180 s) has passed since
  its first attempt, instead of stopping after 4 attempts.
- The wait doubles from 2 s and is capped at `MAX_BACKOFF_MS` (30 s), plus up to 1 s of jitter: 2, 4, 8, 16,
  30, 30, ... s. A wait that would end after the window ends is not started; the last error is thrown.
- That is up to 10 attempts, fewer in practice: a 503 took about 10 s to arrive in the sweep (four attempts
  took 50 to 65 s with 14 s of waiting). At 45% per attempt and 8 attempts, independent failures would leave
  0.2% unanswered; the spells make it more, by an amount these records cannot tell.
- `transcribeChunk` takes `now?: () => number` beside its existing `sleep`, so the tests run the window on a
  fake clock.
- Other errors are not retried, as today; a refusal (400 `safety`) still fails at once.

### 2. The pipeline tries a failed chunk again at the end

- In `transcribeSession`, a chunk whose first request fails with a retryable error (429, 5xx or a network
  error, after the client's window) does not end the session at once. It is set aside, the next chunks are
  transcribed, and then each chunk set aside is tried once more, with a fresh window.
- Chunks are independent until assembly, so the order they are sent in does not change the transcript.
  Assembly still gets them in their planned order.
- `isRetryable(e)` in `geminiClient.ts` names the errors the client retried, so the pipeline and the client
  agree on them.
- A further request inside `recoverChunk` keeps its current handling: it gets a note, and costs only its own
  stretch.

### 3. When a chunk still fails

The session fails as today: nothing is written, the state stays as it was, and the next run starts the session
again. The other choice, writing the transcript with a note for the missing chunk, would mark the files
`transcribed`, and the app would not try that chunk again by itself.

## Bounds

- Time: a session with one chunk that never answers waits up to 2 x 180 s longer than today before it fails.
- Requests: up to about 20 attempts for that chunk, under 30 per minute. If 503s count against the daily 300,
  a spell could use about 7% of a day's requests per failing chunk.

## Tests, written first

- `geminiClient.test.ts`, on a fake clock:
  - 503 eight times and then 200: the words come back after 9 attempts, with waits 2, 4, 8, 16, 30, 30, 30,
    30 s, jitter aside;
  - 503 every time: the last 503 is thrown once the next wait would end after 180 s, and no attempt starts
    after it;
  - a 400 is thrown after one attempt, as before; cancelling during a wait stops at once, as before.
- `pipeline.test.ts`:
  - the first request of the second chunk fails with 503 once: the transcript holds every word in order, and
    the requests show that chunk sent last;
  - it fails every time: `transcribeSession` rejects with the 503, and no transcript or state is written;
  - a 400 on a chunk's first request is not set aside: the session fails at once.

## Docs

- `docs/plans/2026-12-18-0214-milestone-2-core-modules.md`, client section: the retry rule.
- `docs/plans/2026-12-18-1010-recover-lost-speech.md`, "Not in this plan": point here.
- `docs/probes/2026-12-18-probes.md`: the attempt counts above, and the header probe.

## Open for Simon

- When a chunk still fails after the second window: fail the session as today, so the next run tries it
  again, or write the transcript with a note for the missing chunk.
