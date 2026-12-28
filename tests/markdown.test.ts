import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../src/core/markdown';
import type { Word } from '../src/core/transcript';

// vitest.config.ts pins TZ=Europe/Berlin: 09:00 local on 2026-12-11 is 08:00Z, offset +01:00.
const start = new Date(2026, 11, 11, 9, 0, 0).getTime();
const session = {
  id: '2026-12-11_09-00',
  startedAtMs: start,
  endedAtMs: start + 3600_000,
  sourceFiles: ['audio_261211_090000_32bit_orig.wav', 'audio_261211_093000_32bit_orig.wav'],
};
const w = (speaker: string, startSec: number, text: string): Word => ({ speaker, startSec, endSec: startSec + 0.5, text });

describe('renderMarkdown', () => {
  it("writes the spec's front matter and one line per speaker turn", () => {
    const words = [w('S1', 2.4, 'Guten'), w('S1', 2.9, 'Morgen.'), w('S2', 18, 'Hallo'), w('S2', 18.5, 'zusammen.'), w('S1', 3725, 'Tschüss.')];
    const md = renderMarkdown(session, words, {
      model: 'gemini-transcribe-1',
      postProcessed: false,
      links: [{ chunkIndex: 1, speaker: 'spk_2', label: 'S1', via: 'vote', votes: 5, words: 6 }, { chunkIndex: 1, speaker: 'spk_1', label: 'S3', via: 'new' }],
      warnings: [],
    });
    expect(md.fileName).toBe('2026-12-11_09-00_transkript.md');
    expect(md.text).toBe(
      [
        '---',
        'date: 2026-12-11T09:00:00+01:00',
        'duration_sec: 3600',
        'model: gemini-transcribe-1',
        'mode: verbatim',
        'post_processed: false',
        'source_files:',
        '  - audio_261211_090000_32bit_orig.wav',
        '  - audio_261211_093000_32bit_orig.wav',
        'speaker_labels: session-wide; S1, S2, ... are linked across chunks through their overlap',
        'speaker_links:',
        '  - "chunk 2: spk_2 = S1 (vote, 5 of 6 overlap words)"',
        '  - "chunk 2: spk_1 = S3 (new label; may be a speaker who already has one)"',
        '---',
        '',
        '# Transcript 2026-12-11 09:00',
        '',
        '**[00:00:02] S1:** Guten Morgen.',
        '',
        '**[00:00:18] S2:** Hallo zusammen.',
        '',
        '**[01:02:05] S1:** Tschüss.',
        '',
      ].join('\n'),
    );
  });

  it('starts a new line when the same speaker resumes after a pause of more than 10 s', () => {
    const md = renderMarkdown(session, [w('S1', 0, 'eins'), w('S1', 5, 'zwei'), w('S1', 16, 'drei')], { model: 'm', postProcessed: false, links: [], warnings: [] });
    expect(md.text).toContain('**[00:00:00] S1:** eins zwei\n\n**[00:00:16] S1:** drei\n');
  });

  it('puts a coverage warning into the transcript at the time it concerns', () => {
    const md = renderMarkdown(session, [w('S1', 0, 'a'), w('S2', 900, 'b')], {
      model: 'm',
      postProcessed: false,
      links: [],
      warnings: [{ atSec: 600, text: 'chunk 1 has no words after 00:10:00, 4 minutes before its end' }],
    });
    expect(md.text).toContain('**[00:00:00] S1:** a\n\n> Note [00:10:00]: chunk 1 has no words after 00:10:00, 4 minutes before its end\n\n**[00:15:00] S2:** b\n');
  });

  it('names a second session of the same minute after its own id', () => {
    expect(renderMarkdown({ ...session, id: '2026-12-11_09-00_2' }, [], { model: 'm', postProcessed: false, links: [], warnings: [] }).fileName).toBe(
      '2026-12-11_09-00_2_transkript.md',
    );
  });
});

describe('renderMarkdown and reconcileFromTranscripts', () => {
  it('lets the workspace reconciliation read back exactly the source files a rendered transcript lists', async () => {
    const { readTranscripts, reconcileFromTranscripts } = await import('../src/core/stateStore');
    const { FakeDir } = await import('./fixtures/fakeDir');
    const md = renderMarkdown(session, [w('S1', 1, 'a')], {
      model: 'gemini-transcribe-1',
      postProcessed: false,
      links: [{ chunkIndex: 1, speaker: 'spk_1', label: 'S2', via: 'new' }],
      warnings: [],
    });
    const pending = { sizeBytes: 1, lastModifiedMs: 0, durationSec: 1800, status: 'pending' as const };
    const state = {
      schemaVersion: 1 as const,
      updatedAt: '2026-12-11T00:00:00.000Z',
      settings: { chunkDurationSec: 840, chunkOverlapSec: 8, sessionGapSec: 10, minFreeHours: 24, postProcessingEnabled: false, glossary: [] },
      files: Object.fromEntries([...session.sourceFiles, 'other_orig.wav'].map((f) => [f, { ...pending }])),
      sessions: {},
    };
    const out = reconcileFromTranscripts(await readTranscripts(new FakeDir({ [md.fileName]: md.text })), state);
    expect(Object.entries(out.files).map(([k, v]) => [k, v.status])).toEqual([
      [session.sourceFiles[0], 'transcribed'],
      [session.sourceFiles[1], 'transcribed'],
      ['other_orig.wav', 'pending'],
    ]);
  });
});
