# Android, part 2: four ways out for a transcript

Status: planned. Comes after `2026-12-28-1830-android-reading.md`.

## Goal

A transcript made on the phone reaches the clipboard, another app, another folder or the Mac with one press. The same
buttons work on the Mac.

## The four buttons

They stand on every topic whose transcript is in the transcripts folder, under a line "Transcript:".

1. **Copy** puts the whole Markdown text on the clipboard.
2. **Share** opens the system's share menu with the transcript as a file.
3. **Download** saves a copy as a `.md` file in the browser's download folder.
4. **Put on the microphone** writes the file into a folder `Transcripts` on the microphone.

The app still saves every transcript into the chosen transcripts folder by itself. No button replaces that.

## Facts the plan rests on

- Chrome shares a file only when its extension and its MIME type are both on a fixed list. The list has `.txt` and
  `text/plain`, and neither `.md` nor `text/markdown`. The limits are 10 files and 50 MiB. (Chromium's
  `ShareServiceImpl.java` and `share_service_impl.cc`, read on 2026-12-28.)
- Clipboard, share menu and permission questions work only shortly after a click.
- `reconcileFromTranscripts` in `src/core/stateStore.ts` counts a recording as transcribed when a transcript in the
  folder names it in a `Source:` line. So a transcript copied to the Mac's folder is enough; no state has to travel.
- A file has the same name, size and modified time on the phone and on the Mac (25 of 25 recordings, 2026-12-28).
- `scanMic` skips files that are not recordings, so a folder `Transcripts` does not disturb the scan.
- The microphone already carries folders of other systems (`System Volume Information`, `LOST.DIR`) and still records.
  That it tolerates a folder of ours is likely but untested.

## Decisions

1. **The text is read from the file at the press**, not from the memory of the app, because the user edits the files.
2. **Share sends `<name>.txt` with type `text/plain`**, with unchanged Markdown inside. The button is hidden where
   `navigator.canShare` refuses such a file.
3. **The microphone stays opened read-only.** Only the press on "Put on the microphone" asks the browser for write
   access, and the browser shows its own question. A refusal leaves everything as it was and is said in one line.
4. **On the microphone the app writes only in `Transcripts`**, and only `*_transkript.md` files. It never touches a
   recording and deletes nothing.
5. **A file of the same name with other text there is replaced only after a question.** The same text is not written
   again.
6. **The button is off while a transcription runs**, so that nothing writes to the microphone while it is being read.
7. **Coming back:** when the microphone holds transcripts that the transcripts folder lacks, a line above the topics
   says how many, with the button "Copy them into the folder". The app copies nothing by itself. A name that the
   folder already has is never overwritten.
8. The state file on the microphone is not part of this. Records stay in the browser.
9. After a press the card says what happened: "Copied.", "On the microphone.", or the error.

## Changes

- `src/app/browser.ts`: ask for write access to the microphone; clipboard, share and download as functions that a test
  can replace.
- `src/core/micTranscripts.ts` (new): list, read and write the transcripts on the microphone.
- `src/app/model.ts`: read a transcript's text by file name; the transcripts missing in the folder; the copying.
- `src/app/topic-list.ts`: the four buttons and their result. `unsavedView` uses the same download function.
- `src/app/mic-app.ts`: the line of decision 7.
- `README.md`: when the app writes to the microphone.

## Tests, written first

- Copy, Share and Download get the text as it is in the file now, after an edit from outside.
- The shared file is named `.txt`, has the type `text/plain` and the same bytes.
- Write access is asked for only by the press on button 4; a refusal writes nothing.
- Writing goes to `Transcripts` only; every other entry of the fake microphone stays as it was (property test).
- Same text: no write. Other text: a question first, and "Leave it" writes nothing.
- A microphone with two transcripts, one of them in the folder: the line says one, copying adds that one and leaves the
  other unchanged, and its recordings then count as transcribed.
- The microphone removed in the middle: an error on the card, and the transcript in the folder is unharmed.
- In the built app at 380 and 750 px: the four buttons are reachable and at least 44 px high on touch.

## Checks by Simon on the phone

- After pressing button 4 once: does the microphone still record, and does Chrome allow writing at all?
- Which apps the share menu offers, and whether they take the `.txt` file.

## Not in this part

- Several transcripts in one press.
- Deleting recordings or transcripts on the microphone.
