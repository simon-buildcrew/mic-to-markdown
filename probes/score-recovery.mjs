// Scores the recovery probes: stretches of a conversation that Gemini dropped or refused inside a 14-minute
// chunk, sent again as shorter requests of their own.
//
//   node probes/score-recovery.mjs <dir with <SBCnnn>.trn> <recovery record dir> > recovery.json
//
// Each slice was cut from the conversation's WAV at the offsets in SLICES, so its word times are seconds into
// the slice. A reference word counts as recovered when the slice has a word with the same text starting within
// MATCH_SEC of it, after both are put on the conversation's clock.

import { readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'vite';

const MATCH_SEC = 1;

/** Slice record folder → conversation and the stretch of it the slice holds, in seconds. */
const SLICES = {
  'SBC045-gapA': { meeting: 'SBC045', fromSec: 1132, toSec: 1620 },
  'SBC045-gapB': { meeting: 'SBC045', fromSec: 1265, toSec: 1522 },
  'SBC044-h1': { meeting: 'SBC044', fromSec: 832, toSec: 1252 },
  'SBC044-h2': { meeting: 'SBC044', fromSec: 1252, toSec: 1672 },
  'SBC044-q1': { meeting: 'SBC044', fromSec: 832, toSec: 1042 },
  'SBC044-q2': { meeting: 'SBC044', fromSec: 1042, toSec: 1252 },
};

const [trnDir, dir] = process.argv.slice(2);
if (!trnDir || !dir) throw new Error('usage: node probes/score-recovery.mjs <trn dir> <recovery record dir>');

const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' });
try {
  const { parseSbcTrn } = await server.ssrLoadModule('/probes/score.ts');
  const norm = (t) => t.toLowerCase().replace(/[^a-z0-9']/g, '');
  const record = (run, n = 0) => JSON.parse(readFileSync(`${dir}/${run}/chunk-${n}.json`, 'utf8'));
  const reference = {};
  const refOf = (m) => (reference[m] ??= parseSbcTrn(readFileSync(`${trnDir}/${m}.trn`, 'latin1')));

  const slices = {};
  for (const [run, s] of Object.entries(SLICES)) {
    const d = record(run);
    const ref = refOf(s.meeting).filter((w) => w.startSec >= s.fromSec && w.startSec < s.toSec);
    const got = d.words.map(([, start, , text]) => ({ startSec: start + s.fromSec, text: norm(text) }));
    const matched = ref.filter((r) =>
      got.some((g) => g.text === norm(r.text) && Math.abs(g.startSec - r.startSec) <= MATCH_SEC),
    ).length;
    slices[run] = {
      ...s,
      refused: d.response.error?.code ?? null,
      wordsReturned: got.length,
      referenceWords: ref.length,
      referenceMatched: matched,
    };
  }

  // Repeats of one chunk: folders named <run>-chunk<N>-repeat[-rK], compared with the run's own record of that
  // chunk in the parent folder. Identical when every word array is equal.
  const repeats = {};
  for (const name of readdirSync(dir).filter((n) => n.includes('-repeat')).sort()) {
    const [, run, n] = name.match(/^(.+)-chunk(\d+)-repeat/);
    const key = `${run} chunk ${n}`;
    if (!repeats[key]) {
      const d = record(`../${run}`, Number(n));
      repeats[key] = [{ folder: `../${run}`, refused: d.response.error?.code ?? null, words: d.words.length,
        lastWordEndSec: d.words.at(-1)?.[2] ?? null, signature: JSON.stringify(d.words) }];
    }
    const d = record(name, Number(n));
    repeats[key].push({
      folder: name,
      refused: d.response.error?.code ?? null,
      words: d.words.length,
      lastWordEndSec: d.words.at(-1)?.[2] ?? null,
      signature: JSON.stringify(d.words),
    });
  }
  for (const list of Object.values(repeats)) {
    const same = new Set(list.map((r) => r.signature)).size === 1;
    for (const r of list) delete r.signature;
    list.identical = same;
  }

  console.log(JSON.stringify({ matchSec: MATCH_SEC, slices,
    repeats: Object.fromEntries(Object.entries(repeats).map(([k, list]) => [k, { identical: list.identical, runs: [...list] }])) }, null, 2));
} finally {
  await server.close();
}
