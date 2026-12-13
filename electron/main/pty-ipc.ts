import type { PtyAttentionRecord } from '@exawatt/core/desktop-bridge';
import { attentionNeedsOperator } from '@exawatt/core';
import { withInitialSessionAttention } from './pty/initial-attention';
import { observeNativeWindowFocus } from './native-window-focus';
import { createDevicePowerController } from './device-power';
import type { HostPowerObserver } from './host-power';
import { createSessionPauser } from './pty/session-pause';
import { readSessionCloneContext } from './pty/session-clone-context';
import {
  BrowserWindow,
  app,
  nativeTheme,
  powerSaveBlocker,
  shell,
  webContents,
} from 'electron';
import { handleBounded } from './ipc-arguments';
import { handleTrusted } from './ipc-security';
import { createSessionModelChanger } from './pty/session-model-change';
import { resolveContainedPath, isRepoRelativePath } from './contained-path';
import { ptySessions } from './pty/session-manager';
import { isAgentNameRequest } from './pty/agent-name-store';
import type { AgentNameRecord, AgentNameRequest } from '@exawatt/core';
import { recordAgentLaunched } from './analytics-activity';
import { defaultShell } from './pty/login-shell';
import { listAgentModels, setAgentModelCatalogCache } from './pty/agent-models';
import { AgentModelCatalogCache } from './pty/agent-model-catalog-cache';
import {
  agentSourceLaunchReadiness,
  inspectAgentSources,
  inspectOpencodeLaunchEnvironment,
} from './pty/agent-source-registry';
import { ContextSummarizer } from './pty/context-summarizer';
import {
  createDiagnosticsLog,
  type DiagnosticRecorder,
} from './diagnostics-log';
import { resolveAttentionSessionId } from './pty/attention-session-id';
import { attentionMonitor } from './pty/attention-monitor';
import { harnessEventChannel } from './harness-events/channel';
import {
  createSafetyGuard,
  enforcedSafetyControls,
} from './safety/safety-guard';
import { delegationMonitor } from './harness-events/delegation-monitor';
import { codexDelegationObserver } from './harness-events/codex-app-server';
import { wireReportedTurnTruth } from './harness-events/turn-truth';
import { createChildFinishVerifier } from './harness-events/child-census-verifier';
import { claudeProjectsRoot, harnessEnvironment } from './pty/harness-homes';
import {
  attachHarnessEventLog,
  openHarnessEventLog,
} from './harness-events/harness-event-log';
import { attachSessionLiveness, livenessTuning } from './pty/session-liveness';
import { awakeClock, feedAwakeClock } from './pty/awake-clock';
import {
  ClosedSessionLedger,
  layoutSessionIds,
  validClosedSessionLedger,
} from './pty/closed-session-ledger';
import { createWorktree, expandTilde } from './pty/project-resolve';
import {
  loadWorkspace,
  loadWorkspaceForReap,
  saveWorkspace,
  setWorkspaceSessionMetadataSource,
  recoverWorkspace,
  workspaceFile,
  validWorkspaceLayout,
  configureWorkspaceSaves,
} from './workspace-store';
import { createStorageHealth, STORAGE_STORE_LABELS } from './storage-health';
import { sweepStoreLeftovers } from './store-sweep';
import { onJsonStoreQuarantine } from './atomic-json-file';
import { noticeDamagedState } from './persisted-state-file';
import {
  CONNECTED_SOURCE_RECORDS_FILE,
  CONNECTED_SOURCE_SECRETS_FILE,
  validSecretsFile,
  validSourceRegistry,
} from './connected-source-store';
import {
  CONNECTED_AGENT_PLAN_FILE,
  validStoredPlan,
} from './connected-agent-projection-plan';
import { hydrateGoalVisual, retainGoalVisual } from './goal-visual-store';
import {
  loadSettings,
  readSettings,
  recoverSettings,
  settingsFile,
  type StoredSettings,
  setKeepAwakePolicy,
  deleteLaunchConfiguration,
  recordAgentSourceUse,
  recordLaunchConfigurationSuccess,
  renameLaunchConfiguration,
  saveNamedLaunchConfiguration,
  setAgentPermissionMode,
  setAttentionNotifications,
  setDockBadge,
  setGoalVisualsEnabled,
  updatePresentationPreferences,
  setKeyboardShortcutOverrides,
  setHostedContextLabels,
  setHostedConversationSummaries,
  setLaunchConfigurationPinned,
  setOperatorAutoPublish,
  recordOperatorProfilePublicationState,
  setReentryRecapEnabled,
  setAppearancePreferences,
  setSafetyControl,
  readSafetyControls,
} from './settings-store';
import { applyNativeAppearancePreference } from './appearance';
import { listResumeCandidates } from './pty/resume-candidates';
import { RecentConversationCatalog } from './pty/conversation-catalog';
import {
  readClipboard,
  cleanupClipboardImages,
  writeClipboardText,
} from './clipboard-paste';
import path from 'path';
import fs from 'fs';
import os from 'os';
import {
  nativeNotificationCopy,
  isCurrentAttentionAlert,
  shouldDeliverNativeNotification,
} from './notification-policy';
import { broadcastToWindows, pushToRenderer } from './window-broadcast';
import { postNativeNotification } from './permissions/runtime';
import type { NotificationHandle } from './permissions/native-notification';
import {
  isAgentHarness,
  sessionStatus,
  type AgentPermissionMode,
} from '@exawatt/core';
import type { DistributionContractV2 } from '@exawatt/core/distribution';
import type {
  ClosedSessionEntry,
  DesktopBridgePush,
  DesktopBridgePushChannel,
  DesktopBridgeArgs,
  PtyCreateOptions,
  PtySessionInfo,
  PtySessionRecord,
  SessionModelChange,
} from '@exawatt/core/desktop-bridge';

let activeContextSummarizer: ContextSummarizer | null = null;
export function sessionContextSummary(durableSessionId: string): string | null {
  return activeContextSummarizer?.getSummary(durableSessionId) ?? null;
}

let disposeDevicePower: (() => void) | null = null;

// Engines and their model lists change on the order of days, but the composer
// re-probed all of them on every entry (ENG-016 D49). The cache is installed at
// module load: main.ts overrides userData before importing any IPC module, so
// `app.getPath` is already the right directory here.
setAgentModelCatalogCache(
  new AgentModelCatalogCache(() => app.getPath('userData'))
);

/**
 * IPC surface for PTY sessions (decision 0005). Invocations are namespaced
 * `pty:*`; output/exit stream to every window via `pty:data` / `pty:exit`
 * (single-window app today; cheap to scope per-window later).
 */
export function registerPtyIPC(
  distribution: DistributionContractV2,
  previousRunInterrupted = false,
  /** `logs/main.jsonl`; a no-op keeps every diagnostic from being load-bearing */
  diagnostics: DiagnosticRecorder = () => {},
  hostPower: HostPowerObserver | null = null
): void {
  const contextSummarizer = new ContextSummarizer({ distribution });
  activeContextSummarizer = contextSummarizer;
  setWorkspaceSessionMetadataSource(() => ptySessions.list());
  const broadcast = <C extends DesktopBridgePushChannel>(
    channel: C,
    payload: DesktopBridgePush<C>
  ) => {
    broadcastToWindows<DesktopBridgePushChannel>(
      BrowserWindow.getAllWindows(),
      channel,
      payload
    );
  };
  const announceSettings = (settings: StoredSettings) =>
    broadcast('settings:changed', { status: 'ready', settings });
  const devicePower = createDevicePowerController(powerSaveBlocker, status => {
    broadcast('app:device-power-changed', status);
  });
  const refreshDevicePower = () => {
    const now = Date.now();
    devicePower.reconcile(
      loadSettings().power?.keepAwake ?? 'ac-only',
      hostPower?.getSnapshot() ?? {
        revision: 0,
        powerSource: 'unknown',
        screenLock: 'unknown',
        systemSleep: 'awake',
      },
      ptySessions.list().map(record => ({
        harness: record.harness,
        optOutAppliedAtLaunch:
          record.powerControl?.state === 'applied-at-launch',
        status: sessionStatus(
          {
            ...record,
            attention: attentionMonitor.get(record.id),
            engaged: attentionMonitor.isEngaged(record.id),
            working: attentionMonitor.isWorking(record.id),
            delegation: delegationMonitor.getLive(record.id),
          },
          record.lastDataAt,
          now,
          15_000
        ),
      }))
    );
  };
  const offHostPower = hostPower?.subscribe(refreshDevicePower);
  ptySessions.on('session', refreshDevicePower);
  ptySessions.on('exit', refreshDevicePower);
  ptySessions.on('session-forgotten', refreshDevicePower);
  attentionMonitor.on('activity', refreshDevicePower);
  attentionMonitor.on('engaged', refreshDevicePower);
  attentionMonitor.on('attention', refreshDevicePower);
  delegationMonitor.on('delegation', refreshDevicePower);
  disposeDevicePower = () => {
    offHostPower?.();
    ptySessions.removeListener('session', refreshDevicePower);
    ptySessions.removeListener('exit', refreshDevicePower);
    ptySessions.removeListener('session-forgotten', refreshDevicePower);
    attentionMonitor.removeListener('activity', refreshDevicePower);
    attentionMonitor.removeListener('engaged', refreshDevicePower);
    attentionMonitor.removeListener('attention', refreshDevicePower);
    delegationMonitor.removeListener('delegation', refreshDevicePower);
    devicePower.dispose();
  };
  refreshDevicePower();
  handleTrusted('app:device-power', () => devicePower.getSnapshot());
  handleBounded('settings:set-keep-awake', (_event, policy) => {
    const settings = setKeepAwakePolicy(policy);
    refreshDevicePower();
    announceSettings(settings);
    return settings;
  });
  const closedLedgerFile = path.join(
    app.getPath('userData'),
    'closed-sessions.json'
  );
  const closedLedger = new ClosedSessionLedger(
    closedLedgerFile,
    durableSessionId => ptySessions.purgeHistory(durableSessionId),
    undefined,
    undefined,
    {
      openSessionIds: async () =>
        layoutSessionIds(await loadWorkspaceForReap()),
      record: diagnostics,
    }
  );
  // Save health and recovery are main's (BUG-359): a layout that failed to
  // save is retried here, and every quarantined store ends here.
  const saveHealth = configureWorkspaceSaves({
    record: diagnostics,
    onSaved: state => broadcast('workspace:changed', state),
    onChange: () => storageHealth.refresh(),
  });
  const userData = app.getPath('userData');
  const storageHealth = createStorageHealth({
    stores: [
      {
        id: 'workspace',
        file: workspaceFile,
        valid: validWorkspaceLayout,
        recover: async action => {
          await recoverWorkspace(action);
          saveHealth.reset();
        },
      },
      {
        id: 'settings',
        file: settingsFile,
        recover: recoverSettings,
        recovered: () => {
          refreshDevicePower();
          applyFeatureSettings();
          broadcast('settings:changed', readSettings());
        },
      },
      {
        id: 'closed-sessions',
        file: () => closedLedgerFile,
        valid: validClosedSessionLedger,
        recovered: () => {
          closedLedger.invalidate();
          publishClosedSessionCount();
        },
      },
      {
        id: 'connected-sources',
        file: () => path.join(userData, CONNECTED_SOURCE_RECORDS_FILE),
        valid: validSourceRegistry,
      },
      {
        id: 'connected-source-secrets',
        file: () => path.join(userData, CONNECTED_SOURCE_SECRETS_FILE),
        valid: validSecretsFile,
      },
      {
        id: 'connected-agent-projection',
        file: () => path.join(userData, CONNECTED_AGENT_PLAN_FILE),
        valid: validStoredPlan,
      },
    ],
    saveFailure: () => saveHealth.failure(),
    reveal: file => shell.showItemInFolder(file),
    record: diagnostics,
    onChange: health => {
      broadcast('storage:health-changed', health);
      // A store with no screen of its own says so where an unreadable store
      // already does, once per launch; the choice itself is made in the app.
      for (const state of health.recovery) {
        if (state.store === 'workspace') continue;
        noticeDamagedState(state.file, STORAGE_STORE_LABELS[state.store]);
      }
    },
  });
  onJsonStoreQuarantine(file => {
    storageHealth.refresh();
    if (file === settingsFile()) {
      applyFeatureSettings();
      broadcast('settings:changed', { status: 'unreadable' });
    } else if (file === closedLedgerFile) closedLedger.invalidate();
  });
  storageHealth.refresh();
  void sweepStoreLeftovers({
    directories: [
      userData,
      path.join(userData, 'sessions'),
      path.join(userData, 'goal-visuals'),
    ],
    temporaryDirectory: os.tmpdir(),
    record: diagnostics,
  });
  const publishClosedSessionCount = () =>
    broadcast('pty:closed-sessions-changed', closedLedger.list().length);
  const reapClosedSessions = async () => {
    try {
      const reaped = await closedLedger.reap();
      if (reaped > 0) publishClosedSessionCount();
    } catch (error) {
      diagnostics('closed-sessions.reap-failed', {
        error: error instanceof Error ? error.message : 'Store unavailable',
      });
    }
  };
  void reapClosedSessions();
  const reapTimer = setInterval(
    () => void reapClosedSessions(),
    6 * 60 * 60 * 1000
  );
  reapTimer.unref?.();
  const conversationCatalog = new RecentConversationCatalog({
    distribution,
    cacheFile: path.join(
      app.getPath('userData'),
      'conversation-summary-cache.json'
    ),
    projectSessions: () => closedLedger.list(),
    agentNames: () => ptySessions.conversationAgentNames(),
    hostedSummariesEnabled: () =>
      loadSettings().conversationSummaries?.hosted !== false,
  });
  const nativeNotifications = new Map<string, NotificationHandle>();
  const attentionGeneration = new Map<string, number>();

  ptySessions.on(
    'data',
    (id: string, data: string, cursor: number, durableSessionId: string) => {
      broadcast('pty:data', { id, durableSessionId, data, cursor });
    }
  );
  // Starts and exits reach every window (BUG-305), whoever asked: a window
  // follows main's events, never only the list it read at mount.
  ptySessions.on('created', (session: PtySessionRecord) => {
    broadcast('pty:start', session);
  });
  ptySessions.on(
    'exit',
    (
      id: string,
      exitCode: number,
      durableSessionId: string,
      exitSignal: string | null
    ) => {
      broadcast('pty:exit', { id, durableSessionId, exitCode, exitSignal });
    }
  );
  ptySessions.on('agent-names', (records: AgentNameRecord[]) => {
    broadcast('pty:agent-names-changed', records);
  });
  ptySessions.on(
    'identity',
    (id: string, durableSessionId: string, harnessSessionId: string) => {
      broadcast('pty:identity', { id, durableSessionId, harnessSessionId });
    }
  );

  // micro-context subtitles (W0.4): summaries stream as they refresh, and
  // ride along on pty:list so late attaches/pollers see the latest
  contextSummarizer.attach(ptySessions);
  // Hosted-feature switches are read once at boot and again on every change;
  // absent means the disclosed default (ENG-030 OS1.5, decision `0031`).
  function applyFeatureSettings() {
    const settings = loadSettings();
    contextSummarizer.setContextLabelsEnabled(
      settings.contextLabels?.hosted !== false
    );
    contextSummarizer.setGoalVisualsEnabled(
      settings.goalVisuals?.enabled !== false
    );
    contextSummarizer.setReentryRecapEnabled(
      settings.reentryRecap?.enabled !== false
    );
  }
  applyFeatureSettings();
  // packaged-app stdout goes nowhere — the summarizer's attempts, failures,
  // and backoffs persist to userData/logs so a silent-subtitle dogfood
  // report is a file read (D28)
  contextSummarizer.setDiagnostics(
    createDiagnosticsLog(
      path.join(app.getPath('userData'), 'logs', 'summarizer.jsonl')
    )
  );
  contextSummarizer.start();
  // goal subtitles are durable-Session truth (D21): renderers key by
  // durableSessionId so a subtitle survives PTY replacement and restarts
  contextSummarizer.on('context', (durableSessionId, summary) => {
    broadcast('pty:context', { durableSessionId, summary });
  });
  contextSummarizer.on('goal-visual', (durableSessionId, visual) => {
    // The pixels land in the content store as soon as they exist; the
    // layout only ever persists the reference (BUG-031).
    void retainGoalVisual(visual).catch(() => undefined);
    broadcast('pty:goal-visual', { durableSessionId, visual });
  });
  contextSummarizer.on('recap', recap => {
    broadcast('pty:recap', recap);
  });

  // delegation (ENG-023 D1): sources that report their own delegated work
  // stream it here, so "the team is working" stops depending on byte
  // quiescence. A source without the capability simply never publishes.
  delegationMonitor.attach(harnessEventChannel, ptySessions);
  // What each Session's process and harness did, readable after a relaunch
  // (BUG-102): `logs/harness-events.jsonl`.
  const harnessEvents = openHarnessEventLog(app.getPath('userData'));
  const sessionLog = attachHarnessEventLog(
    harnessEvents,
    ptySessions,
    delegationMonitor
  );
  // Silence is measured in awake time: the host's sleep stops the clock the
  // attention monitor and liveness both read, so a Mac that slept through a
  // turn never wakes to a reclaim or a harness stall as long as the sleep.
  if (hostPower) app.once('will-quit', feedAwakeClock(awakeClock, hostPower));
  // Which side stopped when a working Session's terminal stops moving: the
  // harness's output or a shown pane's paint (BUG-330, BUG-102's evidence).
  // Same log, same durable Session keys.
  const liveness = attachSessionLiveness({
    record: harnessEvents,
    sessions: ptySessions,
    attention: attentionMonitor,
    now: awakeClock.now,
    windowFacts: id => {
      const contents = webContents.fromId(id);
      const win = contents ? BrowserWindow.fromWebContents(contents) : null;
      return win && !win.isDestroyed()
        ? {
            shown: win.isVisible() && !win.isMinimized(),
            focused: win.isFocused(),
          }
        : null;
    },
    ...livenessTuning(process.env),
  });
  handleBounded('pty:report-paint', (event, report) =>
    liveness.report(event.sender, report)
  );
  // Every terminal bell, raised or suppressed, with why: a beep, or the
  // absence of one, is a line in the same log as the turn it rang in.
  attentionMonitor.on('bell', (id, bell) => {
    const session = ptySessions.list().find(item => item.id === id);
    harnessEvents('attention.bell', {
      ...(session
        ? {
            durableSessionId: session.durableSessionId,
            ptyId: id,
            harness: session.harness,
            harnessSessionId: session.harnessSessionId,
          }
        : { ptyId: id }),
      ...bell,
    });
  });
  // ENG-044 safety controls: a launch carries the hooks of the controls that
  // are on, and the guard answers them against the live settings. An
  // unreadable settings file keeps the last choice read in this run; with
  // none, a launch carries no hook and the guard keeps judging the hooks
  // earlier launches carry.
  const safetyControls = enforcedSafetyControls({
    read: readSafetyControls,
    record: diagnostics,
  });
  ptySessions.setSafetyControls(() => safetyControls() ?? {});
  harnessEventChannel.setGuard(
    createSafetyGuard({
      controls: safetyControls,
      protectedPids: () =>
        new Set([
          process.pid,
          ...app.getAppMetrics().map(metric => metric.pid),
          ...ptySessions.sessionProcessIds(),
        ]),
      sessionRootPid: id => ptySessions.sessionProcessId(id),
      record: diagnostics,
    })
  );
  codexDelegationObserver.configureDiagnostics(diagnostics);
  codexDelegationObserver.attach(ptySessions, delegationMonitor);
  // Reported truth and inferred truth correct each other through ONE wiring
  // (D4/D7), shared with the turn-truth pipeline contract so what is tested is
  // what ships. A census that expires by inference leaves evidence in
  // `logs/main.jsonl` (BUG-081).
  wireReportedTurnTruth({
    attention: attentionMonitor,
    delegation: delegationMonitor,
    record: diagnostics,
    harnessOf: id =>
      ptySessions.list().find(session => session.id === id)?.harness ?? null,
    verifyChild: createChildFinishVerifier({
      session: id =>
        ptySessions.list().find(session => session.id === id) ?? null,
      claudeProjectsRoot: async () =>
        claudeProjectsRoot(await harnessEnvironment()),
    }),
  });
  delegationMonitor.on('delegation', (id, delegation) => {
    broadcast('pty:delegation', { id, delegation });
  });

  // attention (ENG-015 S1): "needs you" state streams to the UI, and the
  // macOS dock carries the count so nothing goes unnoticed while unfocused
  attentionMonitor.attach(ptySessions);
  attentionMonitor.start();
  // "looked at" requires OS window focus too — the active tab behind
  // another app is exactly the single-tab case attention exists for
  const stopWindowFocus = observeNativeWindowFocus(
    app,
    () => BrowserWindow.getFocusedWindow() !== null,
    focused => {
      attentionMonitor.setWindowFocused(focused);
      contextSummarizer.setWindowFocused(focused);
      if (!focused) return;
      // Settings may have been edited while Exawatt was in the background.
      // Main owns authoritative OS focus, so refresh existing panes from here.
      const read = readSettings();
      const appearance = applyNativeAppearancePreference(
        (read.status === 'ready' ? read.settings : loadSettings()).appearance,
        nativeTheme,
        {
          safeTheme: process.argv.includes('--safe-theme'),
        }
      );
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed())
          win.setBackgroundColor(appearance.bootstrap.background);
      }
      refreshDevicePower();
      // Unreadable is announced as unreadable: a window must not adopt the
      // recovery set as if the operator had chosen it.
      broadcast('settings:changed', read);
      storageHealth.refresh();
    }
  );
  app.once('will-quit', stopWindowFocus);
  // working/quiet transitions (D18): the tab strip's live status glyphs
  attentionMonitor.on('activity', (id, working) => {
    broadcast('pty:activity', { id, working });
  });
  // started/unstarted truth (D22) — fires once per session, first work given
  attentionMonitor.on('engaged', id => {
    broadcast('pty:engaged', { id });
  });
  attentionMonitor.on('attention', (id, attention) => {
    // Inspection, resolution and manual unread intent invalidate an older
    // asynchronous permission read without becoming a new source alert.
    attentionGeneration.set(id, (attentionGeneration.get(id) ?? 0) + 1);
    const session = ptySessions.list().find(record => record.id === id);
    broadcast('pty:attention', {
      id,
      durableSessionId: session?.durableSessionId,
      runtimeEnded: session?.exited,
      attention,
    });
    const count = attentionMonitor.count();
    if (app.dock) {
      // ambient OS-level signals are opt-in (D18): an unexplained dock
      // number with no in-app way to clear it reads as noise, not truth
      const dockBadge = loadSettings().notifications?.dockBadge ?? false;
      app.dock.setBadge(dockBadge && count > 0 ? String(count) : '');
    }
    if (!attention || attention.unread === false) {
      nativeNotifications.get(id)?.close();
      nativeNotifications.delete(id);
    }
  });
  attentionMonitor.on('alert', (id, attention: PtyAttentionRecord) => {
    const settings = loadSettings().notifications;
    const focused = BrowserWindow.getFocusedWindow() !== null;
    if (settings?.dockBadge && !focused) app.dock?.bounce('informational');
    // The existing bell preference applies to every new attention transition,
    // including another Session while the app is frontmost.
    if (settings?.attention) shell.beep();
    nativeNotifications.get(id)?.close();
    nativeNotifications.delete(id);
    // A notice that waited on the permission registry must not post once this
    // Session's attention has moved on.
    const generation = (attentionGeneration.get(id) ?? 0) + 1;
    attentionGeneration.set(id, generation);
    if (
      !shouldDeliverNativeNotification(
        loadSettings().notifications?.attention ?? false,
        BrowserWindow.getFocusedWindow() !== null,
        attention
      )
    ) {
      return;
    }
    const session = ptySessions.list().find(item => item.id === id);
    if (!session) return;
    let posted: NotificationHandle | null = null;
    void postNativeNotification({
      reason: 'An agent needed you while Exawatt was in the background.',
      options: { ...nativeNotificationCopy(session), silent: true },
      isCurrent: () => {
        const current = attentionMonitor.get(id);
        const live = ptySessions.list().find(record => record.id === id);
        return (
          attentionGeneration.get(id) === generation &&
          !!live &&
          !live.exited &&
          isCurrentAttentionAlert(current, attention) &&
          shouldDeliverNativeNotification(
            loadSettings().notifications?.attention ?? false,
            BrowserWindow.getFocusedWindow() !== null,
            current
          )
        );
      },
      onClick: () => {
        const win = BrowserWindow.getAllWindows()[0];
        if (!win || win.isDestroyed()) return;
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
        pushToRenderer(win.webContents, 'pty:notification-click', { id });
      },
      onClose: () => {
        if (nativeNotifications.get(id) === posted)
          nativeNotifications.delete(id);
      },
    }).then(notice => {
      posted = notice;
      if (notice) nativeNotifications.set(id, notice);
    });
  });

  /** A new start refuses only what the source itself observed it cannot
   *  launch. Asked only when a start is needed: a Session main already runs,
   *  or is starting, is answered without probing anything. */
  const assertLaunchReady = async (options: PtyCreateOptions) => {
    if (options.harness !== 'shell') {
      const shellPath = await defaultShell();
      const registry = await inspectAgentSources(
        shellPath,
        'launch',
        false,
        options.harness
      );
      const readiness = agentSourceLaunchReadiness(registry, options.harness);
      const source = registry.sources.find(
        candidate => candidate.harness === options.harness
      );
      const homeOnlyOpencodeSeamError =
        options.harness === 'opencode' &&
        source?.facts.reachability.value ===
          'Launch configuration seam occupied';
      // Only an OBSERVED negative refuses a launch (BUG-063). When a probe
      // never answered, the launch attempt is itself the better probe and
      // the harness speaks for itself in the pane, which is what the
      // operator got by clicking Resume a second time.
      if (readiness.known && readiness.blocked && !homeOnlyOpencodeSeamError) {
        throw new Error(readiness.message);
      }
      if (options.harness === 'opencode') {
        const launchCwd =
          expandTilde((options.cwd ?? '').trim()) || os.homedir();
        const launchEnvironment = await inspectOpencodeLaunchEnvironment(
          shellPath,
          launchCwd
        );
        if (launchEnvironment === 'occupied') {
          throw new Error(
            'OpenCode launch cannot replace the non-empty OPENCODE_CONFIG_CONTENT value active in this workspace. Remove it from the workspace shell environment and try again.'
          );
        }
        // 'unknown' means the seam check never came back. Same rule: an
        // unanswered probe does not refuse the launch.
      }
    }
  };
  // structured result instead of a thrown error: IPC rejections arrive as
  // opaque "Error invoking remote method" strings — useless for UX
  handleBounded('pty:create', async (_event, options) => {
    try {
      const { session, answer } = await withInitialSessionAttention(
        ptySessions,
        attentionMonitor,
        options,
        () =>
          ptySessions.ensureRunning(options, () => assertLaunchReady(options))
      );
      // A Session that already ran, or whose start this ask joined, was
      // launched once: the start that launched it did the rest.
      if (answer !== 'started') {
        sessionLog.ensured(answer, session);
        return { ok: true as const, session };
      }
      recordAgentLaunched(session, options); // ENG-047 `agent_launched`
      // the composer's task is the goal — show it as the subtitle instantly;
      // a resume re-anchors the goal persisted with the layout (D21)
      // Restore durable truth before considering zero-network launch copy. A
      // resume must not let an incidental launch prompt replace the last good
      // context label.
      contextSummarizer.restore(
        session.durableSessionId,
        options.restoredSubtitle
      );
      contextSummarizer.seedFromTask(
        session.durableSessionId,
        options.initialPrompt
      );
      // a launch task or an exact resume IS work given: the tab must never
      // read "unstarted" (D22)
      if (options.initialPrompt || options.resumeSessionId) {
        attentionMonitor.noteEngaged(session.id);
      }
      return { ok: true as const, session };
    } catch (err) {
      return {
        ok: false as const,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
  const pauseSessions = createSessionPauser({
    session: durableSessionId =>
      ptySessions
        .list()
        .find(session => session.durableSessionId === durableSessionId),
    active: id =>
      attentionMonitor.isWorking(id) ||
      delegationMonitor.isBusy(id) ||
      !!delegationMonitor.get(id)?.blockedOn ||
      attentionNeedsOperator(attentionMonitor.get(id)),
    prepare: id => ptySessions.prepareSessionPause(id),
  });
  handleTrusted(
    'pty:pause-sessions',
    (_event, ids: string[], confirmed?: boolean) =>
      pauseSessions(ids, confirmed)
  );
  const changeModel = createSessionModelChanger({
    session: id => ptySessions.list().find(session => session.id === id),
    available: id =>
      !attentionMonitor.isWorking(id) &&
      !delegationMonitor.isBusy(id) &&
      !delegationMonitor.get(id)?.blockedOn &&
      !attentionNeedsOperator(attentionMonitor.get(id)),
    catalog: async session => {
      if (!isAgentHarness(session.harness)) {
        throw new Error('Unsupported Agent Source');
      }
      return listAgentModels(
        session.harness,
        session.cwd,
        await defaultShell()
      );
    },
    restart: async (id, choice) => {
      const current = ptySessions.list().find(session => session.id === id);
      const session = await withInitialSessionAttention(
        ptySessions,
        attentionMonitor,
        {
          durableSessionId: current?.durableSessionId,
          resumeSessionId: current?.harnessSessionId ?? undefined,
          restoredAttention: attentionMonitor.get(id) ?? undefined,
        },
        () => ptySessions.changeModel(id, choice)
      );
      attentionMonitor.noteEngaged(session.id);
      return session;
    },
  });
  handleTrusted(
    'pty:change-model',
    async (_event, id: string, choice: SessionModelChange) => {
      try {
        return { ok: true as const, session: await changeModel(id, choice) };
      } catch (error) {
        return {
          ok: false as const,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
  );
  handleBounded(
    'pty:list-agent-models',
    async (_event, harness, cwd, refresh) =>
      listAgentModels(harness, cwd, await defaultShell(), refresh)
  );
  handleTrusted(
    'pty:write',
    (_event, id: string, data: string, operatorEngaged = false) => {
      // Engagement and write are ONE ordered main-process operation. Keeping
      // these as separate renderer invokes let a fast PTY echo arrive while a
      // finished turn was still latched, hiding the legitimate next turn.
      if (operatorEngaged) {
        contextSummarizer.noteInput(id, data);
        // The keystroke itself: a lone Escape stops a generating turn.
        attentionMonitor.noteEngaged(id, data);
      }
      ptySessions.write(id, data);
      // Input clears attention only when the session is actually watched:
      // writes also carry xterm auto-replies from hidden panes.
      attentionMonitor.noteInput(id);
    }
  );
  // Compatibility path for clients that signal engagement separately. The
  // workspace sends its human marker atomically on pty:write to avoid races.
  handleTrusted('pty:engage', (_event, id: string) => {
    contextSummarizer.noteInput(id);
    // the first human keystroke is work given — started truth (D22)
    attentionMonitor.noteEngaged(id);
  });
  handleBounded('pty:set-context-auth', (_event, accessToken) => {
    contextSummarizer.setAccessToken(accessToken);
  });
  handleBounded('pty:correct-context', (_event, durableSessionId, label) =>
    contextSummarizer.correct(durableSessionId, label)
  );
  handleTrusted('pty:mark-unread', (_event, id: string) => {
    const target = resolveAttentionSessionId(id, ptySessions.list());
    if (target) attentionMonitor.markUnread(target);
  });
  handleTrusted('pty:focus', (_event, id: string | null) => {
    const target = resolveAttentionSessionId(id, ptySessions.list());
    attentionMonitor.setFocus(target);
    contextSummarizer.setFocus(target);
  });
  // Persisted subtitles re-enter through main so the same validator owns
  // both generated and restored goal text. The accepted value returns to
  // hydration; null actively sheds stale model preambles.
  handleTrusted(
    'pty:restore-context',
    (_event, durableSessionId: string, subtitle: string) =>
      contextSummarizer.restore(durableSessionId, subtitle)
  );
  handleTrusted(
    'pty:restore-goal-visual',
    async (_event, durableSessionId: string, visual: unknown) => {
      // The renderer hands back the layout's REFERENCE. Main resolves it to
      // pixels from the content store before the summarizer validates it —
      // `validGoalVisual` refuses a `ready` visual with no data URL, so a
      // reference restored raw would silently drop the Session's identity.
      const hydrated = await hydrateGoalVisual(visual);
      if (!hydrated) return null;
      return contextSummarizer.restoreGoalVisual(durableSessionId, hydrated);
    }
  );
  handleTrusted(
    'pty:resize',
    (_event, id: string, cols: number, rows: number) =>
      // node-pty can synchronously emit the WINCH redraw from resize(), so
      // the monitor owns the ordering boundary and guards before the call.
      attentionMonitor.runWithResizeGuard(id, () =>
        ptySessions.resize(id, cols, rows)
      )
  );
  handleTrusted('pty:kill', (_event, id: string) => ptySessions.kill(id));
  // ── Close-as-lifecycle (D23). The renderer owns the grammar (park →
  // archive) and any confirmation; main just executes honest primitives.
  // The old pty:delete-session native dialog + one-stroke history
  // destruction are gone — the ledger reap is now the only destroyer.
  // ⌘W closes like Chrome (D24/D25): the renderer owns the in-app
  // confirm; main executes one stop → await death → forget the runtime
  // record.
  handleTrusted(
    'pty:close-session',
    async (
      _event,
      durableSessionId: string,
      discard: DesktopBridgeArgs<'pty:close-session'>[1] = false
    ) => {
      await ptySessions.closeSession(durableSessionId, discard);
      return true;
    }
  );
  handleTrusted(
    'pty:archive-session',
    async (_event, entry: Omit<ClosedSessionEntry, 'closedAt'>) => {
      const runtime = ptySessions
        .list()
        .find(item => item.durableSessionId === entry.durableSessionId);
      if (runtime && !runtime.exited) {
        throw new Error('cannot archive a running session');
      }
      if (runtime) await ptySessions.settleProviderIdentity(runtime.id);
      const durableIdentity = ptySessions.durableProviderIdentity(
        entry.durableSessionId,
        entry.harness
      );
      const stamped = closedLedger.add(
        durableIdentity
          ? { ...entry, harnessSessionId: durableIdentity }
          : entry
      );
      conversationCatalog.invalidate();
      // without this, rehydration resurrects the closed tab from the
      // leftover exited record
      ptySessions.forgetExited(entry.durableSessionId);
      publishClosedSessionCount();
      return stamped;
    }
  );
  handleTrusted('pty:closed-sessions', () => closedLedger.list());
  handleTrusted('pty:reopen-session', (_event, durableSessionId: string) => {
    const entry = closedLedger.take(durableSessionId);
    if (entry) {
      conversationCatalog.invalidate();
      publishClosedSessionCount();
    }
    return entry;
  });
  handleTrusted('pty:rename', (_event, id: string, title: string) => {
    ptySessions.rename(id, title);
  });
  handleTrusted('pty:agent-names', () => ptySessions.agentNameRecords());
  handleTrusted(
    'pty:ensure-agent-names',
    (_event, requests: AgentNameRequest[]) =>
      ptySessions.ensureAgentNames(
        Array.isArray(requests) ? requests.filter(isAgentNameRequest) : []
      )
  );
  handleTrusted(
    'pty:rename-agent',
    (_event, durableSessionId: string, name: string) =>
      ptySessions.renameAgent(String(durableSessionId), String(name))
  );
  /** One `pty:list` row: what the PTY owner knows, plus main's live
   *  observations of the Session, so a reload or a late attach sees them at
   *  once instead of waiting for the next push. */
  const sessionInfo = (record: PtySessionRecord): PtySessionInfo => ({
    ...record,
    contextSummary: contextSummarizer.getSummary(record.durableSessionId),
    goalVisual: contextSummarizer.getGoalVisual(record.durableSessionId),
    attention: attentionMonitor.getForSession(record.id),
    engaged: attentionMonitor.isEngaged(record.id),
    working: attentionMonitor.isWorking(record.id),
    // Ride-along so a reload or late attach sees live children immediately
    // instead of waiting for the next delegation change (ENG-023).
    delegation: delegationMonitor.getLive(record.id),
  });
  handleTrusted('pty:list', () => ptySessions.list().map(sessionInfo));
  handleTrusted('pty:buffer', (_event, id: string) => ptySessions.buffer(id));
  handleTrusted('pty:buffer-snapshot', (_event, id: string) =>
    ptySessions.bufferSnapshot(id)
  );
  handleTrusted('pty:buffer-since', (_event, id: string, cursor: number) => ({
    ...ptySessions.bufferSince(id, cursor),
    cursor: ptySessions.bufferCursor(id),
  }));
  handleBounded('pty:clone-context', async (_event, durableSessionId) => {
    const runtime = ptySessions
      .list()
      .find(row => row.durableSessionId === durableSessionId);
    const identity =
      runtime ??
      ptySessions
        .listProviderIdentities()
        .find(row => row.durableSessionId === durableSessionId);
    if (!identity || identity.harness === 'shell')
      throw new Error('The original Agent Session is unavailable.');
    return readSessionCloneContext(identity);
  });
  // The paused-Agent record's read: O(1), no transcript (incident 0008).
  handleTrusted(
    'pty:retained-history-meta',
    (_event, durableSessionId: string) =>
      ptySessions.retainedHistoryMeta(durableSessionId)
  );
  // Explicitly requested, rendered in main, bounded before it crosses IPC.
  handleTrusted(
    'pty:retained-transcript',
    (_event, durableSessionId: string, maxLines?: number) =>
      ptySessions.retainedTranscript(
        durableSessionId,
        typeof maxLines === 'number' && maxLines > 0
          ? Math.min(maxLines, 20_000)
          : 2_000
      )
  );
  // read-only clipboard for every paste (D24, D28, BUG-353): the terminal
  // hands the text to xterm's own paste, the composer inserts it
  handleTrusted('pty:clipboard-read', () => readClipboard());
  handleBounded('pty:copy-text', (_event, text) => {
    writeClipboardText(text);
  });
  handleTrusted('pty:open-external', async (_event, rawUrl: string) => {
    const url = new URL(rawUrl);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error('Only HTTP(S) links can open externally');
    }
    await shell.openExternal(url.toString());
  });
  handleBounded('pty:open-path', async (_event, rawPath, cwd, options) => {
    // `contain` = the path came from UNTRUSTED repo content (roadmap
    // `Project doc:` bullets). Such a path must stay inside the project:
    // no home expansion, no absolute paths, no `..` escape, and — after
    // symlink resolution — the real target must sit under the real cwd.
    // Otherwise a cloned repo could point a chip at ~/x.command and have
    // the operator's click launch it. Terminal ⌘-click keeps its existing
    // uncontained behavior (the operator clicked a literal path).
    if (options?.contain) {
      if (!isRepoRelativePath(rawPath)) {
        throw new Error('Path must be inside the project');
      }
      const root = await fs.promises.realpath(cwd);
      const realTarget = await fs.promises.realpath(
        path.resolve(root, rawPath)
      );
      const resolved = resolveContainedPath(root, realTarget);
      if (!resolved) throw new Error('Path escapes the project');
      const stat = await fs.promises.stat(resolved);
      if (!stat.isFile() && !stat.isDirectory())
        throw new Error('Unsupported path');
      const error = await shell.openPath(resolved);
      if (error) throw new Error(error);
      return;
    }
    const expanded = rawPath.startsWith('~/')
      ? path.join(os.homedir(), rawPath.slice(2))
      : rawPath;
    const resolved = path.resolve(cwd, expanded);
    const stat = await fs.promises.stat(resolved);
    if (!stat.isFile() && !stat.isDirectory())
      throw new Error('Unsupported path');
    const error = await shell.openPath(resolved);
    if (error) throw new Error(error);
  });
  handleTrusted(
    'pty:list-resume-candidates',
    async (_event, harness: PtyCreateOptions['harness'], cwd: string) =>
      listResumeCandidates(harness, cwd, undefined, await defaultShell())
  );
  handleBounded('pty:reconcile-resume-identities', (_event, hints) =>
    ptySessions.reconcileResumeIdentities(hints)
  );
  handleTrusted('pty:list-recent-conversations', (_event, cwd: string) =>
    conversationCatalog.list(cwd)
  );
  handleTrusted(
    'pty:enrich-recent-conversations',
    (_event, cwd: string, accessToken: string) =>
      conversationCatalog.enrich(cwd, accessToken)
  );

  // one-gesture worktrees: <repo>-wt/<branch> sibling container
  handleBounded('pty:worktree', async (_event, repoDir, branch) => {
    try {
      return {
        ok: true as const,
        path: await createWorktree(repoDir, branch),
      };
    } catch (err) {
      return {
        ok: false as const,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  // workspace layout persistence (renderer-owned shape)
  handleTrusted('workspace:load', () => loadWorkspace());
  handleTrusted('workspace:save', (_event, state: unknown) =>
    saveWorkspace(state)
  );
  handleTrusted('workspace:recovery', () => ({ previousRunInterrupted }));
  handleTrusted('storage:health', () => storageHealth.snapshot());
  handleTrusted('storage:recover', (_event, store: unknown, action: unknown) =>
    storageHealth.recover(store, action)
  );
  handleTrusted('storage:reveal', (_event, store: unknown) =>
    storageHealth.reveal(store)
  );

  // user settings (S3): userData/settings.json — e.g. the terminal font
  handleTrusted('settings:get', () => readSettings());
  handleTrusted('settings:get-safety-controls', () => readSafetyControls());
  handleTrusted('settings:update-presentation', (_event, update: unknown) => {
    const settings = updatePresentationPreferences(update);
    announceSettings(settings);
    return settings;
  });
  handleTrusted('settings:set-appearance', (_event, appearance: unknown) => {
    const settings = setAppearancePreferences(appearance);
    const resolved = applyNativeAppearancePreference(
      settings.appearance,
      nativeTheme,
      {
        safeTheme: process.argv.includes('--safe-theme'),
      }
    );
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed())
        win.setBackgroundColor(resolved.bootstrap.background);
    }
    announceSettings(settings);
    return settings;
  });
  handleBounded('settings:set-attention-notifications', (_event, enabled) => {
    const settings = setAttentionNotifications(enabled);
    announceSettings(settings);
    return settings;
  });
  handleBounded('settings:set-dock-badge', (_event, enabled) => {
    const settings = setDockBadge(enabled);
    // apply immediately: turning the badge off must clear it right now, and
    // turning it on must reflect any attention already waiting
    if (app.dock) {
      const count = attentionMonitor.count();
      app.dock.setBadge(enabled && count > 0 ? String(count) : '');
    }
    announceSettings(settings);
    return settings;
  });
  handleBounded('settings:set-hosted-context-labels', (_event, enabled) => {
    const settings = setHostedContextLabels(enabled);
    // Applied before the write is announced: no request may be constructed
    // after the operator has switched the feature off.
    contextSummarizer.setContextLabelsEnabled(enabled);
    announceSettings(settings);
    return settings;
  });
  handleBounded(
    'settings:set-hosted-conversation-summaries',
    (_event, enabled) => {
      const settings = setHostedConversationSummaries(enabled);
      announceSettings(settings);
      return settings;
    }
  );
  handleBounded('settings:set-goal-visuals', (_event, enabled) => {
    const settings = setGoalVisualsEnabled(enabled);
    contextSummarizer.setGoalVisualsEnabled(enabled);
    announceSettings(settings);
    return settings;
  });
  // Per-device keyboard overrides (BUG-044). No broadcast: the writing
  // renderer already holds the authoritative registry, and a `settings:changed`
  // round trip would reload bindings mid-edit in the surface being edited.
  handleTrusted(
    'settings:set-keyboard-shortcuts',
    (_event, overrides: unknown) => setKeyboardShortcutOverrides(overrides)
  );
  handleBounded('settings:set-safety-control', (_event, control, enabled) => {
    const settings = setSafetyControl(control, enabled);
    announceSettings(settings);
    return settings;
  });
  handleBounded('settings:set-reentry-recap', (_event, enabled) => {
    const settings = setReentryRecapEnabled(enabled);
    // Applied before the write is announced: no scrollback may be read and no
    // recap process spawned after the operator has switched the recap off.
    contextSummarizer.setReentryRecapEnabled(enabled);
    announceSettings(settings);
    return settings;
  });
  handleBounded('settings:set-operator-auto-publish', (_event, enabled) => {
    // No main-side enforcement point exists on purpose: uploads only ever
    // leave from the renderer's sync path, which re-reads this preference
    // at execution time (ENG-035; decision `0029`). Main persists the
    // choice and announces it.
    const settings = setOperatorAutoPublish(enabled);
    announceSettings(settings);
    return settings;
  });
  handleBounded('settings:record-operator-profile-state', (_event, state) => {
    const settings = recordOperatorProfilePublicationState(state);
    announceSettings(settings);
    return settings;
  });
  handleTrusted(
    'settings:record-agent-source-use',
    (_event, projectDir: string, source: string, usedAt: number) => {
      const settings = recordAgentSourceUse(projectDir, source, usedAt);
      announceSettings(settings);
      return settings;
    }
  );
  handleTrusted(
    'settings:set-agent-permission-mode',
    (_event, projectDir: string, source: string, permissionMode: string) => {
      const settings = setAgentPermissionMode(
        projectDir,
        source,
        permissionMode as AgentPermissionMode
      );
      announceSettings(settings);
      return settings;
    }
  );
  handleTrusted(
    'settings:record-launch-configuration-success',
    (_event, projectDir: string, target: unknown) => {
      const settings = recordLaunchConfigurationSuccess(projectDir, target);
      announceSettings(settings);
      return settings;
    }
  );
  handleTrusted(
    'settings:save-named-launch-configuration',
    (_event, configuration: unknown, name: unknown) => {
      const settings = saveNamedLaunchConfiguration(configuration, name);
      announceSettings(settings);
      return settings;
    }
  );
  handleTrusted(
    'settings:rename-launch-configuration',
    (_event, id: unknown, name: unknown) => {
      const settings = renameLaunchConfiguration(id, name);
      announceSettings(settings);
      return settings;
    }
  );
  handleTrusted(
    'settings:delete-launch-configuration',
    (_event, id: unknown) => {
      const settings = deleteLaunchConfiguration(id);
      announceSettings(settings);
      return settings;
    }
  );
  handleTrusted(
    'settings:set-launch-configuration-pinned',
    (_event, projectDir: string, id: unknown, pinned: unknown) => {
      const settings = setLaunchConfigurationPinned(projectDir, id, pinned);
      announceSettings(settings);
      return settings;
    }
  );
}

/** app-quit cleanup: never leave orphan shells behind */
export async function disposePty(): Promise<void> {
  disposeDevicePower?.();
  disposeDevicePower = null;
  activeContextSummarizer?.stop();
  activeContextSummarizer = null;
  attentionMonitor.stop();
  await cleanupClipboardImages();
}
