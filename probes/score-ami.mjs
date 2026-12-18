// Scores both speaker-linking policies on probe runs over AMI meeting EN2002a and prints the result as JSON.
//
//   node probes/score-ami.mjs <dir with EN2002a.{A,B,C,D}.words.xml> <probe out dir>...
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

const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' });
try {
  const { parseAmiWords, wordTruth, scoreLinking } = await server.ssrLoadModule('/probes/score.ts');
  const ref = ['A', 'B', 'C', 'D'].flatMap((s) => parseAmiWords(readFileSync(`${wordsDir}/EN2002a.${s}.words.xml`, 'utf8'), s));
  const truth = wordTruth(ref);
  const out = { referenceWords: ref.length };
  for (const dir of runs) {
    const files = readdirSync(dir)
      .filter((f) => /^chunk-\d+\.json$/.test(f))
      .sort((a, b) => parseInt(a.slice(6)) - parseInt(b.slice(6)));
    const chunks = files.map((f) => {
      const d = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'));
      // Committed records store each word as an array in the order of `wordFields`, to keep them small.
      const words = d.wordFields ? d.words.map((w) => Object.fromEntries(d.wordFields.map((k, i) => [k, w[i]]))) : d.words;
      return { chunk: d.chunk, words };
    });
    out[basename(dir)] = {
      chunks: chunks.length,
      speakersPerChunk: chunks.map((c) => new Set(c.words.map((w) => w.speaker)).size),
      // Gemini's own diarization error in each chunk: its speakers mapped to their true person by majority.
      speakerErrorPerChunk: chunks.map((c) => ({
        fromSec: c.chunk.startSec,
        toSec: c.chunk.startSec + c.chunk.durationSec,
        rate: scoreLinking([c], truth, 'cautious').wordErrorRateChunkOracle,
      })),
      cautious: scoreLinking(chunks, truth, 'cautious'),
      generous: scoreLinking(chunks, truth, 'generous'),
    };
  }
  console.log(JSON.stringify(out, null, 2));
} finally {
  await server.close();
}
