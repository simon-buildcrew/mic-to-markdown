---
kind: plan
date: 2026-12-28
updated: 2026-12-28
code_repo: simon-buildcrew/mic-to-markdown
code_sha: bb310a6
status: planned
---

# Gaps in a transcript, and a test for phones

## Goal

1. A topic whose transcript has stretches without words shows each of them: when, how long, why, and a button that
   plays the sound there. So far the times stand only in the Markdown file.
2. The live app can test on a phone whether it can work there, and gives a log to copy. Nothing is sent anywhere.

Simon asked for both on 2026-12-28.

## Part 1: gaps

A **gap** is a stretch of a recording for which Gemini gave no words. `renderTopic` writes it as
`> Note [hh:mm:ss]: text`, counted from the start of the recording. The app writes one for every stretch of more than
60 seconds without a word (`COVERAGE_GAP_SEC`), which can be silence, and for a piece that Gemini refused or did not
answer.

- `parseTranscript` also returns `notes: { files: string[]; atSec: number; text: string }[]`. `files` are those of the
  `Source:` lines above the note; for a note above all of them, and in an earlier transcript, all files.
- In `src/app/gaps.ts`, `gapOf(note)` gives `lengthSec` from `the next N s`, or nothing when the text was changed by
  hand, and a reason in plain words:
  - `Gemini refused` : "Gemini refused this part."
  - `did not answer` : "Gemini did not answer for this part."
  - `no words` : "Gemini returned no words here. It can be silence."
  - anything else: the text of the note.
- A transcript in `model.topics` gets `gaps: { recording?: string; atSec; lengthSec?; reason }[]`. `recording` is the
  key of the recording in the folder that has the note's files, and is missing when it is not there.
- **Status.** A recording whose transcript is in the folder has the status `notes` exactly when that file has a note
  about it. Today the status comes from the record in the state, which keeps its message after the user has deleted the
  line. Deleting the line is how the user says that nothing is missing. When the transcript is not in the folder, the
  record decides, as before. The record itself does not change, since the cleanup will read it.
- The text of the status becomes "Transcribed, gaps to check", because the app does not know that words are missing.
- **Screen.** Under the recordings of a topic, a `<details>` with "2 gaps to check": one row per gap with the time of
  day, the place in the recording, the length, the reason and a play button. It is open in the bar at the bottom and
  closed in the list of topics. The bar of a single selected recording shows its gaps too. Below the rows: "If nothing
  is missing, delete the line that starts with > Note in the file. Quiet sound is made louder, so silence can hiss."
- **Playback.** `Player.press(key, recording, gap?)`. With a gap it plays ten seconds from its start, and each further
  press the next ten, up to its end, then from its start again. A note's time counts on the clock (`wallStartSec`),
  while a recording's files are joined without the short breaks between them, so the stretch is found through
  `ChunkRange.wallStartSec` and cut with `subChunk`.

## Part 2: the test for phones

A page of its own inside the app, at `#test`, linked from the start screen and from the message for browsers without
folder access. `src/app/device-test.ts` is the element, `src/app/deviceLog.ts` the log.

Each step is a button, because pickers need a click:

1. **Open the microphone.** `showDirectoryPicker({ mode: 'read' })`, then `scanMic`. Logs the number of files, name,
   size and format of up to 30 of them, every unreadable one with its reason, and how long it took.
2. **Or choose files.** An `<input type="file" multiple>`, for a phone that does not open the microphone as a folder.
   Logs the same.
3. **Compress a part.** Takes the longest recording found, cuts its first chunk as a real run does (14 minutes at
   most) and encodes it with `ChunkEncoder`. Logs the reading speed over 16 MB, the seconds of audio, the time, and the
   size of the MP3. The screen lock is held meanwhile.
4. **Write a test file.** Picks a folder with `readwrite`, writes `mic-to-markdown-test.md`, reads it back and deletes
   it. A file of that name that is already there is left alone and logged.

The log:

- Starts with the browser, the platform, memory, cores, storage, screen size, and which functions the browser has.
- Has a time on every line, and notes when the page is hidden or shown again, and errors nobody caught.
- Is stored in `localStorage` after every line, so it survives when Android ends the page for lack of memory. The next
  visit adds to it below a line that says the page was opened again. It keeps the last 400 lines.
- "Copy the log" copies it; it also stands in a read-only text field, for a browser that refuses to copy. "Clear" empties
  it.
- Never holds the Gemini key or what was said. It holds file names, which carry the time of the recording; the page
  says so.

It picks folders without remembering them, so the folders chosen in the app stay as they are.

## Tests, written first

- `markdown`: notes with their files and times: one source, two sources, above all sources, an earlier transcript, a
  note changed by hand.
- `gaps`: every text that `notesOf` can write gives a length and one of the first three reasons.
- `model`: the gaps of a topic; the status after the line was deleted, with the record unchanged; a gap whose recording
  is not in the folder.
- `player` in Chromium: a gap in the second of two files with a break between them plays the right samples (two tones),
  and goes on to its end and starts again.
- `deviceLog`: survives a new instance, keeps the last 400 lines, works when the storage throws.
- Built app: a topic with a gap shows it and plays it; the test page runs all four steps with the fake folders, and the
  copied log has their results and not the key.

## Not part of this

Android itself: what it needs follows from the log. A button that deletes the note's line for the user.
