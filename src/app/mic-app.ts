// The app's one screen.

import { css, html, LitElement, nothing, type TemplateResult } from 'lit';
import { errorText } from '../core/errorText';
import { lengthText } from '../core/markdown';
import { recordingKey } from '../core/partsStore';
import type { Progress, Target } from '../core/pipeline';
import { overlappingFiles } from '../core/sessionGrouper';
import { browserDeps, isSupported, loadKey, pickFolder, reconnectFolder, rememberedFolder, saveKey, ScreenLock, type FolderKind } from './browser';
import { AppModel, type Job, type MicDir, type RecordingView, type Unsaved } from './model';
import type { DraftRecording, RecordingStatus } from './topics';
import { updates } from './updates';

const FOLDERS = {
  mic: { noun: 'recordings folder', title: 'Recordings', hint: 'The microphone, or a folder with its WAV files. Opened read-only.' },
  workspace: { noun: 'transcripts folder', title: 'Transcripts', hint: 'The Markdown files are written here, for example into a local Git folder.' },
} as const;

const STATUS: Record<RecordingStatus, string> = { pending: 'Not transcribed', transcribed: 'Transcribed', notes: 'Transcribed, parts missing' };

const day = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });

function progressText(p: Progress | undefined): string {
  if (!p) return 'Starting';
  if (p.step === 'writing') return 'Writing the transcript';
  const what = p.step === 'encoding' ? 'Compressing' : 'Transcribing';
  const where = p.recordings > 1 ? `Recording ${p.recording} of ${p.recordings}: ` : '';
  return `${where}${what} part ${p.chunk} of ${p.of}${p.extra ? ' again, for a stretch Gemini left out' : ''}`;
}

/** How much of the topic is done, from 0 to 1. */
function progressValue(p: Progress | undefined): number {
  if (!p) return 0;
  if (p.step === 'writing') return 1;
  return (p.recording - 1 + (p.chunk - 1 + (p.step === 'transcribing' ? 0.5 : 0)) / p.of) / p.recordings;
}

/** What happens to the transcript that covers a recording when the recording is transcribed again. */
const QUESTION: Record<Target['kind'], { text: (fileName: string) => string; yes: string }> = {
  replaceSection: { text: (f) => `This recording is in ${f}. Transcribing it again replaces its section there and discards any edits in that section.`, yes: 'Replace it' },
  replaceFile: { text: (f) => `This recording is in ${f}. Transcribing it again replaces that file and discards any edits in it.`, yes: 'Replace it' },
  extend: { text: (f) => `${f} already lists a file of this topic and stays as it is. The topic’s recordings are sent again.`, yes: 'Send them again' },
  new: { text: (f) => `${f} already lists a file of this recording and stays as it is. The recording is sent again, and the new transcript gets a file of its own.`, yes: 'Transcribe into a new file' },
};

/** The question about a new file when the transcript that covered the recording does not have it. */
const WITHOUT_IT = {
  absent: (f: string) => `${f} is not in the transcripts folder. The recording is sent again into a new file.`,
  dropped: (f: string) => `${f} no longer has this recording and stays as it is. The recording is sent again into a new file.`,
};

function retryText(r: NonNullable<Job['retry']>): string {
  if (r.running) return `Attempt ${r.attempt} of ${r.of} is running.`;
  const why = r.status === undefined ? 'No connection to Gemini' : r.status === 429 ? 'Gemini’s request limit is reached' : r.status === 503 ? 'Gemini is busy' : `Gemini answered with error ${r.status}`;
  return `${why}. Waiting ${lengthText(r.waitMs / 1000)}, then attempt ${r.attempt} of ${r.of}.`;
}

const startText = ({ startedAtMs }: { startedAtMs: number }) => `${day.format(startedAtMs)}, ${time.format(startedAtMs)}`;

const recordingKeys = (u: Unsaved) => u.transcript.recordings.map((r) => recordingKey(r.files));

function keptText({ finished, untilClosed }: ReturnType<AppModel['keptParts']>): string {
  const parts = `${finished} finished ${finished === 1 ? 'part is' : 'parts are'} kept`;
  return `${parts}${untilClosed ? ' only until you close this tab, because the browser could not store them' : ''}. Transcribing again continues from there.`;
}

/**
 * The handler of a button that answers a question. Ignores the second click of a double-click: it was meant for the
 * button that stood here before the question appeared.
 */
const answer = (run: () => void) => (e: MouseEvent) => {
  if (e.detail < 2) run();
};

export class MicApp extends LitElement {
  private readonly model = new AppModel(browserDeps());
  private readonly screenLock = new ScreenLock();
  /** Remembered folders the browser has not allowed again yet. */
  private waiting: Partial<Record<FolderKind, FileSystemDirectoryHandle>> = {};
  private folderError?: string;

  override connectedCallback() {
    super.connectedCallback();
    this.model.addEventListener('change', this.onChange);
    updates.watch(this.model);
    window.addEventListener('beforeunload', this.onLeave);
    if (isSupported()) void this.restore();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.model.removeEventListener('change', this.onChange);
    window.removeEventListener('beforeunload', this.onLeave);
    this.screenLock.set(false);
  }

  private onChange = () => {
    this.screenLock.set(this.model.busy);
    this.requestUpdate();
  };

  /** The browser then asks before closing the tab. */
  private onLeave = (e: BeforeUnloadEvent) => {
    if (this.model.wouldLose) e.preventDefault();
  };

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

  override render() {
    if (!isSupported()) return html`<main><h1>Mic-to-Markdown</h1><p class="error">This browser cannot open folders. Use Chrome or Edge on a computer.</p></main>`;
    return html`
      <main>
        <h1>Mic-to-Markdown</h1>
        <p class="lead">Turns microphone recordings into Markdown transcripts. The audio goes from this browser straight to Google’s Gemini, and nowhere else.</p>
        <section class="setup">
          ${this.folder('mic')} ${this.folder('workspace')}
          <div class="card">
            <label for="key">Gemini API key</label>
            <input id="key" type="password" autocomplete="off" spellcheck="false" .value=${loadKey()} @input=${(e: InputEvent) => saveKey((e.target as HTMLInputElement).value.trim())} />
            <p class="hint">Kept in this browser only. <a href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">Get a key</a></p>
          </div>
        </section>
        ${this.folderError ? html`<p class="error" role="alert">${this.folderError}</p>` : nothing} ${this.list()}
      </main>
    `;
  }

  private folder(kind: FolderKind): TemplateResult {
    const { noun, title, hint } = FOLDERS[kind];
    const open = this.model[kind] as unknown as FileSystemDirectoryHandle | undefined;
    const waiting = this.waiting[kind];
    return html`
      <div class="card">
        <h2>${title}</h2>
        ${open || waiting ? html`<p class="folder">${(open ?? waiting)!.name}</p>` : nothing}
        <p class="hint">${hint}</p>
        <div class="actions">
          ${waiting ? html`<button class="primary" @click=${() => this.connect(kind, 'reconnect')}>Reconnect ${noun}</button>` : nothing}
          <button class=${open || waiting ? '' : 'primary'} ?disabled=${this.model.busy} @click=${() => this.connect(kind, 'pick')}>${open || waiting ? 'Change' : 'Choose'} ${noun}</button>
        </div>
      </div>
    `;
  }

  private list(): TemplateResult | typeof nothing {
    const m = this.model;
    if (!m.mic) return nothing;
    const recordings = m.recordings;
    const listed = new Set(recordings.map((r) => r.key));
    const unsaved = [...m.unsaved].map(([key, u]) => ({ key, u, recordings: recordingKeys(u) }));
    const missing = m.scanned && !m.scanError ? m.topics.flatMap((t) => (t.kind === 'draft' ? t.missing : [])) : [];
    return html`
      <section>
        <div class="bar">
          <h2>Recordings</h2>
          <button ?disabled=${m.scanning} @click=${() => m.scan()}>${m.scanning ? 'Reading the folder' : 'Read the folder again'}</button>
        </div>
        ${m.scanError ? html`<p class="error" role="alert">The recordings folder could not be read: ${m.scanError}</p>` : nothing}
        ${[...(m.draftsError ? [m.draftsError] : []), ...m.statusErrors].map((e) => html`<p class="error" role="alert">${e}</p>`)}
        ${m.scanned && recordings.length === 0 ? html`<p>No WAV recordings in this folder.</p>` : nothing}
        <ul class="recordings">
          ${unsaved
            .filter((x) => !x.recordings.some((k) => listed.has(k)))
            .map(
              ({ key, u }) => html`
                <li class="card">
                  <h3>${startText(u.transcript.recordings[0]!)}</h3>
                  <p class="hint">This recording is no longer in the list, or its files have changed.</p>
                  ${this.unsaved(key, u)}
                </li>
              `,
            )}
          ${missing.filter((r) => !unsaved.some((x) => x.recordings.includes(r.key))).map((r) => this.missing(r))}
          ${recordings.map((r) => this.recording(r, unsaved.find((x) => x.recordings.includes(r.key))))}
        </ul>
        ${m.unreadable.length
          ? html`<details>
              <summary>${m.unreadable.length} ${m.unreadable.length === 1 ? 'file or folder' : 'files or folders'} left out</summary>
              <ul>
                ${m.unreadable.map((f) => html`<li>${f.name}: ${f.reason}</li>`)}
              </ul>
            </details>`
          : nothing}
      </section>
    `;
  }

  /** A recording that was to be transcribed and is no longer in the folder. */
  private missing(r: DraftRecording): TemplateResult {
    return html`
      <li class="card">
        <h3>${startText(r)}</h3>
        <p class="hint">${lengthText(r.durationSec)}</p>
        <p class="warning">This recording is not on the microphone, or its file has changed. It can be transcribed when it is back.</p>
        <div class="actions"><button @click=${() => this.model.unassign([r.key])}>Remove it from the list</button></div>
      </li>
    `;
  }

  private recording({ key, session: s, status, outputFile }: RecordingView, unsaved: { key: string; u: Unsaved } | undefined): TemplateResult {
    const m = this.model;
    const { id, job } = m.jobOf(key) ?? {};
    const active = job?.state === 'queued' || job?.state === 'running';
    const seconds = s.files.reduce((sum, f) => sum + f.durationSec, 0);
    const kept = m.keptParts(key);
    const overlapping = overlappingFiles(s);
    return html`
      <li class="card">
        <div class="bar">
          <div>
            <h3>${startText(s)} to ${time.format(s.endedAtMs)}</h3>
            <p class="hint">${lengthText(seconds)}, ${s.files.length} ${s.files.length === 1 ? 'file' : 'files'}</p>
          </div>
          ${active ? nothing : html`<span class="status ${status}">${STATUS[status]}</span>`}
        </div>
        ${overlapping.length ? html`<p class="warning">These files overlap in time, so what they share is transcribed more than once: ${overlapping.join(', ')}</p>` : nothing}
        ${job ? this.job(id!, job) : nothing}
        ${unsaved && !active ? this.unsaved(unsaved.key, unsaved.u) : nothing}
        ${kept.finished && !unsaved && !active ? html`<p class="hint">${keptText(kept)}</p>` : nothing}
        ${status !== 'pending' && outputFile && !active ? html`<p class="folder">${outputFile}</p>` : nothing}
        ${active || job?.state === 'exists'
          ? nothing
          : html`<div class="actions">
              <button class=${status === 'pending' && !unsaved ? 'primary' : ''} ?disabled=${!m.canTranscribe(key)} @click=${() => m.transcribeRecordings([key])}>${status === 'pending' ? 'Transcribe' : 'Transcribe again'}</button>
            </div>`}
        <details>
          <summary>Files</summary>
          <ul>
            ${s.files.map((f) => html`<li>${f.name} (${lengthText(f.durationSec)}, ${(f.sizeBytes / 1e6).toFixed(1)} MB)</li>`)}
          </ul>
        </details>
      </li>
    `;
  }

  private job(id: string, job: Job): TemplateResult | typeof nothing {
    switch (job.state) {
      case 'queued':
      case 'running': {
        return html`
          <div aria-live="polite">
            <progress max="1" .value=${progressValue(job.progress)}></progress>
            <p>${job.state === 'queued' ? 'Waiting for the transcription before it' : progressText(job.progress)}</p>
            ${job.retry ? html`<p class="hint">${retryText(job.retry)}</p>` : nothing}
            ${job.state === 'running' ? html`<p class="hint">Keep this tab in front and the computer plugged in until the transcript is written.</p>` : nothing}
          </div>
          <div class="actions"><button ?disabled=${!this.model.canCancel(id)} @click=${() => this.model.cancel(id)}>Cancel</button></div>
        `;
      }
      case 'exists': {
        const { text, yes } = QUESTION[job.question!.kind];
        const why = job.whyNew && job.whyNew !== 'shared' ? WITHOUT_IT[job.whyNew] : text;
        return html`
          <p>${why(job.fileName!)}</p>
          <div class="actions">
            <button @click=${answer(() => this.model.confirm(id))}>${yes}</button>
            <button @click=${() => this.model.dismiss(id)}>Leave it as it is</button>
          </div>
        `;
      }
      case 'cancelled':
        return html`<p class="hint">Cancelled. Nothing was written.</p>`;
      case 'failed':
        return html`<p class="error" role="alert">${job.error}</p>`;
      case 'done':
        return nothing;
    }
  }

  private unsaved(key: string, u: Unsaved): TemplateResult {
    const { target } = u.transcript;
    const { fileName } = this.model.asFile(key)!;
    const meantFor = target.kind === 'new' ? undefined : target.fileName;
    const canSave = this.model.canSave(key);
    return html`
      ${u.error ? html`<p class="error" role="alert">${u.error}</p>` : nothing}
      <p>
        ${u.downloaded
          ? `${fileName} was downloaded. It is not in the transcripts folder.`
          : meantFor
            ? `The transcript is finished but not in ${meantFor}. It is kept only until you close this tab. A new file leaves ${meantFor} as it is.`
            : `The transcript is finished but not saved. ${fileName} is kept only until you close this tab.`}
      </p>
      <div class="actions">
        <button class="primary" ?disabled=${!canSave} @click=${() => this.model.saveAgain(key)}>Save again</button>
        ${meantFor ? html`<button ?disabled=${!canSave} @click=${() => this.model.saveAgain(key, { asNew: true })}>Save as a new file</button>` : nothing}
        <button @click=${() => this.download(key)}>Download it</button>
      </div>
    `;
  }

  private download(key: string) {
    const { fileName, text } = this.model.asFile(key)!;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }));
    a.download = fileName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
    this.model.markDownloaded(key);
  }

  static override styles = css`
    :host { display: block; }
    main { max-width: 860px; margin: 0 auto; padding: 32px 16px 64px; }
    h1 { font-size: 1.6rem; margin: 0 0 8px; }
    h2 { font-size: 1.05rem; margin: 0; }
    h3 { font-size: 1rem; margin: 0; }
    p { margin: 6px 0; }
    .lead { margin-bottom: 24px; max-width: 65ch; }
    .hint { color: var(--muted); font-size: 0.875rem; }
    .card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 16px; display: block; }
    .setup { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; margin-bottom: 32px; }
    .folder { font-weight: 600; overflow-wrap: anywhere; }
    .bar { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; flex-wrap: wrap; }
    .recordings { list-style: none; padding: 0; margin: 12px 0; display: grid; gap: 12px; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 10px 0; }
    .status { font-size: 0.875rem; white-space: nowrap; color: var(--muted); }
    .status.transcribed { color: var(--good); font-weight: 600; }
    .status.notes { color: var(--warn); font-weight: 600; }
    .error { color: var(--bad); overflow-wrap: anywhere; }
    .warning { color: var(--warn); overflow-wrap: anywhere; }
    label { font-weight: 600; font-size: 1.05rem; display: block; }
    input { font: inherit; width: 100%; box-sizing: border-box; margin: 8px 0 4px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 6px; background: var(--page); color: inherit; }
    button { font: inherit; padding: 7px 14px; border-radius: 6px; border: 1px solid var(--line); background: var(--card); color: inherit; cursor: pointer; }
    button.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
    button:disabled { opacity: 0.5; cursor: default; }
    button:focus-visible, input:focus-visible, summary:focus-visible, a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    progress { width: 100%; accent-color: var(--accent); }
    summary { cursor: pointer; color: var(--muted); font-size: 0.875rem; }
    details ul { font-size: 0.875rem; padding-left: 20px; overflow-wrap: anywhere; }
    a { color: var(--accent); }
  `;
}

customElements.define('mic-app', MicApp);
