# Android, part 1: read the microphone in large pieces

Status: built. The time on the phone is not measured yet.

## Goal

Compressing a recording on an Android phone takes seconds per part, not minutes.

## What the device test showed

A Samsung SM-F966B with Android 17 and Chrome 159, the microphone attached by USB, 2026-12-28:

- Chrome opens the microphone's top folder. A file keeps its size and modified time when it is opened again.
- The app's scan reads all 26 recordings in 2.0 s and leaves none out.
- 16.8 MB read in one request take 1.3 s, which is 12.5 MB/s.
- Two parts of 840 s (161.3 MB each) were compressed in 204.6 s and 292.7 s. ffmpeg.wasm did not run out of memory.
- A file can be created, written, read back and deleted in a folder on the phone.

## Why it is slow

`ChunkEncoder` mounts the chunk with WORKERFS, which reads the `Blob` whenever ffmpeg asks for data. ffmpeg asks for
32 768 bytes at a time: measured in Chromium on a Mac, a WAV of 240 s caused 1 407 reads, 1 406 of them of that size.

- A part of 840 s is 161.3 MB and so needs about 4 922 reads.
- 204.6 s and 292.7 s are then 42 ms and 59 ms per read.
- With the audio in memory, the Mac compressed the 240 s in 0.56 s. A slower processor alone does not explain minutes.

That the reads are the cause on the phone is an inference: the test did not time reading and computing apart. Two things
it does not explain: the second part took 43 % longer for the same number of reads, and the read speed was measured only
once, at the start of the file. The page stayed visible and the screen lock held during both parts.

## Decisions

1. **ffmpeg reads up to 4 MiB at a time**, by the input option `-max_size 4194304` of its WAV reader. That is the
   largest value it accepts; 16 MiB is refused with "Result not representable".
   - 240 s of audio then need 12 reads instead of 1 407, and the MP3 is the same byte for byte.
   - A part of 840 s needs about 40 reads. At the measured speed that is about 15 s of reading on the phone.
2. **The chunk is not copied first.** A copy of 161 MB per part would lie in the browser's storage, a second one while
   the next part is read, and an abort would have to wait for the running piece. It stays the way out if the phone turns
   out to read 4 MiB slowly.
3. **All devices take this path.** A switch for Android would be a second path that nobody tests on the Mac.
4. **The device test times reading and computing apart:**
   - it reads the first part in pieces of 4 MiB and logs the shortest, median and longest time of a piece;
   - it compresses 840 s of noise made in memory, which is the computing alone;
   - it compresses the first two parts from the microphone, as before.

## Changes

- `src/core/ffmpegWorker.ts`: the option in `ffmpegArgs`, with the reason.
- `src/app/device-test.ts`: the two new steps.

`recoverChunk` in `src/core/pipeline.ts` stays as it is. It turns an encoder error into "the microphone is no longer
reachable" when the recording cannot be read, and nothing about those errors changes.

## Tests, written first

- In Chromium, with a core that counts its reads: a chunk of 60 s is read in at most 5 requests, and the MP3 equals the one made
  without the option.
- The cancelling test uses a longer recording, because encoding becomes faster and the abort must land in the middle.
- The device test in the built app logs the new steps.

## Checks after the build

- All Node and Chromium tests.
- Simon runs step 3 of the device test on the phone again. Goal: at most 60 s per part, reading and compressing
  together. If it is missed, slow noise means the computing is the cause, and slow pieces mean the microphone is.

## Not in this part

- The app itself on the phone with a real transcription.
- The ways out for a transcript: `2026-12-28-1900-transcript-buttons.md`.
