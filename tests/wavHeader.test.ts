import { describe, expect, it } from 'vitest';
import { buildWavHeader, chunkBlob, parseWavHeader, planChunks, type Segment } from '../src/core/wavHeader';
import { buildWav, dataOffsetOf } from './fixtures/wav';

const buf = (u: Uint8Array) => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;

describe('parseWavHeader', () => {
  it('reads a 32-bit float mono header as the mic writes it', () => {
    const wav = buildWav({ audioFormat: 3, sampleRate: 48000, numChannels: 1, bitsPerSample: 32, frames: 96000 });
    expect(parseWavHeader(buf(wav), wav.length)).toEqual({
      audioFormat: 3,
      sampleRate: 48000,
      numChannels: 1,
      bitsPerSample: 32,
      blockAlign: 4,
      dataOffset: 44,
      dataSize: 384000,
      durationSec: 2,
    });
  });

  it('skips LIST and an odd-sized bext chunk, including its pad byte, before data', () => {
    const spec = {
      audioFormat: 1 as const,
      bitsPerSample: 16,
      numChannels: 2,
      sampleRate: 44100,
      frames: 44100,
      extraChunks: [
        { id: 'LIST', body: new Uint8Array(26) },
        { id: 'bext', body: new Uint8Array(603) },
      ],
    };
    const wav = buildWav(spec);
    const h = parseWavHeader(buf(wav), wav.length);
    // The odd bext body is followed by one pad byte; without skipping it the parser lands one byte early.
    expect(dataOffsetOf(spec) % 2).toBe(0);
    expect(h.dataOffset).toBe(dataOffsetOf(spec));
    expect(h).toMatchObject({ audioFormat: 1, numChannels: 2, bitsPerSample: 16, blockAlign: 4, durationSec: 1 });
  });

  it('reports WAVE_FORMAT_EXTENSIBLE with a float sub-format as format 3', () => {
    const wav = buildWav({ extensible: true, audioFormat: 3, frames: 480 });
    expect(parseWavHeader(buf(wav), wav.length).audioFormat).toBe(3);
  });

  it.each([
    ['zero', 0],
    ['0xFFFFFFFF', 0xffffffff],
    ['larger than the file', 10_000_000],
  ])('derives the data size from the file size when the size field is %s', (_label, field) => {
    const wav = buildWav({ frames: 1000, dataSizeField: field });
    // A file cut off mid-frame: two stray bytes after the last whole frame.
    const truncated = wav.length + 2;
    const h = parseWavHeader(buf(wav), truncated);
    expect(h.dataSize).toBe(4000);
    expect(h.durationSec).toBeCloseTo(1000 / 48000, 12);
  });

  it('names the file and the reason when the bytes are not RIFF/WAVE', () => {
    const bytes = new TextEncoder().encode('ID3 this is an mp3 file, not a wav file');
    expect(() => parseWavHeader(buf(bytes), bytes.length, 'audio_x_orig.wav')).toThrow(/audio_x_orig\.wav.*RIFF/);
  });

  it('throws when the data chunk comes before any fmt chunk', () => {
    const wav = buildWav({ frames: 10 });
    // Rename 'fmt ' to 'junk' so the parser meets data without a format.
    wav.set(new TextEncoder().encode('junk'), 12);
    expect(() => parseWavHeader(buf(wav), wav.length, 'f.wav')).toThrow(/f\.wav.*fmt/);
  });
});

describe('buildWavHeader', () => {
  it('produces a 44-byte header that parses back to its input', () => {
    const format = { audioFormat: 3, sampleRate: 48000, numChannels: 1, bitsPerSample: 32, blockAlign: 4 } as const;
    const header = buildWavHeader(format, 4_000_000);
    expect(header.length).toBe(44);
    expect(parseWavHeader(buf(header), 44 + 4_000_000)).toEqual({
      ...format,
      dataOffset: 44,
      dataSize: 4_000_000,
      durationSec: 4_000_000 / 4 / 48000,
    });
  });
});

const FLOAT48K = { audioFormat: 3, sampleRate: 48000, numChannels: 1, bitsPerSample: 32, blockAlign: 4 } as const;

describe('planChunks', () => {
  it('cuts one 30-minute file into 840 s chunks that overlap by 8 s', () => {
    const seg: Segment = { name: 'a.wav', format: FLOAT48K, dataOffset: 56, dataSize: 1800 * 48000 * 4, wallStartSec: 0 };
    const chunks = planChunks([seg], 840, 8);
    expect(chunks.map((c) => [c.startSec, c.durationSec])).toEqual([
      [0, 840],
      [832, 840],
      [1664, 136],
    ]);
    expect(chunks[1]!.ranges).toEqual([
      { name: 'a.wav', startByte: 56 + 832 * 192000, endByte: 56 + 1672 * 192000, chunkOffsetSec: 0, wallStartSec: 832 },
    ]);
  });

  it('lets a chunk span a file boundary and maps each range to wall-clock time', () => {
    const bytesPerSec = 192000;
    const segs: Segment[] = [
      { name: 'a.wav', format: FLOAT48K, dataOffset: 44, dataSize: 600 * bytesPerSec, wallStartSec: 0 },
      // Starts 5 s after a.wav ends: a gap the session grouper allows.
      { name: 'b.wav', format: FLOAT48K, dataOffset: 44, dataSize: 600 * bytesPerSec, wallStartSec: 605 },
    ];
    const [first, second] = planChunks(segs, 840, 8);
    expect(first!.ranges).toEqual([
      { name: 'a.wav', startByte: 44, endByte: 44 + 600 * bytesPerSec, chunkOffsetSec: 0, wallStartSec: 0 },
      { name: 'b.wav', startByte: 44, endByte: 44 + 240 * bytesPerSec, chunkOffsetSec: 600, wallStartSec: 605 },
    ]);
    expect(second!.ranges).toEqual([
      { name: 'b.wav', startByte: 44 + 232 * bytesPerSec, endByte: 44 + 600 * bytesPerSec, chunkOffsetSec: 0, wallStartSec: 837 },
    ]);
  });

  it('starts a new run of chunks where the format changes', () => {
    const pcm16 = { audioFormat: 1, sampleRate: 48000, numChannels: 1, bitsPerSample: 16, blockAlign: 2 } as const;
    const segs: Segment[] = [
      { name: 'a.wav', format: FLOAT48K, dataOffset: 44, dataSize: 100 * 192000, wallStartSec: 0 },
      { name: 'b.wav', format: pcm16, dataOffset: 44, dataSize: 100 * 96000, wallStartSec: 100 },
    ];
    const chunks = planChunks(segs, 840, 8);
    expect(chunks.map((c) => [c.runIndex, c.ranges.map((r) => r.name)])).toEqual([
      [0, ['a.wav']],
      [1, ['b.wav']],
    ]);
    expect(chunks[1]!.format).toEqual(pcm16);
  });
});

describe('chunkBlob', () => {
  it('joins a fresh header and the byte ranges of every file the chunk touches', async () => {
    const a = buildWav({ sampleRate: 100, frames: 300, fill: () => 1 });
    const b = buildWav({ sampleRate: 100, frames: 300, fill: () => 2 });
    const fmt = { ...FLOAT48K, sampleRate: 100 };
    const segs: Segment[] = [
      { name: 'a.wav', format: fmt, dataOffset: 44, dataSize: 1200, wallStartSec: 0 },
      { name: 'b.wav', format: fmt, dataOffset: 44, dataSize: 1200, wallStartSec: 3 },
    ];
    const [chunk] = planChunks(segs, 60, 8);
    const blob = chunkBlob(new Map([['a.wav', new Blob([a])], ['b.wav', new Blob([b])]]), chunk!);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    expect(bytes.length).toBe(44 + 2400);
    expect(parseWavHeader(buf(bytes), bytes.length)).toMatchObject({ dataSize: 2400, sampleRate: 100, durationSec: 6 });
    expect(bytes.slice(44, 44 + 1200).every((x) => x === 1)).toBe(true);
    expect(bytes.slice(44 + 1200).every((x) => x === 2)).toBe(true);
  });
});
