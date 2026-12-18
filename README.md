# Mic-to-Markdown

A static web app for Chrome and Edge that turns recordings from an Insta360 Mic Pro into Markdown transcripts.

1. It reads the microphone's recording folder over USB-C with the File System Access API.
2. It groups the mic's 30-minute WAV files into recording sessions.
3. It cuts each session into chunks of at most 14 minutes and compresses them in the browser with ffmpeg.wasm.
4. It sends the chunks to Google's `gemini-transcribe-1` with speaker diarization.
5. It writes `YYYY-MM-DD_HH-MM_transkript.md` into a local folder you pick.

Everything runs in the browser. The Gemini API key stays in the browser's local storage.

## Development

```sh
npx pnpm@12.26.0 install
npx pnpm@12.26.0 test
npx pnpm@12.26.0 dev
```

The encoder's tests run ffmpeg.wasm in a headless Chromium, outside CI:

```sh
npx pnpm@12.26.0 exec playwright install chromium-headless-shell
npx pnpm@12.26.0 test:browser
```
