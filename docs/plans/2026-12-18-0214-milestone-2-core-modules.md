---
kind: plan
date: 2026-12-18
code_repo: simon-buildcrew/mic-to-markdown
code_sha: see the commit that adds this file
status: draft, before review
---

# Milestone 2: the core modules, test-first

Milestone 2 of the spec builds the six headless modules of the transcriber with unit tests: `wavHeader`,
`sessionGrouper`, `stateStore`, `ffmpegWorker`, `geminiClient` and `cleanup`. No UI. The spec is
`~/workspace/simon/mic-to-markdown/spec.md` (Simon's mail of 2026-12-11), and the check of its Gemini and
ffmpeg.wasm claims is `~/workspace/simon/mic-to-markdown/2026-12-18-spec-claims-checked.md`.

## Terms

- **Recording file:** one WAV file the mic wrote. The mic starts a new file every 30 minutes of a continuous
  recording.
- **Session:** consecutive recording files with gaps of at most `sessionGapSec` (default 10 s) between them.
  One session becomes one Markdown transcript.
- **Chunk:** a stretch of a session's audio of at most 840 s, sent to Gemini in one request. Consecutive chunks
  share 8 s of audio, the overlap.
- **State file:** `transcribe-state.json` in the mic's recording folder, which records what was transcribed.

## What the plan rests on

- `gemini-transcribe-1` exists and accepts at most 15 minutes per request with diarization; longer requests
  fail quietly (claims check, point 2). So no request may exceed 840 s of audio.
- The Developer API answers browser requests with CORS headers and accepts inline base64 audio up to 20 MB per
  request (claims check, point 1). A 14-minute 64 kbit/s MP3 is about 6.7 MB.
- `@ffmpeg/core` 0.12.10, the single-threaded build, contains `libmp3lame`, `highpass` and `dynaudnorm`, and
  its heap is capped at 2 GiB (claims check, point 4).
- The mic's file names look like `audio_261211_143000_32bit_orig.wav`: date `YYMMDD`, time `HHMMSS`. Milestone 1
  has not confirmed this yet; the fixtures follow the spec until it does.

## Tooling

- TypeScript, Vite, pnpm 12.26.0, Vitest 5.1.2, fast-check 4.11.0 for property tests.
- Unit tests run in Node: `tests/*.test.ts`, property tests in `tests/*.property.test.ts`.
- `ffmpegWorker` needs a real browser, because ffmpeg.wasm 0.12 runs only in browsers. Its test runs in Vitest's
  browser mode with Playwright's Chromium: `tests/browser/*.test.ts`, as a second Vitest project.
- Test WAV files are built in code by one helper, `tests/fixtures/wav.ts`: a RIFF writer that can add `LIST`
  and `bext` chunks, write format 1 (PCM), 3 (IEEE float) or 0xFFFE (extensible), and write a broken data size.
  No binary fixtures are committed until Milestone 1 provides a real header, which then gets its own test.
- Dependencies stay minimal: `@ffmpeg/ffmpeg` 0.12.15 and `@ffmpeg/core` 0.12.10 at runtime; `fake-indexeddb`
  and `ajv` only in tests.

## Modules, in build order

### 1. `src/core/wavHeader.ts`

- `parseWavHeader(bytes: ArrayBuffer, fileSize: number)`: reads the first 64 KiB of a file, walks the RIFF
  chunks and returns `sampleRate`, `numChannels`, `bitsPerSample`, `audioFormat`, `blockAlign`, `dataOffset`,
  `dataSize`, `durationSec`.
  - Chunks before `data` (`LIST`, `bext`, `JUNK`, `fact`) are skipped, including the pad byte of odd-sized
    chunks.
  - Format 0xFFFE (extensible) reports the format code from its sub-format GUID, so 32-bit float always reads
    as 3.
  - A `data` size of 0 or 0xFFFFFFFF, or one larger than the file, is replaced by `fileSize - dataOffset`
    rounded down to whole frames. A mic that loses power mid-recording leaves such headers.
  - Anything else malformed throws an error that names the file and the reason.
- `planChunks(segments, chunkSec, overlapSec)` works on a whole session, not one file:
  - `segments` lists each recording file's data range and format; all must share one format, else it throws.
  - The session's audio is treated as one stream: chunk `k` starts at frame `k × (chunk − overlap)` and ends
    `chunk` seconds later or at the end of the stream. Positions are counted in frames, then turned into bytes,
    so every cut falls on a frame boundary.
  - A chunk that crosses a file boundary is two byte ranges, one from each file.
  - Each chunk carries its start time in the session, its duration and its byte ranges.
- `chunkBlob(files, chunk)`: a `Blob` of a new 44-byte header plus `file.slice()` of each range. Nothing is
  read into memory here; the browser reads the slices when ffmpeg asks for them.
- `buildWavHeader(format, dataBytes)`: the 44-byte header.
- Tests:
  - every header variant from the fixture helper parses to the values it was built with;
  - a header from `buildWavHeader` parses back to its input;
  - property: for any stream length, chunk and overlap within the schema's ranges, the chunks cover the stream
    without a hole, none is longer than `chunkSec`, consecutive chunks overlap by exactly `overlapSec`, and
    every byte offset is a multiple of `blockAlign`;
  - property: a chunk built from two files equals, byte for byte, the same stretch cut from the two files
    joined together.

### 2. `src/core/sessionGrouper.ts`

- `parseRecordingName(name, pattern)`: matches the file filter (`*_orig*.wav`, never `*_processed*`), reads the
  timestamp, and returns `null` for any other file.
- The timestamp in the name is read as local wall-clock time of the browser. Milestone 1 settles whether the
  mic writes local time or UTC; it changes one function.
- `groupSessions(files, sessionGapSec)`: sorts by start, puts a file into the previous session when
  `next.startedAt − prev.endedAt ≤ sessionGapSec`, returns sessions newest first.
  - `startedAt` comes from the name; a file without a timestamp falls back to `lastModified − duration`.
  - Session id: the local start as `YYYY-MM-DD_HH-MM`; a second session starting in the same minute gets
    `_2`.
- `mergeSessions(a, b)` and `excludeFile(session, name)` for the manual controls the UI will offer.
- Tests: the spec's example day (a two-hour morning, a one-hour afternoon) gives two sessions of four and two
  files; a gap of exactly `sessionGapSec` joins, one second more splits; `_processed` files never appear.
  Property: every input file lands in exactly one session, and sessions never overlap in time.

### 3. `src/core/cleanup.ts`

- `planCleanup(wavFiles, state, settings, capacityBytes)` is pure and returns either a list to delete or the
  list of untranscribed files that block it.
  - `usedBytes` sums every WAV file in the folder; `freeBytes = capacity − used`; the target is
    `minFreeHours × estimatedBytesPerHour`.
  - The unit of deletion is a recording: its `_orig` file plus a `_processed` file with the same timestamp, if
    any. Only the `_orig` file has a transcription status, so the gate looks at that one.
  - Recordings are queued oldest first until `free + queued ≥ target`.
  - The queue passes the gate only when every queued recording's status is `transcribed`. Otherwise the plan
    returns the blocking files with date and duration, for the confirmation dialog the spec asks for.
- `executeCleanup(dir, plan, stateStore)`: removes the files, then removes their entries from the state file
  in one write. A crash between the two leaves state entries for missing files; the next folder scan drops
  entries whose file is gone.
- The browser cannot read the volume's capacity, so `capacityBytes` comes from `device.totalCapacityBytes` in
  the state file (spec default 31 000 000 000, to be replaced by the real figure from Milestone 1).
- Tests: the spec's example numbers; a queue containing one `pending` file is blocked and lists exactly that
  file; a `_processed` file is deleted with its `_orig` file and never on its own. Property: an unconfirmed
  plan never contains a file whose status is not `transcribed`.

### 4. `src/core/stateStore.ts`

- Two backends behind one interface `{ read(): Promise<State | null>; write(state: State): Promise<void> }`:
  - **mic folder**, when the folder handle has `readwrite` permission: `transcribe-state.json` through
    `getFileHandle` and `createWritable`, which Chromium writes to a temporary file and swaps in on `close()`;
  - **IndexedDB**, when the mic folder is read-only (the Android case in the spec): the mic's state file is
    still read, and new records go to IndexedDB.
- When the mic folder is writable again, records waiting in IndexedDB are merged into the state file and then
  removed from IndexedDB. The spec does not say how the fallback records reach the mic; without this step,
  work done on Android would never show on the desktop.
- A state file that fails validation, or has a `schemaVersion` other than 1, is never overwritten: the app
  reports it and stays read-only.
- The writer's output type has exactly the schema's fields, so there is no place for the API key. The
  folder handles live in IndexedDB under their own key.
- The JSON schema from the spec section 8 is committed as `src/core/transcribe-state.schema.json`. `ajv`
  validates against it in tests only; at runtime a small type guard checks the fields the code reads.
- Tests run against an in-memory fake of the directory handle and `fake-indexeddb`: round trip; an invalid or
  version-2 file is left untouched byte for byte; fallback records merge into the mic file; property: any
  state the writer produces validates against the schema.

### 5. `src/core/geminiClient.ts` and `src/core/markdown.ts`

- `transcribeChunk(mp3: Uint8Array, opts, fetchFn)`: one `POST /v1beta/interactions` with the audio inline as
  base64, `mode: {type: "verbatim", diarization_mode: "speaker"}` and the key in `x-goog-api-key`.
  - Retries 429 and 5xx with exponential backoff, at most 4 attempts; any other error fails the chunk.
  - Fails the chunk when the response's last timestamp ends more than 30 s before the chunk's end. Over-long
    requests fail quietly (claims check, point 2), so this check catches the same failure if it ever happens
    under 15 minutes.
- `parseTranscription(response)`: turns the response into segments `{ speaker, startSec, endSec, text }`.
  - Built against the documented example first. The real shape comes from the probe below; its response is
    committed as a fixture, made from synthetic audio only.
- `assembleTranscript(chunks)`: shifts each chunk's timestamps by the chunk's start in the session and removes
  the doubled overlap: a segment from chunk `k` is kept if it starts before the middle of the overlap with
  chunk `k+1`, and a segment from chunk `k+1` is kept if it starts at or after that middle.
- `postProcess(markdownText, glossary, model, fetchFn)`: off by default. A text-only `generateContent` call
  with the spec's three instructions. Its result is rejected, and the raw transcript kept, when its word count
  differs from the input's by more than 5 %: the spec forbids rewording, and this catches a summary.
  - Default model `gemini-4-hydrogen`, because the spec's `gemini-2.5-flash` was deprecated on 2026-12-01.
- `renderMarkdown(session, segments, meta)`: front matter and lines exactly as in spec section 9; file name
  `YYYY-MM-DD_HH-MM_transkript.md` from the session's local start.
- Tests: request body and headers against a fake `fetch`; retry counts; the short-response check; overlap
  removal; Markdown output compared to the spec's example. Property: after assembly, timestamps never go
  backwards and no segment from an overlap appears twice.

### 6. `src/core/ffmpegWorker.ts`

- `ffmpegArgs()` returns the spec's command exactly:
  `-i chunk.wav -af highpass=f=80,dynaudnorm=f=150:g=15:p=0.9:m=10 -ac 1 -ar 16000 -c:a libmp3lame -b:a 64k chunk.mp3`.
- `encodeChunk(blob)`: loads the single-threaded core once per worker, gives it the chunk, runs the command,
  returns the MP3 bytes and deletes both files from ffmpeg's in-memory file system.
  - First choice: mount the chunk `Blob` with ffmpeg.wasm's `WORKERFS`, so the 160 MB WAV is read lazily and
    never copied into the 2 GiB heap. This matters on Android, where the spec warns of out-of-memory crashes.
  - If the browser test shows WORKERFS does not work with the core, fall back to `writeFile`.
- Tests:
  - Node: `ffmpegArgs()` equals the spec's command token for token.
  - Browser: a 60 s synthetic float WAV with a stretch peaking at +6 dBFS and a stretch at −40 dBFS encodes to an
    MP3 that decodes to mono 16 kHz, about 60 s long, with no sample above full scale, and with the quiet
    stretch at least 20 dB louder than it went in.

## Probes against the real API

- They need a Gemini Developer API key; see the open questions. Budget: $5 in total (Simon, 2026-12-18); all
  three are estimated at about $0.06.
- Audio: synthetic multi-speaker speech with a known script; which source is still open.
- Probes:
  1. A 14-minute diarized request: the real response shape, committed as the parser's fixture.
  2. A 16-minute diarized request: what is lost, and what `status` says.
  3. `custom_vocabulary` together with diarization: accepted or rejected. If accepted, the glossary goes into
     every transcription request, not only into post-processing.
- Probe scripts live in `probes/`, are not part of the test suite, and record their results in
  `docs/probes/`.

## Choices made without Simon

- Chunks span the whole session instead of each file, so the 30-minute file boundary gets the same 8 s overlap
  as any other chunk boundary and no short tail chunk is made per file. Cheap to undo: one function.
- Audio goes inline, not through the Files API, because the browser cannot be shown to read the upload URL
  header of the Files API without a probe, and 6.7 MB fits inline.
- Records written on a read-only mic move to the mic's state file once it is writable.
- A `_processed` file is deleted together with its `_orig` file.
- The post-processing default model is `gemini-4-hydrogen`.

## Open for Simon

- Which test audio the probes use (asked on 2026-12-18; research on open conversation recordings is running).
- Which API key the probes and the app use. A key from the free tier lets Google use the audio to improve its
  products, so real meetings need a key from a project with billing.
- How speakers are labelled across chunks in the raw transcript. Gemini numbers speakers per request, so
  `spk_1` in one 14-minute chunk need not be `spk_1` in the next.

## Not in this milestone

UI, PWA shell, service worker, and the deploy workflow beyond the one that already serves the probe page.
