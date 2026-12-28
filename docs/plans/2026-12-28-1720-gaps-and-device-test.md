---
kind: plan
date: 2026-12-28
updated: 2026-12-28
code_repo: simon-buildcrew/mic-to-markdown
code_sha: bb310a6
status: built
---

# Gaps in a transcript, and a test for phones

## Goal

1. A topic whose transcript has stretches without words shows each of them: when, how long, why, and a button that
   plays the sound there. Before this change the times stood only in the Markdown file.
2. A page of the live app tests on a phone whether the app can work there, and gives a log to copy. Nothing is sent
   anywhere.

Simon asked for both on 2026-12-28.

## Part 1: gaps

A **gap** is a stretch of a recording for which Gemini gave no words. `renderTopic` writes it as
`> Note [hh:mm:ss]: text`, counted from the start of the recording. The app writes one for every stretch of more than
60 seconds without a word (`COVERAGE_GAP_SEC`), which can be silence, and for a piece that Gemini refused or did not
answer.

- `parseTranscript` also returns `notes: { files: string[]; atSec?: number; text: string }[]`. `files` are those of the
  `Source:` lines above the note; for a note above all of them, and in an earlier transcript, all files. `atSec` is
  missing when the time was changed into something that is not `hh:mm:ss`.
- In `src/app/gaps.ts`, `reasonOf(text)` and `lengthOf(text)` read a note. The first that fits counts:
  - says that a stretch was not sent again after a refusal: "Gemini refused parts near here, so the app stopped asking.
    Words can be missing."
  - starts with `Gemini refused`: "Gemini refused this part."
  - starts with `Gemini did not answer`: "Gemini did not answer for this part."
  - has `no words for the next`: "Gemini returned no words here. It can be silence."
  - anything else, as after an edit: the text of the note.
- A transcript in `model.topics` gets its `gaps`. A gap has a `recording`, and so a play button, only when a recording
  in the folder consists of exactly the note's files and the transcript has the words of all of them. A file name alone
  is not enough: the microphone uses names again.
- **Status.** A recording whose transcript is in the folder has the status `notes` exactly when that file has a note
  about it. Before this change the record in the state decided, which keeps its message after the user has deleted the
  line. Deleting the line is how the user says that nothing is missing. When the transcript is not in the folder, the
  record still decides. The record itself does not change, since the cleanup will read it and must ask before it
  deletes such a recording.
- The text of the status becomes "Transcribed, gaps to check", because the app does not know that words are missing.
  The README explains it the same way.
- **Screen.** Under the recordings of a topic, a `<details>` with "2 gaps to check": one row per gap with the day and
  time, the place in the recording, the length, the reason and a play button. It is open in the bar at the bottom and
  closed in the list of topics. The bar of a single selected recording shows its gaps too. Below the rows stands how to
  get rid of a gap: delete its line in the file, then press "Read the folder again".
- **Playback.** `Player.press(key, recording, gap?)`. With a gap it plays ten seconds from its start, and each further
  press the next ten, up to its end, then from its start again. Without a length it goes on to the end of the recording.
  Each gap has its own position, and playing one sets the recording's own button back to the start.
- A note's time counts on the clock, while a recording's files are joined without the short breaks between them.
  `fromWall` in `src/core/transcript.ts` is the inverse of `toWall`. A time inside a break gives the start of the next
  file. When two files overlap in time, the later one counts.

## Part 2: the test for phones

`device-test.html`, a second page of the build. It does not load the app, so the app cannot read the microphone at the
same time, and the link opens a new tab, so a running transcription goes on. It replaces `public/m1-android-probe.html`,
which wrote to the microphone and did not test the compression. It is linked from the setup cards and from the message
for browsers without folder access. `src/app/device-test.ts` is the element, `src/app/deviceLog.ts` the log.

Each step is a button, because pickers need a click:

1. **Open the microphone.** `showDirectoryPicker({ mode: 'read' })`. Logs the folder's name, every entry of it and its
   subfolders (the first 40) with size and modified time, and what the app's own `scanMic` finds. It opens the first
   recording a second time and logs whether size and modified time are the same: the app recognises a recording by them.
2. **Or choose files.** An `<input type="file" multiple>`, for a phone that does not open the microphone as a folder.
   Logs the same, without opening a file twice: a chosen file is always the same one.
3. **Compress a part.** Reads 16 MB of the longest file, loads ffmpeg, then encodes the first two chunks as a real run
   cuts them. Each of the three is timed on its own. Logs whether the screen lock was granted and when it is lost.
4. **Write a test file.** Picks a folder with `readwrite`, creates `mic-to-markdown-test.md`, writes, closes, reads back
   and deletes. A file of that name that this page did not write is left alone. In a folder with recordings, or in the
   one opened in step 1, it writes nothing: that is the microphone.

The log:

- A line is stored **before** each action and another after it, so the last line names the action during which Android
  ended the page. It is kept in `localStorage`, and the next visit goes on below it.
- Errors keep their name and message (`NotReadableError: ...`), which `scanMic` replaces by a sentence for the user.
- The head has the device: model and Android version from `userAgentData.getHighEntropyValues`, since Chrome's user agent
  says "Android 10; K" on every phone, then memory, cores, storage, screen, and which functions the browser has. It is
  written anew on each visit and does not count towards the limit of 400 lines.
- Notes when the page is hidden or shown again, and errors nobody caught.
- "Copy the log" copies it; it also stands in a read-only text field, for a browser that refuses to copy. "Clear" empties
  it.
- Never holds the Gemini key or what was said. It holds file names, which carry the time of the recording; the page
  says so.

It picks folders without remembering them, so the folders chosen in the app stay as they are.

## Tests, written first

- `markdown`: notes with their files and times: one source, two sources, above all sources, an earlier transcript, a
  time changed by hand.
- `gaps`: the exact reason and the length for every kind of note that `notesOf` writes.
- `transcript`: `fromWall` gives back every time that `toWall` gave, and handles a time inside a break.
- `model`: the gaps of a topic; the status after the line was deleted, with the record unchanged; no play button for a
  reused file name, for a recording that is not in the folder, and for a note above two recordings.
- `player` in Chromium: a gap in the second of two files with a break between them plays the right one of two tones,
  goes on to its end and starts again; a second gap starts at its own beginning.
- `deviceLog`: survives a new instance, keeps the last 400 lines and the head, works when the storage throws, names an
  error, and has the line before an action that never ends.
- Built app: a topic with a gap shows it and plays it; the test page runs all steps with the fake folders, and the log
  has their results and not the key.

## Not part of this

Android itself: what it needs follows from the log. A button that deletes the note's line for the user.
