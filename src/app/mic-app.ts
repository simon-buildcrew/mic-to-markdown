// The app's one screen.

import { css, html, LitElement, nothing, type TemplateResult } from 'lit';
import { errorText } from '../core/errorText';
import type { Progress } from '../core/pipeline';
import { overlappingFiles } from '../core/sessionGrouper';
import { browserDeps, isSupported, loadKey, pickFolder, reconnectFolder, rememberedFolder, saveKey, ScreenLock, type FolderKind } from './browser';
import { AppModel, recordingsKey, type Job, type MicDir, type SessionStatus, type SessionView, type Unsaved } from './model';
import { updates } from './updates';

const FOLDERS = {
  mic: { noun: 'recordings folder', title: 'Recordings', hint: 'The microphone, or a folder with its WAV files. Opened read-only.' },
  workspace: { noun: 'transcripts folder', title: 'Transcripts', hint: 'The Markdown files are written here, for example into a local Git folder.' },
} as const;

const STATUS: Record<SessionStatus, string> = { pending: 'Not transcribed', transcribed: 'Transcribed', notes: 'Transcribed, parts missing' };

const day = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });

function duration(sec: number): string {
  if (sec < 60) return `${Math.round(sec)} s`;
  const min = Math.round(sec / 60);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

function progressText(p: Progress | undefined): string {
  if (!p) return 'Starting';
  if (p.step === 'writing') return 'Writing the transcript';
  const what = p.step === 'encoding' ? 'Compressing' : 'Transcribing';
  return `${what} part ${p.chunk} of ${p.of}${p.extra ? ' again, for a stretch Gemini left out' : ''}`;
}

function retryText(r: NonNullable<Job['retry']>): string {
  if (r.running) return `Attempt ${r.attempt} of ${r.of} is running.`;
  const why = r.status === undefined ? 'No connection to Gemini' : r.status === 429 ? 'Gemini’s request limit is reached' : r.status === 503 ? 'Gemini is busy' : `Gemini answered with error ${r.status}`;
  return `${why}. Waiting ${duration(r.waitMs / 1000)}, then attempt ${r.attempt} of ${r.of}.`;
}

/** The handler of a button that answers a question. The second click of a double-click came before it was read. */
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
    const listed = new Set(m.sessions.map((s) => recordingsKey(s.session)));
    return html`
      <section>
        <div class="bar">
          <h2>Sessions</h2>
          <button ?disabled=${m.scanning} @click=${() => m.scan()}>${m.scanning ? 'Reading the folder' : 'Read the folder again'}</button>
        </div>
        ${m.scanError ? html`<p class="error" role="alert">The recordings folder could not be read: ${m.scanError}</p>` : nothing}
        ${m.statusErrors.map((e) => html`<p class="error" role="alert">${e}</p>`)}
        ${m.scanned && m.sessions.length === 0 ? html`<p>No WAV recordings in this folder.</p>` : nothing}
        <ul class="sessions">
          ${[...m.unsaved]
            .filter(([key]) => !listed.has(key))
            .map(
              ([key, u]) => html`
                <li class="card">
                  <h3>${day.format(u.transcript.startedAtMs)}, ${time.format(u.transcript.startedAtMs)}</h3>
                  <p class="hint">This session is no longer in the list, or its files have changed.</p>
                  ${this.unsaved(key, u)}
                </li>
              `,
            )}
          ${m.sessions.map((s) => this.session(s))}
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

  private session({ session: s, status, outputFile }: SessionView): TemplateResult {
    const job = this.model.jobs.get(s.id);
    const active = job?.state === 'queued' || job?.state === 'running';
    const seconds = s.files.reduce((sum, f) => sum + f.durationSec, 0);
    const key = recordingsKey(s);
    const unsaved = this.model.unsaved.get(key);
    const kept = this.model.keptParts(s);
    const overlapping = overlappingFiles(s);
    return html`
      <li class="card">
        <div class="bar">
          <div>
            <h3>${day.format(s.startedAtMs)}, ${time.format(s.startedAtMs)} to ${time.format(s.endedAtMs)}</h3>
            <p class="hint">${duration(seconds)}, ${s.files.length} ${s.files.length === 1 ? 'file' : 'files'}</p>
          </div>
          ${active ? nothing : html`<span class="status ${status}">${STATUS[status]}</span>`}
        </div>
        ${overlapping.length ? html`<p class="warning">These files overlap in time, so what they share is transcribed more than once: ${overlapping.join(', ')}</p>` : nothing}
        ${job ? this.job(s.id, job) : nothing}
        ${unsaved && !active ? this.unsaved(key, unsaved) : nothing}
        ${kept && !unsaved && !active
          ? html`<p class="hint">${kept} finished ${kept === 1 ? 'part is' : 'parts are'} kept until you close this tab. Transcribing again continues from there.</p>`
          : nothing}
        ${status !== 'pending' && outputFile && !active ? html`<p class="folder">${outputFile}</p>` : nothing}
        ${active || job?.state === 'exists'
          ? nothing
          : html`<div class="actions">
              <button class=${status === 'pending' && !unsaved ? 'primary' : ''} ?disabled=${this.model.isSaving(s.id)} @click=${() => this.model.transcribe(s.id)}>${status === 'pending' ? 'Transcribe' : 'Transcribe again'}</button>
            </div>`}
        <details>
          <summary>Files</summary>
          <ul>
            ${s.files.map((f) => html`<li>${f.name} (${duration(f.durationSec)}, ${(f.sizeBytes / 1e6).toFixed(1)} MB)</li>`)}
          </ul>
        </details>
      </li>
    `;
  }

  private job(id: string, job: Job): TemplateResult | typeof nothing {
    switch (job.state) {
      case 'queued':
      case 'running': {
        const p = job.progress;
        const part = p && p.step !== 'writing' ? (p.chunk - 1 + (p.step === 'transcribing' ? 0.5 : 0)) / p.of : p ? 1 : 0;
        return html`
          <div aria-live="polite">
            <progress max="1" .value=${part}></progress>
            <p>${job.state === 'queued' ? 'Waiting for the session before it' : progressText(p)}</p>
            ${job.retry ? html`<p class="hint">${retryText(job.retry)}</p>` : nothing}
            ${job.state === 'running' ? html`<p class="hint">Keep this tab in front and the computer plugged in until the transcript is written.</p>` : nothing}
          </div>
          <div class="actions"><button ?disabled=${!this.model.canCancel(id)} @click=${() => this.model.cancel(id)}>Cancel</button></div>
        `;
      }
      case 'exists':
        return html`
          <p>${job.fileName} is already in the transcripts folder. Replacing it discards any edits in it.</p>
          <div class="actions"><button @click=${answer(() => this.model.transcribe(id, { overwrite: true }))}>Replace it</button></div>
        `;
      case 'cancelled':
        return html`<p class="hint">Cancelled. Nothing was written.</p>`;
      case 'failed':
        return html`<p class="error" role="alert">${job.error}</p>`;
      case 'done':
        return nothing;
    }
  }

  private unsaved(key: string, u: Unsaved): TemplateResult {
    const { fileName } = u.transcript;
    const save = () => this.model.saveAgain(key);
    const replace = answer(() => this.model.saveAgain(key, { overwrite: true }));
    return html`
      ${u.error ? html`<p class="error" role="alert">${u.error}</p>` : nothing}
      <p>
        ${u.exists
          ? `The transcript is finished, but ${fileName} is already in the transcripts folder. Replacing it discards any edits in it.`
          : u.downloaded
            ? `${fileName} was downloaded. It is not in the transcripts folder.`
            : `The transcript is finished but not saved. ${fileName} is kept only until you close this tab.`}
      </p>
      <div class="actions">
        <button class="primary" ?disabled=${!this.model.canSave(key)} @click=${u.exists ? replace : save}>${u.exists ? 'Replace it' : 'Save again'}</button>
        <button @click=${() => this.download(key, u)}>Download it</button>
      </div>
    `;
  }

  private download(key: string, { transcript: { fileName, text } }: Unsaved) {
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
    .sessions { list-style: none; padding: 0; margin: 12px 0; display: grid; gap: 12px; }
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
