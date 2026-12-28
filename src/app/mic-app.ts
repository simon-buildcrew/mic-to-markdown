// The app's one screen: folders, key and messages, and below them the parts that show recordings and topics.

import { css, html, LitElement, nothing, type TemplateResult } from 'lit';
import { errorText } from '../core/errorText';
import { spanOf } from '../core/sessionGrouper';
import { browserDeps, browserFileActions, isSupported, loadKey, pickFolder, reconnectFolder, rememberedFolder, saveKey, ScreenLock, type FolderKind } from './browser';
import './day-lanes';
import type { DayLanes } from './day-lanes';
import { AppModel, type MicDir } from './model';
import { listStyles, recordingList } from './recording-list';
import { Screen } from './screen';
import { barStyles, selectionBar } from './selection-bar';
import { shared } from './styles';
import { plural, spanText } from './texts';
import { jobView, otherTranscripts, topicList, topicStyles, unsavedView, whenText } from './topic-list';
import { updates } from './updates';

const FOLDERS = {
  mic: { noun: 'recordings folder', title: 'Recordings', hint: 'The microphone, or a folder with its WAV files. Opened read-only.' },
  workspace: { noun: 'transcripts folder', title: 'Transcripts', hint: 'The Markdown files are written here, for example into a local Git folder.' },
} as const;

/** The breaks that the slider offers, in minutes. */
const BREAKS = [5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 360];

const TEST_LINK = html`<p class="hint">On a phone? <a href="device-test.html" target="_blank">Test whether this device can do it</a></p>`;

/** Below this width the days are a list instead of lanes. */
const NARROW = '(max-width: 699.98px)';

const isTyping = (e: Event) => e.composedPath()[0] instanceof HTMLInputElement && (e.composedPath()[0] as HTMLInputElement).type !== 'checkbox';

export class MicApp extends LitElement {
  private readonly model = new AppModel(browserDeps());
  private readonly view = new Screen(this.model, () => this.requestUpdate(), browserFileActions());
  private readonly screenLock = new ScreenLock();
  /** Remembered folders the browser has not allowed again yet. */
  private waiting: Partial<Record<FolderKind, FileSystemDirectoryHandle>> = {};
  private folderError?: string;
  /** The key counts once its field has lost the focus, so that the field does not go while the user types. */
  private hasKey = loadKey() !== '';
  /** The user has opened the folders and the key again. */
  private setupOpen = false;
  private readonly narrow = matchMedia(NARROW);
  private readonly barSize = new ResizeObserver(([bar]) => {
    this.style.setProperty('--bar-height', `${bar!.borderBoxSize[0]!.blockSize}px`);
    this.reveal();
  });
  /** The bar had the focus before the current update. */
  private barHadFocus = false;
  /** The list of the topics had it. */
  private topicsHadFocus = false;

  override connectedCallback() {
    super.connectedCallback();
    this.model.addEventListener('change', this.onChange);
    updates.watch(this.model);
    window.addEventListener('beforeunload', this.onLeave);
    window.addEventListener('keydown', this.onKey);
    this.narrow.addEventListener('change', this.onWidth);
    if (isSupported()) void this.restore();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.model.removeEventListener('change', this.onChange);
    window.removeEventListener('beforeunload', this.onLeave);
    window.removeEventListener('keydown', this.onKey);
    this.narrow.removeEventListener('change', this.onWidth);
    this.barSize.disconnect();
    this.view.player.stop();
    this.screenLock.set(false);
  }

  private onChange = () => {
    this.screenLock.set(this.model.busy);
    this.requestUpdate();
  };

  private onWidth = () => this.requestUpdate();

  /** The browser then asks before closing the tab. */
  private onLeave = (e: BeforeUnloadEvent) => {
    if (this.model.wouldLose) e.preventDefault();
  };

  private onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      const { activeElement } = this.renderRoot as ShadowRoot;
      const inBar = !!activeElement?.closest('#bar');
      // A name that is being typed counts only when its field loses the focus.
      if (inBar) (activeElement as HTMLElement).blur();
      if (this.isBarOpen) this.view.clear();
      else this.view.player.stop();
      if (inBar) this.focusRecordings();
    } else if (e.key.toLowerCase() === 'z' && (e.ctrlKey || e.metaKey) && !e.shiftKey && !isTyping(e)) {
      e.preventDefault();
      this.view.undo();
    }
  };

  private get isBarOpen(): boolean {
    return this.view.selection.keys.size > 0 || this.view.openTopic !== undefined;
  }

  /** The recording in its lane or list, unless its day is folded. */
  private find(key: string | undefined): HTMLElement | undefined {
    const lanes = this.renderRoot.querySelector<DayLanes>('day-lanes');
    return lanes ? lanes.block(key) : [...this.renderRoot.querySelectorAll<HTMLElement>('.recording')].find((r) => r.dataset.key === key);
  }

  /** Puts the focus back to the recording that was pressed last. */
  private focusRecordings() {
    const last = this.find(this.view.lastKey);
    if (last) (last.querySelector('input') ?? last).focus();
    else this.renderRoot.querySelector<HTMLElement>('#recordings')?.focus({ preventScroll: true });
  }

  /** Scrolls up what the bar is about when the bar has covered it. */
  private reveal() {
    if (!this.isBarOpen) return;
    const { selection, openTopic } = this.view;
    const key = selection.keys.size ? selection.anchor : openTopic?.recordings.find((r) => !r.isMissing)?.key;
    const recording = this.find(key);
    if (!recording) return;
    const bar = this.renderRoot.querySelector('#bar')!.getBoundingClientRect().top;
    const { top, bottom } = recording.getBoundingClientRect();
    // One that is not in sight was not chosen in the lanes, and the page stays where it is.
    if (bottom > bar && top < window.innerHeight) recording.scrollIntoView({ block: 'nearest' });
  }

  private async restore() {
    // The target folder first, so the first scan can already take statuses from its transcripts.
    for (const kind of ['workspace', 'mic'] as const) {
      const found = await rememberedFolder(kind).catch(() => null);
      if (found?.granted) this.use(kind, found.handle);
      else if (found) this.waiting[kind] = found.handle;
    }
    this.requestUpdate();
  }

  private use(kind: FolderKind, handle: FileSystemDirectoryHandle) {
    delete this.waiting[kind];
    if (kind === 'mic') this.model.setMic(handle as unknown as MicDir);
    else this.model.setWorkspace(handle as unknown as MicDir);
    void this.model.scan();
  }

  private async connect(kind: FolderKind, how: 'pick' | 'reconnect') {
    this.folderError = undefined;
    try {
      const known = this.waiting[kind];
      const handle = how === 'pick' ? await pickFolder(kind) : known && (await reconnectFolder(kind, known)) ? known : null;
      if (handle) this.use(kind, handle);
    } catch (e) {
      this.folderError = errorText(e);
    }
    this.requestUpdate();
  }

  protected override willUpdate() {
    this.view.refresh();
    const bar = this.renderRoot.querySelector('#bar');
    const { activeElement } = this.renderRoot as ShadowRoot;
    this.barHadFocus = !!bar?.contains(activeElement);
    this.topicsHadFocus = !!activeElement?.closest('.topics');
  }

  protected override updated() {
    const root = this.renderRoot as ShadowRoot;
    const bar = root.querySelector<HTMLElement>('#bar');
    if (!bar) return;
    this.barSize.observe(bar);
    const { focus } = this.view;
    this.view.focus = undefined;
    if (this.topicsHadFocus && !root.activeElement) {
      // The focus was on a button that went with its recording or topic.
      const topics = root.querySelector<HTMLElement>('#topics');
      if (topics) topics.focus({ preventScroll: true });
      else this.focusRecordings();
    } else if (!this.isBarOpen) {
      // The focus was on a button of the bar that is gone.
      if (this.barHadFocus && !bar.contains(root.activeElement)) this.focusRecordings();
    } else if (focus === 'name') {
      // With a finger the keyboard would cover the recordings. A transcribed recording has no name to type.
      const field = matchMedia('(pointer: fine)').matches ? bar.querySelector<HTMLInputElement>('.name') : null;
      (field ?? bar).focus();
    } else if (focus || (this.barHadFocus && !bar.contains(root.activeElement))) bar.focus();
  }

  override render() {
    if (!isSupported()) return html`<main><h1>Mic-to-Markdown</h1><p class="error">This browser cannot open folders. Use Chrome or Edge on a computer.</p>${TEST_LINK}</main>`;
    const isSetUp = !!this.model.mic && !!this.model.workspace && this.hasKey;
    return html`
      <main>
        <div class="top">
          <h1>Mic-to-Markdown</h1>
          ${isSetUp && !this.setupOpen
            ? html`<p class="hint">Recordings from <b>${this.nameOf('mic')}</b>. Transcripts go to <b>${this.nameOf('workspace')}</b>. Gemini key saved. <button class="quiet" @click=${() => this.toggleSetup(true)}>Change</button></p>`
            : html`<p class="hint">Turns microphone recordings into Markdown transcripts. The audio goes from this browser straight to Google’s Gemini, and nowhere else.</p>`}
        </div>
        ${isSetUp && !this.setupOpen ? nothing : this.setup(isSetUp)} ${this.folderError ? html`<p class="error" role="alert">${this.folderError}</p>` : nothing} ${this.recordings()} ${otherTranscripts(this.view)}
      </main>
      ${selectionBar(this.view)}
      <p class="sr" role="status">${this.view.said}</p>
    `;
  }

  private nameOf(kind: FolderKind): string | undefined {
    return ((this.model[kind] ?? this.waiting[kind]) as unknown as FileSystemDirectoryHandle | undefined)?.name;
  }

  private toggleSetup(open: boolean) {
    this.setupOpen = open;
    this.requestUpdate();
  }

  private setup(isSetUp: boolean): TemplateResult {
    return html`
      <section class="setup" aria-label="Folders and key">
        ${this.folder('mic')} ${this.folder('workspace')}
        <div class="card">
          <label for="key">Gemini API key</label>
          <input
            id="key"
            type="password"
            autocomplete="off"
            spellcheck="false"
            .value=${loadKey()}
            @input=${(e: InputEvent) => saveKey((e.target as HTMLInputElement).value.trim())}
            @blur=${this.onKeyEntered}
            @keydown=${(e: KeyboardEvent) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          />
          <p class="hint">Kept in this browser only. <a href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">Get a key</a></p>
        </div>
        ${isSetUp ? html`<div><button @click=${() => this.toggleSetup(false)}>Done</button></div>` : nothing}
        ${TEST_LINK}
      </section>
    `;
  }

  /** Waits for the end of a click that took the focus: when the cards went under the pointer, the click would miss. */
  private onKeyEntered = () => setTimeout(() => {
    this.hasKey = loadKey() !== '';
    this.requestUpdate();
  }, 200);

  private folder(kind: FolderKind): TemplateResult {
    const { noun, title, hint } = FOLDERS[kind];
    const name = this.nameOf(kind);
    const waiting = !!this.waiting[kind];
    return html`
      <div class="card">
        <h2>${title}</h2>
        ${name ? html`<p class="folder">${name}</p>` : nothing}
        <p class="hint">${hint}</p>
        <div class="actions">
          ${waiting ? html`<button class="primary" @click=${() => this.connect(kind, 'reconnect')}>Reconnect ${noun}</button>` : nothing}
          <button class=${name ? '' : 'primary'} ?disabled=${this.model.busy} @click=${() => this.connect(kind, 'pick')}>${name ? 'Change' : 'Choose'} ${noun}</button>
        </div>
      </div>
    `;
  }

  private recordings(): TemplateResult | typeof nothing {
    const m = this.model;
    const s = this.view;
    const errors = [...(m.draftsError ? [m.draftsError] : []), ...m.statusErrors].map((e) => html`<p class="error" role="alert">${e}</p>`);
    if (!m.mic) return html`${errors}`;
    const listed = s.recordings.length > 0;
    const homeless = s.unsavedOf(undefined);
    return html`
      <section aria-labelledby="recordings">
        <div class="tools">
          <h2 id="recordings" tabindex="-1">Recordings</h2>
          ${listed ? this.slider() : nothing}
          <div class="actions">
            <button ?disabled=${!m.canUndo} @click=${() => s.undo()}>Undo</button>
            <button ?disabled=${m.scanning} @click=${() => m.scan()}>${m.scanning ? 'Reading the folder' : 'Read the folder again'}</button>
          </div>
        </div>
        ${m.scanError ? html`<p class="error" role="alert">The recordings folder could not be read: ${m.scanError}</p>` : nothing}
        ${errors}
        ${s.homelessJobs.map(([id, job]) => {
          const spans = job.recordings.flatMap((k) => s.recording(k)?.session ?? []).map(spanOf);
          return html`<div class="card homeless"><h3>${spans.length ? whenText(spans) : id}</h3>${jobView(s, id, job)}</div>`;
        })}
        ${homeless.map(([key, u]) => {
          const spans = u.transcript.recordings.map(spanOf);
          return html`<div class="card homeless">
            <h3>${whenText(spans)}</h3>
            <p class="hint">${spans.length === 1 ? 'This recording is no longer in a topic or in the folder, or its files have changed.' : 'These recordings are no longer in a topic or in the folder, or their files have changed.'}</p>
            ${unsavedView(s, key, u)}
          </div>`;
        })}
        ${m.scanned && !listed ? html`<p>No WAV recordings in this folder.</p>` : nothing}
        ${listed ? (this.narrow.matches ? recordingList(s) : html`<day-lanes .screen=${s} .version=${s.version}></day-lanes>`) : nothing}
        ${m.unreadable.length
          ? html`<details class="unreadable">
              <summary>${plural(m.unreadable.length, 'file or folder', 'files or folders')} left out</summary>
              <ul>
                ${m.unreadable.map((f) => html`<li>${f.name}: ${f.reason}</li>`)}
              </ul>
            </details>`
          : nothing}
      </section>
      ${topicList(s)}
    `;
  }

  private slider(): TemplateResult {
    const { model: m, view: s } = this;
    const nearest = BREAKS.reduce((best, b, i) => (Math.abs(b - m.breakMin) < Math.abs(BREAKS[best]! - m.breakMin) ? i : best), 0);
    const text = spanText(m.breakMin * 60);
    return html`<div class="break">
      <label for="break">New group after a break of <b>${text}</b></label>
      <input id="break" type="range" min="0" max=${BREAKS.length - 1} step="1" .value=${String(nearest)} aria-valuetext=${text} @input=${(e: InputEvent) => m.setBreakMin(BREAKS[Number((e.target as HTMLInputElement).value)]!)} />
      <span class="hint">${s.groups.length ? plural(s.groups.length, 'suggested group') : 'No suggested groups'}</span>
    </div>`;
  }

  static override styles = [
    shared,
    listStyles,
    topicStyles,
    barStyles,
    css`
      :host { display: block; isolation: isolate; }
      main { max-width: 1480px; margin: 0 auto; padding: 20px 20px calc(var(--bar-height, 0px) + 32px); display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; }
      h1 { font-size: 1.35rem; }
      .top { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 20px; }
      .top p { max-width: 75ch; }
      .top button { min-height: 0; }
      .setup { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; }
      .setup .card { display: grid; gap: 6px; align-content: start; }
      .setup label { font-weight: 600; font-size: 1.05rem; }
      .setup input { font: inherit; width: 100%; padding: 8px 10px; border: 1px solid var(--line); border-radius: 6px; background: var(--page); color: inherit; }
      .folder { font-weight: 600; overflow-wrap: anywhere; }
      .tools { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 24px; margin-bottom: 8px; }
      .tools .actions { margin-left: auto; }
      .tools button { font-size: 0.875rem; }
      .break { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 14px; font-size: 0.875rem; }
      .break b { display: inline-block; min-width: 3.2em; }
      .break input { width: 200px; accent-color: var(--accent); }
      .homeless { display: grid; gap: 8px; margin: 8px 0; }
      .unreadable { margin-top: 12px; }
      a { color: var(--accent); }
      @media (max-width: 699.98px) {
        main { padding: 14px 16px calc(var(--bar-height, 0px) + 24px); }
        .tools .actions { margin-left: 0; }
        .break { width: 100%; justify-content: space-between; }
        .break input { order: 1; width: 100%; height: 36px; margin: 0; }
      }
    `,
  ];
}

customElements.define('mic-app', MicApp);
