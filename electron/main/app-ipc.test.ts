import fs from 'fs';
import os from 'os';
import path from 'path';
import type {
  BrowserWindow,
  IpcMainEvent,
  IpcMainInvokeEvent,
  WebContents,
} from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TrustedChannelActivity } from './ipc-security';
import type { TrustedChannels } from './ipc-table';

// `appearance` reads `settings-store`, which imports Electron's `app`. Nothing
// here needs the binary, so the package is stood down (BUG-057).
vi.mock('electron', () => ({}));

const {
  appChannels,
  authChannels,
  createAppearanceIpc,
  createDiagnosticsReports,
  dialogChannels,
  registerAppearanceIpc,
  registerMainChannels,
  SCREENSHOT_CAPTURE_DEADLINE_MS,
} = await import('./app-ipc');
const { COMMUNITY_DISTRIBUTION, COMMUNITY_IDENTITY } =
  await import('@exawatt/core/distribution');
const { distributionIpcCapabilities } = await import('./distribution');
const buildInfo = {
  sha: 'abc',
  branch: 'master',
  delivery: 'dogfood' as const,
  builtAt: '2026-09-23T00:00:00.000Z',
  distributionDigest: 'digest',
  rendererCompositionDigest: null,
};
const getBuildInfo = () => ({
  ...buildInfo,
  version: '0.1.13',
  distribution: {
    contract: COMMUNITY_DISTRIBUTION,
    digest: buildInfo.distributionDigest,
    identity: COMMUNITY_IDENTITY,
    capabilities: distributionIpcCapabilities(COMMUNITY_DISTRIBUTION),
  },
});

const sender = { id: 3 } as unknown as WebContents;
const EVENT = { sender } as IpcMainInvokeEvent;

function call(
  table: TrustedChannels,
  channel: keyof TrustedChannels,
  ...args: unknown[]
) {
  return (table[channel] as (...a: unknown[]) => unknown)(EVENT, ...args);
}

let downloads: string;
beforeEach(() => {
  downloads = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ipc-'));
});
afterEach(() => {
  fs.rmSync(downloads, { recursive: true, force: true });
});

describe('authChannels', () => {
  function auth(env: NodeJS.ProcessEnv = {}) {
    const events: Array<{ event: string; fields?: unknown }> = [];
    const installed: unknown[] = [];
    let coordinator: {
      startGoogle(): Promise<void>;
      linkGithub(): Promise<void>;
      installSession(...args: unknown[]): Promise<void>;
    } | null = null;
    const table = authChannels({
      coordinator: () => coordinator as never,
      record: (event, fields) => events.push({ event, fields }),
      safeAuthError: error => ({
        name: 'AuthError',
        message: error instanceof Error ? error.message : String(error),
      }),
      env,
    });
    return {
      table,
      events,
      installed,
      ready: () => {
        coordinator = {
          startGoogle: async () => {
            throw new Error('popup blocked');
          },
          linkGithub: async () => {},
          installSession: async (...args) => {
            installed.push(args);
          },
        };
      },
    };
  }

  it('refuses sign-in before the auth runtime has loaded', async () => {
    const { table } = auth();
    await expect(call(table, 'auth:start-google', {})).rejects.toThrow(
      'Authentication is not ready.'
    );
  });

  it('records a failed start in its safe form and still fails the call', async () => {
    const { table, events, ready } = auth();
    ready();
    await expect(call(table, 'auth:start-google', {})).rejects.toThrow(
      'popup blocked'
    );
    expect(events).toEqual([
      {
        event: 'auth.start_ipc_failure',
        fields: { error: { name: 'AuthError', message: 'popup blocked' } },
      },
    ]);
  });

  it('installs a test session only when both test gates are set', async () => {
    for (const env of [{}, { EXAWATT_TEST: '1' }, { EXAWATT_TEST_AUTH: '1' }]) {
      const { table, ready } = auth(env);
      ready();
      await expect(
        call(table, 'auth:install-test-session', {}, {})
      ).rejects.toThrow('Test authentication is disabled.');
    }
    const { table, ready, installed } = auth({
      EXAWATT_TEST: '1',
      EXAWATT_TEST_AUTH: '1',
    });
    ready();
    await call(table, 'auth:install-test-session', { a: 1 }, { b: 2 });
    expect(installed).toEqual([[{ a: 1 }, { b: 2 }]]);
  });
});

describe('dialogChannels', () => {
  const parent = { id: 'parent' } as unknown as BrowserWindow;

  function dialogs(env: NodeJS.ProcessEnv = {}) {
    const opened: unknown[][] = [];
    const table = dialogChannels({
      openDirectory: async (...args) => {
        opened.push(args);
        return { status: 'picked', path: '/Users/operator/project' };
      },
      windowFor: given => (given === sender ? parent : null),
      env,
      pathExists: candidate => candidate === '/exists',
    });
    return { table, opened };
  }

  it('opens the native picker over the asking window', async () => {
    const { table, opened } = dialogs();
    expect(await call(table, 'dialog:openDirectory', 'Open Project')).toEqual({
      status: 'picked',
      path: '/Users/operator/project',
    });
    expect(opened).toEqual([[parent, 'Open Project']]);
  });

  it('answers the fixed test directory only when both test gates are set', async () => {
    const gated = dialogs({ EXAWATT_TEST: '1', EXAWATT_TEST_DIR: '/tmp/x' });
    expect(await call(gated.table, 'dialog:openDirectory')).toEqual({
      status: 'picked',
      path: '/tmp/x',
    });
    expect(gated.opened).toEqual([]);

    const stray = dialogs({ EXAWATT_TEST_DIR: '/tmp/x' });
    await call(stray.table, 'dialog:openDirectory');
    expect(stray.opened).toHaveLength(1);
  });

  it('answers whether a path exists here, and false for anything not a path', async () => {
    const { table } = dialogs();
    expect(await call(table, 'dialog:pathExists', '/exists')).toBe(true);
    expect(await call(table, 'dialog:pathExists', '/missing')).toBe(false);
    expect(await call(table, 'dialog:pathExists', '')).toBe(false);
    expect(await call(table, 'dialog:pathExists', 42)).toBe(false);
  });
});

describe('createDiagnosticsReports', () => {
  const input = () => ({
    build: { sha: 'abc', branch: 'master', delivery: 'dogfood' },
    appVersion: '0.1.13',
    packaged: true,
    installPath: '/Applications/Exawatt.app',
    logDirectory: path.join(downloads, 'no-logs'),
    pseudonymKey: null,
    updateStatus: null,
    liveSessions: 2,
    locale: 'en-US',
  });

  it('saves the report next to the downloads, owner-only, and shows it in Finder', async () => {
    const shown: string[] = [];
    const reports = createDiagnosticsReports({
      input,
      record: vi.fn(),
      downloadsPath: () => downloads,
      showItemInFolder: file => shown.push(file),
    });

    const saved = await reports.save(false);

    expect(saved.ok).toBe(true);
    expect(shown).toEqual([saved.filePath]);
    expect(path.dirname(saved.filePath!)).toBe(downloads);
    expect(fs.statSync(saved.filePath!).mode & 0o777).toBe(0o600);
    const written = JSON.parse(fs.readFileSync(saved.filePath!, 'utf8'));
    expect(written.session).toEqual({ signedIn: false, liveSessions: 2 });
    expect(reports.collect(true).session.signedIn).toBe(true);
  });

  it('reports a save it could not make instead of throwing', async () => {
    const record = vi.fn();
    const reports = createDiagnosticsReports({
      input,
      record,
      downloadsPath: () => path.join(downloads, 'missing', 'dir'),
      showItemInFolder: () => {},
    });
    expect(await reports.save(true)).toEqual({
      ok: false,
      filePath: null,
      reason: 'ENOENT',
    });
    expect(record).toHaveBeenCalledWith('diagnostics-report.save-failed', {
      reason: 'ENOENT',
    });
  });
});

describe('appChannels', () => {
  function app(
    window: unknown,
    activity: Record<string, TrustedChannelActivity> = {}
  ) {
    const recorded: Array<{ event: string; fields?: unknown }> = [];
    const table = appChannels({
      buildInfo: getBuildInfo,
      reports: {
        collect: signedIn => ({ signedIn }) as never,
        save: async signedIn => ({ ok: signedIn, filePath: null }),
      },
      record: (event, fields) => recorded.push({ event, fields }),
      windowFor: () => window as never,
      now: () => 120_000,
      channelActivity: channel =>
        Object.prototype.hasOwnProperty.call(activity, channel)
          ? activity[channel]
          : null,
    });
    return { table, recorded };
  }

  it('dates a delayed report relative to activity even after the handler settled', async () => {
    const { table, recorded } = app(null, {
      'workspace:load': {
        inFlight: 0,
        lastStartedAt: 5_000,
        lastSettledAt: 105_000,
      },
    });
    await call(table, 'app:bridge-unanswered', {
      channel: 'workspace:load',
      deadlineMs: 30_000,
      at: 100_000,
      suppressed: 1,
    });
    expect(recorded).toEqual([
      {
        event: 'bridge.unanswered',
        fields: {
          channel: 'workspace:load',
          deadlineMs: 30_000,
          inFlight: 0,
          reportAgeMs: 20_000,
          startedAgoMs: 115_000,
          settledAgoMs: 15_000,
          suppressed: 1,
        },
      },
    ]);
  });

  it('never logs a channel name main does not handle, and still leaves the line', async () => {
    const { table, recorded } = app(null);
    await call(table, 'app:bridge-unanswered', {
      channel: 'text the page made up',
      deadlineMs: 'soon',
    });
    await call(table, 'app:bridge-unanswered', 'not an object');
    const empty = {
      channel: null,
      deadlineMs: null,
      inFlight: null,
      startedAgoMs: null,
      settledAgoMs: null,
      reportAgeMs: null,
      suppressed: null,
    };
    expect(recorded).toEqual([
      { event: 'bridge.unanswered', fields: empty },
      { event: 'bridge.unanswered', fields: empty },
    ]);
  });

  it('keeps failure descriptions out of diagnostics and rejects malformed call labels', async () => {
    const { table, recorded } = app(null);
    await call(table, 'app:bridge-failed', {
      label: 'pty.closeSession',
      message: 'user text',
    });
    await call(table, 'app:bridge-failed', { label: 'user text' });
    expect(recorded).toEqual([
      { event: 'bridge.failed', fields: { label: 'pty.closeSession' } },
      { event: 'bridge.failed', fields: { label: null } },
    ]);
  });

  it('budgets failures, unanswered calls and render errors independently', async () => {
    const { table, recorded } = app(null, {
      'workspace:load': {
        inFlight: 1,
        lastStartedAt: 100,
        lastSettledAt: null,
      },
    });
    for (let i = 0; i < 50; i += 1) {
      await call(table, 'app:bridge-failed', { label: 'pty.list' });
      await call(table, 'app:bridge-unanswered', {
        channel: 'workspace:load',
        deadlineMs: 10_000,
      });
    }
    await call(table, 'app:report-render-error', { message: 'boom' });
    const events = recorded.map(r => r.event);
    for (const kind of ['bridge.unanswered', 'bridge.failed']) {
      const count = events.filter(event => event === kind).length;
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThan(50);
    }
    expect(events).toContain('renderer.error-boundary');
  });

  it('records a caught render error, keeping only string fields', async () => {
    const { table, recorded } = app(null);
    await call(table, 'app:report-render-error', {
      message: 'boom',
      stack: 42,
      pathname: '/fleet',
      extra: 'dropped',
    });
    await call(table, 'app:report-render-error', 'not an object');
    expect(recorded).toEqual([
      {
        event: 'renderer.error-boundary',
        fields: {
          message: 'boom',
          stack: null,
          digest: null,
          pathname: '/fleet',
        },
      },
      {
        event: 'renderer.error-boundary',
        fields: { message: null, stack: null, digest: null, pathname: null },
      },
    ]);
  });

  it('records errors no boundary caught under their own names (BUG-129)', async () => {
    const { table, recorded } = app(null);
    await call(table, 'app:report-render-error', {
      kind: 'error',
      message: 'x is undefined',
      source: 'app.js:1:2',
    });
    await call(table, 'app:report-render-error', {
      kind: 'unhandled-rejection',
      message: 'invoke failed',
      source: 'dropped for a rejection',
    });
    await call(table, 'app:report-render-error', {
      kind: 'toString',
      message: 'an unknown kind is a boundary report',
    });
    expect(recorded.map(r => r.event)).toEqual([
      'renderer.error',
      'renderer.unhandled-rejection',
      'renderer.error-boundary',
    ]);
    expect(recorded[0].fields).toMatchObject({ source: 'app.js:1:2' });
    expect(recorded[1].fields).not.toHaveProperty('source');
  });

  it('bounds a renderer stuck in an error loop, whatever the renderer sends', async () => {
    const { table, recorded } = app(null);
    for (let i = 0; i < 50; i += 1) {
      await call(table, 'app:report-render-error', {
        kind: 'error',
        message: `loop ${i}`,
      });
    }
    const errors = recorded.filter(r => r.event === 'renderer.error');
    expect(errors.length).toBeLessThanOrEqual(10);
    expect(recorded.length).toBeLessThan(50);
  });

  describe('over a long run (BUG-360)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-09T12:00:00.000Z'));
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const DAY = 24 * 60 * 60_000;

    it('gives each kind of render error its own budget, so a loop of one cannot silence the others', async () => {
      const { table, recorded } = app(null);
      // A page throws a different error every few seconds, all day.
      for (let i = 0; i < 2_000; i += 1) {
        await call(table, 'app:report-render-error', {
          kind: 'error',
          message: `loop ${i}`,
        });
        vi.advanceTimersByTime(30_000);
      }
      await call(table, 'app:report-render-error', {
        kind: 'unhandled-rejection',
        message: 'invoke failed',
      });
      await call(table, 'app:report-render-error', { message: 'a boundary' });

      expect(recorded.slice(-2).map(r => r.event)).toEqual([
        'renderer.unhandled-rejection',
        'renderer.error-boundary',
      ]);
    });

    it('bounds a single page across every kind of render failure', async () => {
      const { table, recorded } = app(null);
      for (let i = 0; i < 24; i += 1) {
        for (const kind of ['error', 'boundary', 'unhandled-rejection']) {
          await call(table, 'app:report-render-error', {
            kind,
            message: String(i),
          });
        }
        vi.advanceTimersByTime(DAY / 24);
      }
      const writes = recorded.filter(r => !r.event.includes('.suppress'));
      expect(writes.length).toBeLessThan(3 * 24);
      expect(new Set(writes.map(r => r.event)).size).toBe(3);
      expect(recorded.some(r => r.event.endsWith('.suppressed'))).toBe(true);
    });

    it('records an error on day 25 as readily as on day one', async () => {
      const { table, recorded } = app(null);
      for (let day = 0; day < 25; day += 1) {
        for (let n = 0; n < 8; n += 1) {
          await call(table, 'app:report-render-error', {
            kind: 'error',
            message: `day ${day} error ${n}`,
          });
          vi.advanceTimersByTime(DAY / 8);
        }
      }
      await call(table, 'app:report-render-error', {
        kind: 'error',
        message: 'the 201st',
      });

      expect(recorded.map(r => r.event)).toEqual(
        new Array(201).fill('renderer.error')
      );
    });

    it('counts one error repeating instead of spending the budget on it', async () => {
      const { table, recorded } = app(null);
      for (let i = 0; i < 300; i += 1) {
        await call(table, 'app:report-render-error', {
          kind: 'error',
          message: 'the same xterm callback',
        });
      }
      await call(table, 'app:report-render-error', {
        kind: 'error',
        message: 'a different failure',
      });

      vi.advanceTimersByTime(DAY);
      expect(recorded.map(r => r.event)).toEqual([
        'renderer.error',
        'renderer.error.suppressing',
        'renderer.error',
        'renderer.error.suppressed',
      ]);
      expect(recorded[3].fields).toMatchObject({ repeats: 299, suppressed: 0 });
    });
  });

  it('bounds a feedback screenshot to 1600 pixels wide', async () => {
    const resized: unknown[] = [];
    const image = {
      getSize: () => ({ width: 3200, height: 2000 }),
      resize: (options: unknown) => {
        resized.push(options);
        return { toJPEG: () => Buffer.from('small') };
      },
      toJPEG: () => Buffer.from('large'),
    };
    const { table } = app({
      isDestroyed: () => false,
      capturePage: async () => image,
    });

    expect(await call(table, 'feedback:capture-screenshot')).toBe(
      `data:image/jpeg;base64,${Buffer.from('small').toString('base64')}`
    );
    expect(resized).toEqual([{ width: 1600, height: 1000, quality: 'better' }]);
  });

  it('refuses a screenshot of a window that is gone', async () => {
    const { table } = app({ isDestroyed: () => true });
    await expect(call(table, 'feedback:capture-screenshot')).rejects.toThrow(
      'Window unavailable'
    );
  });

  // BUG-356 (8.3): the composer opens only once the capture answers, so a
  // capture with no answer has to become one.
  it('gives up on a capture that does not answer, and says so in the log', async () => {
    vi.useFakeTimers();
    try {
      const { table, recorded } = app({
        isDestroyed: () => false,
        capturePage: () => new Promise(() => undefined),
      });
      const outcome = Promise.resolve(
        table['feedback:capture-screenshot']!(EVENT)
      ).catch((cause: unknown) => cause);
      await vi.advanceTimersByTimeAsync(SCREENSHOT_CAPTURE_DEADLINE_MS);
      expect(await outcome).toBeInstanceOf(Error);
      expect(recorded).toEqual([
        {
          event: 'feedback.capture-timed-out',
          fields: { deadlineMs: SCREENSHOT_CAPTURE_DEADLINE_MS },
        },
      ]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('records a capture the window refused, and holds no timer after an answer', async () => {
    vi.useFakeTimers();
    try {
      const { table, recorded } = app({
        isDestroyed: () => false,
        capturePage: async () => {
          throw new Error('compositor gone');
        },
      });
      await expect(call(table, 'feedback:capture-screenshot')).rejects.toThrow(
        'compositor gone'
      );
      expect(recorded.map(entry => entry.event)).toEqual([
        'feedback.capture-failed',
      ]);
      expect(JSON.stringify(recorded)).not.toContain('compositor gone');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('writes a reported feedback send to the log under its outcome', async () => {
    const { table, recorded } = app(null);
    await call(table, 'feedback:record-delivery', {
      outcome: 'failed',
      attemptId: '223e4567-e89b-42d3-a456-426614174000',
      kind: 'bug',
      stage: 'sending',
      failure: 'timeout',
      retryable: true,
    });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      event: 'feedback.send-failed',
      fields: {
        attemptId: '223e4567-e89b-42d3-a456-426614174000',
        stage: 'sending',
        failure: 'timeout',
      },
    });
  });

  it('coerces the renderer-reported sign-in state to a boolean', async () => {
    const { table } = app(null);
    expect(await call(table, 'app:get-diagnostics-report', 'yes')).toEqual({
      signedIn: true,
    });
    expect(await call(table, 'app:save-diagnostics-report')).toEqual({
      ok: false,
      filePath: null,
    });
  });
});

describe('createAppearanceIpc', () => {
  function appearance(trusted: boolean) {
    const listeners: Array<() => void> = [];
    const sent: unknown[][] = [];
    const theme = {
      shouldUseDarkColors: true,
      shouldUseHighContrastColors: false,
      shouldUseInvertedColorScheme: false,
      on: (_event: 'updated', listener: () => void) => listeners.push(listener),
    };
    const window = {
      isDestroyed: () => false,
      setBackgroundColor: () => {},
      webContents: { send: (...args: unknown[]) => sent.push(args) },
    };
    const ipc = createAppearanceIpc({
      nativeTheme: theme,
      getAccentColor: () => '0a84ffff',
      appearancePreference: () => undefined,
      safeTheme: false,
      allWindows: () => [window],
      assertTrustedSender: () => {
        if (!trusted) throw new Error('untrusted');
      },
    });
    const sync = new Map<string, (event: IpcMainEvent) => void>();
    ipc.register((channel, listener) => sync.set(channel, listener));
    return { ipc, sync, listeners, sent, theme };
  }

  it('answers the first-paint read for a trusted sender', () => {
    const { sync } = appearance(true);
    const event = {} as IpcMainEvent;
    sync.get('app:appearance-bootstrap')!(event);
    expect(event.returnValue).toMatchObject({ dark: true, safeTheme: false });
  });

  it('fails an untrusted first-paint read closed instead of throwing', () => {
    const { sync } = appearance(false);
    const event = { returnValue: 'stale' } as IpcMainEvent;
    expect(() => sync.get('app:appearance-bootstrap')!(event)).not.toThrow();
    expect(event.returnValue).toBeUndefined();
  });

  it('reports the accent as #RRGGBB and broadcasts every OS appearance change', () => {
    const { ipc, listeners, sent, theme } = appearance(true);
    expect(call(ipc.channels, 'app:accent-color')).toBe('#0a84ff');

    theme.shouldUseDarkColors = false;
    listeners.forEach(listener => listener());

    expect(sent).toEqual([
      [
        'app:appearance-changed',
        {
          dark: false,
          highContrast: false,
          invertedColors: false,
          systemAccent: '#0a84ff',
          safeTheme: false,
        },
      ],
    ]);
  });
});

describe('registerMainChannels', () => {
  function register(tables: TrustedChannels[] = []) {
    const trusted: string[] = [];
    const sync: string[] = [];
    registerMainChannels({
      electron: {
        app: {
          getVersion: () => '0.1.13',
          isPackaged: true,
          getAppPath: () => '/Applications/Exawatt.app',
          getPath: () => downloads,
          getLocale: () => 'en-US',
        },
        BrowserWindow: {
          fromWebContents: () => null,
          getAllWindows: () => [],
        },
        shell: { showItemInFolder: () => {} },
        nativeTheme: {
          shouldUseDarkColors: false,
          shouldUseHighContrastColors: false,
          shouldUseInvertedColorScheme: false,
          on: () => {},
        },
        systemPreferences: {},
        ipcMain: { on: (channel: string) => sync.push(channel) },
      } as never,
      handle: channel => trusted.push(channel),
      channelActivity: () => null,
      assertTrustedSender: () => {},
      build: {
        buildInfo,
        distribution: {
          contract: COMMUNITY_DISTRIBUTION,
          canonical: '{}',
          digest: 'digest',
        },
        identity: COMMUNITY_IDENTITY,
      },
      runtime: {
        authCoordinator: null,
        recordAuthDiagnostic: () => {},
        safeAuthError: () => ({ name: 'Error', message: 'x' }),
        currentUpdateStatus: () => null,
        liveSessionCount: () => 0,
      },
      env: {},
      appearance: {
        'app:appearance': () => ({
          dark: false,
          highContrast: false,
          invertedColors: false,
          systemAccent: null,
          safeTheme: false,
        }),
      },
      nativeDialogs: {
        openDirectory: async () => ({ status: 'cancelled' }),
        messageBox: async () => ({
          status: 'answered',
          response: 0,
          checkboxChecked: false,
        }),
        messageBoxOnWindow: async () => ({
          status: 'not-shown',
          reason: 'no-window',
        }),
        watch: () => {},
      },
      record: () => {},
      tables,
    });
    return { trusted, sync };
  }

  it("registers main's own tables and the tables other owners hand in, through the trusted door", () => {
    const { trusted, sync } = register([
      { 'menu:sync-availability': () => {} },
    ]);

    expect(trusted).toEqual(
      expect.arrayContaining([
        'auth:start-google',
        'dialog:openDirectory',
        'app:get-build-info',
        'app:appearance',
        'menu:sync-availability',
      ])
    );
    expect(new Set(trusted).size).toBe(trusted.length);
    // The first-paint read is registered earlier, before any window exists.
    expect(sync).toEqual([]);
  });

  it('answers the first-paint read from the moment it is registered, before any window (BUG-308)', () => {
    const sync = new Map<string, (event: unknown) => void>();
    const channels = registerAppearanceIpc({
      electron: {
        BrowserWindow: { getAllWindows: () => [] },
        ipcMain: {
          on: (channel: string, listener: (event: unknown) => void) =>
            sync.set(channel, listener),
        },
        nativeTheme: {
          shouldUseDarkColors: true,
          shouldUseHighContrastColors: false,
          shouldUseInvertedColorScheme: false,
          on: () => {},
        },
        systemPreferences: {},
      } as never,
      assertTrustedSender: () => {},
      safeTheme: false,
      appearancePreference: () => undefined,
    });
    // Electron never answers a sendSync nobody set returnValue for, and the
    // renderer that sent it hangs; this one always answers.
    const event: { returnValue?: unknown } = {};
    sync.get('app:appearance-bootstrap')!(event);
    expect('returnValue' in event).toBe(true);
    expect(Object.keys(channels)).toEqual(
      expect.arrayContaining(['app:appearance', 'app:accent-color'])
    );
  });

  it('refuses a handed-in table that claims one of main’s channels', () => {
    expect(() => register([{ 'app:get-build-info': getBuildInfo }])).toThrow(
      'IPC channel app:get-build-info is registered twice'
    );
  });
});
