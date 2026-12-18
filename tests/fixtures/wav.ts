// Builds WAV files in memory for tests, so no binary fixtures are needed.

export interface WavSpec {
  /** 1 = integer PCM, 3 = IEEE float. */
  audioFormat?: 1 | 3;
  /** Write the fmt chunk as WAVE_FORMAT_EXTENSIBLE (0xFFFE) with `audioFormat` as its sub-format. */
  extensible?: boolean;
  sampleRate?: number;
  numChannels?: number;
  bitsPerSample?: number;
  /** Audio frames to write; a frame holds one sample per channel. */
  frames?: number;
  /** Chunks written between `fmt ` and `data`, such as `LIST` or `bext`. */
  extraChunks?: { id: string; body: Uint8Array }[];
  /** Value written into the data chunk's size field instead of the real size. */
  dataSizeField?: number;
  /** Fills sample bytes; defaults to the byte's index modulo 251, so every position is distinguishable. */
  fill?: (byteIndex: number) => number;
}

const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

// GUID tail shared by the KSDATAFORMAT_SUBTYPE_PCM and _IEEE_FLOAT sub-formats.
const SUBFORMAT_TAIL = [0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71];

export function buildWav(spec: WavSpec = {}): Uint8Array<ArrayBuffer> {
  const audioFormat = spec.audioFormat ?? 3;
  const sampleRate = spec.sampleRate ?? 48000;
  const numChannels = spec.numChannels ?? 1;
  const bitsPerSample = spec.bitsPerSample ?? 32;
  const frames = spec.frames ?? sampleRate;
  const blockAlign = numChannels * (bitsPerSample / 8);
  const dataBytes = frames * blockAlign;
  const fill = spec.fill ?? ((i: number) => i % 251);

  const fmt = new DataView(new ArrayBuffer(spec.extensible ? 40 : 16));
  fmt.setUint16(0, spec.extensible ? 0xfffe : audioFormat, true);
  fmt.setUint16(2, numChannels, true);
  fmt.setUint32(4, sampleRate, true);
  fmt.setUint32(8, sampleRate * blockAlign, true);
  fmt.setUint16(12, blockAlign, true);
  fmt.setUint16(14, bitsPerSample, true);
  if (spec.extensible) {
    fmt.setUint16(16, 22, true);
    fmt.setUint16(18, bitsPerSample, true);
    fmt.setUint32(20, 0, true);
    fmt.setUint16(24, audioFormat, true);
    SUBFORMAT_TAIL.forEach((b, i) => fmt.setUint8(26 + i, b));
  }

  const chunks: Uint8Array[] = [];
  const pushChunk = (id: string, body: Uint8Array, sizeField = body.length) => {
    const head = new DataView(new ArrayBuffer(8));
    ascii(id).forEach((b, i) => head.setUint8(i, b));
    head.setUint32(4, sizeField, true);
    chunks.push(new Uint8Array(head.buffer), body);
    if (body.length % 2 === 1) chunks.push(new Uint8Array(1));
  };
  pushChunk('fmt ', new Uint8Array(fmt.buffer));
  for (const c of spec.extraChunks ?? []) pushChunk(c.id, c.body);
  const data = new Uint8Array(dataBytes);
  for (let i = 0; i < dataBytes; i++) data[i] = fill(i);
  pushChunk('data', data, spec.dataSizeField ?? dataBytes);

  const bodyLength = 4 + chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(8 + bodyLength);
  const view = new DataView(out.buffer);
  out.set(ascii('RIFF'), 0);
  view.setUint32(4, bodyLength, true);
  out.set(ascii('WAVE'), 8);
  let pos = 12;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

/** The offset of the data chunk's first audio byte in a file from `buildWav`. */
export function dataOffsetOf(spec: WavSpec = {}): number {
  const fmtBytes = spec.extensible ? 40 : 16;
  const extra = (spec.extraChunks ?? []).reduce((n, c) => n + 8 + c.body.length + (c.body.length % 2), 0);
  return 12 + 8 + fmtBytes + extra + 8;
}
