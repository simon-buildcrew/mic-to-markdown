// Reads WAV headers and plans the byte ranges that become the chunks sent for transcription.
//
// A WAV file is a RIFF container: a 12-byte "RIFF....WAVE" preamble, then chunks of a 4-byte id, a 4-byte
// little-endian size and a body padded to an even length. `fmt ` describes the audio, `data` holds it, and
// recorders may put others (`LIST`, `bext`, `JUNK`) in between.

export interface WavFormat {
  /** 1 = integer PCM, 3 = IEEE float. WAVE_FORMAT_EXTENSIBLE files report their sub-format here. */
  audioFormat: number;
  sampleRate: number;
  numChannels: number;
  bitsPerSample: number;
  /** Bytes per frame, one sample for every channel. Every cut must fall on a multiple of this. */
  blockAlign: number;
}

export interface WavHeader extends WavFormat {
  dataOffset: number;
  dataSize: number;
  durationSec: number;
}

/** One recording file's audio, as a session places it. */
export interface Segment {
  name: string;
  format: WavFormat;
  dataOffset: number;
  dataSize: number;
  /** When the file starts, in seconds after the session's first file starts. */
  wallStartSec: number;
}

/** The part of one file that a chunk takes. */
export interface ChunkRange {
  name: string;
  startByte: number;
  endByte: number;
  /** Where this range begins inside the chunk's audio. */
  chunkOffsetSec: number;
  /** Where this range begins in wall-clock time, in seconds after the session starts. */
  wallStartSec: number;
}

export interface Chunk {
  /** Chunks of one run share a format; a format change inside a session starts the next run. */
  runIndex: number;
  format: WavFormat;
  /** Start within the run's audio, in seconds. */
  startSec: number;
  durationSec: number;
  ranges: ChunkRange[];
}

const WAVE_FORMAT_EXTENSIBLE = 0xfffe;
const MAX_UINT32 = 0xffffffff;

export function parseWavHeader(bytes: ArrayBuffer, fileSize: number, name = 'file'): WavHeader {
  const view = new DataView(bytes);
  const id = (at: number) => String.fromCharCode(...new Uint8Array(bytes, at, 4));
  if (bytes.byteLength < 12 || id(0) !== 'RIFF' || id(8) !== 'WAVE') {
    throw new Error(`${name}: not a RIFF/WAVE file`);
  }

  let format: WavFormat | undefined;
  let pos = 12;
  while (pos + 8 <= bytes.byteLength) {
    const chunkId = id(pos);
    const size = view.getUint32(pos + 4, true);
    const body = pos + 8;
    if (chunkId === 'fmt ') {
      if (body + 16 > bytes.byteLength) throw new Error(`${name}: fmt chunk cut off`);
      let audioFormat = view.getUint16(body, true);
      if (audioFormat === WAVE_FORMAT_EXTENSIBLE && size >= 26) audioFormat = view.getUint16(body + 24, true);
      format = {
        audioFormat,
        numChannels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        blockAlign: view.getUint16(body + 12, true),
        bitsPerSample: view.getUint16(body + 14, true),
      };
    } else if (chunkId === 'data') {
      if (!format) throw new Error(`${name}: data chunk before any fmt chunk`);
      if (format.blockAlign === 0 || format.sampleRate === 0) throw new Error(`${name}: fmt chunk has zero sizes`);
      const available = fileSize - body;
      // A recorder that loses power never writes the final size, leaving 0 or 0xFFFFFFFF.
      const declared = size === 0 || size === MAX_UINT32 || size > available ? available : size;
      const dataSize = declared - (declared % format.blockAlign);
      return {
        ...format,
        dataOffset: body,
        dataSize,
        durationSec: dataSize / format.blockAlign / format.sampleRate,
      };
    }
    pos = body + size + (size % 2);
  }
  throw new Error(`${name}: no data chunk in the first ${bytes.byteLength} bytes`);
}

export function buildWavHeader(format: WavFormat, dataBytes: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(44);
  const view = new DataView(out.buffer);
  const put = (at: number, s: string) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  put(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  put(8, 'WAVE');
  put(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, format.audioFormat, true);
  view.setUint16(22, format.numChannels, true);
  view.setUint32(24, format.sampleRate, true);
  view.setUint32(28, format.sampleRate * format.blockAlign, true);
  view.setUint16(32, format.blockAlign, true);
  view.setUint16(34, format.bitsPerSample, true);
  put(36, 'data');
  view.setUint32(40, dataBytes, true);
  return out;
}

const sameFormat = (a: WavFormat, b: WavFormat) =>
  a.audioFormat === b.audioFormat &&
  a.sampleRate === b.sampleRate &&
  a.numChannels === b.numChannels &&
  a.bitsPerSample === b.bitsPerSample &&
  a.blockAlign === b.blockAlign;

/**
 * Cuts a session into chunks of at most `chunkSec`, each starting `overlapSec` before the previous one ends.
 * The session's files are treated as one stream per run of equal format, so chunks cross file boundaries.
 * Positions are counted in frames, which keeps every cut on a frame boundary.
 */
export function planChunks(segments: Segment[], chunkSec: number, overlapSec: number): Chunk[] {
  const runs: Segment[][] = [];
  for (const seg of segments) {
    const run = runs[runs.length - 1];
    if (run && sameFormat(run[0]!.format, seg.format)) run.push(seg);
    else runs.push([seg]);
  }

  const chunks: Chunk[] = [];
  runs.forEach((run, runIndex) => {
    const format = run[0]!.format;
    const fps = format.sampleRate;
    const chunkFrames = Math.round(chunkSec * fps);
    const strideFrames = chunkFrames - Math.round(overlapSec * fps);
    if (strideFrames <= 0) throw new Error('overlap must be shorter than the chunk');
    const segFrames = run.map((s) => s.dataSize / format.blockAlign);
    const totalFrames = segFrames.reduce((a, b) => a + b, 0);

    for (let start = 0; ; start += strideFrames) {
      const end = Math.min(start + chunkFrames, totalFrames);
      const ranges: ChunkRange[] = [];
      let segStart = 0;
      run.forEach((seg, i) => {
        const segEnd = segStart + segFrames[i]!;
        const from = Math.max(start, segStart);
        const to = Math.min(end, segEnd);
        if (from < to) {
          ranges.push({
            name: seg.name,
            startByte: seg.dataOffset + (from - segStart) * format.blockAlign,
            endByte: seg.dataOffset + (to - segStart) * format.blockAlign,
            chunkOffsetSec: (from - start) / fps,
            wallStartSec: seg.wallStartSec + (from - segStart) / fps,
          });
        }
        segStart = segEnd;
      });
      if (ranges.length > 0) {
        chunks.push({ runIndex, format, startSec: start / fps, durationSec: (end - start) / fps, ranges });
      }
      if (end >= totalFrames) break;
    }
  });
  return chunks;
}

/**
 * The stretch of a chunk from `fromSec` to `toSec`, both seconds into the chunk, as a chunk of its own: a piece
 * that can be sent on its own request. Both ends are rounded to whole frames, so `startSec` and the word times
 * of the piece's transcript are on the frame grid.
 */
export function subChunk(chunk: Chunk, fromSec: number, toSec: number): Chunk {
  const { sampleRate: fps, blockAlign } = chunk.format;
  const total = Math.round(chunk.durationSec * fps);
  const from = Math.min(Math.max(Math.round(fromSec * fps), 0), total);
  const to = Math.min(Math.max(Math.round(toSec * fps), from), total);
  const ranges: ChunkRange[] = [];
  for (const r of chunk.ranges) {
    const rFrom = Math.round(r.chunkOffsetSec * fps);
    const rTo = rFrom + (r.endByte - r.startByte) / blockAlign;
    const a = Math.max(from, rFrom);
    const b = Math.min(to, rTo);
    if (a >= b) continue;
    ranges.push({
      name: r.name,
      startByte: r.startByte + (a - rFrom) * blockAlign,
      endByte: r.startByte + (b - rFrom) * blockAlign,
      chunkOffsetSec: (a - from) / fps,
      wallStartSec: r.wallStartSec + (a - rFrom) / fps,
    });
  }
  return { runIndex: chunk.runIndex, format: chunk.format, startSec: chunk.startSec + from / fps, durationSec: (to - from) / fps, ranges };
}

/** The chunk as a WAV `Blob`: a fresh 44-byte header plus lazy slices of the source files. */
export function chunkBlob(files: Map<string, Blob>, chunk: Chunk): Blob {
  const parts = chunk.ranges.map((r) => {
    const file = files.get(r.name);
    if (!file) throw new Error(`chunk needs ${r.name}, which was not given`);
    return file.slice(r.startByte, r.endByte);
  });
  const dataBytes = chunk.ranges.reduce((n, r) => n + r.endByte - r.startByte, 0);
  return new Blob([buildWavHeader(chunk.format, dataBytes), ...parts], { type: 'audio/wav' });
}
