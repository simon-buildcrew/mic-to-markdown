// The app's state and actions, without any DOM. The screen draws it again after every `change` event.

import { recordingStatus } from '../core/cleanup';
import type { DirHandle } from '../core/fs';
import { TRANSCRIBE_MODEL, type FetchFn, type Retry } from '../core/geminiClient';
import { transcriptFileName } from '../core/markdown';
import { geminiTranscriber, transcribeSession, transcriptExists, workspaceWriter, type PipelineDeps, type Progress } from '../core/pipeline';
import { groupSessions, type Session } from '../core/sessionGrouper';
import { reconcileFromTranscripts, type StateStore } from '../core/stateStore';
import { DEFAULT_LINK_POLICY } from '../core/transcript';
import type { Settings, State } from '../core/types';
import { scanMic, type MicScan, type ScanDir } from './scan';

export const SETTINGS: Settings = {
  chunkDurationSec: 840,
  chunkOverlapSec: 60,
  sessionGapSec: 10,
  minFreeHours: 24,
  postProcessingEnabled: false,
  glossary: [],
};

export type MicDir = ScanDir & DirHandle;

export interface AppDeps {
  encode: PipelineDeps['encode'];
  fetch: FetchFn;
  apiKey(): string;
  isOnline(): boolean;
  now(): Date;
  openStore(mic: MicDir): StateStore;
  /** Replaces the client's wait between attempts, for tests. */
  sleep?: (ms: number) => Promise<void>;
}

/** `notes`: transcribed, but the transcript says that stretches are missing. */
export type SessionStatus = 'pending' | 'transcribed' | 'notes';

export interface SessionView {
  session: Session;
  status: SessionStatus;
  /** The transcript that covers the session's first file. */
  outputFile?: string;
}

export interface Job {
  /** `exists`: a transcript of this session is already in the target folder; nothing was sent. */
  state: 'queued' | 'running' | 'done' | 'failed' | 'exists' | 'cancelled';
  progress?: Progress;
  retry?: Retry;
  error?: string;
  fileName?: string;
  /** A finished transcript that could not be written to the target folder. */
  unsaved?: { fileName: string; text: string };
}

interface Task {
  session: Session;
  overwrite: boolean;
  recordings: MicScan['recordings'];
  mic: MicDir;
  workspace: DirHandle;
  controller: AbortController;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class AppModel extends EventTarget {
  mic?: MicDir;
  workspace?: DirHandle;
  sessions: SessionView[] = [];
  unreadable: MicScan['unreadable'] = [];
  scanning = false;
  /** Whether the current mic folder has been read. */
  scanned = false;
  scanError?: string;
  /** By session id. */
  readonly jobs = new Map<string, Job>();

  private recordings: MicScan['recordings'] = [];
  private store?: StateStore;
  private scanAgain = false;
  private queue: Task[] = [];
  private running?: Task;

  constructor(private readonly deps: AppDeps) {
    super();
  }

  get busy(): boolean {
    return this.running !== undefined;
  }

  setMic(mic: MicDir) {
    this.mic = mic;
    this.store = this.deps.openStore(mic);
    this.scanned = false;
    this.sessions = [];
    this.changed();
  }

  setWorkspace(dir: DirHandle) {
    this.workspace = dir;
    this.changed();
  }

  /** Reads the mic folder. A call during a scan makes that scan start over, so it ends with the folders now chosen. */
  async scan(): Promise<void> {
    if (!this.mic) return;
    this.scanAgain = true;
    if (this.scanning) return;
    this.scanning = true;
    this.changed();
    while (this.scanAgain) {
      this.scanAgain = false;
      this.scanError = undefined;
      try {
        const { recordings, unreadable } = await scanMic(this.mic);
        if (this.scanAgain) continue;
        this.recordings = recordings;
        this.unreadable = unreadable;
        await this.readStatuses();
        this.scanned = true;
      } catch (e) {
        this.scanError = message(e);
      }
    }
    this.scanning = false;
    this.changed();
  }

  private async readStatuses() {
    const empty: State = { schemaVersion: 1, updatedAt: this.deps.now().toISOString(), settings: SETTINGS, files: {}, sessions: {} };
    let state = (await this.store!.read()) ?? empty;
    if (this.workspace) state = await reconcileFromTranscripts(this.workspace, state, Object.fromEntries(this.recordings.map((r) => [r.name, r])));
    this.sessions = groupSessions(this.recordings, SETTINGS.sessionGapSec).map((session) => {
      const statuses = session.files.map((f) => recordingStatus(f, state.files[f.name]));
      const done = statuses.every((s) => s === 'transcribed' || s === 'incomplete');
      return {
        session,
        status: !done ? 'pending' : statuses.includes('incomplete') ? 'notes' : 'transcribed',
        outputFile: done ? (state.files[session.files[0]!.name]?.outputFile ?? undefined) : undefined,
      };
    });
  }

  async transcribe(id: string, opts: { overwrite?: boolean } = {}): Promise<void> {
    const session = this.sessions.find((s) => s.session.id === id)?.session;
    const current = this.jobs.get(id)?.state;
    if (!session || !this.mic || current === 'queued' || current === 'running') return;
    if (!this.workspace) return this.setJob(id, { state: 'failed', error: 'Choose the folder for the transcripts first.' });
    if (!this.deps.apiKey()) return this.setJob(id, { state: 'failed', error: 'Enter your Gemini API key first.' });
    const { workspace } = this;
    // Set before the first await, so a second click does not queue the session twice.
    this.setJob(id, { state: 'queued' });
    try {
      if (!opts.overwrite && (await transcriptExists(workspace, transcriptFileName(id)))) return this.setJob(id, { state: 'exists', fileName: transcriptFileName(id) });
    } catch (e) {
      return this.setJob(id, { state: 'failed', error: message(e) });
    }
    if (this.jobs.get(id)?.state !== 'queued') return;
    this.queue.push({ session, overwrite: !!opts.overwrite, recordings: this.recordings, mic: this.mic, workspace, controller: new AbortController() });
    if (!this.running) void this.runQueue();
  }

  /** Whether a session's job can still be cancelled: not once its transcript is being written. */
  canCancel(id: string): boolean {
    const job = this.jobs.get(id);
    return job?.state === 'queued' || (job?.state === 'running' && job.progress?.step !== 'writing');
  }

  cancel(id: string): void {
    if (!this.canCancel(id)) return;
    if (this.running?.session.id === id) return this.running.controller.abort();
    this.queue = this.queue.filter((t) => t.session.id !== id);
    this.setJob(id, { state: 'cancelled' });
  }

  private async runQueue() {
    while ((this.running = this.queue.shift())) {
      await this.run(this.running);
    }
    this.changed();
  }

  private async run(task: Task) {
    const { session, workspace, recordings, controller } = task;
    const { id } = session;
    const { signal } = controller;
    if (!this.deps.isOnline()) return this.setJob(id, { state: 'failed', error: 'You are offline. Transcribing needs the internet.' });
    this.setJob(id, { state: 'running' });
    let unsaved: Job['unsaved'];
    try {
      const write = workspaceWriter(workspace, { overwrite: task.overwrite });
      const { fileName } = await transcribeSession(
        {
          id,
          files: session.files.map((f) => {
            const r = recordings.find((x) => x.name === f.name)!;
            return { name: f.name, blob: r.file, header: r.header, startedAtMs: f.startedAtMs };
          }),
        },
        SETTINGS,
        {
          encode: this.deps.encode,
          transcribe: geminiTranscriber(
            { apiKey: this.deps.apiKey(), sleep: this.deps.sleep, onRetry: (retry) => this.setJob(id, { ...this.jobs.get(id)!, retry }) },
            this.deps.fetch,
          ),
          writeTranscript: async (name, text) => {
            unsaved = { fileName: name, text };
            await write(name, text);
            unsaved = undefined;
          },
          store: this.deps.openStore(task.mic),
          now: this.deps.now,
        },
        { policy: DEFAULT_LINK_POLICY, model: TRANSCRIBE_MODEL, signal, onProgress: (progress) => this.setJob(id, { state: 'running', progress }) },
      );
      this.setJob(id, { state: 'done', fileName });
      await this.readStatuses();
    } catch (e) {
      this.setJob(id, signal.aborted ? { state: 'cancelled' } : { state: 'failed', error: message(e), unsaved });
    }
    this.changed();
  }

  private setJob(id: string, job: Job) {
    this.jobs.set(id, job);
    this.changed();
  }

  private changed() {
    this.dispatchEvent(new Event('change'));
  }
}
