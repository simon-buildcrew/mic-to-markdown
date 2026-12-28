---
kind: plan
date: 2026-12-18
updated: 2026-12-28
code_repo: simon-buildcrew/mic-to-markdown
code_sha: see the commit that last changed this file
status: first version built; Simon's test with real recordings is next
---

# Milestone 3: the app's screens

## Goal

A first version Simon can test end to end with his own recordings in Chrome or Edge on the Mac: choose the mic's
folder and a target folder, see the recording sessions, transcribe one, watch the progress, get the Markdown file.

It opens the mic read-only, so it can neither delete a recording nor write a file there. The remaining screens of
the spec (section 11, in the private simon repo) follow after this test; they are listed under "Later".

## Decisions

- A slim version of the main path first, then the rest (Simon, 2026-12-28).
- Lit for the screens: the spec's section 4 asks for Lit or plain TypeScript with few dependencies.
- English texts, like the spec and the notes in the transcripts.
- No control for post-processing or the glossary, which are not built.
- 60 s overlap and the generous link policy (Simon, 2026-12-18).
- Chosen here, for this version:
  - **The mic is opened with `mode: 'read'`.** Whether the firmware tolerates a foreign `transcribe-state.json`
    is unchecked (Milestone 1). The state goes to IndexedDB through `fallbackStore`, and the transcripts in the
    target folder bring back a status the browser has lost (`reconcileFromTranscripts`).
  - **The target folder is required.** A transcript that is only downloaded would mark its recordings
    transcribed, and a later cleanup could delete them although the transcript is gone.
  - **Every `*.wav` counts as a recording**, except `_processed` copies and hidden files. Whether the mic writes
    `_orig` without dual recording is unchecked, and a too narrow pattern would show an empty list.
  - **Subfolders are searched**, three levels deep, because the mic's folder layout is unchecked.

## Design

### Core

- `transcribeSession` takes `onProgress(event)`:
  - `{ step: 'encoding' | 'transcribing', chunk, of, extra }` for every request, where `extra` counts a chunk's
    further requests (halves of a refused piece, stretches sent again), 0 for its first;
  - `{ step: 'writing' }` once, before the transcript is written.
- `transcribeChunk` takes `onRetry({ attempt, of, waitMs, status })`, called before each wait;
  `geminiTranscriber` passes it through.
- `recordingStatus` (in `cleanup.ts`) is exported, so the list and the cleanup judge a file by one rule: a record
  whose size or modified time differs from the file does not count.

### `src/app/scan.ts`

`scanMic(dir)` returns the recordings, each with its `File` and parsed header, and the files it could not read,
with the reason. It reads the first 64 KB of each file, and more when the header is longer.

### `src/app/model.ts`

`AppModel`: state and actions without any DOM, tested in Node.

- `scan()`: recordings to sessions newest first, each `pending`, `transcribed` or `notes` (transcribed, with
  stretches missing).
- `transcribe(sessionId, { overwrite })`: queues the session; the queue runs one session at a time.
  - Before the first request: no key, no target folder, or offline ends the job with that message; an existing
    transcript ends it as `exists`, and the screen offers to replace it.
  - A failed job keeps its error on the screen and writes no state. When only writing the transcript failed, the
    job keeps the text, and the screen offers it as a download.
- `cancel(sessionId)`: aborts the job. While the transcript is being written there is no cancelling.

### `src/app/browser.ts`

The pickers, the two folder handles in an IndexedDB database of their own, permission (a handle restored after a
reload needs a click on "Reconnect"), the key in `localStorage`, the screen wake lock during a job.

### `src/app/mic-app.ts`

One Lit element: the two folders, the key, the session list with files, progress and result. A retry shows its
reason: no connection, Gemini busy, or a limit reached, with the attempt and the wait.

## Tests, written first

- Core: progress events for a session with a refused chunk; `onRetry` reports the wait then slept.
- `scan`: subfolders, `_processed` and hidden files left out, a long header, a broken file reported while the
  others are listed.
- `model`: statuses, including a new recording under a reused name; the queue; cancel during a job writes
  nothing; existing transcript, offline and missing key send no request; the text survives a failed write.
- Browser (Chromium): the whole path in the real screen with real folder handles from the origin-private file
  system, real ffmpeg and a fake Gemini; handles stored and restored through IndexedDB; the mic folder is
  unchanged afterwards.
- By hand: the built app served under `/mic-to-markdown/`, looked at in a screenshot.

## Later

- Milestone 1's survey of the real mic, then the state file on the mic and the cleanup with its warning.
- Merging sessions, leaving files out, the storage bar, the reserve and pattern settings.
- The PWA shell: `vite-plugin-pwa` with `registerType: 'prompt'`, so no update reloads a running job; `wasm` added
  to `globPatterns`; `maximumFileSizeToCacheInBytes` above the 32 MB ffmpeg core.
- Android.
- Whether a published app counts as "making API Clients available to users", for which Gemini's terms ask for the
  paid tier in the EEA.
