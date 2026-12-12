import type { HostPowerObserver } from './host-power';
import type { BrowserWindow, Cookies } from 'electron';
import type { NativeDialogBroker } from './native-dialogs';
import path from 'path';
import type { DistributionContractV2 } from '@exawatt/core/distribution';
import { registerAnalyticsIPC } from './analytics-ipc';
import { createElectronAuthCookies } from './auth-cookies';
import type { ElectronAuthCoordinator } from './auth-coordinator';
import type { AuthDiagnosticRecorder } from './auth-diagnostics';
import { ClaudePlanAccountService } from './consumption/claude-plan-account';
import { CodexPlanAccountService } from './consumption/codex-plan-account';
import { GooglePlanAccountService } from './consumption/google-plan-account';
import { ProviderPlanCompositeSource } from './consumption/provider-plan-composite';
import { sampleRetentionPolicy } from './consumption/retention-policy';
import { UsageAlertService } from './consumption/usage-alert-service';
import { postUsageAlert } from './consumption/usage-alert-notifier';
import { ConsumptionScannerService } from './consumption/scanner-service';
import { registerConsumptionIPC } from './consumption-ipc';
import {
  boundDiagnosticRecorderPerEvent,
  type DiagnosticRecorder,
} from './diagnostics-log';
import { watchInstalledBuild } from './installed-build';
import { registerIpcModules } from './ipc-table';
import type { StartupStage } from './launch-screen';
import { registerOperatorStatsIPC } from './operator-stats-ipc';
import type { PtySessionManager } from './pty/session-manager';
import type { PreviousRun, RunStateStore } from './run-state';
import {
  createTestUpdaterBoundary,
  testProductUpdate,
} from './updater-test-double';
import {
  isClaudePlanWindowsEnabled,
  isCodexPlanWindowsEnabled,
  isGooglePlanWindowsEnabled,
  loadSettings,
  usageAlertPreferences,
} from './settings-store';
import type { ShutdownCoordinator } from './shutdown-coordinator';
import type { ShutdownSequence } from './shutdown-sequence';
import { registerSystemShortcutIPC } from './system-shortcuts';
import { UPDATES_NOT_STARTED_DIALOG } from './update-check-scheduler';
import type { NavigateOutcome } from './window';
import type {
  CommandEnginePhase,
  ElectronAuthError,
} from '@exawatt/core/desktop-bridge';

/**
 * The command surface: everything behind the launch frame. Bootstrap loads the
 * Session, auth, updater and roadmap runtime, builds the services they need,
 * registers every IPC module in one ordered table, constructs the shutdown
 * coordinator, and moves the window from the launch document to the
 * workspace.
 *
 * What the rest of main needs from that runtime lives on `CommandRuntime`,
 * which starts empty and is filled here. Every reader treats an empty field as
 * "not started yet", the same way the module globals it replaces did.
 *
 * Bootstrap can be run again after it fails (BUG-365). Each step that reads,
 * constructs or registers something is named in `StartupSteps`; a step that
 * finished answers from there, so a retry resumes at the step that failed
 * and nothing is registered or read twice.
 */

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** What startup has finished, and which step stopped the last attempt. */
class StartupSteps {
  private attempt = 0;
  private readonly done = new Map<string, unknown>();
  /** The first step that threw in the current attempt. */
  failed: string | null = null;

  /** A new attempt: what finished stays finished. */
  begin(): () => boolean {
    const id = ++this.attempt;
    this.failed = null;
    // A sibling of a failed step can finish after the failure screen is
    // visible, or while its replacement attempt is already in progress.
    return () => this.attempt === id && this.failed === null;
  }

  /** Runs a step that has not finished; answers from the record when it has. */
  once<T>(name: string, run: () => T): T {
    if (this.done.has(name)) return this.done.get(name) as T;
    try {
      const value = run();
      this.done.set(name, value);
      return value;
    } catch (error) {
      this.failed ??= name;
      throw error;
    }
  }

  async onceAsync<T>(name: string, run: () => Promise<T>): Promise<T> {
    // Cache the operation at admission. A retry joins a sibling still
    // writing the run record, and only the failed operation is evicted.
    const id = this.attempt;
    let pending = this.done.get(name) as Promise<T> | undefined;
    if (!pending) {
      pending = Promise.resolve().then(run);
      this.done.set(name, pending);
    }
    try {
      return await pending;
    } catch (error) {
      if (this.done.get(name) === pending) this.done.delete(name);
      if (this.attempt === id) this.failed ??= name;
      throw error;
    }
  }
}

export class CommandRuntime {
  readonly startup = new StartupSteps();
  /** `main.jsonl`, once the composition root has opened it. */
  record: DiagnosticRecorder = () => {};
  hostPower: HostPowerObserver | null = null;
  ptySessions: PtySessionManager | null = null;
  shutdownCoordinator: ShutdownCoordinator | null = null;
  consumptionScanner: ConsumptionScannerService | null = null;
  claudePlanAccount: ClaudePlanAccountService | null = null;
  codexPlanAccount: CodexPlanAccountService | null = null;
  googlePlanAccount: GooglePlanAccountService | null = null;
  usageAlerts: UsageAlertService | null = null;
  runStateStore: RunStateStore | null = null;
  /** What the previous run left: interruption, held state, install failure. */
  previousRun: PreviousRun | null = null;
  authCoordinator: ElectronAuthCoordinator | null = null;
  recordAuthDiagnostic: AuthDiagnosticRecorder = () => {};
  safeAuthError: (error: unknown) => ElectronAuthError = error => ({
    name: 'Error',
    message: error instanceof Error ? error.message : 'Authentication failed.',
  });
  /**
   * Any local process can invoke `exawatt://`, so a link outcome is forwarded
   * to the renderer only after it is recognized. Null until the auth runtime
   * loads, which makes an early deep link queue rather than arrive unvetted.
   */
  isLinkOutcome: ((value: unknown) => boolean) | null = null;
  disposePty: () => Promise<void> = async () => {};
  disposeRoadmapWatchers: () => void = () => {};
  prepareProductUpdate: (signal: AbortSignal) => Promise<string | null> =
    async () => {
      throw new Error('Product updates are not ready.');
    };
  reportUpdateRefused: (reason: string) => void = () => {};
  installProductUpdate: (signal: AbortSignal) => Promise<string> = async () => {
    throw new Error('Product updates are not ready.');
  };
  installFailure: (reason: string) => {
    fromVersion: string;
    toVersion: string | null;
    reason: string;
  } = reason => ({ fromVersion: '', toVersion: null, reason });
  /** Until the updater runtime loads, asking says so (it used to do nothing). */
  checkForUpdatesFromMenu: (
    dialogs: Pick<NativeDialogBroker<BrowserWindow>, 'messageBox'>
  ) => Promise<void> = async dialogs => {
    await dialogs.messageBox(null, { ...UPDATES_NOT_STARTED_DIALOG });
  };
  /** Null until the updater runtime loads; the report says so rather than
   *  inventing an idle status (ENG-025 F5). */
  currentUpdateStatus: () => Record<string, unknown> | null = () => null;
  /** The engine is ready and the renderer serves, so a window opens straight
   *  to the workspace. It does not wait on the first workspace load. */
  startupComplete = false;
  installedBuildWatch: ReturnType<typeof watchInstalledBuild> | null = null;

  /**
   * Abort any in-flight background scan, settle its state writes, and close
   * connected-source observation. The store is crash-safe (append-ordered,
   * atomic meta), so this is a courtesy flush, never a correctness
   * requirement — it must not delay quit. It runs only once a quit is
   * decided: nothing here is rebuilt, so disposing before "Quit and Stop?"
   * left a cancelled quit with usage, the plan panel and connected sources
   * dead until relaunch.
   */
  disposeServices(): void {
    this.consumptionScanner?.dispose().catch(error => {
      this.record('shutdown.scanner-not-closed', {
        error: error instanceof Error ? error.name : 'unknown',
      });
    });
    this.claudePlanAccount?.dispose();
    this.codexPlanAccount?.dispose();
    this.googlePlanAccount?.dispose();
    this.usageAlerts?.dispose();
    void this.disposeConnectedSources().catch(error =>
      this.record('shutdown.connected-sources-not-closed', {
        message: messageOf(error),
      })
    );
  }
  disposeConnectedSources: () => Promise<void> = async () => {};

  liveSessionCount(): number {
    return this.ptySessions
      ? this.ptySessions.list().filter(session => !session.exited).length
      : 0;
  }
}

/** The modules bootstrap loads lazily, so the launch frame never waits on them. */
async function loadCommandRuntimeModules() {
  const [
    agentSourcesIpc,
    ptyIpc,
    roadmapIpc,
    projectIpc,
    roadmapWatcher,
    sessionManager,
    updater,
    shutdown,
    runState,
    auth,
    authDiagnostics,
    connectedSourcesIpc,
    busIpc,
  ] = await Promise.all([
    import('./agent-sources-ipc'),
    import('./pty-ipc'),
    import('./roadmap/roadmap-ipc'),
    import('./projects/project-ipc'),
    import('./roadmap/roadmap-watcher'),
    import('./pty/session-manager'),
    import('./updater'),
    import('./shutdown-coordinator'),
    import('./run-state'),
    import('./auth-coordinator'),
    import('./auth-diagnostics'),
    import('./connected-sources-ipc'),
    import('./bus/bus-ipc'),
  ]);
  return {
    agentSourcesIpc,
    ptyIpc,
    roadmapIpc,
    projectIpc,
    roadmapWatcher,
    sessionManager,
    updater,
    shutdown,
    runState,
    auth,
    authDiagnostics,
    connectedSourcesIpc,
    busIpc,
  };
}

type CommandRuntimeModules = Awaited<
  ReturnType<typeof loadCommandRuntimeModules>
>;

interface CommandSurfaceDependencies {
  runtime: CommandRuntime;
  launch: {
    registerAppearance: () => void;
    ensureWindow: () => void;
    installPermissions: () => void;
    installServices: () => void;
  };
  showWorkspaceFailure: (reason: string) => void;
  isDev: boolean;
  isTest: boolean;
  env: NodeJS.ProcessEnv;
  build: {
    buildInfo: { sha: string; branch: string; delivery: 'dogfood' | 'signed' };
    distribution: { contract: DistributionContractV2 };
    identity: { productName: string };
  };
  /** The renderer origin: the dev server, or the packaged server once serving. */
  rendererReady: () => Promise<string>;
  pruneRendererLeftovers: () => void;
  setTrustedRendererOrigin: (url: string) => void;
  startupScreen: { update(stage: StartupStage): void };
  electron: {
    app: {
      getVersion(): string;
      readonly isPackaged: boolean;
      getPath(name: 'userData'): string;
    };
    net: Pick<Electron.Net, 'fetch'>;
    session: {
      defaultSession: { cookies: Pick<Cookies, 'get' | 'set' | 'remove'> };
    };
    shell: { openExternal(url: string): Promise<void> };
    BrowserWindow: { getAllWindows(): Electron.BrowserWindow[] };
  };
  /** Main's own channel tables (`app-ipc.ts`, the menu, checkpoints). */
  registerMainChannels: () => void;
  shutdownSequence: ShutdownSequence;
  rebuildMenu: () => void;
  mainDiagnostics: DiagnosticRecorder;
  setEnginePhase: (phase: CommandEnginePhase) => void;
  /** Navigates the main window to the workspace, if it still exists. The
   *  answer says whether it loaded; a rejection is a load that failed. */
  enterWorkspace: () => Promise<NavigateOutcome | void>;
  /** True once a shutdown is past its confirmation. */
  isShuttingDown: () => boolean;
  /** `app.quit()`: the test updater's install ends the app with it. */
  quitApp: () => void;
  loadRuntime?: () => Promise<CommandRuntimeModules>;
}

/** A load a reload aborted succeeds on the next try; one that keeps failing
 *  is not going to be fixed by a loop. */
const WORKSPACE_ENTRY_ATTEMPTS = 3;
const ENTERING_WORKSPACE_PROGRESS = 0.94;

export async function bootstrapCommandSurface(
  deps: CommandSurfaceDependencies
): Promise<void> {
  const { runtime, startupScreen } = deps;
  const steps = runtime.startup;
  const active = steps.begin();
  runtime.record = deps.mainDiagnostics;
  // The launch document can report a failed setup only once the preload's
  // synchronous appearance channel exists. Retry enters at the same place.
  steps.once('appearance', deps.launch.registerAppearance);
  deps.launch.ensureWindow();
  steps.once('permissions', deps.launch.installPermissions);
  deps.launch.installServices();
  const { app } = deps.electron;
  const userDataPath = () => app.getPath('userData');
  const buildInfo = deps.build.buildInfo;
  const distribution = deps.build.distribution.contract;
  /** An automated launch may drive Restart to Update through a double. */
  const testUpdate = deps.isTest
    ? testProductUpdate(deps.env.EXAWATT_TEST_PRODUCT_UPDATE)
    : null;
  /** Null when the distribution declares no update feed. */
  const productUpdateFeedUrl =
    distribution.updates?.feedUrl ??
    (testUpdate ? 'https://updates.invalid/test' : null);
  const rendererReady = steps
    .onceAsync('renderer', () => deps.rendererReady())
    .then(url => {
      if (!active()) return url;
      // The trusted origin is established by the step that establishes the
      // origin. It used to be set at the tail of bootstrap, which meant the
      // engine-state channel — the one surface whose whole job is to report a
      // failed bootstrap — would have rejected its own renderer (BUG-016).
      deps.setTrustedRendererOrigin(url);
      startupScreen.update({
        progress: 0.62,
        label: 'Renderer online',
        detail: 'Local command surface is accepting connections',
      });
      return url;
    });

  const runtimeReady = steps
    .onceAsync('runtime-modules', () =>
      (deps.loadRuntime ?? loadCommandRuntimeModules)()
    )
    .then(modules => {
      if (!active()) return modules;
      startupScreen.update({
        progress: 0.36,
        label: 'Command engine loaded',
        detail: 'Agent and Session services are initializing',
      });
      return modules;
    });

  const [trustedRendererUrl, modules] = await Promise.all([
    rendererReady,
    runtimeReady,
  ]);
  const ptySessions = modules.sessionManager.ptySessions;
  runtime.ptySessions = ptySessions;
  ptySessions.setProductName(deps.build.identity.productName);
  // Before persistence is configured: reading a Session's saved history is
  // the first thing that can fail and has to be recorded (BUG-358).
  ptySessions.setDiagnostics(deps.mainDiagnostics);
  runtime.disposePty = modules.ptyIpc.disposePty;
  runtime.disposeConnectedSources =
    modules.connectedSourcesIpc.disposeConnectedSources;
  runtime.disposeRoadmapWatchers =
    modules.roadmapWatcher.disposeRoadmapWatchers;
  if (productUpdateFeedUrl !== null) {
    runtime.prepareProductUpdate = modules.updater.prepareProductUpdate;
    runtime.reportUpdateRefused = modules.updater.reportUpdateRefused;
    runtime.installProductUpdate = modules.updater.installProductUpdate;
    runtime.installFailure = modules.updater.installFailure;
    runtime.checkForUpdatesFromMenu = modules.updater.checkForUpdatesFromMenu;
    runtime.currentUpdateStatus = () => ({
      ...modules.updater.currentUpdateStatus(),
    });
  }
  runtime.safeAuthError = modules.auth.safeElectronAuthError;
  runtime.isLinkOutcome = modules.auth.isElectronAuthLinkOutcome;

  // A failing account, settings file or auth log can fail on every poll.
  const recordRepeated = boundDiagnosticRecorderPerEvent(deps.mainDiagnostics, {
    perMinute: 4,
    perHour: 12,
    perDay: 48,
  });
  const logDirectory = path.join(userDataPath(), 'logs');
  const recordAuthDiagnostic = steps.once('auth-diagnostics', () => {
    const authLogPath = path.join(logDirectory, 'auth.jsonl');
    const recorder = modules.authDiagnostics.createPersistentAuthDiagnostics({
      logPath: authLogPath,
      record: recordRepeated,
      context: {
        buildSha: buildInfo.sha,
        buildBranch: buildInfo.branch,
        buildDelivery: buildInfo.delivery,
        appVersion: app.getVersion(),
        electronVersion: process.versions.electron,
        nodeVersion: process.versions.node,
        platform: process.platform,
        arch: process.arch,
      },
    });
    runtime.recordAuthDiagnostic = recorder;
    recorder('auth.runtime.ready', {
      transport: 'electron.net.fetch',
      logPath: authLogPath,
    });
    return recorder;
  });

  // Chromium's network stack, not Node's: the account reads leave from the
  // app's own signed identity.
  const electronNetworkFetch: typeof fetch = (input, init) =>
    deps.electron.net.fetch(
      input instanceof URL ? input.toString() : input,
      init
    );
  const authFetch = modules.authDiagnostics.instrumentAuthFetch(
    electronNetworkFetch,
    recordAuthDiagnostic,
    'electron.net.fetch'
  );

  steps.once('auth-coordinator', () => {
    runtime.authCoordinator = new modules.auth.ElectronAuthCoordinator({
      expectedRendererOrigin: trustedRendererUrl,
      openExternal: url => deps.electron.shell.openExternal(url),
      cookies: createElectronAuthCookies(
        deps.electron.session.defaultSession.cookies,
        trustedRendererUrl,
        recordAuthDiagnostic
      ),
      fetch: authFetch,
      recordDiagnostic: recordAuthDiagnostic,
    });
  });
  // The run record is read once: a second `begin` would read this run as
  // the interrupted one before it.
  const [, recovery] = await Promise.all([
    steps.onceAsync('session-persistence', () =>
      ptySessions.configurePersistence(path.join(userDataPath(), 'sessions'))
    ),
    steps.onceAsync('run-record', async () => {
      const runStateStore = new modules.runState.RunStateStore(
        path.join(userDataPath(), 'run-state.json'),
        app.getVersion()
      );
      const previous = await runStateStore.begin();
      runtime.runStateStore = runStateStore;
      runtime.previousRun = previous;
      return previous;
    }),
  ]);
  startupScreen.update({
    progress: 0.78,
    label: 'Session index restored',
    detail: 'Durable local state is ready',
  });

  // Registration is data: one row per module that owns channels, in the order
  // they must exist. Adding a module's channels is a row here; adding one of
  // main's own channels is an entry in its table (`ipc-table.ts`). The two
  // consumption rows construct their services where the channels need them,
  // so a constructor that throws leaves every earlier row registered. A
  // retried startup skips the rows that finished. A row that threw part way
  // through its own channels cannot be registered again in this process:
  // the retry fails on its first channel and says so.
  const ipcRows: Parameters<typeof registerIpcModules>[0] = [
    {
      id: 'agent-sources',
      register: () => modules.agentSourcesIpc.registerAgentSourcesIPC(),
    },
    {
      id: 'connected-sources',
      register: () =>
        modules.connectedSourcesIpc.registerConnectedSourcesIPC(logDirectory),
    },
    {
      id: 'pty',
      register: () =>
        modules.ptyIpc.registerPtyIPC(
          distribution,
          recovery.previousRunInterrupted,
          deps.mainDiagnostics,
          runtime.hostPower
        ),
    },
    // ENG-029 C4: the agent-to-agent bus, after the sessions it addresses.
    {
      id: 'bus',
      register: () =>
        modules.busIpc.registerBusIPC(userDataPath(), deps.mainDiagnostics),
    },
    { id: 'roadmap', register: () => modules.roadmapIpc.registerRoadmapIPC() },
    { id: 'projects', register: () => modules.projectIpc.registerProjectIPC() },
    { id: 'main', register: deps.registerMainChannels },
    { id: 'system-shortcuts', register: registerSystemShortcutIPC },
    {
      id: 'operator-stats',
      register: () => {
        runtime.consumptionScanner = new ConsumptionScannerService({
          stateDir: path.join(userDataPath(), 'consumption-scan'),
          identities: () => ptySessions.listProviderIdentities(),
          // BUG-032: samples are a bounded collection. The default horizon is
          // 14 days; an ACTIVE Operator-profile publication widens it to its
          // opt-in anchor, so a republish (a new Run derivation, a long outage)
          // can still cover everything since consent. Publication can no
          // longer be HARMED by a narrower horizon — it never claims dates at
          // or before the prune line (BUG-164) — but it can only republish
          // what is retained. The read is LIVE, not a boot-time snapshot: the
          // anchor is written by the renderer's first sync minutes from now
          // (BUG-141). `sampleRetentionPolicy` is the one owner both hydrate
          // and compaction consult.
          sampleHorizonMs: sampleRetentionPolicy({ record: recordRepeated }),
          record: deps.mainDiagnostics,
        });
        registerOperatorStatsIPC(
          runtime.consumptionScanner,
          deps.mainDiagnostics
        );
      },
    },
    {
      id: 'consumption',
      register: () => {
        // ENG-038 slice 3: the Claude account, asked of the operator's own
        // `claude` (`/usage`) under its own sign-in, merged behind the same
        // IPC seam by the composite. Nothing leaves through Exawatt's network
        // identity and Exawatt reads no credential, so no distribution grant
        // applies; automated test launches still never start a process.
        const claudePlanAccount = new ClaudePlanAccountService({
          stateDir: path.join(userDataPath(), 'consumption-plan'),
          enabled: isClaudePlanWindowsEnabled(loadSettings()),
          allowed: !deps.isTest,
          host: runtime.hostPower,
          record: recordRepeated,
        });
        runtime.claudePlanAccount = claudePlanAccount;
        // ENG-038 slice 2: the Codex account, asked of the operator's own
        // `codex` app-server under its own sign-in. Nothing leaves through
        // Exawatt's network identity, so no distribution grant applies;
        // automated test launches still never start an app-server.
        const codexPlanAccount = new CodexPlanAccountService({
          stateDir: path.join(userDataPath(), 'consumption-plan'),
          enabled: isCodexPlanWindowsEnabled(loadSettings()),
          allowed: !deps.isTest,
          host: runtime.hostPower,
          record: recordRepeated,
        });
        runtime.codexPlanAccount = codexPlanAccount;
        // ENG-038 slice 4: the Google account, asked of the operator's own
        // `agy` (`/usage`) under its own sign-in. No local ledger: the
        // service states Antigravity's presence itself, so a machine without
        // it is never asked and carries no Google account.
        const googlePlanAccount = new GooglePlanAccountService({
          stateDir: path.join(userDataPath(), 'consumption-plan'),
          enabled: isGooglePlanWindowsEnabled(loadSettings()),
          allowed: !deps.isTest,
          host: runtime.hostPower,
          record: recordRepeated,
        });
        runtime.googlePlanAccount = googlePlanAccount;
        const composite = new ProviderPlanCompositeSource(
          runtime.consumptionScanner!,
          [claudePlanAccount, codexPlanAccount, googlePlanAccount]
        );
        // ENG-008 E17: usage alerts decide in main, from the same composed
        // snapshot, so they keep watching while the window is in the
        // background. Automated test launches never post.
        const preferences = () => usageAlertPreferences(loadSettings());
        const usageAlerts = new UsageAlertService({
          source: composite,
          record: recordRepeated,
          stateDir: path.join(userDataPath(), 'consumption-plan'),
          preferences: () => ({
            ...preferences(),
            enabled: preferences().enabled && !deps.isTest,
          }),
          post: alert => postUsageAlert(alert, () => preferences().enabled),
        });
        runtime.usageAlerts = usageAlerts;
        registerConsumptionIPC(
          () => deps.electron.BrowserWindow.getAllWindows(),
          composite,
          {
            claude: claudePlanAccount,
            codex: codexPlanAccount,
            google: googlePlanAccount,
          },
          usageAlerts
        );
        usageAlerts.start();
      },
    },
    { id: 'analytics', register: registerAnalyticsIPC },
  ];
  registerIpcModules(
    ipcRows.map(row => ({
      id: row.id,
      register: () => steps.once(`ipc:${row.id}`, row.register),
    }))
  );
  const shutdownCoordinator = steps.once('shutdown-coordinator', () => {
    const coordinator = new modules.shutdown.ShutdownCoordinator(
      deps.shutdownSequence.coordinatorDependencies({
        sessions: ptySessions,
        shutdownCopy: modules.shutdown.shutdownCopy,
        markClean: intent =>
          runtime.runStateStore?.markClean(intent) ?? Promise.resolve(),
      })
    );
    runtime.shutdownCoordinator = coordinator;
    return coordinator;
  });
  if (productUpdateFeedUrl !== null) {
    steps.once('updater-registered', () =>
      modules.updater.registerProductUpdater({
        feedUrl: productUpdateFeedUrl,
        mainDiagnostics: deps.mainDiagnostics,
        countLiveSessions: () => runtime.liveSessionCount(),
        restartForUpdate: () => shutdownCoordinator.request('update'),
        isShuttingDown: deps.isShuttingDown,
        double: testUpdate
          ? createTestUpdaterBoundary(testUpdate, deps.quitApp)
          : null,
      })
    );
  }
  deps.rebuildMenu();
  startupScreen.update({
    progress: ENTERING_WORKSPACE_PROGRESS,
    label: 'Entering workspace',
    detail: 'Command services are ready',
  });

  // Everything the engine being ready allows starts here. These used to
  // wait behind the first workspace load, which had no deadline: a load
  // that never finished left the run with no update checks, no installed
  // build watch and Check for Updates calling the copy unsigned (BUG-365).
  steps.once('installed-build-watch', () => {
    runtime.installedBuildWatch = watchInstalledBuild({
      statePath: path.join(userDataPath(), 'update-state.json'),
      currentSha: buildInfo.sha,
      allWindows: () => deps.electron.BrowserWindow.getAllWindows(),
      record: deps.mainDiagnostics,
    });
  });
  if (productUpdateFeedUrl !== null) {
    steps.once('updater-started', () =>
      modules.updater.startProductUpdater(
        buildInfo.delivery === 'signed',
        recovery.installFailure,
        runtime.hostPower
      )
    );
  }
  if (!deps.isDev) {
    steps.once('renderer-prune', () => deps.pruneRendererLeftovers());
  }

  deps.setEnginePhase('ready');
  runtime.startupComplete = true;

  // The engine is ready whatever this one navigation does. A reload landing
  // during it aborts the load, and letting that reject here reported
  // "Command engine paused" over a working engine.
  await enterWorkspace(deps);
}

/**
 * Navigates the main window to the workspace, retrying a load that another
 * navigation interrupted. When it still fails, the launch screen says so and
 * a reload opens the workspace (`reloadWindow`), because startup is complete.
 */
async function enterWorkspace(
  deps: Pick<
    CommandSurfaceDependencies,
    'enterWorkspace' | 'showWorkspaceFailure' | 'mainDiagnostics'
  >
): Promise<boolean> {
  let failure = '';
  for (let attempt = 0; attempt < WORKSPACE_ENTRY_ATTEMPTS; attempt += 1) {
    try {
      const outcome = await deps.enterWorkspace();
      // No window to load into: the next one opens on the workspace.
      if (outcome !== 'timed-out') return outcome !== 'no-window';
      // Still loading at its deadline. Another load would only abort it.
      failure = 'The workspace was still loading at its deadline';
      break;
    } catch (error) {
      failure = messageOf(error);
    }
  }
  deps.mainDiagnostics('startup.workspace-not-opened', { message: failure });
  // Chromium may already be showing its own error document. Painting
  // progress into the launch document alone would leave that window blank.
  deps.showWorkspaceFailure('Try opening the workspace again.');
  return false;
}

/**
 * The window menu's Reload. A window still on the launch screen after startup
 * completed has no page of its own to reload, so Reload opens the workspace;
 * every other window reloads what it shows.
 */
export function reloadWindow(
  deps: {
    startupComplete: () => boolean;
    window: () => {
      webContents: { getURL(): string };
      loadURL(url: string): Promise<void>;
    } | null;
    isWorkspaceTarget: (url: string) => boolean;
    workspaceUrl: () => string;
    reload: (focused: unknown, options: { ignoringCache: boolean }) => void;
    record: DiagnosticRecorder;
  },
  focused: unknown,
  options: { ignoringCache: boolean }
): void {
  const win = deps.window();
  if (
    deps.startupComplete() &&
    win &&
    !deps.isWorkspaceTarget(win.webContents.getURL())
  ) {
    void win.loadURL(deps.workspaceUrl()).catch(error =>
      deps.record('window.workspace-not-opened', {
        message: messageOf(error),
      })
    );
    return;
  }
  deps.reload(focused, options);
}

/**
 * Says a failed bootstrap on the splash, on the wire AND in `main.jsonl`.
 * Without the wire, a renderer that reaches a product surface anyway shows a
 * complete, zeroed local read (BUG-016). Without the record, the cause went
 * to a console nobody has in a packaged app (BUG-365). The splash's failed
 * state carries Try Again.
 */
export function reportCommandSurfaceFailure(
  error: unknown,
  deps: {
    productName: string;
    setEnginePhase: (phase: CommandEnginePhase) => void;
    startupScreen: {
      stage(): StartupStage;
      update(stage: StartupStage): void;
    };
    record: DiagnosticRecorder;
    /** Which try this was, and the step that stopped it. */
    attempt: number;
    step: string | null;
  }
): void {
  deps.record('startup.failed', {
    attempt: deps.attempt,
    step: deps.step ?? 'unknown',
    name: error instanceof Error ? error.name : 'Error',
    message: messageOf(error),
    stack: error instanceof Error ? (error.stack ?? null) : null,
  });
  deps.setEnginePhase('paused');
  deps.startupScreen.update({
    progress: deps.startupScreen.stage().progress,
    label: 'Command engine paused',
    detail: `${deps.productName} could not start its local command services`,
    failed: true,
  });
}
