import { describe, expect, it } from 'vitest';
import { extendTopic, NotExtendableError, parseTranscript, renderTopic, replaceSection, topicFileName, type TopicRecording } from '../src/core/markdown';
import type { Word } from '../src/core/transcript';

// vitest.config.ts pins TZ=Europe/Berlin, so December has the offset +01:00.
const w = (speaker: string, startSec: number, text: string): Word => ({ speaker, startSec, endSec: startSec + 0.5, text });
const rec = (start: Date, minutes: number, files: string[], over: Partial<TopicRecording> = {}): TopicRecording => ({
  startedAtMs: start.getTime(),
  endedAtMs: start.getTime() + minutes * 60_000,
  files: files.map((name) => ({ name })),
  words: [w('S1', 2.4, 'Good'), w('S1', 2.9, 'morning.')],
  links: [],
  warnings: [],
  ...over,
});
const topic = (name = '') => ({ name, model: 'gemini-transcribe-1' });

const FIRST = 'audio_261221_085754_32bit_orig.wav';
const SECOND = ['audio_261221_095229_32bit_orig.wav', 'audio_261221_102229_32bit_orig.wav'];
const first = () => rec(new Date(2026, 11, 21, 8, 57, 54), 4, [FIRST]);
const second = () =>
  rec(new Date(2026, 11, 21, 9, 52, 29), 45, SECOND, {
    links: [{ chunkIndex: 1, speaker: 'S1', label: 'S1', via: 'vote', votes: 41, words: 44 }],
    warnings: [{ atSec: 730, text: 'no words for the next 75 s; the transcription may be incomplete.' }],
  });
/** Year 2000: the microphone's clock was not set. */
const undated = () => rec(new Date(2000, 0, 1, 0, 3, 0), 2, ['audio_000101_000300_32bit_orig.wav']);

const EXAMPLE = `---
title: "Heating repair"
date: 2026-12-21T08:57:54+01:00
model: gemini-transcribe-1
mode: verbatim
post_processed: false
format: topic-1
---

# Heating repair

Each recording has its own section. Speakers are not matched between recordings: R1-S1 and R2-S1 can be the same
person or two different ones. Times count from the start of the recording.

| Recording | Date | Time | Length |
| --- | --- | --- | --- |
| 1 | 2026-12-21 | 08:57 to 09:01 | 4 min |
| 2 | 2026-12-21 | 09:52 to 10:37 | 45 min |

## Recording 1: 2026-12-21, 08:57 to 09:01

Source: audio_261221_085754_32bit_orig.wav

**[00:00:02] R1-S1:** Good morning.

## Recording 2: 2026-12-21, 09:52 to 10:37

Source: audio_261221_095229_32bit_orig.wav
Source: audio_261221_102229_32bit_orig.wav
Speaker links: part 2: S1 = R2-S1 (vote, 41 of 44 overlap words)

**[00:00:02] R2-S1:** Good morning.

> Note [00:12:10]: no words for the next 75 s; the transcription may be incomplete.
`;

describe('renderTopic', () => {
  it('writes the front matter, the table and one section per recording, in time order', () => {
    expect(renderTopic(topic('Heating repair'), [second(), first()])).toBe(EXAMPLE);
  });

  it('starts a new line when the speaker changes, or resumes after a pause of more than 10 s', () => {
    const words = [w('S1', 0, 'one'), w('S1', 5, 'two'), w('S1', 16, 'three'), w('S2', 17, 'four')];
    expect(renderTopic(topic(), [{ ...first(), words }])).toContain(
      '**[00:00:00] R1-S1:** one two\n\n**[00:00:16] R1-S1:** three\n\n**[00:00:17] R1-S2:** four\n',
    );
  });

  it('puts a note at the time it concerns, and names every speaker link', () => {
    const words = [w('S1', 0, 'a'), w('S2', 900, 'b')];
    const links = [
      { chunkIndex: 1, speaker: 'spk:1', label: 'S1', via: 'elimination' as const },
      { chunkIndex: 2, speaker: 'spk:0', label: 'S2', via: 'new' as const },
    ];
    const text = renderTopic(topic(), [{ ...first(), words, links, warnings: [{ atSec: 600, text: 'missing' }] }]);
    expect(text).toContain('**[00:00:00] R1-S1:** a\n\n> Note [00:10:00]: missing\n\n**[00:15:00] R1-S2:** b\n');
    expect(text).toContain('Speaker links: part 2: spk:1 = R1-S1 (elimination: the only speaker left on each side); part 3: spk:0 = R1-S2 (new label; may be a speaker who already has one)\n');
  });

  it('names the file and the title after the start when the topic has no name', () => {
    const text = renderTopic(topic(), [first()]);
    expect(text).toContain('title: "Transcript 2026-12-21 08:57"\n');
    expect(text).toContain('\n# Transcript 2026-12-21 08:57\n');
    expect(topicFileName(topic(), [second(), first()])).toBe('2026-12-21_08-57_transkript.md');
    expect(topicFileName(topic(), [first()], 3)).toBe('2026-12-21_08-57_3_transkript.md');
  });

  it('keeps quotes, colons and umlauts of a name in the text, and makes a plain file name of them', () => {
    const name = 'Straße: "Große Küche" & Café';
    const text = renderTopic(topic(name), [first()]);
    expect(text).toContain('title: "Straße: \\"Große Küche\\" & Café"\n');
    expect(text).toContain(`\n# ${name}\n`);
    expect(parseTranscript(text).title).toBe(name);
    expect(topicFileName(topic(name), [first()])).toBe('2026-12-21_08-57_strasse-grosse-kueche-cafe_transkript.md');
    // The same letters typed as a base letter and a combining mark.
    expect(topicFileName(topic('Ku\u0308che'), [first()], 2)).toBe('2026-12-21_08-57_kueche_2_transkript.md');
  });

  it('treats a name without a letter or digit as no name in the file name, and cuts a long one', () => {
    expect(topicFileName(topic('???'), [first()])).toBe('2026-12-21_08-57_transkript.md');
    const long = topicFileName(topic(`${'a'.repeat(59)} bcd`), [first()]);
    expect(long).toBe(`2026-12-21_08-57_${'a'.repeat(59)}_transkript.md`);
  });

  it('keeps a name with line breaks on one line', () => {
    expect(renderTopic(topic(' Two\n lines '), [first()])).toContain('title: "Two lines"\n');
  });

  it('numbers a recording without a date last and says that its time is unknown', () => {
    const text = renderTopic(topic('x'), [undated(), first()]);
    expect(text).toContain('date: 2026-12-21T08:57:54+01:00\n');
    expect(text).toContain('| 2 | unknown | unknown | 2 min |\n');
    expect(text).toContain('## Recording 2: date and time unknown\n');
  });

  it('gives a topic of only undated recordings no date, and the false one in the file name', () => {
    const text = renderTopic(topic(), [undated()]);
    expect(text).not.toMatch(/^date:/m);
    expect(text).toContain('title: "Transcript without a date"\n');
    expect(topicFileName(topic(), [undated()])).toBe('2000-01-01_00-03_transkript.md');
  });
});

describe('parseTranscript', () => {
  it('reads a topic file, with a note only on the recording it stands in', () => {
    expect(parseTranscript(EXAMPLE)).toEqual({
      title: 'Heating repair',
      model: 'gemini-transcribe-1',
      sources: [{ name: FIRST, hasNotes: false }, ...SECOND.map((name) => ({ name, hasNotes: true }))],
      extendable: true,
      notes: [expect.objectContaining({ files: SECOND })],
    });
    expect(parseTranscript(EXAMPLE.replaceAll('\n', '\r\n'))).toEqual(parseTranscript(EXAMPLE));
  });

  it('puts a note above the first section on every recording', () => {
    const text = EXAMPLE.replace('| Recording |', '> Note [00:00:00]: mine\n\n| Recording |');
    expect(parseTranscript(text).sources.map((s) => s.hasNotes)).toEqual([true, true, true]);
  });

  it('keeps a note on both files when a remark stands between their Source lines', () => {
    const text = EXAMPLE.replace(`${SECOND[0]}\n`, `${SECOND[0]}\nthe better microphone\n`);
    expect(parseTranscript(text).sources.map((s) => s.hasNotes)).toEqual([false, true, true]);
  });

  it('takes only Source lines that name a WAV file', () => {
    const text = EXAMPLE.replace('**[00:00:02] R1-S1:**', 'Source: my own notes\n\n**[00:00:02] R1-S1:** Source: x.wav');
    expect(parseTranscript(text).sources.map((s) => s.name)).toEqual([FIRST, ...SECOND]);
  });

  const old = (list: string, body = 'Hello') => `---\ndate: 2026-12-11T09:00:00+01:00\nmodel: gemini-transcribe-1\nsource_files:${list}\nspeaker_labels: session-wide\n---\n\n# Transcript 2026-12-11 09:00\n\n${body}\n`;
  it.each([
    ['as the app wrote it', '\n  - a_orig.wav\n  - b, c.wav'],
    ['not indented', '\n- a_orig.wav\n- b, c.wav'],
    ['quoted', '\n  - "a_orig.wav"\n  - \'b, c.wav\''],
    ['in brackets', ' [a_orig.wav, "b, c.wav"]'],
    ['in brackets over several lines', '\n  [\n    a_orig.wav,\n    "b, c.wav",\n  ]'],
  ])('reads the source_files list of an earlier transcript %s', (_form, list) => {
    for (const eol of ['\n', '\r\n']) {
      const p = parseTranscript(old(list).replaceAll('\n', eol));
      expect(p).toEqual({
        title: 'Transcript 2026-12-11 09:00',
        model: 'gemini-transcribe-1',
        sources: [{ name: 'a_orig.wav', hasNotes: false }, { name: 'b, c.wav', hasNotes: false }],
        extendable: false,
        notes: [],
      });
    }
  });

  it('puts a note of an earlier transcript on all its files', () => {
    expect(parseTranscript(old('\n  - a.wav\n  - b.wav', '> Note [00:14:00]: missing')).sources.map((s) => s.hasNotes)).toEqual([true, true]);
  });

  it('gives each note with its files and its time, also when it was changed by hand', () => {
    const notes = (text: string) => parseTranscript(text).notes.map(({ files, atSec, text }) => [files, atSec, text]);
    const base = EXAMPLE.replace(/^> Note .*\n/gm, '');
    expect(notes(base)).toEqual([]);
    expect(notes(base.replace('**[00:00:02] R1-S1:**', '> Note [00:01:05]: no words for the next 75 s; and so on\n\n**[00:00:02] R1-S1:**'))).toEqual([[[FIRST], 65, 'no words for the next 75 s; and so on']]);
    expect(notes(`${base}\n> Note [01:00:00]: gone\n`)).toEqual([[SECOND, 3600, 'gone']]);
    expect(notes(`${base}\n> Note [later]: listen again\n`)).toEqual([[SECOND, undefined, 'listen again']]);
    expect(notes(base.replace('| Recording |', '> Note [00:00:00]: mine\n\n| Recording |'))).toEqual([[[FIRST, ...SECOND], 0, 'mine']]);
    expect(notes(old('\n  - a.wav\n  - b.wav', '> Note [00:14:00]: missing'))).toEqual([[['a.wav', 'b.wav'], 840, 'missing']]);
  });

  it('finds no recordings in other Markdown', () => {
    expect(parseTranscript('# Notes\n\nSource: a.wav\n')).toEqual({ title: 'Notes', model: null, sources: [], extendable: false, notes: [] });
    expect(parseTranscript('')).toEqual({ title: null, model: null, sources: [], extendable: false, notes: [] });
  });

  it('reads a topic file with unresolved Git conflicts, but does not call it extendable', () => {
    const text = EXAMPLE.replace('**[00:00:02] R1-S1:** Good morning.', '<<<<<<< HEAD\nGood\n=======\nGood day\n>>>>>>> other');
    expect(parseTranscript(text)).toMatchObject({ extendable: false, sources: [{ name: FIRST }, {}, {}] });
  });
});

describe('extendTopic', () => {
  it('appends a section and a table row under the next number, and changes nothing else', () => {
    const one = renderTopic(topic('Heating repair'), [first()]);
    expect(extendTopic(one, [second()])).toBe(EXAMPLE);
  });

  it('gives a recording that is older than the others the next number, and keeps the date', () => {
    const out = extendTopic(renderTopic(topic('x'), [second()]), [first()]);
    expect(out).toContain('date: 2026-12-21T09:52:29+01:00\n');
    expect(out).toContain('## Recording 2: 2026-12-21, 08:57 to 09:01\n');
    expect(out).toContain('**[00:00:02] R2-S1:**');
  });

  it.each([
    ['a renamed heading', (t: string) => t.replace(/^## Recording 2:.*$/m, '## The kitchen').replace(/^\| 2 .*\n/m, '')],
    ['renamed speakers', (t: string) => t.replaceAll('R2-S1:', 'Anna:').replace(/^\| 2 .*\n/m, '')],
    ['only the table row left', (t: string) => t.slice(0, t.indexOf('## Recording 2'))],
  ])('gives no number twice after %s', (_label, edit) => {
    expect(extendTopic(edit(EXAMPLE), [undated()])).toContain('## Recording 3: ');
  });

  it('leaves a table alone that is no longer ours, also when our columns come later', () => {
    const mine = EXAMPLE.replace('| Recording | Date | Time | Length |\n| --- |', '| Recording | Date | Time | Length | Who |\n| --- | --- |');
    const out = extendTopic(mine, [undated()]);
    expect(out.startsWith(mine)).toBe(true);
    const before = EXAMPLE.replace('| Recording |', '| Part | Price |\n| --- | --- |\n| 7 | 20 |\n\n| Recording |');
    expect(extendTopic(before, [undated()]).startsWith(before)).toBe(true);
  });

  it('starts a new line for the row when the file ends with the table and without a line end', () => {
    const cut = EXAMPLE.slice(0, EXAMPLE.indexOf('\n\n## Recording 1'));
    expect(extendTopic(cut, [undated()])).toContain('| 45 min |\n| 3 | unknown | unknown | 2 min |\n\n## Recording 3: ');
  });

  it('adds the row to our table when an editor aligned its columns', () => {
    const aligned = EXAMPLE.replace('| Recording | Date | Time | Length |\n| --- | --- | --- | --- |', '| Recording | Date       | Time           | Length |\n| :-------- | ---------- | -------------- | ------ |');
    expect(extendTopic(aligned, [undated()])).toContain('| 45 min |\n| 3 | unknown | unknown | 2 min |\n\n## Recording 1');
  });

  it('refuses a recording the file covers, an earlier transcript, and a file with Git conflicts', () => {
    expect(() => extendTopic(EXAMPLE, [undated(), first()])).toThrow(NotExtendableError);
    expect(() => extendTopic('---\nmodel: m\nsource_files:\n  - a.wav\n---\n', [first()])).toThrow(NotExtendableError);
    expect(() => extendTopic(`${EXAMPLE}<<<<<<< HEAD\n`, [undated()])).toThrow(/conflict/);
  });
});

describe('replaceSection', () => {
  const again = () => ({ ...first(), words: [w('S1', 1, 'New')] });

  it('puts the recording into its old place under its old number', () => {
    expect(replaceSection(EXAMPLE, again())).toBe(EXAMPLE.replace('**[00:00:02] R1-S1:** Good morning.', '**[00:00:01] R1-S1:** New'));
    const last = replaceSection(EXAMPLE, { ...second(), words: [], links: [], warnings: [] });
    expect(last).toBe(`${EXAMPLE.slice(0, EXAMPLE.indexOf('Speaker links'))}`);
  });

  it('takes the number from the speakers when the heading was renamed', () => {
    const renamed = EXAMPLE.replace(/^## Recording 2:.*$/m, '## The kitchen');
    expect(replaceSection(renamed, second())).toBe(EXAMPLE);
  });

  it('takes no number from a remark that names a speaker of another recording', () => {
    const remark = (text: string) => text.replace(/^## Recording 2:.*$/m, '## Kitchen').replace(SECOND[0]!, `${SECOND[0]}\nR1-S1 from the morning is Anna`);
    expect(replaceSection(remark(EXAMPLE), second())).toBe(EXAMPLE);
    // The speaker links still have the number when all labels became names.
    expect(replaceSection(remark(EXAMPLE).replace('R2-S1:', 'Anna:'), second())).toBe(EXAMPLE);
    const without = remark(EXAMPLE).replace('R2-S1:', 'Anna:').replace(/^Speaker links.*\n/m, '');
    // The table still has a row for 2, so 3 is the first number that nobody has.
    expect(replaceSection(without, second())).toContain('## Recording 3: 2026-12-21, 09:52');
  });

  it('ends the section at a heading of the first level, where the user may have written notes', () => {
    const mine = `${EXAMPLE}\n# My summary\n\nCall them on Monday.\n`;
    expect(replaceSection(mine, second())).toBe(mine);
  });

  it('refuses a section that covers other files too, one without a heading, and an unknown recording', () => {
    const joined = EXAMPLE.replace(/^## Recording 2:.*\n/m, '');
    expect(() => replaceSection(joined, first())).toThrow(NotExtendableError);
    expect(() => replaceSection(EXAMPLE.replace(/^## Recording 1:.*\n/m, ''), first())).toThrow(/heading/);
    expect(() => replaceSection(EXAMPLE, rec(new Date(2026, 11, 21, 9, 52, 29), 30, [SECOND[0]!]))).toThrow(NotExtendableError);
    expect(() => replaceSection(EXAMPLE, undated())).toThrow(NotExtendableError);
  });
});
