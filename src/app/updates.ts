// Offers a new version of the app and loads it when the user says so, never during a transcription.
//
// The service worker keeps the app's files, so a new version downloads beside the running one and waits.
// `virtual:pwa-register` of vite-plugin-pwa is not used here: it reloads every open tab as soon as one of them
// accepts the new version, and with it a tab that is transcribing. Here only the tab whose button was clicked
// reloads; the others keep running the version they have and keep offering the new one.

import type { AppModel } from './model';

type App = EventTarget & Pick<AppModel, 'busy' | 'jobs' | 'unsaved'>;

export class Updates extends EventTarget {
  /** A new version is downloaded; a reload through `apply` starts it. */
  ready = false;

  private registration?: ServiceWorkerRegistration;
  private app?: App;

  constructor(private readonly reload: () => void) {
    super();
  }

  /** The app whose jobs must not be interrupted. */
  watch(app: App) {
    this.app?.removeEventListener('change', this.changed);
    this.app = app;
    app.addEventListener('change', this.changed);
  }

  get jobRunning(): boolean {
    // A session is `queued` for a moment before the model is busy, while it looks for an existing transcript.
    return !!this.app && (this.app.busy || [...this.app.jobs.values()].some((j) => j.state === 'queued'));
  }

  /** A transcript that could not be written exists only in this page, so a reload loses it. */
  get unsavedTranscript(): boolean {
    return !!this.app && [...this.app.unsaved.values()].some((u) => !u.downloaded);
  }

  async register(container: Pick<ServiceWorkerContainer, 'register'>, url: string): Promise<void> {
    try {
      const reg = (this.registration = await container.register(url));
      if (reg.waiting && reg.active) this.offer();
      if (reg.installing) this.follow(reg, reg.installing);
      reg.addEventListener('updatefound', () => this.follow(reg, reg.installing!));
    } catch (e) {
      // Without the worker the app still runs, only not offline.
      console.warn('The app could not be stored for offline use.', e);
    }
  }

  /** Looks for a new version now. The browser does it by itself only when the page is opened. */
  async check(): Promise<void> {
    await this.registration?.update().catch(() => {}); // offline, for example
  }

  /** Starts the new version, unless a job is running. */
  async apply(): Promise<void> {
    if (!this.ready || this.jobRunning) return;
    const worker = this.registration?.waiting;
    if (worker) {
      // The old worker answers a reload until the new one is active. There is nothing to wait for when another
      // tab has activated it already.
      const settled = new Promise<void>((resolve) =>
        worker.addEventListener('statechange', () => {
          if (worker.state === 'activated' || worker.state === 'redundant') resolve();
        }),
      );
      worker.postMessage({ type: 'SKIP_WAITING' });
      await settled;
    }
    if (!this.jobRunning) this.reload();
  }

  private follow(reg: ServiceWorkerRegistration, worker: ServiceWorker) {
    worker.addEventListener('statechange', () => {
      // Without an active worker this is the first visit's own version.
      if (worker.state === 'installed' && reg.active) this.offer();
    });
  }

  private offer() {
    this.ready = true;
    this.changed();
  }

  private changed = () => void this.dispatchEvent(new Event('change'));
}

export const updates = new Updates(() => location.reload());
