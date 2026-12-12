import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type {
  HostPowerSnapshot,
  ProductUpdateStatus,
} from '@exawatt/core/desktop-bridge';

/**
 * The updater against doubles of its two boundaries, built from what
 * electron-updater 6.8.9 and Electron's native updater do:
 *
 * - `checkForUpdates()` emits `checking-for-update`, then either answers
 *   (`update-available` / `update-not-available`, and resolves) or emits
 *   `error` and rejects. A request that never settles keeps the same promise
 *   as "the check in progress" for every later call; only ending its request
 *   (`session.closeAllConnections`) settles it, as a failure.
 * - Downloads report through events and the check's separate downloadPromise.
 *   The promise rejects even after an error event, and on cancellation.
 * - The native updater's `checkForUpdates()` returns nothing and answers
 *   with `update-downloaded` or `error`.
 */
const world = vi.hoisted(() => ({
  listeners: new Map<string, (...args: never[]) => void>(),
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  records: [] as Array<[string, Record<string, unknown> | undefined]>,
  sent: [] as unknown[],
  feed: 'latest' as 'latest' | 'newer' | 'offline' | 'stall',
  download: null as Promise<string[]> | null,
  setFeedURL: vi.fn(),
  install: vi.fn(),
  mainDiagnostics: vi.fn(),
  feedCalls: 0,
  feedRequests: 0,
  aborts: 0,
  stalled: null as null | { promise: Promise<never>; end: () => void },
  native: null as null | EventEmitter,
}));

function emit(event: string, ...args: unknown[]): void {
  (world.listeners.get(event) as ((...a: unknown[]) => void) | undefined)?.(
    ...args
  );
}

vi.mock('electron', () => ({
  app: {
    name: 'Orbit',
    isPackaged: true,
    getVersion: () => '1.0.0',
    getPath: () => '/tmp',
  },
  get autoUpdater() {
    return world.native;
  },
  BrowserWindow: { getAllWindows: () => [] },
  session: {
    fromPartition: () => ({
      closeAllConnections: async () => {
        world.aborts += 1;
        world.stalled?.end();
      },
    }),
  },
}));
vi.mock('electron-updater', () => ({
  autoUpdater: {
    on: (event: string, listener: (...args: never[]) => void) =>
      void world.listeners.set(event, listener),
    setFeedURL: world.setFeedURL,
    quitAndInstall: world.install,
    checkForUpdates: () => {
      world.feedCalls += 1;
      if (world.stalled) return world.stalled.promise;
      world.feedRequests += 1;
      emit('checking-for-update');
      if (world.feed === 'stall') {
        let end = () => {};
        const promise = new Promise<never>((_resolve, reject) => {
          end = () => {
            world.stalled = null;
            const error = new Error('net::ERR_ABORTED');
            emit('error', error);
            reject(error);
          };
        });
        world.stalled = { promise, end };
        return promise;
      }
      if (world.feed === 'offline') {
        const error = new Error('net::ERR_INTERNET_DISCONNECTED');
        emit('error', error);
        return Promise.reject(error);
      }
      if (world.feed === 'newer') {
        emit('update-available', { version: '1.1.0' });
        return Promise.resolve({
          isUpdateAvailable: true,
          downloadPromise: world.download,
        });
      }
      emit('update-not-available', { version: '1.0.0' });
      return Promise.resolve({ isUpdateAvailable: false });
    },
  },
}));
vi.mock('electron-updater/out/electronHttpExecutor', () => ({
  NET_SESSION_NAME: 'electron-updater',
}));
vi.mock('./ipc-security', () => ({
  handleTrusted: (channel: string, handler: (...args: unknown[]) => unknown) =>
    void world.handlers.set(channel, handler),
}));
vi.mock('./window-broadcast', () => ({
  broadcastToWindows: (_windows: unknown, _channel: string, status: unknown) =>
    void world.sent.push(status),
}));
vi.mock('./diagnostics-log', () => ({
  createDiagnosticsLog:
    () => (event: string, fields?: Record<string, unknown>) =>
      void world.records.push([event, fields]),
}));

const HOUR = 60 * 60_000;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'exawatt-updater-'));
const original = {
  platform: process.platform,
  resourcesPath: process.resourcesPath,
  test: process.env.EXAWATT_TEST,
};

beforeAll(() => {
  // A packaged, signed build with its feed config: the updater is live.
  fs.writeFileSync(path.join(scratch, 'app-update.yml'), 'provider: generic\n');
  Object.defineProperty(process, 'resourcesPath', {
    value: scratch,
    configurable: true,
  });
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  delete process.env.EXAWATT_TEST;
});
afterAll(() => {
  Object.defineProperty(process, 'resourcesPath', {
    value: original.resourcesPath,
    configurable: true,
  });
  Object.defineProperty(process, 'platform', { value: original.platform });
  if (original.test !== undefined) process.env.EXAWATT_TEST = original.test;
  fs.rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-14T08:00:00Z'));
  vi.resetModules();
  world.listeners.clear();
  world.handlers.clear();
  world.records.length = 0;
  world.sent.length = 0;
  world.feed = 'latest';
  world.download = null;
  world.install.mockReset();
  world.mainDiagnostics.mockReset();
  world.setFeedURL.mockReset();
  world.feedCalls = 0;
  world.feedRequests = 0;
  world.aborts = 0;
  world.stalled = null;
  world.native = Object.assign(new EventEmitter(), {
    checkForUpdates: vi.fn(() => undefined),
  });
});
afterEach(() => {
  vi.useRealTimers();
});

async function updater(options: { shuttingDown?: () => boolean } = {}) {
  const updaterModule = await import('./updater');
  const { UPDATE_CHECK_POLICY, UPDATES_NOT_STARTED_DIALOG } =
    await import('./update-check-scheduler');
  const restartForUpdate = vi.fn(async () => true);
  updaterModule.registerProductUpdater({
    feedUrl: 'https://updates.example.test/macos',
    mainDiagnostics: world.mainDiagnostics,
    countLiveSessions: () => 0,
    restartForUpdate,
    isShuttingDown: options.shuttingDown ?? (() => false),
  });
  const status = () => updaterModule.currentUpdateStatus();
  const dialogs: Array<Record<string, unknown>> = [];
  const checkFromMenu = () =>
    updaterModule.checkForUpdatesFromMenu({
      messageBox: async (_parent, shown) => {
        dialogs.push(shown as unknown as Record<string, unknown>);
        return { response: 0, checkboxChecked: false };
      },
    } as Parameters<typeof updaterModule.checkForUpdatesFromMenu>[0]);
  const restart = (version: string) =>
    world.handlers.get('app:restart-update')!({}, version);
  return {
    ...updaterModule,
    policy: UPDATE_CHECK_POLICY,
    notStartedDialog: UPDATES_NOT_STARTED_DIALOG,
    status,
    dialogs,
    checkFromMenu,
    restart,
    restartForUpdate,
  };
}

const events = () => world.records.map(([event]) => event);
const lastSent = () => world.sent.at(-1) as ProductUpdateStatus;

describe('product update status', () => {
  it('retries registration when the feed could not be configured', async () => {
    world.setFeedURL.mockImplementationOnce(() => {
      throw new Error('feed unavailable');
    });
    await expect(updater()).rejects.toThrow('feed unavailable');
    const loaded = await updater();
    loaded.startProductUpdater(true, null);
    await loaded.checkFromMenu();
    expect(world.setFeedURL).toHaveBeenCalledTimes(2);
    expect(world.feedCalls).toBe(1);
    expect(loaded.restart('1.1.0')).toBe('not-ready');
  });

  it.each([true, false])(
    'observes the separate download rejection (error event: %s)',
    async withEvent => {
      const loaded = await updater();
      let reject!: (reason: Error) => void;
      world.download = new Promise<string[]>((_resolve, fail) => {
        reject = fail;
      });
      world.feed = 'newer';
      loaded.startProductUpdater(true, null);
      await vi.advanceTimersByTimeAsync(loaded.policy.firstCheckMs);
      const error = new Error('download stopped');
      if (withEvent) emit('error', error);
      reject(error);
      await vi.advanceTimersByTimeAsync(0);
      expect(world.mainDiagnostics).toHaveBeenCalledWith(
        'updater.download-failed',
        expect.objectContaining({ message: error.message })
      );
      expect(loaded.status()).toMatchObject({
        phase: 'error',
        error: error.message,
      });
    }
  );

  // BUG-365 (11.4): a menu check before the updater started used to say the
  // copy "was installed directly rather than from a signed release".
  it('says it has not started, which is not a claim about the build', async () => {
    const { status, checkFromMenu, dialogs, notStartedDialog } =
      await updater();

    expect(status()).toMatchObject({
      enabled: false,
      disabledReason: 'not-started',
    });
    await checkFromMenu();
    expect(dialogs).toEqual([{ ...notStartedDialog }]);
    expect(world.feedCalls).toBe(0);
  });

  it('names the build as the reason only once it has read the build', async () => {
    const { startProductUpdater, status, checkFromMenu, dialogs } =
      await updater();
    startProductUpdater(false, null);

    expect(status().disabledReason).toBe('unsigned-delivery');
    await checkFromMenu();
    expect(dialogs).toHaveLength(1);
    expect(String(dialogs[0].detail)).toContain('Orbit 1.0.0');
    expect(world.feedCalls).toBe(0);
  });

  it('shows the first check of a run, then how it ended', async () => {
    const { startProductUpdater, status, policy } = await updater();
    startProductUpdater(true, null);
    expect(status()).toMatchObject({ enabled: true, lastCheck: null });

    await vi.advanceTimersByTimeAsync(policy.firstCheckMs);

    expect(
      world.sent.some(
        sent => (sent as ProductUpdateStatus).phase === 'checking'
      )
    ).toBe(true);
    expect(status()).toMatchObject({
      phase: 'idle',
      availableVersion: '1.0.0',
      ready: null,
      lastCheck: { outcome: 'up-to-date', at: Date.now() },
    });
  });

  // BUG-365 (11.1): the 25-day run. The release is published on day 20.
  it('offers a release published weeks into a run within a day', async () => {
    const { startProductUpdater, status } = await updater();
    startProductUpdater(true, null);
    await vi.advanceTimersByTimeAsync(20 * 24 * HOUR);
    expect(status().phase).toBe('idle');
    const quiet = world.sent.filter(
      sent => (sent as ProductUpdateStatus).phase === 'checking'
    ).length;

    world.feed = 'newer';
    await vi.advanceTimersByTimeAsync(24 * HOUR);

    expect(status()).toMatchObject({
      phase: 'available',
      availableVersion: '1.1.0',
    });
    emit('update-downloaded', { version: '1.1.0' });
    expect(status()).toMatchObject({
      phase: 'downloaded',
      ready: { version: '1.1.0', staged: false },
    });
    // Only the first check of the run was ever shown as "Checking".
    expect(
      world.sent.filter(
        sent => (sent as ProductUpdateStatus).phase === 'checking'
      ).length
    ).toBe(quiet);
  });

  // BUG-365 (11.5): v1 ready, then a failed check replaced Restart to Update
  // with "Update failed".
  it('keeps a ready update ready through a later check that fails', async () => {
    const { startProductUpdater, status, checkFromMenu, dialogs, policy } =
      await updater();
    startProductUpdater(true, null);
    await vi.advanceTimersByTimeAsync(policy.firstCheckMs);
    emit('update-downloaded', { version: '1.1.0' });

    world.feed = 'offline';
    await vi.advanceTimersByTimeAsync(policy.intervalMs);
    expect(status()).toMatchObject({
      phase: 'downloaded',
      error: null,
      ready: { version: '1.1.0', staged: false },
      lastCheck: { outcome: 'failed' },
    });

    await checkFromMenu();
    expect(status()).toMatchObject({
      phase: 'downloaded',
      ready: { version: '1.1.0', staged: false },
    });
    expect(String(dialogs.at(-1)?.message)).toContain('1.1.0');
  });

  it('retries a failed automatic check without a notice, and shows it after a day of failures', async () => {
    const { startProductUpdater, status, policy } = await updater();
    startProductUpdater(true, null);
    await vi.advanceTimersByTimeAsync(policy.firstCheckMs);

    world.feed = 'offline';
    await vi.advanceTimersByTimeAsync(policy.intervalMs);
    expect(status()).toMatchObject({
      phase: 'idle',
      lastCheck: { outcome: 'failed' },
    });
    expect(events()).toContain('updater.check-finished');

    // Still quiet most of a day in; shown by the first failure past a day.
    await vi.advanceTimersByTimeAsync(20 * HOUR);
    expect(status().phase).toBe('idle');
    await vi.advanceTimersByTimeAsync(8 * HOUR);
    expect(status()).toMatchObject({
      phase: 'error',
      error: 'net::ERR_INTERNET_DISCONNECTED',
    });

    // The feed answers again: the failure was about checking, and is over.
    world.feed = 'latest';
    await vi.advanceTimersByTimeAsync(policy.intervalMs);
    expect(status()).toMatchObject({ phase: 'idle', error: null });
  });

  it('clears a failed launch check once a retry answers', async () => {
    const { startProductUpdater, status, policy } = await updater();
    world.feed = 'offline';
    startProductUpdater(true, null);
    await vi.advanceTimersByTimeAsync(policy.firstCheckMs);
    expect(status()).toMatchObject({ phase: 'error' });

    world.feed = 'latest';
    await vi.advanceTimersByTimeAsync(policy.retryMs[0]);
    expect(status()).toMatchObject({
      phase: 'idle',
      error: null,
      lastCheck: { outcome: 'up-to-date' },
    });
  });

  it('ends a feed request that never answers, so the next check is a new request', async () => {
    const { startProductUpdater, status, policy } = await updater();
    world.feed = 'stall';
    startProductUpdater(true, null);
    await vi.advanceTimersByTimeAsync(policy.firstCheckMs + policy.deadlineMs);

    expect(status().lastCheck).toMatchObject({ outcome: 'timed-out' });
    expect(status()).toMatchObject({ phase: 'error' });
    expect(world.aborts).toBe(1);
    expect(world.stalled).toBeNull();

    world.feed = 'latest';
    await vi.advanceTimersByTimeAsync(policy.retryMs[0]);
    expect(world.feedRequests).toBe(2);
    expect(status()).toMatchObject({
      phase: 'idle',
      lastCheck: { outcome: 'up-to-date' },
    });
  });

  it('checks on wake when a check came due during sleep', async () => {
    const { startProductUpdater, policy } = await updater();
    let wake: (snapshot: HostPowerSnapshot) => void = () => {};
    startProductUpdater(true, null, {
      subscribe: listener => {
        wake = listener;
      },
    });
    await vi.advanceTimersByTimeAsync(policy.firstCheckMs);
    expect(world.feedRequests).toBe(1);

    vi.setSystemTime(Date.now() + 9 * HOUR);
    wake({
      revision: 2,
      powerSource: 'battery',
      screenLock: 'unlocked',
      systemSleep: 'awake',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(world.feedRequests).toBe(2);
  });

  // The previous run's failed install used to switch checking off for the
  // whole of the next run.
  it('delays the first check after a failed install instead of never checking', async () => {
    const { startProductUpdater, status, policy } = await updater();
    startProductUpdater(true, {
      fromVersion: '1.0.0',
      toVersion: '1.1.0',
      reason: 'Code signature did not pass validation',
    });
    expect(status()).toMatchObject({
      phase: 'error',
      error: 'Code signature did not pass validation',
      ready: null,
    });

    await vi.advanceTimersByTimeAsync(policy.intervalMs - 1);
    expect(world.feedRequests).toBe(0);
    expect(status().phase).toBe('error');
    await vi.advanceTimersByTimeAsync(1);
    expect(world.feedRequests).toBe(1);
  });

  it('ends a download that stopped reporting, so checks resume', async () => {
    const { startProductUpdater, status, policy } = await updater();
    world.feed = 'newer';
    startProductUpdater(true, null);
    await vi.advanceTimersByTimeAsync(policy.firstCheckMs);
    expect(status().phase).toBe('available');

    world.feed = 'latest';
    await vi.advanceTimersByTimeAsync(policy.intervalMs + policy.deferMs);

    expect(events()).toContain('updater.download-stalled');
    expect(world.aborts).toBe(1);
    expect(world.feedRequests).toBe(2);
    expect(status().phase).toBe('idle');
  });
});

describe('Restart to Update', () => {
  async function ready(version = '1.1.0') {
    const loaded = await updater();
    loaded.startProductUpdater(true, null);
    await vi.advanceTimersByTimeAsync(loaded.policy.firstCheckMs);
    emit('update-downloaded', { version });
    return loaded;
  }

  it('starts the restart for the version that is ready, and answers at once', async () => {
    const { restart, restartForUpdate } = await ready();
    restartForUpdate.mockImplementation(() => new Promise(() => {}));

    expect(restart('1.1.0')).toBe('started');
    expect(restartForUpdate).toHaveBeenCalledOnce();
  });

  // BUG-365 (11.5): the notice offered one version while main held another.
  it('refuses a version that is not the one ready, as its own answer', async () => {
    const { restart, restartForUpdate } = await ready();
    emit('update-downloaded', { version: '1.2.0' });

    expect(restart('1.1.0')).toBe('superseded');
    expect(restartForUpdate).not.toHaveBeenCalled();
    expect(events()).toContain('updater.restart-superseded');
  });

  it('never changes the requested release during confirmation', async () => {
    const loaded = await ready();
    loaded.restartForUpdate.mockImplementation(() => new Promise(() => {}));
    loaded.restart('1.1.0');
    emit('update-downloaded', { version: '1.2.0' });
    expect(loaded.restart('1.2.0')).toBe('superseded');
    await expect(loaded.prepareProductUpdate()).resolves.toEqual(
      expect.any(String)
    );
    expect(world.native!.listenerCount('update-downloaded')).toBe(0);
    expect(loaded.restartForUpdate).toHaveBeenCalledOnce();
  });

  it('refuses a replacement during staging before stopping sessions', async () => {
    const loaded = await ready();
    loaded.restartForUpdate.mockImplementation(() => new Promise(() => {}));
    loaded.restart('1.1.0');
    const preparing = loaded.prepareProductUpdate();
    emit('update-downloaded', { version: '1.2.0' });
    await expect(preparing).resolves.toEqual(expect.any(String));
    world.native!.emit('update-downloaded');
    expect(loaded.status().ready).toEqual({ version: '1.2.0', staged: false });
    expect(world.install).not.toHaveBeenCalled();
  });

  it('refuses a replacement after staging and records the originally requested version', async () => {
    const loaded = await ready();
    loaded.restartForUpdate.mockImplementation(() => new Promise(() => {}));
    loaded.restart('1.1.0');
    const preparing = loaded.prepareProductUpdate();
    world.native!.emit('update-downloaded');
    await expect(preparing).resolves.toBeNull();
    emit('update-downloaded', { version: '1.2.0' });
    const reason = await loaded.installProductUpdate();
    expect(reason).toBeTruthy();
    expect(loaded.installFailure(reason).toVersion).toBe('1.1.0');
    expect(world.install).not.toHaveBeenCalled();
  });

  it('broadcasts an install refusal before returning to the relaunch owner', async () => {
    const loaded = await ready();
    loaded.restartForUpdate.mockImplementation(() => new Promise(() => {}));
    loaded.restart('1.1.0');
    const preparing = loaded.prepareProductUpdate();
    world.native!.emit('update-downloaded');
    await expect(preparing).resolves.toBeNull();
    const installing = loaded.installProductUpdate();
    const refused = new Error('ShipIt refused');
    emit('error', refused);
    world.native!.emit('error', refused);
    expect(await installing).toBe(refused.message);
    expect(lastSent()).toMatchObject({
      phase: 'error',
      error: refused.message,
    });
    expect(world.install).toHaveBeenCalledOnce();
    expect(world.mainDiagnostics).toHaveBeenCalledWith(
      'updater.install-failed',
      expect.objectContaining({ reason: refused.message })
    );
  });

  it('answers not-ready when nothing is downloaded', async () => {
    const { restart, restartForUpdate } = await updater();
    expect(restart('1.1.0')).toBe('not-ready');
    expect(restartForUpdate).not.toHaveBeenCalled();
  });

  // BUG-365 (7.4): a restart that threw in main ended in nothing on screen.
  it('says a restart that could not begin, and keeps the version ready', async () => {
    const { restart, restartForUpdate, status } = await ready();
    restartForUpdate.mockRejectedValue(new Error('coordinator threw'));

    expect(restart('1.1.0')).toBe('started');
    await vi.advanceTimersByTimeAsync(0);
    expect(events()).toContain('updater.restart-failed');
    expect(status()).toMatchObject({
      phase: 'error',
      error: 'The restart did not start. coordinator threw',
      ready: { version: '1.1.0', staged: false },
    });
  });

  it('keeps the refused version ready, so the restart can be tried again', async () => {
    const { prepareProductUpdate, reportUpdateRefused, status } = await ready();
    const controller = new AbortController();
    const preparing = prepareProductUpdate(controller.signal);
    controller.abort(new Error('timed out'));
    await expect(preparing).rejects.toThrow('timed out');
    reportUpdateRefused('Preparing the update did not finish.');

    expect(status()).toMatchObject({
      phase: 'error',
      error: 'Preparing the update did not finish.',
      ready: { version: '1.1.0', staged: false },
    });

    // Squirrel accepts after the restart gave up: the failure is over.
    world.native!.emit('update-downloaded');
    expect(lastSent()).toMatchObject({
      phase: 'downloaded',
      error: null,
      ready: { version: '1.1.0', staged: true },
    });
  });

  // BUG-365 (11.5): Squirrel's late acceptance of 1.1.0 used to flip the
  // status to "1.2.0 downloaded", staged.
  it('does not count Squirrel accepting a replaced version as the new one staged', async () => {
    const { prepareProductUpdate, reportUpdateRefused, status } = await ready();
    const controller = new AbortController();
    const preparing = prepareProductUpdate(controller.signal);
    controller.abort(new Error('timed out'));
    await expect(preparing).rejects.toThrow('timed out');
    reportUpdateRefused('Preparing the update did not finish.');

    emit('update-downloaded', { version: '1.2.0' });
    world.native!.emit('update-downloaded');

    expect(status()).toMatchObject({
      phase: 'downloaded',
      ready: { version: '1.2.0', staged: false },
    });
    expect(events()).toContain('updater.stage-superseded');
    expect(events()).not.toContain('updater.staged');
  });

  it('withdraws an unstaged zip removed by cancellation without an error event', async () => {
    const loaded = await updater();
    loaded.startProductUpdater(true, null);
    await vi.advanceTimersByTimeAsync(loaded.policy.firstCheckMs);
    const file = path.join(scratch, 'release.zip');
    fs.writeFileSync(file, 'zip');
    emit('update-downloaded', { version: '1.0.1', downloadedFile: file });
    let reject!: (reason: Error) => void;
    world.download = new Promise<string[]>((_resolve, fail) => {
      reject = fail;
    });
    world.feed = 'newer';
    await loaded.checkFromMenu();
    fs.rmSync(file);
    reject(new Error('cancelled'));
    await vi.advanceTimersByTimeAsync(0);
    expect(lastSent()).toMatchObject({ phase: 'error', ready: null });
    expect(loaded.restart('1.0.1')).toBe('not-ready');
    expect(loaded.restartForUpdate).not.toHaveBeenCalled();
  });

  it('withdraws a ready update whose file a failed newer download removed', async () => {
    const loaded = await updater();
    loaded.startProductUpdater(true, null);
    await vi.advanceTimersByTimeAsync(loaded.policy.firstCheckMs);
    const file = path.join(scratch, 'Orbit-1.1.0-mac.zip');
    fs.writeFileSync(file, 'zip');
    emit('update-downloaded', { version: '1.1.0', downloadedFile: file });

    // 1.2.0 fails to download while 1.1.0's file survives: still ready.
    emit('update-available', { version: '1.2.0' });
    emit('error', new Error('net::ERR_CONNECTION_RESET'));
    expect(loaded.status()).toMatchObject({
      phase: 'downloaded',
      ready: { version: '1.1.0' },
    });

    // The next failure took the file with it, as electron-updater's does.
    emit('update-available', { version: '1.2.0' });
    fs.rmSync(file);
    emit('error', new Error('net::ERR_CONNECTION_RESET'));
    expect(loaded.status()).toMatchObject({
      phase: 'error',
      error: 'net::ERR_CONNECTION_RESET',
      ready: null,
    });
    expect(loaded.restart('1.1.0')).toBe('not-ready');
    expect(events()).toContain('updater.ready-withdrawn');
  });
});
