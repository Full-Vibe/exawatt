import type {
  AgentNameEnsureResult,
  AgentNameRecord,
  AgentNameRequest,
  AgentRenameResult,
} from '../agents/agent-name';
import type {
  AgentHarness,
  AgentPermissionMode,
  AgentSourceAction,
  AgentSourceActionResult,
  AgentSourceAdapterId,
  AgentSourceFact,
  AgentSourceRegistrySnapshot,
  PtyHarness,
} from '../agent-sources';
import type {
  ConsumptionUpdatedEvent,
  LiveConsumptionSnapshot,
  LiveConsumptionSnapshotRequest,
  PlanResetOutcome,
} from '../consumption/live-snapshot';
import type { PlanAccountSourceId } from '../consumption/types';
import type { FeedbackDeliveryRecord } from '../feedback/delivery-record';
import type { AgentLaunchConfigurationInput } from '../launch-configurations';
import type { OperatorStatsPublicationPlan } from '../operator-stats/publication';
import type { OperatorStatsSyncEvent } from '../operator-stats/sync-state';
import type { KeyboardShortcutOverridesV1 } from '../shortcuts/keyboard-overrides';
import type {
  PermissionEnsureRequest,
  PermissionEnsureResult,
  PermissionId,
  PermissionPrimerRequest,
  PermissionsSnapshot,
} from '../permissions';
import type { SafetyControlId, SafetyControlsRead } from '../safety-controls';
import type { ConnectedSourceView } from '../sources/connected-source';
import type {
  AppearanceBootstrapSnapshot,
  CheckpointRequest,
  CommandEnginePhase,
  DiagnosticsReport,
  DirectoryPickOutcome,
  ElectronAuthError,
  ElectronAuthLinkConfig,
  ElectronAuthSessionTokens,
  ElectronAuthStartConfig,
  ExawattBuildInfo,
  HostPowerSnapshot,
  DeviceKeepAwakePolicy,
  DevicePowerStatus,
  OperatorStatsPlanRequest,
  OsAppearanceSnapshot,
  ProductUpdateRestartOutcome,
  ProductUpdateStatus,
  ProjectResolveResult,
  ProjectScanResult,
  ProjectSuggestionsRequest,
  ProjectSuggestionsResult,
  RenderErrorReport,
  SavedDiagnosticsReport,
  HeldOperatorState,
  HeldStateRequest,
  MoveToApplicationsOffer,
  MoveToApplicationsOutcome,
  NoticeDismissals,
  PreviousVersion,
  ShutdownStatus,
  UpdateReadyNotice,
  StorageHealth,
  StorageRecoveryAction,
  StorageStoreId,
  WorkspaceRecoveryState,
} from './app';
import type {
  AddConnectedSourceInput,
  AgentMappingInput,
  AuthorityRequestResult,
  ConnectSourceResult,
  ConnectedSourceAddResult,
  ConnectedSourceChange,
  ConnectedSourceStatusView,
  ConversationRequest,
  ConversationResult,
  ConversationUpdate,
  MapAgentsResult,
  RemoteAgentView,
  SendToAgentOptions,
  SendToAgentResult,
  SourceCommandAuthorityView,
  SshAliasCandidates,
} from './connected-sources';
import type {
  AgentModelCatalog,
  ClipboardReadResult,
  ClosedSessionEntry,
  GoalVisual,
  GoalVisualRef,
  HarnessResumeCandidate,
  PtyAttention,
  PtyCreateOptions,
  PtyCreateResult,
  PtyDataEvent,
  PtyExitEvent,
  PtyIdentityEvent,
  PtyPaintReport,
  PtyReentryRecap,
  PtySessionInfo,
  PtySessionRecord,
  ReconciledResumeIdentity,
  RecentConversation,
  ResumeIdentityHint,
  RetainedHistoryMeta,
  RetainedTranscript,
  SessionCloneContext,
  SessionDelegation,
  SessionModelChange,
  SessionPauseBatchResult,
  WorktreeResult,
} from './pty';
import type {
  BusLedgerRead,
  BusSendRequest,
  BusSendResult,
  MessageRecord,
} from '../bus/types';
import type {
  RoadmapProjectActivity,
  RoadmapReadResult,
  RoadmapAttentionObservation,
  RoadmapSessionEvidence,
  RoadmapUndoResult,
  RoadmapWriteRequest,
  RoadmapWriteResult,
} from './roadmap';
import type {
  AnalyticsIdentityRead,
  AnalyticsIdentityRequest,
  AppearancePreferencesV1,
  PresentationUpdate,
  ExawattSettings,
  SettingsRead,
  OperatorProfileStateUpdate,
} from './settings';
import type { BridgeFailureReport, BridgeUnansweredReport } from './timeout';

/**
 * The desktop bridge's channel table: every channel's name and what crosses
 * it. Electron main registers a handler per request channel, preload invokes
 * them and relays the pushes, and the renderer's `window.electron` is built
 * from the same table (`api.ts`). A channel name exists here once.
 *
 * `args` is what preload hands `ipcRenderer.invoke` after its own defaults;
 * `result` is what main's handler resolves to. Both are checked below to be
 * free of functions: IPC carries structured-clonable values only, so a
 * callback declared here would be dropped on the way over while every test
 * double honoured it.
 */

interface Call<Args extends readonly unknown[], Result> {
  args: Args;
  result: Result;
}

/** Which registry to read: every source, or those that can launch. */
export type AgentSourceScope = 'all' | 'launch';

/** Renderer → main requests (`ipcRenderer.invoke` → `handleTrusted`). */
interface RequestTable {
  'agent-sources:list': Call<
    [scope: AgentSourceScope, refresh: boolean],
    AgentSourceRegistrySnapshot
  >;
  'agent-sources:remembered': Call<
    [scope: AgentSourceScope],
    AgentSourceRegistrySnapshot | null
  >;
  'agent-sources:act': Call<
    [adapterId: AgentSourceAdapterId, action: AgentSourceAction],
    AgentSourceActionResult
  >;

  /** Main's queued analytics facts, drained atomically. Re-validated in the
   *  renderer before any reaches the emission path. */
  'analytics:drain-main-events': Call<[], unknown[]>;
  /** BUG-171: the device's analytics identity, held by main. */
  'analytics:identity': Call<
    [request: AnalyticsIdentityRequest],
    AnalyticsIdentityRead
  >;
  'analytics:set-opt-out': Call<[optedOut: boolean], AnalyticsIdentityRead>;
  /** ENG-047 F6: a team account signed in here; the device is internal. */
  'analytics:mark-internal': Call<[], AnalyticsIdentityRead>;

  'app:command-engine': Call<[], CommandEnginePhase>;
  'app:device-power': Call<[], DevicePowerStatus>;
  'settings:set-keep-awake': Call<
    [policy: DeviceKeepAwakePolicy],
    ExawattSettings
  >;
  'app:host-power': Call<[], HostPowerSnapshot>;
  'app:get-build-info': Call<[], ExawattBuildInfo>;
  /** `signedIn` is renderer-supplied because the session lives there. */
  'app:get-diagnostics-report': Call<[signedIn: boolean], DiagnosticsReport>;
  'app:save-diagnostics-report': Call<
    [signedIn: boolean],
    SavedDiagnosticsReport
  >;
  'app:report-render-error': Call<[report: RenderErrorReport], void>;
  /** Preload reports an unanswered call without waiting on main. */
  'app:bridge-unanswered': Call<[report: BridgeUnansweredReport], void>;
  /** A bridge call main refused or threw on, as `callBridge` saw it. */
  'app:bridge-failed': Call<[report: BridgeFailureReport], void>;
  'app:accent-color': Call<[], string | null>;
  'app:appearance': Call<[], OsAppearanceSnapshot>;
  'app:get-update-status': Call<[], ProductUpdateStatus>;
  'app:check-for-updates': Call<[], ProductUpdateStatus>;
  'app:restart-update': Call<[version: string], ProductUpdateRestartOutcome>;
  'app:set-workspace-checkpoint-owner': Call<
    [ownsWorkspaceState: boolean],
    void
  >;
  'app:complete-checkpoint': Call<[requestId: string, ok: boolean], void>;
  /** Any window answers with what its holders captured, or null. */
  'app:complete-held-state': Call<
    [requestId: string, held: HeldOperatorState | null],
    void
  >;
  /** Cancels a shutdown while nothing has stopped; false once too late. */
  'app:cancel-shutdown': Call<[], boolean>;
  'app:shutdown-status': Call<[], ShutdownStatus>;
  /** The newer build installed under this one, if any (dogfood delivery). */
  'app:installed-build': Call<[], UpdateReadyNotice | null>;
  'app:notice-dismissals': Call<[], NoticeDismissals>;
  'app:dismiss-notice': Call<[id: string, version: string], NoticeDismissals>;
  /** What the run record knew of the version that ran before this launch. */
  'app:previous-version': Call<[], PreviousVersion>;
  /** BUG-305: whether to offer moving this copy into Applications. */
  'app:move-to-applications-offer': Call<[], MoveToApplicationsOffer | null>;
  'app:move-to-applications': Call<[], MoveToApplicationsOutcome>;

  'auth:start-google': Call<[config: ElectronAuthStartConfig], void>;
  'auth:link-github': Call<[config: ElectronAuthLinkConfig], void>;
  'auth:install-test-session': Call<
    [
      config: Pick<ElectronAuthStartConfig, 'supabaseUrl' | 'supabaseAnonKey'>,
      tokens: ElectronAuthSessionTokens,
    ],
    void
  >;

  'connected-sources:list': Call<[], ConnectedSourceView[]>;
  'connected-sources:ssh-aliases': Call<[], SshAliasCandidates>;
  'connected-sources:add': Call<
    [input: AddConnectedSourceInput],
    ConnectedSourceAddResult
  >;
  'connected-sources:rename': Call<
    [id: string, displayName: string],
    { ok: boolean }
  >;
  'connected-sources:connect': Call<[id: string], ConnectSourceResult>;
  'connected-sources:status': Call<[], ConnectedSourceStatusView[]>;
  'connected-sources:agents': Call<[], RemoteAgentView[]>;
  'connected-sources:map-agents': Call<
    [id: string, mappings: AgentMappingInput[]],
    MapAgentsResult
  >;
  'connected-sources:disconnect': Call<[id: string], { ok: boolean }>;
  'connected-sources:detach': Call<[id: string], { ok: boolean }>;
  'connected-sources:command-authority': Call<[], SourceCommandAuthorityView[]>;
  'connected-sources:request-command-authority': Call<
    [id: string],
    AuthorityRequestResult
  >;
  'connected-sources:approve-command-authority': Call<
    [id: string],
    AuthorityRequestResult
  >;
  'connected-sources:relinquish-command-authority': Call<
    [id: string],
    AuthorityRequestResult
  >;
  'connected-sources:conversation': Call<
    [agentId: string, request?: ConversationRequest],
    ConversationResult
  >;
  /** No session-key parameter, by design: the address follows from the
   *  Agent, so no caller can aim a message at another context. */
  'connected-sources:send': Call<
    [agentId: string, text: string, options?: SendToAgentOptions],
    SendToAgentResult
  >;

  'consumption:snapshot': Call<
    [request?: LiveConsumptionSnapshotRequest],
    LiveConsumptionSnapshot
  >;
  'consumption:rescan': Call<[], void>;
  'consumption:cancel-scan': Call<[], void>;

  'dialog:openDirectory': Call<[title?: string], DirectoryPickOutcome>;
  'dialog:pathExists': Call<[path: string], boolean>;

  'feedback:set-authenticated': Call<[authenticated: boolean], void>;
  /** A bounded JPEG data URL. */
  'feedback:capture-screenshot': Call<[], string>;
  /** One send that did not simply end `sent`, for the diagnostics log. */
  'feedback:record-delivery': Call<[record: FeedbackDeliveryRecord], void>;

  'menu:sync-accelerators': Call<[map: Record<string, string>], void>;
  'menu:sync-availability': Call<[map: Record<string, boolean>], void>;

  'operator-stats:plan': Call<
    [request: OperatorStatsPlanRequest],
    OperatorStatsPublicationPlan
  >;
  'operator-stats:account-failed': Call<
    [step: 'session' | 'identity' | 'link', timedOut: boolean],
    void
  >;
  'operator-stats:record': Call<
    [event: OperatorStatsSyncEvent],
    ExawattSettings
  >;

  'projects:resolve': Call<[path: string], ProjectResolveResult>;
  'projects:scan-directory': Call<[path: string], ProjectScanResult>;
  'projects:suggestions': Call<
    [request?: ProjectSuggestionsRequest],
    ProjectSuggestionsResult
  >;

  /** Ensure-running (BUG-305): the Session's live process, the start already
   *  under way, or a new start. Asking again is answered, never refused. */
  'pty:create': Call<[options: PtyCreateOptions], PtyCreateResult>;
  'pty:pause-sessions': Call<
    [durableSessionIds: string[], confirmed?: boolean],
    SessionPauseBatchResult
  >;
  'pty:change-model': Call<
    [id: string, choice: SessionModelChange],
    PtyCreateResult
  >;
  'pty:list-agent-models': Call<
    [harness: AgentHarness, cwd: string, refresh: boolean],
    AgentModelCatalog
  >;
  'pty:write': Call<[id: string, data: string, operatorEngaged: boolean], void>;
  'pty:engage': Call<[id: string], void>;
  'pty:resize': Call<[id: string, cols: number, rows: number], void>;
  'pty:report-paint': Call<[report: PtyPaintReport], void>;
  'pty:kill': Call<[id: string], void>;
  'pty:close-session': Call<
    [
      durableSessionId: string,
      discard: boolean | { discardExitedPtyId: string },
    ],
    boolean
  >;
  'pty:archive-session': Call<
    [entry: Omit<ClosedSessionEntry, 'closedAt'>],
    ClosedSessionEntry
  >;
  'pty:closed-sessions': Call<[], ClosedSessionEntry[]>;
  'pty:reopen-session': Call<
    [durableSessionId: string],
    ClosedSessionEntry | null
  >;
  'pty:rename': Call<[id: string, title: string], void>;
  'pty:agent-names': Call<[], AgentNameRecord[]>;
  'pty:ensure-agent-names': Call<
    [requests: AgentNameRequest[]],
    AgentNameEnsureResult
  >;
  'pty:rename-agent': Call<
    [durableSessionId: string, name: string],
    AgentRenameResult
  >;
  'pty:focus': Call<[id: string | null], void>;
  'pty:mark-unread': Call<[id: string], void>;
  'pty:set-context-auth': Call<[accessToken: string | null], void>;
  'pty:correct-context': Call<
    [durableSessionId: string, label: string],
    string | null
  >;
  'pty:restore-context': Call<
    [durableSessionId: string, subtitle: string],
    string | null
  >;
  'pty:restore-goal-visual': Call<
    [durableSessionId: string, visual: GoalVisualRef],
    GoalVisual | null
  >;
  'pty:list': Call<[], PtySessionInfo[]>;
  'pty:buffer': Call<[id: string], string>;
  'pty:buffer-snapshot': Call<[id: string], { text: string; cursor: number }>;
  'pty:buffer-since': Call<
    [id: string, cursor: number],
    { text: string; cursor: number; truncated: boolean }
  >;
  'pty:retained-history-meta': Call<
    [durableSessionId: string],
    RetainedHistoryMeta
  >;
  'pty:clone-context': Call<[durableSessionId: string], SessionCloneContext>;
  'pty:retained-transcript': Call<
    [durableSessionId: string, maxLines?: number],
    RetainedTranscript
  >;
  'pty:clipboard-read': Call<[], ClipboardReadResult>;
  'pty:copy-text': Call<[text: string], void>;
  'pty:open-external': Call<[url: string], void>;
  'pty:open-path': Call<
    [filePath: string, cwd: string, options?: { contain?: boolean }],
    void
  >;
  'pty:worktree': Call<[repoDir: string, branch: string], WorktreeResult>;
  'pty:list-resume-candidates': Call<
    [harness: PtyHarness, cwd: string],
    HarnessResumeCandidate[]
  >;
  'pty:reconcile-resume-identities': Call<
    [hints: ResumeIdentityHint[]],
    ReconciledResumeIdentity[]
  >;
  'pty:list-recent-conversations': Call<[cwd: string], RecentConversation[]>;
  'pty:enrich-recent-conversations': Call<
    [cwd: string, accessToken: string],
    RecentConversation[]
  >;

  /** ENG-045. Status is read without prompting; only an `ensure` the user
   *  primed raises a system prompt. */
  'permissions:snapshot': Call<[], PermissionsSnapshot>;
  /** Re-reads every grant now (app focus, a primer or System Settings open). */
  'permissions:refresh': Call<[], PermissionsSnapshot>;
  'permissions:ensure': Call<
    [id: PermissionId, request: PermissionEnsureRequest],
    PermissionEnsureResult
  >;
  /** Opens the grant's own System Settings pane, or System Settings. */
  'permissions:open-settings': Call<[id: PermissionId], void>;

  /** ENG-029 C4: the operator's send, one Project's ledger, and the thread
   *  between two addresses (a Session id or `operator`). */
  'bus:send': Call<[request: BusSendRequest], BusSendResult>;
  'bus:list': Call<[projectId: string], BusLedgerRead>;
  'bus:thread': Call<[projectId: string, a: string, b: string], BusLedgerRead>;

  'roadmap:publish-attention': Call<
    [observation: RoadmapAttentionObservation],
    boolean
  >;
  'roadmap:assign-session': Call<
    [sessionId: string, durableSessionId: string, itemId: string],
    PtySessionRecord | null
  >;
  'roadmap:read': Call<[projectDir: string], RoadmapReadResult>;
  'roadmap:session-evidence': Call<[cwd: string], RoadmapSessionEvidence>;
  'roadmap:activity': Call<[projectDir: string], RoadmapProjectActivity>;
  'roadmap:write-state': Call<
    [request: RoadmapWriteRequest],
    RoadmapWriteResult
  >;
  'roadmap:undo-state': Call<[token: string], RoadmapUndoResult>;
  'roadmap:watch': Call<[projectDir: string], void>;
  'roadmap:unwatch': Call<[projectDir: string], void>;

  'settings:get': Call<[], SettingsRead>;
  'settings:get-safety-controls': Call<[], SafetyControlsRead>;
  'settings:update-presentation': Call<
    [update: PresentationUpdate],
    ExawattSettings
  >;
  'settings:set-appearance': Call<
    [appearance: AppearancePreferencesV1],
    ExawattSettings
  >;
  'settings:set-attention-notifications': Call<
    [enabled: boolean],
    ExawattSettings
  >;
  'settings:set-dock-badge': Call<[enabled: boolean], ExawattSettings>;
  'settings:set-usage-alerts': Call<[enabled: boolean], ExawattSettings>;
  'consumption:use-reset': Call<
    [source: PlanAccountSourceId],
    PlanResetOutcome
  >;
  'settings:set-usage-alert-lead': Call<
    [minutes: number | null],
    ExawattSettings
  >;
  'settings:set-hosted-context-labels': Call<
    [enabled: boolean],
    ExawattSettings
  >;
  'settings:set-hosted-conversation-summaries': Call<
    [enabled: boolean],
    ExawattSettings
  >;
  'settings:set-goal-visuals': Call<[enabled: boolean], ExawattSettings>;
  'settings:set-keyboard-shortcuts': Call<
    [overrides: KeyboardShortcutOverridesV1],
    ExawattSettings
  >;
  'settings:set-reentry-recap': Call<[enabled: boolean], ExawattSettings>;
  'settings:set-claude-plan-windows': Call<[enabled: boolean], ExawattSettings>;
  'settings:set-codex-plan-windows': Call<[enabled: boolean], ExawattSettings>;
  'settings:set-google-plan-windows': Call<[enabled: boolean], ExawattSettings>;
  'settings:set-safety-control': Call<
    [control: SafetyControlId, enabled: boolean],
    ExawattSettings
  >;
  'settings:set-operator-auto-publish': Call<
    [enabled: boolean],
    ExawattSettings
  >;
  'settings:record-operator-profile-state': Call<
    [state: OperatorProfileStateUpdate],
    ExawattSettings
  >;
  'settings:record-agent-source-use': Call<
    [projectDir: string, source: string, usedAt: number],
    ExawattSettings
  >;
  'settings:set-agent-permission-mode': Call<
    [projectDir: string, source: string, permissionMode: AgentPermissionMode],
    ExawattSettings
  >;
  'settings:record-launch-configuration-success': Call<
    [
      projectDir: string,
      target: AgentLaunchConfigurationInput | { kind: 'shell' },
    ],
    ExawattSettings
  >;
  'settings:save-named-launch-configuration': Call<
    [configuration: AgentLaunchConfigurationInput, name: string],
    ExawattSettings
  >;
  'settings:rename-launch-configuration': Call<
    [id: string, name: string],
    ExawattSettings
  >;
  'settings:delete-launch-configuration': Call<[id: string], ExawattSettings>;
  'settings:set-launch-configuration-pinned': Call<
    [projectDir: string, id: string, pinned: boolean],
    ExawattSettings
  >;

  /** The machine's parsed symbolic-hotkeys plist as JSON (D19 amendment):
   *  `{}` is verified untouched preferences, null could not read. */
  'shortcuts:system-hotkeys': Call<[], unknown>;

  /** Workspace layout persistence; the renderer owns the shape. */
  'workspace:load': Call<[], unknown>;
  'workspace:save': Call<[state: unknown], void>;
  'workspace:recovery': Call<[], WorkspaceRecoveryState>;
  'storage:health': Call<[], StorageHealth>;
  'storage:recover': Call<
    [store: StorageStoreId, action: StorageRecoveryAction],
    StorageHealth
  >;
  'storage:reveal': Call<[store: StorageStoreId], void>;
}

/**
 * Synchronous renderer → main reads (`ipcRenderer.sendSync`). Two exist:
 * preload runs before the document's first-paint script and Electron's
 * durable appearance has to win before any pixel is chosen (undefined when
 * main refuses the sender mid-navigation); and held state has to be back in
 * place before any surface reads it at mount (null when refused).
 */
interface SyncRequestTable {
  'app:appearance-bootstrap': Call<[], AppearanceBootstrapSnapshot | undefined>;
  /** The held state the previous run saved for this launch, once (BUG-260).
   *  Synchronous so a holder restores before any surface reads it. */
  'app:take-held-state': Call<[], HeldOperatorState | null>;
}

/** Main → renderer pushes (`webContents.send` → a preload subscription). */
interface PushTable {
  'agent-sources:delegation': {
    adapterId: AgentSourceAdapterId;
    fact: AgentSourceFact | null;
  };
  /** A payload-free nudge that main queued analytics; drain on receipt. */
  'analytics:main-process-events': null;
  'app:appearance-changed': OsAppearanceSnapshot;
  'app:checkpoint-request': CheckpointRequest;
  'app:held-state-request': HeldStateRequest;
  'app:notice-dismissals-changed': NoticeDismissals;
  'app:command-engine-changed': CommandEnginePhase;
  'app:device-power-changed': DevicePowerStatus;
  'app:host-power-changed': HostPowerSnapshot;
  'app:shutdown-status': ShutdownStatus;
  'app:update-ready': UpdateReadyNotice;
  'app:update-status': ProductUpdateStatus;
  'auth:complete': void;
  'auth:error': ElectronAuthError;
  /** One token from `AUTH_LINK_OUTCOMES`, successes included, vetted by main. */
  'auth:link-outcome': string;
  'connected-sources:changed': ConnectedSourceChange;
  'connected-sources:conversation-updated': ConversationUpdate;
  'consumption:updated': ConsumptionUpdatedEvent;
  /** An application-menu command name (ENG-016 D8). */
  'menu:command': string;
  'permissions:changed': PermissionsSnapshot;
  /** A moment of need arose while no window had the user's attention; show
   *  the first-party primer now rather than let the system prompt appear. */
  'permissions:primer-requested': PermissionPrimerRequest;
  'pty:activity': { id: string; working: boolean };
  'pty:attention': {
    id: string;
    durableSessionId?: string;
    runtimeEnded?: boolean;
    attention: PtyAttention | null;
  };
  /** Main-owned ledger cardinality after archive, reopen, or reap. */
  'pty:closed-sessions-changed': number;
  /** Every Agent name after a launch deals one or the operator renames. */
  'pty:agent-names-changed': AgentNameRecord[];
  'pty:context': { durableSessionId: string; summary: string };
  'pty:data': PtyDataEvent;
  /** Null means the Session has nothing live to report. */
  'pty:delegation': { id: string; delegation: SessionDelegation | null };
  'pty:engaged': { id: string };
  'pty:exit': PtyExitEvent;
  'pty:goal-visual': { durableSessionId: string; visual: GoalVisual };
  'pty:identity': PtyIdentityEvent;
  'pty:notification-click': { id: string };
  'pty:recap': PtyReentryRecap;
  /** Main started a Session's process, whoever asked (BUG-305): every window
   *  adopts it, so none depends on the list it read at mount. */
  'pty:start': PtySessionRecord;
  /** A message was logged or its delivery moved; upsert by `id`. */
  'bus:message': MessageRecord;
  'roadmap:session-assigned': PtySessionRecord;
  'roadmap:file-changed': { projectDir: string };
  /** The settings now in force, or `unreadable`; never a stand-in. */
  'settings:changed': SettingsRead;
  'storage:health-changed': StorageHealth;
  /** The saved layout, relayed to every other window. */
  'workspace:changed': unknown;
}

/* ---- The structured-clone check ------------------------------------------ */

/** True when a value of this type could hold a function anywhere inside. */
type HoldsFunction<T> = T extends (...args: never[]) => unknown
  ? true
  : T extends readonly (infer Element)[]
    ? HoldsFunction<Element>
    : T extends object
      ? { [K in keyof T]-?: HoldsFunction<T[K]> }[keyof T] extends false
        ? false
        : true
      : false;

type CallsCrossTheBridge<Table> = {
  [C in keyof Table]: Table[C] extends Call<infer Args, infer Result>
    ? HoldsFunction<Args> extends false
      ? HoldsFunction<Result> extends false
        ? Table[C]
        : never
      : never
    : never;
};

type PushesCrossTheBridge<Table> = {
  [C in keyof Table]: HoldsFunction<Table[C]> extends false ? Table[C] : never;
};

/** Refuses, at compile time, a channel whose values could not be cloned. */
type CheckedCalls<Table extends CallsCrossTheBridge<Table>> = Table;
type CheckedPushes<Table extends PushesCrossTheBridge<Table>> = Table;

type DesktopBridgeRequests = CheckedCalls<RequestTable>;
export type DesktopBridgeSyncRequests = CheckedCalls<SyncRequestTable>;
type DesktopBridgePushes = CheckedPushes<PushTable>;

export type DesktopBridgeRequestChannel = keyof DesktopBridgeRequests;
export type DesktopBridgeSyncChannel = keyof DesktopBridgeSyncRequests;
export type DesktopBridgePushChannel = keyof DesktopBridgePushes;

export type DesktopBridgeArgs<C extends DesktopBridgeRequestChannel> =
  DesktopBridgeRequests[C]['args'];
export type DesktopBridgeResult<C extends DesktopBridgeRequestChannel> =
  DesktopBridgeRequests[C]['result'];
export type DesktopBridgePush<C extends DesktopBridgePushChannel> =
  DesktopBridgePushes[C];

/** A `window.electron` method that is exactly one request channel. */
export type BridgeInvoke<C extends DesktopBridgeRequestChannel> = (
  ...args: DesktopBridgeArgs<C>
) => Promise<DesktopBridgeResult<C>>;

/** A `window.electron` subscription to one push channel. The handler runs
 *  in the renderer; the returned disposer removes only that handler. */
export type BridgeSubscribe<C extends DesktopBridgePushChannel> = (
  handler: (payload: DesktopBridgePush<C>) => void
) => () => void;

export type { HoldsFunction };
