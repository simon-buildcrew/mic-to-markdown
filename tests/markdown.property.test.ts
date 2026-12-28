import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { extendTopic, parseTranscript, renderTopic, replaceSection, type TopicRecording } from '../src/core/markdown';

const DAY = new Date(2026, 11, 21).getTime();
const word = fc.constantFrom('yes', 'no', 'R2-D2', '|', '# five', 'Source:', 'a.wav', '2026');

/** The `i`-th recording of a day, at minute `i` times 20, with files of its own. */
const recording = (i: number): fc.Arbitrary<TopicRecording> =>
  fc
    .record({
      files: fc.integer({ min: 1, max: 2 }),
      dated: fc.boolean(),
      words: fc.array(fc.record({ speaker: fc.constantFrom('S1', 'S2'), text: word }), { maxLength: 6 }),
      note: fc.boolean(),
    })
    .map((r) => {
      const startedAtMs = (r.dated ? DAY : new Date(2000, 0, 1).getTime()) + i * 1_200_000;
      return {
        startedAtMs,
        endedAtMs: startedAtMs + 600_000,
        files: Array.from({ length: r.files }, (_, f) => ({ name: `rec${i}_${f}_orig.wav` })),
        words: r.words.map((x, k) => ({ ...x, startSec: k, endSec: k + 0.5 })),
        links: [],
        warnings: r.note ? [{ atSec: 100, text: 'missing' }] : [],
      };
    });
const recordings = (from: number, max: number) => fc.integer({ min: 1, max }).chain((n) => fc.tuple(...Array.from({ length: n }, (_, k) => recording(from + k))));

const line = fc.constantFrom('', 'my remark', '## Kitchen', '### Detail', '# Summary', '| 9 | mine |', '| a | b |', '| --- | --- |', '> Note [00:00:01]: mine', '- item', '---', '```', 'Source: elsewhere');
const edit = fc.oneof(
  fc.record({ op: fc.constant('insert' as const), at: fc.nat(), line }),
  fc.record({ op: fc.constant('delete' as const), at: fc.nat(), line }),
  fc.record({ op: fc.constant('replace' as const), at: fc.nat(), line }),
);
type Edit = { op: 'insert' | 'delete' | 'replace'; at: number; line: string };

/** Applies the edits below the front matter; `keep` protects lines from being changed or deleted. */
function edited(text: string, edits: Edit[], keep: (line: string) => boolean = () => false) {
  const end = text.indexOf('\n---\n') + 5;
  const body = text.slice(end).split('\n');
  for (const e of edits) {
    const at = e.at % (body.length + 1);
    if (e.op === 'insert') body.splice(at, 0, e.line);
    else if (at < body.length && !keep(body[at]!)) body.splice(at, 1, ...(e.op === 'replace' ? [e.line] : []));
  }
  return text.slice(0, end) + body.join('\n');
}
const ending = fc.record({ crlf: fc.boolean(), last: fc.boolean() });
const shaped = (text: string, e: { crlf: boolean; last: boolean }) => {
  const t = e.last ? text : text.replace(/\n+$/, '');
  return e.crlf ? t.replaceAll('\n', '\r\n') : t;
};

const names = (rs: TopicRecording[]) => rs.flatMap((r) => r.files.map((f) => f.name));
/** Every number a recording visibly has: in a heading, a table row or a speaker label. The introduction names two as examples. */
const numbers = (text: string) =>
  new Set([...text.replace('R1-S1 and R2-S1 can', '').matchAll(/^#+ Recording (\d+)|\bR(\d+)-S|^\| (\d+) \|.* 10 min \|/gm)].map((m) => Number(m[1] ?? m[2] ?? m[3])));

describe('a topic file after edits by hand', () => {
  it('keeps every byte when recordings are added, gives no number twice, and can be extended again', () => {
    fc.assert(
      fc.property(recordings(0, 3), recordings(10, 2), recording(20), fc.array(edit, { maxLength: 8 }), ending, (first, added, third, edits, end) => {
        const old = shaped(edited(renderTopic({ name: 'x', model: 'm' }, first), edits), end);
        const eol = end.crlf ? '\r\n' : '\n';
        const covered = parseTranscript(old).sources.map((s) => s.name);
        const out = extendTopic(old, added);

        const given = [...out.matchAll(/^## Recording (\d+): /gm)].slice(-added.length).map((m) => Number(m[1]));
        // The inserted table rows lie where the two texts first differ, unless the table was no longer ours.
        let at = 0;
        while (at < old.length && old[at] === out[at]) at++;
        const rows = given.map((n) => new RegExp(`^\\| ${n} \\| \\S+ \\| (?:unknown|\\S+ to \\S+) \\| 10 min \\|\r?\n`, 'm').exec(out)?.[0] ?? '').join('');
        const rest = [out, out.slice(0, at) + out.slice(at + rows.length)].find((t) => t.startsWith(old));
        expect(rest).toBeDefined();
        const tail = rest!.slice(old.length);
        expect(tail).toMatch(/^(\r?\n){0,2}## Recording \d+: /);
        expect(old + tail.slice(0, tail.indexOf('##'))).toMatch(/\n\r?\n$/);
        // One kind of line end, and one at the very end.
        expect(out.replaceAll(eol, '')).not.toMatch(/[\r\n]/);
        expect(out.endsWith(eol)).toBe(true);

        expect(tail.match(/^## Recording /gm)).toHaveLength(added.length);
        expect(new Set(given).size).toBe(given.length);
        for (const n of given) expect(numbers(old).has(n)).toBe(false);
        for (const n of numbers(tail)) expect(given).toContain(n);

        expect(parseTranscript(out).sources.map((s) => s.name).sort()).toEqual([...covered, ...names(added)].sort());
        expect(parseTranscript(extendTopic(out, [third])).extendable).toBe(true);
      }),
      { numRuns: 1000 },
    );
  });

  it('keeps every byte outside the section of a recording that is transcribed again', () => {
    fc.assert(
      fc.property(recordings(0, 3), fc.nat(), fc.array(edit, { maxLength: 8 }), ending, fc.boolean(), (recs, pick, edits, end, renamed) => {
        const target = recs[pick % recs.length]!;
        const source = `Source: ${target.files[0]!.name}`;
        const rendered = renderTopic({ name: 'x', model: 'm' }, recs);
        const doc = renamed ? rendered.replace(/^## Recording (\d+): .*$/gm, '## Kitchen $1') : rendered;
        // The headings and the Source lines are what finds a section.
        const old = shaped(edited(doc, edits.filter((e) => !/^##? /.test(e.line)), (l) => /^(## |Source: )/.test(l)), end);
        const out = replaceSection(old, { ...target, words: [{ speaker: 'S1', startSec: 0, endSec: 1, text: 'new' }], warnings: [], links: [] });
        const start = old.lastIndexOf('\n## ', old.indexOf(source)) + 1;
        const next = old.slice(start + 3).search(/^## /m);
        expect(out.startsWith(old.slice(0, start))).toBe(true);
        const suffix = next < 0 ? '' : old.slice(start + 3 + next);
        expect(out.endsWith(suffix)).toBe(true);
        const section = out.slice(start, out.length - suffix.length);
        expect(section.match(/^## /gm)).toHaveLength(1);
        expect(section).toContain('new');
        expect(section.replaceAll(end.crlf ? '\r\n' : '\n', '')).not.toMatch(/[\r\n]/);
        expect(names([target]).every((n) => parseTranscript(out).sources.some((s) => s.name === n))).toBe(true);
      }),
      { numRuns: 1000 },
    );
  });
});
