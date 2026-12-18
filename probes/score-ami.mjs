// Scores the speaker-linking variants on probe runs over AMI meetings and prints the result as JSON.
//
//   node probes/score-ami.mjs <dir with <meeting>.{A,B,C,D}.words.xml or <SBCnnn>.trn> <probe out dir>...
//
// Each run's meeting is read from its records' `audio` file name, such as EN2002a.Array1-01.wav.
//
// The words files come from the AMI manual annotations (ami_public_manual_1.6.2.zip, folder ann/words).
// score.ts is TypeScript, so it is loaded through Vite's module loader.
import { readFileSync, readdirSync } from 'node:fs';
import { basename } from 'node:path';
import { createServer } from 'vite';

const [wordsDir, ...runs] = process.argv.slice(2);
if (!wordsDir || runs.length === 0) {
  console.error('usage: node probes/score-ami.mjs <words dir> <probe out dir>...');
  process.exit(2);
}

/** A label's 14-minute windows, so a long request can be compared with a 14-minute one on the same minutes. */
const WINDOW_SEC = 840;

/**
 * For a run sent as one request:
 * - labelPersons: per Gemini speaker label, how many matched words each true person said, which shows labels
 *   that hold two people or almost nothing;
 * - speakerErrorByWindow: the speaker error per WINDOW_SEC of audio, each label mapped to its true person by
 *   majority over the whole request, as the transcript shows it.
 */
function oneRequest({ chunk, words }, truth) {
  const matched = words
    .map((w) => ({ label: w.speaker, sec: chunk.startSec + w.startSec, person: truth(w.text, chunk.startSec + w.startSec) }))
    .filter((m) => m.person !== undefined);
  const labelPersons = {};
  for (const m of matched) {
    labelPersons[m.label] ??= {};
    labelPersons[m.label][m.person] = (labelPersons[m.label][m.person] ?? 0) + 1;
  }
  const owner = Object.fromEntries(
    Object.entries(labelPersons).map(([label, counts]) => [label, Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0]]),
  );
  const speakerErrorByWindow = [];
  for (let from = chunk.startSec; from < chunk.startSec + chunk.durationSec; from += WINDOW_SEC) {
    const inWindow = matched.filter((m) => m.sec >= from && m.sec < from + WINDOW_SEC);
    const wrong = inWindow.filter((m) => owner[m.label] !== m.person).length;
    speakerErrorByWindow.push({ fromSec: from, toSec: Math.min(from + WINDOW_SEC, chunk.startSec + chunk.durationSec), rate: inWindow.length ? wrong / inWindow.length : 0, words: inWindow.length });
  }
  return { labelPersons, speakerErrorByWindow };
}

const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' });
try {
  const { parseAmiWords, parseSbcTrn, wordTruth, scoreLinking } = await server.ssrLoadModule('/probes/score.ts');
  const references = new Map();
  const referenceOf = (meeting) => {
    if (!references.has(meeting)) {
      // Santa Barbara corpus conversations (SBC006, ...) come with one .trn transcript; AMI meetings with one
      // words file per person A to D.
      const ref = /^SBC\d+$/.test(meeting)
        ? parseSbcTrn(readFileSync(`${wordsDir}/${meeting}.trn`, 'utf8'))
        : ['A', 'B', 'C', 'D'].flatMap((s) => parseAmiWords(readFileSync(`${wordsDir}/${meeting}.${s}.words.xml`, 'utf8'), s));
      references.set(meeting, { words: ref.length, truth: wordTruth(ref) });
    }
    return references.get(meeting);
  };
  const out = {};
  for (const dir of runs) {
    const files = readdirSync(dir)
      .filter((f) => /^chunk-\d+\.json$/.test(f))
      .sort((a, b) => parseInt(a.slice(6)) - parseInt(b.slice(6)));
    const chunks = files.map((f) => {
      const d = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'));
      // Committed records store each word as an array in the order of `wordFields`, to keep them small.
      const words = d.wordFields ? d.words.map((w) => Object.fromEntries(d.wordFields.map((k, i) => [k, w[i]]))) : d.words;
      return { chunk: d.chunk, words, audio: d.audio };
    });
    const meeting = chunks[0].audio.split('.')[0];
    const { words: referenceWords, truth } = referenceOf(meeting);
    out[basename(dir)] = {
      meeting,
      referenceWords,
      chunks: chunks.length,
      speakersPerChunk: chunks.map((c) => new Set(c.words.map((w) => w.speaker)).size),
      // Gemini's own diarization error in each chunk: its speakers mapped to their true person by majority.
      speakerErrorPerChunk: chunks.map((c) => ({
        fromSec: c.chunk.startSec,
        toSec: c.chunk.startSec + c.chunk.durationSec,
        rate: scoreLinking([c], truth, 'cautious').speakerErrorRateChunkOracle,
      })),
      ...(chunks.length === 1 ? oneRequest(chunks[0], truth) : {}),
      cautious: scoreLinking(chunks, truth, 'cautious'),
      generous: scoreLinking(chunks, truth, 'generous'),
      // The cautious rule with a stricter vote: at least 5 matching overlap words before two speakers are linked.
      cautiousMin5: scoreLinking(chunks, truth, 'cautious', { minVotes: 5 }),
    };
  }
  // A single meeting's reference size, also at the top level, where the first pages built on these scores read it.
  const meetings = new Set(Object.values(out).map((r) => r.meeting));
  if (meetings.size === 1) out.referenceWords = Object.values(out)[0].referenceWords;
  console.log(JSON.stringify(out, null, 2));
} finally {
  await server.close();
}
