// The rules for loading a new version, with a fake service worker registration. What a real browser does with
// the built worker is tested in tests/built/.

import { describe, expect, it, vi } from 'vitest';
import type { Job, Unsaved } from '../../src/app/model';
import { Updates } from '../../src/app/updates';

class FakeWorker extends EventTarget {
  constructor(
    public state: ServiceWorkerState,
    /** What the worker does when it is told to take over. */
    readonly onSkip: () => void = () => {},
  ) {
    super();
  }
  readonly postMessage = vi.fn(() => this.onSkip());
  become(state: ServiceWorkerState) {
    this.state = state;
    this.dispatchEvent(new Event('statechange'));
  }
}

class FakeRegistration extends EventTarget {
  installing: FakeWorker | null = null;
  waiting: FakeWorker | null = null;
  active: FakeWorker | null = null;
  readonly update = vi.fn(async () => {});

  /** A worker is found, downloads its files and is installed. */
  install(worker = new FakeWorker('installing')) {
    this.find(worker);
    this.finishInstall(worker);
    return worker;
  }
  find(worker = new FakeWorker('installing')) {
    this.installing = worker;
    this.dispatchEvent(new Event('updatefound'));
    return worker;
  }
  finishInstall(worker: FakeWorker) {
    this.installing = null;
    this.waiting = worker;
    worker.become('installed');
  }
  activate(worker: FakeWorker) {
    this.waiting = null;
    this.active = worker;
    worker.become('activating');
    worker.become('activated');
  }
}

class FakeApp extends EventTarget {
  busy = false;
  jobs = new Map<string, Job>();
  unsaved = new Map<string, Unsaved>();
}

async function setup(prepare: (reg: FakeRegistration) => void = (reg) => void (reg.active = new FakeWorker('activated'))) {
  const reg = new FakeRegistration();
  prepare(reg);
  const reload = vi.fn();
  const app = new FakeApp();
  const updates = new Updates(reload);
  updates.watch(app);
  const register = vi.fn(async () => reg as unknown as ServiceWorkerRegistration);
  await updates.register({ register }, '/app/sw.js');
  /** Installs a new version whose worker takes over as soon as it is told to. */
  const newVersion = () => {
    const worker: FakeWorker = new FakeWorker('installing', () => reg.activate(worker));
    return reg.install(worker);
  };
  return { reg, reload, app, updates, register, newVersion };
}

describe('Updates', () => {
  it('offers nothing on the first visit, when the first worker installs', async () => {
    const t = await setup((reg) => void reg.find());
    const first = t.reg.installing!;
    t.reg.finishInstall(first);
    t.reg.activate(first);
    expect(t.updates.ready).toBe(false);
  });

  it('offers a new version once it is completely downloaded, and never reloads by itself', async () => {
    const t = await setup();
    const changed = vi.fn();
    t.updates.addEventListener('change', changed);
    const worker = t.reg.find();
    expect(t.updates.ready).toBe(false);
    t.reg.finishInstall(worker);
    expect(t.updates.ready).toBe(true);
    expect(changed).toHaveBeenCalled();
    expect(worker.postMessage).not.toHaveBeenCalled();
    expect(t.reload).not.toHaveBeenCalled();
  });

  it('offers a version that was already waiting when the page opened', async () => {
    const t = await setup((reg) => {
      reg.active = new FakeWorker('activated');
      reg.waiting = new FakeWorker('installed');
    });
    expect(t.updates.ready).toBe(true);
  });

  it('offers a version that was already being downloaded when the page opened', async () => {
    const t = await setup((reg) => {
      reg.active = new FakeWorker('activated');
      reg.find();
    });
    t.reg.finishInstall(t.reg.installing!);
    expect(t.updates.ready).toBe(true);
  });

  it('activates the new version and reloads when told to', async () => {
    const t = await setup();
    const worker = t.newVersion();
    await t.updates.apply();
    expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'SKIP_WAITING' });
    expect(t.reload).toHaveBeenCalledOnce();
  });

  it('does not reload before the new version is active, or the old one would load again', async () => {
    const t = await setup();
    const worker = t.reg.install();
    const applied = t.updates.apply();
    await Promise.resolve();
    expect(t.reload).not.toHaveBeenCalled();
    t.reg.activate(worker);
    await applied;
    expect(t.reload).toHaveBeenCalledOnce();
  });

  it('neither activates nor reloads while a job is running, and does both afterwards', async () => {
    const t = await setup();
    t.app.busy = true;
    const worker = t.newVersion();
    expect([t.updates.ready, t.updates.jobRunning]).toEqual([true, true]);
    await t.updates.apply();
    expect(worker.postMessage).not.toHaveBeenCalled();
    expect(t.reload).not.toHaveBeenCalled();

    t.app.busy = false;
    await t.updates.apply();
    expect(t.reload).toHaveBeenCalledOnce();
  });

  it('counts a job that is queued but not running yet', async () => {
    const t = await setup();
    t.newVersion();
    t.app.jobs.set('a', { state: 'queued' });
    await t.updates.apply();
    expect(t.reload).not.toHaveBeenCalled();
  });

  it('does not reload when a job started while the new version was activating', async () => {
    const t = await setup();
    const worker = t.reg.install();
    const applied = t.updates.apply();
    t.app.busy = true;
    t.reg.activate(worker);
    await applied;
    expect(t.reload).not.toHaveBeenCalled();
    expect(t.updates.ready).toBe(true);
  });

  it('stays put when another tab activates the new version, and reloads on its own click', async () => {
    const t = await setup();
    t.app.busy = true;
    const worker = t.reg.install();
    t.reg.activate(worker);
    await Promise.resolve();
    expect(t.reload).not.toHaveBeenCalled();
    expect(t.updates.ready).toBe(true);

    t.app.busy = false;
    await t.updates.apply();
    expect(t.reload).toHaveBeenCalledOnce();
  });

  it('announces when a job starts or ends', async () => {
    const t = await setup();
    const changed = vi.fn();
    t.updates.addEventListener('change', changed);
    t.app.dispatchEvent(new Event('change'));
    expect(changed).toHaveBeenCalledOnce();
  });

  it('knows a finished transcript that a reload would lose', async () => {
    const t = await setup();
    expect(t.updates.unsavedTranscript).toBe(false);
    const u: Unsaved = {
      transcript: { sessionId: 'a', startedAtMs: 0, fileName: 'a.md', text: 'Hello', model: 'm', files: [] },
      store: { read: async () => null, write: async () => {} },
    };
    t.app.unsaved.set('a', u);
    expect(t.updates.unsavedTranscript).toBe(true);
    t.app.unsaved.set('a', { ...u, downloaded: true });
    expect(t.updates.unsavedTranscript).toBe(false);
  });

  it('looks for a new version on request, and does not mind being offline', async () => {
    const t = await setup();
    t.reg.update.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await t.updates.check();
    expect(t.reg.update).toHaveBeenCalledOnce();
  });

  it('leaves the app usable when the browser refuses the worker', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const updates = new Updates(vi.fn());
    await updates.register({ register: async () => Promise.reject(new DOMException('no', 'SecurityError')) }, '/app/sw.js');
    await updates.check();
    expect(updates.ready).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
