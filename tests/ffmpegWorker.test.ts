import { describe, expect, it } from 'vitest';
import { ffmpegArgs } from '../src/core/ffmpegWorker';

describe('ffmpegArgs', () => {
  it("is the spec's command, with the given input and output paths", () => {
    expect(ffmpegArgs('/in/chunk.wav', '/out.mp3')).toEqual([
      '-max_size', '4194304',
      '-i',
      '/in/chunk.wav',
      '-af',
      'highpass=f=80,dynaudnorm=f=150:g=15:p=0.9:m=10',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '64k',
      '/out.mp3',
    ]);
  });
});
