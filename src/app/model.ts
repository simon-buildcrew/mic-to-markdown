// The app's state and actions, without any DOM. The screen draws it again after every `change` event.

import { recordingStatus } from '../core/cleanup';
import { errorText } from '../core/errorText';
import { isGone, MIC_UNREACHABLE, type DirHandle } from '../core/fs';
import { TRANSCRIBE_MODEL, type FetchFn, type Retry } from '../core/geminiClient';
import { transcriptFileName } from '../core/markdown';
import {
  geminiTranscriber,
  isFinished,
  transcriptExists,
  type KeptParts,
  type PipelineDeps,
  type Progress,
} from '../core/pipeline';
import { groupSessions, type Session } from '../core/sessionGrouper';
import { recordTranscript, transcribeSession, TranscriptExistsError, workspaceWriter, type FinishedTranscript } from '../core/sessionTranscript';
import { readTranscripts, reconcileFromTranscripts, type StateStore } from '../core/stateStore';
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
  /** The request being repeated. `running`: its wait is over and it was sent. */
  retry?: Retry & { running: boolean };
  error?: string;
  fileName?: string;
}

/** A finished transcript that is not in the target folder. */
export interface Unsaved {
  transcript: FinishedTranscript;
  store: StateStore;
  /** Why saving it again failed. */
  error?: string;
  /** Saving it again found a file of this name in the target folder. */
  exists?: boolean;
  /** The user has it as a download, so nothing is lost with it. */
  downloaded?: boolean;
}

interface Task {
  session: Session;
  overwrite: boolean;
  recordings: MicScan['recordings'];
  store: StateStore;
  workspace: DirHandle;
  controller: AbortController;
}

type FileId = Pick<FinishedTranscript['files'][number], 'name' | 'sizeBytes' | 'lastModifiedMs'>;
const fileKey = (f: FileId) => JSON.stringify([f.name, f.sizeBytes, f.lastModifiedMs]);
const filesKey = (files: FileId[]) => files.map(fileKey).join();
/** The same for two sessions exactly when they hold the same files. A session id only names a minute. */
export const recordingsKey = (s: Session) => filesKey(s.files);
/** Finished parts fit another run only when it cuts and links the same recordings in the same way. */
export const partsKey = (recordings: string, settings: Settings) => recordings + JSON.stringify(settings);

const settled = (job: Job) => job.state !== 'queued' && job.state !== 'running';

export class AppModel extends EventTarget {
  mic?: MicDir;
  workspace?: DirHandle;
  sessions: SessionView[] = [];
  unreadable: MicScan['unreadable'] = [];
  scanning = false;
  /** Whether the current mic folder has been read. */
  scanned = false;
  scanError?: string;
  /** What could not be read or written of the sessions' statuses. The list then shows what is known without it. */
  statusErrors: string[] = [];
  /** By session id. */
  readonly jobs = new Map<string, Job>();
  /** By `recordingsKey`. Apart from the jobs, because these must outlive a rescan, another run and other folders. */
  readonly unsaved = new Map<string, Unsaved>();

  /** What the last scan found. */
  private recordings: MicScan['recordings'] = [];
  /** The recordings `sessions` was made from. Behind `recordings` while a scan reads the statuses. */
  private listed: MicScan['recordings'] = [];
  private store?: StateStore;
  private scanAgain = false;
  private queue: Task[] = [];
  private running?: Task;
  /** By `partsKey`. */
  private parts = new Map<string, KeptParts>();
  /** The running `saveAgain`; `done` never rejects. */
  private saving?: { sessionId: string; done: Promise<void> };
  /** Written transcripts whose status could not be recorded, since the last scan. */
  private recordErrors: string[] = [];
  /** Counts the reads of the statuses, so that only the latest one shows its result. */
  private statusReads = 0;

  constructor(private readonly deps: AppDeps) {
    super();
  }

  get busy(): boolean {
    return this.running !== undefined;
  }

  /** Whether closing the tab would end a job or lose a finished transcript. */
  get wouldLose(): boolean {
    return this.busy || [...this.unsaved.values()].some((u) => !u.downloaded);
  }

  /**
   * Whether `saveAgain` can run now. Not during another save or while a job writes its transcript, since each
   * rewrites the state; and not while the session itself is queued or running, which writes the same file.
   */
  canSave(key: string): boolean {
    const u = this.unsaved.get(key);
    const own = u && this.jobs.get(u.transcript.sessionId);
    const writing = !!this.running && this.jobs.get(this.running.session.id)?.progress?.step === 'writing';
    return !!u && !this.saving && !writing && (!own || settled(own));
  }

  /** Whether `saveAgain` is writing this session's transcript. */
  isSaving(id: string): boolean {
    return this.saving?.sessionId === id;
  }

  /** How many finished parts the next run of this session reuses. */
  keptParts(session: Session): number {
    return [...(this.parts.get(partsKey(recordingsKey(session), SETTINGS))?.values() ?? [])].filter(isFinished).length;
  }

  setMic(mic: MicDir) {
    this.mic = mic;
    this.store = this.deps.openStore(mic);
    this.scanned = false;
    this.sessions = [];
    this.recordings = [];
    this.unreadable = [];
    this.scanError = undefined;
    this.statusErrors = [];
    this.recordErrors = [];
    this.statusReads++;
    this.dropSettled();
    this.changed();
  }

  setWorkspace(dir: DirHandle) {
    this.workspace = dir;
    this.dropSettled();
    // What an earlier attempt to save found was about the other folder.
    for (const [key, u] of this.unsaved) this.unsaved.set(key, { ...u, error: undefined, exists: false });
    this.changed();
  }

  /** Forgets jobs that ended, because what they say or offer was about an earlier folder or listing. */
  private dropSettled(jobs = [...this.jobs]) {
    for (const [id, job] of jobs) if (settled(job) && this.jobs.get(id) === job) this.jobs.delete(id);
    for (const [key, u] of this.unsaved) if (u.downloaded) this.unsaved.delete(key);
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
      // A job that ends during the scan has news the user has not seen yet.
      const before = [...this.jobs];
      this.recordErrors = [];
      try {
        const { recordings, unreadable } = await scanMic(this.mic);
        if (this.scanAgain) continue;
        this.recordings = recordings;
        this.unreadable = unreadable;
        await this.readStatuses();
        if (this.scanAgain) continue;
        this.dropSettled(before);
        this.scanned = true;
      } catch (e) {
        this.scanError = isGone(e) ? MIC_UNREACHABLE : errorText(e);
      }
    }
    this.scanning = false;
    this.changed();
  }

  /** Lists the sessions with their statuses. It never fails: a status that cannot be read counts as `pending`. */
  private async readStatuses() {
    const read = ++this.statusReads;
    const { recordings, workspace } = this;
    const errors: string[] = [];
    const empty: State = { schemaVersion: 1, updatedAt: this.deps.now().toISOString(), settings: SETTINGS, files: {}, sessions: {} };
    let state = empty;
    try {
      state = (await this.store!.read()) ?? empty;
    } catch (e) {
      errors.push(`The record of finished transcripts could not be read: ${errorText(e)}`);
    }
    try {
      if (workspace) state = reconcileFromTranscripts(await readTranscripts(workspace), state, Object.fromEntries(recordings.map((r) => [r.name, r])));
    } catch (e) {
      errors.push(`The transcripts folder could not be read: ${errorText(e)}`);
    }
    if (read !== this.statusReads) return;
    this.statusErrors = [...errors, ...this.recordErrors];
    this.listed = recordings;
    this.sessions = groupSessions(recordings, SETTINGS.sessionGapSec).map((session) => {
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
    if (!session || !this.mic || current === 'queued' || current === 'running' || this.isSaving(id)) return;
    if (!this.workspace) return this.setJob(id, { state: 'failed', error: 'Choose the folder for the transcripts first.' });
    if (!this.deps.apiKey()) return this.setJob(id, { state: 'failed', error: 'Enter your Gemini API key first.' });
    const { listed: recordings, store } = this;
    let { workspace } = this;
    // Set before the first await, so a second click does not queue the session twice.
    this.setJob(id, { state: 'queued' });
    try {
      let exists = !opts.overwrite && (await transcriptExists(workspace, transcriptFileName(id)));
      // Another folder was chosen meanwhile, and the answer is about the old one.
      while (workspace !== this.workspace) exists = await transcriptExists((workspace = this.workspace), transcriptFileName(id));
      if (exists) return this.setJob(id, { state: 'exists', fileName: transcriptFileName(id) });
    } catch (e) {
      return this.setJob(id, { state: 'failed', error: errorText(e) });
    }
    if (this.jobs.get(id)?.state !== 'queued') return;
    this.queue.push({ session, overwrite: !!opts.overwrite, recordings, store: store!, workspace, controller: new AbortController() });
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
    const { session, workspace, store, recordings, controller } = task;
    const { id } = session;
    const { signal } = controller;
    if (!this.deps.isOnline()) return this.setJob(id, { state: 'failed', error: 'You are offline. Transcribing needs the internet.' });
    this.setJob(id, { state: 'running' });
    const key = recordingsKey(session);
    const kept: KeptParts = this.parts.get(partsKey(key, SETTINGS)) ?? new Map();
    this.parts.set(partsKey(key, SETTINGS), kept);
    const retry = (running: boolean) => (r: Retry) => this.setJob(id, { ...this.jobs.get(id)!, retry: { ...r, running } });
    let finished: FinishedTranscript | undefined;
    let written = false;
    let recordError: unknown;
    try {
      const write = workspaceWriter(workspace, { overwrite: task.overwrite });
      await transcribeSession(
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
          transcribe: geminiTranscriber({ apiKey: this.deps.apiKey(), sleep: this.deps.sleep, onRetry: retry(false), onRetryStart: retry(true) }, this.deps.fetch),
          writeTranscript: async (name, text) => {
            // Both saves read and rewrite the state, so they must not overlap.
            await this.saving?.done;
            await write(name, text);
            written = true;
          },
          store,
          now: this.deps.now,
        },
        {
          policy: DEFAULT_LINK_POLICY,
          model: TRANSCRIBE_MODEL,
          signal,
          kept,
          onProgress: (progress) => this.setJob(id, { state: 'running', progress }),
          onFinished: (t) => (finished = t),
        },
      );
    } catch (e) {
      if (!written) {
        if (finished) this.unsaved.set(key, { transcript: finished, store });
        return this.setJob(id, signal.aborted ? { state: 'cancelled' } : { state: 'failed', error: errorText(e) });
      }
      recordError = e;
    }
    this.setJob(id, { state: 'done', fileName: finished!.fileName });
    await this.afterWrite(finished!, recordError);
  }

  /**
   * Writes an unsaved transcript into the target folder and records its status, without a new request. A file of
   * its name there is replaced only with `overwrite`; without it, `exists` is set, and the screen asks.
   */
  async saveAgain(key: string, opts: { overwrite?: boolean } = {}): Promise<void> {
    const u = this.unsaved.get(key);
    if (!u || !this.workspace || !this.canSave(key)) return;
    const { sessionId } = u.transcript;
    // The failure it reports is what this repairs.
    this.jobs.delete(sessionId);
    const done = this.save(key, u, this.workspace, !!opts.overwrite);
    this.saving = { sessionId, done };
    this.changed();
    await done;
    this.saving = undefined;
    this.changed();
  }

  private async save(key: string, u: Unsaved, workspace: DirHandle, overwrite: boolean) {
    const { transcript, store } = u;
    try {
      await workspaceWriter(workspace, { overwrite })(transcript.fileName, transcript.text);
    } catch (e) {
      const exists = e instanceof TranscriptExistsError;
      // Another folder may have been chosen meanwhile; `exists` would then let its file be replaced unasked.
      if (workspace === this.workspace) this.unsaved.set(key, { ...(this.unsaved.get(key) ?? u), exists, error: exists ? undefined : errorText(e) });
      return;
    }
    const recordError = await recordTranscript(transcript, SETTINGS, store, this.deps.now()).then(() => undefined, (e: unknown) => e);
    await this.afterWrite(transcript, recordError);
  }

  /** The user has the transcript as a download, so closing the tab no longer loses it. */
  markDownloaded(key: string) {
    const u = this.unsaved.get(key);
    if (u) this.unsaved.set(key, { ...u, downloaded: true });
    this.changed();
  }

  /**
   * A transcript is written: drops what was kept in case it is not, and reads the statuses anew. An unsaved
   * transcript goes also when the written one covers all its files and more, as after a session gained a file.
   */
  private async afterWrite(written: FinishedTranscript, recordError: unknown) {
    const files = new Set(written.files.map(fileKey));
    for (const [key, u] of this.unsaved) if (u.transcript.files.every((f) => files.has(fileKey(f)))) this.unsaved.delete(key);
    this.parts.delete(partsKey(filesKey(written.files), SETTINGS));
    if (recordError !== undefined) this.recordErrors.push(`${written.fileName} was written, but its status could not be recorded: ${errorText(recordError)}`);
    await this.readStatuses();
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
