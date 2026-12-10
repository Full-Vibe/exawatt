import type {
  BrowserWindow,
  IpcMainEvent,
  NativeTheme,
  WebContents,
} from 'electron';
import fs from 'fs';
import path from 'path';
import {
  refreshNativeWindowBackgrounds,
  rendererAppearanceBootstrapSnapshot,
} from './appearance';
import type { AuthDiagnosticRecorder } from './auth-diagnostics';
import {
  boundDiagnosticRecorder,
  boundDiagnosticRecorderPerEvent,
  type DiagnosticRecorder,
} from './diagnostics-log';
import { readOrCreatePseudonymKey } from './diagnostics-pseudonyms';
import {
  buildDiagnosticsReport,
  type DiagnosticsReportInput,
} from './diagnostics-report';
import { recordFeedbackDelivery } from './feedback-ipc';
import type { NativeDialogBroker } from './native-dialogs';
import {
  distributionIpcCapabilities,
  type ResolvedDistribution,
} from './distribution';
import type { TrustedChannelActivity } from './ipc-security';
import { registerTrustedChannels, type TrustedChannels } from './ipc-table';
import type { ElectronAppearancePreferencesV1 } from './settings-store';
import type {
  BuildInfo,
  DesktopBridgeSyncChannel,
  DesktopBridgeSyncRequests,
  DiagnosticsReport,
  DirectoryPickOutcome,
  ElectronAuthError,
  ElectronAuthLinkConfig,
  ElectronAuthStartConfig,
  ExawattBuildInfo,
  SavedDiagnosticsReport,
} from '@exawatt/core/desktop-bridge';
import type { DistributionIdentity } from '@exawatt/core/distribution';
import { broadcastToWindows } from './window-broadcast';

/**
 * Main's own channels, as tables keyed by channel name (`ipc-table.ts`):
 * sign-in, the native folder picker, and the app-level reads and reports.
 * Everything a handler reads that is not known until later (the auth runtime,
 * the Session manager, the log) is read at call time through an argument.
 */

interface AuthCoordinatorPort {
  startGoogle(config: ElectronAuthStartConfig): Promise<void>;
  linkGithub(config: ElectronAuthLinkConfig): Promise<void>;
  installSession(
    config: Pick<ElectronAuthStartConfig, 'supabaseUrl' | 'supabaseAnonKey'>,
    tokens: { accessToken: string; refreshToken: string }
  ): Promise<void>;
}

export function authChannels(deps: {
  coordinator: () => AuthCoordinatorPort | null;
  record: AuthDiagnosticRecorder;
  safeAuthError: (error: unknown) => ElectronAuthError;
  env: NodeJS.ProcessEnv;
}): TrustedChannels {
  const recordAuthDiagnostic = deps.record;
  return {
    'auth:start-google': async (_event, config: ElectronAuthStartConfig) => {
      const authCoordinator = deps.coordinator();
      if (!authCoordinator) throw new Error('Authentication is not ready.');
      try {
        await authCoordinator.startGoogle(config);
      } catch (error) {
        recordAuthDiagnostic('auth.start_ipc_failure', {
          error: deps.safeAuthError(error),
        });
        throw error;
      }
    },
    'auth:link-github': async (_event, config: ElectronAuthLinkConfig) => {
      const authCoordinator = deps.coordinator();
      if (!authCoordinator) throw new Error('Authentication is not ready.');
      try {
        await authCoordinator.linkGithub(config);
      } catch (error) {
        recordAuthDiagnostic('auth.link_github_ipc_failure', {
          error: deps.safeAuthError(error),
        });
        throw error;
      }
    },
    'auth:install-test-session': async (
      _event,
      config: Pick<ElectronAuthStartConfig, 'supabaseUrl' | 'supabaseAnonKey'>,
      tokens: { accessToken: string; refreshToken: string }
    ) => {
      if (deps.env.EXAWATT_TEST !== '1' || deps.env.EXAWATT_TEST_AUTH !== '1') {
        throw new Error('Test authentication is disabled.');
      }
      const authCoordinator = deps.coordinator();
      if (!authCoordinator) throw new Error('Authentication is not ready.');
      await authCoordinator.installSession(config, tokens);
    },
  };
}

/** Native "Open project directory" picker (ENG-015 S5 P4) — lets the operator
 *  browse to a project instead of typing a path. Answers through the native
 *  dialog broker, so it always settles: picked, cancelled, or failed. */
export function dialogChannels(deps: {
  openDirectory: NativeDialogBroker<BrowserWindow>['openDirectory'];
  windowFor: (sender: WebContents) => BrowserWindow | null;
  env: NodeJS.ProcessEnv;
  pathExists?: (candidate: string) => boolean;
}): TrustedChannels {
  const pathExists = deps.pathExists ?? fs.existsSync;
  return {
    'dialog:openDirectory': async (
      event,
      requestedTitle?: string
    ): Promise<DirectoryPickOutcome> => {
      // test hook: skip the native modal (which automation can't drive) and
      // return a fixed directory, so ⌘N / Browse can be exercised end-to-end.
      // Double-gated (like the userData redirect) so a stray env var in a normal
      // launch can never silently replace the real folder picker.
      if (deps.env.EXAWATT_TEST && deps.env.EXAWATT_TEST_DIR) {
        return { status: 'picked', path: deps.env.EXAWATT_TEST_DIR };
      }
      return deps.openDirectory(deps.windowFor(event.sender), requestedTitle);
    },
    // does a path exist on THIS machine? — detects a synced Project whose
    // directory is absent here (ENG-015 S5 P5 "locate on this machine")
    'dialog:pathExists': (_event, p: string) => {
      try {
        return typeof p === 'string' && p.length > 0 && pathExists(p);
      } catch {
        return false;
      }
    },
  };
}

/**
 * ENG-025 F5: the anonymized diagnostics bundle, assembled from whatever main
 * currently knows. Deliberately tolerant: a report from a half-started or
 * broken app is exactly the report worth having, so every source degrades to
 * a null or a zero rather than throwing.
 */
export function createDiagnosticsReports(deps: {
  input: () => Omit<DiagnosticsReportInput, 'signedIn'>;
  downloadsPath: () => string;
  showItemInFolder: (filePath: string) => void;
  record: DiagnosticRecorder;
}): {
  collect(signedIn: boolean): DiagnosticsReport;
  save(signedIn: boolean): Promise<SavedDiagnosticsReport>;
} {
  function collectDiagnosticsReport(signedIn: boolean): DiagnosticsReport {
    return buildDiagnosticsReport({ ...deps.input(), signedIn });
  }

  /**
   * The signed-out path. ⌘⇧F is a no-op without an account and a broken
   * install is disproportionately signed out, so the report has to be
   * obtainable with no network and no session: write it next to the user's
   * other downloads and put a Finder window in front of them.
   */
  async function saveDiagnosticsReport(
    signedIn: boolean
  ): Promise<SavedDiagnosticsReport> {
    try {
      const report = collectDiagnosticsReport(signedIn);
      const stamp = report.generatedAt.replace(/[:.]/g, '-');
      const filePath = path.join(
        deps.downloadsPath(),
        `exawatt-diagnostics-${stamp}.json`
      );
      await fs.promises.writeFile(
        filePath,
        `${JSON.stringify(report, null, 2)}\n`,
        { encoding: 'utf8', mode: 0o600 }
      );
      deps.showItemInFolder(filePath);
      return { ok: true, filePath };
    } catch (error) {
      // The reason travels with the answer and into the log: a report that
      // could not be saved is itself the thing someone will need to debug.
      const code = (error as NodeJS.ErrnoException | null)?.code;
      const reason =
        typeof code === 'string'
          ? code
          : error instanceof Error
            ? error.name
            : 'unknown';
      deps.record('diagnostics-report.save-failed', { reason });
      return { ok: false, filePath: null, reason };
    }
  }

  return { collect: collectDiagnosticsReport, save: saveDiagnosticsReport };
}

interface CapturableWindow {
  isDestroyed(): boolean;
  capturePage(): Promise<{
    getSize(): { width: number; height: number };
    resize(options: { width: number; height: number; quality: 'better' }): {
      toJPEG(quality: number): Buffer;
    };
    toJPEG(quality: number): Buffer;
  }>;
}

/** A call's name in `bridge.failed`: `pty.closeSession`, never a sentence. */
const BRIDGE_LABEL_PATTERN = /^[A-Za-z][A-Za-z0-9.:_-]{0,63}$/;

/** The event each caught render error is recorded under. */
const RENDER_ERROR_EVENTS = {
  boundary: 'renderer.error-boundary',
  error: 'renderer.error',
  'unhandled-rejection': 'renderer.unhandled-rejection',
} as const;

/**
 * How long a window capture may take. A capture is normally well under a
 * second; one that has not answered by now is not coming, and the composer
 * that waits on it must open without it (BUG-356).
 */
export const SCREENSHOT_CAPTURE_DEADLINE_MS = 3_000;

export function appChannels(deps: {
  buildInfo: () => ExawattBuildInfo;
  reports: ReturnType<typeof createDiagnosticsReports>;
  record: DiagnosticRecorder;
  windowFor: (sender: WebContents) => CapturableWindow | null;
  /** `trustedChannelActivity`: null for a name main handles nothing under. */
  channelActivity: (channel: string) => TrustedChannelActivity | null;
  now?: () => number;
}): TrustedChannels {
  // A loop of any one kind leaves room for either of the other two.
  // The shared ceiling also bounds a page looping across all three (BUG-360).
  const renderErrors = boundDiagnosticRecorderPerEvent(
    deps.record,
    { perMinute: 6, perHour: 12, perDay: 24, countRepeats: true },
    { perMinute: 12, perHour: 24, perDay: 48 }
  );
  const now = deps.now ?? Date.now;
  // Each bridge record has its own budget, apart from render errors': a
  // store that answers nothing is asked about on every poll, and neither
  // that nor a call that keeps failing may spend what a real render error
  // needs.
  const unanswered = boundDiagnosticRecorder(deps.record, {
    perMinute: 10,
    perHour: 50,
    perDay: 200,
  });
  const failed = boundDiagnosticRecorder(deps.record, {
    perMinute: 10,
    perHour: 50,
    perDay: 200,
  });
  return {
    // Main could have been stalled when the deadline passed. Record the
    // age of the report alongside the last start and settlement on this
    // channel. Concurrent calls share it, so this is evidence about the
    // channel, never a verdict about an individual call.
    'app:bridge-unanswered': (_event, payload?: unknown) => {
      const report =
        payload && typeof payload === 'object'
          ? (payload as Record<string, unknown>)
          : {};
      const finite = (value: unknown) =>
        typeof value === 'number' && Number.isFinite(value) ? value : null;
      const activity =
        typeof report.channel === 'string'
          ? deps.channelActivity(report.channel)
          : null;
      const deadlineMs = finite(report.deadlineMs);
      const at = finite(report.at);
      const handledAt = now();
      const reportAgeMs = at === null ? null : Math.max(0, handledAt - at);
      const ago = (moment: number | null) =>
        moment === null ? null : Math.max(0, handledAt - moment);
      const startedAgoMs = ago(activity?.lastStartedAt ?? null);
      const settledAgoMs = ago(activity?.lastSettledAt ?? null);
      unanswered('bridge.unanswered', {
        channel: activity ? (report.channel as string) : null,
        deadlineMs,
        reportAgeMs,
        inFlight: activity?.inFlight ?? null,
        startedAgoMs,
        settledAgoMs,
        suppressed: finite(report.suppressed),
      });
    },
    // A rejection may contain arguments, secrets or user text. Record
    // only the call's fixed label, never the message.
    'app:bridge-failed': (_event, payload?: unknown) => {
      const report =
        payload && typeof payload === 'object'
          ? (payload as Record<string, unknown>)
          : {};
      failed('bridge.failed', {
        label:
          typeof report.label === 'string' &&
          BRIDGE_LABEL_PATTERN.test(report.label)
            ? report.label
            : null,
      });
    },
    'app:get-build-info': () => deps.buildInfo(),
    // ENG-025 F5. `signedIn` is renderer-supplied because the Supabase session
    // lives there; it is a self-report in a self-reported bundle, not a claim
    // main can make on its own.
    'app:get-diagnostics-report': (_event, signedIn?: boolean) =>
      deps.reports.collect(Boolean(signedIn)),
    // A route's error boundary caught a render exception the app otherwise
    // recovers from silently — no crash dialog, no process death, nothing in
    // `render-process-gone` for `app_crashed` to observe. Without this the only
    // record was ever the operator's own screenshot; this makes the actual
    // message and stack readable from `logs/main.jsonl` next time instead of
    // requiring live reproduction. `redactDiagnosticValue` (inside
    // `mainDiagnostics`) still clips and scrubs every field before it lands.
    //
    // BUG-129: the same door carries the errors no boundary catches, a
    // window `error` and an `unhandledrejection`, each under its own event
    // name. A page stuck in an error loop can post many times a second, so
    // this channel writes through its own bound, whatever the renderer caps.
    'app:report-render-error': (_event, payload?: unknown) => {
      const report =
        payload && typeof payload === 'object'
          ? (payload as Record<string, unknown>)
          : {};
      const kind =
        typeof report.kind === 'string' &&
        Object.prototype.hasOwnProperty.call(RENDER_ERROR_EVENTS, report.kind)
          ? (report.kind as keyof typeof RENDER_ERROR_EVENTS)
          : 'boundary';
      const string = (key: string) =>
        typeof report[key] === 'string' ? (report[key] as string) : null;
      renderErrors(RENDER_ERROR_EVENTS[kind], {
        message: string('message'),
        stack: string('stack'),
        digest: string('digest'),
        pathname: string('pathname'),
        ...(kind === 'error' ? { source: string('source') } : {}),
      });
    },
    'app:save-diagnostics-report': async (_event, signedIn?: boolean) =>
      deps.reports.save(Boolean(signedIn)),
    'feedback:capture-screenshot': async event => {
      const win = deps.windowFor(event.sender);
      if (!win || win.isDestroyed()) throw new Error('Window unavailable');
      // `capturePage` has no cancellation and, on a window the compositor has
      // stopped painting, no answer either. The bound releases the caller;
      // the abandoned capture holds nothing.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const capture = win.capturePage();
      capture.catch((cause: unknown) =>
        deps.record('feedback.capture-failed', {
          error: cause instanceof Error ? cause.message : String(cause),
        })
      );
      const image = await Promise.race([
        capture,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            deps.record('feedback.capture-timed-out', {
              deadlineMs: SCREENSHOT_CAPTURE_DEADLINE_MS,
            });
            reject(new Error('Screenshot capture timed out'));
          }, SCREENSHOT_CAPTURE_DEADLINE_MS);
        }),
      ]).finally(() => clearTimeout(timer));
      const size = image.getSize();
      const bounded =
        size.width > 1600
          ? image.resize({
              width: 1600,
              height: Math.max(
                1,
                Math.round((size.height * 1600) / size.width)
              ),
              quality: 'better',
            })
          : image;
      return `data:image/jpeg;base64,${bounded.toJPEG(78).toString('base64')}`;
    },
    'feedback:record-delivery': (_event, raw: unknown) =>
      recordFeedbackDelivery(raw, deps.record),
  };
}

interface AppearanceWindow {
  isDestroyed(): boolean;
  setBackgroundColor(color: string): void;
  webContents: { send(channel: string, ...args: unknown[]): void };
}

/** What the synchronous first-paint read answers, per the contract. */
type BootstrapAnswer =
  DesktopBridgeSyncRequests['app:appearance-bootstrap']['result'];

/**
 * The OS appearance, read three ways: a synchronous first-paint snapshot the
 * preload takes before any renderer pixel is chosen, two trusted reads, and a
 * broadcast whenever the OS changes it.
 */
export function createAppearanceIpc(deps: {
  nativeTheme: Pick<
    NativeTheme,
    | 'shouldUseDarkColors'
    | 'shouldUseHighContrastColors'
    | 'shouldUseInvertedColorScheme'
  > & { on(event: 'updated', listener: () => void): unknown };
  getAccentColor: (() => string) | undefined;
  appearancePreference: () => ElectronAppearancePreferencesV1 | undefined;
  safeTheme: boolean;
  allWindows: () => AppearanceWindow[];
  assertTrustedSender: (event: IpcMainEvent) => void;
}): {
  channels: TrustedChannels;
  /** The synchronous first-paint read and the OS-change broadcast. */
  register(
    onSync: (
      channel: DesktopBridgeSyncChannel,
      listener: (event: IpcMainEvent) => void
    ) => void
  ): void;
} {
  const { nativeTheme } = deps;
  // Optional ENG-032 action overlay input: '#RRGGBB' or null off-macOS.
  // The selected theme remains the default and Project identity stays separate.
  const systemAccentColor = () => {
    try {
      const accent = deps.getAccentColor?.();
      return accent ? `#${accent.slice(0, 6)}` : null;
    } catch {
      return null;
    }
  };
  const appearanceSnapshot = () => ({
    dark: nativeTheme.shouldUseDarkColors,
    highContrast: nativeTheme.shouldUseHighContrastColors,
    invertedColors: nativeTheme.shouldUseInvertedColorScheme,
    systemAccent: systemAccentColor(),
    safeTheme: deps.safeTheme,
  });

  return {
    channels: {
      'app:accent-color': systemAccentColor,
      'app:appearance': appearanceSnapshot,
    },
    register(onSync) {
      // Preload executes before the document's inline first-paint script. A
      // tiny synchronous read is intentional here: it lets Electron's durable
      // settings, including one-launch safe mode, win before any renderer
      // pixels are chosen.
      onSync('app:appearance-bootstrap', event => {
        // Unlike handleTrusted (ipcMain.handle), Electron does not catch a
        // throw from a plain ipcMain.on listener — it becomes an uncaught
        // main-process exception and surfaces as the native crash dialog. A
        // rejected sender here (e.g. querying event.senderFrame
        // mid-navigation) must fail closed into the renderer's existing
        // first-paint recovery theme instead.
        const refused: BootstrapAnswer = undefined;
        try {
          deps.assertTrustedSender(event);
        } catch {
          event.returnValue = refused;
          return;
        }
        const answer: BootstrapAnswer = rendererAppearanceBootstrapSnapshot(
          deps.appearancePreference(),
          deps.safeTheme,
          nativeTheme.shouldUseDarkColors
        );
        event.returnValue = answer;
      });
      nativeTheme.on('updated', () => {
        refreshNativeWindowBackgrounds(
          deps.appearancePreference(),
          nativeTheme,
          deps.allWindows(),
          { safeTheme: deps.safeTheme }
        );
        broadcastToWindows(
          deps.allWindows(),
          'app:appearance-changed',
          appearanceSnapshot()
        );
      });
    },
  };
}

/** The part of the Electron API main's own tables are wired to. */
interface MainChannelsElectron {
  app: {
    getVersion(): string;
    readonly isPackaged: boolean;
    getAppPath(): string;
    getPath(name: 'userData' | 'downloads'): string;
    getLocale(): string;
  };
  BrowserWindow: {
    fromWebContents(sender: WebContents): BrowserWindow | null;
    getAllWindows(): BrowserWindow[];
  };
  shell: { showItemInFolder(fullPath: string): void };
  nativeTheme: Parameters<typeof createAppearanceIpc>[0]['nativeTheme'];
  systemPreferences: { getAccentColor?: () => string };
  ipcMain: {
    on(
      channel: DesktopBridgeSyncChannel,
      listener: (event: IpcMainEvent) => void
    ): unknown;
  };
}

/**
 * The OS appearance, registered before any window exists. A window's preload
 * asks for its first-paint appearance synchronously, and Electron never
 * answers a `sendSync` that finds no listener: the renderer hangs, the launch
 * screen never paints, and a new window cannot enter the workspace after it
 * (BUG-308). Returns the trusted reads `registerMainChannels` registers with
 * the rest of main's channels.
 */
export function registerAppearanceIpc(deps: {
  electron: Pick<
    MainChannelsElectron,
    'BrowserWindow' | 'ipcMain' | 'nativeTheme' | 'systemPreferences'
  >;
  assertTrustedSender: (event: IpcMainEvent) => void;
  safeTheme: boolean;
  appearancePreference: () => ElectronAppearancePreferencesV1 | undefined;
}): TrustedChannels {
  const { electron } = deps;
  const appearance = createAppearanceIpc({
    nativeTheme: electron.nativeTheme,
    getAccentColor: electron.systemPreferences.getAccentColor
      ? () => electron.systemPreferences.getAccentColor!()
      : undefined,
    appearancePreference: deps.appearancePreference,
    safeTheme: deps.safeTheme,
    allWindows: () => electron.BrowserWindow.getAllWindows(),
    assertTrustedSender: deps.assertTrustedSender,
  });
  appearance.register((channel, listener) =>
    electron.ipcMain.on(channel, listener)
  );
  return appearance.channels;
}

/**
 * Main's own channels, keyed by name and registered through the one trusted
 * door (`handle` is `handleTrusted`): sign-in, the folder picker, build info
 * and diagnostics, the OS appearance, and whatever tables other owners hand
 * in (the menu's, the checkpoint handshake's). Runtime state is read at call
 * time, because this runs before the auth and Session runtime exist.
 */
export function registerMainChannels(deps: {
  electron: MainChannelsElectron;
  handle: Parameters<typeof registerTrustedChannels>[1];
  assertTrustedSender: (event: IpcMainEvent) => void;
  build: {
    buildInfo: BuildInfo;
    distribution: ResolvedDistribution;
    identity: DistributionIdentity;
  };
  runtime: {
    readonly authCoordinator: AuthCoordinatorPort | null;
    recordAuthDiagnostic: AuthDiagnosticRecorder;
    safeAuthError(error: unknown): ElectronAuthError;
    currentUpdateStatus(): Record<string, unknown> | null;
    liveSessionCount(): number;
  };
  env: NodeJS.ProcessEnv;
  /** The OS appearance's trusted reads (`registerAppearanceIpc`). */
  appearance: TrustedChannels;
  /** The one owner of native dialogs (`native-dialogs.ts`). */
  nativeDialogs: NativeDialogBroker<BrowserWindow>;
  record: DiagnosticRecorder;
  /** `trustedChannelActivity` from the door `handle` registers through. */
  channelActivity: (channel: string) => TrustedChannelActivity | null;
  tables: readonly TrustedChannels[];
  /** Other owners' synchronous reads. */
  syncRegistrations?: ReadonlyArray<
    (
      onSync: (
        channel: DesktopBridgeSyncChannel,
        listener: (event: IpcMainEvent) => void
      ) => void
    ) => void
  >;
}): void {
  const { electron, runtime, build } = deps;
  const windowFor = (sender: WebContents) =>
    electron.BrowserWindow.fromWebContents(sender);
  registerTrustedChannels(
    [
      authChannels({
        coordinator: () => runtime.authCoordinator,
        record: (event, fields) => runtime.recordAuthDiagnostic(event, fields),
        safeAuthError: error => runtime.safeAuthError(error),
        env: deps.env,
      }),
      dialogChannels({
        openDirectory: (parent, title) =>
          deps.nativeDialogs.openDirectory(parent, title),
        windowFor,
        env: deps.env,
      }),
      appChannels({
        buildInfo: () => ({
          ...build.buildInfo,
          // marketed version alongside the exact sha (ENG-025 feedback stamping)
          version: electron.app.getVersion(),
          distribution: {
            contract: build.distribution.contract,
            digest: build.distribution.digest,
            identity: build.identity,
            capabilities: distributionIpcCapabilities(
              build.distribution.contract
            ),
          },
        }),
        reports: createDiagnosticsReports({
          input: () => ({
            build: build.buildInfo,
            appVersion: electron.app.getVersion(),
            packaged: electron.app.isPackaged,
            installPath: electron.app.getAppPath(),
            logDirectory: path.join(electron.app.getPath('userData'), 'logs'),
            updateStatus: runtime.currentUpdateStatus(),
            liveSessions: runtime.liveSessionCount(),
            locale: electron.app.getLocale(),
            pseudonymKey: readOrCreatePseudonymKey(
              electron.app.getPath('userData')
            ),
          }),
          downloadsPath: () => electron.app.getPath('downloads'),
          showItemInFolder: filePath =>
            electron.shell.showItemInFolder(filePath),
          record: deps.record,
        }),
        record: deps.record,
        windowFor,
        channelActivity: deps.channelActivity,
      }),
      deps.appearance,
      ...deps.tables,
    ],
    deps.handle
  );
  const onSync = (
    channel: DesktopBridgeSyncChannel,
    listener: (event: IpcMainEvent) => void
  ) => electron.ipcMain.on(channel, listener);
  for (const register of deps.syncRegistrations ?? []) register(onSync);
}
