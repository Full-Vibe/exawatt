import { existsSync } from 'fs';
import path from 'path';
import {
  app,
  autoUpdater as nativeUpdater,
  BrowserWindow,
  session,
} from 'electron';
import {
  autoUpdater as electronUpdater,
  type Logger,
  type UpdateInfo,
} from 'electron-updater';
import { NET_SESSION_NAME } from 'electron-updater/out/electronHttpExecutor';
import { handleTrusted } from './ipc-security';
import type { NativeDialogBroker } from './native-dialogs';
import {
  createDiagnosticsLog,
  type DiagnosticRecorder,
} from './diagnostics-log';
import type {
  HostPowerSnapshot,
  ProductUpdateCheckOutcome,
  ProductUpdateRestartOutcome,
  ProductUpdateStatus,
  UpdaterDisabledReason,
} from '@exawatt/core/desktop-bridge';
import { broadcastToWindows } from './window-broadcast';
import {
  createUpdateCheckScheduler,
  UPDATE_CHECK_POLICY,
  UPDATES_NOT_STARTED_DIALOG,
  type UpdateCheckFinished,
  type UpdateCheckScheduler,
  type UpdateCheckTrigger,
} from './update-check-scheduler';
import {
  createNativeStaging,
  UPDATE_REPLACED,
  watchNativeInstall,
  type NativeStaging,
  type NativeUpdater,
} from './updater-staging';
import type { InstallFailure } from './run-state';

/**
 * The product updater (ENG-030, BUG-286, BUG-365): electron-updater finds and
 * downloads a release, Squirrel.Mac stages and installs it. This module
 * changes nothing about what is downloaded, verified or installed. It owns
 * when the feed is asked (`update-check-scheduler.ts`), what is known about
 * the answer, and what the operator is told.
 *
 * What is known is kept as separate facts, each about a version:
 *
 * - `ready`: the update that is downloaded and can be installed now.
 * - `incoming`: the version being downloaded.
 * - `failure`: the one failure the notice is showing, and what it is about.
 * - `lastCheck`: how the most recent check ended.
 *
 * The status every window reads is derived from them (`headline`). It used
 * to be one mutable phase and a version-less `downloaded` latch, so a check
 * that failed after an update was ready replaced Restart to Update with
 * "Update failed", and Squirrel accepting one version marked another staged.
 *
 * A check nobody asked for runs behind whatever the notice says: it speaks
 * when it finds something to act on, and its failures are recorded and
 * retried. They are shown once checks have failed for a whole day.
 */

/**
 * The two updaters this module drives: electron-updater's (feed, download)
 * and Electron's native one (Squirrel.Mac). A test launch may substitute a
 * double with the same surface (`updater-test-double.ts`); nothing else does.
 */
export interface ProductUpdaterBoundary {
  updater: {
    setFeedURL(url: string): void;
    logger: Logger | null;
    autoDownload: boolean;
    autoInstallOnAppQuit: boolean;
    allowPrerelease: boolean;
    on(event: 'checking-for-update', listener: () => void): unknown;
    on(
      event: 'update-available' | 'update-not-available',
      listener: (info: UpdateInfo) => void
    ): unknown;
    on(
      event: 'update-downloaded',
      listener: (info: UpdateInfo & { downloadedFile?: string }) => void
    ): unknown;
    on(
      event: 'download-progress',
      listener: (progress: { percent: number }) => void
    ): unknown;
    on(event: 'error', listener: (error: Error) => void): unknown;
    /** Null when the updater is inactive; otherwise the feed's answer. */
    checkForUpdates(): Promise<{
      isUpdateAvailable: boolean;
      downloadPromise?: Promise<string[]> | null;
    } | null>;
    quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  };
  native: NativeUpdater;
  /**
   * Ends the feed requests of a check that did not answer. electron-updater
   * offers no way to cancel a check, and keeps a stalled one as "the check
   * in progress" until its request settles; ending the request is what
   * settles it.
   */
  abortRequests(): void | Promise<void>;
}

/** Null until a test launch substitutes a double; read through `updaters()`. */
let substituted: ProductUpdaterBoundary | null = null;
function updaters(): ProductUpdaterBoundary {
  return (
    substituted ?? {
      updater: electronUpdater,
      native: nativeUpdater,
      // electron-updater sends every request through its own session.
      abortRequests: () =>
        session.fromPartition(NET_SESSION_NAME).closeAllConnections(),
    }
  );
}

/** What a shown failure is about. Staging and install failures are about the
 *  version that is ready; they stay until that version is dealt with. */
type UpdateFailureKind = 'check' | 'download' | 'staging' | 'install';

interface UpdateFacts {
  enabled: boolean;
  disabledReason: UpdaterDisabledReason | null;
  logPath: string | null;
  /** The newest version the feed has named, in either answer. */
  latestVersion: string | null;
  ready: { version: string; staged: boolean; file: string | null } | null;
  incoming: { version: string; percent: number | null } | null;
  /** A check whose progress the notice shows: one the operator asked for,
   *  or the first of the run. */
  shownCheck: boolean;
  failure: {
    kind: UpdateFailureKind;
    version: string | null;
    reason: string;
  } | null;
  lastCheck: { outcome: ProductUpdateCheckOutcome; at: number } | null;
}

const facts: UpdateFacts = {
  enabled: false,
  disabledReason: 'not-started',
  logPath: null,
  latestVersion: null,
  ready: null,
  incoming: null,
  shownCheck: false,
  failure: null,
  lastCheck: null,
};
const currentVersion = app.getVersion();
let registered = false;
let liveSessionCount = () => 0;
let scheduler: UpdateCheckScheduler | null = null;
/** True from asking the feed until it answers: an `error` then is the
 *  check's own, which the scheduler reports. */
let askingFeed = false;
/** True while the installer runs: a native `error` then is its refusal,
 *  which the lifecycle owner reports. */
let installing = false;
// The release on the button that started the active shutdown. The feed
// can finish a different download during confirmation, staging or teardown.
let restartVersion: string | null = null;

/** Automatic checks failing this long without an answer are shown. */
const QUIET_FAILURE_LIMIT_MS = 24 * 60 * 60_000;
const SHOWN_CHECKS: ReadonlySet<UpdateCheckTrigger> = new Set([
  'startup',
  'renderer',
  'menu',
]);

/** What the notice says, from the facts. */
function headline(): Pick<ProductUpdateStatus, 'phase' | 'percent' | 'error'> {
  const { failure, ready, incoming, shownCheck } = facts;
  if (failure && (failure.kind === 'staging' || failure.kind === 'install')) {
    return { phase: 'error', percent: null, error: failure.reason };
  }
  if (ready) return { phase: 'downloaded', percent: 100, error: null };
  if (incoming) {
    return incoming.percent === null
      ? { phase: 'available', percent: 0, error: null }
      : { phase: 'downloading', percent: incoming.percent, error: null };
  }
  if (shownCheck) return { phase: 'checking', percent: null, error: null };
  if (failure) return { phase: 'error', percent: null, error: failure.reason };
  return { phase: 'idle', percent: null, error: null };
}

function snapshot(): ProductUpdateStatus {
  return {
    ...headline(),
    currentVersion,
    availableVersion: facts.latestVersion,
    liveSessions: liveSessionCount(),
    ready: facts.ready
      ? { version: facts.ready.version, staged: facts.ready.staged }
      : null,
    lastCheck: facts.lastCheck,
    enabled: facts.enabled,
    disabledReason: facts.disabledReason,
    logPath: facts.logPath,
  };
}

/**
 * Squirrel.Mac's view of the downloaded update (BUG-286): one staging per
 * native updater, so a test launch's double gets its own.
 */
let staging: { native: NativeUpdater; staging: NativeStaging } | null = null;
function nativeStaging(): NativeStaging {
  const native = updaters().native;
  if (staging?.native !== native) {
    const created = createNativeStaging(native, {
      accepted: ({ version, late }) => {
        record('updater.staged', { availableVersion: version, late });
        if (facts.ready?.version !== version) return;
        facts.ready = { ...facts.ready, staged: true };
        // The restart stopped waiting and said this version failed;
        // Squirrel has it now, so the notice offers Restart to Update.
        if (
          facts.failure?.kind === 'staging' &&
          facts.failure.version === version
        ) {
          facts.failure = null;
        }
        broadcast();
      },
      refused: (reason, { version, late }) => {
        record('updater.stage-failed', {
          availableVersion: version,
          reason,
          late,
        });
        // A caller still waiting reports the refusal itself
        // (`reportUpdateRefused`); a late one has nobody else to.
        if (late && facts.ready?.version === version) {
          fail('staging', version, reason);
        }
      },
      superseded: ({ version, by, reason }) =>
        record('updater.stage-superseded', {
          availableVersion: version,
          replacedBy: by,
          reason,
        }),
    });
    // A staging made after the download still stages that download.
    if (facts.ready) created.downloaded(facts.ready.version);
    staging = { native, staging: created };
  }
  return staging.staging;
}

/**
 * Update failures used to leave no evidence anywhere (ENG-030 OS1.6). The
 * packaged app's stdout goes nowhere, electron-updater's default logger is
 * bare `console`, and the renderer notice showed "Update failed" with the
 * reason discarded. Diagnosing an external user's stuck version took a
 * terminal relaunch on their machine. Everything the updater knows now lands
 * in `userData/logs/updater.jsonl`, which is one file to ask for.
 */
let record: DiagnosticRecorder = () => {};

function broadcast(): void {
  broadcastToWindows(
    BrowserWindow.getAllWindows(),
    'app:update-status',
    snapshot()
  );
}

function fail(
  kind: UpdateFailureKind,
  failedVersion: string | null,
  reason: string
): void {
  facts.failure = {
    kind,
    version: failedVersion,
    reason: (reason || 'No reason was reported.').slice(0, 300),
  };
  broadcast();
}

function version(info: UpdateInfo): string {
  return info.version || 'unknown';
}

function describeError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { message: String(error) };
  const candidate = error as Error & { code?: unknown; statusCode?: unknown };
  return {
    name: error.name,
    message: error.message,
    ...(typeof candidate.code === 'string' ? { code: candidate.code } : {}),
    ...(typeof candidate.statusCode === 'number'
      ? { statusCode: candidate.statusCode }
      : {}),
    stack: error.stack?.split('\n').slice(0, 12).join('\n'),
  };
}

/** A failed or cancelled replacement can remove an older unstaged zip.
 *  A staged version is already in Squirrel's custody. */
function withdrawMissingDownload(): boolean {
  const ready = facts.ready;
  if (!ready || ready.staged || !ready.file || existsSync(ready.file))
    return false;
  record('updater.ready-withdrawn', {
    availableVersion: ready.version,
    reason: 'download-removed',
  });
  facts.ready = null;
  return true;
}

interface ProductUpdaterRegistration {
  feedUrl: string;
  countLiveSessions: () => number;
  /** Starts the update restart; resolves when the shutdown ends either way. */
  restartForUpdate: () => Promise<boolean>;
  /** True once a shutdown is past its confirmation: no check starts then. */
  isShuttingDown: () => boolean;
  mainDiagnostics: DiagnosticRecorder;
  double?: ProductUpdaterBoundary | null;
}

export function registerProductUpdater(
  registration: ProductUpdaterRegistration
): void {
  liveSessionCount = registration.countLiveSessions;
  if (registered) return;
  substituted = registration.double ?? null;
  const autoUpdater: ProductUpdaterBoundary['updater'] =
    registration.double?.updater ?? electronUpdater;

  const logPath = path.join(app.getPath('userData'), 'logs', 'updater.jsonl');
  const updaterLog = createDiagnosticsLog(logPath);
  record = (event, fields) => {
    updaterLog(event, fields);
    // Keep verbose vendor chatter in updater.jsonl. Lifecycle outcomes
    // belong in main's diagnostic timeline as well.
    if (event !== 'updater.log') registration.mainDiagnostics(event, fields);
  };
  facts.logPath = logPath;

  // The resolved distribution is the runtime authority as well as the
  // builder authority. This prevents a copied or stale app-update.yml from
  // silently sending an otherwise valid distribution to a different feed.
  autoUpdater.setFeedURL(registration.feedUrl);

  // electron-updater's own chatter is the only place the real reason for a
  // failed download or a refused Squirrel install appears. Forward all of it.
  autoUpdater.logger = {
    info: message =>
      record('updater.log', { level: 'info', message: String(message) }),
    warn: message =>
      record('updater.log', { level: 'warn', message: String(message) }),
    error: message =>
      record('updater.log', { level: 'error', message: String(message) }),
    debug: message =>
      record('updater.log', { level: 'debug', message: String(message) }),
  };

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowPrerelease = false;

  autoUpdater.on('checking-for-update', () => {
    record('updater.checking', { currentVersion });
  });
  autoUpdater.on('update-available', info => {
    askingFeed = false;
    record('updater.available', {
      availableVersion: version(info),
      releaseDate: info.releaseDate,
    });
    facts.latestVersion = version(info);
    facts.incoming = { version: version(info), percent: null };
    incomingSeenAt = Date.now();
    clearFailure('check', 'download');
    broadcast();
  });
  autoUpdater.on('update-not-available', info => {
    askingFeed = false;
    record('updater.not-available', { latestVersion: version(info) });
    facts.latestVersion = version(info);
    facts.incoming = null;
    clearFailure('check', 'download');
    broadcast();
  });
  autoUpdater.on('download-progress', progress => {
    facts.incoming = {
      version: facts.incoming?.version ?? facts.latestVersion ?? 'unknown',
      percent: Math.max(0, Math.min(100, progress.percent)),
    };
    incomingSeenAt = Date.now();
    broadcast();
  });
  autoUpdater.on('update-downloaded', info => {
    const downloaded = version(info);
    nativeStaging().downloaded(downloaded);
    record('updater.downloaded', { availableVersion: downloaded });
    facts.latestVersion ??= downloaded;
    facts.ready = {
      version: downloaded,
      staged: false,
      file: info.downloadedFile ?? null,
    };
    facts.incoming = null;
    facts.failure = null;
    broadcast();
  });
  autoUpdater.on('error', error => {
    record('updater.error', {
      phase: headline().phase,
      availableVersion: facts.incoming?.version ?? facts.latestVersion,
      askingFeed,
      ...describeError(error),
    });
    // The check's own failure is the scheduler's to report, and Squirrel's
    // answer to a staging or an install is reported by whoever asked it
    // (electron-updater repeats every native error here).
    if (askingFeed || installing || nativeStaging().busy) return;
    const failedVersion = facts.incoming?.version ?? facts.latestVersion;
    facts.incoming = null;
    withdrawMissingDownload();
    fail('download', failedVersion, error.message);
  });

  scheduler = createUpdateCheckScheduler({
    check: askFeed,
    abort: () => updaters().abortRequests(),
    finished: checkFinished,
    isShuttingDown: () =>
      restartVersion !== null || registration.isShuttingDown(),
    isDownloading: downloadStillMoving,
    record,
  });

  handleTrusted('app:get-update-status', () => snapshot());
  handleTrusted('app:check-for-updates', async () => {
    if (facts.enabled) await scheduler?.request('renderer');
    return snapshot();
  });
  handleTrusted(
    'app:restart-update',
    (_event, requested: unknown): ProductUpdateRestartOutcome => {
      if (withdrawMissingDownload()) {
        fail(
          'download',
          facts.latestVersion,
          'The download is missing. Check for updates again.'
        );
      }
      const ready = facts.ready;
      if (!ready) return 'not-ready';
      if (
        requested !== ready.version ||
        (restartVersion !== null && requested !== restartVersion)
      ) {
        record('updater.restart-superseded', {
          requested: typeof requested === 'string' ? requested : null,
          availableVersion: ready.version,
        });
        return 'superseded';
      }
      if (restartVersion !== null) return 'started';
      restartVersion = ready.version;
      record('updater.restart-requested', { availableVersion: ready.version });
      // The shutdown reports its own progress and its own refusal; this
      // answer says only that it began. A restart that throws instead is
      // said on the notice, with the version still ready to try again: the
      // click used to end in nothing.
      const restart = async () => {
        try {
          await registration.restartForUpdate();
        } catch (error) {
          record('updater.restart-failed', describeError(error));
          fail(
            'staging',
            ready.version,
            `The restart did not start. ${error instanceof Error ? error.message : String(error)}`
          );
        } finally {
          restartVersion = null;
        }
      };
      void restart();
      return 'started';
    }
  );
  registered = true;
}

/** A download with no progress for this long is treated as stopped. */
const DOWNLOAD_STALL_MS = 10 * 60_000;
let incomingSeenAt = 0;

/**
 * Whether an update is downloading. A download that has gone quiet is ended
 * here instead of answered "yes" for the rest of the run: nothing else
 * clears `incoming` but electron-updater's own events, and a stalled
 * download sends none.
 */
function downloadStillMoving(): boolean {
  const incoming = facts.incoming;
  if (!incoming) return false;
  const quietMs = Date.now() - incomingSeenAt;
  if (quietMs < DOWNLOAD_STALL_MS) return true;
  record('updater.download-stalled', {
    availableVersion: incoming.version,
    percent: incoming.percent,
    quietMs,
  });
  void Promise.resolve()
    .then(() => updaters().abortRequests())
    .catch(error => record('updater.abort-failed', describeError(error)));
  facts.incoming = null;
  fail('download', incoming.version, 'The download stopped making progress.');
  return false;
}

function clearFailure(...kinds: UpdateFailureKind[]): void {
  if (facts.failure && kinds.includes(facts.failure.kind)) facts.failure = null;
}

/** The scheduler's one question to the feed. */
async function askFeed(trigger: UpdateCheckTrigger): Promise<boolean> {
  askingFeed = true;
  if (SHOWN_CHECKS.has(trigger)) {
    facts.shownCheck = true;
    clearFailure('check');
    broadcast();
  }
  try {
    const result = await updaters().updater.checkForUpdates();
    // The check resolves before the download. electron-updater dispatches
    // an error and then rejects this separate promise (cancellation only
    // rejects). Observe both without holding the feed scheduler open.
    const incoming = facts.incoming;
    void result?.downloadPromise?.catch(error => {
      record('updater.download-failed', describeError(error));
      const withdrawn = withdrawMissingDownload();
      if (incoming && facts.incoming?.version === incoming.version) {
        facts.incoming = null;
        fail(
          'download',
          incoming.version,
          error instanceof Error ? error.message : String(error)
        );
      } else if (withdrawn) {
        broadcast();
      }
    });
    return result?.isUpdateAvailable === true;
  } finally {
    askingFeed = false;
  }
}

function checkFinished(result: UpdateCheckFinished): void {
  facts.lastCheck = { outcome: result.outcome, at: result.at };
  facts.shownCheck = false;
  const failed = result.outcome === 'failed' || result.outcome === 'timed-out';
  if (!failed) {
    clearFailure('check');
  } else if (
    (SHOWN_CHECKS.has(result.trigger) ||
      result.failingForMs >= QUIET_FAILURE_LIMIT_MS) &&
    (facts.failure === null || facts.failure.kind === 'check')
  ) {
    facts.failure = {
      kind: 'check',
      version: null,
      reason:
        result.error ??
        `The update server did not answer within ${Math.round(UPDATE_CHECK_POLICY.deadlineMs / 1000)} seconds.`,
    };
  }
  broadcast();
}

/** Read-only snapshot for callers outside the IPC handler (ENG-025 F5). */
export function currentUpdateStatus(): ProductUpdateStatus {
  return snapshot();
}

/**
 * The restart's first step, before anything stops: hand the download to
 * Squirrel.Mac and wait for it to accept or refuse it (BUG-286). Resolves
 * null once it is accepted, or with the refusal. The lifecycle owner bounds
 * the wait and lets the operator cancel it; `signal` ends this wait, and
 * Squirrel's later answer still lands (`nativeStaging`).
 */
export async function prepareProductUpdate(
  signal?: AbortSignal
): Promise<string | null> {
  const ready = facts.ready;
  if (restartVersion !== null && restartVersion !== ready?.version)
    return UPDATE_REPLACED;
  if (!ready) throw new Error('No downloaded update is ready');
  if (process.platform !== 'darwin' || ready.staged) return null;
  record('updater.staging', { availableVersion: ready.version });
  const reason = await nativeStaging().stage(signal);
  return facts.ready?.version === ready.version ? reason : UPDATE_REPLACED;
}

/** The update did not go ahead: the notice says why, every agent still runs. */
export function reportUpdateRefused(reason: string): void {
  const refused = restartVersion ?? facts.ready?.version ?? facts.latestVersion;
  record('updater.refused', { availableVersion: refused, reason });
  fail('staging', refused, reason);
}

/**
 * The shutdown's handoff. Everything has already stopped; resolves only if
 * the install fails, with the reason, so the lifecycle owner can relaunch
 * the current version instead of sitting on "Closing…".
 */
export async function installProductUpdate(
  signal?: AbortSignal
): Promise<string> {
  const ready = facts.ready;
  if (
    !ready ||
    ready.version !== restartVersion ||
    (process.platform === 'darwin' && !ready.staged)
  ) {
    record('updater.install-refused', {
      requested: restartVersion,
      availableVersion: ready?.version,
    });
    fail('install', restartVersion, UPDATE_REPLACED);
    return UPDATE_REPLACED;
  }
  record('updater.installing', { availableVersion: ready.version });
  installing = true;
  try {
    const reason = await watchNativeInstall(
      updaters().native,
      () => updaters().updater.quitAndInstall(false, true),
      signal
    );
    record('updater.install-failed', {
      availableVersion: ready.version,
      reason,
    });
    // The renderer must be able to replace Closing with the refusal
    // before the shutdown owner starts relaunching the current version.
    fail('install', ready.version, reason);
    return reason;
  } finally {
    installing = false;
  }
}

/** What the run record keeps when the install fails after everything stopped. */
export function installFailure(reason: string): InstallFailure {
  return {
    fromVersion: currentVersion,
    toVersion: restartVersion ?? facts.ready?.version ?? facts.latestVersion,
    reason: reason.slice(0, 300),
  };
}

/**
 * The macOS app menu's Check for Updates. Its job on a support call is to
 * turn any silent state into a sentence the user can read back: an updater
 * that has not started, no update channel, a check that could not run or did
 * not answer, an update in flight, or the actual failure. It reports what
 * this check found, never a status left by an earlier one.
 */
export async function checkForUpdatesFromMenu(
  dialogs: Pick<NativeDialogBroker<BrowserWindow>, 'messageBox'>
): Promise<void> {
  const productName = app.name;
  const detailSuffix = facts.logPath ? `\n\nDiagnostics: ${facts.logPath}` : '';

  if (facts.disabledReason === 'not-started' || !scheduler) {
    await dialogs.messageBox(null, { ...UPDATES_NOT_STARTED_DIALOG });
    return;
  }
  if (!facts.enabled) {
    record('updater.check-requested', { trigger: 'menu', enabled: false });
    // 'no-feed-config' is the only one of these a released build can hit, and
    // the user cannot fix it from inside the app: the build itself is missing
    // its update channel, so the way forward is a fresh download.
    const detail =
      facts.disabledReason === 'no-feed-config'
        ? `${productName} ${currentVersion} was packaged without an update channel, so it cannot check for new versions. Download the current release from your distributor and replace this copy.${detailSuffix}`
        : `This copy of ${productName} ${currentVersion} was installed directly rather than from a signed release, so it has no update channel. Install the latest signed release to turn automatic updates on.`;
    await dialogs.messageBox(null, {
      type: facts.disabledReason === 'no-feed-config' ? 'warning' : 'info',
      message: 'Automatic updates are off for this build.',
      detail,
      buttons: ['OK'],
    });
    return;
  }

  const run = await scheduler.request('menu');
  const status = snapshot();
  if (status.ready) {
    await dialogs.messageBox(null, {
      type: 'info',
      message: `${productName} ${status.ready.version} is ready to install.`,
      detail: 'Restart to finish updating.',
      buttons: ['OK'],
    });
    return;
  }
  if (!run.ran && run.because === 'shutting-down') {
    await dialogs.messageBox(null, {
      type: 'info',
      message: `${productName} is closing.`,
      detail: 'Check for updates after it reopens.',
      buttons: ['OK'],
    });
    return;
  }
  if (run.ran && (run.outcome === 'failed' || run.outcome === 'timed-out')) {
    await dialogs.messageBox(null, {
      type: 'warning',
      message: `${productName} ${currentVersion} could not check for updates.`,
      detail: `${status.error ?? 'No reason was reported.'}${detailSuffix}`,
      buttons: ['OK'],
    });
    return;
  }
  if (status.phase === 'error') {
    await dialogs.messageBox(null, {
      type: 'warning',
      message: `${productName} ${currentVersion} could not update.`,
      detail: `${status.error ?? 'No reason was reported.'}${detailSuffix}`,
      buttons: ['OK'],
    });
    return;
  }
  if (status.phase === 'available' || status.phase === 'downloading') {
    await dialogs.messageBox(null, {
      type: 'info',
      message: `Downloading ${productName} ${facts.incoming?.version ?? status.availableVersion}.`,
      detail: `${productName} will offer to restart when the download finishes.`,
      buttons: ['OK'],
    });
    return;
  }
  await dialogs.messageBox(null, {
    type: 'info',
    message: `${productName} ${currentVersion} is up to date.`,
    detail: `Latest available version: ${status.availableVersion ?? currentVersion}.`,
    buttons: ['OK'],
  });
}

/**
 * A build with no `app-update.yml` is not a build with a broken network: it
 * has no feed at all, and electron-updater's `loadUpdateConfig` reads that
 * file with a bare `readFile`, so the first check rejects with ENOENT and
 * every launch after it repeats. Six signed releases shipped that way
 * (BUG-015, incident `0009`). The packaging guard makes it unshippable; this
 * makes it legible if it ever ships again, because "no update channel" is a
 * true sentence a user can act on and a recurring "Update failed" is not.
 */
export function updaterDisabledReason(input: {
  signedDelivery: boolean;
  packaged: boolean;
  testRun: boolean;
  hasFeedConfig: boolean;
}): UpdaterDisabledReason | null {
  if (!input.signedDelivery) return 'unsigned-delivery';
  if (!input.packaged) return 'not-packaged';
  if (input.testRun) return 'test-run';
  if (!input.hasFeedConfig) return 'no-feed-config';
  return null;
}

/**
 * Starts checking. `lastInstallFailure` is the previous run's failed install,
 * from the run record: shown while this is still the version it failed to
 * leave. The check that would replace it with "ready to install" waits one
 * full interval, so the reason stays readable; it used to be skipped for the
 * whole run. `hostPower` is the app's wake signal: any power event that
 * leaves the host awake re-reads the clock.
 */
export function startProductUpdater(
  enabled: boolean,
  lastInstallFailure: InstallFailure | null,
  hostPower: {
    subscribe(listener: (snapshot: HostPowerSnapshot) => void): unknown;
  } | null = null
): void {
  const packaged = app.isPackaged;
  const reason = updaterDisabledReason({
    signedDelivery: enabled,
    packaged,
    testRun: process.env.EXAWATT_TEST === '1',
    // only meaningful once packaged; an unpacked run has already bailed out
    hasFeedConfig:
      !packaged ||
      existsSync(path.join(process.resourcesPath, 'app-update.yml')),
  });
  facts.enabled = reason === null;
  facts.disabledReason = reason;
  record('updater.startup', {
    currentVersion,
    enabled: facts.enabled,
    ...(reason ? { disabledReason: reason } : {}),
  });
  if (reason !== null || !scheduler) {
    broadcast();
    return;
  }
  let firstCheckMs: number = UPDATE_CHECK_POLICY.firstCheckMs;
  if (lastInstallFailure?.fromVersion === currentVersion) {
    record('updater.install-failure-reported', { ...lastInstallFailure });
    facts.failure = {
      kind: 'install',
      version: lastInstallFailure.toVersion,
      reason: lastInstallFailure.reason || 'No reason was reported.',
    };
    firstCheckMs = UPDATE_CHECK_POLICY.intervalMs;
  }
  broadcast();
  const checks = scheduler;
  checks.start(firstCheckMs);
  hostPower?.subscribe(snapshot => {
    if (snapshot.systemSleep === 'awake') checks.wake();
  });
}
