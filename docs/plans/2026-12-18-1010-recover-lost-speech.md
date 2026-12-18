---
kind: plan
date: 2026-12-18
code_repo: simon-buildcrew/mic-to-markdown
code_sha: see the commit that last changed this file
status: planned
---

# Recovering speech that Gemini drops or refuses

The probes found two ways `gemini-transcribe-1` loses a chunk's speech (`docs/probes/2026-12-18-probes.md`,
"Two-person conversations"):

- **Dropped:** the response says `completed`, but a long stretch of the chunk has no words. In SBC045 a
  14-minute chunk had no words after 6:52; at another overlap the same chunk had two gaps of over two minutes in
  its middle. Repeating the request returned the same words. Sending the missing stretch alone matched 71% and
  76% of its reference words; whole runs match 75% to 88%.
- **Refused:** HTTP 400 with error code `safety` ("sensitive words"), on every attempt. In SBC044 one 14-minute
  chunk was refused. Of its two 7-minute halves the second came through; of the refused half's two quarters the
  second came through: 10.5 of 14 minutes in all.

Today a refusal fails the whole session, so the recording never gets a transcript, and a dropped stretch in the
middle of a chunk goes unnoticed. Simon decided on 2026-12-18:

- a refused stretch is halved, and refused halves are halved again until only a small stretch is missing; the
  transcript gets a note there;
- every stretch of more than 60 s without words, at a chunk's start, middle or end, is sent again on its own;
  if it stays empty, the transcript gets a note there.

## Terms

- **Chunk:** a stretch of a session's audio of at most 840 s, sent in one request; consecutive chunks share the
  overlap (`chunkOverlapSec`, default 60 s). `planChunks` in `src/core/wavHeader.ts` cuts them.
- **Piece:** a stretch of one chunk sent as a request of its own. A piece is a `Chunk` value too, so encoding,
  transcription and assembly treat it like any chunk.
- **Silent span:** a stretch of more than `COVERAGE_GAP_SEC` (60 s) of a transcribed piece without a word:
  before the first word, between two words, or after the last.
- **Refusal:** a `GeminiError` with status 400 whose response body has `error.code === "safety"`.

## What the plan rests on

- Assembly works on any ordered list of `ChunkWords` whose neighbours overlap (`assembleTranscript`,
  `keptWords`, `linkSpeakers` in `src/core/transcript.ts`). Two neighbours that do not overlap are handled
  already: `overlapOf` returns null, nothing is cut, and the later piece's speakers get new labels.
- `gemini-transcribe-1` answers identical audio identically (five requests for the same first 14 minutes of
  AMI EN2002a; three repeats of the SBC045 chunk), so a piece must differ from the request it replaces.
- The refusal body is `{"error":{"message":"…","code":"safety"}}` (SBC044 records in the private simon repo,
  `mic-to-markdown/probes/2026-12-18-dialogues/SBC044-ov8/chunk-1.json`). The code is a string; other 400s,
  such as invalid audio, carry the HTTP status as a number in `error.code`.

## Design

### Pieces: `subChunk(chunk, fromSec, toSec)` in `wavHeader.ts`

- Returns the `Chunk` that holds the chunk's audio from `fromSec` to `toSec`, both seconds into the chunk,
  rounded to whole frames like `planChunks`.
- `startSec` moves by `fromSec`; each range is trimmed by bytes, so `chunkBlob` of the piece is a byte-exact
  slice of `chunkBlob` of the chunk after the header.
- Ranges that fall outside are dropped; `chunkOffsetSec` and `wallStartSec` shift with the trim.

### Recovery: `transcribePiece` in `pipeline.ts`

`transcribeSession` calls it once per planned chunk, in place of the single encode-and-transcribe, and appends
every piece it returns to the list given to `assembleTranscript`.

1. Encode and transcribe the piece.
2. **Refused:**
   - when the piece is at most `MIN_PIECE_SEC` (30 s) long, give up: no words, and a note "Gemini refused to
     transcribe this part" for its stretch;
   - otherwise split it into two halves that overlap by `min(overlapSec, duration / 4)`, centred on the middle,
     and recover each half the same way, left first.
3. **Answered:** find its silent spans.
   - None, or the piece was itself sent to fill a silent span: return it, with a note for each silent span
     ("no words between …; the transcription may be incomplete").
   - The whole piece is silent: return it with the existing note "has no words" and send nothing more. A mic
     left running in an empty room is the common cause, and repeating an identical request returns the same.
   - Otherwise, for each silent span `[g0, g1)`:
     - keep the words before `g0` as piece A, `subChunk(piece, 0, g0)` (omitted when `g0` is within
       `overlapSec` of the piece's start);
     - send piece B, `subChunk(piece, max(0, g0 − overlapSec), min(end, g1 + overlapSec))`, so it overlaps A
       and C by up to `overlapSec`;
     - keep the words from `g1` on as piece C, `subChunk(piece, g1, end)`, with word times shifted by `−g1`
       (omitted when `g1 + overlapSec` reaches the end).
   - Several silent spans in one piece are handled left to right: C of one span is the piece the next span is
     cut from.
4. Piece B goes through the same steps 1 and 2, so a refused B is halved. Step 3 for B only notes its silent
   spans; it is never re-sent, which bounds the requests.

### Notes and state

- Notes go into the transcript at the wall-clock start of their stretch, as `warnings` do today.
- A note's stretch is where no piece has words: for a refused piece, from the end of the piece before it to the
  start of the piece after it.
- Every file a noted stretch covers keeps the note in `errorMessage`, so the cleanup asks before deleting it, as
  the coverage note does today.
- The existing coverage note is replaced by these notes; its constant `COVERAGE_GAP_SEC` stays the silent-span
  threshold.

### The client

- `GeminiError` gains `code?: string`, read from the error body's `error.code` when it is a string.
- `isRefusal(e)`: `e instanceof GeminiError && e.status === 400 && e.code === 'safety'`. A refusal is not
  retried, as today.

## Bounds

- Requests per chunk:
  - one refused spot: each level sends two halves; halves shrink to 62.5% (half plus a quarter's overlap), so
    840 s reaches 30 s after about 8 levels, about 16 extra requests (more when the refused spot sits in
    the overlap of both halves);
  - silent spans: one extra request per span, plus its halving if B is refused.
- Audio sent: each piece B adds up to `2 × overlapSec` plus its span.

## Tests, written first

- `wavHeader.test.ts`: `subChunk` of the whole chunk equals the chunk; two halves' blobs concatenate to the
  chunk's blob minus the shared bytes; a piece across a file boundary keeps both ranges with shifted offsets.
- `wavHeader.property.test.ts`: for random chunks and random `0 ≤ from < to ≤ duration`, the piece's blob bytes
  after the header equal the matching slice of the chunk's blob.
- `geminiClient.test.ts`: a 400 with `code: "safety"` throws a `GeminiError` with `code` `safety` after one
  attempt; a 400 with numeric `code` has no `code`.
- `pipeline.test.ts`, with the existing fake transcriber:
  - a fake that refuses any piece containing second 37 of the session yields a transcript, a note at the
    refused stretch no longer than 30 s plus overlap, and every word outside it;
  - a fake that stops hearing words after second 20 of the first chunk yields piece B's words in the transcript
    and no note;
  - the same fake with B silent too yields one note;
  - a wholly silent chunk sends no extra request;
  - a refused chunk no longer fails the session.
- `pipeline.property.test.ts`: for random refused seconds and silent spans, timestamps never go backwards, no
  word appears twice, and every second of the session is covered by a piece with words or by a note.

## Not in this plan

- The 503 "high demand" answers seen in the AMI sweep: four attempts over about 14 s were not enough for 14 of
  about 90 chunk requests. A longer retry window is a separate change.
- Detecting silence from the audio itself, which would avoid re-sending a stretch that is really silent.
