# Mic-to-Markdown

A static web app for Chrome and Edge that turns recordings from an Insta360 Mic Pro into Markdown transcripts.

1. It reads the microphone's recording folder over USB-C with the File System Access API.
2. It joins the 30-minute WAV files that the mic splits a long recording into.
3. It cuts each recording into chunks of at most 14 minutes and compresses them in the browser with ffmpeg.wasm.
4. It sends the chunks to Google's `gemini-transcribe-1` with speaker diarization.
5. It writes one Markdown file per topic into a local folder you pick. A topic is one recording, or several that belong together.

Everything runs in the browser. The Gemini API key stays in the browser's local storage.

## Use it

Open https://simon-buildcrew.github.io/mic-to-markdown/ in Chrome or Edge on a computer.

1. Connect the microphone and choose its folder under "Recordings". A folder with copied WAV files works too. The app opens it read-only and cannot change or delete a recording.
2. Choose the folder for the Markdown files under "Transcripts".
3. Enter a Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey).
4. Select what belongs together, and press "Transcribe". Several recordings become one file, one after another. A name is optional and becomes part of the file name. Keep this tab in front and the computer plugged in until the file name appears: browsers slow down hidden tabs, and a sleeping computer stops the work.

The days are lanes on one clock, the newest on top; on a narrow screen they are a list.

- Click a recording to select it, drag over a lane to select a stretch, or hold Shift and click to select up to there. Recordings under 10 seconds and those with a topic are left out of a stretch; "Include" adds them.
- By keyboard, Tab reaches a lane and the arrow keys its recordings. Space selects, Shift with an arrow key extends, P plays, Enter goes on to the name, Escape closes the bar at the bottom.
- A dashed frame suggests a topic: recordings without a long break between them. "Make a topic" accepts it. The slider sets how long a break has to be to end a group.
- "Play 10 s" plays the start of a recording, and each further press the next ten seconds. Quiet recordings are raised to a level you can hear.
- "Keep as a topic" prepares a topic without transcribing it. Prepared topics are stored in this browser only, and "Undo" takes back changes to them until a transcription starts.
- "Add to" puts recordings into another topic. In a finished topic they go to the end of its file, and what the file has stays as it is, your edits included.

If a run fails or you cancel it, the finished parts are kept in the browser for 30 days, and "Transcribe" continues from there. This also works after the tab was closed, after the microphone was reconnected, or the next day when the daily quota was used up. If only saving the file failed, press "Save again" or download the transcript; nothing is sent to Google again.

Each transcript in the folder has buttons that pass on its file as it is at that moment, your edits included:

- "Copy" puts the whole text on the clipboard.
- "Share" opens the system's share menu, for reading the transcript in another app. It sends a `.txt` file, because Chrome does not share `.md`, and the app does not recognise that file as a transcript. The button is there only where the browser can share files.
- "Download" saves a copy as a `.md` file, for example to bring it into the transcripts folder of another computer. Keep its name: only files whose names end in `_transkript.md` count, so not one that the browser renamed to `..._transkript (1).md`.

"Transcripts without a recording" lists the files whose recordings are not on the microphone, or are in a newer transcript. While no microphone is connected, these are all transcripts.

Whether the app works on a phone is not known yet. The [device test](https://simon-buildcrew.github.io/mic-to-markdown/device-test.html) tries it there step by step, sends nothing, and gives a log to copy. Its last step is the only place that writes to the microphone: a small test file, into a folder that you choose. Copy the recordings off the microphone before you press it.

After the first visit the app also opens without a network, and Chrome and Edge can install it like a program. Transcribing needs the internet. When a new version is ready, the app offers a "Reload" button; it never reloads by itself, and the button waits for a running transcription.

The audio is sent to Google. Transcribe only conversations whose participants agreed to that.

## The transcript

```markdown
---
title: "Transcript 2026-12-21 08:57"
date: 2026-12-21T08:57:54+01:00
model: gemini-transcribe-1
mode: verbatim
post_processed: false
format: topic-1
---

# Transcript 2026-12-21 08:57

Each recording has its own section. Speakers are not matched between recordings: R1-S1 and R2-S1 can be the same
person or two different ones. Times count from the start of the recording.

| Recording | Date | Time | Length |
| --- | --- | --- | --- |
| 1 | 2026-12-21 | 08:57 to 09:01 | 4 min |

## Recording 1: 2026-12-21, 08:57 to 09:01

Source: audio_261221_085754_32bit_orig.wav

**[00:00:02] R1-S1:** Good morning.

> Note [00:03:10]: no words for the next 75 s; the transcription may be incomplete.
```

- `R1-S2` is the second speaker of recording 1. A `> Note` marks a gap: a stretch for which Gemini gave no words, often because it was silent. The app lists the gaps of a topic with a button that plays each of them. If nothing is missing, delete the line and press "Read the folder again".
- You can edit the file: correct words, replace `R1-S1` by a name, add notes. Leave three things as they are: the front matter, the `## Recording` headings and the `Source:` lines. The `Source:` lines tell the app which recordings the file covers. If you delete a recording's section, the app lists it as not transcribed again.
- A new transcript never replaces a file; it takes the next free name, such as `2026-12-21_08-57_2_transkript.md`. The app asks first when the folder already has a transcript that lists one of the recording's files.
- "Transcribe again" asks first. For a selected recording it replaces only that recording's section and discards the edits in it; for a topic it replaces the whole file. If you change that text after you agreed, the app does not touch it.
- Transcripts of earlier versions list their recordings under `source_files`. They stay as they are and keep counting. "Transcribe again" replaces such a file as a whole, or writes a new one when it covers more than this recording.

## Development

```sh
npx pnpm@12.26.0 install
npx pnpm@12.26.0 test
npx pnpm@12.26.0 dev
```

The tests of the encoder, of the whole screen and of the built app with its service worker run in a headless Chromium, outside CI:

```sh
npx pnpm@12.26.0 exec playwright install chromium-headless-shell
npx pnpm@12.26.0 test:browser
```
