'use client';

import { markAttentionUnread } from '@exawatt/core';

/**
 * Workspace state (ENG-002 W0.2): project groups keyed by PROJECT
 * DIRECTORY, tabs within them, persistence, and exact-ID resume.
 *
 * Model decisions (operator, 2026-07-02):
 * - one app window; projects are groups inside it (⌘⌥1..9 switches
 *   project, ⌘⇧[/] rotates the GLOBAL tab ring, crossing projects)
 * - launching REQUIRES a project directory (never a silent home default);
 *   the last-used directory is remembered
 * - directory → project resolution happens in the main process (worktrees
 *   map to their main repo), so grouping is consistent everywhere
 * - on app restart, layout restores without spawning. Each agent resumes only
 *   an exact saved provider ID after an explicit operator action; a renderer
 *   reload re-adopts still-live PTYs.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  useSessionScope,
  useSessionScopeRelease,
  useSessionScopedIdSet,
  useSessionScopedMap,
  useSessionScopedRecord,
} from './session-scoped-state';
import { useClosedSessionCount } from './use-closed-session-count';
import type {
  GoalVisual,
  PtyAttention,
  PtyReentryRecap,
  PtySessionRecord,
  SessionDelegation,
} from '@exawatt/core/desktop-bridge';
import {
  attentionForSession,
  isRemoteAgentTab,
  isSessionTab,
  newTabId,
  tabFromPtySession,
  tabIsLive,
  type ObservedExit,
  type Project,
  type SessionTab,
  type WorkspaceLayout,
} from './workspace-state/workspace-model';
import { patchSessionTab, placeTab } from './workspace-state/project-list';
import { RecentProjects } from './workspace-state/recent-projects';
import { SessionOperations } from './workspace-state/session-operations';
import { useWorkspaceProjects } from './workspace-state/use-workspace-projects';
import {
  useWorkspaceHydration,
  type WorkspaceHydration,
} from './workspace-state/use-workspace-hydration';
import { useWorkspacePersistence } from './workspace-state/use-workspace-persistence';
import { useSessionLaunch } from './workspace-state/use-session-launch';
import { useRecentlyClosed } from './workspace-state/use-recently-closed';
import { useSessionRuntime } from './workspace-state/use-session-runtime';
import { useWorkspaceNavigation } from './workspace-state/use-workspace-navigation';
import { useWorkspaceRequests } from './workspace-state/use-workspace-requests';
import { useAttentionFocus } from './workspace-state/use-attention-focus';
import { agentNameRequests } from './workspace-state/agent-name-requests';
import {
  ensureAgentNames,
  renameAgent,
  useAgentNames,
} from '@/lib/agent-names/agent-name-store';
import { harnessCarriesAgentName } from '@exawatt/core';

// The workspace model, its persisted shapes, and its verbs live in
// `workspace-state/`; this module composes them and stays the one entry point
// every caller imports from.
export {
  REVIVE_FAILED,
  applyWorkspaceDraftPatch,
  isRemoteAgentTab,
  isSessionTab,
  projectRootPath,
  remoteAgentGroupDir,
  resumableAgentTabsInProject,
  tabCanResumeAsAgent,
  tabFromPtySession,
  tabIsLive,
  tabNeedsReconnection,
} from './workspace-state/workspace-model';
export type {
  CloseOutcome,
  Project,
  RemoteAgentOpenRef,
  RemoteAgentTab,
  ResumeBatchProgress,
  ResumeState,
  SessionLifecycle,
  SessionTab,
  TabTitleKind,
  WorkspaceDraftPatch,
  WorkspaceTab,
} from './workspace-state/workspace-model';
export {
  dropDetachedRemoteTabs,
  parsePersisted,
} from './workspace-state/persisted-layout';
export type {
  PersistedRemoteAgentTab,
  PersistedSessionTab,
  PersistedTab,
  PersistedV6,
  PersistedV7,
} from './workspace-state/persisted-layout';
export type { LaunchOptions } from './workspace-state/use-session-launch';

export interface WorkspaceStateOptions {
  /** The selected Session is open, rather than underneath Team overview. */
  sessionVisible?: boolean;
  /**
   * Estimated terminal size for NEW sessions (from the pane container).
   * Passing real dimensions at spawn kills the width race: TUIs read the
   * terminal size during init, and a resize sent milliseconds later can
   * land before their WINCH handler exists — leaving them drawn at the
   * 80-col default forever.
   */
  getInitialSize?: () => { cols: number; rows: number } | null;
}

export function useWorkspaceState(options: WorkspaceStateOptions = {}) {
  const sizeRef = useRef(options.getInitialSize);
  const getInitialSize = options.getInitialSize;
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeDir, setActiveDir] = useState<string | null>(null);
  const [lastUsedDir, setLastUsedDir] = useState('');
  /** split view (S2): this tab renders beside the active one ("watch one,
   *  drive one"); null = no split */
  const [pinnedTabId, setPinnedTabId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Where the load stands (BUG-361). `ready` is the one state in which the
   *  layout below is the saved one and may be written back. */
  const [hydration, setHydration] = useState<WorkspaceHydration>({
    status: 'loading',
  });
  const ready = hydration.status === 'ready';
  /**
   * Every store below is keyed by a Session identity and is declared through
   * ONE owner (BUG-037, the renderer half of main's BUG-025). The owner also
   * hands back the ref mirror each store needs, and releases all of them at
   * the single moment the layout stops naming a Session — so a store cannot
   * be born here without a delete site. See `session-scoped-state.ts`.
   */
  const sessionScope = useSessionScope();
  /** goal subtitles keyed by durableSessionId (D21): the goal is durable
   *  Session truth — live updates stream from main, the persisted layout
   *  seeds them back after a restart, stopped tabs keep theirs */
  const [summaries, setSummaries, summariesRef] =
    useSessionScopedRecord<string>(sessionScope);
  /** Goal visuals share the same durable-Session identity and source seam. */
  const [goalVisuals, setGoalVisuals, goalVisualsRef] =
    useSessionScopedRecord<GoalVisual>(sessionScope);
  /** Operator read/request facts keyed by durable Session; live source events
   * reconcile them, while stopped Sessions retain them across restarts. */
  const [attention, setAttention, attentionRef] =
    useSessionScopedRecord<PtyAttention>(sessionScope);
  /** sessions actively producing output right now, keyed by sessionId
   *  (D18: running vs waiting must read at a glance; main is truth) */
  const [activity, setActivity, activityRef] =
    useSessionScopedRecord<boolean>(sessionScope);
  /** sessions ever given work, keyed by sessionId (D22: started vs
   *  unstarted must read at a glance; main is truth — task/resume at
   *  create, first human keystroke, or raised attention) */
  const [engaged, setEngaged, engagedRef] =
    useSessionScopedRecord<boolean>(sessionScope);
  /** harness-reported delegated work, keyed by sessionId (ENG-023). Only
   *  Sessions with children outstanding appear; a missing key means "no
   *  delegated work reported", which covers both a Session with none and a
   *  source that cannot report it. The ref mirror is read by the close path,
   *  which asks about the TURN rather than about bytes: an Agent mid-tool-call
   *  has quiet activity and an open turn. */
  const [delegation, setDelegation, delegationRef] =
    useSessionScopedRecord<SessionDelegation>(sessionScope);
  /** quiet, one-shot S4 catch-up for the session currently being revisited */
  const [reentryRecap, setReentryRecap] = useState<PtyReentryRecap | null>(
    null
  );
  const dismissReentryRecap = useCallback(() => setReentryRecap(null), []);
  const stateRef = useRef<WorkspaceLayout>({
    projects,
    activeDir,
    lastUsedDir,
    pinnedTabId,
  });
  const readyRef = useRef(ready);
  // The verbs below run in handlers, IPC subscriptions and timers; they read
  // the layout of the last commit, synced here before any later effect runs.
  useLayoutEffect(() => {
    sizeRef.current = getInitialSize;
    stateRef.current = { projects, activeDir, lastUsedDir, pinnedTabId };
    readyRef.current = ready;
  });
  // Exits can precede the IPC reply that introduces a replacement runtime.
  // Keep them only for the lifetime of the corresponding operation.
  const operationExitsRef =
    useSessionScopedMap<Record<string, ObservedExit>>(sessionScope);
  /** Durable Session ids parked by the shutdown checkpoint. */
  const shutdownTargetsRef = useSessionScopedIdSet(sessionScope);
  /** Identity can arrive before React has committed a newly launched/restored
   * tab. Retain that event by durable Session id instead of dropping it. */
  const observedIdentitiesRef = useSessionScopedMap<string>(sessionScope);
  /** Durable Sessions this window is launching: main pushes their start
   *  ahead of the answer, and the answer places the tab (BUG-305). */
  const startsInFlightRef = useSessionScopedIdSet(sessionScope);
  const { closedSessionCount, beginPendingClose } =
    useClosedSessionCount(ready);
  // Agent names (ENG-029 C4): main names every launch; this asks it to name
  // what the layout holds without one, which is also how a layout saved
  // before names existed is named on its first read. It runs on every layout
  // change; the store sends a request once while it is in flight and never
  // again once main has skipped it, until that request's inputs change.
  const agentNames = useAgentNames();
  useEffect(() => {
    if (!ready) return;
    const requests = agentNameRequests(projects, agentNames);
    if (requests.length > 0) void ensureAgentNames(requests);
  }, [ready, projects, agentNames]);
  // The single release moment: the layout is the renderer's authority on which
  // Sessions exist, so an identity it has stopped naming is unreachable and is
  // released here — whatever removed the tab, and in both identity spaces.
  //
  // Only Session tabs name a Session. A coworker tab holds neither identity,
  // so it is not part of the question this owner answers; projecting it out
  // here keeps that fact in one place instead of teaching the owner about a
  // second kind of tab it would then have to keep ignoring.
  const sessionScopeLayout = useMemo(
    () =>
      projects.map(project => ({ tabs: project.tabs.filter(isSessionTab) })),
    [projects]
  );
  useSessionScopeRelease(sessionScope, sessionScopeLayout);
  /** durable Project recency (ENG-016 D8) — loaded from the persisted layout,
   *  re-merged on every save so closed Projects survive */
  const [recents] = useState(() => new RecentProjects());
  /** resume, model change, and Project pause in flight, with the exits that
   *  raced their replies */
  const [operations] = useState(() => new SessionOperations(operationExitsRef));

  /**
   * The ONE door selection goes through (BUG-018).
   *
   * Every verb that takes the operator TO a Project or tab goes through here.
   * Each used to carry its own copy of "make this the operator's position",
   * which is why an asynchronous completion could be born asserting one.
   * Operator-driven verbs call this directly; asynchronous ones must first
   * hold a still-current claim from `operatorPosition`
   * (see `src/components/nav/operator-position.ts`).
   *
   * Closing is the one thing that does NOT come through here: it repairs a
   * position the operator himself destroyed, by following the neighbour rule.
   *
   * `tabId` is null for a move that only changes Project (⌘⌥N onto a Project
   * with no tabs), which leaves that Project's own current tab alone.
   */
  const moveOperator = useCallback((dir: string, tabId: string | null) => {
    setActiveDir(dir);
    if (tabId === null) return;
    setProjects(prev =>
      prev.map(g => (g.dir === dir ? { ...g, activeTabId: tabId } : g))
    );
  }, []);

  /**
   * Append a PTY incarnation as a live or stopped tab in its Project.
   *
   * Deliberately does not move the operator. Appending is bookkeeping; going
   * there is a decision, and it belongs to the caller that knows whether the
   * intent authorising it is still current. Mount adoption appends a whole
   * fleet at once and must move nobody: it used to assert selection once per
   * adopted Session, so the LAST one won and a relaunch landed on an
   * arbitrary Agent instead of the tab the layout restored.
   *
   * A Project still always names a current tab while it has one — filling an
   * EMPTY slot says where the operator would land if he ever went there,
   * which moves nobody; overwriting a filled one is a move.
   */
  const addSession = useCallback(
    (
      s: PtySessionRecord,
      tabId?: string,
      roadmapItemId?: string | null,
      initialTask?: string | null
    ) => {
      const tab = tabFromPtySession(
        s,
        tabId ?? newTabId(),
        roadmapItemId ?? null,
        initialTask ?? null
      );
      setProjects(prev =>
        placeTab(prev, { dir: s.projectDir, name: s.projectName }, tab)
      );
      return tab.id;
    },
    []
  );

  /**
   * Patch one Session tab. Deliberately not total over the union: every field
   * it exists to move is a PTY fact, and a coworker tab has none of them. A
   * remote tab reaches this only through a bug, and ignoring it keeps that bug
   * from writing a lifecycle onto someone else's Agent.
   */
  const updateTab = useCallback((tabId: string, patch: Partial<SessionTab>) => {
    setProjects(prev => patchSessionTab(prev, tabId, patch));
  }, []);

  // Explicit assignment is commanded once; every window consumes main's
  // projection. A routine read or stale layout cannot overwrite that choice.
  useEffect(
    () =>
      window.electron?.roadmap?.onSessionAssigned?.(session => {
        setProjects(previous =>
          previous.map(project => ({
            ...project,
            tabs: project.tabs.map(tab =>
              isSessionTab(tab) &&
              tab.durableSessionId === session.durableSessionId &&
              tab.sessionId === session.id
                ? { ...tab, roadmapItemId: session.roadmapItemId ?? null }
                : tab
            ),
          }))
        );
      }),
    []
  );

  /** S13.3 secondary path: attach a running Session to an item locally. */
  const attachRoadmapItem = useCallback(
    (tabId: string, roadmapItemId: string): boolean => {
      const tab = stateRef.current.projects
        .flatMap(project => project.tabs)
        .find(candidate => candidate.id === tabId);
      const assign = window.electron?.roadmap?.assignSession;
      if (
        !tab ||
        !isSessionTab(tab) ||
        !tabIsLive(tab) ||
        !tab.sessionId ||
        !assign
      )
        return false;
      void assign(tab.sessionId, tab.durableSessionId, roadmapItemId)
        .then(session => {
          if (!session)
            setError('The Session is no longer available to attach.');
        })
        .catch(() =>
          setError('Could not attach the Session to that roadmap item.')
        );
      return true;
    },
    [setError]
  );

  const {
    syncProjectIdentity,
    reconcileWithRegistry,
    syncProjectOrder,
    openProject,
    openProjectAt,
    openRemoteAgent,
    openContextProject,
    importProjects,
    importProjectsAt,
    closeProject,
    renameProject,
    setProjectColor,
  } = useWorkspaceProjects({
    stateRef,
    recents,
    setProjects,
    setActiveDir,
    setLastUsedDir,
    setError,
    moveOperator,
  });

  // ---- mount: adopt live sessions, restore ended layout without spawning ----
  const { retryWorkspaceLoad } = useWorkspaceHydration({
    stateRef,
    observedIdentitiesRef,
    startsInFlightRef,
    operations,
    recents,
    setProjects,
    setActiveDir,
    setLastUsedDir,
    setPinnedTabId,
    setHydration,
    setSummaries,
    setGoalVisuals,
    setAttention,
    setActivity,
    setEngaged,
    setDelegation,
    setReentryRecap,
    addSession,
    reconcileWithRegistry,
  });

  // ---- persistence: debounced, on unmount, and at the shutdown checkpoint ----
  const keepResumable = useCallback((tabIds: readonly string[]) => {
    setProjects(prev =>
      tabIds.reduce(
        (projects, tabId) =>
          patchSessionTab(projects, tabId, { resumeAfterRestart: true }),
        prev
      )
    );
  }, []);
  useWorkspacePersistence({
    projects,
    activeDir,
    lastUsedDir,
    pinnedTabId,
    summaries,
    goalVisuals,
    attention,
    attentionRef,
    ready,
    readyRef,
    stateRef,
    recents,
    summariesRef,
    goalVisualsRef,
    shutdownTargetsRef,
    keepResumable,
  });

  // ---- verbs ----
  const { launch, cloneSession, launchHere, createDraftTab, updateDraft } =
    useSessionLaunch({
      stateRef,
      sizeRef,
      summariesRef,
      engagedRef,
      observedIdentitiesRef,
      startsInFlightRef,
      addSession,
      moveOperator,
      syncProjectIdentity,
      setProjects,
      setError,
      setLastUsedDir,
    });
  const {
    draftDiscards,
    closeTab,
    reopenClosedSession,
    reopenLastClosedSession,
    listClosedSessions,
  } = useRecentlyClosed({
    stateRef,
    readyRef,
    operations,
    summariesRef,
    engagedRef,
    activityRef,
    delegationRef,
    beginPendingClose,
    moveOperator,
    setProjects,
    setPinnedTabId,
    setSummaries,
    setError,
  });
  const {
    resumeBatchProgress,
    resumeTab,
    changeSessionModel,
    pauseProject,
    resumePreviousRunning,
    resumeAll,
    resumeProject,
  } = useSessionRuntime({
    attentionRef,
    stateRef,
    sizeRef,
    operations,
    summariesRef,
    updateTab,
    setError,
  });
  const {
    selectProject,
    selectTab,
    activateSession,
    cycleTab,
    selectTabByOrdinal,
    selectExistingTab,
    moveTab,
    moveProject,
    reorderTab,
    reorderProject,
    togglePin,
    togglePinTab,
  } = useWorkspaceNavigation({
    stateRef,
    moveOperator,
    syncProjectOrder,
    setProjects,
    setPinnedTabId,
  });

  const activeProject = projects.find(g => g.dir === activeDir) ?? null;
  /** The operator's rename. An Agent's name is main's (ENG-029 C4): the
   *  rename goes there, and every surface and the bus read it back; a
   *  refusal resolves its reason for the editor to show. A shell keeps a
   *  title, persisted with the layout and mirrored to main for Fleet.
   *
   *  A coworker is not renamed here. Its name is its source's, carried
   *  through the projection mapping, so an Exawatt-local override would be a
   *  second name for the same worker that the source never hears about;
   *  renaming lives with the mapping, in Connect and source detail. */
  const renameTab = useCallback(
    async (tabId: string, title: string): Promise<string | null> => {
      const next = title.trim();
      if (!next) return null;
      const tab = stateRef.current.projects
        .flatMap(g => g.tabs)
        .find(t => t.id === tabId);
      if (!tab || isRemoteAgentTab(tab)) return null;
      if (tab.lifecycle !== 'draft' && harnessCarriesAgentName(tab.harness)) {
        const result = await renameAgent(tab.durableSessionId, next);
        return result.ok ? null : result.reason;
      }
      updateTab(tabId, { title: next, titleKind: 'operator' });
      if (tab.sessionId) {
        void window.electron?.pty?.rename(tab.sessionId, next);
      }
      return null;
    },
    [updateTab]
  );

  const activeTab =
    activeProject?.tabs.find(t => t.id === activeProject.activeTabId) ?? null;

  // ---- palette requests (S2) and their replay once the layout has loaded ----
  useWorkspaceRequests({
    ready,
    readyRef,
    activateSession,
    selectExistingTab,
    launchHere,
    openProject,
    togglePin,
  });

  // ---- attention focus contract (S1) ----
  const activeSessionId =
    activeTab && isSessionTab(activeTab) ? activeTab.sessionId : null;
  useAttentionFocus({
    sessionVisible: options.sessionVisible ?? true,
    activeSessionId,
    activeDurableSessionId:
      activeTab && isSessionTab(activeTab) ? activeTab.durableSessionId : null,
    setReentryRecap,
    setAttention,
  });

  const markSessionUnread = useCallback(
    (tab: SessionTab) => {
      setAttention(previous => ({
        ...previous,
        [tab.durableSessionId]: markAttentionUnread(
          attentionForSession(tab, previous) ?? null,
          Date.now()
        ),
      }));
      void window.electron?.pty.markUnread?.(
        tab.sessionId ?? tab.durableSessionId
      );
    },
    [setAttention]
  );

  // Compatibility projection for process-facing surfaces; persistence has one
  // durable owner, and aliases are derived rather than separately mutated.
  const projectedAttention = useMemo(() => {
    const projected = { ...attention };
    for (const tab of projects
      .flatMap(project => project.tabs)
      .filter(isSessionTab)) {
      const value = attentionForSession(tab, attention);
      if (tab.sessionId && value) projected[tab.sessionId] = value;
    }
    return projected;
  }, [attention, projects]);

  return {
    projects,
    activeProject,
    activeTab,
    pinnedTabId,
    lastUsedDir,
    summaries,
    agentNames,
    goalVisuals,
    attention: projectedAttention,
    markSessionUnread,
    activity,
    delegation,
    engaged,
    reentryRecap,
    error,
    resumeBatchProgress,
    closedSessionCount,
    draftDiscards,
    setError,
    dismissReentryRecap,
    ready,
    hydration,
    workspaceLoadFailure:
      hydration.status === 'failed' || hydration.status === 'unanswered'
        ? hydration.failure
        : null,
    retryWorkspaceLoad,
    launch,
    cloneSession,
    launchHere,
    openProject,
    openProjectAt,
    openContextProject,
    importProjects,
    importProjectsAt,
    closeProject,
    closeTab,
    createDraftTab,
    updateDraft,
    attachRoadmapItem,
    reopenClosedSession,
    reopenLastClosedSession,
    listClosedSessions,
    resumeTab,
    changeSessionModel,
    resumeProject,
    pauseProject,
    resumePreviousRunning,
    resumeAll,
    selectProject,
    selectTab,
    openRemoteAgent,
    activateSession,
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
  };
}
