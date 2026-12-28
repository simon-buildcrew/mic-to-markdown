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
- `transcribeSession` takes `kept`, a map of finished chunks by their number. It skips the chunks in it and adds
  each one it finishes, also when it then fails or is cancelled. A chunk with a failed request is not finished:
  the next run sends it again, and falls back to the earlier result when that brings less.
- `transcribeSession` calls `onFinished(transcript)` before it writes; `recordTranscript` marks the recordings of a
  written transcript as transcribed. "Save again" uses the two.
- When encoding fails and the recording can no longer be read, the error says that the microphone is unreachable.
- `transcribeChunk` takes `onRetry({ attempt, of, waitMs, status })`, called before each wait, and `onRetryStart`,
  called after it, when the attempt is sent; `geminiTranscriber` passes both through. An unreadable body counts as
  a failed connection and carries no HTTP status.
- `recordingStatus` (in `cleanup.ts`) is exported, so the list and the cleanup judge a file by one rule: a record
  whose size or modified time differs from the file does not count.

### `src/app/scan.ts`

`scanMic(dir)` returns the recordings, each with its `File` and parsed header, and the files it could not read,
with the reason. It reads the first 64 KB of each file, and more when the header is longer. A subfolder that
cannot be listed is reported with those files, and the scan goes on.

### `src/app/model.ts`

`AppModel`: state and actions without any DOM, tested in Node.

- `scan()`: recordings to sessions newest first, each `pending`, `transcribed` or `notes` (transcribed, with
  stretches missing). When the statuses cannot be read, the sessions are listed with what is known, and
  `statusErrors` names what could not be read.
- A completed scan or another folder drops the jobs that ended: what they say or offer was about the old listing.
- `transcribe(sessionId, { overwrite })`: queues the session; the queue runs one session at a time.
  - Before the first request: no key, no target folder, or offline ends the job with that message; an existing
    transcript ends it as `exists`, and the screen offers to replace it.
  - A failed job keeps its error on the screen and writes no state.
  - **Kept parts.** The finished chunks of a run that failed or was cancelled stay in memory, and the row says how
    many. The next run of the session continues after them. They are found by the files' names, sizes and modified
    times and by the settings, so they also fit after the mic was reconnected, and never fit another recording. A
    written transcript drops them; so does closing the tab.
- `unsaved`: finished transcripts that could not be written. Each stays until a transcript that covers all its
  recordings is written, whatever else is transcribed, scanned or chosen. The screen shows it also when its session is no longer
  listed, and the browser asks before the tab closes. A downloaded one needs no such question, and goes with the
  next scan or folder change.
- `saveAgain(key, { overwrite })`: writes such a transcript into the target folder now chosen and records its status,
  without a new request. It asks before it replaces an existing file.
- `cancel(sessionId)`: aborts the job. While the transcript is being written there is no cancelling.

### `src/app/browser.ts`

The pickers, the two folder handles in an IndexedDB database of their own, permission (a handle restored after a
reload needs a click on "Reconnect"), the key in `localStorage`, the screen wake lock during a job.

### `src/app/mic-app.ts`

One Lit element: the two folders, the key, the session list with files, progress and result. A retry shows its
reason: no connection, Gemini busy, or a limit reached, with the attempt and the wait, and then that the attempt
runs. A session whose files overlap in time by more than 5 s gets a warning that they are transcribed twice; no file
is left out.

### The installable shell

`vite-plugin-pwa` generates the service worker and the manifest (`vite.config.ts`). The worker stores the whole app
on the first visit, the 32 MB ffmpeg core included.

- `src/app/updates.ts`: registers the worker, looks for a new version when the tab is shown again, and starts it on
  a click. It refuses while a job is queued or running. Only the clicked tab reloads: the plugin's own client
  reloads every open tab, so one that is transcribing too.
- `src/app/update-notice.ts`: the line above the app with the "Reload" button. It warns when a finished transcript
  could not be saved, because a reload discards it.

## Tests, written first

- Core: progress events for a session with a refused chunk; `onRetry` reports the wait then slept.
- `scan`: subfolders, `_processed` and hidden files left out, a long header, a broken file reported while the
  others are listed.
- `model`: statuses, including a new recording under a reused name; the queue; cancel during a job writes
  nothing; existing transcript, offline and missing key send no request; the text survives a failed write, another
  run, a rescan and other folders; kept parts are reused, and only for the same files; unreadable statuses.
- Browser (Chromium): the whole path in the real screen with real folder handles from the origin-private file
  system, real ffmpeg and a fake Gemini; handles stored and restored through IndexedDB; the mic folder is
  unchanged afterwards. Also "Save again", the question before closing, the wake lock, and a recording that is gone.
- `updates`: when a version is offered, activated and loaded, and that none is during a job.
- Built app (Chromium, `tests/built/`): opens, lists sessions and loads ffmpeg with its server stopped; a new version
  accepted in one tab leaves a transcribing tab alone; the browser finds the app installable.
- By hand: the built app served under `/mic-to-markdown/`, looked at in a screenshot.

## Later

- Milestone 1's survey of the real mic, then the state file on the mic and the cleanup with its warning.
- Merging sessions, leaving files out, the storage bar, the reserve and pattern settings.
- Android.
- Whether a published app counts as "making API Clients available to users", for which Gemini's terms ask for the
  paid tier in the EEA.
