---
kind: plan
date: 2026-12-18
code_repo: simon-buildcrew/mic-to-markdown
code_sha: see the commit that last changed this file
status: planned and reviewed; implementation next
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
  overlap (`chunkOverlapSec`, default 60 s, allowed 0 to 120 s). `planChunks` in `src/core/wavHeader.ts` cuts
  them.
- **Piece:** a stretch of one chunk sent as a request of its own. A piece is a `Chunk` value, so encoding and
  transcription treat it like any chunk.
- **Silent span:** a stretch of more than `COVERAGE_GAP_SEC` (60 s) of a transcribed piece without a word:
  before the first word, between two words, or after the last.
- **Refusal:** a `GeminiError` with status 400 whose response body has `error.code === "safety"`.

## What the plan rests on

- Assembly (`assembleTranscript`, `keptWords`, `linkSpeakers` in `src/core/transcript.ts`) cuts and links only
  between neighbouring entries of its list, and numbers links by list position. So the pieces of one chunk are
  merged back into one `ChunkWords` for that chunk before assembly: the list keeps one entry per planned chunk,
  and no entry overlaps any but its neighbours.
- `gemini-transcribe-1` answers identical audio identically (five requests for the same first 14 minutes of
  AMI EN2002a; three repeats of the SBC045 chunk), so a piece must differ from the request it replaces.
- The refusal body is `{"error":{"message":"…","code":"safety"}}` (SBC044 records in the private simon repo,
  `mic-to-markdown/probes/2026-12-18-dialogues/SBC044-ov8/chunk-1.json`). The code is a string; other 400s,
  such as invalid audio, carry the HTTP status as a number in `error.code`.

## Design

### Pieces: `subChunk(chunk, fromSec, toSec)` in `wavHeader.ts`

- Returns the `Chunk` that holds the chunk's audio from `fromSec` to `toSec`, both seconds into the chunk,
  rounded to whole frames like `planChunks`.
- `startSec` moves by the rounded start; each range is trimmed by bytes, so `chunkBlob` of the piece is a
  byte-exact slice of `chunkBlob` of the chunk after the header.
- Ranges that fall outside are dropped; `chunkOffsetSec` and `wallStartSec` shift with the trim.
- Word times of a piece become chunk times by adding `piece.startSec − chunk.startSec`, the rounded offset.

### Linking two word lists: `linkPair` in `transcript.ts`

- The vote and the elimination step inside `linkSpeakers` move into `linkPair(prev, cur, shared, policy)`:
  it maps each speaker of `cur` to a speaker of `prev`, by words both lists hold at the same time inside the
  `shared` stretches, or leaves it unmapped.
- `linkSpeakers` calls it per neighbouring pair and behaves as before; its existing tests guard that.

### Recovery: `recoverChunk` in `pipeline.ts`

`transcribeSession` calls it once per planned chunk, in place of the single encode-and-transcribe. It returns
one `ChunkWords` for the chunk, with every word in chunk time, plus notes.

1. Encode and transcribe the piece (the whole chunk, at first).
2. **Refused:**
   - when the piece is at most `MIN_PIECE_SEC` (30 s) long, or the chunk's extra requests have reached
     `MAX_EXTRA_REQUESTS` (16), give up on it: no words, and a note "Gemini refused to transcribe this part"
     for the piece's own stretch;
   - otherwise split it into two halves that overlap by `min(overlapSec, duration / 4)`, centred on the middle,
     recover each half the same way, left first, and merge the two results:
     - the right half's speakers are mapped onto the left half's by `linkPair` over their overlap; an unmapped
       speaker keeps its own id, prefixed with the half's start second so it cannot collide;
     - the words are cut at the overlap as `keptWords` cuts two chunks;
     - a half that was given up contributes nothing, and the other half's words stay whole.
3. **Answered:** find its silent spans. For each one, left to right:
   - piece B is `subChunk(piece, max(0, g0 − overlapSec), min(end, g1 + overlapSec))`, so it shares up to
     `overlapSec` with the words on each side of the span;
   - when B would be the whole piece, nothing is sent: the span gets a note. This covers a wholly silent chunk
     and a chunk with only a few words near one end. A mic left running in an empty room is the usual cause;
   - otherwise B is sent, through steps 1 and 2, so a refused B is halved. B's own silent spans are noted,
     never re-sent, which bounds the requests;
   - B's speakers are mapped onto the piece's by `linkPair` over the shared stretches; B's words inside
     `[g0, g1)` are added to the piece's words; if B has none there, the span gets a note.
4. The chunk's words are sorted by time and returned.

`transcribeSession` keeps a chunk with no words in the assembly list, so link numbering keeps meaning planned
chunks. `cutBetween` returns no cut when either side has no words, so a neighbour keeps its overlap words
whole instead of losing the half beyond the overlap's middle.

### Notes and state

- Notes go into the transcript at the wall-clock start of their stretch, as `warnings` do today.
- A refused piece's note covers the piece's own stretch, and every file in that piece's ranges keeps the note in
  `errorMessage`. Its neighbours may have heard part of that stretch, so the note can overstate the loss; it
  errs towards the cleanup asking before deleting.
- A silent span's note covers the span, and the files the span falls in keep it.
- The existing coverage note is replaced by these notes; its constant `COVERAGE_GAP_SEC` stays the silent-span
  threshold.

### The client

- `GeminiError` gains `code?: string`, read from the error body's `error.code` when it is a string.
- `isRefusal(e)`: `e instanceof GeminiError && e.status === 400 && e.code === 'safety'`. A refusal is not
  retried, as today.

## Bounds

- Requests per chunk, at most `MAX_EXTRA_REQUESTS` (16) beyond the first:
  - one refused spot: halves of 840 s are 450, 255, 157.5, 98.4, 61.5, 38.4 and 24 s long (half plus the
    overlap, which is 60 s until a quarter of the piece is shorter), so 7 levels and about 14 requests;
  - a refused stretch of several minutes refuses every small piece inside it; the cap stops it and the rest is
    noted. Without a cap a wholly refused chunk would cost about 100 requests, a third of the free tier's 300
    per day;
  - silent spans: one extra request per span, plus its halving if B is refused.
- Audio sent: each piece B adds up to `2 × overlapSec` plus its span.

## Tests, written first

- `wavHeader.test.ts`: `subChunk` of the whole chunk equals the chunk; a piece across a file boundary keeps both
  ranges with shifted offsets; a piece at an unrounded start begins on a whole frame.
- `wavHeader.property.test.ts`: for random chunks and random `0 ≤ from < to ≤ duration`, the piece's blob bytes
  after the header equal the matching slice of the chunk's blob.
- `transcript.test.ts`: `cutBetween` through `keptWords`: a chunk next to a word-less chunk keeps all its overlap
  words (red today: the cut falls at the overlap's middle).
- `geminiClient.test.ts`: a 400 with `code: "safety"` throws a `GeminiError` with `code` `safety` after one
  attempt (red today: no `code`).
- `pipeline.test.ts`, with chunks of 300 s so a silent span fits, and a fake transcriber whose two speakers
  alternate, whose speaker ids are renumbered per request, and whose clock is shifted per request, as in
  `transcript.property.test.ts`:
  - a fake that refuses any piece containing second 137 yields a transcript, a note no longer than 30 s plus
    the overlap, and every word outside it, under two labels;
  - a fake that stops hearing words after second 100 of the first chunk yields B's words and no note;
  - the same fake with B silent too yields one note, and the next chunk's words are all kept;
  - a wholly silent chunk sends no extra request;
  - a refused chunk no longer fails the session;
  - a gap that starts within one overlap of the chunk's start, and one that ends within one overlap of its end.
- `pipeline.property.test.ts`: for random refused seconds, silent spans and overlaps from 0 to 120 s, every
  spoken word outside a noted stretch appears exactly once and in order, timestamps never go backwards, and the
  request count stays within the bound.
- Replay, a probe and not part of the suite: the recorded SBC045 responses (the chunk cut short at 6:52 and the
  request for 1132 to 1620 s) through `recoverChunk` with a fake that returns them, scored with
  `probes/score.ts` before and after. The records are CC BY-ND and stay private; the numbers go into the probe
  note.

## Not in this plan

- The 503 "high demand" answers seen in the AMI sweep: four attempts over about 14 s were not enough for 14 of
  96 chunk requests in the first pass. A longer retry window is a separate change.
- Detecting silence from the audio itself, which would avoid re-sending a stretch that is really silent.
