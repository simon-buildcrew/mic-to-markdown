# Android, part 1: read the microphone in large pieces

Status: planned.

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

That the reads are the cause on the phone is an inference: the test did not time reading and computing apart.
Decision 4 makes the next log show it.

## Decisions

1. **`ChunkEncoder.encode` copies the chunk off the microphone first**, in pieces of 16 MiB, and mounts the copy. At the
   measured speed a part takes about 13 s to read.
2. **Each piece becomes a `Blob` of its own, and the copy is a `Blob` of those.** The browser keeps blobs outside the
   page's heap and may move them to disk, so the page holds one piece at a time. ffmpeg's 2 GiB heap still never holds
   the chunk.
3. **All devices take this path.** A switch for Android would be a second path that nobody tests on the Mac.
4. **The device test logs reading and compressing as two steps**, each with its time.
5. The copy is dropped after the chunk. Nothing is written to a folder or to IndexedDB.

## Changes

- `src/core/ffmpegWorker.ts`: a function `copyOf(blob, signal, pieceBytes)` that reads the pieces one after the other;
  `encode` calls it before the mount. The comment on `ChunkEncoder` gives the reason.
- `src/app/device-test.ts`: `compress` copies the part as a step of its own and then encodes the copy.
- `docs`: this plan's status.

`recoverChunk` in `src/core/pipeline.ts` stays as it is. It already turns an encoder error into "the microphone cannot
be reached" when the recording is no longer readable, and an error from `copyOf` arrives there the same way.

## Tests, written first

- `copyOf` gives the same bytes for any length and piece size, zero and exact multiples included (property test).
- `copyOf` never asks for more than one piece at a time, and asks for `ceil(size / piece)` pieces.
- An abort between two pieces stops the reading and rejects with the signal's reason.
- An error of a read reaches the caller unchanged.
- In Chromium, `encode` reads the given chunk only in pieces of 16 MiB, and the existing MP3 test still passes.

## Checks after the build

- All Node and Chromium tests.
- The probe of 240 s in Chromium before and after, so that the copy does not slow the Mac down noticeably.
- Simon runs step 3 of the device test on the phone again. Expected: about 13 s to read a part, and clearly less than
  200 s to compress it. If compressing still takes minutes, the inference above was wrong.

## Not in this part

- The app itself on the phone with a real transcription.
- Where the transcripts of the phone go, and how the Mac learns of them.
