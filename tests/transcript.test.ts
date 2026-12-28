import { describe, expect, it } from 'vitest';
import { assembleTranscript, fromWall, linkSpeakers, toWall, type ChunkWords, type Word } from '../src/core/transcript';
import { planChunks, type Chunk } from '../src/core/wavHeader';

const FMT = { audioFormat: 3, sampleRate: 48000, numChannels: 1, bitsPerSample: 32, blockAlign: 4 };

/** A chunk of one file that starts at wall-clock time = audio time. */
const chunk = (startSec: number, durationSec: number, runIndex = 0): Chunk => ({
  runIndex,
  format: FMT,
  startSec,
  durationSec,
  ranges: [{ name: 'a.wav', startByte: 0, endByte: 1, chunkOffsetSec: 0, wallStartSec: startSec }],
});

/** Words one second apart, `text` split on spaces, starting at chunk-relative `at`. */
const say = (speaker: string, at: number, text: string): Word[] =>
  text.split(' ').map((t, i) => ({ speaker, startSec: at + i, endSec: at + i + 0.9, text: t }));

describe('assembleTranscript', () => {
  it('keeps every word of an utterance that runs across the chunk boundary exactly once', () => {
    // Chunk A covers 0-100 s, chunk B 92-192 s: the overlap is 92-100 s, its middle 96 s.
    // One speaker talks from 90 s to 105 s, so A has words 90-99 and B has words 92-105.
    const words = 'w90 w91 w92 w93 w94 w95 w96 w97 w98 w99 w100 w101 w102 w103 w104 w105'.split(' ');
    const a: ChunkWords = { chunk: chunk(0, 100), words: say('spk_1', 90, words.slice(0, 10).join(' ')) };
    const b: ChunkWords = { chunk: chunk(92, 100), words: say('spk_1', 0, words.slice(2).join(' ')) };
    const t = assembleTranscript([a, b], { policy: 'cautious' });
    expect(t.words.map((w) => w.text)).toEqual(words);
    expect(t.words.map((w) => w.startSec)).toEqual(words.map((_, i) => 90 + i));
  });

  it('keeps a word near the middle of the overlap once when the two chunks time it on either side', () => {
    // The overlap is 92-100 s, its middle 96 s. The chunks place "Bericht" at 95.97 s and 96.02 s; both also
    // heard the words around it.
    const a: ChunkWords = { chunk: chunk(0, 100), words: [...say('spk_1', 93, 'wir haben den'), { speaker: 'spk_1', startSec: 95.97, endSec: 96.5, text: 'Bericht' }, ...say('spk_1', 97, 'heute fertig')] };
    const b: ChunkWords = { chunk: chunk(92, 100), words: [...say('spk_1', 1, 'wir haben den'), { speaker: 'spk_1', startSec: 4.02, endSec: 4.5, text: 'Bericht' }, ...say('spk_1', 5, 'heute fertig')] };
    expect(assembleTranscript([a, b], { policy: 'cautious' }).words.map((w) => w.text)).toEqual(['wir', 'haben', 'den', 'Bericht', 'heute', 'fertig']);

    // The other way round: chunk A after the middle, chunk B before it.
    a.words[3] = { ...a.words[3]!, startSec: 96.03 };
    b.words[3] = { ...b.words[3]!, startSec: 3.98 };
    expect(assembleTranscript([a, b], { policy: 'cautious' }).words.map((w) => w.text)).toEqual(['wir', 'haben', 'den', 'Bericht', 'heute', 'fertig']);
  });

  it('keeps a word at the edge of a short overlap once when one chunk times it just outside the overlap', () => {
    // The overlap is 472-473 s. Chunk A places "ende" at 472.4 s; chunk B, whose clock runs 0.6 s later, at
    // 473.0 s, outside the overlap by its own clock.
    const a: ChunkWords = { chunk: chunk(413, 60), words: [...say('spk_1', 50, 'fast am'), { speaker: 'spk_1', startSec: 59.4, endSec: 59.6, text: 'ende' }] };
    const b: ChunkWords = { chunk: chunk(472, 2), words: [{ speaker: 'spk_1', startSec: 1.0, endSec: 1.2, text: 'ende' }] };
    expect(assembleTranscript([a, b], { policy: 'cautious' }).words.map((w) => w.text)).toEqual(['fast', 'am', 'ende']);
  });

  it('maps timestamps through the ranges, so a gap between two files shows as a jump', () => {
    const c: Chunk = {
      ...chunk(0, 40),
      ranges: [
        { name: 'a.wav', startByte: 0, endByte: 1, chunkOffsetSec: 0, wallStartSec: 0 },
        { name: 'b.wav', startByte: 0, endByte: 1, chunkOffsetSec: 20, wallStartSec: 25 },
      ],
    };
    const t = assembleTranscript([{ chunk: c, words: [...say('spk_1', 18, 'a b'), ...say('spk_1', 21, 'c')] }], { policy: 'cautious' });
    expect(t.words.map((w) => [w.text, w.startSec])).toEqual([
      ['a', 18],
      ['b', 19],
      ['c', 26],
    ]);
  });

  it('keeps all overlap words of a chunk whose neighbour has no words', () => {
    // A neighbour without words, such as a chunk Gemini refused, heard nothing to cut against. Words of A in
    // the second half of the overlap (96-100 s) and words of C in the first half of theirs (184-188 s) are the
    // ones a cut at the overlap's middle would drop.
    const a: ChunkWords = { chunk: chunk(0, 100), words: say('spk_1', 93, 'a93 a94 a95 a96 a97 a98 a99') };
    const b: ChunkWords = { chunk: chunk(92, 100), words: [] };
    const c: ChunkWords = { chunk: chunk(184, 100), words: say('spk_1', 0, 'c184 c185 c186 c187 c188 c189') };
    const t = assembleTranscript([a, b, c], { policy: 'cautious' });
    expect(t.words.map((w) => w.text)).toEqual(['a93', 'a94', 'a95', 'a96', 'a97', 'a98', 'a99', 'c184', 'c185', 'c186', 'c187', 'c188', 'c189']);
  });

  it('keeps all overlap words of a chunk whose neighbour has words, but none in the overlap', () => {
    // B was refused for its first 20 s, so it heard nothing in the overlap (92-100 s). A's words in the second
    // half of the overlap are the ones a cut at the overlap's middle would drop.
    const a: ChunkWords = { chunk: chunk(0, 100), words: say('spk_1', 93, 'a93 a94 a95 a96 a97 a98 a99') };
    const b: ChunkWords = { chunk: chunk(92, 100), words: say('spk_1', 20, 'b112 b113') };
    const t = assembleTranscript([a, b], { policy: 'cautious' });
    expect(t.words.map((w) => w.text)).toEqual(['a93', 'a94', 'a95', 'a96', 'a97', 'a98', 'a99', 'b112', 'b113']);
  });

  it('removes nothing between chunks of different runs, which do not overlap', () => {
    const a: ChunkWords = { chunk: chunk(0, 50, 0), words: say('spk_1', 45, 'x y') };
    const b: ChunkWords = { chunk: { ...chunk(0, 50, 1), ranges: [{ name: 'b.wav', startByte: 0, endByte: 1, chunkOffsetSec: 0, wallStartSec: 60 }] }, words: say('spk_1', 0, 'z') };
    expect(assembleTranscript([a, b], { policy: 'cautious' }).words.map((w) => w.text)).toEqual(['x', 'y', 'z']);
  });
});

describe('linkSpeakers', () => {
  // A: 0-100 s, B: 70-170 s, so the overlap is 70-100 s.
  const A = chunk(0, 100);
  const B = chunk(70, 100);

  it('gives a speaker the label of the speaker who said the same words at the same time in the overlap', () => {
    const a = { chunk: A, words: [...say('spk_1', 10, 'hallo zusammen'), ...say('spk_2', 72, 'ich fange an mit dem bericht')] };
    // In B, Gemini numbered the same two people the other way round.
    const b = { chunk: B, words: [...say('spk_1', 2, 'ich fange an mit dem bericht'), ...say('spk_2', 40, 'danke')] };
    const { labels, links } = linkSpeakers([a, b], 'cautious');
    expect(labels[0]).toEqual({ spk_1: 'S1', spk_2: 'S2' });
    expect(labels[1]).toEqual({ spk_1: 'S2', spk_2: 'S3' });
    expect(links).toContainEqual({ chunkIndex: 1, speaker: 'spk_1', label: 'S2', via: 'vote', votes: 6, words: 6 });
  });

  it('links the one remaining speaker on each side by elimination only under the generous policy', () => {
    const a = { chunk: A, words: [...say('spk_1', 10, 'eins zwei'), ...say('spk_2', 75, 'drei vier fuenf')] };
    // spk_2 of A keeps talking in the overlap; spk_1 of A is silent there and returns in B as spk_2.
    const b = { chunk: B, words: [...say('spk_1', 5, 'drei vier fuenf'), ...say('spk_2', 50, 'sechs')] };
    expect(linkSpeakers([a, b], 'cautious').labels[1]).toEqual({ spk_1: 'S2', spk_2: 'S3' });
    const generous = linkSpeakers([a, b], 'generous');
    expect(generous.labels[1]).toEqual({ spk_1: 'S2', spk_2: 'S1' });
    expect(generous.links).toContainEqual({ chunkIndex: 1, speaker: 'spk_2', label: 'S1', via: 'elimination' });
  });

  it('never links a speaker listed in mayRepeat by elimination', () => {
    // As in the test above, spk_2 of B would be linked to spk_1 of A by elimination. Listed in mayRepeat, it may
    // be a person B already has under spk_1, so it gets a label of its own.
    const a = { chunk: A, words: [...say('spk_1', 10, 'eins zwei'), ...say('spk_2', 75, 'drei vier fuenf')] };
    const b = { chunk: B, words: [...say('spk_1', 5, 'drei vier fuenf'), ...say('spk_2', 50, 'sechs')], mayRepeat: ['spk_2'] };
    expect(linkSpeakers([a, { ...b, mayRepeat: [] }], 'generous').labels[1]).toEqual({ spk_1: 'S2', spk_2: 'S1' });
    expect(linkSpeakers([a, b], 'generous').labels[1]).toEqual({ spk_1: 'S2', spk_2: 'S3' });
  });

  it('never gives two speakers of one chunk the same label', () => {
    const a = { chunk: A, words: say('spk_1', 72, 'a b c d e f') };
    // Gemini split one person into two speakers in B; both match spk_1 of A.
    const b = { chunk: B, words: [...say('spk_1', 2, 'a b c'), ...say('spk_2', 5, 'd e f')] };
    const labels = linkSpeakers([a, b], 'generous').labels[1]!;
    expect(new Set(Object.values(labels)).size).toBe(2);
  });

  it('does not hand a speaker whose overlap words matched a taken label to someone else by elimination', () => {
    // A: spk_1 talks in the overlap, spk_2 only early on. B: Gemini split A's spk_1 into two speakers, and A's
    // spk_2 is absent. Both B speakers match A's spk_1; spk_1 of B wins the label, and spk_2 of B is still
    // that same person, so pairing it with A's spk_2 would put two people under one label.
    const a = { chunk: A, words: [...say('spk_1', 72, 'a b c d e f'), ...say('spk_2', 10, 'hallo welt')] };
    const b = { chunk: B, words: [...say('spk_1', 2, 'a b c'), ...say('spk_2', 5, 'd e f')] };
    const { labels, links } = linkSpeakers([a, b], 'generous');
    expect(labels[0]).toEqual({ spk_1: 'S1', spk_2: 'S2' });
    expect(labels[1]!.spk_2).not.toBe('S2');
    expect(links.filter((l) => l.via === 'elimination')).toEqual([]);
  });

  it('does not link on a single matching word', () => {
    const a = { chunk: A, words: say('spk_1', 72, 'ja') };
    const b = { chunk: B, words: say('spk_1', 2, 'ja') };
    expect(linkSpeakers([a, b], 'cautious').labels[1]).toEqual({ spk_1: 'S2' });
  });

  it('links on four matching words by default, and not when at least five are required', () => {
    const a = { chunk: A, words: say('spk_1', 72, 'wer reviewt das heute') };
    const b = { chunk: B, words: say('spk_1', 2, 'wer reviewt das heute') };
    expect(linkSpeakers([a, b], 'cautious').labels[1]).toEqual({ spk_1: 'S1' });
    expect(linkSpeakers([a, b], 'cautious', { minVotes: 5 }).labels[1]).toEqual({ spk_1: 'S2' });
  });
});

describe('fromWall', () => {
  const format = { audioFormat: 1, sampleRate: 100, numChannels: 1, bitsPerSample: 16, blockAlign: 2 };
  // 20 s of audio, a break of 1.6 s, and 30 s more.
  const chunk = planChunks([['a.wav', 20, 0], ['b.wav', 30, 21.6]].map(([name, sec, at]) => ({ name: name as string, format, dataOffset: 44, dataSize: (sec as number) * 200, wallStartSec: at as number })), 1000, 0)[0]!;

  it('gives back the place in the audio of every time that toWall gives', () => {
    expect(toWall(chunk, 25)).toBeCloseTo(26.6);
    for (let t = 0; t < 50; t += 0.5) expect(fromWall(chunk, toWall(chunk, t))).toBeCloseTo(t);
  });

  it('gives the start of the next file for a time in the break before it, and never a place outside the audio', () => {
    expect(fromWall(chunk, 21)).toBeCloseTo(20);
    expect([fromWall(chunk, -5), fromWall(chunk, 500)]).toEqual([0, 50]);
  });
});
