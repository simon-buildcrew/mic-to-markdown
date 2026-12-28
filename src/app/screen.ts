// What the screen knows beyond the model: the selection, the open topic and what is folded, with the actions of its
// buttons. No DOM here; the parts of the screen draw it anew after every change.

import { recordingKey } from '../core/partsStore';
import { byTime, spanOf } from '../core/sessionGrouper';
import { canFold, daysOf, type Day } from './lanes';
import type { Gap } from './gaps';
import type { AppModel, Job, RecordingView, Unsaved } from './model';
import { Letters, overview, type Topic } from './overview';
import { Player, type Stretch } from './player';
import { collect, include, isCollected, keepOnly, NOTHING, range, release, toggle, type Candidate, type Selection } from './selection';
import { plural } from './texts';
import { isShort, suggestGroups } from './topics';
import { WaysOut, type FileActions } from './ways-out';

export const secondsOf = ({ session }: RecordingView) => spanOf(session).durationSec;
const isActive = (job: Job | undefined) => job?.state === 'queued' || job?.state === 'running';

/** What gets the focus after the next drawing: the name field, or the bar itself. */
export type Focus = 'name' | 'bar';

export class Screen {
  readonly player = new Player();
  readonly waysOut: WaysOut;
  selection: Selection = NOTHING;
  /** The name typed for the selection. */
  name = '';
  /** The number of the topic that the bar shows. */
  open?: number;
  focus?: Focus;
  /** The recording that was pressed last, which gets the focus back when the bar closes. */
  lastKey?: string;
  /** Said to screen readers. */
  said = '';
  /** The folded days that the user has opened. */
  readonly unfolded = new Set<string>();
  /** Counts the refreshes, so that a part of the screen can tell that something changed. */
  version = 0;

  recordings: RecordingView[] = [];
  topics: Topic[] = [];
  topicOf = new Map<string, Topic>();
  groups: RecordingView[][] = [];
  days: Day<RecordingView>[] = [];
  /** Set while a press waits for its job; every other action of the user ends the wait. */
  private following?: object;
  /** The stretch that Shift and the arrow keys are drawing: the selection before it, where it ends, and what it made. */
  private stretch?: { before: Selection; end: string; made: Selection };
  private byKey = new Map<string, RecordingView>();
  private readonly letters = new Letters();

  constructor(
    readonly model: AppModel,
    private readonly redraw: () => void,
    readonly files: FileActions,
  ) {
    this.waysOut = new WaysOut(() => ({ folder: model.workspace, listing: model.listing }), files, redraw);
    this.player.addEventListener('change', redraw);
  }

  /** Takes over what the model says now. */
  refresh() {
    const { model } = this;
    this.recordings = model.recordings;
    this.byKey = new Map(this.recordings.map((r) => [r.key, r]));
    // Before the folder is read every recording seems to be missing from it.
    const isRead = model.scanned && !model.scanError;
    const views = model.topics.filter((t) => isRead || t.kind === 'transcript' || t.missing.length === 0);
    ({ topics: this.topics, topicOf: this.topicOf } = overview(this.recordings, views, this.letters));
    this.groups = suggestGroups(this.recordings, model.breakMin);
    this.days = daysOf(this.recordings);
    this.selection = keepOnly(this.selection, (k) => this.byKey.has(k) && !model.isLocked(k));
    if (this.selection.keys.size === 0) this.name = '';
    this.version++;
  }

  private changed(said = '') {
    this.said = said;
    this.refresh();
    this.redraw();
  }

  recording(key: string): RecordingView | undefined {
    return this.byKey.get(key);
  }

  get openTopic(): Topic | undefined {
    return this.topics.find((t) => t.n === this.open);
  }

  /** The selected recordings by time, those without a date last. */
  get selected(): RecordingView[] {
    return this.recordings.filter((r) => this.selection.keys.has(r.key)).sort((a, b) => byTime(a.session, b.session));
  }

  // The selection

  private candidate = (r: RecordingView): Candidate => ({ key: r.key, isShort: isShort(r), inTopic: this.topicOf.has(r.key), locked: this.model.isLocked(r.key) });

  private select(selection: Selection) {
    this.following = undefined;
    this.selection = selection;
    this.open = undefined;
    this.changed(selection.keys.size ? `${plural(selection.keys.size, 'recording')} selected` : '');
  }

  /** A click on a recording. One that is being transcribed cannot be selected; its topic opens instead. */
  press(key: string, shift = false) {
    this.lastKey = key;
    if (this.model.isLocked(key)) {
      const topic = this.topicOfJob(this.model.jobOf(key)!.id);
      return topic && this.openIt(topic);
    }
    if (shift && this.selection.anchor !== undefined) return this.select(range(this.selection, this.inSight, key));
    this.select(toggle(this.selection, key));
  }

  /** Selects from one recording to another, with the keyboard. */
  extend(from: string, to: string) {
    // Any other change of the selection ends the stretch.
    const goesOn = this.stretch?.end === from && this.stretch.made === this.selection;
    if (!goesOn && this.model.isLocked(from)) return;
    if (!goesOn && !this.selection.keys.has(from)) this.press(from);
    const before = goesOn ? this.stretch!.before : { ...this.selection, anchor: from };
    this.lastKey = to;
    this.select(range(before, this.inSight, to));
    this.stretch = { before, end: to, made: this.selection };
  }

  /** The recordings from the earliest day to the latest, without those of folded days. */
  private get inSight(): Candidate[] {
    return this.days.filter((d) => !this.isFolded(d)).reverse().flatMap((d) => d.recordings.map(this.candidate));
  }

  focusBar(focus: Focus) {
    this.focus = focus;
    this.redraw();
  }

  /** A stretch drawn over a lane. */
  collect(keys: string[]) {
    const next = collect(this.selection, keys.map((k) => this.candidate(this.byKey.get(k)!)));
    if (next !== this.selection) this.select(next);
  }

  isDaySelected(day: Day<RecordingView>): boolean {
    return isCollected(this.selection, day.recordings.map(this.candidate));
  }

  toggleDay(day: Day<RecordingView>) {
    const all = day.recordings.map(this.candidate);
    this.select(this.isDaySelected(day) ? release(this.selection, all) : collect(this.selection, all));
  }

  /** What a stretch left out: presses of the button by mistake, and recordings that have a topic. */
  get leftOut(): { short: string[]; inTopic: string[] } {
    const keys = [...this.selection.leftOut];
    return { short: keys.filter((k) => !this.topicOf.has(k)), inTopic: keys.filter((k) => this.topicOf.has(k)) };
  }

  include(keys: string[]) {
    this.focus = 'bar';
    this.select(include(this.selection, keys));
  }

  /** The gaps of a recording in the transcript that has its words. */
  gapsOf(r: RecordingView): Gap[] {
    const topic = this.topics.find((t) => t.transcript !== undefined && t.transcript.id === r.outputFile);
    return topic?.transcript!.gaps.filter((g) => r.session.files.some((f) => g.files.includes(f.name))) ?? [];
  }

  /** Closes the bar. */
  clear() {
    this.following = undefined;
    this.selection = NOTHING;
    this.open = undefined;
    this.player.stop();
    this.changed();
  }

  // Topics

  openIt(topic: Topic | undefined, focus: Focus = 'bar', said = '') {
    this.following = undefined;
    this.selection = NOTHING;
    this.open = topic?.n;
    this.focus = focus;
    this.changed(said);
  }

  /** Whether one of the topic's jobs is queued or running. */
  isLocked(t: Topic): boolean {
    return this.jobsOf(t).some(([, job]) => isActive(job));
  }

  jobsOf(t: Topic): [string, Job][] {
    return [t.draft?.id, t.transcript?.id].flatMap((id) => {
      const job = id === undefined ? undefined : this.model.jobs.get(id);
      return job ? [[id!, job] as [string, Job]] : [];
    });
  }

  /** What is to be said about the selection and no topic says: that a folder or the key is missing, for example. */
  get selectionJob(): [string, Job] | undefined {
    const keys = this.selected.map((r) => r.key);
    const found = keys.length === 1 ? this.model.jobOf(keys[0]!) : undefined;
    const id = found?.id ?? keys.join();
    const job = this.model.jobs.get(id);
    return job && !this.topicOfJob(id) ? [id, job] : undefined;
  }

  /**
   * Jobs that neither a topic nor the bar shows, because the transcript they were to replace has left the folder. They
   * cost money, so the screen lists them on their own. A job that failed because a folder or the key is missing is not
   * among them: it sent nothing. Its id is the keys of its recordings.
   */
  get homelessJobs(): [string, Job][] {
    const inBar = this.selectionJob?.[0];
    return [...this.model.jobs].filter(([id, job]) => id !== inBar && !this.topicOfJob(id) && (isActive(job) || (job.state === 'failed' && id !== job.recordings.join())));
  }

  /** Makes a topic of these recordings, without transcribing it. */
  make(keys: string[], name = '') {
    if (this.model.assign(keys, { name: name.trim() }) === undefined) return;
    this.refresh();
    const topic = this.topicOf.get(keys[0]!)!;
    this.openIt(topic, name.trim() ? 'bar' : 'name', `Topic ${topic.letter} made of ${plural(keys.length, 'recording')}`);
  }

  get canTranscribeSelection(): boolean {
    return this.selected.every((r) => this.model.canTranscribe(r.key));
  }

  /** The topic whose draft or file a job is about. */
  private topicOfJob(id: string): Topic | undefined {
    return this.topics.find((t) => t.draft?.id === id || t.transcript?.id === id);
  }

  /** Transcribes the selection as one topic. */
  transcribeSelection() {
    const keys = this.selected.map((r) => r.key);
    void this.follow(keys[0]!, this.model.transcribeRecordings(keys, this.name.trim()));
  }

  /** Answers the question of a job with yes. */
  confirm(id: string) {
    void this.follow(this.model.jobs.get(id)!.recordings[0]!, this.model.confirm(id));
  }

  /**
   * Opens the topic of the job that `started` makes for a recording. Which topic that is only the job says: a recording
   * can be in a file and in a draft. Without a topic the selection stays, and the bar shows the job: when a folder or the
   * key is missing, or the transcript that covered the recording is not in the folder.
   */
  private async follow(key: string, started: Promise<void>) {
    const before = (this.following = {});
    await started;
    // The user went on to something else.
    if (this.following !== before) return;
    this.refresh();
    const id = this.model.jobOf(key)?.id;
    const topic = id === undefined ? undefined : this.topicOfJob(id);
    if (topic) this.openIt(topic);
    else this.changed();
  }

  private newIn(t: Topic): string[] {
    return this.selected.map((r) => r.key).filter((k) => !t.recordings.some((r) => r.key === k));
  }

  /**
   * Finished topics that cannot take the selection because their file lists a file of the same name, as after the
   * microphone used a name again.
   */
  get refusing(): Topic[] {
    return this.topics.filter((t) => t.transcript?.extendable && this.newIn(t).length > 0 && !this.model.canAdd(this.newIn(t), t.transcript.id));
  }

  /** The topics that the selection can be added to, the nearest in time first. */
  get targets(): Topic[] {
    const selected = this.selected;
    const distance = (t: Topic) => Math.min(...t.recordings.flatMap((a) => selected.map((r) => Math.max(0, r.session.startedAtMs - a.startedAtMs - a.durationSec * 1000, a.startedAtMs - r.session.endedAtMs))));
    return this.topics
      .filter((t) => this.newIn(t).length > 0 && !this.isLocked(t) && (t.transcript ? this.model.canAdd(this.newIn(t), t.transcript.id) : t.draft!.draft.extends === undefined))
      .map((t) => ({ t, at: distance(t) }))
      .sort((a, b) => a.at - b.at)
      .map(({ t }) => t);
  }

  addTo(topic: Topic) {
    const keys = this.newIn(topic);
    const id = this.model.assign(keys, topic.transcript ? { transcript: topic.transcript.id } : { draft: topic.draft!.id });
    if (id !== undefined) this.openIt(topic, 'bar', `${plural(keys.length, 'recording')} added to topic ${topic.letter}`);
  }

  /** The finished topic that the selected recordings, and no others, are to be added to. */
  get extending(): Topic | undefined {
    const { keys } = this.selection;
    const topic = this.topics.find((t) => t.draft?.draft.recordings.length === keys.size && t.draft.draft.recordings.every((r) => keys.has(r.key)));
    return topic?.draft!.draft.extends === undefined ? undefined : topic;
  }

  /** The selected recordings that a topic would lose: those that are not in its file. */
  get inDrafts(): string[] {
    return this.selected.filter((r) => r.draft !== undefined).map((r) => r.key);
  }

  takeOut(keys: string[]) {
    this.model.unassign(keys);
    this.changed(`${plural(keys.length, 'recording')} taken out`);
  }

  dissolve(topic: Topic) {
    this.model.discard(topic.draft!.id);
    this.clear();
  }

  undo() {
    if (!this.model.canUndo) return;
    this.model.undo();
    this.changed('Last change to the topics undone');
  }

  // Finished transcripts that are not in the folder

  /** Where an unsaved transcript is shown: with its topic, or on its own when that is gone. */
  topicOfUnsaved(u: Unsaved): Topic | undefined {
    const { target, recordings } = u.transcript;
    return (
      this.topics.find((t) => u.draft !== undefined && t.draft?.id === u.draft) ??
      this.topics.find((t) => target.kind !== 'new' && t.transcript?.id === target.fileName) ??
      recordings.map((r) => this.topicOf.get(recordingKey(r.files))).find((t) => t !== undefined)
    );
  }

  unsavedOf(topic: Topic | undefined): [string, Unsaved][] {
    return [...this.model.unsaved].filter(([, u]) => this.topicOfUnsaved(u) === topic);
  }

  // Playback

  play(key: string, stretch?: Stretch) {
    this.lastKey = key;
    const audio = this.model.audioOf(key);
    if (audio) void this.player.press(key, audio, stretch);
  }

  /** A topic must stay in sight, so its day is not folded. */
  isFoldable(day: Day<RecordingView>): boolean {
    return canFold(day) && !day.recordings.some((r) => this.topicOf.has(r.key));
  }

  isFolded(day: Day<RecordingView>): boolean {
    return this.isFoldable(day) && !this.unfolded.has(day.id);
  }

  fold(day: Day<RecordingView>, folded: boolean) {
    if (folded) this.unfolded.delete(day.id);
    else this.unfolded.add(day.id);
    this.changed();
  }
}
