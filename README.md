# Mic-to-Markdown

A static web app for Chrome and Edge that turns recordings from an Insta360 Mic Pro into Markdown transcripts.

1. It reads the microphone's recording folder over USB-C with the File System Access API.
2. It groups the mic's 30-minute WAV files into recording sessions.
3. It cuts each session into chunks of at most 14 minutes and compresses them in the browser with ffmpeg.wasm.
4. It sends the chunks to Google's `gemini-transcribe-1` with speaker diarization.
5. It writes `YYYY-MM-DD_HH-MM_transkript.md` into a local folder you pick.

Everything runs in the browser. The Gemini API key stays in the browser's local storage.

## Use it

Open https://simon-buildcrew.github.io/mic-to-markdown/ in Chrome or Edge on a computer.

1. Connect the microphone and choose its folder under "Recordings". A folder with copied WAV files works too. The app opens it read-only and cannot change or delete a recording.
2. Choose the folder for the Markdown files under "Transcripts".
3. Enter a Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey).
4. Press "Transcribe" on a session. Keep this tab in front and the computer plugged in until the file name appears: browsers slow down hidden tabs, and a sleeping computer stops the work.

If a run fails or you cancel it, the finished parts are kept while the tab stays open, and "Transcribe" continues from there. This also works after the microphone was reconnected, or the next day when the daily quota was used up. If only saving the file failed, press "Save again" or download the transcript; nothing is sent to Google again.

After the first visit the app also opens without a network, and Chrome and Edge can install it like a program. Transcribing needs the internet. When a new version is ready, the app offers a "Reload" button; it never reloads by itself, and the button waits for a running transcription.

The audio is sent to Google. Transcribe only conversations whose participants agreed to that.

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
