// The shape of transcribe-state.json, as spec section 8 defines it in transcribe-state.schema.json.

export type FileStatus = 'pending' | 'transcribed' | 'skipped' | 'error';

export interface Settings {
  chunkDurationSec: number;
  chunkOverlapSec: number;
  sessionGapSec: number;
  minFreeHours: number;
  estimatedBytesPerHour?: number;
  postProcessingEnabled: boolean;
  postProcessingModel?: string;
  glossary: string[];
}

export interface FileRecord {
  sizeBytes: number;
  lastModifiedMs: number;
  startedAt?: string;
  durationSec: number;
  status: FileStatus;
  sessionId?: string | null;
  transcribedAt?: string | null;
  outputFile?: string | null;
  model?: string | null;
  postProcessed?: boolean;
  errorMessage?: string | null;
}

export interface SessionRecord {
  startedAt: string;
  sourceFiles: string[];
  outputFile: string;
  transcribedAt: string;
}

export interface State {
  schemaVersion: 1;
  updatedAt: string;
  device?: { name?: string; totalCapacityBytes?: number; filePattern?: string };
  settings: Settings;
  /** Keyed by file name in the mic's recording folder. */
  files: Record<string, FileRecord>;
  /** Keyed by session id. */
  sessions: Record<string, SessionRecord>;
}

export const DEFAULT_BYTES_PER_HOUR = 691_200_000;
