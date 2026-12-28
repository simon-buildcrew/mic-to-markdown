# Mic-to-Markdown

A static web app for Chrome and Edge that turns recordings from an Insta360 Mic Pro into Markdown transcripts.

1. It reads the microphone's recording folder over USB-C with the File System Access API.
2. It joins the 30-minute WAV files that the mic splits a long recording into.
3. It cuts each recording into chunks of at most 14 minutes and compresses them in the browser with ffmpeg.wasm.
4. It sends the chunks to Google's `gemini-transcribe-1` with speaker diarization.
5. It writes `YYYY-MM-DD_HH-MM_transkript.md` into a local folder you pick.

Everything runs in the browser. The Gemini API key stays in the browser's local storage.

## Use it

Open https://simon-buildcrew.github.io/mic-to-markdown/ in Chrome or Edge on a computer.

1. Connect the microphone and choose its folder under "Recordings". A folder with copied WAV files works too. The app opens it read-only and cannot change or delete a recording.
2. Choose the folder for the Markdown files under "Transcripts".
3. Enter a Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey).
4. Press "Transcribe" on a recording. Keep this tab in front and the computer plugged in until the file name appears: browsers slow down hidden tabs, and a sleeping computer stops the work.

If a run fails or you cancel it, the finished parts are kept in the browser for 30 days, and "Transcribe" continues from there. This also works after the tab was closed, after the microphone was reconnected, or the next day when the daily quota was used up. If only saving the file failed, press "Save again" or download the transcript; nothing is sent to Google again.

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

- `R1-S2` is the second speaker of recording 1. A `> Note` marks a stretch whose words are missing.
- You can edit the file: correct words, replace `R1-S1` by a name, add notes. Leave three things as they are: the front matter, the `## Recording` headings and the `Source:` lines. The `Source:` lines tell the app which recordings the file covers. If you delete a recording's section, the app lists it as not transcribed again.
- A new transcript never replaces a file; it takes the next free name, such as `2026-12-21_08-57_2_transkript.md`. The app asks first when the folder already has a transcript that lists one of the recording's files.
- "Transcribe again" asks first. It then replaces only the recording's section and discards the edits in it. If you change that section after you agreed, the app does not touch it.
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
