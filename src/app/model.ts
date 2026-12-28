// The app's state and actions, without any DOM. The screen draws it again after every `change` event.
//
// Everything is transcribed as a topic: a draft that becomes a file, or a finished topic that is transcribed again
// in part or as a whole. A recording is in one queued or running job at most.

import { recordingStatus } from '../core/cleanup';
import { errorText } from '../core/errorText';
import { isGone, MIC_UNREACHABLE, type DirHandle } from '../core/fs';
import { TRANSCRIBE_MODEL, type FetchFn, type Retry } from '../core/geminiClient';
import { nameFromTitle, NotExtendableError, renderTopic, topicFileName } from '../core/markdown';
import { fileKey, partsKey, recordingKey, type PartsStore } from '../core/partsStore';
import {
  geminiTranscriber,
  openTarget,
  recordTranscript,
  replacementFor,
  transcribeTopic,
  writeTranscript,
  type FinishedTranscript,
  type PipelineDeps,
  type Progress,
  type RecordingInput,
  type Target,
  type WhyNew,
  type WrittenTranscript,
} from '../core/pipeline';
import { groupSessions, spanOf, type Session } from '../core/sessionGrouper';
import { readTranscripts, reconcileFromTranscripts, type StateStore, type TranscriptFile } from '../core/stateStore';
import { DEFAULT_LINK_POLICY } from '../core/transcript';
import type { Settings, State } from '../core/types';
import { gapOf, type Gap } from './gaps';
import { scanMic, type MicScan, type ScanDir } from './scan';
import { assign, changed, discard, NO_CHANGES, remove, rename, undone, written, type Draft, type DraftRecording, type History, type ListedRecording } from './topics';
import type { TopicStore } from './topicStore';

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
  parts: PartsStore;
  topics: TopicStore;
  /** Replaces the client's wait between attempts, for tests. */
  sleep?: (ms: number) => Promise<void>;
}

/** A recording in the folder. Its `key` stands for exactly these files. */
export interface RecordingView extends ListedRecording {
  session: Session;
  /** The transcript that covers the recording. */
  outputFile?: string;
}

export type TopicView =
  | { kind: 'draft'; id: string; draft: Draft; /** Not in the folder; the topic cannot start with them. */ missing: DraftRecording[] }
  | {
      kind: 'transcript';
      /** Its file name. */
      id: string;
      title: string | null;
      /** Whether recordings can be added to it. */
      extendable: boolean;
      /** The keys of its recordings that are in the folder. */
      recordings: string[];
      /** Whether all its recordings are in the folder and have their words in this file, so that the whole topic can be transcribed again. */
      complete: boolean;
      gaps: Gap[];
    };

export interface Job {
  /** `exists`: a transcript already covers this; nothing was sent, and `question` waits for `confirm`. */
  state: 'queued' | 'running' | 'done' | 'failed' | 'exists' | 'cancelled';
  /** The keys of its recordings. */
  recordings: string[];
  progress?: Progress;
  /** The request being repeated. `running`: its wait is over and it was sent. */
  retry?: Retry & { running: boolean };
  error?: string;
  /** The transcript that was written, or the one the question is about. */
  fileName?: string;
  /** Where the words go when the user confirms, with the text that this discards. */
  question?: Target;
  /** For a question about a new file: why the words cannot go into `fileName`. */
  whyNew?: WhyNew;
}

/** In the first real recordings the longest break inside one topic was 57 minutes, and the next longer one 319. */
const DEFAULT_BREAK_MIN = 60;

/** A finished transcript that is not in the target folder. */
export interface Unsaved {
  transcript: FinishedTranscript;
  store: StateStore;
  /** The draft it was made from. */
  draft?: string;
  /** Why saving it again failed. */
  error?: string;
  /** The user has it as a download, so nothing is lost with it. */
  downloaded?: boolean;
}

interface Task {
  /** Of the job: the draft's id, or the file name of the transcript whose recordings are transcribed again. */
  id: string;
  recordings: string[];
  input: RecordingInput[];
  name: string;
  destination: Target;
  draft?: string;
  store: StateStore;
  workspace: DirHandle;
  controller: AbortController;
}

const isActive = (job: Job) => job.state === 'queued' || job.state === 'running';
const keysOf = (t: FinishedTranscript) => t.recordings.map((r) => recordingKey(r.files));
const overlap = (a: string[], b: string[]) => a.some((x) => b.includes(x));

export class AppModel extends EventTarget {
  mic?: MicDir;
  workspace?: DirHandle;
  unreadable: MicScan['unreadable'] = [];
  scanning = false;
  /** Whether the current mic folder has been read. */
  scanned = false;
  scanError?: string;
  /** Why the drafts are not read from the browser's storage or not stored there. */
  draftsError?: string;
  /** By the id of the topic: a draft's id or a transcript's file name. */
  readonly jobs = new Map<string, Job>();
  /** By the keys of the recordings. Apart from the jobs, because these must outlive a rescan, another run and other folders. */
  readonly unsaved = new Map<string, Unsaved>();
  /** Settles when the latest change to the drafts is stored, or could not be. */
  draftsStored: Promise<void> = Promise.resolve();
  /** A break of this many minutes ends a suggested group. */
  breakMin = DEFAULT_BREAK_MIN;

  private views: RecordingView[] = [];
  private transcripts: (TopicView & { kind: 'transcript'; sources: Set<string> })[] = [];
  /** All transcripts in the folder, as last read. */
  private transcriptFiles: TranscriptFile[] = [];
  private transcriptsError?: string;
  /** The record of this microphone as last read. */
  private lastState?: State;
  /** Errors about the statuses, without those of the transcripts folder. */
  private recordingErrors: string[] = [];
  private history: History = NO_CHANGES;
  private draftsRead?: Promise<void>;
  /** Stored drafts that could not be read must not be written over. */
  private draftsUnreadable = false;
  /** What the last scan found. */
  private recordingFiles: MicScan['recordings'] = [];
  /** The files `views` was made from. Behind `recordingFiles` while a scan reads the statuses. */
  private listed: MicScan['recordings'] = [];
  private store?: StateStore;
  private scanAgain = false;
  private queue: Task[] = [];
  private running?: Task;
  /** The running `saveAgain`; `done` never rejects. */
  private saving?: { recordings: string[]; done: Promise<void> };
  /** Written transcripts whose status could not be recorded, since the last scan. */
  private recordErrors: string[] = [];
  private partsError?: string;
  /** Counts the reads of the statuses and the choices of a folder, so that only the latest read shows its result. */
  private statusReads = 0;

  constructor(private readonly deps: AppDeps) {
    super();
  }

  /** Newest first. */
  get recordings(): RecordingView[] {
    const drafts = new Map(this.history.drafts.flatMap((d) => d.recordings.map((r) => [r.key, d.id] as const)));
    return this.views.map((v) => ({ ...v, draft: drafts.get(v.key) }));
  }

  /** The drafts, and the transcripts that cover a recording in the folder. */
  get topics(): TopicView[] {
    const drafts = this.history.drafts.map((draft): TopicView => ({ kind: 'draft', id: draft.id, draft, missing: draft.recordings.filter((r) => !this.view(r.key)) }));
    return [...drafts, ...this.transcripts.map(({ sources: _, ...topic }) => topic)];
  }

  /** Changes whenever the transcripts folder was read or another one was chosen. */
  get listing(): object {
    return this.transcriptFiles;
  }

  /** False also until a folder that was just chosen has been read: its file of this name can be another transcript. */
  hasTranscript(fileName: string): boolean {
    return this.transcriptFiles.some((f) => f.fileName === fileName);
  }

  /** The transcripts in the folder that cover no recording in the list, newest first by their names. */
  get otherTranscripts(): { fileName: string; title: string | null }[] {
    return this.transcriptFiles
      .filter((f) => !f.isEmpty && !this.transcripts.some((t) => t.id === f.fileName))
      .map(({ fileName, title }) => ({ fileName, title }))
      .sort((a, b) => (a.fileName < b.fileName ? 1 : -1));
  }

  /** What could not be read or written of the recordings' statuses. The list then shows what is known without it. */
  get statusErrors(): string[] {
    return [...(this.transcriptsError ? [this.transcriptsError] : []), ...this.recordingErrors];
  }

  get busy(): boolean {
    return this.running !== undefined;
  }

  /** Whether closing the tab would end a job or lose a finished transcript. */
  get wouldLose(): boolean {
    return this.busy || [...this.unsaved.values()].some((u) => !u.downloaded);
  }

  /** The job this recording is part of, with the id of its topic. */
  jobOf(key: string): { id: string; job: Job } | undefined {
    for (const [id, job] of this.jobs) if (job.recordings.includes(key)) return { id, job };
    return undefined;
  }

  /** Whether a queued or running job has this recording, so that it cannot be moved or sent. */
  isLocked(key: string): boolean {
    const found = this.jobOf(key);
    return !!found && isActive(found.job);
  }

  private topicIsLocked(id: string): boolean {
    const job = this.jobs.get(id);
    return !!job && isActive(job);
  }

  private view(key: string): RecordingView | undefined {
    return this.views.find((v) => v.key === key);
  }

  /**
   * Whether `saveAgain` can run now. Not during another save or while a job writes its transcript, since each
   * rewrites the state; and not while one of its recordings is queued or running, which writes the same words.
   */
  canSave(key: string): boolean {
    const u = this.unsaved.get(key);
    const writing = !!this.running && this.jobs.get(this.running.id)?.progress?.step === 'writing';
    return !!u && !this.saving && !writing && !keysOf(u.transcript).some((k) => this.isLocked(k));
  }

  /** Whether `saveAgain` is writing this recording's transcript. */
  isSaving(key: string): boolean {
    return !!this.saving?.recordings.includes(key);
  }

  /** Whether `transcribeRecordings` can take this recording now: neither it nor the transcript that covers it is in use. */
  canTranscribe(key: string): boolean {
    const { outputFile } = this.view(key) ?? {};
    return !this.isLocked(key) && !this.isSaving(key) && !(outputFile && this.topicIsLocked(outputFile));
  }

  /** Whether `transcribe` can run now: all recordings of the topic are in the folder, and none is in use. */
  canStart(id: string): boolean {
    const draft = this.history.drafts.find((d) => d.id === id);
    const topic = this.transcripts.find((t) => t.id === id);
    const keys = draft ? draft.recordings.map((r) => r.key) : topic?.complete ? topic.recordings : [];
    return keys.length > 0 && !this.topicIsLocked(id) && keys.every((k) => this.view(k) && !this.isLocked(k) && !this.isSaving(k));
  }

  /** The files of a recording in the folder. */
  audioOf(key: string): RecordingInput | undefined {
    const files = this.view(key)?.session.files.map((f) => {
      const r = this.listed.find((x) => x.name === f.name)!;
      return { name: f.name, blob: r.file, header: r.header, startedAtMs: f.startedAtMs };
    });
    return files && { files };
  }

  /** The finished parts that the next run of this recording reuses, and whether they are lost with the tab. */
  keptParts(key: string): { finished: number; untilClosed: boolean } {
    const parts = partsKey(key, SETTINGS);
    return { finished: this.deps.parts.finished(parts), untilClosed: this.deps.parts.untilClosed(parts) };
  }

  setMic(mic: MicDir) {
    this.mic = mic;
    this.store = this.deps.openStore(mic);
    this.scanned = false;
    this.views = [];
    this.transcripts = [];
    this.transcriptFiles = [];
    this.lastState = undefined;
    this.transcriptsError = undefined;
    this.recordingFiles = [];
    this.unreadable = [];
    this.scanError = undefined;
    this.recordingErrors = [];
    this.recordErrors = [];
    this.statusReads++;
    this.dropSettled();
    this.changed();
  }

  setWorkspace(dir: DirHandle) {
    this.workspace = dir;
    this.transcriptFiles = [];
    this.statusReads++;
    this.dropSettled();
    // What an earlier attempt to save found was about the other folder.
    for (const [key, u] of this.unsaved) this.unsaved.set(key, { ...u, error: undefined });
    this.changed();
  }

  /** Forgets jobs that ended, because what they say or offer was about an earlier folder or listing. */
  private dropSettled(jobs = [...this.jobs]) {
    for (const [id, job] of jobs) if (!isActive(job) && this.jobs.get(id) === job) this.jobs.delete(id);
    for (const [key, u] of this.unsaved) if (u.downloaded) this.unsaved.delete(key);
  }

  /**
   * Reads the mic folder, or the transcripts folder alone while there is no mic. A call during a scan makes that scan
   * start over, so it ends with the folders now chosen.
   */
  async scan(): Promise<void> {
    if (!this.mic) {
      await this.readStatuses();
      this.changed();
      return;
    }
    this.scanAgain = true;
    if (this.scanning) return;
    this.scanning = true;
    this.changed();
    await (this.draftsRead ??= this.readDrafts());
    while (this.scanAgain) {
      this.scanAgain = false;
      this.scanError = undefined;
      // A job that ends during the scan has news the user has not seen yet.
      const before = [...this.jobs];
      this.recordErrors = [];
      try {
        const { recordings, unreadable } = await scanMic(this.mic);
        if (this.scanAgain) continue;
        this.recordingFiles = recordings;
        this.unreadable = unreadable;
        this.partsError = await this.deps.parts.load().then(
          () => undefined,
          (e: unknown) => `The finished parts of earlier runs could not be read, so transcribing sends them again: ${errorText(e)}`,
        );
        await this.readStatuses();
        if (this.scanAgain) continue;
        this.dropSettled(before);
        this.scanned = true;
      } catch (e) {
        this.scanError = isGone(e) ? MIC_UNREACHABLE : errorText(e);
        // Recordings that were read before stay listed, so their topics must come from the folder chosen now.
        await this.readStatuses();
      }
    }
    this.scanning = false;
    this.changed();
  }

  /** The transcripts in the target folder, or why they cannot be read. */
  private async listTranscripts(workspace: DirHandle | undefined): Promise<{ files: TranscriptFile[]; error?: string }> {
    try {
      return { files: workspace ? await readTranscripts(workspace) : [] };
    } catch (e) {
      return { files: [], error: `The transcripts folder could not be read: ${errorText(e)}` };
    }
  }

  /** Lists the recordings with their statuses. It never fails: a status that cannot be read counts as `pending`. */
  private async readStatuses() {
    const read = ++this.statusReads;
    const { recordingFiles, workspace } = this;
    const errors: string[] = [];
    const empty: State = { schemaVersion: 1, updatedAt: this.deps.now().toISOString(), settings: SETTINGS, files: {}, sessions: {} };
    // An unplugged microphone can hide the record. What it said before still holds.
    let state = this.lastState ?? empty;
    try {
      state = (await this.store?.read()) ?? empty;
      if (read === this.statusReads) this.lastState = state;
    } catch (e) {
      errors.push(`The record of finished transcripts could not be read: ${errorText(e)}`);
    }
    const { files: transcripts, error } = await this.listTranscripts(workspace);
    if (read !== this.statusReads) return;
    state = reconcileFromTranscripts(transcripts, state, Object.fromEntries(recordingFiles.map((r) => [r.name, r])));
    this.transcriptFiles = transcripts;
    this.transcriptsError = error;
    this.recordingErrors = [...errors, ...(this.partsError ? [this.partsError] : []), ...this.recordErrors];
    this.listed = recordingFiles;
    /**
     * The transcript that has the words of each file. The microphone can use a file name again, so another transcript
     * that lists the name can be about an earlier recording.
     */
    const covered = new Map<string, string>();
    const byName = new Map(transcripts.map((t) => [t.fileName, t]));
    this.views = groupSessions(recordingFiles, SETTINGS.sessionGapSec).map((session) => {
      const statuses = session.files.map((f) => recordingStatus(f, state.files[f.name]));
      const isDone = (s: (typeof statuses)[number]) => s === 'transcribed' || s === 'incomplete';
      session.files.forEach((f, i) => isDone(statuses[i]!) && covered.set(f.name, state.files[f.name]!.outputFile!));
      const done = statuses.every(isDone);
      // The transcript decides, because the user deletes a note there once nothing is missing. The record keeps it, and
      // is all there is when the transcript is not in the folder.
      const hasNotes = session.files.some((f, i) => {
        const transcript = byName.get(covered.get(f.name) ?? '');
        return transcript ? transcript.sources.some((s) => s.name === f.name && s.hasNotes) : statuses[i] === 'incomplete';
      });
      return {
        key: recordingKey(session.files),
        session,
        status: !done ? 'pending' : hasNotes ? 'notes' : 'transcribed',
        outputFile: done ? (state.files[session.files[0]!.name]?.outputFile ?? undefined) : undefined,
      };
    });
    this.transcripts = transcripts.flatMap(({ fileName, title, extendable, sources, notes }) => {
      const names = new Set(sources.map((s) => s.name));
      const recordings = this.views.filter((v) => v.session.files.some((f) => names.has(f.name) && covered.get(f.name) === fileName)).map((v) => v.key);
      /** The recording of exactly these files. A name alone can belong to a new recording, and other files to a longer one. */
      const recordingOf = (files: string[]) =>
        this.views.find((v) => v.session.files.length === files.length && v.session.files.every((f) => files.includes(f.name) && covered.get(f.name) === fileName))?.key;
      const gaps = notes.map((n) => gapOf(n, n.atSec === undefined ? undefined : recordingOf(n.files)));
      const complete = [...names].every((n) => covered.get(n) === fileName);
      return recordings.length ? [{ kind: 'transcript' as const, id: fileName, title, extendable, recordings, complete, gaps, sources: names }] : [];
    });
  }

  // Drafts

  setBreakMin(breakMin: number): void {
    this.breakMin = breakMin;
    // Unstored it lasts as long as the tab, which is no loss worth a message.
    this.deps.topics.writeBreakMin(breakMin).catch(() => {});
    this.changed();
  }

  private async readDrafts() {
    this.breakMin = (await this.deps.topics.readBreakMin().catch(() => undefined)) ?? DEFAULT_BREAK_MIN;
    try {
      this.history = { drafts: await this.deps.topics.read(), past: [] };
    } catch (e) {
      this.draftsUnreadable = true;
      this.draftsError = `The topics you prepared earlier could not be read: ${errorText(e)}. They are left as they are, and the recordings are listed without them. A topic you prepare now lasts until you close this tab.`;
    }
  }

  /** `quiet`: the caller reports the change, together with others. */
  private setHistory(history: History, quiet = false) {
    if (history === this.history) return;
    const { drafts } = history;
    const store = drafts !== this.history.drafts && !this.draftsUnreadable;
    // Without its draft the message of a job that ended would belong to no topic.
    for (const { id } of this.history.drafts) {
      const job = this.jobs.get(id);
      if (job && !isActive(job) && !drafts.some((d) => d.id === id)) this.jobs.delete(id);
    }
    this.history = history;
    if (store) {
      // One after another, so that the latest change is the one that stays.
      this.draftsStored = this.draftsStored
        .then(() => this.deps.topics.write(drafts))
        .then(
          () => undefined,
          (e: unknown) => `The topics you prepare last only until you close this tab, because the browser could not store them: ${errorText(e)}`,
        )
        .then((error) => {
          if (error === this.draftsError) return;
          this.draftsError = error;
          this.changed();
        });
    }
    if (!quiet) this.changed();
  }

  private change(drafts: Draft[]) {
    this.setHistory(changed(this.history, drafts));
  }

  /** Whether a finished topic can take these recordings: its file must be a topic file and list none of their files. */
  canAdd(keys: string[], transcript: string): boolean {
    const topic = this.transcripts.find((t) => t.id === transcript);
    return !!topic?.extendable && !keys.some((k) => this.view(k)?.session.files.some((f) => topic.sources.has(f.name)));
  }

  /**
   * Puts recordings into a draft: the one with the id `to.draft`, the one that adds to the finished topic
   * `to.transcript`, or a new one. Returns its id, or undefined when it cannot be: a recording or the topic is locked
   * by a job, the recording is not in the folder, or the transcript cannot take it.
   */
  assign(keys: string[], to: { draft?: string; transcript?: string; name?: string } = {}): string | undefined {
    const views = keys.map((k) => this.view(k)).filter((v) => v !== undefined);
    if (views.length === 0 || views.length < keys.length || keys.some((k) => this.isLocked(k))) return undefined;
    const { drafts } = this.history;
    let target = drafts.find((d) => d.id === to.draft);
    if (to.draft !== undefined && !target) return undefined;
    let { name } = to;
    if (to.transcript !== undefined) {
      const topic = this.transcripts.find((t) => t.id === to.transcript);
      if (!topic || !this.canAdd(keys, topic.id)) return undefined;
      target = drafts.find((d) => d.extends === topic.id);
      name ??= nameFromTitle(topic.title);
    }
    if (target && this.topicIsLocked(target.id)) return undefined;
    const id = target?.id ?? crypto.randomUUID();
    const recordings = views.map(({ key, session }) => ({ key, ...spanOf(session) }));
    this.change(assign(drafts, recordings, { id, name, extends: to.transcript }));
    return id;
  }

  /** Takes recordings out of their drafts. */
  unassign(keys: string[]): void {
    this.change(remove(this.history.drafts, keys.filter((k) => !this.isLocked(k))));
  }

  rename(id: string, name: string): void {
    if (!this.topicIsLocked(id)) this.change(rename(this.history.drafts, id, name));
  }

  discard(id: string): void {
    if (!this.topicIsLocked(id)) this.change(discard(this.history.drafts, id));
  }

  get canUndo(): boolean {
    return this.history.past.length > 0;
  }

  /** Takes back the last change to the drafts. Starting a transcription forgets the changes before it. */
  undo(): void {
    this.setHistory(undone(this.history));
  }

  // Jobs

  /**
   * Transcribes recordings as one topic: the draft that holds exactly these, or a new one with this name. A single
   * recording that a transcript covers is transcribed again after a question.
   */
  async transcribeRecordings(keys: string[], name = ''): Promise<void> {
    if (keys.length === 0 || !keys.every((k) => this.view(k) && this.canTranscribe(k))) return;
    const { status, outputFile } = this.view(keys[0]!)!;
    const draft = this.history.drafts.find((d) => d.recordings.length === keys.length && d.recordings.every((r) => keys.includes(r.key)));
    if (keys.length === 1 && status !== 'pending' && outputFile) return this.ask(outputFile, keys, (files, dir) => replacementFor(outputFile, files, dir));
    // Checked before there is a draft, so that a click without a key leaves none behind.
    if (!this.ready(draft?.id ?? keys.join(), keys)) return;
    if (draft && name) this.rename(draft.id, name);
    return this.transcribe(draft?.id ?? this.assign(keys, { name })!);
  }

  /**
   * Transcribes a draft, or a finished topic again after a question. A draft needs the question as well when a
   * transcript in the folder already covers one of its files: the list may not know that transcript yet, and a
   * copied file counts as another recording although its words are there.
   */
  async transcribe(id: string): Promise<void> {
    return this.start(id, false);
  }

  private async start(id: string, confirmed: boolean): Promise<void> {
    if (this.topicIsLocked(id)) return;
    const draft = this.history.drafts.find((d) => d.id === id);
    if (draft) {
      const keys = draft.recordings.map((r) => r.key);
      // Even a failure here would replace the entry of the job that has the recording, which could then not be cancelled.
      if (keys.some((k) => this.isLocked(k))) return;
      if (keys.some((k) => !this.view(k))) return this.fail(id, keys, 'A recording of this topic is not on the microphone. Connect it, or remove the recording from the topic.');
      const destination: Target = draft.extends === undefined ? { kind: 'new' } : { kind: 'extend', fileName: draft.extends };
      if (!confirmed) {
        if (!this.ready(id, keys)) return;
        const found = await this.transcriptOf(keys, draft.extends).then(
          (fileName) => ({ fileName }),
          (e: unknown) => ({ error: `The transcripts folder could not be read: ${errorText(e)}` }),
        );
        // A second click came first, or the draft was changed meanwhile.
        if (keys.some((k) => this.isLocked(k)) || !this.history.drafts.includes(draft)) return;
        if ('error' in found) return this.fail(id, keys, found.error);
        if (found.fileName !== undefined) return this.setJob(id, { state: 'exists', recordings: keys, fileName: found.fileName, question: destination });
      }
      return this.enqueue({ id, recordings: keys, name: draft.name, draft: id, destination });
    }
    const topic = this.transcripts.find((t) => t.id === id);
    if (topic?.complete) return this.ask(id, topic.recordings, async (files, dir) => ({ target: await openTarget({ kind: 'replaceFile', fileName: id }, files, dir) }));
  }

  /** A transcript now in the folder, other than `except`, that covers a file of these recordings. */
  private async transcriptOf(keys: string[], except: string | undefined): Promise<string | undefined> {
    const names = new Set(keys.flatMap((k) => this.view(k)!.session.files.map((f) => f.name)));
    let workspace: DirHandle;
    let transcripts: TranscriptFile[];
    do transcripts = await readTranscripts((workspace = this.workspace!));
    while (workspace !== this.workspace);
    return transcripts.find((t) => t.fileName !== except && t.sources.some((s) => names.has(s.name)))?.fileName;
  }

  /** Asks before recordings are transcribed again, because that costs money and can discard edits. */
  private async ask(fileName: string, keys: string[], place: (files: { name: string }[], dir: DirHandle) => Promise<{ target: Target; whyNew?: WhyNew }>): Promise<void> {
    const blocked = () => this.topicIsLocked(fileName) || keys.some((k) => this.isLocked(k) || this.isSaving(k));
    if (blocked() || !this.ready(fileName, keys)) return;
    const files = keys.flatMap((k) => this.view(k)!.session.files);
    try {
      let workspace: DirHandle;
      let found: { target: Target; whyNew?: WhyNew };
      // Asked again when another folder was chosen meanwhile, because the answer is about the old one.
      do found = await place(files, (workspace = this.workspace!));
      while (workspace !== this.workspace);
      if (!blocked()) this.setJob(fileName, { state: 'exists', recordings: keys, fileName, question: found.target, whyNew: found.whyNew });
    } catch (e) {
      if (!blocked()) this.fail(fileName, keys, errorText(e));
    }
  }

  /** Answers the question of a job in the state `exists` with yes. */
  async confirm(id: string): Promise<void> {
    const job = this.jobs.get(id);
    if (job?.state !== 'exists' || job.recordings.some((k) => this.isLocked(k) || this.isSaving(k))) return;
    if (!this.ready(id, job.recordings)) return;
    const { drafts } = this.history;
    const asked = drafts.find((d) => d.id === id);
    // The answer covers only the recordings that the question was about.
    if (asked) return this.start(id, asked.recordings.map((r) => r.key).join() === job.recordings.join());
    if (job.question!.kind === 'new') {
      const draft = this.assign(job.recordings);
      return draft === undefined ? undefined : this.start(draft, true);
    }
    // A failed run can have left a draft of just these recordings; it is finished with this job.
    const draft = drafts.find((d) => d.extends === undefined && d.recordings.every((r) => job.recordings.includes(r.key)))?.id;
    const name = nameFromTitle(this.transcripts.find((t) => t.id === id)?.title ?? null);
    this.enqueue({ id, recordings: job.recordings, name, draft, destination: job.question! });
  }

  /** Forgets a question or the message of a job that ended. */
  dismiss(id: string): void {
    if (this.topicIsLocked(id) || !this.jobs.delete(id)) return;
    this.changed();
  }

  /** Whether everything is there that a job needs; if not, the job says what is missing. */
  private ready(id: string, keys: string[]): boolean {
    if (!this.mic || keys.some((k) => !this.view(k))) return false;
    const missing = !this.workspace ? 'Choose the folder for the transcripts first.' : !this.deps.apiKey() ? 'Enter your Gemini API key first.' : undefined;
    if (missing) this.fail(id, keys, missing);
    return missing === undefined;
  }

  private enqueue(task: Pick<Task, 'id' | 'recordings' | 'name' | 'destination' | 'draft'>): void {
    const { id, recordings } = task;
    if (this.topicIsLocked(id) || recordings.some((k) => this.isLocked(k) || this.isSaving(k)) || !this.ready(id, recordings)) return;
    const input = recordings.map((k) => this.audioOf(k)!);
    this.history = { ...this.history, past: [] };
    this.queue.push({ ...task, input, store: this.store!, workspace: this.workspace!, controller: new AbortController() });
    this.setJob(id, { state: 'queued', recordings });
    if (!this.running) void this.runQueue();
  }

  /** Whether a job can still be cancelled: not once its transcript is being written. */
  canCancel(id: string): boolean {
    const job = this.jobs.get(id);
    return job?.state === 'queued' || (job?.state === 'running' && job.progress?.step !== 'writing');
  }

  cancel(id: string): void {
    if (!this.canCancel(id)) return;
    if (this.running?.id === id) return this.running.controller.abort();
    this.queue = this.queue.filter((t) => t.id !== id);
    this.setJob(id, { state: 'cancelled', recordings: this.jobs.get(id)!.recordings });
  }

  private async runQueue() {
    while ((this.running = this.queue.shift())) {
      await this.run(this.running);
    }
    this.changed();
  }

  private async run(task: Task) {
    const { id, recordings, input, workspace, store, controller, destination, draft } = task;
    const { signal } = controller;
    if (!this.deps.isOnline()) return this.fail(id, recordings, 'You are offline. Transcribing needs the internet.');
    const running = (more: Partial<Job> = {}) => this.setJob(id, { state: 'running', recordings, ...more });
    running();
    const retry = (sent: boolean) => (r: Retry) => running({ progress: this.jobs.get(id)?.progress, retry: { ...r, running: sent } });
    let finished: FinishedTranscript | undefined;
    let file: WrittenTranscript;
    try {
      const files = input.flatMap((r) => r.files);
      const target = await openTarget(destination, files, workspace).catch((e: unknown) => {
        throw e instanceof NotExtendableError ? new Error(`${e.message} Nothing was sent to Google.`) : e;
      });
      const results = await transcribeTopic(
        input,
        SETTINGS,
        {
          encode: this.deps.encode,
          transcribe: geminiTranscriber({ apiKey: this.deps.apiKey(), sleep: this.deps.sleep, onRetry: retry(false), onRetryStart: retry(true) }, this.deps.fetch),
        },
        { policy: DEFAULT_LINK_POLICY, parts: this.deps.parts, signal, onProgress: (progress) => running({ progress }) },
      );
      finished = { name: task.name, model: TRANSCRIBE_MODEL, recordings: results, target };
      running({ progress: { step: 'writing' } });
      // Both saves read and rewrite the state, so they must not overlap.
      await this.saving?.done;
      file = await writeTranscript(finished, workspace);
    } catch (e) {
      if (finished) this.unsaved.set(recordings.join(), { transcript: finished, store, draft });
      return signal.aborted ? this.setJob(id, { state: 'cancelled', recordings }) : this.fail(id, recordings, errorText(e));
    }
    await this.afterWrite(finished, file, store, draft);
    this.setJob(id, { state: 'done', recordings, fileName: file.fileName });
  }

  // Finished transcripts that are not saved

  /**
   * Writes an unsaved transcript into the target folder and records its status, without a new request. With `asNew`,
   * recordings that were meant for an existing file become a topic file of their own.
   */
  async saveAgain(key: string, opts: { asNew?: boolean } = {}): Promise<void> {
    const u = this.unsaved.get(key);
    if (!u || !this.workspace || !this.canSave(key)) return;
    const recordings = keysOf(u.transcript);
    // The failure they report is what this repairs.
    for (const [id, job] of this.jobs) if (overlap(job.recordings, recordings)) this.jobs.delete(id);
    const done = this.save(key, opts.asNew ? { ...u, transcript: { ...u.transcript, target: { kind: 'new' } } } : u, this.workspace);
    this.saving = { recordings, done };
    this.changed();
    await done;
    this.saving = undefined;
    this.changed();
  }

  private async save(key: string, { transcript, store, draft }: Unsaved, workspace: DirHandle) {
    let file: WrittenTranscript;
    try {
      file = await writeTranscript(transcript, workspace);
    } catch (e) {
      // Another folder may have been chosen meanwhile; the reason is about the old one.
      const u = this.unsaved.get(key);
      if (u && workspace === this.workspace) this.unsaved.set(key, { ...u, error: errorText(e) });
      return;
    }
    await this.afterWrite(transcript, file, store, draft);
  }

  /** An unsaved transcript as a complete topic file of its own, for the download. */
  asFile(key: string): { fileName: string; text: string } | undefined {
    const t = this.unsaved.get(key)?.transcript;
    return t && { fileName: topicFileName(t, t.recordings), text: renderTopic(t, t.recordings) };
  }

  /** The user has the transcript as a download, so closing the tab no longer loses it. */
  markDownloaded(key: string) {
    const u = this.unsaved.get(key);
    if (u) this.unsaved.set(key, { ...u, downloaded: true });
    this.changed();
  }

  /**
   * A transcript is written: records its recordings, drops what was kept in case it is not, and reads the statuses
   * anew. It never fails. An unsaved transcript goes also when the written one covers all its files and more, as
   * after a recording gained a file.
   */
  private async afterWrite(t: FinishedTranscript, file: WrittenTranscript, store: StateStore, draft: string | undefined) {
    const { fileName } = file;
    const keys = keysOf(t);
    const files = new Set(t.recordings.flatMap((r) => r.files.map(fileKey)));
    for (const [key, u] of this.unsaved) if (u.transcript.recordings.every((r) => r.files.every((f) => files.has(fileKey(f))))) this.unsaved.delete(key);
    // Not reported before the statuses are read: the topic would be neither a draft nor a transcript in between.
    if (draft !== undefined) this.setHistory(written(this.history, draft, keys, fileName), true);
    const followed = store === this.store ? this.views.filter((v) => v.outputFile === fileName).flatMap((v) => v.session.files.map((f) => f.name)) : [];
    await recordTranscript(t, file, SETTINGS, store, this.deps.now(), followed).catch((e: unknown) =>
      this.recordErrors.push(`${fileName} was written, but its status could not be recorded: ${errorText(e)}`),
    );
    // Parts that cannot be deleted go after 30 days.
    await this.deps.parts.drop(keys.map((k) => partsKey(k, SETTINGS))).catch(() => {});
    await this.readStatuses();
    this.changed();
  }

  private fail(id: string, recordings: string[], error: string) {
    this.setJob(id, { state: 'failed', recordings, error });
  }

  private setJob(id: string, job: Job) {
    // What an earlier job says about one of these recordings is outdated.
    for (const [other, { recordings }] of this.jobs) if (other !== id && overlap(recordings, job.recordings)) this.jobs.delete(other);
    this.jobs.set(id, job);
    this.changed();
  }

  private changed() {
    this.dispatchEvent(new Event('change'));
  }
}
