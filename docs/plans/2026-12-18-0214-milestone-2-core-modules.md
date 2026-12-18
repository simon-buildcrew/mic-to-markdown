---
kind: plan
date: 2026-12-18
code_repo: simon-buildcrew/mic-to-markdown
code_sha: see the commit that last changed this file
status: modules built and reviewed; probes ran on 2026-12-18; two failure-handling decisions open
---

# Milestone 2: the core modules, test-first

Milestone 2 of the spec builds the headless modules of the transcriber with unit tests: `wavHeader`,
`sessionGrouper`, `stateStore`, `ffmpegWorker`, `geminiClient` and `cleanup`, plus a small `pipeline` that runs
them in order. No UI. The spec is `~/workspace/simon/mic-to-markdown/spec.md` (Simon's mail of 2026-12-11).
The check of its Gemini and ffmpeg.wasm claims is `~/workspace/simon/mic-to-markdown/2026-12-18-spec-claims-checked.md`.

## Terms

- **Recording file:** one WAV file the mic wrote. The mic starts a new file every 30 minutes of a continuous
  recording.
- **Session:** consecutive recording files with gaps of at most `sessionGapSec` (default 10 s) between them.
  One session becomes one Markdown transcript.
- **Chunk:** a stretch of a session's audio of at most 840 s, sent to Gemini in one request. Consecutive chunks
  share 60 s of audio, the overlap (setting `chunkOverlapSec`, 0 to 120 s; the spec's 8 s and 30 s maximum
  were raised by Simon, 2026-12-18, after the probes).
- **State file:** `transcribe-state.json` in the mic's recording folder, which records what was transcribed.
- **Workspace folder:** the local Git folder the transcripts are written to.

## What the plan rests on

- `gemini-transcribe-1` accepts at most 15 minutes per request with diarization; longer requests fail quietly
  (claims check, point 2). So no request may exceed 840 s of audio. Measured on AMI EN2002a
  (`docs/probes/2026-12-18-probes.md`): 16 minutes still scored a 3.7% speaker error. The whole 35.7-minute
  meeting completed without any error flag, at a 22.3% speaker error.
- The Developer API answers browser requests with CORS headers and accepts inline base64 audio up to 20 MB per
  request (claims check, point 1). A 14-minute 64 kbit/s MP3 is about 6.7 MB, about 9 MB as base64.
- The response carries word-level timestamps when `timestamp_granularities: ["word"]` is requested (claims
  check, point 1).
- `@ffmpeg/core` 0.12.10, the single-threaded build, contains `libmp3lame`, `highpass`, `dynaudnorm` and the
  `WORKERFS` file system; its heap is capped at 2 GiB (claims check, point 4, and the plan review).
- The mic's file names look like `audio_261211_143000_32bit_orig.wav`: date `YYMMDD`, time `HHMMSS`. Milestone 1
  has not confirmed this yet; the fixtures follow the spec until it does.

## Tooling

- TypeScript, Vite, pnpm 12.26.0, Vitest 5.1.2, fast-check 4.11.0 for property tests.
- Unit tests run in Node: `tests/*.test.ts`, property tests in `tests/*.property.test.ts`.
- `ffmpegWorker` needs a real browser, because ffmpeg.wasm 0.12 runs only in browsers. Its test runs in Vitest's
  browser mode with Playwright's Chromium: `tests/browser/*.test.ts`, under its own script `pnpm test:browser`.
  The deploy workflow runs only `pnpm test`, so a browser-test failure never blocks the Pages deploy.
- Test WAV files are built in code by one helper, `tests/fixtures/wav.ts`: a RIFF writer that can add `LIST`
  and `bext` chunks, write format 1 (PCM), 3 (IEEE float) or 0xFFFE (extensible), and write a broken data size.
  No binary fixtures are committed until Milestone 1 provides a real header, which then gets its own test.
- Dependencies: `@ffmpeg/ffmpeg` 0.12.15 and `@ffmpeg/core` 0.12.10 at runtime; `fake-indexeddb`, `ajv` (its
  `ajv/dist/2020` build for the draft 2020-12 schema) with `ajv-formats`, `@vitest/browser` and `playwright` in
  development only.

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
  - `segments` lists each recording file's data range, format and wall-clock start.
  - The session's audio is treated as one stream per run of files with the same format. A format change ends
    the run, and the next run starts a new chunk sequence, so a session merged from differently recorded files
    still transcribes.
  - Within a run, chunk `k` starts at frame `k × (chunk − overlap)` and ends `chunk` seconds later or at the
    end of the run. The last chunk is the first one that reaches the end of the run. Positions are counted in
    frames and turned into byte offsets from `dataOffset`, so every cut falls on a frame boundary.
  - A chunk has one byte range per file it touches; short recordings can put three or more files in one chunk.
  - Each chunk carries its byte ranges and, per range, the audio time and the wall-clock time where the range
    starts. Transcript timestamps are mapped through these, so they count wall-clock time from the session's
    start, and a gap between two files shows as a jump in the timestamps.
- `chunkBlob(files, chunk)`: a `Blob` of a new 44-byte header plus `file.slice()` of each range. Nothing is
  read into memory here; the browser reads the slices when ffmpeg asks for them.
- `buildWavHeader(format, dataBytes)`: the 44-byte header.
- Tests:
  - every header variant from the fixture helper parses to the values it was built with;
  - a header from `buildWavHeader` parses back to its input;
  - property, with file lengths both shorter and longer than `chunkSec`: the chunks cover each run without a
    hole, none is longer than `chunkSec`, consecutive chunks in a run overlap by exactly `overlapSec`, no chunk
    lies entirely inside the previous one, and every `(offset − dataOffset)` is a multiple of `blockAlign`;
  - property: a chunk built from several files equals, byte for byte, the same stretch cut from the files
    joined together;
  - a session whose second file has another sample rate gives two runs.

### 2. `src/core/sessionGrouper.ts`

- `parseRecordingName(name, pattern)`: matches the file filter (`*_orig*.wav`, never `*_processed*`), reads the
  timestamp, and returns `null` for any other file. Chromium's temporary `*.crswap` files are ignored.
- The timestamp in the name is read as local wall-clock time of the browser. Milestone 1 settles whether the
  mic writes local time or UTC; it changes one function.
- `groupSessions(files, sessionGapSec)`: sorts by start, puts a file into the previous session when
  `next.startedAt − prev.endedAt ≤ sessionGapSec`, returns sessions newest first.
  - `startedAt` comes from the name; a file without a timestamp falls back to `lastModified − duration`.
  - Daylight saving time waits for Milestone 1. If the mic's clock follows it, a file named after the October
    change seems to start an hour before the previous file ends, and two files can carry the same time in their
    names; the right fix depends on how the firmware names them. If the clock does not follow it, nothing needs
    handling. Tests already run in `Europe/Berlin`, so the case can be added as a test once it is known.
  - Session id: the local start as `YYYY-MM-DD_HH-MM`; a second session starting in the same minute gets
    `_2`.
- `mergeSessions(a, b)`, `splitSession(session, atFile)` and `excludeFile(session, name)` for the manual
  controls the UI will offer.
- Tests: the spec's example day (a two-hour morning, a one-hour afternoon) gives two sessions of four and two
  files; a gap of exactly `sessionGapSec` joins, one second more splits; `_processed` and `.crswap` files never
  appear. Property: every input file lands in exactly one session, and sessions never overlap in time.

### 3. `src/core/cleanup.ts`

- `planCleanup(wavFiles, statuses, settings, capacityBytes)` is pure and returns either a list to delete or
  the list of untranscribed files that block it. `statuses` is the state file's `files`.
  - `usedBytes` sums every WAV file in the folder; `freeBytes = capacity − used`; the target is
    `minFreeHours × estimatedBytesPerHour`, with the spec's 691 200 000 bytes per hour when the setting is
    absent.
  - The unit of deletion is a recording: its `_orig` file plus a `_processed` file with the same timestamp, if
    any. Only the `_orig` file has a transcription status, so the gate looks at that one. A `_processed` file
    without its `_orig` file counts as untranscribed.
  - Recordings are queued oldest first until `free + queued ≥ target`.
  - The queue passes the gate only when every queued recording's status is `transcribed`. Otherwise the plan
    returns the blocking files with date and duration, for the confirmation dialog the spec asks for.
  - Two more cases block, because the status alone would let an untranscribed recording go unasked:
    - a state record whose size or modified time differs from the file counts as no record (`missing`): a new
      recording under a reused name, after the mic's clock reset;
    - a transcribed recording with a coverage note (see the pipeline) counts as `incomplete`.
- `executeCleanup(dir, plan, stateStore, {confirmed})`: removes the files, then removes exactly those files' entries from the
  state file in one write. A folder scan never removes state entries, so a wrong or half-listed folder cannot
  wipe the state. A file that is already gone counts as deleted. A crash between the two steps leaves state
  entries without a file; the UI shows them as deleted, and nothing else depends on them.
- The browser cannot read the volume's capacity, so `capacityBytes` comes from `device.totalCapacityBytes` in
  the state file (spec default 31 000 000 000, to be replaced by the real figure from Milestone 1).
- Tests: the spec's example numbers; a queue containing one `pending` file is blocked and lists exactly that
  file; a `_processed` file is deleted with its `_orig` file and never on its own. Properties: a plan that
  needs no confirmation never contains a file whose status is not `transcribed`; when every file is
  transcribed and free space is below the target, the plan is the shortest oldest-first list that reaches it.

### 4. `src/core/stateStore.ts`

- Two backends behind one interface `{ read(): Promise<State | null>; write(state: State): Promise<void> }`:
  - **mic folder**, when the folder handle has `readwrite` permission: `transcribe-state.json` through
    `getFileHandle` and `createWritable`, which Chromium writes to a temporary `.crswap` file and swaps in on
    `close()`;
  - **IndexedDB**, when the mic folder is read-only (the Android case in the spec): the mic's state file is
    still read, and this browser's new records go to IndexedDB. They are shown together with the mic's state.
- IndexedDB belongs to one browser on one device, so records kept there never reach another device by
  themselves. The transcripts do: they land in the workspace folder, which is a Git repository, and their front
  matter lists `source_files`. `reconcileFromTranscripts(workspaceDir, state, micFiles)` marks every file named
  in a transcript there as `transcribed`, and creates the record when the state has none but the mic has the
  file. A desktop that pulled the transcripts written on Android therefore sees those recordings as done, and
  can clean them up. A transcript with coverage notes marks its files with a note too.
- An empty state file counts as no state file: a first write that failed after creating the file leaves one,
  and it holds nothing to protect.
- A state file that fails schema validation, has unknown fields, or has a `schemaVersion` other than 1 is never
  overwritten: the app reports it and stays read-only.
- The writer builds its output by copying the schema's fields by name, so no extra field such as an API key
  can pass through. The folder handles live in IndexedDB under their own key.
- The JSON schema from the spec section 8 is committed as `src/core/transcribe-state.schema.json`. `ajv`
  validates against it in tests only; at runtime a type guard checks every field and rejects unknown ones.
- Tests run against an in-memory fake of the directory handle and `fake-indexeddb`: round trip; an invalid,
  unknown-field or version-2 file is left untouched byte for byte; a state object with an injected `apiKey`
  field writes bytes that do not contain it; reconciliation marks exactly the files a transcript lists.
  Property: any state the writer produces validates against the schema.

### 5. `src/core/geminiClient.ts` and `src/core/markdown.ts`

- `transcribeChunk(mp3: Uint8Array, {apiKey, customVocabulary, signal}, fetchFn)`: one `POST /v1beta/interactions` with the audio
  inline as base64, `mode: {type: "verbatim", diarization_mode: "speaker", timestamp_granularities: ["word"]}`
  and the key in `x-goog-api-key`.
  - Retries 429, 5xx and network errors, including a 200 whose body is not JSON, with doubling backoff, at most
    4 attempts; any other error fails the chunk. Cancelling stops before the next attempt.
  - The documented example has no inline audio part; `{type: "audio", mime_type: "audio/mp3", data}` follows the
    inline PDF example of the file-input page. Probe 1 confirms it.
- `parseTranscription(response)`: turns the response into words `{ speaker, startSec, endSec, text }`.
  - The documented example puts each word in `steps[].content[].annotations[]` as a `word_info` entry with
    `speaker` such as `spk:0` and offsets such as `"0.100s"`. A status other than `completed`, or a word
    without valid offsets, fails the chunk.
  - Built against the documented example first. The real shape comes from the probe below; its response is
    committed as a fixture, made from openly licensed or synthetic audio only.
- `assembleTranscript(chunks)`: maps each chunk's word timestamps to session time and removes the doubled
  overlap at word level. The two chunks time the overlap's words independently, so the cut is a word both
  heard (same text, within 0.75 s), the matched pair nearest the middle of the overlap: chunk `k` keeps its
  words up to that word, chunk `k+1` its words after it, each by its own clock. Without a matched pair the cut
  is the middle. `renderMarkdown` builds the turns from the kept words, so a turn that runs across the boundary
  keeps all its words.
- `linkSpeakers(chunks, policy)` in `src/core/transcript.ts` gives speakers one label for the whole session
  (Simon, 2026-12-18). Gemini numbers speakers anew in every request, so `spk:0` in one chunk and `spk:0` in the
  next need not be the same person.
  - Both chunks transcribe the overlap. Words that the two chunks place at the same time vote: chunk `k+1`'s
    speaker gets chunk `k`'s label when most of its overlap words fall on that label.
  - Two policies, chosen by setting:
    - **cautious:** only the vote links, and only when a clear majority of the overlap words agree;
    - **generous:** after the vote, when exactly one speaker on each side is still unlinked, the two are linked
      too. A speaker whose overlap words matched a label that a stronger match took stays out: Gemini split
      that person in two, so pairing it with someone else would put two people under one label.
  - The app uses the generous policy with a 60 s overlap (`DEFAULT_LINK_POLICY`; Simon, 2026-12-18). His
    recordings are mostly two-person dialogues, where both people usually speak within a minute; once the
    vote links one of them, the other is the only speaker left on each side. On the four-person AMI meeting
    the two policies gave identical results, because two or three speakers stayed unlinked at every boundary.
  - On eight recorded two-person conversations, the generous rule made no wrong link at 8 s or 60 s, and gave
    one label per person in four (60 s) or five (8 s) of them. The rest trace to Gemini finding a third
    speaker inside a chunk, or to a chunk Gemini refused or cut short. Still pending: an overlap sweep on six
    more four-person AMI meetings, whose audio mirror kept answering 503.
  - A speaker who stays unlinked gets a new label, never one already in use.
  - Labels in the transcript are `S1`, `S2`, … for the session; the front matter lists how each label was
    linked, so a reader can see which links rest on a vote and which on elimination.
  - Measured before it ships, on AMI EN2002a, whose reference says who speaks when: how often one person is
    split across labels, and how often two people share one, for both policies at overlaps from 8 s to 120 s.
    Results: `docs/probes/2026-12-18-probes.md`.
- `postProcess` is not built. The spec has it align speakers through the overlap and apply the glossary;
  `linkSpeakers` now does the first without a model, and probe 3 shows whether `custom_vocabulary` can do the
  second inside the transcription request. What is left for it is a decision for Simon (see "Open for Simon").
  If it is built: off by default, model `gemini-4-hydrogen` (the spec's `gemini-2.5-flash` was deprecated on
  2026-12-01), and its result rejected when its word count differs from the input's by more than 5 %, since the
  spec forbids rewording.
- `renderMarkdown(session, words, meta)`: front matter and lines as in spec section 9, with session-wide
  speaker labels and the list of speaker links. File name: the session id plus `_transkript.md`, so two
  sessions starting in the same minute get two files.
- Tests: request body and headers against a fake `fetch`; retry counts; the coverage warning; Markdown output
  compared to the spec's example; speaker linking on hand-built chunks where the overlap vote and the
  elimination step each decide one link, and where a speaker absent from the overlap gets a new label. Properties: after assembly, timestamps never go backwards, and every word
  outside the overlaps appears exactly once, including words of an utterance that crosses a boundary.

### 6. `src/core/ffmpegWorker.ts`

- `ffmpegArgs(input, output)` returns the spec's command with the given paths:
  `-i <input> -af highpass=f=80,dynaudnorm=f=150:g=15:p=0.9:m=10 -ac 1 -ar 16000 -c:a libmp3lame -b:a 64k <output>`.
- `ChunkEncoder.encode(blob, signal)`: loads the single-threaded core once per encoder, gives it the chunk,
  runs the command, returns the MP3 bytes and removes its files from ffmpeg's in-memory file system.
  - The chunk `Blob` is mounted with ffmpeg.wasm's `WORKERFS` (`mount(WORKERFS, {blobs: [...]}, "/in")`), so
    the 160 MB WAV is read lazily and never copied into the 2 GiB heap. This matters on Android, where the spec
    warns of out-of-memory crashes. The mount is read-only, so the MP3 is written outside it. The browser test
    shows WORKERFS works with the core.
  - Cancelling terminates the ffmpeg worker: ffmpeg.wasm's own `signal` option only rejects the promise while
    the worker keeps encoding. The next encode loads a fresh core. Any other failure terminates the core too,
    since a failed run can leave its mount behind and fail every later chunk.
  - In headless Chromium on an M-series Mac, 60 s of audio encodes in about 150 ms.
- Tests:
  - Node: `ffmpegArgs` contains the spec's filter and codec tokens in the spec's order.
  - Browser: a 60 s synthetic float WAV with a 20 s stretch peaking at +6 dBFS and a 20 s stretch at −40 dBFS.
    The MP3 is decoded back to 32-bit float. It must be mono 16 kHz, about 60 s long, the loud stretch must peak
    at or below 1.0 with no run of flat-topped samples, and the quiet stretch's RMS must rise by at least 15 dB.
    `dynaudnorm`'s `m=10` caps the gain at 20 dB. The stream's format is read from ffmpeg's log, not assumed.
  - Browser: a second encode on the same encoder works; a cancelled 10-minute encode rejects in under half the
    time a full one takes.

### 7. `src/core/pipeline.ts`

- `transcribeSession(session, settings, deps, {policy, model, signal})` runs one session: plan chunks, then
  per chunk cut, encode and transcribe, then assemble, then write the transcript, then write the state.
  `deps` holds the encoder, the transcriber, the transcript writer and the state store, so tests use fakes.
- Write order: the transcript goes to the workspace folder first, the state file after it, once per session.
  A crash or cancel in between leaves a transcript the state does not know about, which
  `reconcileFromTranscripts` repairs; the reverse order could mark a recording done without a transcript.
- A chunk whose last word ends more than 60 s before the chunk does gets a coverage note in the transcript at
  that point; a chunk with no words counts its whole length, so a short silent last chunk gets none. It does
  not fail the chunk: a meeting can end in silence. Over-long requests fail quietly (claims check, point 2), and
  so did one 14-minute chunk in the dialogue probes, so the note is a hint for a person. The files the noted chunk covers keep the status `transcribed` with the note
  in `errorMessage`, and the cleanup asks before deleting them.
- `workspaceWriter(dir, {overwrite})` writes into the workspace folder and refuses an existing transcript
  unless built with `overwrite`; the UI will ask. With no workspace folder connected the UI offers the
  transcript as a browser download, as the spec says; that writer belongs to the UI milestone.
- Every step takes the `AbortSignal`. Cancelling stops after the running step and writes nothing for the
  unfinished session, so the state file stays as it was.
- Tests with fakes for every dependency: the write order; cancel during encoding leaves state and workspace
  untouched; an existing transcript is refused and the state stays as it was; words land at wall-clock time
  across a gap between files; both kinds of coverage note.

## Probes against the real API

- Key: a Gemini Developer API key from Simon's own project "Default Gemini Project"
  (`gen-lang-client-0368685143`), on the free tier, kept in the macOS keychain item
  `mic-to-markdown-gemini-probe`, and kept for the first weeks of use (Simon, 2026-12-18).
  - Free-tier content stays out of Google's training for users in the EEA, Switzerland and the UK: the Gemini API
    terms (https://aistudio.google.com/docs/terms, effective 2026-03-23) apply the paid tier's "How Google uses
    your data" to "unpaid quota in the Gemini API" for them. Elsewhere the free tier's content is used to improve
    Google's products and may be read by human reviewers.
  - The same terms allow "only Paid Services when making API Clients available to users" in the EEA, Switzerland
    or the UK. The probes are Simon's own use; whether the published app counts as making a client available,
    when each user brings their own key, is open.
  - Free-tier limits for `gemini-transcribe-1` (https://aistudio.google.com/docs/rate-limits): 30 requests per
    minute, 100,000 input tokens per minute, 300 requests per day per project. A 14-minute chunk is about
    21,000 input tokens at 25 tokens per second of audio.
  - The billed project `buildcrewai-eng-dev-playground` was the first choice and is ruled out: simon@buildcrew.ai
    lacks `apikeys.keys.create` and `serviceusage.services.enable` there, and the Gemini API is not enabled.
  - Vertex AI is no substitute: it answers `gemini-transcribe-1` with 404 ("Publisher Model ... is not found")
    and its Interactions API with "Model 'gemini-transcribe-1' is not supported", while `gemini-3.8-flash`
    answers 200 on the same project.
- Budget: $5 in total (Simon, 2026-12-18). At $0.0032 per minute of audio the four probes cost about $0.60;
  synthesizing the German-English test conversation with Gemini TTS costs well under $1.
- Audio (Simon, 2026-12-18):
  - AMI meeting EN2002a (35.7 min, English, table microphone array, timed transcript, CC BY 4.0) for the
    cut-off probe and speaker separation. File: `EN2002a.Array1-01.wav` from
    https://groups.inf.ed.ac.uk/ami/AMICorpusMirror/amicorpus/EN2002a/audio/ (16 kHz, 16-bit, mono, 2142.7 s,
    sha256 `6c0644431679e59adc70129f2ba6c2fb737fa731cf1ffe8a033cd7f0c441170e`); the mirror answers 503 for long
    stretches, so retry. A dry run (no API call) plans 3 chunks and encodes the first 14 minutes in 1.2 s to
    6,721,101 bytes;
  - a three-speaker German-English conversation spoken by Gemini TTS, from a script written for it, for
    language mixing.
- Probes:
  1. A 14-minute diarized request: the real response shape, committed as the parser's fixture.
  2. A 16-minute diarized request: what is lost, whether speakers merge, and what `status` says.
  3. `custom_vocabulary` together with diarization: accepted or rejected.
  4. Speaker linking on all of AMI EN2002a, in chunks with 8 s and with 30 s overlap: split and merged
     speakers against the reference. About $0.25 per overlap setting.
- Results: `docs/probes/2026-12-18-probes.md`. Probes 1 to 4 ran on 2026-12-18 on the free tier. The TTS
  dialogue stopped at 7 of 31 turns, at the free tier's limit of 10 TTS requests per day.
- Probe scripts live in `probes/`, are not part of the test suite, and record their results in
  `docs/probes/`. Audio is not committed; the result notes say where it came from and how to fetch it again.

## Choices made without Simon

- Chunks span the whole session instead of each file, so the 30-minute file boundary gets the same overlap as
  any other chunk boundary and no short tail chunk is made per file. Cheap to undo: one function.
- Transcript timestamps count wall-clock time from the session's start, not audio time, so a gap inside a
  merged session shows.
- Audio goes inline, not through the Files API: whether a browser can read the Files API's upload URL header is
  unverified, and 6.7 MB fits inline.
- Status from another device arrives through the transcripts in the Git workspace, not through the state file.
- A `_processed` file is deleted together with its `_orig` file.
- The post-processing default model is `gemini-4-hydrogen`.
- A transcript line is one speaker turn; the same speaker starts a new line after a pause of more than 10 s.

## Open for Simon

- What the app does when Gemini refuses a chunk (400, code `safety`). Today the whole session fails and no
  transcript is written. Measured option: split the refused chunk in halves, again down to a floor, and write
  the transcript with a note where audio stayed refused; on SBC044 this got back three quarters of the chunk.
- What the app does when a chunk comes back with a long stretch missing. Today only a missing end gets a
  note. Measured option: send the uncovered stretch again as its own request; on SBC045 this matched 71% to 76%
  of the missing reference words. Repeating the same chunk does not help: three repeats were identical.
- Whether `postProcess` is still wanted now that speakers are linked without a model, and if so for what: the
  glossary's spellings only, or nothing because `custom_vocabulary` covers them (probe 3).
- If probe 3 shows `custom_vocabulary` works together with diarization: should the glossary go into every
  transcription request? It would change the raw transcript, which the spec keeps unmodified on purpose.

## Not in this milestone

UI, PWA shell and service worker. The deploy workflow stays as it is, serving the probe page.
