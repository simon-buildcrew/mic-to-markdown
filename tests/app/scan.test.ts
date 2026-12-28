import { describe, expect, it } from 'vitest';
import { scanMic, type ScanDir } from '../../src/app/scan';
import { fakeMic } from '../fixtures/fakeMic';
import { buildWav, type WavSpec } from '../fixtures/wav';

const wav = (name: string, spec: WavSpec = {}) => new File([buildWav({ sampleRate: 10, frames: 100, ...spec })], name, { lastModified: 5000 });

describe('scanMic', () => {
  it('finds recordings in the folder and its subfolders, with size, time and length', async () => {
    const top = wav('a_orig.wav');
    const { recordings, unreadable } = await scanMic(fakeMic({ 'a_orig.wav': top, REC: { DAY1: { 'b.WAV': wav('b.WAV', { frames: 50 }) } } }));
    expect(recordings.map((r) => [r.name, r.durationSec])).toEqual([['a_orig.wav', 10], ['b.WAV', 5]]);
    expect(recordings[0]).toMatchObject({ file: top, sizeBytes: top.size, lastModifiedMs: 5000 });
    expect(unreadable).toEqual([]);
  });

  // macOS writes `._name` files beside the real ones on drives without its file system.
  it('leaves out processed copies, hidden files and folders, and other file types', async () => {
    const mic = fakeMic({
      'a_processed.wav': wav('a_processed.wav'),
      '._a_orig.wav': wav('._a_orig.wav'),
      '.Trashes': { 'old.wav': wav('old.wav') },
      'notes.txt': new File(['x'], 'notes.txt'),
    });
    expect(await scanMic(mic)).toEqual({ recordings: [], unreadable: [] });
  });

  it('reads a header longer than the first 64 KB', async () => {
    const mic = fakeMic({ 'long.wav': wav('long.wav', { extraChunks: [{ id: 'LIST', body: new Uint8Array(100_000) }] }) });
    expect((await scanMic(mic)).recordings.map((r) => r.durationSec)).toEqual([10]);
  });

  it('reports a file it cannot use and still lists the others', async () => {
    const mic = fakeMic({
      'broken.wav': new File(['not audio'], 'broken.wav'),
      'empty.wav': wav('empty.wav', { frames: 0 }),
      'good.wav': wav('good.wav'),
      SUB: { 'good.wav': wav('good.wav') },
    });
    const { recordings, unreadable } = await scanMic(mic);
    expect(recordings.map((r) => r.name)).toEqual(['good.wav']);
    expect(unreadable).toEqual([
      { name: 'broken.wav', reason: expect.stringContaining('not a RIFF/WAVE file') },
      { name: 'empty.wav', reason: expect.stringContaining('no audio') },
      { name: 'SUB/good.wav', reason: expect.stringContaining('same name') },
    ]);
  });

  it('reports a subfolder it cannot list and goes on with the rest', async () => {
    const locked: ScanDir = {
      kind: 'directory',
      async *entries() {
        throw new DOMException('not allowed here', 'NotAllowedError');
      },
    };
    const good = fakeMic({ 'a.wav': wav('a.wav'), 'z.wav': wav('z.wav') });
    const mic: ScanDir = {
      kind: 'directory',
      async *entries() {
        const files = [];
        for await (const e of good.entries()) files.push(e);
        yield files[0]!;
        yield ['LOCKED', locked] as const;
        yield files[1]!;
      },
    };
    const { recordings, unreadable } = await scanMic(mic);
    expect(recordings.map((r) => r.name)).toEqual(['a.wav', 'z.wav']);
    expect(unreadable).toEqual([{ name: 'LOCKED/', reason: 'not allowed here' }]);
  });

  it('says that the mic is unreachable when a file can no longer be opened', async () => {
    const mic: ScanDir = {
      kind: 'directory',
      async *entries() {
        yield ['a.wav', { kind: 'file', getFile: async () => Promise.reject(new DOMException('raw browser text', 'NotFoundError')) }] as const;
      },
    };
    expect((await scanMic(mic)).unreadable).toEqual([{ name: 'a.wav', reason: expect.stringMatching(/microphone or its folder is no longer reachable.*Reconnect/) }]);
  });
});
