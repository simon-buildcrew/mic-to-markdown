---
kind: plan
date: 2026-12-18
code_repo: simon-buildcrew/mic-to-markdown
code_sha: see the commit that last changed this file
status: draft, before review
---

# Milestone 3: the app's screens and the PWA shell

## Goal

Spec section 11 and Milestone 3 (the spec is in the private simon repo, `mic-to-markdown/spec.md`): a page in
Chrome or Edge that connects the mic's folder and a Git workspace folder, lists the recording sessions, transcribes
the selected ones with progress and cancelling, frees space on the mic, and keeps working offline once loaded. The
core modules of Milestone 2 do the work; this milestone adds the screens, the wiring to the browser's APIs, and
the hooks the screens need from the core.

## What the plan rests on

- Milestone 2 is done: `wavHeader`, `sessionGrouper`, `stateStore`, `ffmpegWorker`, `geminiClient`, `cleanup`,
  `markdown`, `pipeline`, 257 tests (`docs/plans/2026-12-18-0214-milestone-2-core-modules.md`).
- Milestone 1, the hardware check, is not done. Until it is:
  - the file pattern stays the spec's `*_orig*.wav`, the names' timestamps local time;
  - the capacity for the storage bar is the spec default of 31,000,000,000 bytes;
  - whether Android Chrome offers `showDirectoryPicker` with read-write access to the mic is unknown
    (`m1-android-probe.html` asks it). This milestone targets desktop Chrome and Edge; Android gets what the
    same code gives it, and its own pass after Milestone 1.
- The workspace has no PWA prior art (searched every repo for `vite-plugin-pwa`, `serviceWorker.register`,
  `registerSW`). `bc-web-app` uses React 18 with `@testing-library/react`.
- `transcribeSession` writes the transcript, then the state, and nothing before both are done, so cancelling
  between chunks leaves `transcribe-state.json` untouched.

## Decisions open for Simon

Each has a recommendation; the plan below is written as if it were taken.

- **UI library.** Recommended: React 19 with `@vitejs/plugin-react`, the team's library in `bc-web-app`, tested
  with `vitest-browser-react` in the existing Playwright browser mode. Alternatives: Preact (the same API in a
  smaller bundle, a second library in the team), or no library (plain DOM code; the session list with expand,
  merge and checkboxes becomes hand-written bookkeeping).
- **UI language.** Recommended: English, like the spec, the transcript's notes and the file names' other words.
  Alternative: German.
- **Post-processing and glossary.** The spec's settings drawer has a post-processing toggle, a model selector and a
  glossary editor. `postProcess` is not built, and whether it is wanted is open since Milestone 2. Recommended:
  leave the three out of the drawer until that is decided. Alternative: show them disabled, marked "not built".

## Design

### Layers

1. **Browser adapters** (`src/app/browser.ts`): the only code that touches `showDirectoryPicker`, permissions,
   IndexedDB handle storage, `localStorage`, downloads and `fetch`. Each is an injectable function, so tests
   replace it.
2. **App model** (`src/app/model.ts`): framework-free state and actions: connect folders, scan the mic, group
   sessions, select, merge, exclude, transcribe a queue, cancel, plan and run a cleanup. Tested in Node with the
   existing `FakeDir` and the conversation fixture, like the pipeline.
3. **Views** (`src/app/*.tsx`): render the model and call its actions. Tested in Chromium for what a user sees
   and clicks; logic stays in the model.

### Connection bar

- **Mic folder**: "Connect mic" opens `showDirectoryPicker({ mode: 'readwrite', id: 'mic' })`.
  - The handle is kept in IndexedDB (spec section 7), so the next visit shows the folder at once; the browser
    asks for permission again on the first click ("Reconnect").
  - Badge "Read/Write" or "Read-only", from `queryPermission({ mode: 'readwrite' })`. Read-only uses
    `fallbackStore` (IndexedDB) and disables the cleanup.
  - Storage bar: used bytes (all WAV files) of the capacity in `state.device.totalCapacityBytes`, else 31 GB, and
    hours of recording left at `estimatedBytesPerHour`.
- **Workspace folder**: "Choose workspace" opens a second picker (`id: 'workspace'`), kept the same way. Without
  one, a transcript downloads as a file ("Browser download"), and the session is marked transcribed with that
  file name.
- **Settings** button.

### Session list

- On connect, and on "Rescan": list the mic folder, keep names matching the file pattern, read each WAV header
  (first 64 KB), reconcile the state with the workspace's transcripts (`reconcileFromTranscripts`), and group
  with `groupSessions`.
- Rows newest first: checkbox, start date and time, total duration, file count, status badge, expand toggle.
  - Status: Pending, Transcribed, Transcribed with notes (a file's `errorMessage` on a transcribed file), Error,
    from the files' records.
  - Expanded: each file with its time, duration, status, and a checkbox to leave it out (`excludeFile`).
- Actions: "Transcribe selected", "Merge selected into one session" (`mergeSessions`, two or more adjacent
  selected), "Clean up storage" (disabled read-only).
- Merges and left-out files live in the page until the next scan; transcribing a merged session records it in
  `state.sessions` as usual.

### Progress and cancelling

- `transcribeSession` gets an optional `onProgress(event)` in its options, and `transcribeChunk` an optional
  `onRetry({ attempt, of, waitMs, status })`. Events:
  - `{ chunk, of, step: 'encoding' | 'transcribing' | 'writing' }` per planned chunk;
  - `{ chunk, request }` for each further request of `recoverChunk` (refused halves, stretches sent again);
  - retries: "Gemini busy (HTTP 503), attempt 4 of 20, next in 40 s".
- The queue runs the selected sessions one after another, oldest first. "Cancel" aborts the running session's
  `AbortController` and drops the rest of the queue; a cancelled session writes nothing.
- A finished session shows its transcript's name and its notes; a failed one its error and a "Try again".

### Settings drawer

- Gemini API key: a password field with a show toggle, kept in `localStorage` only, never in the state file.
- Reserve for the cleanup: `minFreeHours` (default 24), in the state file's settings.
- File pattern: default `*_orig*.wav`, in `state.device.filePattern`.
- Chunk overlap: 60 s (Simon, 2026-12-18), in the state file's settings; not editable in the drawer.

### Cleanup

- "Clean up storage" runs `planCleanup` and shows what it would delete: oldest first, size, status.
- `needsConfirmation` opens the spec's warning modal listing the untranscribed recordings with date and length;
  deleting needs a second, explicit click. `delete` asks once. Then `executeCleanup`, then a rescan.

### PWA shell

- `vite-plugin-pwa` (2.0.0, Vite 8 in its peer range) generates the service worker with Workbox and precaches
  the built app: HTML, JS, CSS and the ffmpeg core (`@ffmpeg/core` wasm, 32 MB; Workbox skips files over 2 MB
  unless `maximumFileSizeToCacheInBytes` is raised). A manifest with name,
  icons and `display: standalone`.
- The Gemini API is never cached: transcription needs the network.
- An update is taken on the next start, not mid-session, so a running transcription is never reloaded.

### Test seams in the core

- `transcribeSession` options: `onProgress`.
- `transcribeChunk` options: `onRetry`; `geminiTranscriber` passes it through.
- Nothing else in the core changes.

## Tests, written first

- Model (Node, `tests/app/model.test.ts` plus a property test):
  - a scan groups the fake mic's files into sessions newest first, with the statuses the state file and the
    workspace's transcripts give;
  - merge, leave out a file, and the selection survive re-rendering but not a rescan;
  - the queue transcribes selected sessions oldest first; cancelling during the second writes the first's
    transcript and state, and nothing of the second;
  - read-only: transcribing writes state to the IndexedDB store, the cleanup is unavailable;
  - without a workspace folder, the transcript goes to the download adapter;
  - the API key never appears in anything written to the mic (property: any settings and key, any queue).
- Core seams: `onProgress` fires encoding, transcribing and writing for every chunk in order; `onRetry` fires
  once per retry with the wait the client then sleeps.
- Views (Chromium, `tests/browser/app.test.tsx`): connect with a fake picker, see the sessions, expand one,
  transcribe it with a fake Gemini, watch the steps, cancel, open the cleanup's warning and confirm.
- One end-to-end check in the browser with a real `FileSystemDirectoryHandle` from the origin-private file
  system (`navigator.storage.getDirectory()`) holding synthetic WAVs, the real ffmpeg encoder, and a fake
  Gemini: the transcript file appears in the workspace folder and the state file on the "mic".
- PWA: the build's `dist/` holds `sw.js`, the manifest and a precache list that names the ffmpeg wasm.

## Docs

- `README.md`: how to use the app.
- The milestone-2 plan's "Not in this milestone" points here.

## Not in this milestone

- Android-specific handling (after Milestone 1).
- Post-processing and the glossary.
- The deploy workflow (Milestone 4) stays as it is; it serves whatever `pnpm build` makes.
