'use client';

import { observeSettings } from '@/lib/settings/settings-read';

/**
 * Agent Terminal Workspace (ENG-002) — orchestration surface.
 *
 * W0.2 model: ONE window; projects are directory-keyed groups inside it
 * (⌘⌥1..9 switches project, ⌘⇧[/] rotates the global tab ring across projects,
 * ⌘T opens an Agent draft, and ⌘⇧T reopens a closed Session). Layout persists
 * across app restarts and
 * ended tabs restore without spawning and resume only an exact provider ID.
 * State/verbs live in use-workspace-state; this file is composition only.
 *
 * This terminal regime is FIRST-CLASS: an AI-native tmux++ developed in
 * parallel with the ENG-004 spatial regime — independent skins over the
 * same session system (see docs/product/operator-workflow.md).
 */
import { sessionTabSource } from './harnesses';
import { callBridge } from '@/lib/bridge';
import { WorkspacePaneBoundary, PaneRetry } from './workspace-pane-boundary';
import { WorkspaceStorageRecovery } from './workspace-storage-recovery';
import { WorkspaceLoading, workspaceStageSurface } from './workspace-stage';
import { sessionDelegationBusy } from './session-status';
import { LiveSessionModelControl } from './live-session-model-control';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { TerminalPane } from './terminal-pane';
import { LAYOUT_CLASS, type PaneLayout } from './pane-layout';
import {
  resolveComposerSlot,
  resolveStageLayout,
  tabIsPinnable,
} from './split-layout';
import {
  acceptTerminalSettings,
  loadTerminalFont,
  loadedTerminalFont,
  resolveTerminalFont,
  terminalFontsEqual,
} from './terminal-font';
import type { EffectiveTerminalFont } from './terminal-font';
import { TabStrip } from './tab-strip';
import { AgentComposer } from './launch-controls';
import { Button } from '@/components/ui/button';
import { OperationReceipt } from '@/components/ui/operation-receipt';
import { NoticeLaneItem } from '@/components/ui/notice-lane';
import { useProjectPauseInteraction } from './use-project-pause-interaction';
import {
  CloseConfirm,
  CloseProjectConfirm,
  PauseProjectConfirm,
} from './close-confirm';
import { navHistory, type NavLocation } from '@/components/nav/nav-history';
import { operatorPosition } from '@/components/nav/operator-position';
import { ProjectOpener, useProjectOpenerState } from './project-opener';
import { requestDirectory } from '@/lib/native-dialog/native-dialog';
import { StartScreen } from './start-screen/start-screen';
import type { SuggestionOpen } from './start-screen/your-projects';
import { suggestionOpenedContext } from './start-screen/project-suggestions';
import { ExposeOverlay, type TeamSelection } from './expose-overlay';
import { teamViewProjects } from './team-order';
import { useTeamOrderPreference } from './team-order-preference';
import { useLiveConsumptionByTab } from '@/components/consumption/use-live-consumption-by-tab';
import { ReentryRecapLine } from './reentry-recap';
import {
  isRemoteAgentTab,
  isSessionTab,
  projectRootPath,
  useWorkspaceState,
  tabCanResumeAsAgent,
  tabIsLive,
  tabNeedsReconnection,
} from './use-workspace-state';
import { SessionRestorePanel } from './session-restore-panel';
import { RemoteAgentPane, useRemoteCoworkers } from './remote-agent';
import { restartRecoveryTabs } from './workspace-state/workspace-model';
import { ResumeRecoveryBar } from './resume-recovery-bar';
import { PausedAgentRecord } from './paused-agent-record';
import {
  resumableAgents,
  SESSION_RESUME_UNAVAILABLE,
  sessionLifecyclePresentation,
} from '@exawatt/ui-model';

/** Where the lifecycle bar sits over an ended Session's retained terminal:
 *  the top edge of whichever pane region the terminal occupies. */
const PANE_TOP_CLASS: Record<PaneLayout, string> = {
  full: 'absolute inset-x-0 top-0',
  left: 'absolute left-0 top-0 w-1/2',
  right: 'absolute right-0 top-0 w-1/2',
  hidden: 'hidden',
};
import {
  useWorkspaceShortcuts,
  type WorkspaceShortcutActions,
} from './use-workspace-shortcuts';
import {
  JUMP_ATTENTION_EVENT,
  RESUME_ACTIVE_AGENT_EVENT,
  PAUSE_ACTIVE_PROJECT_EVENT,
  RESUME_PARKED_SCOPE_EVENT,
  MOVE_ACTIVE_PROJECT_EVENT,
  MOVE_ACTIVE_TAB_EVENT,
  OPEN_ROADMAP_EVENT,
  requestTabRename,
  CLOSE_ACTIVE_EVENT,
  CLOSE_ACTIVE_PROJECT_EVENT,
  REVEAL_ACTIVE_PATH_EVENT,
  FOCUS_ACTIVE_TERMINAL_EVENT,
  OPEN_CONNECT_SOURCE_EVENT,
  REMOTE_AGENT_OPEN_EVENT,
  OPEN_PROJECT_PICKER_EVENT,
  consumePendingConnectAgentSource,
  consumePendingRemoteAgentOpen,
  consumePendingProjectPicker,
  FOCUS_AGENT_COMPOSER_EVENT,
  REOPEN_CLOSED_EVENT,
  REOPEN_LAST_CLOSED_EVENT,
  consumePendingReopenLastClosed,
} from './session-jump';
import { useEffectiveShortcut, useShortcuts } from '@/components/shortcuts';
import { formatShortcutKeys } from '@/lib/shortcuts';
import { useCommandNavigation } from '@/components/nav/command-navigation-provider';
import {
  TEAM_DOCK_FOCUS_EVENT,
  requestTeamDockSummon,
} from '@/components/team/team-dock-summon';
import {
  useProjectRoadmap,
  type RoadmapSessionDescriptor,
} from '@/components/roadmap/use-project-roadmap';
import { useFleetRoadmapAttention } from '@/components/roadmap/use-fleet-roadmap-attention';
import {
  findRoadmapSessionChip,
  type RoadmapItemView,
} from '@exawatt/ui-model';
import { WORKSPACE_HUD as HUD, withThemeAlpha } from './workspace-theme';
import { PROJECT_PALETTE } from './project-colors';
import { useProductFeedback } from '@/components/feedback/product-feedback-provider';
import { setQuickFeedbackAttribution } from '@/components/feedback/quick-feedback-events';
import {
  Bell,
  BellOff,
  FolderOpen,
  Plus,
  Server,
  SquareTerminal,
} from 'lucide-react';
import { middleTruncatePath } from './path-label';
import {
  publishCommandSubjects,
  resetCommandSubjects,
} from './command-subjects';
import type {
  CommandTarget,
  TargetCommandOps,
  TargetCommandScope,
} from './target-commands';
import { useProjectCloseLifecycle } from './use-project-close-lifecycle';
import { useAgentComposerRequests } from './use-agent-composer-requests';
import {
  isAgentSourceId,
  loadAgentSourcePreferences,
  loadAgentSourceRegistry,
  loadAgentModelCatalog,
  permissionModeFor,
  recommendLaunchableAgentSource,
  type AgentSourceId,
} from './agent-sources';
import {
  availableSessionCloneTargets,
  tabCanClone,
  type CloneSessionTarget,
} from './session-clone';
import { loadLaunchConfigurationPool } from '@/lib/launch-configurations';
import {
  DEFAULT_AGENT_PERMISSION_MODE,
  rankLaunchTargets,
} from '@exawatt/core';
import {
  projectDeclaredLinks,
  projectRoadmapAttentionSessions,
  projectRoadmapSessions,
} from './roadmap-lens-input';
import {
  attentionJumpQueue,
  nextAttentionTarget,
  attentionNeedsOperator,
  fleetAttention,
  mergeAttention,
  mergeFleetAttention,
  sealAttentionView,
  sessionGlyphState,
  sessionLensTurnState,
  sessionTurnFacts,
  type SessionGlyphState,
  type SessionTurnFacts,
} from './session-status';
import {
  deriveWorkspaceCommandAvailability,
  publishWorkspaceCommandAvailability,
  resetWorkspaceCommandAvailability,
  type WorkspaceContextCommand,
} from './workspace-command-availability';
import {
  openRosterCoworker,
  type RosterCoworkerOpener,
} from './open-roster-coworker';

/** the discoverability layer (S3): the workspace SHOWS its keys, exactly
 *  like the spatial map's bottom legend — normal case, dim, always there */
const KEY_HINTS: Array<{
  shortcutId: string;
  label: string;
  command?: WorkspaceContextCommand;
}> = [
  { shortcutId: 'command-palette', label: 'commands' },
  { shortcutId: 'command-sessions', label: 'team' },
  { shortcutId: 'workspace-new-project', label: 'new project' },
  { shortcutId: 'workspace-new-agent', label: 'new agent' },
  {
    shortcutId: 'workspace-new-shell',
    label: 'shell',
    command: 'launch-shell',
  },
  {
    shortcutId: 'workspace-split',
    label: 'split',
    command: 'toggle-split',
  },
  {
    shortcutId: 'workspace-roadmap',
    label: 'roadmap',
    command: 'open-roadmap',
  },
  {
    shortcutId: 'workspace-jump-attention',
    label: 'needs you',
    command: 'jump-attention',
  },
  {
    shortcutId: 'workspace-rename',
    label: 'rename',
    command: 'rename-tab',
  },
  { shortcutId: 'command-spatial', label: 'fleet' },
  { shortcutId: 'help-modal-slash', label: 'all keys' },
];

export function WorkspaceKeyHint({
  shortcutId,
  label,
}: {
  shortcutId: string;
  label: string;
}) {
  const keys = useEffectiveShortcut(shortcutId);
  if (!keys) return null;
  return (
    <span className="flex items-center gap-1">
      {label}
      <kbd
        className="rounded border px-1 leading-4"
        style={{
          borderColor: HUD.strokeSoft,
          color: HUD.textMono,
        }}
      >
        {formatShortcutKeys(keys)}
      </kbd>
    </span>
  );
}

/**
 * Owns overflow for every new-Agent surface. Keeping the scroll contract here
 * prevents a long composer child from escaping its stage pane or painting over
 * workspace chrome.
 */
function ComposerViewport({ children }: { children: ReactNode }) {
  return (
    <div
      data-composer-scroll
      className="h-full min-h-0 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]"
    >
      <div className="flex min-h-full items-start justify-center py-6 sm:py-8">
        {children}
      </div>
    </div>
  );
}

/**
 * The PTY incarnation each Session tab last showed on screen (BUG-046,
 * decision 0042), advanced by one render of the stage. `painting` is whether
 * that render draws the panes: a tab records the incarnation it shows, a
 * resuming tab drops the one it is replacing, and a closed tab drops its
 * entry. Returns `previous` itself when nothing changed.
 */
function nextShownIncarnations(
  previous: ReadonlyMap<string, string>,
  entries: readonly { tab: Parameters<typeof isSessionTab>[0] }[],
  painting: boolean
): ReadonlyMap<string, string> {
  const next = new Map(previous);
  const open = new Set<string>();
  for (const { tab } of entries) {
    open.add(tab.id);
    if (!painting || !isSessionTab(tab)) continue;
    if (tab.sessionId) next.set(tab.id, tab.sessionId);
    // the next incarnation replaces the old terminal
    else if (tab.resumeState === 'resuming') next.delete(tab.id);
  }
  // a closed tab releases its terminal; nothing outlives the tab
  for (const id of previous.keys()) if (!open.has(id)) next.delete(id);
  const unchanged =
    next.size === previous.size &&
    [...next].every(([id, incarnation]) => previous.get(id) === incarnation);
  return unchanged ? previous : next;
}

export function WorkspaceClient() {
  const { activateCommandAltitude } = useCommandNavigation();
  // SSR renders neither branch; the electron check runs after mount so the
  // server and client HTML always match (hydration safety)
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const inElectron = mounted && !!window.electron?.pty;

  const panesRef = useRef<HTMLDivElement>(null);
  const chromeRef = useRef<HTMLDivElement>(null);
  // The PTY incarnation each Session tab last showed on screen (BUG-046,
  // decision 0042). A Session that ends while its terminal is mounted keeps
  // that terminal, with the lifecycle bar over it, until the tab closes or
  // resumes: the xterm already holds the bytes, so nothing is read, nothing
  // is replayed at the wrong width, and the operator sees the Agent finish.
  // A Session opened after its death (relaunch, restored layout) has no
  // mounted terminal and shows the record instead. Information from earlier
  // renders, so it is state, adjusted while rendering (`nextShownIncarnations`).
  const [shownIncarnations, setShownIncarnations] = useState<
    ReadonlyMap<string, string>
  >(() => new Map());
  // split view (S2): the last active NON-pinned tab — the driven/left side.
  // Lives up here unconditionally (rules of hooks); adjusted below once the
  // active tab is known.
  const [companionTabId, setCompanionTabId] = useState<string | null>(null);

  // effective terminal font = defaults + userData/settings.json (S3) —
  // panes render only after it resolves so every terminal is born with the
  // right font (one local IPC; imperceptible). The state hook awaits the
  // SAME loadTerminalFont() promise before auto-reviving, so restored
  // sessions never spawn with default metrics while a custom font loads.
  const [font, setFont] = useState<EffectiveTerminalFont | null>(null);
  const [notificationsEnabled, setNotificationsEnabled] = useState(false);
  const [resumeNoticeDismissed, setResumeNoticeDismissed] = useState(false);
  const projectOpener = useProjectOpenerState();
  const summonProjectOpener = projectOpener.summon;
  // One spoken channel for the workspace. It began as reorder-only; ⌘J's
  // no-op is the second caller, and D44's contract is that a command never
  // just silently does nothing.
  const [workspaceStatus, setWorkspaceStatus] = useState({
    sequence: 0,
    message: '',
  });
  const announceWorkspace = useCallback((message: string) => {
    setWorkspaceStatus(current => ({
      sequence: current.sequence + 1,
      message,
    }));
  }, []);
  useEffect(() => {
    if (!inElectron) return;
    let cancelled = false;
    const apply = (next: Promise<EffectiveTerminalFont>) =>
      void next.then(resolved => {
        if (!cancelled) {
          setFont(current =>
            terminalFontsEqual(current, resolved) ? current : resolved
          );
        }
      });
    apply(loadTerminalFont());
    const bridge = window.electron?.settings;
    const offSettings =
      bridge &&
      observeSettings(bridge, read => {
        // Unreadable settings change nothing here: the font and the bell
        // keep what they last read.
        if (read.status !== 'ready') return;
        const settings = read.settings;
        apply(Promise.resolve(acceptTerminalSettings(settings)));
        setNotificationsEnabled(settings.notifications?.attention ?? false);
      });
    return () => {
      cancelled = true;
      offSettings?.();
    };
  }, [inElectron]);

  // derive the spawn-size estimate from the terminal's own font config —
  // new sessions spawn at (approximately) their final size so TUIs never
  // init at 80 cols; the pane's post-attach wiggle-resync covers any drift
  const getInitialSize = useCallback(() => {
    const el = panesRef.current;
    if (!el || el.offsetWidth === 0 || el.offsetHeight === 0) return null;
    const f = loadedTerminalFont() ?? resolveTerminalFont(null);
    const cellW = f.cellWidthEstimate;
    const cellH = f.size * f.lineHeight;
    return {
      cols: Math.min(500, Math.max(20, Math.floor(el.offsetWidth / cellW))),
      rows: Math.min(200, Math.max(10, Math.floor(el.offsetHeight / cellH))),
    };
  }, []);

  const router = useRouter();
  const searchParams = useSearchParams();
  const requestedOverview = searchParams.get('view') === 'sessions';
  const [overviewOpen, setOverviewOpen] = useState(requestedOverview);
  const { openCommandPalette, openHelpModal } = useShortcuts();
  const { isAuthenticated: feedbackEnabled, submitContextRating } =
    useProductFeedback();
  const {
    projects,
    ready,
    hydration,
    workspaceLoadFailure,
    retryWorkspaceLoad,
    activeProject,
    activeTab,
    pinnedTabId,
    summaries,
    agentNames,
    goalVisuals,
    attention,
    markSessionUnread,
    activity,
    engaged,
    delegation,
    reentryRecap,
    error,
    resumeBatchProgress,
    closedSessionCount,
    draftDiscards,
    setError,
    dismissReentryRecap,
    launch,
    cloneSession,
    launchHere,
    openProject,
    openProjectAt,
    openContextProject,
    openRemoteAgent,
    importProjects,
    importProjectsAt,
    closeProject,
    closeTab,
    closeBlocked,
    createDraftTab,
    updateDraft,
    attachRoadmapItem,
    reopenClosedSession,
    reopenLastClosedSession,
    resumeTab,
    changeSessionModel,
    pauseProject,
    resumeProject,
    resumeAll,
    resumePreviousRunning,
    selectProject,
    selectTab,
    cycleTab,
    selectTabByOrdinal,
    moveTab,
    moveProject,
    reorderTab,
    reorderProject,
    togglePin,
    togglePinTab,
    renameTab,
    renameProject,
    setProjectColor,
  } = useWorkspaceState({ getInitialSize, sessionVisible: !overviewOpen });

  /**
   * ENG-046: the engine each Project opened from a harness suggestion
   * recommends, keyed by its canonical folder. Session-only by design: it
   * seeds the empty Project's composer (O3), and once the operator starts or
   * picks an engine the composer's own memory takes over.
   */
  const [suggestedSources, setSuggestedSources] = useState<
    Record<string, AgentSourceId>
  >({});
  const rememberSuggestedSources = useCallback(
    (entries: Array<[dir: string, source: AgentSourceId | undefined]>) => {
      const known = entries.filter(
        (entry): entry is [string, AgentSourceId] => entry[1] !== undefined
      );
      if (known.length === 0) return;
      setSuggestedSources(current => ({
        ...current,
        ...Object.fromEntries(known),
      }));
    },
    []
  );
  // Opening a suggestion is Browse with the folder already chosen: the same
  // verb, so it makes exactly the Project Browse would have (inert, D14),
  // and `project_opened` records it as suggested by the store that knew it.
  const openSuggestion = useCallback(
    async ({ suggestion, source }: SuggestionOpen): Promise<boolean> => {
      const dir = await openProjectAt(
        suggestion.path,
        suggestionOpenedContext(suggestion)
      );
      if (dir === null) return false;
      rememberSuggestedSources([[dir, source]]);
      return true;
    },
    [openProjectAt, rememberSuggestedSources]
  );
  // "Open all recent": one explicit gesture over the listed rows, through
  // the same verb Import's review finishes with.
  const openAllSuggestions = useCallback(
    async (opens: SuggestionOpen[]): Promise<boolean> => {
      const dirs = await importProjectsAt(
        opens.map(({ suggestion }) => suggestion.path),
        new Map(
          opens.map(({ suggestion }) => [
            suggestion.path,
            suggestionOpenedContext(suggestion),
          ])
        )
      );
      if (dirs === null) return false;
      rememberSuggestedSources(
        opens.map(({ suggestion, source }) => [
          dirs.get(suggestion.path) ?? suggestion.path,
          source,
        ])
      );
      return true;
    },
    [importProjectsAt, rememberSuggestedSources]
  );
  // The Start screen's Pick a folder routes. No modal is open there, so the
  // native picker opens directly; Import hands its picked folder to the
  // chooser's review, and Connect is the chooser's own route.
  const browseFromStart = useCallback(async () => {
    const pick = await requestDirectory('Open Project');
    if (pick.status === 'picked') {
      await openProject(pick.path, { source: 'browse' });
    }
  }, [openProject]);
  const importFromStart = useCallback(async () => {
    const pick = await requestDirectory('Choose a folder containing Projects');
    if (pick.status === 'picked') summonProjectOpener('import', pick.path);
  }, [summonProjectOpener]);
  /**
   * The active tab, told apart by kind.
   *
   * Almost everything this file asks of the active tab is a PTY question — a
   * working directory, a turn, a resume identity, a goal — and a coworker has
   * none of them. Naming both here once means each of those questions reads
   * the tab it is actually about instead of guarding at every call site.
   */
  const activeSessionTab =
    activeTab && isSessionTab(activeTab) ? activeTab : null;
  const activeRemoteTab =
    activeTab && isRemoteAgentTab(activeTab) ? activeTab : null;
  const activeProjectRootPath = activeProject
    ? projectRootPath(activeProject)
    : null;
  /**
   * The connected roster (ENG-033 H2). One read for the workspace: Team's
   * tiles and every coworker pane resolve from the same snapshot, so the grid
   * and the conversation can never disagree about who exists.
   */
  const {
    roster: remoteRoster,
    coworkers,
    refresh: refreshRemoteRoster,
    requestWriteAccess: requestSourceWriteAccess,
    approveWriteAccess: approveSourceWriteAccess,
    reconnect: reconnectSource,
  } = useRemoteCoworkers(inElectron);
  const [cloneTargets, setCloneTargets] = useState<CloneSessionTarget[]>([]);
  useEffect(() => {
    if (!activeProjectRootPath) {
      setCloneTargets([]);
      return;
    }
    let current = true;
    void loadAgentSourceRegistry('launch').then(async result => {
      if (!current || result.status !== 'live') return;
      const sources = result.snapshot.sources.filter(
        source => source.launchable && source.harness !== null
      );
      const [pool, catalogEntries] = await Promise.all([
        loadLaunchConfigurationPool(),
        Promise.all(
          sources.map(
            async source =>
              [
                source.harness!,
                await loadAgentModelCatalog(
                  source.harness!,
                  activeProjectRootPath
                ),
              ] as const
          )
        ),
      ]);
      if (!current) return;
      setCloneTargets(
        availableSessionCloneTargets(
          result.snapshot,
          // The composer's ranking, not the pool's insertion order: Clone to…
          // must offer the same setups in the same order as ⌘T.
          rankLaunchTargets(pool, activeProjectRootPath),
          Object.fromEntries(catalogEntries)
        )
      );
    });
    return () => {
      current = false;
    };
  }, [activeProjectRootPath]);

  // The roster as last committed, for the open-by-roster gestures: they
  // read it after an await, outside any render.
  const coworkersRef = useRef(coworkers);
  useLayoutEffect(() => {
    coworkersRef.current = coworkers;
  }, [coworkers]);

  /** The roster reads the two open-by-roster gestures below share. They
   *  claim the operator's position before the read, in the helper. */
  const rosterOpener = useMemo<RosterCoworkerOpener>(
    () => ({
      known: () => coworkersRef.current,
      refresh: refreshRemoteRoster,
      open: openRemoteAgent,
    }),
    [openRemoteAgent, refreshRemoteRoster]
  );

  const finishConnectedSource = useCallback(
    async (result: { sourceId: string; openNativeAgentId: string | null }) => {
      const nativeAgentId = result.openNativeAgentId;
      if (!nativeAgentId) return;
      await openRosterCoworker(
        candidate =>
          candidate.sourceId === result.sourceId &&
          candidate.nativeAgentId === nativeAgentId,
        rosterOpener,
        { preferKnown: false }
      );
    },
    [rosterOpener]
  );

  // Opens with the roster gestures of the render committed when the request
  // arrives; the listener subscribes once.
  const openRosterAgent = useEffectEvent(
    (agentId: string, stillWanted: () => boolean) =>
      void openRosterCoworker(
        candidate => candidate.agentId === agentId,
        rosterOpener,
        { preferKnown: true, stillWanted }
      )
  );
  useEffect(() => {
    // A route handoff may arrive while persisted layout is still restoring.
    // Leave the pending slot untouched until restoration can no longer erase
    // the tab this effect opens.
    if (!ready) return;
    let mounted = true;
    const openById = (agentId: string) =>
      openRosterAgent(agentId, () => mounted);
    const handle = (event: Event) => {
      const agentId = (event as CustomEvent<string>).detail;
      consumePendingRemoteAgentOpen();
      if (typeof agentId === 'string') openById(agentId);
    };
    window.addEventListener(REMOTE_AGENT_OPEN_EVENT, handle);
    const pending = consumePendingRemoteAgentOpen();
    if (pending) openById(pending);
    return () => {
      mounted = false;
      window.removeEventListener(REMOTE_AGENT_OPEN_EVENT, handle);
    };
  }, [ready]);

  /** One move for every entry point: the fixed chords and native menu on the
   *  active tab, and Move left/right on any tab's menu or ⌘K group. */
  const moveTabWithFeedback = useCallback(
    (tabId: string | null, delta: 1 | -1): boolean => {
      const project = tabId
        ? projects.find(candidate =>
            candidate.tabs.some(tab => tab.id === tabId)
          )
        : undefined;
      const from = project?.tabs.findIndex(tab => tab.id === tabId) ?? -1;
      const tab = project?.tabs[from];
      const moved = !!tabId && moveTab(tabId, delta);
      if (moved && project && tab) {
        announceWorkspace(
          `Moved Session ${tab.title} to position ${from + delta + 1} of ${project.tabs.length}.`
        );
      } else {
        announceWorkspace(
          `Session cannot move ${delta < 0 ? 'left' : 'right'} from its current position.`
        );
      }
      return moved;
    },
    [announceWorkspace, moveTab, projects]
  );

  const moveProjectWithFeedback = useCallback(
    (dir: string | null, delta: 1 | -1): boolean => {
      const from = projects.findIndex(project => project.dir === dir);
      const project = projects[from];
      const moved = !!dir && moveProject(dir, delta);
      if (moved && project) {
        announceWorkspace(
          `Moved Project ${project.name} to position ${from + delta + 1} of ${projects.length}.`
        );
      } else {
        announceWorkspace(
          `Project cannot move ${delta < 0 ? 'left' : 'right'} from its current position.`
        );
      }
      return moved;
    },
    [announceWorkspace, moveProject, projects]
  );

  const {
    dormantProjectDirs,
    exitingProjectDirs,
    requestProjectExit,
    retainProject,
  } = useProjectCloseLifecycle({
    projects,
    activeDir: activeProject?.dir ?? null,
    ready,
    onCloseProject: closeProject,
  });

  const summonOpenerRoute = useEffectEvent((route: 'projects' | 'connect') =>
    summonProjectOpener(route)
  );
  useEffect(() => {
    if (!inElectron) return;
    const openPicker = () => {
      consumePendingProjectPicker();
      summonOpenerRoute('projects');
    };
    // Connect is a route ON the chooser, so the File menu opens the chooser
    // already there rather than a second door onto the same flow.
    const openConnect = () => {
      consumePendingConnectAgentSource();
      summonOpenerRoute('connect');
    };
    window.addEventListener(OPEN_PROJECT_PICKER_EVENT, openPicker);
    window.addEventListener(OPEN_CONNECT_SOURCE_EVENT, openConnect);
    if (consumePendingProjectPicker()) summonOpenerRoute('projects');
    if (consumePendingConnectAgentSource()) summonOpenerRoute('connect');
    return () => {
      window.removeEventListener(OPEN_PROJECT_PICKER_EVENT, openPicker);
      window.removeEventListener(OPEN_CONNECT_SOURCE_EVENT, openConnect);
    };
  }, [inElectron]);

  // New Agent requests (⌘N, the palette, the Fleet board's ghost slot):
  // each acted on once, from the state it arrives in.
  useAgentComposerRequests({
    enabled: inElectron,
    ready,
    projects,
    activeProject,
    createDraftTab,
    summonProjectOpener,
  });

  // One derivation for every resume count (BUG-185): the members are the
  // tabs `tabCanResumeAsAgent` admits, which reads the same lifecycle owner
  // as each tab's word, and the owner names the count from their words.
  const readyAgents = useMemo(
    () =>
      resumableAgents(
        projects
          .flatMap(project => project.tabs)
          .filter(tabCanResumeAsAgent)
          .filter(isSessionTab)
      ),
    [projects]
  );
  const readyAgentCount = readyAgents.count;
  const activeProjectReadyAgents = useMemo(
    () =>
      resumableAgents(
        (activeProject?.tabs ?? [])
          .filter(tabCanResumeAsAgent)
          .filter(isSessionTab)
      ),
    [activeProject]
  );
  const activeProjectReadyCount = activeProjectReadyAgents.count;
  const activeTabCanResume = !!activeTab && tabCanResumeAsAgent(activeTab);
  const reconnectableAgentCount = useMemo(
    () =>
      projects.flatMap(project => project.tabs).filter(tabNeedsReconnection)
        .length,
    [projects]
  );
  const stoppedAgentCount = readyAgentCount + reconnectableAgentCount;

  // Relaunch recovery, once (ENG-016 D36, presented by D47). The chord, the
  // ⌘K row, and the recovery bar's controls all call these — a keyboard
  // surface over the existing contract, so exact-identity eligibility
  // (`tabCanResumeAsAgent`) and the bar's own default scope stay the only
  // truth. Nothing here guesses an identity or resumes without being asked.
  // While Team is open the roving selection IS the subject — Enter opens it,
  // so workspace verbs must act on it too. Targeting `activeTab` from Team
  // resumed or advanced from a different Agent than the one on screen.
  const [teamSelection, setTeamSelection] = useState<TeamSelection | null>(
    null
  );
  // Shortcut listeners deliberately register through React effects. Keep the
  // higher-altitude subject in a ref too, so the next physical key cannot hit
  // an older listener closure between Team moving and the effect refreshing.
  const teamSelectionRef = useRef<TeamSelection | null>(null);
  const publishTeamSelection = useCallback(
    (selection: TeamSelection | null) => {
      teamSelectionRef.current = selection;
      setTeamSelection(selection);
    },
    []
  );
  // A non-null selection MEANS Team is open: the overlay publishes null when
  // it unmounts, so this needs no second source of truth for the altitude.
  const resumeTargetTab = useMemo(() => {
    if (!teamSelection) return activeTab;
    return (
      projects
        .find(project => project.dir === teamSelection.dir)
        ?.tabs.find(tab => tab.id === teamSelection.tabId) ?? null
    );
  }, [activeTab, projects, teamSelection]);

  const resumeTargetCanResume =
    !!resumeTargetTab && tabCanResumeAsAgent(resumeTargetTab);

  const resumeActiveAgentNow = useCallback((): boolean => {
    if (!resumeTargetTab || !tabCanResumeAsAgent(resumeTargetTab)) return false;
    void resumeTab(resumeTargetTab.id);
    return true;
  }, [resumeTargetTab, resumeTab]);
  const resumeParkedScopeNow = useCallback((): boolean => {
    if (readyAgentCount === 0) return false;
    if (activeProject && activeProjectReadyCount > 0) {
      resumeProject(activeProject.dir);
    } else {
      resumeAll();
    }
    return true;
  }, [
    activeProject,
    activeProjectReadyCount,
    readyAgentCount,
    resumeAll,
    resumeProject,
  ]);

  // The ⌘K rows dispatch these; run the same ladder so a row can never do
  // less than the chord it advertises (the JUMP_ATTENTION_EVENT pattern).
  const onResumeAgent = useEffectEvent(() => void resumeActiveAgentNow());
  const onResumeScope = useEffectEvent(() => void resumeParkedScopeNow());
  useEffect(() => {
    const resumeAgent = () => onResumeAgent();
    const resumeScope = () => onResumeScope();
    window.addEventListener(RESUME_ACTIVE_AGENT_EVENT, resumeAgent);
    window.addEventListener(RESUME_PARKED_SCOPE_EVENT, resumeScope);
    return () => {
      window.removeEventListener(RESUME_ACTIVE_AGENT_EVENT, resumeAgent);
      window.removeEventListener(RESUME_PARKED_SCOPE_EVENT, resumeScope);
    };
  }, []);

  const onNotificationClick = useEffectEvent((sessionId: string) => {
    for (const project of projects) {
      const tab = project.tabs.find(
        item => isSessionTab(item) && item.sessionId === sessionId
      );
      if (tab) {
        selectTab(project.dir, tab.id);
        return;
      }
    }
  });
  useEffect(
    () =>
      window.electron?.pty?.onNotificationClick(({ id }) =>
        onNotificationClick(id)
      ),
    []
  );

  const toggleNotifications = () => {
    const api = window.electron?.settings;
    if (!api) return;
    void callBridge('settings.setAttentionNotifications', () =>
      api.setAttentionNotifications(!notificationsEnabled)
    ).then(result => {
      if (result.status === 'answered')
        setNotificationsEnabled(result.value.notifications?.attention ?? false);
      else
        setError('Couldn’t confirm the change. Check notification settings.');
    });
  };

  // roadmap home (ENG-017 S12): the lens lives in Team's dock — Terminal
  // keeps only per-session mirrors (context chip, tile chips, roadmap-derived
  // attention) and summons Team for the full plan. ⌘B opens the dock on the
  // tab last used (ENG-029 B3); a chip names its item, so it opens Roadmap.
  const summonRoadmap = useCallback(
    (drillId?: string) => {
      requestTeamDockSummon({ drillId });
      if (searchParams.get('view') === 'sessions') {
        window.dispatchEvent(new CustomEvent(TEAM_DOCK_FOCUS_EVENT));
      } else {
        activateCommandAltitude('sessions');
      }
      return true;
    },
    [activateCommandAltitude, searchParams]
  );

  /**
   * One composer of a tab's turn facts, from both channels at once.
   *
   * Every question this file asks about a Session's turn — what the roadmap
   * lens labels it, what closing it would interrupt — starts here, so none of
   * them can quietly regress to reading the activity map, which is bytes and
   * goes quiet inside any live turn (BUG-008).
   */
  const turnFactsFor = useCallback(
    (tab: {
      sessionId: string | null;
      harness: string;
      durableSessionId: string;
    }): SessionTurnFacts =>
      sessionTurnFacts(tab, { activity, engaged, summaries, delegation }),
    [activity, delegation, engaged, summaries]
  );

  // the lens data: live sessions of the focused Project, linked to roadmap
  // items by inference (S3); the same view feeds the rail and the
  // context-bar reciprocal chip. One projection shared with the Team
  // altitude (roadmap-lens-input.ts) so the two cannot drift.
  // PTY attention is fleet-wide: main reports a bell or a turn boundary for
  // every live Session, not only the focused Project's. Declaring that is
  // what lets the merge below tell a quiet Session from an unwatched one.
  const ptyAttention = useMemo(
    () => mergeFleetAttention(fleetAttention('pty', attention)),
    [attention]
  );
  const roadmapSessions = useMemo(
    () =>
      projectRoadmapSessions(activeProject?.tabs, ptyAttention, {
        activity,
        engaged,
        summaries,
        delegation,
      }),
    [activeProject, activity, ptyAttention, delegation, engaged, summaries]
  );
  const declaredLinks = useMemo(
    () =>
      projectDeclaredLinks(
        activeProject?.tabs,
        activeProject ? (projectRootPath(activeProject) ?? '') : ''
      ),
    [activeProject]
  );
  const { view: roadmapView } = useProjectRoadmap(
    activeProjectRootPath,
    roadmapSessions,
    declaredLinks
  );
  // the launch picker offers the unfinished queue of the active project
  const launchRoadmapItems = useMemo(
    () =>
      roadmapView.status === 'ok'
        ? [
            ...roadmapView.now,
            ...roadmapView.next,
            ...roadmapView.later,
            ...roadmapView.backlog,
          ].map(item => ({
            id: item.id,
            label: item.declaredId
              ? `${item.declaredId} · ${item.title}`
              : item.title,
          }))
        : [],
    [roadmapView]
  );
  const activeItemChip =
    activeTab && roadmapView.status === 'ok'
      ? findRoadmapSessionChip(roadmapView, activeTab.id)
      : null;

  // roadmap-derived attention (S8): blocked items with agents attached join
  // the SAME needs-you truth as terminal bells — markers and ⌘J, one
  // pipeline. It is derived across EVERY open Project (BUG-026): it used to
  // be read off the active Project's lens and merged into a map three
  // fleet-wide surfaces trusted as complete, so a Project you were not
  // standing in reported clean and ⌘J skipped it.
  const roadmapAttentionProjects = useMemo(
    () =>
      projects.flatMap(project => {
        const rootPath = projectRootPath(project);
        return rootPath
          ? [
              {
                dir: rootPath,
                sessions: projectRoadmapAttentionSessions(
                  project.tabs,
                  summaries
                ),
              },
            ]
          : [];
      }),
    [projects, summaries]
  );
  const roadmapAttention = useFleetRoadmapAttention(roadmapAttentionProjects);
  // Attention sources compose. A quiet harness result must never mask an
  // independent roadmap block for the same Session. The roadmap producer
  // declares itself blind to the Sessions of a Project whose roadmap it
  // could not read (BUG-162), so the merge is sealed HERE, explicitly, with
  // those Sessions named in `unseen` rather than read as quiet.
  const sealedAttention = useMemo(
    () =>
      sealAttentionView(
        mergeAttention(fleetAttention('pty', attention), roadmapAttention),
        projects.flatMap(project =>
          project.tabs
            .filter(isSessionTab)
            .flatMap(tab => (tab.sessionId ? [tab.sessionId] : []))
        )
      ),
    [attention, projects, roadmapAttention]
  );
  const mergedAttention = sealedAttention.signals;
  // What the Team altitude PAINTS, for the tab ring (BUG-021). `⌘⇧[`/`⌘⇧]`
  // step "the next Session in display order", and while Team is open the
  // display is this grid, not the strip underneath it. Same sort function
  // the overlay renders from, same inputs, so the command and the surface
  // cannot disagree; the durable arrangement is read, never written.
  const { mode: teamOrderMode } = useTeamOrderPreference();
  const teamDisplayedProjects = useMemo(
    () =>
      teamViewProjects(projects, teamOrderMode, {
        activity,
        attention: mergedAttention,
      }),
    [activity, mergedAttention, projects, teamOrderMode]
  );
  // Eligibility is the SAME rule the surfaces paint with (D51). It used to be
  // `exitCode === null` here and `tabIsLive(tab)` everywhere else, which is
  // how a tab could wear an amber marker ⌘J refused to visit (BUG-009).
  const attentionJumpTargets = useMemo(
    () =>
      attentionJumpQueue(
        projects.flatMap(project =>
          project.tabs.filter(isSessionTab).map(tab => ({
            sessionId: tab.sessionId ?? tab.durableSessionId,
            live: tabIsLive(tab),
            retained: !!mergedAttention[tab.durableSessionId],
          }))
        ),
        mergedAttention,
        null
      ),
    [mergedAttention, projects]
  );
  const attentionPass = useRef<ReadonlyMap<string, string>>(new Map());
  const hasAttentionTarget = attentionJumpTargets.some(
    id =>
      id !== (activeSessionTab?.sessionId ?? activeSessionTab?.durableSessionId)
  );

  // Preserve a traversal pass across focus/source changes: persistent requests
  // must not starve working questions or unread results.
  const jumpAttentionQueue = useCallback((): boolean => {
    const next = nextAttentionTarget(
      attentionJumpTargets,
      activeSessionTab?.sessionId ?? activeSessionTab?.durableSessionId ?? null,
      attentionPass.current,
      mergedAttention
    );
    attentionPass.current = next.visited;
    if (!next.target) return false;
    for (const project of projects) {
      const tab = project.tabs.find(
        tab =>
          isSessionTab(tab) &&
          (tab.sessionId ?? tab.durableSessionId) === next.target
      );
      if (tab) {
        selectTab(project.dir, tab.id);
        return true;
      }
    }
    return false;
  }, [
    activeSessionTab?.sessionId,
    activeSessionTab?.durableSessionId,
    attentionJumpTargets,
    mergedAttention,
    projects,
    selectTab,
  ]);

  // the palette row dispatches OPEN_ROADMAP_EVENT; same summon as ⌘B
  const onOpenRoadmap = useEffectEvent(() => void summonRoadmap());
  useEffect(() => {
    const openRoadmap = () => onOpenRoadmap();
    window.addEventListener(OPEN_ROADMAP_EVENT, openRoadmap);
    return () => window.removeEventListener(OPEN_ROADMAP_EVENT, openRoadmap);
  }, []);

  // the menu item and palette row dispatch JUMP_ATTENTION_EVENT; run the
  // same ladder here so they never do less than the ⌘J key they advertise
  const onJumpAttention = useEffectEvent(() => void jumpAttentionQueue());
  useEffect(() => {
    const jump = () => onJumpAttention();
    window.addEventListener(JUMP_ATTENTION_EVENT, jump);
    return () => window.removeEventListener(JUMP_ATTENTION_EVENT, jump);
  }, []);

  // palette and menu rows nudge the active tab through the same pure move
  // the ⌘⌥[/⌘⌥] fixed family uses
  const onMoveActiveTab = useEffectEvent((delta: 1 | -1) =>
    moveTabWithFeedback(activeTab?.id ?? null, delta)
  );
  useEffect(() => {
    const onMove = (event: Event) => {
      const delta = (event as CustomEvent<{ delta?: 1 | -1 }>).detail?.delta;
      if (delta === 1 || delta === -1) onMoveActiveTab(delta);
    };
    window.addEventListener(MOVE_ACTIVE_TAB_EVENT, onMove);
    return () => window.removeEventListener(MOVE_ACTIVE_TAB_EVENT, onMove);
  }, []);

  // Palette and menu rows nudge the active Project through the same pure
  // move the ⌘⌥⇧[/⌘⌥⇧] fixed family uses.
  const onMoveActiveProject = useEffectEvent((delta: 1 | -1) =>
    moveProjectWithFeedback(activeProject?.dir ?? null, delta)
  );
  useEffect(() => {
    const onMove = (event: Event) => {
      const delta = (event as CustomEvent<{ delta?: 1 | -1 }>).detail?.delta;
      if (delta === 1 || delta === -1) onMoveActiveProject(delta);
    };
    window.addEventListener(MOVE_ACTIVE_PROJECT_EVENT, onMove);
    return () => window.removeEventListener(MOVE_ACTIVE_PROJECT_EVENT, onMove);
  }, []);

  // agent-first mirror (S9): tabId → what that agent is executing. Declared
  // ids cover every project (machine-local layout truth); the active
  // project's lens enriches with real labels, fractions, inferred links.
  // Live per-Session burn on the exposé tiles (ENG-008 E5): each tab's
  // captured provider identity joins the live corpus through the one shared
  // burn derivation. Tabs whose Session reports nothing stay absent.
  // Burn is joined by the provider conversation a local Session captured. A
  // coworker's usage is its source's to report and Exawatt has no read of it,
  // so it contributes no row rather than a zero.
  const consumptionByTab = useLiveConsumptionByTab(
    useMemo(
      () =>
        projects.map(project => ({
          tabs: project.tabs.filter(isSessionTab),
        })),
      [projects]
    )
  );

  const roadmapByTab = useMemo(() => {
    const out: Record<
      string,
      { label: string; fraction: string | null; inferred: boolean }
    > = {};
    for (const g of projects) {
      // A roadmap item is declared at launch on a local Session. A coworker
      // carries its own plan on its own source, which the roadmap lens has
      // no read of, so it contributes no chip rather than an empty one.
      for (const t of g.tabs.filter(isSessionTab)) {
        // declared ids are machine-local tab annotations — valid whether or
        // not the process is live, so a STOPPED tab keeps its item in the
        // overview (exactly the info you want when deciding what to resume)
        if (t.roadmapItemId) {
          out[t.id] = {
            label: t.roadmapItemId,
            fraction: null,
            inferred: false,
          };
        }
      }
    }
    if (roadmapView.status === 'ok') {
      const groups = [
        roadmapView.now,
        roadmapView.next,
        roadmapView.later,
        roadmapView.shipped,
        roadmapView.parked,
      ];
      for (const group of groups) {
        for (const item of group) {
          for (const chip of item.chips) {
            if (!chip.tabId) continue;
            out[chip.tabId] = {
              label: item.declaredId ?? item.title,
              fraction:
                item.milestonesTotal > 0
                  ? `${item.milestonesDone}/${item.milestonesTotal}`
                  : null,
              inferred: chip.method !== 'declared',
            };
          }
        }
      }
    }
    return out;
  }, [projects, roadmapView]);
  // Sessions altitude (S3): ⌃⌘2 — sessions fan out as tiles
  const updateOverview = useCallback(
    (open: boolean) => {
      setOverviewOpen(open);
      const href = open ? '/workspace?view=sessions' : '/workspace';
      const current = `${window.location.pathname}${window.location.search}`;
      if (current !== href) router.replace(href, { scroll: false });
    },
    [router]
  );
  useEffect(() => setOverviewOpen(requestedOverview), [requestedOverview]);
  // Which recorded locations still exist (D50). A ⌘W-destroyed tab must
  // stop being a Back stop; the history owns what to do about that, the
  // workspace owns the truth of which tabs are open (BUG-006). The resolver
  // is registered ONCE and reads the committed tabs through a ref: re-
  // registering a fresh closure on every tab-activity tick republished
  // capability state for no change (D50 review). A ref, not an Effect Event:
  // the back stack asks it while the navigation provider renders.
  const projectsRef = useRef(projects);
  useLayoutEffect(() => {
    projectsRef.current = projects;
  }, [projects]);
  useEffect(() => {
    navHistory.setLocationResolver(location => {
      if (!location.tab) return true;
      const open = projectsRef.current.find(p => p.dir === location.tab!.dir);
      return !!open?.tabs.some(t => t.id === location.tab!.tabId);
    });
  }, []);

  // back stack recorder (D27): every location the operator lands on in the
  // workspace — surface (Terminal vs Sessions) + the active tab — becomes a
  // ⌘[/⌘] stop. Mid-apply states are suspended inside navHistory, which is
  // the only place that knows which location is being applied (D50).
  useEffect(() => {
    if (!ready) return;
    navHistory.visit({
      surface: overviewOpen ? '/workspace?view=sessions' : '/workspace',
      tab:
        activeProject && activeTab
          ? { dir: activeProject.dir, tabId: activeTab.id }
          : null,
    });
  }, [ready, overviewOpen, activeProject, activeTab]);

  // Where the operator stands, for the authority that decides which
  // asynchronous completions are still allowed to move him (BUG-018). Read
  // through a ref synced on commit and registered ONCE, like the resolver
  // above: the position is the one on screen, never a render's in progress.
  //
  // At the Sessions altitude the position deliberately carries NO tab: the
  // subject up there is the roving tile, and the tab underneath is not where
  // he is. That is also what makes "he asked from Team and is still at Team"
  // survive the launch selecting a tab underneath him.
  const positionRef = useRef<NavLocation>({ surface: '/workspace', tab: null });
  const activeProjectDir = activeProject?.dir ?? null;
  const activeTabId = activeTab?.id ?? null;
  useLayoutEffect(() => {
    positionRef.current = {
      surface: overviewOpen ? '/workspace?view=sessions' : '/workspace',
      tab:
        !overviewOpen && activeProjectDir && activeTabId
          ? { dir: activeProjectDir, tabId: activeTabId }
          : null,
    };
  }, [overviewOpen, activeProjectDir, activeTabId]);
  useEffect(() => {
    operatorPosition.setSource(() => positionRef.current);
    // An unmounted workspace owns no position, and a stale one would let a
    // completion authorise a move into a surface that is no longer on screen.
    return () => operatorPosition.setSource(null);
  }, []);

  // ENG-025 F1: quick feedback submitted from the workspace attributes to the
  // active Project and durable Session without the provider knowing any
  // workspace state.
  useEffect(() => {
    const projectName = activeProject?.name ?? null;
    // Feedback attributes to a durable Session. A coworker has none, so
    // feedback from its tab carries the Project and no Session id.
    const durableSessionId = activeSessionTab?.durableSessionId ?? null;
    setQuickFeedbackAttribution(() => ({ projectName, durableSessionId }));
    return () => setQuickFeedbackAttribution(null);
  }, [activeProject?.name, activeSessionTab?.durableSessionId]);

  const closeOverview = useCallback(() => {
    updateOverview(false);
    requestAnimationFrame(() =>
      window.dispatchEvent(new CustomEvent(FOCUS_ACTIVE_TERMINAL_EVENT))
    );
  }, [updateOverview]);

  const openCoworker = useCallback(
    async (agentId: string) => {
      const agent = coworkersRef.current.find(
        candidate => candidate.agentId === agentId
      );
      if (!agent) return;
      const claim = operatorPosition.claimHere();
      await openRemoteAgent(
        {
          agentId: agent.agentId,
          nativeAgentId: agent.nativeAgentId,
          sourceId: agent.sourceId,
          displayName: agent.name,
          projectId: agent.projectId,
          projectLabel: agent.projectLabel,
        },
        claim
      );
      if (claim.stillCurrent()) closeOverview();
    },
    [closeOverview, openRemoteAgent]
  );

  // Both roadmap launchers below drop the operator out of Team when they
  // land, and both land after preferences, the source registry, and a cold
  // provider spawn — long enough for him to have gone somewhere else. The
  // altitude change is part of the ask, so it is allowed while the ask is
  // still current, and dropped otherwise (BUG-018; the "changed altitude to
  // Agent without intent" half of BUG-012's recurrence).
  const startRoadmapAgent = useCallback(
    async (dir: string, item: RoadmapItemView): Promise<boolean> => {
      const claim = operatorPosition.claimHere();
      const [preferenceLoad, registryLoad] = await Promise.all([
        loadAgentSourcePreferences(),
        loadAgentSourceRegistry('launch'),
      ]);
      // 'none' is an observed claim; an incomplete registry hands back a
      // source and lets the launch itself settle it (BUG-063).
      const choice = recommendLaunchableAgentSource(
        preferenceLoad.preferences,
        dir,
        registryLoad.snapshot
      );
      if (choice.kind === 'none') {
        setError(
          registryLoad.error?.message ??
            'No Agent Source is ready. Configure one in Agent Sources.'
        );
        return false;
      }
      const source = choice.source;
      const permissionMode = permissionModeFor(
        preferenceLoad.preferences,
        dir,
        source,
        preferenceLoad.usedSafeFallback
          ? 'prompt'
          : DEFAULT_AGENT_PERMISSION_MODE
      );
      const label = item.declaredId ?? item.title;
      const ok = await launch({
        // The launch selects its new Session when it lands. That move is
        // this gesture's too, so it rides the claim taken before the
        // preference and registry reads, not one taken after them (BUG-193).
        focusClaim: claim,
        harness: source,
        dir,
        permissionMode,
        roadmapItemId: item.id,
        initialPrompt: `Execute ${label} — ${item.title}. Read the roadmap contract and linked project doc, start with the next unfinished milestone, keep canonical docs current, and complete the repository delivery loop.`,
      });
      if (ok && claim.stillCurrent()) closeOverview();
      return ok;
    },
    [closeOverview, launch, setError]
  );

  const startRoadmapRemediation = useCallback(
    async (dir: string): Promise<boolean> => {
      const claim = operatorPosition.claimHere();
      const [preferenceLoad, registryLoad] = await Promise.all([
        loadAgentSourcePreferences(),
        loadAgentSourceRegistry('launch'),
      ]);
      // 'none' is an observed claim; an incomplete registry hands back a
      // source and lets the launch itself settle it (BUG-063).
      const choice = recommendLaunchableAgentSource(
        preferenceLoad.preferences,
        dir,
        registryLoad.snapshot
      );
      if (choice.kind === 'none') {
        setError(
          registryLoad.error?.message ??
            'No Agent Source is ready. Configure one in Agent Sources.'
        );
        return false;
      }
      const source = choice.source;
      const permissionMode = permissionModeFor(
        preferenceLoad.preferences,
        dir,
        source,
        preferenceLoad.usedSafeFallback
          ? 'prompt'
          : DEFAULT_AGENT_PERMISSION_MODE
      );
      const ok = await launch({
        focusClaim: claim,
        harness: source,
        dir,
        permissionMode,
        initialPrompt:
          "Adapt this repository to the Exawatt roadmap convention v2. Preserve its product intent and existing evidence. Use frontmatter `exawatt-roadmap: v2`; H2 queue sections Now, Next, Later, Backlog, Shipped, and Parked; H3 items with stable `<PREFIX>-<digits>` ids; optional Status, Scope, Exit criteria, Milestones, and Project doc blocks. Backlog records use exactly `Status: kind · OWNING-ID · provenance`. Keep ambiguous choices visible in the roadmap or linked project docs, then complete this repository's delivery loop.",
      });
      if (ok && claim.stillCurrent()) closeOverview();
      return ok;
    },
    [closeOverview, launch, setError]
  );

  // ── Close grammar UI (D27): ⌘W closes like Chrome — the one confirm is
  // OUR modal (default-highlighted Close, tab/space/⏎ macOS semantics);
  // an ambient toast narrates archived closes (auto-fades)
  const [closeToast, setCloseToast] = useState<string | null>(null);
  const closeToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const projectPause = useProjectPauseInteraction(
    projects,
    pauseProject,
    announceWorkspace,
    setError
  );
  const requestProjectPause = projectPause.requestPause;
  const onPauseActiveProject = useEffectEvent(() => {
    if (activeProject) void requestProjectPause(activeProject.dir);
  });
  useEffect(() => {
    const pauseActiveProject = () => onPauseActiveProject();
    window.addEventListener(PAUSE_ACTIVE_PROJECT_EVENT, pauseActiveProject);
    return () =>
      window.removeEventListener(
        PAUSE_ACTIVE_PROJECT_EVENT,
        pauseActiveProject
      );
  }, []);

  const [closeConfirm, setCloseConfirm] = useState<{
    tabId: string;
    title: string;
    goal: string | null;
    turn: SessionGlyphState;
    color: string;
  } | null>(null);
  useEffect(
    () => () => {
      if (closeToastTimer.current) clearTimeout(closeToastTimer.current);
    },
    []
  );
  const requestClose = useCallback(
    async (tabId: string, force = false) => {
      const outcome = await closeTab(tabId, { force });
      if (outcome.kind === 'noop') {
        setError(outcome.reason);
        return;
      }
      if (outcome.kind === 'needs-confirm') {
        const project = projects.find(g => g.tabs.some(t => t.id === tabId));
        const tab = project?.tabs.find(t => t.id === tabId);
        // Only a started local Agent asks. A coworker's close never returns
        // `needs-confirm`, because closing its view loses nothing.
        if (!project || !tab || !isSessionTab(tab)) return;
        setCloseConfirm({
          tabId,
          title: tab.title,
          goal: summaries[tab.durableSessionId] ?? null,
          turn: outcome.turn,
          color: project.color,
        });
        return;
      }
      if (outcome.kind === 'closed') {
        if (closeToastTimer.current) clearTimeout(closeToastTimer.current);
        const what = outcome.entry.goal ?? outcome.entry.title;
        setCloseToast(`Closed "${what}" · kept for 14 days · Reopen ⌘⇧T`);
        closeToastTimer.current = setTimeout(() => setCloseToast(null), 6000);
      }
    },
    [closeTab, projects, summaries, setError]
  );
  const [projectCloseConfirm, setProjectCloseConfirm] = useState<{
    dir: string;
    name: string;
    color: string;
    tabCount: number;
    workingCount: number;
    waitingCount: number;
  } | null>(null);
  const requestProjectClose = useCallback(
    (dir: string) => {
      const project = projects.find(candidate => candidate.dir === dir);
      if (!project) return;
      if (project.tabs.length === 0) {
        requestProjectExit(dir);
        return;
      }
      // Each tab's turn read the way its own light reads it, then counted by
      // consequence: an interrupted turn and a discarded question are
      // different losses and the dialog names them separately.
      // Closing a Project ends its local Agents' turns. Its coworker views
      // simply close, so they are not counted as anything at risk.
      const turns = project.tabs
        .filter(isSessionTab)
        .map(tab => sessionGlyphState(turnFactsFor(tab)));
      setProjectCloseConfirm({
        dir,
        name: project.name,
        color: project.color,
        tabCount: project.tabs.length,
        workingCount: turns.filter(turn => turn === 'working').length,
        waitingCount: turns.filter(turn => turn === 'blocked').length,
      });
    },
    [projects, requestProjectExit, turnFactsFor]
  );
  /**
   * The Project-level close, from anywhere. The strip's Close project entry
   * and the File-menu / ⌘K verbs land on this one function, so the
   * confirmation is a property of the ACT, not of the entry point that
   * reached it: a Project holding live Agents always names what it would end
   * before it ends anything.
   */
  const closeActiveProject = useCallback((): boolean => {
    if (!activeProject) return false;
    requestProjectClose(activeProject.dir);
    return true;
  }, [activeProject, requestProjectClose]);
  /**
   * One path to Finder for every entry point. The strip reveals the chip the
   * pointer is on; the verb reveals what is selected, preferring the Session's
   * own working directory (a worktree is not its Project root) and falling
   * back to the Project when no Session is selected.
   */
  const revealPath = useCallback(
    (path: string) => {
      void callBridge('pty.openPath', () =>
        window.electron!.pty.openPath(path, path)
      ).then(outcome => {
        if (outcome.status !== 'answered')
          setError('Couldn’t confirm the folder opened. Check Finder.');
      });
    },
    [setError]
  );
  const revealActivePath = useCallback((): boolean => {
    // A coworker's working directory is on another machine; Finder has
    // nothing to open, so the verb falls back to the Project it sits in.
    const target =
      activeSessionTab?.cwd ??
      (activeProject ? projectRootPath(activeProject) : null);
    if (!target) return false;
    revealPath(target);
    return true;
  }, [activeProject, activeSessionTab, revealPath]);
  /**
   * Browser-style close target: the active Agent tab wins; when the active
   * Project has no tabs, the same verb closes that empty Project. Keep this
   * shared by the key layer and menu/palette event so ⌘W never becomes an
   * entry-point-specific contract again.
   */
  const closeActiveItem = useCallback((): boolean => {
    if (activeTab) {
      void requestClose(activeTab.id);
      return true;
    }
    if (activeProject && activeProject.tabs.length === 0) {
      requestProjectClose(activeProject.dir);
      return true;
    }
    return false;
  }, [activeProject, activeTab, requestClose, requestProjectClose]);

  // What a right-click, ⌘K and the close control can do to a tab or Project
  // in this shell: the target command registry runs these
  // (`target-commands.ts`), so every entry point lands on the same function.
  const commandOps = useMemo<TargetCommandOps>(
    () => ({
      closeTab: id => void requestClose(id),
      markUnread: tabId => {
        const tab = projects
          .flatMap(project => project.tabs)
          .find(candidate => candidate.id === tabId);
        if (tab && isSessionTab(tab)) markSessionUnread(tab);
      },
      resumeTab: id => void resumeTab(id),
      cloneTab: (id, target) => void cloneSession(id, target),
      togglePinTab,
      moveTab: (id, delta) => void moveTabWithFeedback(id, delta),
      revealPath,
      openCloud: () => router.push('/cloud'),
      newAgent: dir => void createDraftTab(dir),
      pauseProject: dir => void requestProjectPause(dir),
      resumeProject,
      moveProject: (dir, delta) => void moveProjectWithFeedback(dir, delta),
      closeProject: requestProjectClose,
    }),
    [
      cloneSession,
      createDraftTab,
      markSessionUnread,
      moveProjectWithFeedback,
      moveTabWithFeedback,
      projects,
      requestClose,
      requestProjectClose,
      requestProjectPause,
      resumeProject,
      resumeTab,
      revealPath,
      router,
      togglePinTab,
    ]
  );
  const commandScope = useMemo<TargetCommandScope>(
    () => ({
      ops: commandOps,
      facts: {
        projects,
        pinnedTabId,
        summaries,
        engaged,
        agentNames,
        cloneTargets,
      },
    }),
    [
      agentNames,
      cloneTargets,
      commandOps,
      engaged,
      pinnedTabId,
      projects,
      summaries,
    ]
  );
  // ⌘K's targets: the selected Agent (the Team tile while Team is open, the
  // same subject the recovery verbs use), its Project, and the terminal on
  // screen. A Project with no tabs is still a target.
  const commandSubjects = useMemo<CommandTarget[]>(() => {
    const tab = resumeTargetTab;
    const project = tab
      ? (projects.find(candidate =>
          candidate.tabs.some(item => item.id === tab.id)
        ) ?? null)
      : activeProject;
    const subjects: CommandTarget[] = [];
    if (tab && project) {
      subjects.push(
        isSessionTab(tab)
          ? { kind: 'session', project, tab }
          : { kind: 'coworker', project, tab }
      );
    }
    if (project) subjects.push({ kind: 'project', project });
    if (!teamSelection && tab && isSessionTab(tab) && tab.sessionId) {
      subjects.push({ kind: 'terminal', sessionId: tab.sessionId, link: null });
    }
    return subjects;
  }, [activeProject, projects, resumeTargetTab, teamSelection]);
  useEffect(() => {
    if (ready) {
      publishCommandSubjects({
        subjects: commandSubjects,
        scope: commandScope,
      });
    }
  }, [commandScope, commandSubjects, ready]);
  useEffect(() => resetCommandSubjects, []);

  const commandAvailability = useMemo(() => {
    const activeTabIndex =
      activeProject?.tabs.findIndex(tab => tab.id === activeTab?.id) ?? -1;
    const activeProjectIndex = projects.findIndex(
      project => project.dir === activeProject?.dir
    );
    return deriveWorkspaceCommandAvailability({
      activeProjectName: activeProject?.name ?? null,
      activeProjectPausableCount:
        activeProject?.tabs.filter(
          tab =>
            isSessionTab(tab) &&
            tab.harness !== 'shell' &&
            tab.sessionId !== null
        ).length ?? 0,
      hasLocalProjectRoot: activeProjectRootPath !== null,
      hasActiveTab: activeTab !== null,
      canToggleSplit:
        pinnedTabId !== null ||
        (activeTab !== null && tabIsPinnable(activeTab)),
      canClose:
        activeTab !== null ||
        (!!activeProject && activeProject.tabs.length === 0),
      canMoveTabLeft: activeTabIndex > 0,
      canMoveTabRight:
        activeTabIndex >= 0 &&
        activeTabIndex < (activeProject?.tabs.length ?? 0) - 1,
      canMoveProjectLeft: activeProjectIndex > 0,
      canMoveProjectRight:
        activeProjectIndex >= 0 && activeProjectIndex < projects.length - 1,
      hasAttentionTarget,
      closedSessionCount,
      // Recovery truth, shared by the bar, the chords, and the ⌘K rows
      // (D36/D47) — one derivation, so no surface can offer a scope the
      // others do not have.
      resumableAgents: readyAgents,
      activeProjectResumableAgents: activeProjectReadyAgents,
      activeTabCanResume: resumeTargetCanResume,
    });
  }, [
    activeProject,
    activeProjectReadyAgents,
    activeProjectRootPath,
    activeTab,
    closedSessionCount,
    resumeTargetCanResume,
    hasAttentionTarget,
    pinnedTabId,
    projects,
    readyAgents,
  ]);
  useEffect(() => {
    if (ready) publishWorkspaceCommandAvailability(commandAvailability);
  }, [commandAvailability, ready]);
  // Unmount reset: the availability snapshot is module-global truth for the
  // native menu — it must not outlive the workspace that published it
  // (tenant switch to Demo unmounts this client via WorkspaceScopeGate).
  useEffect(() => resetWorkspaceCommandAvailability, []);
  const visibleKeyHints = KEY_HINTS.filter(
    hint =>
      !hint.command || commandAvailability.commands[hint.command].available
  );
  const confirmProjectClose = useCallback(() => {
    if (!projectCloseConfirm) return;
    const project = projects.find(
      candidate => candidate.dir === projectCloseConfirm.dir
    );
    setProjectCloseConfirm(null);
    if (!project) return;
    for (const tab of project.tabs) {
      const reason = closeBlocked(tab.id);
      if (reason) {
        setError(reason);
        return;
      }
    }
    // Mark the group first: once the optimistic tab removals make it empty,
    // the Project exits immediately instead of entering the auto-close grace.
    requestProjectExit(project.dir);
    for (const tab of project.tabs) void requestClose(tab.id, true);
  }, [
    projectCloseConfirm,
    projects,
    requestClose,
    requestProjectExit,
    closeBlocked,
    setError,
  ]);
  const cancelProjectClose = useCallback(
    () => setProjectCloseConfirm(null),
    []
  );
  const settleCloseConfirm = useCallback(() => {
    setCloseConfirm(null);
    requestAnimationFrame(() =>
      window.dispatchEvent(new CustomEvent(FOCUS_ACTIVE_TERMINAL_EVENT))
    );
  }, []);
  // ⌘T (D24): a new tab, instantly — draft in the active Project, or the
  // Project chooser when nothing is open
  const newDraftTab = useCallback(() => {
    if (!activeProject || projectRootPath(activeProject) === null) {
      summonProjectOpener();
      return false;
    }
    if (!createDraftTab()) {
      summonProjectOpener();
      return false;
    }
    return true;
  }, [activeProject, createDraftTab, summonProjectOpener]);

  // palette-issued workspace verbs (close/overview live here; the rest are
  // handled by the state hook and the tab strip)
  const onCloseActive = useEffectEvent(() => void closeActiveItem());
  const onCloseActiveProject = useEffectEvent(() => void closeActiveProject());
  const onRevealActivePath = useEffectEvent(() => void revealActivePath());
  const onReopenClosedSession = useEffectEvent(
    (durableSessionId: string) => void reopenClosedSession(durableSessionId)
  );
  useEffect(() => {
    const closeActive = () => onCloseActive();
    const closeActiveProjectNow = () => onCloseActiveProject();
    const revealActivePathNow = () => onRevealActivePath();
    const onReopenClosed = (e: Event) => {
      const durableSessionId = (e as CustomEvent<{ durableSessionId?: string }>)
        .detail?.durableSessionId;
      if (durableSessionId) onReopenClosedSession(durableSessionId);
    };
    window.addEventListener(REOPEN_CLOSED_EVENT, onReopenClosed);
    window.addEventListener(CLOSE_ACTIVE_EVENT, closeActive);
    window.addEventListener(CLOSE_ACTIVE_PROJECT_EVENT, closeActiveProjectNow);
    window.addEventListener(REVEAL_ACTIVE_PATH_EVENT, revealActivePathNow);
    return () => {
      window.removeEventListener(REOPEN_CLOSED_EVENT, onReopenClosed);
      window.removeEventListener(CLOSE_ACTIVE_EVENT, closeActive);
      window.removeEventListener(
        CLOSE_ACTIVE_PROJECT_EVENT,
        closeActiveProjectNow
      );
      window.removeEventListener(REVEAL_ACTIVE_PATH_EVENT, revealActivePathNow);
    };
  }, []);

  // Native Session menu requests survive a route transition; the shortcut
  // itself calls the same action directly below. Wait for restored workspace
  // state before consuming the pending request so startup cannot overwrite it.
  const reopenLastClosedNow = useEffectEvent(
    () => void reopenLastClosedSession()
  );
  useEffect(() => {
    if (!ready) return;
    const onReopenLastClosed = () => {
      consumePendingReopenLastClosed();
      reopenLastClosedNow();
    };
    window.addEventListener(REOPEN_LAST_CLOSED_EVENT, onReopenLastClosed);
    if (consumePendingReopenLastClosed()) reopenLastClosedNow();
    return () =>
      window.removeEventListener(REOPEN_LAST_CLOSED_EVENT, onReopenLastClosed);
  }, [ready]);

  const activeSessionLive = !!activeSessionTab?.sessionId;
  const shortcutActions = useMemo<WorkspaceShortcutActions>(() => {
    const focusTerminal = () => {
      window.dispatchEvent(new CustomEvent(FOCUS_ACTIVE_TERMINAL_EVENT));
      return activeSessionLive;
    };
    return {
      launchShell: () =>
        commandAvailability.commands['launch-shell'].available
          ? launchHere('shell')
          : false,
      newProject: () => {
        summonProjectOpener();
        return true;
      },
      closeActive: () => {
        return closeActiveItem();
      },
      reopenClosed: () =>
        commandAvailability.commands['reopen-closed-tab'].available
          ? reopenLastClosedSession()
          : false,
      selectIndex: selectProject,
      selectTabOrdinal: selectTabByOrdinal,
      cycle: delta => {
        const teamAnchor = overviewOpen ? teamSelectionRef.current : null;
        const next = cycleTab(
          delta,
          overviewOpen
            ? {
                displayed: teamDisplayedProjects,
                anchor: teamAnchor ?? undefined,
              }
            : undefined
        );
        if (!next) return false;
        if (teamAnchor) publishTeamSelection(next);
        return true;
      },
      moveTab: delta => moveTabWithFeedback(activeTab?.id ?? null, delta),
      moveProject: delta => moveProjectWithFeedback(activeProjectDir, delta),
      newAgent: () => {
        // same summon the palette uses: expands + focuses the composer, or
        // opens the Project chooser first when nothing is open
        window.dispatchEvent(new CustomEvent(FOCUS_AGENT_COMPOSER_EVENT));
        return true;
      },
      jumpAttention: () => {
        // The chord belongs to the workspace even when the strict visible
        // queue is empty. Consume it so Chromium or a parent navigation
        // layer cannot reinterpret ⌘J — but SAY so, because a key that
        // silently does nothing is indistinguishable from a broken one
        // (D44; the operator hit exactly this against a visible marker).
        if (!jumpAttentionQueue()) {
          announceWorkspace(
            attentionJumpTargets.length === 0
              ? 'No outstanding requests or unread results'
              : 'Already on the only attention target'
          );
        }
        return true;
      },
      // Recovery chords consume their keystroke either way and SAY why when
      // there is nothing to resume (D44/D51): a chord that silently does
      // nothing is indistinguishable from one that is broken — and after a
      // relaunch "did my agents come back?" is exactly the open question.
      resumeActiveAgent: () => {
        if (!resumeActiveAgentNow()) {
          announceWorkspace(
            activeTab
              ? SESSION_RESUME_UNAVAILABLE.agent
              : SESSION_RESUME_UNAVAILABLE.noSelection
          );
        }
        return true;
      },
      resumeParkedScope: () => {
        if (!resumeParkedScopeNow()) {
          announceWorkspace(SESSION_RESUME_UNAVAILABLE.scope);
        }
        return true;
      },
      activateCommandAltitude: target => {
        activateCommandAltitude(target);
        return true;
      },
      openPalette: () => {
        openCommandPalette();
        return true;
      },
      openHelp: () => {
        openHelpModal();
        return true;
      },
      focusTerminal,
      toggleFocus: () => {
        const inTerminal = !!document.activeElement?.closest(
          '.xterm-helper-textarea'
        );
        if (!inTerminal) return focusTerminal();
        // The strip keeps overflow-evicted chips in the DOM as inert
        // (D42), and focus() on an inert subtree is a spec-mandated no-op
        // — the first focusable CHROME element must skip them or F6 goes
        // silently dead.
        const target = Array.from(
          chromeRef.current?.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled])'
          ) ?? []
        ).find(element => !element.closest('[inert]'));
        target?.focus();
        return !!target;
      },
      togglePin,
      // ⌘B (S12): the roadmap lives at the Sessions altitude — summon it
      // there focused, from anywhere
      toggleRoadmap: () =>
        commandAvailability.commands['open-roadmap'].available
          ? summonRoadmap()
          : false,
      renameActive: () => {
        if (!activeTab) return false;
        requestTabRename();
        return true;
      },
    };
  }, [
    activeTab,
    activeProjectDir,
    activeSessionLive,
    announceWorkspace,
    attentionJumpTargets.length,
    commandAvailability,
    summonRoadmap,
    launchHere,
    closeActiveItem,
    reopenLastClosedSession,
    selectProject,
    cycleTab,
    overviewOpen,
    teamDisplayedProjects,
    publishTeamSelection,
    selectTabByOrdinal,
    moveTabWithFeedback,
    moveProjectWithFeedback,
    jumpAttentionQueue,
    resumeActiveAgentNow,
    resumeParkedScopeNow,
    togglePin,
    activateCommandAltitude,
    openCommandPalette,
    openHelpModal,
    summonProjectOpener,
  ]);
  useWorkspaceShortcuts(shortcutActions, inElectron);

  if (!mounted) return null;

  if (!inElectron) {
    return (
      <div className="flex h-full items-center justify-center p-8">
        <div
          className="max-w-md rounded border p-6 text-center"
          style={{
            borderColor: HUD.strokeSoft,
            background: HUD.bg.panelFill,
          }}
        >
          <p
            className="font-display text-lg font-semibold"
            style={{ color: HUD.text }}
          >
            Terminal Workspace
          </p>
          <p className="mt-2 font-mono text-sm" style={{ color: HUD.textDim }}>
            Live terminal sessions run in the Exawatt desktop app. Launch it
            with <span style={{ color: HUD.textMono }}>pnpm electron:dev</span>.
          </p>
        </div>
      </div>
    );
  }

  if (workspaceLoadFailure) {
    return (
      <WorkspaceStorageRecovery
        failure={workspaceLoadFailure}
        onRetry={retryWorkspaceLoad}
      />
    );
  }

  const allTabs = projects.flatMap(g =>
    g.tabs.map(t => ({ tab: t, dir: g.dir }))
  );
  const shownIncarnation = nextShownIncarnations(
    shownIncarnations,
    allTabs,
    !!activeProject && font !== null
  );
  if (shownIncarnation !== shownIncarnations) {
    setShownIncarnations(shownIncarnation);
  }

  // split view (S2, reworked D26): the pinned tab renders RIGHT beside the
  // driven content LEFT. The pin follows the TAB — a pinned pane survives
  // its session's exit (retained scrollback + restore bar) so the operator
  // actually sees the watched agent finish. The driven side is whatever
  // would render full-screen without the pin: a live pane, a stopped tab,
  // the ⌘T draft page, or the empty-Project composer. The companion (last
  // active non-pinned tab) keeps the split up while the keyboard sits in
  // the pinned pane — a click must never collapse the split (you could
  // not even copy text out of the watched pane otherwise).
  const companion =
    activeTab && activeTab.id !== pinnedTabId ? activeTab.id : companionTabId;
  if (companion !== companionTabId) setCompanionTabId(companion);
  const stage = resolveStageLayout({
    entries: allTabs,
    activeTabId: activeTab?.id ?? null,
    emptyProjectStage:
      !!activeProject &&
      activeProjectRootPath !== null &&
      activeProject.tabs.length === 0,
    pinnedTabId,
    companionTabId: companion,
  });
  const activeProjectExiting = !!(
    activeProject && exitingProjectDirs.has(activeProject.dir)
  );

  // ONE new-Agent surface, ONE React element (BUG-041) — see
  // `resolveComposerSlot`, which owns the rule and its identity.
  const composerSlot = resolveComposerSlot({
    entries: allTabs,
    stage,
    activeProjectDir: activeProject?.dir ?? null,
    draftDiscards,
  });
  const composerProject = composerSlot
    ? (projects.find(project => project.dir === composerSlot.dir) ?? null)
    : null;
  const composerTab = composerSlot?.tab ?? null;

  // The directory the workspace is standing in (BUG-041 residual). The empty-Project
  // stage knows it before any tab exists, which is what lets the chrome row
  // hold its height across the moment a draft intent materialises the tab —
  // the 37px drop BUG-041 measured and left. A draft's cwd IS the Project's
  // dir, so the row's text does not change across that hand-off either.
  const contextPath =
    activeSessionTab?.cwd ??
    (composerSlot && composerProject ? projectRootPath(composerProject) : null);
  /**
   * What the context row says when a coworker is active. It has no directory
   * on this machine, so the row states where the work actually runs: the
   * source, and the Project the mapping put it in. Same row, same height —
   * this row's height is load-bearing over the terminal pane, so the two
   * kinds of tab must never make it appear and disappear.
   */
  const contextCoworker = activeRemoteTab
    ? [activeRemoteTab.title, activeRemoteTab.projectLabel]
        .filter(part => part.trim().length > 0)
        .join(' · ')
    : null;
  // The first-run Start screen is an answer about a LOADED workspace: it
  // shows only once hydration is ready and no Project is open (BUG-361).
  const stageSurface = workspaceStageSurface(hydration, !!activeProject);
  /** There is a live pane behind the composer/record to send focus to. */
  const focusableTerminal =
    !!activeSessionTab && activeSessionTab.lifecycle !== 'draft';

  return (
    <div
      className="relative flex h-full flex-col"
      style={{ background: HUD.bg.void }}
    >
      <p
        key={workspaceStatus.sequence}
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {workspaceStatus.message}
      </p>
      <div
        data-workspace-underlay
        inert={overviewOpen}
        aria-hidden={overviewOpen || undefined}
        className="flex min-h-0 flex-1 flex-col"
      >
        {/* project groups + tabs + launch controls */}
        <div
          ref={chromeRef}
          data-workspace-chrome
          className="relative flex shrink-0 items-start gap-2 border-b px-3 py-2"
          style={{
            borderColor: HUD.strokeFaint,
            background: HUD.bg.deep,
          }}
        >
          {/* the strip wraps INSIDE its own flex-1 box (D24): the controls
              stay pinned to the first row instead of dropping below */}
          <div className="min-w-0 flex-1">
            <TabStrip
              projects={projects}
              activeDir={activeProject?.dir ?? null}
              pinnedTabId={pinnedTabId}
              summaries={summaries}
              agentNames={agentNames}
              attention={mergedAttention}
              activity={activity}
              engaged={engaged}
              delegation={delegation}
              commands={commandOps}
              cloneTargets={cloneTargets}
              onSelectProject={selectProject}
              onSelectTab={selectTab}
              onRenameTab={renameTab}
              onRenameProject={renameProject}
              onSetProjectColor={setProjectColor}
              feedbackEnabled={feedbackEnabled}
              onRateContext={submitContextRating}
              onReorderTab={(tabId, targetTabId, place) =>
                void reorderTab(tabId, targetTabId, place)
              }
              onReorderProject={(dir, targetDir, place) =>
                void reorderProject(dir, targetDir, place)
              }
              exitingProjectDirs={exitingProjectDirs}
              dormantProjectDirs={dormantProjectDirs}
            />
          </div>
          {activeProject &&
          activeProjectRootPath !== null &&
          activeProject.tabs.length > 0 ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-composer-toggle
              aria-label="New Agent"
              title={`New agent in ${activeProject.name} (⌘T)`}
              onClick={() => newDraftTab()}
              className="shrink-0 font-mono text-chrome-title!"
            >
              <Plus className="h-3.5 w-3.5" />
              New Agent
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => summonProjectOpener()}
              className="shrink-0 font-mono text-chrome-title!"
            >
              <FolderOpen className="h-3.5 w-3.5" />
              Open Project
            </Button>
          )}
          <button
            type="button"
            aria-label={
              notificationsEnabled
                ? 'Disable attention notifications'
                : 'Enable attention notifications'
            }
            aria-pressed={notificationsEnabled}
            data-attention-notifications
            title={
              notificationsEnabled
                ? 'Attention notifications enabled'
                : 'Attention notifications disabled'
            }
            onClick={toggleNotifications}
            className="grid h-7 w-7 shrink-0 place-items-center rounded border outline-none hover:bg-hud-fill-hi focus-visible:ring-1 focus-visible:ring-hud-cyan"
            style={{
              color: notificationsEnabled ? HUD.amber : HUD.textDim,
              borderColor: notificationsEnabled
                ? withThemeAlpha(HUD.amber, 0.42)
                : HUD.strokeSoft,
            }}
          >
            {notificationsEnabled ? (
              <Bell className="h-3.5 w-3.5" />
            ) : (
              <BellOff className="h-3.5 w-3.5" />
            )}
          </button>
        </div>

        {stoppedAgentCount > 0 && !resumeNoticeDismissed && (
          <ResumeRecoveryBar
            readyAgents={readyAgents}
            previouslyRunningCount={restartRecoveryTabs(projects).length}
            onResumePreviouslyRunning={resumePreviousRunning}
            reconnectableAgentCount={reconnectableAgentCount}
            activeProjectName={activeProject?.name ?? null}
            activeProjectReadyCount={activeProjectReadyCount}
            activeTabCanResume={activeTabCanResume}
            progress={resumeBatchProgress}
            onResumeActiveTab={() => {
              if (activeTab) void resumeTab(activeTab.id);
            }}
            onResumeActiveProject={() => {
              if (activeProject) resumeProject(activeProject.dir);
            }}
            onResumeAll={resumeAll}
            onDismiss={() => setResumeNoticeDismissed(true)}
          />
        )}

        {/* middle band: [context bar + errors + stage] beside the roadmap
          rail (ENG-017). The stage width changes ONCE when the rail mode
          flips (single xterm fit) — only rail CONTENTS animate, per the
          ENG-015 S3 reflow rule. On narrow windows the rail overlays. */}
        <div className="relative flex min-h-0 flex-1">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {/* BUG-041's residual, taken. This row used to render
                only with an active tab, so materialising the first draft
                dropped the composer 41px — and the pane under it by the same
                41px, resizing every terminal — on the launcher's
                highest-frequency path. The row now states the DIRECTORY the
                workspace is
                standing in, which the empty-Project stage knows before any tab
                exists: it is there from the moment the Project opens, holds
                its own height across the hand-off, and gains the Session's
                goal, roadmap chip and terminal focus when there is a Session
                to describe. Nothing is removed and nothing moves.

                Height is the load-bearing property here — `min-h-9` on a row
                above the terminal pane, so a shift resizes every xterm — which
                is why `eval:workspace:chrome` gates this file. */}
            {(contextPath !== null || contextCoworker !== null) && (
              <div
                data-active-session-context
                className="flex min-h-9 shrink-0 items-center gap-2 border-b px-3 py-1.5"
                style={{
                  borderColor: HUD.divider,
                  background: HUD.bg.panelFill,
                }}
              >
                {contextCoworker !== null ? (
                  <>
                    <Server
                      className="h-3.5 w-3.5 shrink-0"
                      style={{ color: HUD.textDim }}
                    />
                    <span
                      data-active-coworker
                      className="min-w-0 shrink truncate font-mono text-chrome-label"
                      title={contextCoworker}
                      tabIndex={0}
                      style={{ color: HUD.textMono }}
                    >
                      {contextCoworker}
                    </span>
                  </>
                ) : (
                  <>
                    <FolderOpen
                      className="h-3.5 w-3.5 shrink-0"
                      style={{ color: HUD.textDim }}
                    />
                    <span
                      data-active-session-path
                      className="min-w-0 shrink truncate font-mono text-chrome-label"
                      title={contextPath ?? ''}
                      tabIndex={0}
                      style={{ color: HUD.textMono }}
                    >
                      {middleTruncatePath(contextPath ?? '')}
                    </span>
                  </>
                )}
                {activeSessionTab && activeItemChip && (
                  <button
                    type="button"
                    data-active-roadmap-item={activeItemChip.item.id}
                    title={`working on ${activeItemChip.item.title} · open in roadmap`}
                    onClick={() => summonRoadmap(activeItemChip.item.id)}
                    className="shrink-0 rounded border px-1.5 py-px font-mono text-chrome-meta outline-none hover:bg-hud-fill-hi focus-visible:ring-1 focus-visible:ring-hud-cyan"
                    style={{
                      color: activeProject?.color ?? HUD.textMono,
                      borderColor: withThemeAlpha(
                        activeProject?.color ?? PROJECT_PALETTE[0],
                        0.33
                      ),
                      borderStyle:
                        activeItemChip.chip.method === 'inferred'
                          ? 'dashed'
                          : 'solid',
                    }}
                  >
                    {activeItemChip.item.declaredId ??
                      activeItemChip.item.title}
                  </button>
                )}
                {activeSessionTab &&
                  (reentryRecap &&
                  activeSessionTab.sessionId === reentryRecap.id ? (
                    <ReentryRecapLine
                      recap={reentryRecap}
                      onExpire={dismissReentryRecap}
                    />
                  ) : (
                    // durable-Session goal (D21): a stopped tab still answers
                    // "what was this session driving toward?"
                    summaries[activeSessionTab.durableSessionId] && (
                      <span
                        className="line-clamp-2 min-w-0 flex-1 border-l pl-3 text-sm leading-5"
                        style={{
                          color: HUD.textDim,
                          borderColor: HUD.strokeFaint,
                        }}
                      >
                        {summaries[activeSessionTab.durableSessionId]}
                      </span>
                    )
                  ))}
                {activeSessionTab &&
                  activeSessionTab.harness !== 'shell' &&
                  activeSessionTab.lifecycle !== 'draft' && (
                    <LiveSessionModelControl
                      key={activeSessionTab.id}
                      tab={activeSessionTab}
                      busy={
                        !!(
                          activeSessionTab.sessionId &&
                          (activity[activeSessionTab.sessionId] ||
                            sessionDelegationBusy(
                              delegation[activeSessionTab.sessionId]
                            ) ||
                            delegation[activeSessionTab.sessionId]?.blockedOn ||
                            (attention[activeSessionTab.sessionId] &&
                              attention[activeSessionTab.sessionId]?.kind !==
                                'turn-end'))
                        )
                      }
                      change={changeSessionModel}
                    />
                  )}
                {/* Shown only where there is a terminal to focus: a draft's
                    pane is the composer, so this control had nothing to
                    address. It keeps its box either way — the button is the
                    tallest thing in the row, and letting it come and go would
                    trade the 37px drop for a 4px one. */}
                <button
                  type="button"
                  aria-label="Focus active terminal"
                  title="Focus active terminal"
                  aria-hidden={!focusableTerminal}
                  tabIndex={focusableTerminal ? undefined : -1}
                  onClick={() =>
                    window.dispatchEvent(
                      new CustomEvent(FOCUS_ACTIVE_TERMINAL_EVENT)
                    )
                  }
                  className={`grid h-7 w-7 shrink-0 place-items-center rounded outline-none hover:bg-hud-fill-hi focus-visible:ring-1 focus-visible:ring-hud-cyan ${
                    focusableTerminal ? '' : 'invisible pointer-events-none'
                  }`}
                  style={{ color: HUD.textDim }}
                >
                  <SquareTerminal className="h-4 w-4" />
                </button>
              </div>
            )}

            {/* launch errors (missing/bad dir, worktree or spawn failures) */}
            {error && (
              <div
                role="alert"
                className="flex shrink-0 items-center justify-between gap-3 border-b px-3 py-1.5 font-mono text-xs"
                style={{
                  color: HUD.red,
                  borderColor: withThemeAlpha(HUD.red, 0.35),
                  background: withThemeAlpha(HUD.red, 0.08),
                }}
              >
                <span>{error}</span>
                <button
                  onClick={() => setError(null)}
                  aria-label="Dismiss error"
                  className="px-1 outline-none focus-visible:ring-1 focus-visible:ring-hud-red"
                >
                  ×
                </button>
              </div>
            )}

            {/* panes: ALL tabs stay mounted (sessions keep streaming across
          project switches); exactly one is visible (two in a split).
          Terminals are born with the EFFECTIVE font, so rendering waits for
          settings.json to resolve (one local IPC) */}
            <div
              ref={panesRef}
              data-workspace-stage
              // Hydration has landed: the saved layout is restored, live
              // Sessions are adopted, and saves are ungated. The stage renders
              // before that, so a keyboard verb that needs a Project, or a
              // layout write, waits for this instead (BUG-221).
              data-workspace-ready={ready || undefined}
              data-project-exiting={activeProjectExiting || undefined}
              className={`relative min-h-0 flex-1 origin-center transition-[transform,opacity] duration-300 [transition-timing-function:cubic-bezier(0.16,1,0.3,1)] motion-reduce:scale-100 motion-reduce:transition-opacity ${
                overviewOpen ? 'scale-[0.975] opacity-35' : ''
              }`}
            >
              {stageSurface === 'loading' ? (
                <WorkspaceLoading />
              ) : stageSurface === 'start' ? (
                <StartScreen
                  connectSupported={
                    inElectron && !!window.electron?.connectedSources
                  }
                  onOpenSuggestion={openSuggestion}
                  onOpenAllSuggestions={openAllSuggestions}
                  onBrowse={() => void browseFromStart()}
                  onImport={() => void importFromStart()}
                  onConnect={() => summonProjectOpener('connect')}
                />
              ) : (
                <>
                  {/* every tab renders through ONE per-state pane path
                    (D26): live panes stay mounted whatever is active —
                    including an empty Project's composer — and a stopped,
                    draft, or resuming tab renders wherever the layout
                    puts it (full, driven-left, or watched-right), not
                    only as a full-stage overlay of the active tab. */}
                  {font !== null &&
                    allTabs.map(({ tab, dir }) => {
                      const layout = stage.layoutFor(tab.id);
                      if (isRemoteAgentTab(tab)) {
                        // A coworker's pane is its conversation, never a
                        // terminal: there is no local process to attach to,
                        // and no scrollback of Exawatt's to keep alive. It
                        // stays mounted like every other live pane (D26),
                        // because the pane IS where the operator's draft,
                        // undelivered outbox and read transcript live; it
                        // used to mount only while visible, so ⌘2 then ⌘1
                        // threw all three away (BUG-148).
                        return (
                          <WorkspacePaneBoundary key={tab.id} layout={layout}>
                            <RemoteAgentPane
                              layout={layout}
                              onActivate={
                                tab.id !== activeTab?.id
                                  ? () => selectTab(dir, tab.id)
                                  : undefined
                              }
                              onApproveWriteAccess={approveSourceWriteAccess}
                              onReconnect={reconnectSource}
                              onRequestWriteAccess={requestSourceWriteAccess}
                              roster={remoteRoster}
                              tab={tab}
                            />
                          </WorkspacePaneBoundary>
                        );
                      }
                      const incarnation =
                        tab.unconfirmedStart || tab.unconfirmedClose
                          ? null
                          : (tab.sessionId ??
                            shownIncarnation.get(tab.id) ??
                            null);
                      if (incarnation) {
                        // The terminal a Session died in stays on screen
                        // (decision 0042): same key, same position, so React
                        // keeps the xterm and its buffer across the exit.
                        const ended = tab.sessionId === null;
                        return (
                          <WorkspacePaneBoundary key={tab.id} layout={layout}>
                            <TerminalPane
                              key={incarnation}
                              sessionId={incarnation}
                              cwd={tab.cwd}
                              active={tab.id === activeTab?.id}
                              layout={layout}
                              font={font}
                              onActivate={() => selectTab(dir, tab.id)}
                            />
                            {ended && layout !== 'hidden' && (
                              <div
                                data-pane={layout}
                                data-pane-ended={tab.id}
                                className={`${PANE_TOP_CLASS[layout]} z-10`}
                                onMouseDown={
                                  tab.id !== activeTab?.id
                                    ? () => selectTab(dir, tab.id)
                                    : undefined
                                }
                              >
                                <SessionRestorePanel
                                  tab={tab}
                                  onResumeTab={resumeTab}
                                />
                              </div>
                            )}
                          </WorkspacePaneBoundary>
                        );
                      }
                      if (layout === 'hidden') return null;
                      // a draft's pane IS the composer, and the composer is
                      // the single slot below (BUG-041)
                      if (
                        tab.lifecycle === 'draft' &&
                        sessionTabSource(tab).harness
                      )
                        return null;
                      const project = projects.find(p => p.dir === dir);
                      if (!project) return null;
                      return (
                        <WorkspacePaneBoundary key={tab.id} layout={layout}>
                          <div
                            data-pane={layout}
                            className={LAYOUT_CLASS[layout]}
                            style={
                              layout === 'right'
                                ? {
                                    borderLeft: `1px solid ${HUD.strokeSoft}`,
                                  }
                                : undefined
                            }
                            onMouseDown={
                              tab.id !== activeTab?.id
                                ? () => selectTab(dir, tab.id)
                                : undefined
                            }
                          >
                            {tab.unconfirmedClose ? (
                              <PaneRetry
                                message={
                                  tab.unconfirmedClose !== true
                                    ? 'The Session stopped. Try again to finish discarding it.'
                                    : 'Couldn’t confirm the stop.'
                                }
                                retry={() => void requestClose(tab.id)}
                              />
                            ) : tab.unconfirmedStart ? (
                              <PaneRetry
                                message={
                                  tab.unconfirmedStart.kind === 'launch'
                                    ? 'Still starting. Check this Session again.'
                                    : 'Still resuming. Check this Session again.'
                                }
                                retry={() => {
                                  if (tab.unconfirmedStart?.kind === 'launch')
                                    void launch(tab.unconfirmedStart.request);
                                  else void resumeTab(tab.id);
                                }}
                              />
                            ) : tab.resumeState === 'resuming' ? (
                              <p
                                className="absolute inset-0 flex items-center justify-center text-sm"
                                style={{ color: HUD.textDim }}
                              >
                                {sessionLifecyclePresentation(tab).line}
                              </p>
                            ) : (
                              <div className="absolute inset-0 flex min-h-0 flex-col">
                                <SessionRestorePanel
                                  tab={tab}
                                  onResumeTab={resumeTab}
                                />
                                <PausedAgentRecord
                                  tab={tab}
                                  summary={summaries[tab.durableSessionId]}
                                />
                              </div>
                            )}
                          </div>
                        </WorkspacePaneBoundary>
                      );
                    })}
                  {/* the new-Agent surface: the ⌘T draft tab's pane once one
                    exists, the empty Project's stage before that, and the
                    driven side of a split when something is pinned (D26).
                    ONE element across all three, keyed by the draft it is
                    composing, so the tab materialising under the operator's
                    hands reconciles instead of remounting (BUG-041). */}
                  {composerSlot && composerProject && (
                    <div
                      key={composerSlot.key}
                      data-pane={composerSlot.layout}
                      data-empty-project-exiting={
                        (!composerTab && activeProjectExiting) || undefined
                      }
                      className={`${LAYOUT_CLASS[composerSlot.layout]} origin-left transition-[transform,opacity] duration-[240ms] [transition-timing-function:cubic-bezier(0.25,1,0.5,1)] motion-reduce:transition-none ${
                        !composerTab && activeProjectExiting
                          ? 'pointer-events-none scale-x-0 opacity-0'
                          : ''
                      }`}
                      onMouseDown={
                        composerTab && composerTab.id !== activeTab?.id
                          ? () => selectTab(composerProject.dir, composerTab.id)
                          : undefined
                      }
                    >
                      <WorkspacePaneBoundary layout="full">
                        <ComposerViewport>
                          <AgentComposer
                            projectDir={composerProject.dir}
                            projectName={composerProject.name}
                            initialSource={
                              composerTab?.draftSource &&
                              isAgentSourceId(composerTab.draftSource)
                                ? composerTab.draftSource
                                : // ENG-046 O3: an empty Project opened from a
                                  // suggestion recommends the harness that
                                  // knows its folder.
                                  !composerTab
                                  ? suggestedSources[composerProject.dir]
                                  : undefined
                            }
                            initialTask={composerTab?.draftTask ?? undefined}
                            initialModel={composerTab?.draftModel ?? undefined}
                            initialEffort={
                              composerTab?.draftEffort ?? undefined
                            }
                            initialWorktree={composerTab?.draftWorktree}
                            initialBranch={
                              composerTab?.draftBranch ?? undefined
                            }
                            initialRoadmapItemId={
                              composerTab?.draftRoadmapItemId ?? undefined
                            }
                            roadmapItems={launchRoadmapItems}
                            onLaunch={opts =>
                              launch(
                                composerTab
                                  ? { ...opts, reuseTabId: composerTab.id }
                                  : opts
                              )
                            }
                            onReopenConversation={durableSessionId =>
                              reopenClosedSession(
                                durableSessionId,
                                composerTab?.id
                              )
                            }
                            onUserInteraction={() =>
                              retainProject(composerProject.dir)
                            }
                            onDraftChange={
                              composerTab
                                ? patch => updateDraft(composerTab.id, patch)
                                : undefined
                            }
                            onDraftIntent={patch => {
                              if (composerTab)
                                updateDraft(composerTab.id, patch);
                              else createDraftTab(composerProject.dir, patch);
                            }}
                          />
                        </ComposerViewport>
                      </WorkspacePaneBoundary>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>

        {/* discoverability (S3): the workspace SHOWS its keys — same pattern
          as the spatial map's bottom legend */}
        <div
          data-key-hints
          className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-t px-3 py-1 font-mono text-chrome-meta"
          style={{
            color: HUD.textDim,
            borderColor: HUD.strokeFaint,
            background: HUD.bg.deep,
          }}
        >
          {visibleKeyHints.map(hint => (
            <WorkspaceKeyHint key={hint.shortcutId} {...hint} />
          ))}
        </div>
      </div>

      {/* Mission Control-style Sessions overview. The obscured workspace
          underlay is inert; shell-level navigation remains reachable. */}
      {overviewOpen && (
        <ExposeOverlay
          roadmapByTab={roadmapByTab}
          projects={projects}
          summaries={summaries}
          agentNames={agentNames}
          consumptionByTab={consumptionByTab}
          goalVisuals={goalVisuals}
          attention={mergedAttention}
          activity={activity}
          engaged={engaged}
          delegation={delegation}
          remoteCoworkers={coworkers}
          activeTabId={activeTab?.id ?? null}
          activeProjectDir={activeProject?.dir ?? null}
          navigationSelection={teamSelection}
          onStartRoadmapAgent={startRoadmapAgent}
          onStartRoadmapRemediation={startRoadmapRemediation}
          onAttachRoadmapSession={attachRoadmapItem}
          onPick={(dir, tabId) => {
            selectTab(dir, tabId);
            closeOverview();
          }}
          onOpenRemoteAgent={openCoworker}
          onSelectionChange={publishTeamSelection}
          onResumeTab={(dir, tabId) => {
            // Resume in place and STAY at Team: the operator asked to reach
            // the verb from here, not to be thrown down an altitude for it.
            selectTab(dir, tabId);
            void resumeTab(tabId);
          }}
          onPickProject={dir => {
            const index = projects.findIndex(project => project.dir === dir);
            if (index >= 0) selectProject(index);
            closeOverview();
          }}
          onClose={closeOverview}
        />
      )}
      <ProjectOpener
        open={projectOpener.open}
        initialRoute={projectOpener.initialRoute}
        importDirectory={projectOpener.importDirectory}
        onOpenSuggestion={openSuggestion}
        onOpenAllSuggestions={openAllSuggestions}
        onOpenChange={projectOpener.onOpenChange}
        workspaceProjects={projects}
        onOpenProject={openProject}
        onImportProjects={importProjects}
        onOpenContextProject={openContextProject}
        onAgentSourceConnected={result => void finishConnectedSource(result)}
      />
      {projectPause.confirmation && (
        <PauseProjectConfirm
          title={projectPause.confirmation.name}
          color={projectPause.confirmation.color}
          activeCount={projectPause.confirmation.activeCount}
          onPause={projectPause.confirmPause}
          onCancel={projectPause.cancelPause}
        />
      )}
      {closeConfirm && (
        <CloseConfirm
          title={closeConfirm.title}
          goal={closeConfirm.goal}
          turn={closeConfirm.turn}
          color={closeConfirm.color}
          onClose={() => {
            const { tabId } = closeConfirm;
            settleCloseConfirm();
            void requestClose(tabId, true);
          }}
          onCancel={settleCloseConfirm}
        />
      )}
      {projectCloseConfirm && (
        <CloseProjectConfirm
          title={projectCloseConfirm.name}
          tabCount={projectCloseConfirm.tabCount}
          workingCount={projectCloseConfirm.workingCount}
          waitingCount={projectCloseConfirm.waitingCount}
          color={projectCloseConfirm.color}
          onClose={confirmProjectClose}
          onCancel={cancelProjectClose}
        />
      )}
      {closeToast && (
        <NoticeLaneItem lane="hint">
          <div data-close-toast>
            <OperationReceipt state="neutral" title={closeToast} />
          </div>
        </NoticeLaneItem>
      )}
    </div>
  );
}
