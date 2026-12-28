// What the screen knows beyond the model: the selection, the open topic and what is folded, with the actions of its
// buttons. No DOM here; the parts of the screen draw it anew after every change.

import { recordingKey } from '../core/partsStore';
import { hasDate } from '../core/sessionGrouper';
import { daysOf, type Day } from './lanes';
import type { AppModel, Job, RecordingView, Unsaved } from './model';
import { Letters, overview, type Topic } from './overview';
import { Player } from './player';
import { collect, include, isCollected, keepOnly, NOTHING, range, release, toggle, type Candidate, type Selection } from './selection';
import { plural } from './texts';
import { isShort, suggestGroups } from './topics';

export const secondsOf = ({ session: s }: RecordingView) => (s.endedAtMs - s.startedAtMs) / 1000;
const isActive = (job: Job | undefined) => job?.state === 'queued' || job?.state === 'running';

/** What gets the focus after the next drawing: the name field, or the bar itself. */
export type Focus = 'name' | 'bar';

export class Screen {
  readonly player = new Player();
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
  private byKey = new Map<string, RecordingView>();
  private readonly letters = new Letters();

  constructor(
    readonly model: AppModel,
    private readonly redraw: () => void,
  ) {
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
    const order = this.days.flatMap((d) => d.recordings).filter((r) => this.selection.keys.has(r.key));
    return order.sort((a, b) => Number(hasDate(b.session.startedAtMs)) - Number(hasDate(a.session.startedAtMs)) || a.session.startedAtMs - b.session.startedAtMs);
  }

  // The selection

  private candidate = (r: RecordingView): Candidate => ({ key: r.key, isShort: isShort(r), inTopic: this.topicOf.has(r.key), locked: this.model.isLocked(r.key) });

  private select(selection: Selection) {
    this.selection = selection;
    this.open = undefined;
    this.changed(selection.keys.size ? `${plural(selection.keys.size, 'recording')} selected` : '');
  }

  /** A click on a recording. One that is being transcribed cannot be selected; its topic opens instead. */
  press(key: string, shift = false) {
    this.lastKey = key;
    if (this.model.isLocked(key)) return this.openIt(this.topicOf.get(key));
    if (shift && this.selection.anchor !== undefined) {
      const order = [...this.days].reverse().flatMap((d) => d.recordings);
      return this.select(range(this.selection, order.map(this.candidate), key));
    }
    this.select(toggle(this.selection, key));
  }

  /** Selects from one recording to another, with the keyboard. */
  extend(from: string, to: string) {
    if (this.model.isLocked(from) || this.model.isLocked(to)) return;
    if (!this.selection.keys.has(from)) this.press(from);
    this.selection = { ...this.selection, anchor: from };
    this.press(to, true);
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

  /** Closes the bar. */
  clear() {
    this.selection = NOTHING;
    this.open = undefined;
    this.player.stop();
    this.changed();
  }

  // Topics

  openIt(topic: Topic | undefined, focus: Focus = 'bar', said = '') {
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
    return job && !this.topics.some((t) => t.draft?.id === id || t.transcript?.id === id) ? [id, job] : undefined;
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

  /**
   * Transcribes the selection as one topic, and opens it. The selection stays when a folder or the key is missing, and
   * for a recording whose transcript is not in the folder: it has no topic, so the bar shows its question.
   */
  transcribeSelection() {
    const keys = this.selected.map((r) => r.key);
    void this.model.transcribeRecordings(keys, this.name.trim());
    this.openTopicOf(keys[0]!);
  }

  private openTopicOf(key: string) {
    this.refresh();
    const topic = this.topicOf.get(key);
    if (topic && !this.selectionJob) this.openIt(topic);
    else this.changed();
  }

  /** Answers the question of a job with yes. */
  confirm(id: string) {
    const key = this.model.jobs.get(id)!.recordings[0]!;
    void this.model.confirm(id);
    this.openTopicOf(key);
  }

  /** The topics that the selection can be added to, the nearest in time first. */
  get targets(): Topic[] {
    const selected = this.selected;
    const distance = (t: Topic) => Math.min(...t.recordings.flatMap((a) => selected.map((r) => Math.max(0, r.session.startedAtMs - a.startedAtMs - a.durationSec * 1000, a.startedAtMs - r.session.endedAtMs))));
    return this.topics
      .filter((t) => (t.transcript ? t.transcript.extendable : t.draft!.draft.extends === undefined) && !this.isLocked(t) && selected.some((r) => !t.recordings.some((x) => x.key === r.key)))
      .map((t) => ({ t, at: distance(t) }))
      .sort((a, b) => a.at - b.at)
      .map(({ t }) => t);
  }

  addTo(topic: Topic) {
    const keys = this.selected.map((r) => r.key).filter((k) => !topic.recordings.some((r) => r.key === k));
    const id = this.model.assign(keys, topic.transcript ? { transcript: topic.transcript.id } : { draft: topic.draft!.id });
    if (id !== undefined) this.openIt(topic, 'bar', `${plural(keys.length, 'recording')} added to topic ${topic.letter}`);
  }

  /** The selected recordings that a topic would lose: those that are not in its file. */
  get inDrafts(): string[] {
    return this.selected.filter((r) => r.draft !== undefined).map((r) => r.key);
  }

  takeOut(keys: string[]) {
    this.model.unassign(keys);
    this.focus = 'bar';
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

  play(key: string) {
    this.lastKey = key;
    const audio = this.model.audioOf(key);
    if (audio) void this.player.press(key, audio);
  }

  fold(day: Day<RecordingView>, folded: boolean) {
    if (folded) this.unfolded.delete(day.id);
    else this.unfolded.add(day.id);
    this.changed();
  }
}
