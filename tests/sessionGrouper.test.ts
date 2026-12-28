import { describe, expect, it } from 'vitest';
import {
  excludeFile,
  groupSessions,
  isRecordingFile,
  mergeSessions,
  nameTimestampMs,
  overlappingFiles,
  splitSession,
  type RecordingFile,
} from '../src/core/sessionGrouper';

// vitest.config.ts pins TZ=Europe/Berlin, so local wall-clock times below are CET in December.
const local = (y: number, mo: number, d: number, h: number, mi: number, s = 0) => new Date(y, mo - 1, d, h, mi, s).getTime();

const rec = (hhmmss: string, durationSec = 1800, day = '261211'): RecordingFile => ({
  name: `audio_${day}_${hhmmss}_32bit_orig.wav`,
  sizeBytes: durationSec * 192000 + 44,
  lastModifiedMs: 0,
  durationSec,
});

describe('isRecordingFile', () => {
  it.each([
    ['audio_261211_143000_32bit_orig.wav', true],
    ['AUDIO_261211_143000_32BIT_ORIG.WAV', true],
    ['audio_261211_143000_32bit_processed.wav', false],
    ['audio_261211_143000_32bit_orig.wav.crswap', false],
    ['transcribe-state.json', false],
    ['audio_261211_143000_32bit_orig_processed.wav', false],
  ])('%s -> %s with the default pattern', (name, expected) => {
    expect(isRecordingFile(name, '*_orig*.wav')).toBe(expected);
  });

  it('follows a user-set pattern', () => {
    expect(isRecordingFile('rec_0001.wav', 'rec_*.wav')).toBe(true);
    expect(isRecordingFile('audio_261211_143000_32bit_orig.wav', 'rec_*.wav')).toBe(false);
  });
});

describe('nameTimestampMs', () => {
  it('reads YYMMDD_HHMMSS as local wall-clock time', () => {
    expect(nameTimestampMs('audio_261211_143005_32bit_orig.wav')).toBe(local(2026, 12, 11, 14, 30, 5));
  });

  it('returns null when the name has no valid timestamp', () => {
    expect(nameTimestampMs('rec_0001.wav')).toBeNull();
    expect(nameTimestampMs('audio_261341_143000_orig.wav')).toBeNull();
  });
});

describe('groupSessions', () => {
  it("splits the spec's example day into a 4-file morning and a 2-file afternoon, newest first", () => {
    const files = ['090000', '093000', '100000', '103000', '140000', '143000'].map((t) => rec(t));
    const sessions = groupSessions(files, 10);
    expect(sessions.map((s) => [s.id, s.files.length])).toEqual([
      ['2026-12-11_14-00', 2],
      ['2026-12-11_09-00', 4],
    ]);
    expect(sessions[1]!.endedAtMs).toBe(local(2026, 12, 11, 11, 0));
  });

  it('joins a gap of exactly sessionGapSec and splits one second more', () => {
    const joined = groupSessions([rec('090000'), rec('093010')], 10);
    const split = groupSessions([rec('090000'), rec('093011')], 10);
    expect(joined).toHaveLength(1);
    expect(split).toHaveLength(2);
  });

  it('gives a second session starting in the same minute the suffix _2', () => {
    const sessions = groupSessions([rec('090000', 5), rec('090030', 5)], 10);
    expect(sessions.map((s) => s.id).sort()).toEqual(['2026-12-11_09-00', '2026-12-11_09-00_2']);
  });

  it('falls back to lastModified minus duration for a name without timestamp', () => {
    const file: RecordingFile = { name: 'rec_0001.wav', sizeBytes: 1, lastModifiedMs: local(2026, 12, 11, 10, 0), durationSec: 600 };
    const [s] = groupSessions([file], 10);
    expect(s!.startedAtMs).toBe(local(2026, 12, 11, 9, 50));
  });

  it('orders files inside a session by start time whatever the input order', () => {
    const [s] = groupSessions([rec('093000'), rec('090000')], 10);
    expect(s!.files.map((f) => f.name)).toEqual([rec('090000').name, rec('093000').name]);
  });
});

describe('manual session edits', () => {
  const twoSessions = () => groupSessions(['090000', '093000', '140000', '143000'].map((t) => rec(t)), 10);

  it('merges two sessions into one under the earlier id', () => {
    const [afternoon, morning] = twoSessions();
    const merged = mergeSessions(afternoon!, morning!);
    expect(merged.id).toBe('2026-12-11_09-00');
    expect(merged.files.map((f) => f.name.slice(13, 19))).toEqual(['090000', '093000', '140000', '143000']);
  });

  it('splits a session before the named file', () => {
    const [afternoon, morning] = twoSessions();
    const merged = mergeSessions(morning!, afternoon!);
    const [a, b] = splitSession(merged, rec('140000').name);
    expect(a.files).toHaveLength(2);
    expect(b.files).toHaveLength(2);
    expect(b.id).toBe('2026-12-11_14-00');
  });

  it('refuses to split at the first file, which would leave an empty session', () => {
    const [, morning] = twoSessions();
    expect(() => splitSession(morning!, rec('090000').name)).toThrow(/first file/);
  });

  it('excludes a file and keeps the session start at its first remaining file', () => {
    const [, morning] = twoSessions();
    const s = excludeFile(morning!, rec('090000').name);
    expect(s.files.map((f) => f.name)).toEqual([rec('093000').name]);
    expect(s.startedAtMs).toBe(local(2026, 12, 11, 9, 30));
  });
});

describe('overlappingFiles', () => {
  const names = (files: RecordingFile[]) => overlappingFiles(groupSessions(files, 10)[0]!);

  it('names the files that hold the same time, such as a mono and a stereo file of one recording', () => {
    const stereo = (hhmmss: string) => ({ ...rec(hhmmss), name: `audio_261211_${hhmmss}_32bit_orig_stereo.wav` });
    expect(names([rec('090000'), stereo('090000'), rec('093001', 60)]).sort()).toEqual([rec('090000').name, stereo('090000').name].sort());
  });

  it('finds a file inside a longer one, although a shorter file lies between them', () => {
    expect(names([rec('090000'), rec('090100', 60), rec('090205', 60)])).toEqual([rec('090000').name, rec('090100').name, rec('090205').name]);
  });

  it('accepts files that follow each other, also when their times touch by a few seconds', () => {
    expect(names([rec('090000'), rec('093000'), rec('095957')])).toEqual([]);
    expect(names([rec('090000'), rec('092950')])).toHaveLength(2);
  });
});
