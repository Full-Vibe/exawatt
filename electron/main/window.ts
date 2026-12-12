import type {
  BrowserWindow,
  BrowserWindowConstructorOptions,
  Display,
} from 'electron';
import type { DiagnosticRecorder } from './diagnostics-log';
import { isStartupRetryRequest, type StartupStage } from './launch-screen';
import type { NativeAppearanceResolution } from './appearance';
import type { WindowLaunchMode } from './window-launch-mode';
import { AX_TILEABLE_WINDOW_SHAPE } from './window-shape';

/**
 * The main window: its construction, its navigation boundary, the startup
 * stage it shows before the workspace exists, and the one URL it trusts.
 * Window options an Accessibility-API window manager depends on stay in
 * `window-shape.ts` (BUG-002, incident `0001`); this module spreads them and
 * never inlines a replacement.
 */

/** The one origin the window may navigate within: the dev server in
 *  development, the packaged renderer's loopback origin otherwise. */
export function createWorkspaceTarget(options: {
  isDev: boolean;
  devUrl: string;
  rendererOrigin: () => string | null;
}): { url(): string; isTarget(target: string): boolean } {
  const url = () =>
    options.isDev ? options.devUrl : `${options.rendererOrigin()}/workspace`;
  return {
    url,
    isTarget(target) {
      try {
        return new URL(target).origin === new URL(url()).origin;
      } catch {
        return false;
      }
    },
  };
}

interface StartupScreenWindow {
  isDestroyed(): boolean;
  webContents: {
    getURL(): string;
    executeJavaScript(code: string): Promise<unknown>;
  };
}

/**
 * The launch document's progress. Stages only move forward unless one reports
 * a failure, and they are painted only while the window still shows the
 * self-contained launch document, never into the renderer.
 */
export function createStartupScreen(
  window: () => StartupScreenWindow | null,
  initial: StartupStage = {
    progress: 0.08,
    label: 'Opening command surface',
    detail: 'Preparing the local agent interface',
  }
): {
  stage(): StartupStage;
  update(stage: StartupStage): void;
  repaint(): void;
} {
  let startupStage = initial;
  function updateStartupScreen(stage: StartupStage): void {
    if (!stage.failed && stage.progress < startupStage.progress) return;
    startupStage = stage;
    const win = window();
    if (
      !win ||
      win.isDestroyed() ||
      !win.webContents.getURL().startsWith('data:text/html')
    ) {
      return;
    }
    const serialized = JSON.stringify(stage);
    void win.webContents
      .executeJavaScript(`window.exawattSetStartupStage?.(${serialized})`)
      .catch(() => {});
  }
  return {
    stage: () => startupStage,
    update: updateStartupScreen,
    repaint: () => updateStartupScreen(startupStage),
  };
}

/** Explicitly visible harness runs open on a NON-primary display when one
 *  exists. Normal automated runs are hidden; this remains useful with
 *  EXAWATT_WINDOW_MODE=inactive|foreground. */
export function testWindowPosition(
  env: NodeJS.ProcessEnv,
  screen: {
    getPrimaryDisplay(): Pick<Display, 'id'>;
    getAllDisplays(): Array<Pick<Display, 'id' | 'workArea'>>;
  }
): { x: number; y: number } | undefined {
  if (env.EXAWATT_TEST !== '1') return undefined;
  if (env.EXAWATT_TEST_SCREEN === 'primary') return undefined;
  try {
    const primary = screen.getPrimaryDisplay();
    const secondary = screen
      .getAllDisplays()
      .find(display => display.id !== primary.id);
    if (!secondary) return undefined;
    return {
      x: secondary.workArea.x + 40,
      y: secondary.workArea.y + 40,
    };
  } catch {
    return undefined;
  }
}

/** How long a new window's launch screen has to commit before the workspace
 *  loads over it anyway. A local page commits in milliseconds; one that has
 *  not by now is not coming, and waiting on it only keeps the operator out. */
export const LAUNCH_SCREEN_COMMIT_MS = 5_000;

/**
 * How long a load may run before it is treated as stalled (BUG-365). The
 * renderer is served from this machine and loads in a second or two; one
 * still loading by now is recorded and its server is asked whether it is
 * serving. The load itself is left alone: it may yet finish.
 */
export const LOAD_STALL_MS = 30_000;

/** Chromium's code for a load another navigation replaced: not a failure. */
const NET_ERR_ABORTED = -3;

/** How a `navigate` ended. `timed-out` is a load still running at its
 *  deadline; it is not `loaded`, and callers must not read it as one. */
export type NavigateOutcome = 'loaded' | 'timed-out' | 'no-window';

/** Electron's load rejection names its net error in `code`; its message
 *  carries the whole URL, which for the launch screen is the entire page. */
function loadFailure(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : String(error);
}

export interface MainWindowDependencies {
  createBrowserWindow: (
    options: BrowserWindowConstructorOptions
  ) => BrowserWindow;
  preloadPath: string;
  launchMode: WindowLaunchMode;
  productUpdatesEnabled: boolean;
  /** Development opt-in (EXAWATT_DEVTOOLS=1): detached devtools at open. */
  openDevTools: boolean;
  position: () => { x: number; y: number } | undefined;
  isWorkspaceTarget: (target: string) => boolean;
  openExternal: (url: string) => Promise<void>;
  /** An inactive launch the operator clicks becomes a normal app. */
  promoteToRegularApp: () => void;
  /** Makes Exawatt the active app, for a launch the operator asked for. */
  activateApp: () => void;
  /** Renderer-published menu truth is invalid from here on. */
  onNavigationReset: () => void;
  /** This window's renderer no longer owns mutable workspace state. */
  onCheckpointOwnerLost: (webContentsId: number) => void;
  onLaunchScreenLoaded: () => void;
  onWorkspaceLoaded: (url: string) => void;
  /** The window's renderer died underneath it (BUG-223). */
  onRenderProcessGone: (
    win: BrowserWindow,
    details: { reason: string; exitCode: number }
  ) => void;
  /** The renderer stopped answering input, and started again (BUG-129). */
  onRenderUnresponsive: (win: BrowserWindow) => void;
  onRenderResponsive: () => void;
  /** A main-frame load failed, on any navigation or reload (BUG-365).
   *  `workspace` when it was the renderer's page and not the launch screen. */
  onLoadFailed: (details: {
    errorCode: number;
    errorDescription: string;
    workspace: boolean;
  }) => void;
  /** The window has been loading for `LOAD_STALL_MS` without finishing. */
  onLoadStalled: (details: { waitedMs: number; workspace: boolean }) => void;
  /** The launch screen's Try Again. */
  onStartupRetry: () => void;
  /** main.jsonl: failed navigations and external browser launches. */
  record: DiagnosticRecorder;
}

interface MainWindowController {
  current(): BrowserWindow | null;
  /** The window when it can still parent a native dialog. */
  live(): BrowserWindow | null;
  open(initialUrl: string, appearance: NativeAppearanceResolution): void;
  /** Brings the window forward as this launch's mode allows: a foreground
   *  app focuses it, an inactive development launch shows it without taking
   *  focus, and a hidden automated launch changes nothing on screen. */
  present(): 'focused' | 'shown' | 'hidden';
  /** Loads `url` into the main window once the navigation it opened with
   *  has committed, failed, lost its renderer, or had
   *  `LAUNCH_SCREEN_COMMIT_MS` to commit; a window closed meanwhile is
   *  `no-window`. Rejects as `loadURL` does when the load itself fails, and
   *  answers `timed-out` when it is still loading after `LOAD_STALL_MS`. */
  navigate(url: string): Promise<NavigateOutcome>;
  /** Reloads `focused` when it is a web window, else the main window. It
   *  never depends on the renderer being alive to receive focus (BUG-223). */
  reload(focused: unknown, options: { ignoringCache: boolean }): void;
}

export function createMainWindowController(
  deps: MainWindowDependencies
): MainWindowController {
  let mainWindow: BrowserWindow | null = null;
  let inactiveLaunchPromoted = false;
  /** Settles when the window's opening navigation is over, however it ends. */
  let opening: Promise<void> = Promise.resolve();
  const resetMenuAvailability = () => deps.onNavigationReset();

  async function openExternal(
    url: string,
    source: 'navigation' | 'new-window'
  ) {
    if (!url.startsWith('https://')) return;
    try {
      await deps.openExternal(url);
    } catch {
      // Shell errors can include the full URL, including private tokens.
      deps.record('window.open-external-failed', { source });
    }
  }

  function createWindow(
    initialUrl: string,
    appearance: NativeAppearanceResolution
  ): void {
    const windowLaunchMode = deps.launchMode;
    const showAtCreation =
      windowLaunchMode === 'foreground' || inactiveLaunchPromoted;
    mainWindow = deps.createBrowserWindow({
      ...(deps.position() ?? {}),
      show: showAtCreation,
      width: 1400,
      height: 900,
      // Every option an Accessibility-API window manager (Divvy, Rectangle, …)
      // depends on, as one named contract with a test behind it. Do not inline a
      // replacement here; amend `window-shape.ts` so the reason travels with the
      // value (BUG-002, incidents `0001`).
      ...AX_TILEABLE_WINDOW_SHAPE,
      trafficLightPosition: { x: 16, y: 16 },
      backgroundColor: appearance.bootstrap.background,
      webPreferences: {
        preload: deps.preloadPath,
        additionalArguments: deps.productUpdatesEnabled
          ? ['--exawatt-capability-updates']
          : [],
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        // Hidden eval windows still need deterministic timers, PTY rendering,
        // screenshots, and WebGL frames while Playwright drives them.
        backgroundThrottling: windowLaunchMode !== 'hidden',
      },
    });
    const win = mainWindow;
    // Renderer-owned command truth is invalid as soon as a document starts
    // loading or its process is gone (below). The main-frame navigation
    // boundary repeats this idempotently alongside checkpoint ownership.
    win.webContents.on('did-start-loading', resetMenuAvailability);

    if (!showAtCreation && windowLaunchMode === 'inactive') {
      const inactiveWindow = win;
      inactiveWindow.once('ready-to-show', () => {
        if (!inactiveWindow.isDestroyed()) inactiveWindow.showInactive();
      });
      inactiveWindow.once('focus', () => {
        inactiveLaunchPromoted = true;
        deps.promoteToRegularApp();
      });
    }

    // getURL() remains the previous document until the new one commits.
    let navigatingTo: string | null = null;
    const webContentsId = win.webContents.id;
    const clearCheckpointOwner = () =>
      deps.onCheckpointOwnerLost(webContentsId);
    win.webContents.on(
      'did-start-navigation',
      (_event, target, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) {
          navigatingTo = target;
          clearCheckpointOwner();
          // Disable first; the restored workspace republishes after hydration
          // instead of leaving stale native actions clickable during reload.
          resetMenuAvailability();
        }
      }
    );
    win.webContents.on(
      'did-navigate-in-page',
      (_event, target, isMainFrame) => {
        if (!isMainFrame) return;
        if (isStartupRetryRequest(target)) {
          deps.onStartupRetry();
          return;
        }
        try {
          if (new URL(target).pathname !== '/workspace') clearCheckpointOwner();
        } catch {
          clearCheckpointOwner();
        }
      }
    );
    win.webContents.on('destroyed', clearCheckpointOwner);
    // A dead renderer owns nothing: no native command it published is live,
    // and a quit must not wait on it to checkpoint. Recovery runs after both
    // are released, never before.
    win.webContents.on('render-process-gone', (_event, details) => {
      resetMenuAvailability();
      clearCheckpointOwner();
      deps.onRenderProcessGone(win, details);
    });
    win.webContents.on('unresponsive', () => deps.onRenderUnresponsive(win));
    win.webContents.on('responsive', () => deps.onRenderResponsive());

    // Every load is observed, not only the first: a reload or a later
    // navigation that fails or never finishes used to leave a blank window
    // with no record (BUG-365).
    win.webContents.on(
      'did-fail-load',
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame || errorCode === NET_ERR_ABORTED) return;
        deps.onLoadFailed({
          errorCode,
          errorDescription,
          workspace: deps.isWorkspaceTarget(validatedURL),
        });
      }
    );
    let loadingSince: ReturnType<typeof setTimeout> | null = null;
    const loadingOver = () => {
      navigatingTo = null;
      if (loadingSince) clearTimeout(loadingSince);
      loadingSince = null;
    };
    win.webContents.on('did-start-loading', () => {
      if (loadingSince) return;
      loadingSince = setTimeout(() => {
        loadingSince = null;
        if (win.isDestroyed()) return;
        deps.onLoadStalled({
          waitedMs: LOAD_STALL_MS,
          workspace: deps.isWorkspaceTarget(
            navigatingTo ?? win.webContents.getURL()
          ),
        });
      }, LOAD_STALL_MS);
    });
    win.webContents.on('did-stop-loading', loadingOver);
    win.once('closed', loadingOver);

    // A second navigation never starts while this one is in flight
    // (`navigate`): at a new window's first frames an attaching debugger can
    // miss both commits (BUG-308). The wait ends at the commit, not the load,
    // so a launch screen whose renderer hangs after committing never keeps
    // the window out of the workspace, and it is bounded, so neither does
    // one that never commits. Any end but the commit is recorded with why.
    opening = new Promise<void>(settle => {
      let over = false;
      const end = (reason: string, fields: Record<string, unknown> = {}) => {
        if (over) return;
        over = true;
        clearTimeout(deadline);
        if (reason !== 'committed') {
          deps.record('launch-screen.not-committed', { reason, ...fields });
        }
        settle();
      };
      const deadline = setTimeout(
        () => end('timed-out', { waitedMs: LAUNCH_SCREEN_COMMIT_MS }),
        LAUNCH_SCREEN_COMMIT_MS
      );
      win.loadURL(initialUrl).then(
        () => end('committed'),
        (error: unknown) => end('failed', { error: loadFailure(error) })
      );
      win.webContents.once('did-navigate', () => end('committed'));
      win.webContents.once('render-process-gone', (_event, details) =>
        end('renderer-gone', { cause: details.reason })
      );
      win.once('closed', () => end('closed'));
    });

    win.webContents.on('will-navigate', (event, target) => {
      if (!deps.isWorkspaceTarget(target)) {
        event.preventDefault();
        void openExternal(target, 'navigation');
      }
    });
    win.webContents.on('will-attach-webview', event => event.preventDefault());
    win.webContents.session.setPermissionRequestHandler(
      (_webContents, _permission, callback) => callback(false)
    );

    // Deliver any queued deep link once the page is loaded
    win.webContents.on('did-finish-load', () => {
      const currentUrl = mainWindow?.webContents.getURL() ?? '';
      if (currentUrl.startsWith('data:text/html')) {
        deps.onLaunchScreenLoaded();
      } else {
        deps.onWorkspaceLoaded(currentUrl);
      }
    });

    // Open external links in default browser
    win.webContents.setWindowOpenHandler(({ url }) => {
      void openExternal(url, 'new-window');
      return { action: 'deny' };
    });

    // opt-in only (EXAWATT_DEVTOOLS=1): auto-opened devtools occlude the
    // workspace; toggle manually anytime with Opt+Cmd+I
    if (deps.openDevTools) {
      win.webContents.openDevTools({ mode: 'detach' });
    }

    win.on('closed', () => {
      resetMenuAvailability();
      clearCheckpointOwner();
      mainWindow = null;
    });
  }

  return {
    current: () => mainWindow,
    live: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
    open: createWindow,
    present() {
      const win = mainWindow;
      if (!win || win.isDestroyed()) return 'hidden';
      if (deps.launchMode === 'hidden') return 'hidden';
      if (win.isMinimized()) win.restore();
      if (deps.launchMode === 'inactive' && !inactiveLaunchPromoted) {
        win.showInactive();
        return 'shown';
      }
      win.show();
      win.focus();
      deps.activateApp();
      return 'focused';
    },
    async navigate(url) {
      const win = mainWindow;
      if (!win || win.isDestroyed()) return 'no-window';
      await opening;
      if (mainWindow !== win || win.isDestroyed()) return 'no-window';
      let deadline: ReturnType<typeof setTimeout> | undefined;
      const load = win.loadURL(url).then(() => 'loaded' as const);
      try {
        const outcome = await Promise.race([
          load,
          new Promise<'timed-out'>(resolve => {
            deadline = setTimeout(() => resolve('timed-out'), LOAD_STALL_MS);
          }),
        ]);
        if (outcome === 'timed-out') {
          deps.record('window.load-timed-out', { waitedMs: LOAD_STALL_MS });
          // Still running; if it fails later, `did-fail-load` says so.
          void load.catch(() => {});
        }
        return outcome;
      } finally {
        clearTimeout(deadline);
      }
    },
    reload(focused, { ignoringCache }) {
      const target =
        focused && typeof focused === 'object' && 'webContents' in focused
          ? (focused as BrowserWindow)
          : mainWindow;
      if (!target || target.isDestroyed()) return;
      if (ignoringCache) target.webContents.reloadIgnoringCache();
      else target.webContents.reload();
    },
  };
}
