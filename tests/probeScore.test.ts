// The scorer behind probe 4, which measures the two speaker-linking policies against AMI's reference.
// It decides which policy Simon is shown as better, so it is tested like product code.

import { describe, expect, it } from 'vitest';
import { parseAmiWords, scoreLinking, turnTruth, wordTruth, type RefWord } from '../probes/score';
import type { ChunkWords } from '../src/core/transcript';
import type { Chunk } from '../src/core/wavHeader';

const FORMAT = { audioFormat: 1, sampleRate: 16000, numChannels: 1, bitsPerSample: 16, blockAlign: 2 };
const chunk = (startSec: number, durationSec: number): Chunk => ({
  runIndex: 0,
  format: FORMAT,
  startSec,
  durationSec,
  ranges: [{ name: 'm.wav', startByte: 0, endByte: 0, chunkOffsetSec: 0, wallStartSec: startSec }],
});

/** Person `who` says word `w<t>` at every listed second of the meeting. */
const said = (who: string, secs: number[]): RefWord[] => secs.map((t) => ({ speaker: who, startSec: t, endSec: t + 0.3, text: `w${t}` }));
const range = (from: number, to: number, step = 1) => Array.from({ length: Math.floor((to - from) / step) }, (_, i) => from + i * step);

/** What one chunk heard: Gemini id per reference person, for the reference words inside the chunk. */
function heard(c: Chunk, ref: RefWord[], ids: Record<string, string>): ChunkWords {
  const words = ref
    .filter((w) => w.startSec >= c.startSec && w.startSec < c.startSec + c.durationSec)
    .map((w) => ({ speaker: ids[w.speaker]!, startSec: w.startSec - c.startSec, endSec: w.endSec - c.startSec, text: w.text }));
  return { chunk: c, words };
}

describe('parseAmiWords', () => {
  it('reads timed words, decodes entities, and skips untimed entries and non-words', () => {
    const xml = `<?xml version="1.0"?>
<nite:root>
   <w nite:id="a0" starttime="0.96" endtime="1.2">Wonder</w>
   <w nite:id="a1" starttime="1.2" endtime="1.3">it&apos;s</w>
   <w nite:id="a2" punc="true" starttime="1.3" endtime="1.3">.</w>
   <vocalsound nite:id="a3" starttime="2" endtime="3" type="laugh"/>
   <w nite:id="a4">untimed</w>
</nite:root>`;
    expect(parseAmiWords(xml, 'A')).toEqual([
      { speaker: 'A', startSec: 0.96, endSec: 1.2, text: 'Wonder' },
      { speaker: 'A', startSec: 1.2, endSec: 1.3, text: "it's" },
    ]);
  });
});

describe('scoreLinking', () => {
  const c0 = chunk(0, 60);
  const c1 = chunk(52, 60);
  // A speaks on odd seconds, B on even ones, all through both chunks and the 8 s overlap.
  const ref = [...said('A', range(1, 112, 2)), ...said('B', range(0, 112, 2))];

  it('counts no errors when Gemini renumbers the speakers and the overlap links them right', () => {
    const chunks = [heard(c0, ref, { A: 'spk:0', B: 'spk:1' }), heard(c1, ref, { A: 'spk:1', B: 'spk:0' })];
    const s = scoreLinking(chunks, wordTruth(ref), 'cautious');
    expect(s.wrongLinks).toBe(0);
    expect(s.splitPersons).toBe(0);
    expect(s.speakerErrorRate).toBe(0);
    expect(s.speakerErrorRateChunkOracle).toBe(0);
  });

  it('counts a wrong link and the words it mislabels when Gemini swaps two people only inside the overlap', () => {
    // Chunk 1 calls A "spk:0" after the overlap but hears A's overlap words as B's id, and the other way round.
    const swapped = heard(c1, ref, { A: 'spk:0', B: 'spk:1' });
    swapped.words = swapped.words.map((w) => (w.startSec + 52 < 60 ? { ...w, speaker: w.speaker === 'spk:0' ? 'spk:1' : 'spk:0' } : w));
    const chunks = [heard(c0, ref, { A: 'spk:0', B: 'spk:1' }), swapped];
    const s = scoreLinking(chunks, wordTruth(ref), 'cautious');
    expect(s.wrongLinks).toBe(2);
    expect(s.speakerErrorRate).toBeGreaterThan(0.4);
    // The words outside the overlap are right within each chunk, so a perfect per-chunk mapping gets them.
    expect(s.speakerErrorRateChunkOracle).toBeLessThan(0.1);
  });

  it('counts a split person when a speaker has no overlap words and the cautious policy gives a new label', () => {
    // B is silent in the overlap (52-60 s), so only elimination can link B across the chunks.
    const refGap = [...said('A', range(1, 112, 2)), ...said('B', range(0, 50, 2)), ...said('B', range(62, 112, 2))];
    const chunks = [heard(c0, refGap, { A: 'spk:0', B: 'spk:1' }), heard(c1, refGap, { A: 'spk:1', B: 'spk:0' })];
    expect(scoreLinking(chunks, wordTruth(refGap), 'cautious').splitPersons).toBe(1);
    const generous = scoreLinking(chunks, wordTruth(refGap), 'generous');
    expect(generous.splitPersons).toBe(0);
    expect(generous.wrongLinks).toBe(0);
  });
});

describe('turnTruth', () => {
  const truth = turnTruth([
    { speaker: 'anna', startSec: 0, endSec: 4.2 },
    { speaker: 'ben', startSec: 4.9, endSec: 9 },
  ]);

  it('gives the speaker whose turn contains the word, whatever the word says', () => {
    expect(truth('anything', 0)).toBe('anna');
    expect(truth('x', 4.1)).toBe('anna');
    expect(truth('x', 5)).toBe('ben');
  });

  it('gives no one for a word in a pause or after the last turn', () => {
    expect(truth('x', 4.5)).toBeUndefined();
    expect(truth('x', 9.5)).toBeUndefined();
  });
});
