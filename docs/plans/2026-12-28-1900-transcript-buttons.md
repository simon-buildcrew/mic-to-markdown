# Android, part 2: four ways out for a transcript

Status: step A built. Step B waits for the try on the microphone.

## Goal

A transcript made on the phone reaches the clipboard, another app, another folder or the Mac. The same buttons work on
the Mac.

1. **Copy** puts the whole Markdown text on the clipboard.
2. **Share** opens the system's share menu with the transcript as a file.
3. **Download** saves a copy as a `.md` file in the browser's download folder.
4. **Put on the microphone** writes the file into a folder `Transcripts` on the microphone.

The app still saves every transcript into the chosen transcripts folder by itself. No button replaces that.

## Order

- **Step A:** Copy, Share, Download, and a try on the device test page that writes into a folder on the microphone.
- **Step B:** button 4 and the way back into the Mac's folder, once that try has passed. A microphone can hold the only
  copy of a recording, so writing to it is tried before anything is built on it.

## Facts

- Chrome shares a file only when its extension and its MIME type are both on a fixed list. The list has `.txt` and
  `text/plain`, and neither `.md` nor `text/markdown`. (Chromium's `ShareServiceImpl.java` and
  `share_service_impl.cc`, read on 2026-12-28.) `navigator.canShare` can be missing altogether.
- Chromium lets a page use the clipboard, the share menu and permission questions for 5 seconds after a click.
- `reconcileFromTranscripts` in `src/core/stateStore.ts` counts a recording as transcribed when a transcript in the
  folder names its file in a `Source:` line, or in `source_files` in earlier transcripts. It compares the name alone.
- `readTranscripts` counts only files whose name ends in `_transkript.md`. A shared `.txt` or a file that the browser
  renamed to `..._transkript (1).md` does not lead back into the app.
- `Blob.text()` drops a byte order mark and replaces bytes that are not UTF-8.
- `AppModel.topics` leaves out a transcript that covers no recording on the connected microphone.

## Step A

### Decisions

1. **The file is read at the press**, not taken from the app's memory, because the user edits the files.
2. **Share and Download pass on the file's bytes unchanged.** Copy uses `readExactly` and says so when the file is not
   UTF-8.
3. **Share sends `<name>.txt` with type `text/plain`.** The button is hidden where `navigator.canShare` is missing or
   refuses such a file. Closing the share menu (`AbortError`) counts as nothing happened. When the 5 seconds have
   passed (`NotAllowedError`), the card says "Press Share again", and the second press shares the bytes already
   read. They are kept for a minute at most, and not after the folder was read again.
4. **Copy calls the clipboard at once** with a `ClipboardItem` that holds a promise of the text, so that a slow read does not use up
   the click. A slow read that ends after a later press on Copy does not replace that text. A byte order mark is
   left out.
5. **The transcripts of the folder without a recording on the microphone are listed too**, under the topics, with their
   title and these three buttons. They also show when no microphone is connected: on a phone the microphone is usually
   unplugged by the time the transcript is needed.
6. After a press the card says what happened: "Copied.", "Downloaded.", or the error. After sharing it says nothing.
7. **The try on the device test page** is a fifth step:
   - it opens a folder picker of its own, in which the user creates or chooses `Transcripts` on the microphone;
   - it needs a microphone with recordings from step 1;
   - it refuses a folder that has recordings in it, and one that is not on that microphone. Chrome on Android cannot
     say whether one picked folder is inside another, so there the names are compared, and after writing the file is
     looked for on the microphone;
   - it writes `mic-to-markdown-test.md`, reads it back and leaves it there, so that the user can check whether the
     microphone still records with it;
   - the page asks the user before the press to copy the recordings off the microphone first.

### Changes

- `src/app/browser.ts`: clipboard, share and download as functions that a test can replace.
- `src/app/ways-out.ts` (new): what the three buttons do and what the card says afterwards.
- `src/app/model.ts`: the transcripts without a recording.
- `src/app/topic-list.ts`: the buttons and their result. `unsavedView` uses the same download function and keeps
  `markDownloaded`.
- `src/app/mic-app.ts`: the list of decision 5.
- `src/app/device-test.ts`: the fifth step.
- `README.md`: the buttons; Share is for reading elsewhere, Download for the Mac's folder.

### Tests, written first

- Each button passes on the file as it is now, after an edit from outside.
- Share: named `.txt`, type `text/plain`, the same bytes, also for a file with a byte order mark and one that is not
  UTF-8. Hidden without `canShare`. `AbortError` shows nothing. `NotAllowedError` asks for a second press, which shares.
- Copy works in the built app when reading the file takes longer than 5 seconds.
- A file that has disappeared from the folder: an error on the card.
- A transcript without a recording is listed with and without a microphone, and disappears from that list when its
  recording is back.
- In the built app at 380 and 750 px the buttons do not overflow and are at least 44 px high on touch.
- The device test refuses a folder with recordings and one outside the microphone, and leaves the test file in the
  right one.

## Step B, after the try

What the review of this plan settled, to be worked out when the try has passed:

- **Write access only for `Transcripts`**, through a folder picker of its own. Asking for write access to the whole
  microphone would make the recordings deletable for the app, on the Mac also on later visits without a question.
- **Which transcripts are new is decided by their recordings, not by their file name.** The same name can belong to
  another recording, and an edited transcript can have a new name.
- **A transcript that names a recording without a valid date never marks a recording by itself.** The microphone uses
  names again while its clock is not set, so an old transcript could mark a new recording as transcribed.
- **Nothing on the microphone is replaced without a question**, and not when the file changed after the question.
- **After writing, the file is read back before the card says it is there.** An empty file counts as absent.
- **Writing to the microphone and reading from it never run at the same time**, in both directions.
- The texts that call the microphone read-only are corrected: `README.md`, `src/app/mic-app.ts`, `src/app/browser.ts`,
  `src/core/stateStore.ts`.

## Not in this part

- Several transcripts in one press.
- Deleting recordings or transcripts on the microphone.
