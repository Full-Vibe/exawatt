import { contextBridge, ipcRenderer } from 'electron';
import type {
  BridgeChannelClasses,
  BridgeClassDeadlines,
  BridgeTimeoutMessage,
  DesktopBridge,
  DesktopBridgeArgs,
  DesktopBridgePush,
  DesktopBridgePushChannel,
  DesktopBridgeRequestChannel,
  DesktopBridgeResult,
  DesktopBridgeSyncChannel,
  DesktopBridgeSyncRequests,
  DesktopProductUpdatesApi,
} from '@exawatt/core/desktop-bridge';

/**
 * `window.electron`, built from the desktop bridge contract
 * (`@exawatt/core/desktop-bridge`). Preload runs sandboxed and may require
 * nothing but `electron`, so the contract is types only here: every channel
 * name below is a literal the contract checks, and the exposed object
 * `satisfies` the contract's `DesktopBridge`.
 */

/**
 * How long the renderer waits for main, per channel class (BUG-362). The
 * classes are described in the contract (`desktop-bridge/timeout.ts`).
 *
 * Each leaves room for main's own timeout where it has one. A timeout
 * releases the caller. It cannot cancel work main may still be doing.
 *
 * - `read`, `write` 30 s: main gives a local save 15 s at shutdown
 *   (`SHUTDOWN_WAITS` in `shutdown-coordinator.ts`), and a read may queue
 *   behind that save.
 * - `probe` 60 s: main's child commands time out at 20 s
 *   (`pty/agent-models.ts`) or 5 s (git, in `roadmap/` and
 *   `pty/project-resolve.ts`), after resolving the login shell.
 * - `process` 90 s: one start (main expects one within 30 s:
 *   `agents-starting`), one confirmed stop (22 s to settle the provider
 *   identity, then 10 s for the exit: `pty/session-manager.ts`), or one bus
 *   delivery (a 20 s source command: `bus/source-command.ts`).
 * - `long` 300 s: a Gateway connect at its ceilings (120 s tunnel, 120 s
 *   command: `ssh-tunnel.ts`, `gateway-bootstrap.ts`), a Gateway or hosted
 *   call main does not bound itself, a model change (a stop, a catalog
 *   probe and a start, about 82 s), or batches of Project lookups.
 * - `operator` waits on the person and has no deadline.
 */
export const BRIDGE_CLASS_DEADLINE_MS = {
  read: 30_000,
  write: 30_000,
  probe: 60_000,
  process: 90_000,
  long: 300_000,
  operator: null,
} as const satisfies BridgeClassDeadlines;

/**
 * Every request channel's class. The table lives here because preload may
 * import nothing but `electron`; `satisfies` makes a channel added to the
 * contract without a row fail `tsc`. Classify by what main's handler waits
 * on, and when unsure pick the longer class: a deadline that fires while
 * main is still working reports work as unanswered that then completes.
 */
export const BRIDGE_CHANNEL_CLASS = {
  'agent-sources:list': 'probe',
  // No probe, but its first `defaultShell()` may run `dscl`.
  'agent-sources:remembered': 'probe',
  'agent-sources:act': 'write',

  'analytics:drain-main-events': 'read',
  // Synchronous: one small device record, minted on first ask.
  'analytics:identity': 'read',
  'analytics:set-opt-out': 'write',
  'analytics:mark-internal': 'write',

  'app:command-engine': 'read',
  'app:device-power': 'read',
  'app:host-power': 'read',
  'app:get-build-info': 'read',
  'app:get-diagnostics-report': 'probe',
  'app:save-diagnostics-report': 'probe',
  'app:report-render-error': 'write',
  'app:bridge-unanswered': 'write',
  'app:bridge-failed': 'write',
  'app:accent-color': 'read',
  'app:appearance': 'read',
  'app:get-update-status': 'read',
  'app:check-for-updates': 'long',
  'app:restart-update': 'operator',
  'app:set-workspace-checkpoint-owner': 'write',
  'app:complete-checkpoint': 'write',
  'app:complete-held-state': 'write',
  'app:cancel-shutdown': 'write',
  'app:shutdown-status': 'read',
  'app:installed-build': 'read',
  'app:notice-dismissals': 'read',
  'app:dismiss-notice': 'write',
  'app:previous-version': 'read',
  'app:move-to-applications-offer': 'read',
  // `moveToApplicationsFolder` is synchronous and can raise macOS's
  // authorization prompt, which blocks main until the person answers.
  'app:move-to-applications': 'operator',

  // Builds the authorize URL locally and opens the browser. It does not
  // wait for the round trip: that arrives on `auth:complete`.
  'auth:start-google': 'write',
  // Two hosted calls main does not bound (install the session, ask for the
  // link URL), then the browser; no wait for the round trip either.
  'auth:link-github': 'long',
  // One hosted call main does not bound.
  'auth:install-test-session': 'long',

  // Awaits delivery: a 20 s source command after the login-shell
  // environment. It changes state, so it gets the room of a process call.
  'bus:send': 'process',
  'bus:list': 'read',
  'bus:thread': 'read',

  // `list`, `status`, `agents` and `command-authority` read state main
  // already holds; `status` and `agents` start a reconnect without awaiting
  // it. `ssh-aliases` reads SSH config text.
  'connected-sources:list': 'read',
  'connected-sources:ssh-aliases': 'read',
  // Add, rename and map-agents only change the local store. Connecting
  // can start an SSH tunnel. Disconnect and detach tear it down.
  'connected-sources:add': 'write',
  'connected-sources:rename': 'write',
  'connected-sources:connect': 'long',
  'connected-sources:status': 'read',
  'connected-sources:agents': 'read',
  'connected-sources:map-agents': 'write',
  'connected-sources:disconnect': 'probe',
  'connected-sources:detach': 'probe',
  'connected-sources:command-authority': 'read',
  'connected-sources:request-command-authority': 'long',
  'connected-sources:approve-command-authority': 'long',
  'connected-sources:relinquish-command-authority': 'long',
  // The conversation and authority calls can wait on a Gateway,
  // including a remote approval command for a new device.
  'connected-sources:conversation': 'long',
  'connected-sources:send': 'long',

  'consumption:snapshot': 'read',
  'consumption:rescan': 'write',
  'consumption:cancel-scan': 'write',
  'consumption:use-reset': 'long',

  'dialog:openDirectory': 'operator',
  'dialog:pathExists': 'read',

  'feedback:set-authenticated': 'write',
  'feedback:record-delivery': 'write',
  'feedback:capture-screenshot': 'probe',

  // Synchronous: validates the map and rebuilds the menu.
  'menu:sync-accelerators': 'write',
  'menu:sync-availability': 'write',

  // Derives the publication from the usage scan's samples; no command.
  'operator-stats:plan': 'probe',
  'operator-stats:record': 'write',
  'operator-stats:account-failed': 'write',

  // `snapshot` and `refresh` can read every grant from the system.
  // `ensure` raises the system prompt without waiting for
  // its answer (it answers `requested`), so it is two such reads.
  'permissions:snapshot': 'probe',
  'permissions:refresh': 'probe',
  'permissions:ensure': 'probe',
  'permissions:open-settings': 'write',

  'projects:resolve': 'probe',
  // scanProjectDirectory checks up to 200 children in batches of eight.
  // At 5 s per Git probe that is 125 s before filesystem work. Suggestions
  // also join folders eight at a time after reading the harness stores.
  'projects:scan-directory': 'long',
  'projects:suggestions': 'long',

  'pty:create': 'process',
  'pty:pause-sessions': 'process',
  'pty:change-model': 'long',
  'pty:list-agent-models': 'probe',
  'pty:write': 'write',
  'pty:engage': 'write',
  'pty:resize': 'write',
  'pty:report-paint': 'write',
  // Signals the process group and waits out its 1.5 s grace
  // (`pty/process-groups.ts`).
  'pty:kill': 'process',
  'pty:close-session': 'process',
  'pty:archive-session': 'process',
  'pty:closed-sessions': 'read',
  'pty:reopen-session': 'write',
  'pty:rename': 'write',
  'pty:agent-names': 'read',
  'pty:ensure-agent-names': 'write',
  'pty:rename-agent': 'write',
  'pty:focus': 'write',
  'pty:mark-unread': 'write',
  'pty:set-context-auth': 'write',
  'pty:correct-context': 'write',
  'pty:restore-context': 'write',
  'pty:restore-goal-visual': 'probe',
  'pty:list': 'read',
  'pty:buffer': 'read',
  'pty:buffer-snapshot': 'read',
  'pty:buffer-since': 'read',
  'pty:retained-history-meta': 'read',
  // Reads the original Session's transcript from its harness store.
  'pty:clone-context': 'probe',
  // Loads a paused Session's history from disk and renders up to 20,000
  // lines in main.
  'pty:retained-transcript': 'probe',
  'pty:clipboard-read': 'read',
  'pty:copy-text': 'write',
  'pty:open-external': 'write',
  'pty:open-path': 'write',
  'pty:worktree': 'long',
  'pty:list-resume-candidates': 'probe',
  'pty:reconcile-resume-identities': 'read',
  // Login-shell environment (2 s), then the Codex index or up to 1,000
  // legacy transcript files.
  'pty:list-recent-conversations': 'probe',
  'pty:enrich-recent-conversations': 'long',

  'roadmap:publish-attention': 'write',
  'roadmap:assign-session': 'write',
  // One local file, read and parsed; `write-state` is one transaction on
  // the same file. Neither runs a command.
  'roadmap:read': 'read',
  // Session evidence reads the Git branch and recent commits. Activity
  // reads Git and the delivery queue. Watch and unwatch change a local watcher.
  'roadmap:session-evidence': 'probe',
  'roadmap:activity': 'probe',
  'roadmap:write-state': 'write',
  'roadmap:undo-state': 'write',
  'roadmap:watch': 'write',
  'roadmap:unwatch': 'write',

  'settings:set-keep-awake': 'write',
  'settings:get': 'read',
  'settings:get-safety-controls': 'read',
  'settings:update-presentation': 'write',
  'settings:set-appearance': 'write',
  'settings:set-attention-notifications': 'write',
  'settings:set-dock-badge': 'write',
  'settings:set-usage-alerts': 'write',
  'settings:set-usage-alert-lead': 'write',
  'settings:set-hosted-context-labels': 'write',
  'settings:set-hosted-conversation-summaries': 'write',
  'settings:set-goal-visuals': 'write',
  'settings:set-keyboard-shortcuts': 'write',
  'settings:set-reentry-recap': 'write',
  'settings:set-claude-plan-windows': 'write',
  'settings:set-codex-plan-windows': 'write',
  'settings:set-google-plan-windows': 'write',
  'settings:set-safety-control': 'write',
  'settings:set-operator-auto-publish': 'write',
  'settings:record-operator-profile-state': 'write',
  'settings:record-agent-source-use': 'write',
  'settings:set-agent-permission-mode': 'write',
  'settings:record-launch-configuration-success': 'write',
  'settings:save-named-launch-configuration': 'write',
  'settings:rename-launch-configuration': 'write',
  'settings:delete-launch-configuration': 'write',
  'settings:set-launch-configuration-pinned': 'write',

  'shortcuts:system-hotkeys': 'probe',

  'workspace:load': 'read',
  'workspace:save': 'write',
  'workspace:recovery': 'read',
  'storage:health': 'read',
  'storage:recover': 'write',
  'storage:reveal': 'write',
} as const satisfies BridgeChannelClasses;

/** Spelled as `bridgeTimeoutMessage` in the contract spells it; the type
 *  holds the two together, and `preload.deadline.test.ts` reads one with
 *  the other. */
const timeoutMessage = (
  channel: DesktopBridgeRequestChannel,
  deadlineMs: number
): BridgeTimeoutMessage =>
  `No answer in time (bridge-timeout ${channel} ${deadlineMs})`;

/**
 * A sleeping Mac or a frozen renderer can resume far past a timer's due
 * time. Allow a fresh wait then, but never re-arm indefinitely even with
 * repeated clock jumps or timer throttling in a background window.
 */
const FROZEN_SLACK_MS = 10_000;
const MAX_REARMS = 4;

/**
 * A stalled main must not receive an unlimited burst of timeout reports.
 * A slot is released on either outcome, or reclaimed on the next report
 * after its write deadline if the reply itself was lost. Report the number
 * withheld on the next send. Use raw IPC so a report never reports itself.
 */
const MAX_REPORTS = 8;
type TimeoutReport = DesktopBridgeArgs<'app:bridge-unanswered'>[0];
const activeReports = new Set<TimeoutReport>();
let suppressed = 0;
const reportUnanswered = (
  channel: DesktopBridgeRequestChannel,
  deadlineMs: number
) => {
  const at = Date.now();
  for (const report of activeReports) {
    if (at < report.at || at - report.at >= BRIDGE_CLASS_DEADLINE_MS.write) {
      activeReports.delete(report);
    }
  }
  if (activeReports.size >= MAX_REPORTS) {
    suppressed += 1;
    return;
  }
  const report = { channel, deadlineMs, at, suppressed };
  activeReports.add(report);
  suppressed = 0;
  const settle = () => activeReports.delete(report);
  try {
    void ipcRenderer
      .invoke(
        'app:bridge-unanswered' satisfies DesktopBridgeRequestChannel,
        report
      )
      .then(settle, settle);
  } catch {
    settle();
  }
};

/** A late answer cannot change what the caller saw at the deadline. */
const invoke = <C extends DesktopBridgeRequestChannel>(
  channel: C,
  ...args: DesktopBridgeArgs<C>
): Promise<DesktopBridgeResult<C>> => {
  const answer: Promise<DesktopBridgeResult<C>> = ipcRenderer.invoke(
    channel,
    ...args
  );
  const deadlineMs = BRIDGE_CLASS_DEADLINE_MS[BRIDGE_CHANNEL_CLASS[channel]];
  if (deadlineMs === null) return answer;
  return new Promise<DesktopBridgeResult<C>>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    let rearms = 0;
    const arm = () => {
      const setAt = Date.now();
      timer = setTimeout(() => {
        const late = Date.now() - setAt - deadlineMs;
        if (late > FROZEN_SLACK_MS && rearms < MAX_REARMS) {
          rearms += 1;
          arm();
          return;
        }
        reportUnanswered(channel, deadlineMs);
        reject(new Error(timeoutMessage(channel, deadlineMs)));
      }, deadlineMs);
    };
    arm();
    void answer.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      error => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
};

/** One synchronous read, answered before any document script runs. */
const sendSync = <C extends DesktopBridgeSyncChannel>(
  channel: C
): DesktopBridgeSyncRequests[C]['result'] => ipcRenderer.sendSync(channel);

/** one subscribe-shape for every main→renderer event channel: wraps the
 *  handler, registers it, returns a disposer that removes ONLY it (never
 *  removeAllListeners — that clobbers sibling subscribers) */
const subscribe =
  <C extends DesktopBridgePushChannel>(channel: C) =>
  (handler: (payload: DesktopBridgePush<C>) => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: DesktopBridgePush<C>
    ) => handler(payload);
    ipcRenderer.on(channel, listener);
    return () => {
      ipcRenderer.removeListener(channel, listener);
    };
  };

// This value is captured synchronously on every top-level navigation so the
// first document script never has to guess from a possibly stale web mirror.
const bootstrapAppearance = sendSync('app:appearance-bootstrap');
const productUpdatesEnabled = process.argv.includes(
  '--exawatt-capability-updates'
);
const productUpdates: DesktopProductUpdatesApi | undefined =
  productUpdatesEnabled
    ? {
        getStatus: () => invoke('app:get-update-status'),
        check: () => invoke('app:check-for-updates'),
        restart: version => invoke('app:restart-update', version),
        onStatus: subscribe('app:update-status'),
      }
    : undefined;

const bridge = {
  isElectron: true,
  platform: process.platform,
  agentSources: {
    onDelegation: subscribe('agent-sources:delegation'),
    list: (scope = 'all', refresh = false) =>
      invoke('agent-sources:list', scope, refresh),
    remembered: (scope = 'all') => invoke('agent-sources:remembered', scope),
    act: (adapterId, action) => invoke('agent-sources:act', adapterId, action),
  },
  // ENG-010 C1. Configured sources are saved connections to a Gateway, local
  // or hosted. The renderer sees names and health; SSH material and the OS
  // keychain never cross this boundary.
  //
  // ENG-033 H2 adds one command channel and no more: ask a source for write
  // access, read a coworker's primary conversation, send to it, follow the
  // reply. Nothing here reaches an admin method, and `send` takes an Agent
  // id rather than a session key, so no renderer call can address any context
  // other than that coworker's primary conversation.
  connectedSources: {
    list: () => invoke('connected-sources:list'),
    /** Passive: reads SSH config text, never contacts a server. */
    sshAliases: () => invoke('connected-sources:ssh-aliases'),
    add: input => invoke('connected-sources:add', input),
    rename: (id, displayName) =>
      invoke('connected-sources:rename', id, displayName),
    /**
     * The operator act that reaches a server. Read-only end to end.
     *
     * One argument and one answer, deliberately. An `invoke` carries
     * structured-clonable arguments only, so a progress callback handed to
     * this call would be dropped on the way over and the caller would watch a
     * frozen checklist for the whole round trip. Progress travels on
     * `onChanged` below, which already broadcasts every phase the session
     * enters, per source.
     */
    connect: id => invoke('connected-sources:connect', id),
    /** Per-source observation freshness. Never a claim about remote work. */
    status: () => invoke('connected-sources:status'),
    /** The projected coworkers, for the roster. */
    agents: () => invoke('connected-sources:agents'),
    /** Exawatt-side Project/name decisions. Issues no Gateway call. */
    mapAgents: (id, mappings) =>
      invoke('connected-sources:map-agents', id, mappings),
    /** Stops observing. The remote installation keeps working. */
    disconnect: id => invoke('connected-sources:disconnect', id),
    /** Removes Exawatt's record only. The remote installation is untouched. */
    detach: id => invoke('connected-sources:detach', id),
    /**
     * Which source moved, which phase it is in, and how fresh it is — never a
     * topology payload. Also the connect flow's progress channel: the phases
     * a session passes through on its way to a snapshot are the steps the
     * operator is watching.
     */
    onChanged: subscribe('connected-sources:changed'),
    /** What Exawatt may do with each source. Never a freshness signal. */
    commandAuthority: () => invoke('connected-sources:command-authority'),
    /** Asks the source to raise Exawatt from observation to conversation. */
    requestCommandAuthority: id =>
      invoke('connected-sources:request-command-authority', id),
    approveCommandAuthority: id =>
      invoke('connected-sources:approve-command-authority', id),
    /** Hands write access back; observation continues. */
    relinquishCommandAuthority: id =>
      invoke('connected-sources:relinquish-command-authority', id),
    /** One coworker's primary conversation, bounded. A read, not a command. */
    conversation: (agentId, request?) =>
      invoke('connected-sources:conversation', agentId, request),
    /**
     * Sends to that coworker's primary conversation. There is no session-key
     * parameter by design: the address follows from the Agent, so no caller
     * can aim a message at a cron run, a helper context, or a delegated child.
     */
    send: (agentId, text, options?) =>
      invoke('connected-sources:send', agentId, text, options),
    /** Bounded, ordered reply updates keyed by Agent and run. */
    onConversationUpdate: subscribe('connected-sources:conversation-updated'),
  },
  operatorStats: {
    plan: request => invoke('operator-stats:plan', request),
    record: event => invoke('operator-stats:record', event),
    recordAccountFailure: (step, timedOut) =>
      invoke('operator-stats:account-failed', step, timedOut),
  },
  // BUG-016: the command engine's own state. Every other member of this bridge
  // is a service that only exists once bootstrap succeeded; this one reports
  // whether it did, so a surface can tell a dead local engine from a machine
  // that has no desktop bridge at all.
  commandEngine: {
    phase: () => invoke('app:command-engine'),
    onChanged: subscribe('app:command-engine-changed'),
  },
  // ENG-008 E5: the live local-consumption seam. Contract types live in
  // @exawatt/core `consumption/live-snapshot.ts`; updates are notification-only
  // (revision + scan state) and the renderer pulls snapshots when it cares.
  consumption: {
    snapshot: request => invoke('consumption:snapshot', request),
    rescan: () => invoke('consumption:rescan'),
    cancelScan: () => invoke('consumption:cancel-scan'),
    useReset: source => invoke('consumption:use-reset', source),
    onUpdated: subscribe('consumption:updated'),
  },
  pty: {
    create: options => invoke('pty:create', options),
    pauseSessions: (ids, confirmed?) =>
      invoke('pty:pause-sessions', ids, confirmed),
    changeModel: (id, choice) => invoke('pty:change-model', id, choice),
    listAgentModels: (harness, cwd, refresh?) =>
      invoke('pty:list-agent-models', harness, cwd, refresh === true),
    write: (id, data, operatorEngaged = false) =>
      invoke('pty:write', id, data, operatorEngaged),
    engage: id => invoke('pty:engage', id),
    resize: (id, cols, rows) => invoke('pty:resize', id, cols, rows),
    reportPaint: report => invoke('pty:report-paint', report),
    kill: id => invoke('pty:kill', id),
    closeSession: (durableSessionId, discard = false) =>
      invoke('pty:close-session', durableSessionId, discard),
    archiveSession: entry => invoke('pty:archive-session', entry),
    closedSessions: () => invoke('pty:closed-sessions'),
    onClosedSessionsChanged: subscribe('pty:closed-sessions-changed'),
    reopenSession: durableSessionId =>
      invoke('pty:reopen-session', durableSessionId),
    rename: (id, title) => invoke('pty:rename', id, title),
    agentNames: () => invoke('pty:agent-names'),
    ensureAgentNames: requests => invoke('pty:ensure-agent-names', requests),
    renameAgent: (durableSessionId, name) =>
      invoke('pty:rename-agent', durableSessionId, name),
    onAgentNamesChanged: subscribe('pty:agent-names-changed'),
    focus: id => invoke('pty:focus', id),
    markUnread: id => invoke('pty:mark-unread', id),
    setContextAuth: accessToken => invoke('pty:set-context-auth', accessToken),
    correctContext: (durableSessionId, label) =>
      invoke('pty:correct-context', durableSessionId, label),
    restoreContext: (durableSessionId, subtitle) =>
      invoke('pty:restore-context', durableSessionId, subtitle),
    restoreGoalVisual: (durableSessionId, visual) =>
      invoke('pty:restore-goal-visual', durableSessionId, visual),
    list: () => invoke('pty:list'),
    buffer: id => invoke('pty:buffer', id),
    bufferSnapshot: id => invoke('pty:buffer-snapshot', id),
    bufferSince: (id, cursor) => invoke('pty:buffer-since', id, cursor),
    retainedHistoryMeta: durableSessionId =>
      invoke('pty:retained-history-meta', durableSessionId),
    cloneContext: durableSessionId =>
      invoke('pty:clone-context', durableSessionId),
    retainedTranscript: (durableSessionId, maxLines?) =>
      invoke('pty:retained-transcript', durableSessionId, maxLines),
    clipboardRead: () => invoke('pty:clipboard-read'),
    copyText: text => invoke('pty:copy-text', text),
    openExternal: url => invoke('pty:open-external', url),
    openPath: (filePath, cwd, options) =>
      invoke('pty:open-path', filePath, cwd, options),
    createWorktree: (repoDir, branch) =>
      invoke('pty:worktree', repoDir, branch),
    listResumeCandidates: (harness, cwd) =>
      invoke('pty:list-resume-candidates', harness, cwd),
    reconcileResumeIdentities: hints =>
      invoke('pty:reconcile-resume-identities', hints),
    listRecentConversations: cwd =>
      invoke('pty:list-recent-conversations', cwd),
    enrichRecentConversations: (cwd, accessToken) =>
      invoke('pty:enrich-recent-conversations', cwd, accessToken),
    onData: subscribe('pty:data'),
    onExit: subscribe('pty:exit'),
    onIdentity: subscribe('pty:identity'),
    onContext: subscribe('pty:context'),
    onGoalVisual: subscribe('pty:goal-visual'),
    onRecap: subscribe('pty:recap'),
    onAttention: subscribe('pty:attention'),
    onActivity: subscribe('pty:activity'),
    onEngaged: subscribe('pty:engaged'),
    onDelegation: subscribe('pty:delegation'),
    onNotificationClick: subscribe('pty:notification-click'),
    onStart: subscribe('pty:start'),
  },
  permissions: {
    snapshot: () => invoke('permissions:snapshot'),
    refresh: () => invoke('permissions:refresh'),
    ensure: (id, request) => invoke('permissions:ensure', id, request),
    openSettings: id => invoke('permissions:open-settings', id),
    onChanged: subscribe('permissions:changed'),
    onPrimerRequested: subscribe('permissions:primer-requested'),
  },
  workspace: {
    load: () => invoke('workspace:load'),
    save: state => invoke('workspace:save', state),
    recovery: () => invoke('workspace:recovery'),
    onChanged: subscribe('workspace:changed'),
  },
  storage: {
    health: () => invoke('storage:health'),
    recover: (store, action) => invoke('storage:recover', store, action),
    reveal: store => invoke('storage:reveal', store),
    onHealthChanged: subscribe('storage:health-changed'),
  },
  roadmap: {
    read: projectDir => invoke('roadmap:read', projectDir),
    publishAttention: observation =>
      invoke('roadmap:publish-attention', observation),
    assignSession: (sessionId, durableSessionId, itemId) =>
      invoke('roadmap:assign-session', sessionId, durableSessionId, itemId),
    onSessionAssigned: subscribe('roadmap:session-assigned'),
    sessionEvidence: cwd => invoke('roadmap:session-evidence', cwd),
    activity: projectDir => invoke('roadmap:activity', projectDir),
    writeState: request => invoke('roadmap:write-state', request),
    undoState: token => invoke('roadmap:undo-state', token),
    watch: projectDir => invoke('roadmap:watch', projectDir),
    unwatch: projectDir => invoke('roadmap:unwatch', projectDir),
    onFileChanged: subscribe('roadmap:file-changed'),
  },
  // ENG-029 C4: the agent-to-agent bus. The renderer is always the operator.
  bus: {
    send: request => invoke('bus:send', request),
    list: projectId => invoke('bus:list', projectId),
    thread: (projectId, a, b) => invoke('bus:thread', projectId, a, b),
    onMessage: subscribe('bus:message'),
  },
  settings: {
    get: () => invoke('settings:get'),
    getSafetyControls: () => invoke('settings:get-safety-controls'),
    setAppearance: appearance => invoke('settings:set-appearance', appearance),
    updatePresentation: update =>
      invoke('settings:update-presentation', update),
    setAttentionNotifications: enabled =>
      invoke('settings:set-attention-notifications', enabled),
    setDockBadge: enabled => invoke('settings:set-dock-badge', enabled),
    setUsageAlerts: enabled => invoke('settings:set-usage-alerts', enabled),
    setUsageAlertLead: minutes =>
      invoke('settings:set-usage-alert-lead', minutes),
    setHostedContextLabels: enabled =>
      invoke('settings:set-hosted-context-labels', enabled),
    setHostedConversationSummaries: enabled =>
      invoke('settings:set-hosted-conversation-summaries', enabled),
    setGoalVisualsEnabled: enabled =>
      invoke('settings:set-goal-visuals', enabled),
    setKeyboardShortcuts: overrides =>
      invoke('settings:set-keyboard-shortcuts', overrides),
    setKeepAwake: policy => invoke('settings:set-keep-awake', policy),
    setReentryRecap: enabled => invoke('settings:set-reentry-recap', enabled),
    setClaudePlanWindows: enabled =>
      invoke('settings:set-claude-plan-windows', enabled),
    setCodexPlanWindows: enabled =>
      invoke('settings:set-codex-plan-windows', enabled),
    setGooglePlanWindows: enabled =>
      invoke('settings:set-google-plan-windows', enabled),
    setSafetyControl: (control, enabled) =>
      invoke('settings:set-safety-control', control, enabled),
    setOperatorAutoPublish: enabled =>
      invoke('settings:set-operator-auto-publish', enabled),
    recordOperatorProfileState: state =>
      invoke('settings:record-operator-profile-state', state),
    recordAgentSourceUse: (projectDir, source, usedAt) =>
      invoke('settings:record-agent-source-use', projectDir, source, usedAt),
    setAgentPermissionMode: (projectDir, source, permissionMode) =>
      invoke(
        'settings:set-agent-permission-mode',
        projectDir,
        source,
        permissionMode
      ),
    recordLaunchConfigurationSuccess: (projectDir, target) =>
      invoke(
        'settings:record-launch-configuration-success',
        projectDir,
        target
      ),
    saveNamedLaunchConfiguration: (configuration, name) =>
      invoke('settings:save-named-launch-configuration', configuration, name),
    renameLaunchConfiguration: (id, name) =>
      invoke('settings:rename-launch-configuration', id, name),
    deleteLaunchConfiguration: id =>
      invoke('settings:delete-launch-configuration', id),
    setLaunchConfigurationPinned: (projectDir, id, pinned) =>
      invoke(
        'settings:set-launch-configuration-pinned',
        projectDir,
        id,
        pinned
      ),
    onChanged: subscribe('settings:changed'),
  },
  app: {
    bootstrapAppearance,
    hostPower: () => invoke('app:host-power'),
    devicePower: () => invoke('app:device-power'),
    onDevicePowerChanged: subscribe('app:device-power-changed'),
    onHostPowerChanged: subscribe('app:host-power-changed'),
    getBuildInfo: () => invoke('app:get-build-info'),
    getDiagnosticsReport: signedIn =>
      invoke('app:get-diagnostics-report', signedIn),
    saveDiagnosticsReport: signedIn =>
      invoke('app:save-diagnostics-report', signedIn),
    reportRenderError: report =>
      invoke('app:report-render-error', report)
        .then(() => undefined)
        .catch(() => undefined),
    reportBridgeFailure: report =>
      invoke('app:bridge-failed', report)
        .then(() => undefined)
        .catch(() => undefined),
    accentColor: () => invoke('app:accent-color'),
    appearance: () => invoke('app:appearance'),
    onAppearanceChanged: subscribe('app:appearance-changed'),
    ...(productUpdates ? { updates: productUpdates } : {}),
    setWorkspaceCheckpointOwner: ownsWorkspaceState =>
      invoke('app:set-workspace-checkpoint-owner', ownsWorkspaceState),
    completeCheckpoint: (requestId, ok) =>
      invoke('app:complete-checkpoint', requestId, ok),
    onCheckpointRequest: subscribe('app:checkpoint-request'),
    shutdownStatus: () => invoke('app:shutdown-status'),
    onShutdownStatus: subscribe('app:shutdown-status'),
    cancelShutdown: () => invoke('app:cancel-shutdown'),
    onHeldStateRequest: subscribe('app:held-state-request'),
    completeHeldState: (requestId, held) =>
      invoke('app:complete-held-state', requestId, held),
    takeHeldState: () => sendSync('app:take-held-state'),
    installedBuild: () => invoke('app:installed-build'),
    onUpdateReady: subscribe('app:update-ready'),
    noticeDismissals: () => invoke('app:notice-dismissals'),
    dismissNotice: (id, version) => invoke('app:dismiss-notice', id, version),
    onNoticeDismissalsChanged: subscribe('app:notice-dismissals-changed'),
    previousVersion: () => invoke('app:previous-version'),
    moveToApplicationsOffer: () => invoke('app:move-to-applications-offer'),
    moveToApplications: () => invoke('app:move-to-applications'),
  },
  auth: {
    startGoogle: config => invoke('auth:start-google', config),
    // `linkIdentity` needs a live session; the renderer is where one exists.
    linkGithub: config => invoke('auth:link-github', config),
    onComplete: subscribe('auth:complete'),
    onError: subscribe('auth:error'),
    // An identity-link verdict, closed-vocabulary and already vetted by main.
    // Successes ride this channel too — "already linked" is not an error.
    onLinkOutcome: subscribe('auth:link-outcome'),
    ...(process.env.EXAWATT_TEST === '1'
      ? {
          installTestSession: (
            config: DesktopBridgeArgs<'auth:install-test-session'>[0],
            tokens: DesktopBridgeArgs<'auth:install-test-session'>[1]
          ) => invoke('auth:install-test-session', config, tokens),
        }
      : {}),
  },
  dialog: {
    openDirectory: title => invoke('dialog:openDirectory', title),
    pathExists: path => invoke('dialog:pathExists', path),
  },
  projects: {
    resolve: path => invoke('projects:resolve', path),
    scanDirectory: path => invoke('projects:scan-directory', path),
    suggestions: request => invoke('projects:suggestions', request),
  },
  menu: {
    onCommand: subscribe('menu:command'),
    syncAccelerators: map => invoke('menu:sync-accelerators', map),
    syncAvailability: map => invoke('menu:sync-availability', map),
  },
  feedback: {
    setAuthenticated: authenticated =>
      invoke('feedback:set-authenticated', authenticated),
    captureScreenshot: () => invoke('feedback:capture-screenshot'),
    recordDelivery: record => invoke('feedback:record-delivery', record),
    ...(process.env.EXAWATT_TEST === '1' ? { testMode: true } : {}),
  },
  shortcuts: {
    systemHotkeys: () => invoke('shortcuts:system-hotkeys'),
  },
  // ENG-030 OS1.5b: the renderer end of the main-process analytics bridge.
  // Drain returns main's queued typed events; the renderer feeds them through
  // the allowlisted captureAnalyticsEvent path (which no-ops when analytics
  // are off, so an opted-out renderer drains and drops).
  analytics: {
    drainMainProcessEvents: () => invoke('analytics:drain-main-events'),
    onMainProcessEvents: subscribe('analytics:main-process-events'),
    // BUG-171: the opt-out and the installation id are main's, so a launch
    // on a fallback port reads the same answer as every other launch.
    identity: request => invoke('analytics:identity', request),
    setOptOut: optedOut => invoke('analytics:set-opt-out', optedOut),
    // ENG-047 F6: a team account signed in; the device stays internal.
    markInternal: () => invoke('analytics:mark-internal'),
  },
} satisfies DesktopBridge;

contextBridge.exposeInMainWorld('electron', bridge);
