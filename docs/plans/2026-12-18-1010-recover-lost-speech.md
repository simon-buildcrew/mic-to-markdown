---
kind: plan
date: 2026-12-18
code_repo: simon-buildcrew/mic-to-markdown
code_sha: see the commit that last changed this file
status: implemented; replayed on SBC045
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
  if it stays empty, the transcript gets a note there. Two exceptions, both only noted (Simon, 2026-12-18): a stretch whose request
  would be the whole piece, since identical audio gets an identical answer (step 3), and a stretch inside a
  request that was itself sent to fill a stretch, which bounds the requests.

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
     `MAX_EXTRA_REQUESTS` (16), give up on it: no words, and a note "Gemini refused to transcribe the next N s"
     for the piece's own stretch;
   - otherwise split it into two halves that overlap by `min(overlapSec, HALVES_OVERLAP_SEC, duration / 8)`,
     centred on the middle, recover each half the same way, left first, and merge the two results.
     `HALVES_OVERLAP_SEC` is 10 s: enough words to link the halves' speakers, and short enough that the refused
     spot seldom lies in both halves. With the full chunk overlap of 60 s, one refused second at 437 s lay in
     both halves at several levels and gave five notes and 18 requests; at 10 s it gives one note of 26 s and
     12 requests:
     - every further request's speaker ids get the suffix `#<request number>`, so they cannot collide;
     - the right half's speakers are mapped onto the left half's by `linkPair` over their overlap; an unmapped
       speaker keeps its own id and goes into the merged result's `mayRepeat` list (below), unless the left
       half has no speakers at all;
     - the words are cut at the overlap as `keptWords` cuts two chunks;
     - a half that was given up contributes nothing, and the other half's words stay whole.
3. **Answered:** find its silent spans. For each one, left to right:
   - piece B is `subChunk(piece, max(0, g0 − overlapSec), min(end, g1 + overlapSec))`, so it shares up to
     `overlapSec` with the words on each side of the span;
   - when B would be the whole piece, nothing is sent: the span gets a note. This covers a wholly silent chunk
     and a chunk with only a few words near one end, and also a gap in the middle of a piece no longer than
     the gap plus `2 × overlapSec`: a short last chunk, a half of a refused piece, or a 300 s chunk at a 120 s
     overlap. A mic left running in an empty room is the usual cause of the first;
   - otherwise B is sent, through steps 1 and 2, so a refused B is halved. B's own silent spans are noted,
     never re-sent, which bounds the requests;
   - B's speakers are mapped onto the piece's by `linkPair` over the shared stretches; B's words inside
     `[g0, g1)` are added to the piece's words;
   - B's notes (refused, failed) are cut to `[g0, g1)`: outside it the piece's own answer has words. What of the
     span is still without words, minus B's notes, gets a note where it is longer than 60 s;
   - a word of B that `sameWord` matches with a word of the piece's own answer is not added. Two requests'
     clocks differ by a fraction of a second, so the word just after the span can fall inside it on B's clock;
     with no overlap the word would appear twice;
   - B's speakers that no link mapped go into `mayRepeat`.
4. **Failed:** a request that Gemini fails after the client's retries (503, 429, the network) is treated like a
   piece given up: no words, and a note "Gemini did not answer for the next N s (HTTP 503)". For the chunk's
   first request the note covers what its neighbours did not hear; any other error on it fails the session.
   The retries are in `2026-12-18-1305-retry-high-demand.md`.
5. The chunk's words are sorted by time and returned. Its notes are put on the chunk's clock, and notes of one
   kind that overlap or touch become one: the two halves of a refused piece overlap, so their refused ends
   would otherwise give two notes for one spot.

**`mayRepeat`.** `ChunkWords.mayRepeat` lists the speakers of a chunk that came from a further request and
that no link tied to the chunk's other speakers. Such a speaker may be a person the chunk already has under
another id. The generous policy's elimination step assumes that each side's speakers are different people, and
that the speakers a vote took are not among the leftovers. Neither holds once a side has `mayRepeat`
speakers, so between such a side and its neighbour, in `linkSpeakers` and in the merges inside `recoverChunk`,
linking falls back to the cautious policy. The property test found both shapes: refusals near 213 s at a
113 s overlap give two neighbouring chunks leftover ids for B and A, and a refusal at 768 s at a 69 s overlap
leaves a piece where the vote takes one of B's two ids and elimination would pair the other with A. A chunk
transcribed in one request has no `mayRepeat` speakers, so linking of ordinary chunks is unchanged.

**Elimination inside a chunk needs a vote.** Two halves share at most 10 s, often a pause. When no vote links
anyone there, `recoverChunk` links nobody by elimination either: with one speaker left on each side, the
generous rule would pair two people whose words never met. The property test found this with a pause over
the shared seconds.

`transcribeSession` keeps a chunk with no words in the assembly list, so link numbering keeps meaning planned
chunks. `cutBetween` returns no cut when either side has no words in the overlap, so a neighbour keeps its
overlap words whole instead of losing the half beyond the overlap's middle. This covers a chunk without any
words and a chunk or half whose edge piece Gemini refused.

### Notes and state

- Notes go into the transcript at the wall-clock start of their stretch, as `warnings` do today.
- A refused piece's note covers the piece's own stretch, and every file in that piece's ranges keeps the note in
  `errorMessage`. Its neighbours may have heard part of that stretch, so the note can overstate the loss; it
  errs towards the cleanup asking before deleting.
- A silent span's note covers the span, and the files the span falls in keep it.
- The existing coverage note is replaced by these notes; its constant `COVERAGE_GAP_SEC` stays the silent-span
  threshold. A chunk with no words at all gets "chunk N has no words for the next N s; the transcription may
  have failed for it.", so the note states what it covers.

### The client

- `GeminiError` gains `code?: string`, read from the error body's `error.code` when it is a string.
- `isRefusal(e)`: `e instanceof GeminiError && e.status === 400 && e.code === 'safety'`. A refusal is not
  retried, as today.

## Bounds

- Requests per chunk, at most `MAX_EXTRA_REQUESTS` (16) beyond the first:
  - one refused spot: halves of 840 s are 425, 217.5, 113.8, 61.9, 34.8 and 19.6 s long (half plus half the
    overlap, which is 10 s until an eighth of the piece is shorter), so 6 levels and about 12 requests;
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
- `pipeline.test.ts`, on 800 s of conversation in 300 s chunks with a 60 s overlap, through the fake in
  `tests/fixtures/conversation.ts`: two people alternate every 20 s, one word every 2 s, and every request
  renumbers its speakers and shifts its clock:
  - a fake that refuses any piece containing second 437 yields a transcript, one note of at most 30 s over
    437 s, every word outside it once and in order, one person per label, and the note in the file's state;
  - a fake whose full request for the chunk at 240 s stops hearing words after 330 s yields every word, no
    note, five requests and two labels;
  - the same stretch silent in every request yields one "also when sent again" note, and the next chunk's
    words are all kept;
  - a meeting that ends at 470 s sends no extra request for the two silent chunks after it;
  - a gap that starts just after the chunk does, and one that ends just before it does, are filled;
  - with no overlap, the word after a filled stretch is not repeated;
  - refusals near 213 s at a 113 s overlap, a refusal at 768 s at a 69 s overlap, and a refusal at 759 s with a
    pause from 769 to 799 s at a 104 s overlap each leave one person per label;
  - a fill request Gemini fails with 503 gives one note over the span, and the transcript is written;
  - a chunk refused throughout its first 240 s costs exactly 17 requests and gets one refusal note from 0 s.
- `transcript.test.ts`: a chunk whose neighbour has words but none in the overlap keeps all its overlap words;
  a speaker in `mayRepeat` is not linked by elimination.
- `pipeline.property.test.ts`: for random refused seconds, one dropped stretch of 70 to 250 s in a planned
  chunk's request, pauses of 4 to 30 s, and overlaps from 0 to 120 s, every spoken word outside a noted stretch
  appears exactly once and in order, every label belongs to one person, and no planned chunk takes more than
  17 requests.
- Replay, a probe and not part of the suite (`probes/replay-recovery.mjs`): the recorded SBC045 responses
  through `recoverChunk` with a fake that answers each request from the record cut at the same offsets, scored
  against the reference before and after. The records are CC BY-ND and stay private; the numbers are in
  `docs/probes/2026-12-18-dialogues/replay-SBC045-ov60-chunk1.json` and the probe note.

## Not in this plan

- The 503 "high demand" answers seen in the AMI sweep: four attempts over about 14 s were not enough for 14 of
  96 chunk requests in the first pass. The longer retries are in `2026-12-18-1305-retry-high-demand.md`.
- Detecting silence from the audio itself, which would avoid re-sending a stretch that is really silent.
