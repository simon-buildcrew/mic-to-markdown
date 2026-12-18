// Replays a recorded run's chunk through recoverChunk, answering each request from the recorded responses, and
// scores the chunk's words against the reference before and after recovery.
//
//   node probes/replay-recovery.mjs <SBCnnn.trn> <run record dir> <chunk number> <slice dir>@<from sec>... > replay.json
//
// A slice's <from sec> is where it starts in the conversation, as in score-recovery.mjs's SLICES.
//
// A request is answered by the recorded slice whose start and length match it to within MATCH_SEC; the run's
// own record answers the chunk's first request. A request no record matches is counted and answered with no
// words, so the replay shows which requests the recordings do not cover.

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { createServer } from 'vite';

const MATCH_SEC = 1;

const [trnPath, runDir, chunkArg, ...sliceDirs] = process.argv.slice(2);
if (!trnPath || !runDir || chunkArg === undefined) {
  throw new Error('usage: node probes/replay-recovery.mjs <trn> <run record dir> <chunk number> <slice dir>@<from sec>...');
}

const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' });
try {
  const { parseSbcTrn } = await server.ssrLoadModule('/probes/score.ts');
  const { recoverChunk, notesOf } = await server.ssrLoadModule('/src/core/pipeline.ts');
  const { GeminiError } = await server.ssrLoadModule('/src/core/geminiClient.ts');

  const load = (dir, n = 0) => JSON.parse(readFileSync(`${dir}/chunk-${n}.json`, 'utf8'));
  const own = load(runDir, Number(chunkArg));
  const chunk = own.chunk;
  // Each recorded answer, with its session-clock start and length.
  const answers = [{ name: basename(runDir), startSec: chunk.startSec, durationSec: chunk.durationSec, record: own }];
  for (const arg of sliceDirs) {
    const [dir, from] = arg.split('@');
    const r = load(dir);
    answers.push({ name: basename(dir), startSec: Number(from), durationSec: r.durationSec, record: r });
  }

  const norm = (t) => t.toLowerCase().replace(/[^a-z0-9']/g, '');
  const ref = parseSbcTrn(readFileSync(trnPath, 'latin1')).filter(
    (w) => w.startSec >= chunk.startSec && w.startSec < chunk.startSec + chunk.durationSec,
  );
  const score = (words) => {
    const got = words.map((w) => ({ at: chunk.startSec + w.startSec, text: norm(w.text) }));
    return {
      words: words.length,
      referenceWords: ref.length,
      referenceMatched: ref.filter((r) => got.some((g) => g.text === norm(r.text) && Math.abs(g.at - r.startSec) <= MATCH_SEC)).length,
      speakers: new Set(words.map((w) => w.speaker)).size,
    };
  };
  const asWords = (rec) => rec.words.map(([speaker, startSec, endSec, text]) => ({ speaker, startSec, endSec, text }));

  const requests = [];
  const deps = {
    encode: async () => new Uint8Array([1]),
    transcribe: async (_mp3, piece) => {
      const a = answers.find(
        (x) => Math.abs(x.startSec - piece.startSec) <= MATCH_SEC && Math.abs(x.durationSec - piece.durationSec) <= MATCH_SEC,
      );
      requests.push({ startSec: +piece.startSec.toFixed(1), durationSec: +piece.durationSec.toFixed(1), answeredBy: a?.name ?? null });
      if (!a) return [];
      if (a.record.response.error) throw new GeminiError(a.record.response.error.message ?? 'refused', 400, a.record.response.error.code);
      return asWords(a.record);
    },
  };
  const blobs = new Map(chunk.ranges.map((r) => [r.name, new Blob([new Uint8Array(r.endByte)])]));
  const { cw, holes } = await recoverChunk(chunk, { blobs, overlapSec: Number(process.env.OVERLAP_SEC ?? 60), deps, policy: 'generous' });
  const gaps = notesOf(chunk, Number(chunkArg), cw.words.length === 0, holes);

  console.log(
    JSON.stringify(
      {
        run: basename(runDir),
        chunk: Number(chunkArg),
        matchSec: MATCH_SEC,
        before: score(asWords(own)),
        after: score(cw.words),
        mayRepeat: cw.mayRepeat.length,
        requests,
        // referenceWords: how many words the reference has in the noted stretch, so a note over real speech shows.
        notes: gaps.map((g) => {
          const from = g.piece.startSec + g.fromSec;
          const to = g.piece.startSec + g.toSec;
          return {
            atSec: +from.toFixed(1),
            lengthSec: Math.round(to - from),
            referenceWords: ref.filter((w) => w.startSec >= from && w.startSec < to).length,
            text: g.text,
          };
        }),
      },
      null,
      2,
    ),
  );
} finally {
  await server.close();
}
