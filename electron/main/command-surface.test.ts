import { COMMUNITY_DISTRIBUTION } from '@exawatt/core';
import type { DistributionContractV2 } from '@exawatt/core/distribution';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Bootstrap against fakes at every boundary it crosses: the lazily loaded
 * runtime modules are injected, and the statically imported registrars and
 * services are replaced so the test can see the ORDER things happen in and
 * which services were built with what.
 */
const world = vi.hoisted(() => ({
  log: [] as string[],
  planAccountOptions: [] as Array<Record<string, unknown>>,
  scannerThrows: false,
}));

vi.mock('electron', () => ({}));
vi.mock('./analytics-ipc', () => ({
  registerAnalyticsIPC: () => world.log.push('ipc:analytics'),
}));
vi.mock('./system-shortcuts', () => ({
  registerSystemShortcutIPC: () => world.log.push('ipc:system-shortcuts'),
}));
vi.mock('./operator-stats-ipc', () => ({
  registerOperatorStatsIPC: () => world.log.push('ipc:operator-stats'),
}));
vi.mock('./consumption-ipc', () => ({
  registerConsumptionIPC: () => world.log.push('ipc:consumption'),
}));
vi.mock('./consumption/scanner-service', () => ({
  ConsumptionScannerService: class {
    constructor() {
      if (world.scannerThrows) throw new Error('scanner is not a constructor');
    }
    dispose = async () => void world.log.push('dispose:scanner');
  },
}));
vi.mock('./consumption/claude-plan-account', async importOriginal => ({
  ...(await importOriginal<
    typeof import('./consumption/claude-plan-account')
  >()),
  ClaudePlanAccountService: class {
    constructor(options: Record<string, unknown>) {
      world.planAccountOptions.push(options);
    }
    dispose = () => void world.log.push('dispose:plan-account');
  },
}));
vi.mock('./consumption/codex-plan-account', () => ({
  CodexPlanAccountService: class {
    dispose = () => void world.log.push('dispose:codex-plan-account');
  },
}));
vi.mock('./consumption/google-plan-account', () => ({
  GooglePlanAccountService: class {
    dispose = () => void world.log.push('dispose:google-plan-account');
  },
}));
vi.mock('./consumption/usage-alert-service', () => ({
  UsageAlertService: class {
    start = () => void world.log.push('start:usage-alerts');
    dispose = () => void world.log.push('dispose:usage-alerts');
  },
}));
vi.mock('./consumption/usage-alert-notifier', () => ({
  postUsageAlert: () => {},
}));
vi.mock('./consumption/provider-plan-composite', () => ({
  ProviderPlanCompositeSource: class {},
}));
vi.mock('./consumption/retention-policy', () => ({
  sampleRetentionPolicy: () => () => 0,
}));
vi.mock('./settings-store', () => ({
  loadSettings: () => ({}),
  isClaudePlanWindowsEnabled: () => true,
  isCodexPlanWindowsEnabled: () => true,
  isGooglePlanWindowsEnabled: () => true,
  usageAlertPreferences: () => ({ enabled: true, leadMinutes: 60 }),
}));
vi.mock('./installed-build', () => ({
  watchInstalledBuild: () => {
    world.log.push('watch:installed-build');
    return { stop: () => {} };
  },
}));

const {
  CommandRuntime,
  bootstrapCommandSurface,
  reloadWindow,
  reportCommandSurfaceFailure,
} = await import('./command-surface');

type Dependencies = Parameters<typeof bootstrapCommandSurface>[0];

const OFFICIAL: DistributionContractV2 = {
  ...COMMUNITY_DISTRIBUTION,
  updates: { feedUrl: 'https://updates.example.test/feed.json' },
} as DistributionContractV2;

function fakeModules() {
  const log = world.log;
  return {
    agentSourcesIpc: {
      registerAgentSourcesIPC: () => log.push('ipc:agent-sources'),
    },
    ptyIpc: {
      disposePty: async () => {},
      registerPtyIPC: (_contract: unknown, interrupted: boolean) =>
        log.push(`ipc:pty(interrupted=${interrupted})`),
    },
    busIpc: { registerBusIPC: () => log.push('ipc:bus') },
    roadmapIpc: { registerRoadmapIPC: () => log.push('ipc:roadmap') },
    projectIpc: { registerProjectIPC: () => log.push('ipc:projects') },
    roadmapWatcher: { disposeRoadmapWatchers: () => {} },
    sessionManager: {
      ptySessions: {
        setProductName: (name: string) => log.push(`sessions:named:${name}`),
        setDiagnostics: () => log.push('sessions:recorded'),
        configurePersistence: async () => void log.push('sessions:restored'),
        list: () => [{ exited: false }, { exited: true }],
        listProviderIdentities: () => [],
      },
    },
    updater: {
      installProductUpdate: () => log.push('updater:install'),
      checkForUpdatesFromMenu: async () => {},
      currentUpdateStatus: () => ({ phase: 'idle' }),
      registerProductUpdater: ({ feedUrl }: { feedUrl: string }) =>
        log.push(`updater:register:${feedUrl}`),
      startProductUpdater: (signed: boolean) =>
        log.push(`updater:start(signed=${signed})`),
    },
    shutdown: {
      ShutdownCoordinator: class {
        constructor() {
          log.push('shutdown:coordinator');
        }
        request = async () => true;
      },
      shutdownCopy: () => ({ title: '', detail: '' }),
    },
    runState: {
      RunStateStore: class {
        begin = async () => ({
          previousRunInterrupted: true,
          heldState: null,
          installFailure: null,
        });
        markClean = async () => {};
      },
    },
    auth: {
      ElectronAuthCoordinator: class {
        constructor() {
          log.push('auth:coordinator');
        }
      },
      safeElectronAuthError: () => ({ name: 'AuthError', message: 'safe' }),
      isElectronAuthLinkOutcome: () => true,
    },
    authDiagnostics: {
      createPersistentAuthDiagnostics: () => (event: string) =>
        log.push(`auth:${event}`),
      instrumentAuthFetch: (transport: typeof fetch) => transport,
    },
    connectedSourcesIpc: {
      registerConnectedSourcesIPC: (_logDirectory: string) =>
        log.push('ipc:connected-sources'),
      disposeConnectedSources: async () =>
        void log.push('dispose:connected-sources'),
    },
  };
}

function dependencies(
  overrides: Partial<Dependencies> & {
    contract?: DistributionContractV2;
    packaged?: boolean;
  } = {}
) {
  const runtime = new CommandRuntime();
  const { contract, packaged, ...rest } = overrides;
  const deps: Dependencies = {
    runtime,
    launch: {
      registerAppearance: vi.fn(),
      ensureWindow: vi.fn(),
      installPermissions: vi.fn(),
      installServices: vi.fn(),
    },
    showWorkspaceFailure: vi.fn(),
    isDev: false,
    isTest: false,
    env: {},
    build: {
      buildInfo: { sha: 'abc', branch: 'master', delivery: 'signed' },
      distribution: { contract: contract ?? COMMUNITY_DISTRIBUTION },
      identity: { productName: 'Exawatt' },
    },
    rendererReady: async () => 'http://127.0.0.1:23456',
    pruneRendererLeftovers: () => world.log.push('renderer:prune'),
    setTrustedRendererOrigin: url => world.log.push(`trust:${url}`),
    startupScreen: {
      update: stage => world.log.push(`stage:${stage.progress}`),
    },
    electron: {
      app: {
        getVersion: () => '0.1.13',
        isPackaged: packaged ?? true,
        getPath: () => '/tmp/exawatt-command-surface-test',
      },
      net: { fetch: async () => new Response('') },
      session: {
        defaultSession: {
          cookies: {
            get: async () => [],
            set: async () => {},
            remove: async () => {},
          },
        },
      },
      shell: { openExternal: async () => {} },
      BrowserWindow: { getAllWindows: () => [] },
    },
    registerMainChannels: () => world.log.push('ipc:main'),
    shutdownSequence: {
      coordinatorDependencies: () => ({}) as never,
      promptWindowManagementRestart: async () => {},
      registerSync: vi.fn(),
      channels: {},
    },
    rebuildMenu: () => world.log.push('menu:rebuild'),
    mainDiagnostics: () => {},
    setEnginePhase: phase => world.log.push(`engine:${phase}`),
    enterWorkspace: async () => void world.log.push('window:workspace'),
    isShuttingDown: () => false,
    quitApp: () => world.log.push('app:quit'),
    loadRuntime: async () => fakeModules() as never,
    ...rest,
  };
  return { deps, runtime };
}

beforeEach(() => {
  world.log.length = 0;
  world.planAccountOptions.length = 0;
  world.scannerThrows = false;
});

describe('bootstrapCommandSurface', () => {
  it('gives source diagnostics an established directory before a source can fail', async () => {
    const modules = fakeModules();
    const register = vi.spyOn(
      modules.connectedSourcesIpc,
      'registerConnectedSourcesIPC'
    );
    const { deps } = dependencies({
      loadRuntime: async () => modules as never,
    });
    await bootstrapCommandSurface(deps);
    expect(register).toHaveBeenCalledWith(
      `${deps.electron.app.getPath('userData')}/logs`
    );
  });

  it('registers every IPC module in one order, then enters the workspace', async () => {
    const { deps } = dependencies();

    await bootstrapCommandSurface(deps);

    const ipc = world.log.filter(entry => entry.startsWith('ipc:'));
    expect(ipc).toEqual([
      'ipc:agent-sources',
      'ipc:connected-sources',
      'ipc:pty(interrupted=true)',
      'ipc:bus',
      'ipc:roadmap',
      'ipc:projects',
      'ipc:main',
      'ipc:system-shortcuts',
      'ipc:operator-stats',
      'ipc:consumption',
      'ipc:analytics',
    ]);
    const after = (first: string, second: string) =>
      expect(world.log.indexOf(first)).toBeLessThan(world.log.indexOf(second));
    after('trust:http://127.0.0.1:23456', 'ipc:agent-sources');
    // A Session's failures have somewhere to go before its history is read.
    after('sessions:recorded', 'sessions:restored');
    after('sessions:restored', 'ipc:agent-sources');
    after('ipc:analytics', 'shutdown:coordinator');
    after('shutdown:coordinator', 'menu:rebuild');
    after('menu:rebuild', 'engine:ready');
    after('engine:ready', 'window:workspace');
    after('renderer:prune', 'window:workspace');
    after('watch:installed-build', 'renderer:prune');
  });

  it('moves the launch screen forward only, and ends one step short of the workspace', async () => {
    const { deps } = dependencies();
    await bootstrapCommandSurface(deps);

    const stages = world.log
      .filter(entry => entry.startsWith('stage:'))
      .map(entry => Number(entry.slice('stage:'.length)));
    expect(stages.slice(-2)).toEqual([0.78, 0.94]);
    expect(new Set(stages)).toEqual(new Set([0.36, 0.62, 0.78, 0.94]));
  });

  it('fills the runtime the rest of main reads', async () => {
    const { deps, runtime } = dependencies();
    expect(runtime.liveSessionCount()).toBe(0);
    expect(runtime.startupComplete).toBe(false);

    await bootstrapCommandSurface(deps);

    expect(runtime.liveSessionCount()).toBe(1);
    expect(runtime.startupComplete).toBe(true);
    expect(runtime.authCoordinator).not.toBeNull();
    expect(runtime.shutdownCoordinator).not.toBeNull();
    expect(runtime.isLinkOutcome?.('linked')).toBe(true);
    expect(runtime.safeAuthError(new Error('raw'))).toEqual({
      name: 'AuthError',
      message: 'safe',
    });

    runtime.disposeServices();
    expect(world.log).toContain('dispose:scanner');
    expect(world.log).toContain('dispose:plan-account');
    expect(world.log).toContain('dispose:codex-plan-account');
    expect(world.log).toContain('dispose:google-plan-account');
    expect(world.log).toContain('dispose:connected-sources');
  });

  it('wires the updater only for a distribution that declares a feed', async () => {
    const community = dependencies();
    await bootstrapCommandSurface(community.deps);
    expect(world.log.some(entry => entry.startsWith('updater:'))).toBe(false);
    await expect(
      community.runtime.installProductUpdate(new AbortController().signal)
    ).rejects.toThrow('Product updates are not ready.');
    expect(community.runtime.currentUpdateStatus()).toBeNull();

    world.log.length = 0;
    const official = dependencies({ contract: OFFICIAL });
    await bootstrapCommandSurface(official.deps);
    expect(world.log).toContain(
      'updater:register:https://updates.example.test/feed.json'
    );
    expect(world.log).toContain('updater:start(signed=true)');
    expect(official.runtime.currentUpdateStatus()).toEqual({ phase: 'idle' });
  });

  it('starts the Claude plan read in every build, and in no automated test launch', async () => {
    // ENG-038 slice 3: the read runs the operator's own `claude`, so no
    // distribution grant, packaging state or network transport is part of the
    // question; only the operator's switch and an automated launch are.
    await bootstrapCommandSurface(dependencies({ contract: OFFICIAL }).deps);
    await bootstrapCommandSurface(dependencies().deps);
    await bootstrapCommandSurface(
      dependencies({ contract: OFFICIAL, packaged: false }).deps
    );
    await bootstrapCommandSurface(dependencies({ isTest: true }).deps);

    // An automated launch is closed by capability, not by the switch: a
    // Settings write (which `setEnabled` honours) must not reopen it there.
    expect(world.planAccountOptions.map(options => options.allowed)).toEqual([
      true,
      true,
      true,
      false,
    ]);
    for (const options of world.planAccountOptions) {
      expect(options.enabled).toBe(true);
      // `host`: no read while the Mac sleeps or is locked (BUG-335).
      expect(options.record).toBeTypeOf('function');
      expect(Object.keys(options).sort()).toEqual([
        'allowed',
        'enabled',
        'host',
        'record',
        'stateDir',
      ]);
    }
  });

  it('keeps every earlier row registered when a service constructor throws', async () => {
    world.scannerThrows = true;
    const { deps, runtime } = dependencies();

    await expect(bootstrapCommandSurface(deps)).rejects.toThrow(
      'scanner is not a constructor'
    );

    expect(world.log).toContain('ipc:main');
    expect(world.log).toContain('ipc:system-shortcuts');
    expect(world.log).not.toContain('ipc:operator-stats');
    expect(world.log).not.toContain('window:workspace');
    expect(runtime.shutdownCoordinator).toBeNull();
  });

  it('has appearance IPC for a failure window and retries permissions before bootstrap', async () => {
    const { deps, runtime } = dependencies();
    const { launch } = deps;
    launch.installPermissions = vi.fn().mockImplementationOnce(() => {
      throw new Error('permissions unavailable');
    });
    await expect(bootstrapCommandSurface(deps)).rejects.toThrow(
      'permissions unavailable'
    );
    expect(runtime.startup.failed).toBe('permissions');
    expect(launch.registerAppearance).toHaveBeenCalledBefore(
      vi.mocked(launch.ensureWindow)
    );
    expect(launch.ensureWindow).toHaveBeenCalledBefore(
      vi.mocked(launch.installPermissions)
    );
    expect(launch.installServices).not.toHaveBeenCalled();
    expect(runtime.startupComplete).toBe(false);
    await bootstrapCommandSurface(deps);
    expect(launch.registerAppearance).toHaveBeenCalledOnce();
    expect(launch.installPermissions).toHaveBeenCalledTimes(2);
    expect(launch.installServices).toHaveBeenCalledOnce();
    expect(runtime.startupComplete).toBe(true);
  });

  it('joins a pending renderer on retry and publishes its progress only for the new attempt', async () => {
    let resolve!: (url: string) => void;
    const renderer = new Promise<string>(done => {
      resolve = done;
    });
    const rendererReady = vi.fn(() => renderer);
    const { deps } = dependencies({ rendererReady });
    const load = deps.loadRuntime!;
    deps.loadRuntime = vi
      .fn(load)
      .mockRejectedValueOnce(new Error('import failed'));
    await expect(bootstrapCommandSurface(deps)).rejects.toThrow(
      'import failed'
    );
    const retry = bootstrapCommandSurface(deps);
    resolve('http://127.0.0.1:23456');
    await retry;
    expect(rendererReady).toHaveBeenCalledOnce();
    expect(world.log.filter(line => line.startsWith('trust:'))).toHaveLength(1);
  });

  it('keeps a failed splash when a sibling finishes without a retry', async () => {
    let resolve!: (url: string) => void;
    const renderer = new Promise<string>(done => {
      resolve = done;
    });
    const update = vi.fn();
    const { deps } = dependencies({
      rendererReady: () => renderer,
      loadRuntime: async () => {
        throw new Error('import failed');
      },
      startupScreen: { update },
    });
    await expect(bootstrapCommandSurface(deps)).rejects.toThrow(
      'import failed'
    );
    resolve('http://127.0.0.1:23456');
    await new Promise(done => setImmediate(done));
    expect(update).not.toHaveBeenCalled();
  });

  it('does not read the current run as a previous run while persistence recovers', async () => {
    const modules = fakeModules();
    const Store = modules.runState.RunStateStore;
    let finish!: () => void;
    const pending = new Promise<void>(done => {
      finish = done;
    });
    const begin = vi.fn(async () => {
      await pending;
      return new Store().begin();
    });
    modules.runState.RunStateStore = class extends Store {
      begin = begin;
    };
    const sessions = modules.sessionManager.ptySessions;
    sessions.configurePersistence = vi
      .fn(sessions.configurePersistence)
      .mockRejectedValueOnce(new Error('index failed'));
    const { deps } = dependencies({
      loadRuntime: async () => modules as never,
    });
    await expect(bootstrapCommandSurface(deps)).rejects.toThrow('index failed');
    const retry = bootstrapCommandSurface(deps);
    await new Promise(done => setImmediate(done));
    expect(sessions.configurePersistence).toHaveBeenCalledTimes(2);
    expect(begin).toHaveBeenCalledOnce();
    finish();
    await retry;
  });

  it('retries a workspace load another navigation interrupted', async () => {
    let loads = 0;
    const { deps } = dependencies({
      enterWorkspace: async () => {
        loads += 1;
        world.log.push(`window:workspace:${loads}`);
        // A reload landing during the first load aborts it, as Electron does.
        if (loads === 1) throw new Error('ERR_ABORTED (-3) loading workspace');
      },
    });
    await bootstrapCommandSurface(deps);
    expect(loads).toBe(2);
    expect(world.log).not.toContain('engine:paused');
  });

  it('runs every post-ready step when the workspace never loads', async () => {
    const { deps, runtime } = dependencies({
      contract: OFFICIAL,
      enterWorkspace: async () => {
        world.log.push('window:workspace');
        throw new Error('ERR_ABORTED (-3) loading workspace');
      },
    });

    // The engine is up; one navigation failing is not a failed bootstrap.
    await bootstrapCommandSurface(deps);

    expect(deps.showWorkspaceFailure).toHaveBeenCalledOnce();
    expect(world.log).toContain('engine:ready');
    expect(world.log).not.toContain('engine:paused');
    expect(runtime.startupComplete).toBe(true);
    expect(world.log).toContain('watch:installed-build');
    expect(world.log.some(entry => entry.startsWith('updater:start'))).toBe(
      true
    );
    expect(world.log).toContain('renderer:prune');
  });

  it('starts checks before a pending first workspace load and reports its deadline', async () => {
    let complete!: (outcome: 'timed-out') => void;
    const pending = new Promise<'timed-out'>(done => {
      complete = done;
    });
    const { deps, runtime } = dependencies({
      contract: OFFICIAL,
      enterWorkspace: () => pending,
    });
    const started = bootstrapCommandSurface(deps);
    await new Promise(done => setImmediate(done));
    expect(runtime.startupComplete).toBe(true);
    expect(world.log).toContain('updater:start(signed=true)');
    expect(world.log).toContain('watch:installed-build');
    complete('timed-out');
    await started;
    expect(deps.showWorkspaceFailure).toHaveBeenCalledOnce();
  });

  it('leaves the renderer cache alone in development', async () => {
    await bootstrapCommandSurface(dependencies({ isDev: true }).deps);
    expect(world.log).not.toContain('renderer:prune');
  });
});

describe('reloadWindow', () => {
  function reloadWorld(url: string, startupComplete: boolean) {
    const log: string[] = [];
    const win = {
      webContents: { getURL: () => url },
      loadURL: async (target: string) => void log.push(`load:${target}`),
    };
    const reload = (focused: unknown, options: { ignoringCache: boolean }) =>
      void log.push(`reload:${options.ignoringCache}`);
    const run = () =>
      reloadWindow(
        {
          startupComplete: () => startupComplete,
          window: () => win,
          isWorkspaceTarget: target => target.startsWith('http://renderer'),
          workspaceUrl: () => 'http://renderer/workspace',
          reload,
          record: vi.fn(),
        },
        undefined,
        { ignoringCache: false }
      );
    return { log, run };
  }

  it('opens the workspace from a launch screen startup left behind', () => {
    const { log, run } = reloadWorld('data:text/html,launch', true);
    run();
    expect(log).toEqual(['load:http://renderer/workspace']);
  });

  it('reloads the launch screen while startup is still running', () => {
    const { log, run } = reloadWorld('data:text/html,launch', false);
    run();
    expect(log).toEqual(['reload:false']);
  });

  it('reloads the workspace it shows', () => {
    const { log, run } = reloadWorld('http://renderer/workspace', true);
    run();
    expect(log).toEqual(['reload:false']);
  });
});

describe('reportCommandSurfaceFailure', () => {
  it('pauses the engine and marks the current stage failed', () => {
    const updates: unknown[] = [];
    let phase = '';
    const record = vi.fn();
    reportCommandSurfaceFailure(new Error('boom'), {
      productName: 'Exawatt',
      setEnginePhase: next => {
        phase = next;
      },
      startupScreen: {
        stage: () => ({ progress: 0.62, label: '', detail: '' }),
        update: stage => updates.push(stage),
      },
      record,
      attempt: 1,
      step: 'renderer',
    });

    expect(phase).toBe('paused');
    expect(updates).toMatchObject([{ progress: 0.62, failed: true }]);
    expect(record).toHaveBeenCalledWith(
      'startup.failed',
      expect.objectContaining({ attempt: 1, step: 'renderer', message: 'boom' })
    );
  });
});
