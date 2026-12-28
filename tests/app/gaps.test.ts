import { describe, expect, it } from 'vitest';
import { lengthOf, reasonOf } from '../../src/app/gaps';
import { notesOf } from '../../src/core/pipeline';
import { planChunks } from '../../src/core/wavHeader';

const format = { audioFormat: 1, sampleRate: 100, numChannels: 1, bitsPerSample: 16, blockAlign: 2 };
const chunk = planChunks([{ name: 'a.wav', format, dataOffset: 44, dataSize: 600 * 200, wallStartSec: 0 }], 600, 0)[0]!;
const SILENT = 'Gemini returned no words here. It can be silence.';

describe('a note', () => {
  it.each([
    ['refused', false, 'Gemini refused this part.'],
    ['failed', false, 'Gemini did not answer for this part.'],
    ['capped', false, 'Gemini refused parts near here, so the app stopped asking. Words can be missing.'],
    ['silent', false, SILENT],
    ['silent', true, SILENT],
    ['silentAgain', false, SILENT],
  ] as const)('of the kind "%s" (chunk without words: %s) is read with its reason and length', (why, noWords, reason) => {
    const [note] = notesOf(chunk, 1, noWords, [{ piece: chunk, fromSec: 100, toSec: 190, why }]);
    expect([reasonOf(note!.text), lengthOf(note!.text)]).toEqual([reason, 90]);
  });

  it('that was changed by hand keeps its text, and has no length', () => {
    expect([reasonOf('ask Anna what she said'), lengthOf('ask Anna what she said')]).toEqual(['ask Anna what she said', undefined]);
  });
});
