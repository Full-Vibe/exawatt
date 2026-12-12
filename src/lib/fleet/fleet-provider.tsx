'use client';

import {
  createContext,
  useContext,
  useEffect,
  useCallback,
  useMemo,
  useState,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import {
  FleetManager,
  DemoWorkspaceTransport,
  demoWorkspaceProjectCatalog,
  INITIAL_AGENT_METRICS,
  LocalSessionsTransport,
  type DemoFleetFrame,
  type ExawattAgent,
  type SessionAttentionCommands,
  type AgentActivity,
  type FleetState,
  type FleetMetrics,
  type OCConnectionStatus,
  type ExawattCronJob,
  type ExawattCronRun,
  type ExawattCronJobCreate,
  type ProjectCatalogEntry,
} from '@exawatt/core';
import {
  attachLiveSessionBurn,
  extractLocalWorkspaceProjects,
  mergeLocalWorkspaceSessions,
} from './local-workspace-sessions';
import {
  getLiveConsumption,
  subscribeLiveConsumption,
} from '@/components/consumption/live-store';
import { noteReadHealth, readBridge, readRetry } from '@/lib/bridge';
import { createLatestRequest } from '@/hooks/use-latest-request';
import { useOptionalWorkspaceTenancy } from '@/lib/tenancy/tenancy-provider';
import { DEMO_WORKSPACE_ID } from '@/lib/tenancy/workspace-scope';
import type { RemoteAgentView } from '@exawatt/core/desktop-bridge';

// --- Context ---

interface FleetContextValue {
  manager: FleetManager;
  attentionCommands: SessionAttentionCommands | null;
  /** the honest Demo Workspace source is driving the fleet (ENG-027 W2) —
   *  either the Demo tenant, or the web's default demo posture */
  isDemo: boolean;
  /** desktop local-sessions mode: the terminal workspace IS the fleet */
  isLocal: boolean;
  /** Projects exist independently of whether they currently contain Agents. */
  projects: ProjectCatalogEntry[];
  connectionStatus: OCConnectionStatus | 'initializing';
  /** the Demo TENANT drives the fleet (vs the web's default demo posture) —
   *  its corpus is authored, so configured sources never join it */
  demoTenantActive: boolean;
}

const FleetContext = createContext<FleetContextValue | null>(null);

/**
 * The Demo tick's latest frame (ENG-027 W14): the fixture Agents and the
 * landings as the Demo transport last published them. Its own context, so
 * only the Demo shell re-renders on a tick; every other fleet consumer keeps
 * reading the FleetManager it already subscribes to. The context itself is a
 * stable store: R3F bridges ancestor contexts, including ones its scene never
 * reads, so publishing frame objects here repainted every canvas each second.
 * Null outside Demo.
 */
function createDemoFrameStore() {
  let frame: DemoFleetFrame | null = null;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => frame,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    publish: (next: DemoFleetFrame | null) => {
      if (next === frame) return;
      frame = next;
      for (const listener of listeners) listener();
    },
  };
}
const EMPTY_DEMO_FRAME_STORE = createDemoFrameStore();
const DemoFleetFrameContext = createContext(EMPTY_DEMO_FRAME_STORE);

/**
 * A projected remote coworker, shaped exactly like a local one (ENG-010 C2).
 *
 * The point of doing this here rather than downstream is that no surface
 * should need a remote branch: Team, Fleet, and the board read one
 * `ExawattAgent`. Placement, connection freshness, and source identity ride
 * on `presence`, which is quiet secondary metadata and deliberately separate
 * from `status` — the D40 work state — so neither can borrow the other's
 * colour.
 *
 * `status` is the work state the source reported, already mapped to D40 by
 * the main process, so a remote coworker with a run in flight reads as
 * working exactly like a local one. It is copied straight through: losing
 * observation must never edit it, because a coworker last seen working is
 * still working as far as anyone knows, and `presence.stalePresentation` is
 * what says how current that knowledge is.
 */
export function remoteAgentToExawattAgent(
  remote: RemoteAgentView
): ExawattAgent {
  return {
    id: remote.id,
    sourceAdapterId: remote.adapterId,
    name: remote.displayName,
    /*
     * Null is the source having evidenced no state at all, and it is carried
     * as null. `ExawattAgent.status` is `AgentStatus | null` precisely so
     * this line cannot invent a work state the source never reported; the
     * surfaces read it through `workStateReading`, which has a word for
     * silence. Nothing here upgrades it either: `error` and `working` arrive
     * as themselves.
     */
    status: remote.workState,
    goal: '',
    projectId: remote.projectId,
    project: remote.projectLabel,
    sessionKey: remote.primaryContextId ?? '',
    metrics: { ...INITIAL_AGENT_METRICS },
    lastActivityAt: remote.lastActiveAt,
    createdAt: remote.createdAt,
    presence: {
      placement: remote.placement,
      placementLabel: remote.placementLabel,
      connection: remote.connection.state,
      connectionLabel: remote.connection.label,
      stalePresentation: remote.connection.stalePresentation,
      source: {
        id: remote.source.id,
        displayName: remote.source.displayName,
        adapterId: remote.adapterId,
      },
    },
  };
}

function sameProjectCatalog(
  current: ProjectCatalogEntry[],
  next: ProjectCatalogEntry[]
): boolean {
  return (
    current.length === next.length &&
    current.every(
      (project, index) =>
        project.id === next[index]?.id &&
        project.label === next[index]?.label &&
        project.color === next[index]?.color &&
        project.rootPath === next[index]?.rootPath
    )
  );
}

// --- Provider ---

export function FleetProvider({
  children,
  demoSimulationTickMs,
}: {
  children: ReactNode;
  /** Demo tick period override; `0` freezes the Demo fleet (tests that
   *  assert over a still fixture). Production takes the transport default. */
  demoSimulationTickMs?: number;
}) {
  const [connectionStatus, setConnectionStatus] = useState<
    OCConnectionStatus | 'initializing'
  >('initializing');
  const [isDemo, setIsDemo] = useState(false);
  const [demoFrames] = useState(createDemoFrameStore);
  const [isLocal, setIsLocal] = useState(false);
  const [projects, setProjects] = useState<ProjectCatalogEntry[]>([]);
  const [attentionOwner, setAttentionOwner] = useState<{
    manager: FleetManager;
    commands: SessionAttentionCommands;
  } | null>(null);
  const demoTransportRef = useRef<DemoWorkspaceTransport | null>(null);
  const localTransportRef = useRef<LocalSessionsTransport | null>(null);

  // Workspace tenancy (ENG-027 W2): the fleet source is a property of the
  // ACTIVE TENANT. Personal = live local truth; Demo = the Voltaic fixtures
  // behind the same transport boundary. `hydrated` fences boot so a relaunch
  // inside Demo never spins up (then tears down) the personal source.
  const tenancy = useOptionalWorkspaceTenancy();
  const tenancyHydrated = tenancy?.hydrated ?? true;
  const demoTenantActive =
    (tenancy?.hydrated ?? false) &&
    tenancy?.activeWorkspace.id === DEMO_WORKSPACE_ID;

  // One FleetManager per source regime: recreating it on tenant change is
  // what guarantees zero state bleed between the Demo and Personal fleets.
  const manager = useMemo(() => {
    void demoTenantActive; // deliberate key: a tenant switch means a new manager
    return new FleetManager();
  }, [demoTenantActive]);

  useEffect(() => {
    let mounted = true;
    let offWorkspaceChanged: (() => void) | undefined;
    let offDelegation: (() => void) | undefined;
    let offAttention: (() => void) | undefined;
    let offLiveBurn: (() => void) | undefined;
    let offDemoFrame: (() => void) | undefined;

    function startDemoWorkspace() {
      if (!mounted) return;
      setIsDemo(true);
      setIsLocal(false);
      setConnectionStatus('connected');
      setProjects(current => {
        const next = demoWorkspaceProjectCatalog();
        return sameProjectCatalog(current, next) ? current : next;
      });
      const demoTransport = new DemoWorkspaceTransport({
        tier: 'scale',
        nowMs: Date.now(),
        ...(demoSimulationTickMs === undefined
          ? {}
          : { tickMs: demoSimulationTickMs }),
      });
      demoTransportRef.current = demoTransport;
      demoTransport.initialize(manager);
      demoTransport.start();
      // The tick (W14) publishes a frame whenever the fleet moved; the Demo
      // shell reads it through `useDemoFleetFrame` where it used to read the
      // frozen fixture.
      demoFrames.publish(demoTransport.frame());
      offDemoFrame = demoTransport.onFrame(frame => {
        if (mounted) demoFrames.publish(frame);
      });
      setAttentionOwner({
        manager,
        commands: {
          focus: id => {
            if (mounted) demoTransport.focus(id);
          },
          markUnread: id => {
            if (mounted) demoTransport.markUnread(id);
          },
        },
      });
    }

    async function initializeFleet() {
      console.log('[Exawatt] initializeFleet: starting');
      // Boot fence: pick no source until the persisted tenant has resolved.
      if (!tenancyHydrated) return;
      try {
        // The Demo tenant (ENG-027 W2): the authored Voltaic fleet through
        // the same transport boundary — never a PTY, never a simulation.
        if (demoTenantActive) {
          console.log('[Exawatt] Demo Workspace source active');
          startDemoWorkspace();
          return;
        }

        // Desktop app: LIVE LOCAL TRUTH (ENG-002 W0.3). The Agent Terminal
        // Workspace's real PTY sessions ARE the fleet. The web app keeps the
        // demo posture / OC below, unchanged.
        const pty =
          typeof window !== 'undefined' ? window.electron?.pty : undefined;
        if (pty) {
          console.log('[Exawatt] Local sessions mode (desktop) active');
          if (!mounted) return;
          setIsDemo(false);
          demoFrames.publish(null);
          setIsLocal(true);
          setConnectionStatus('connected');

          const workspace = window.electron?.workspace;
          const catalogReads = createLatestRequest();
          const localTransport = new LocalSessionsTransport({
            list: async () => {
              const ticket = catalogReads.begin();
              const [sessions, workspaceRead, agents] = await Promise.all([
                readBridge('fleet.sessions', () => pty.list()),
                workspace
                  ? readBridge('fleet.layout', () => workspace.load())
                  : null,
                pty.agentNames
                  ? readBridge('fleet.agentNames', () => pty.agentNames())
                  : null,
              ]);
              if (
                !mounted ||
                !ticket.current ||
                sessions.status !== 'answered' ||
                (workspaceRead && workspaceRead.status !== 'answered') ||
                (agents && agents.status !== 'answered')
              )
                return null;
              const live = sessions.value;
              const layout = workspaceRead?.value ?? null;
              const names = agents?.value ?? [];
              const next = extractLocalWorkspaceProjects(layout);
              // Live measured burn joins by each Session's captured provider
              // identity (ENG-008 E5) — the burn lens reads the same
              // AgentMetrics fields the Demo transport fills. Absent stays
              // absent, exactly like an unreporting Demo Agent.
              const roster = attachLiveSessionBurn(
                mergeLocalWorkspaceSessions(
                  live,
                  layout,
                  new Map(
                    names.map(record => [record.durableSessionId, record])
                  )
                ),
                live,
                layout,
                getLiveConsumption().burnByProviderId
              );
              noteReadHealth('fleet.buildRoster', true);
              setProjects(current =>
                sameProjectCatalog(current, next) ? current : next
              );
              return roster;
            },
            onListFailure: () => noteReadHealth('fleet.buildRoster', false),
            onData: pty.onData,
            onExit: pty.onExit,
          });
          localTransportRef.current = localTransport;
          localTransport.initialize(manager);
          localTransport.start();
          offAttention = pty.onAttention?.(() => {
            if (mounted) void localTransport.refresh();
          });
          setAttentionOwner({
            manager,
            commands: {
              focus: id => {
                if (mounted) return pty.focus(id);
              },
              markUnread: id => {
                if (mounted) return pty.markUnread(id);
              },
            },
          });
          // Delegation truth is push (ENG-023): a child starting or finishing
          // re-lists promptly, so the board's satellites track the harness
          // instead of trailing the next poll tick. Coalesced through one
          // short trailing timer — a parent fanning out N children in one
          // turn must cost one list round trip, not N.
          let delegationRefresh: ReturnType<typeof setTimeout> | undefined;
          offDelegation = pty.onDelegation?.(() => {
            if (!mounted) return;
            clearTimeout(delegationRefresh);
            delegationRefresh = setTimeout(() => {
              if (mounted) void localTransport.refresh();
            }, 150);
          });
          const offDelegationListener = offDelegation;
          offDelegation = () => {
            clearTimeout(delegationRefresh);
            offDelegationListener?.();
          };
          offWorkspaceChanged = workspace?.onChanged?.(layout => {
            if (!mounted) return;
            const next = extractLocalWorkspaceProjects(layout);
            setProjects(current =>
              sameProjectCatalog(current, next) ? current : next
            );
            void localTransport.refresh();
          });
          // A completed scan changes per-Session burn; re-list so the board
          // recolors. Gated on the snapshot revision — the store also emits
          // on 60s now-re-pins, which change no burn figure.
          let lastBurnRevision = getLiveConsumption().revision;
          offLiveBurn = subscribeLiveConsumption(() => {
            const { revision } = getLiveConsumption();
            if (revision === lastBurnRevision) return;
            lastBurnRevision = revision;
            if (mounted) void localTransport.refresh();
          });
          return;
        }

        // A browser has no OS-owned Gateway credential boundary. It always
        // enters the honest Demo Workspace; local/LAN sources are a desktop
        // capability and never a token-returning Next route.
        console.log('[Exawatt] Demo mode active by default');
        startDemoWorkspace();
        return;
      } catch (err) {
        console.warn(
          '[Exawatt] Connection failed, activating demo mode:',
          err instanceof Error ? err.message : err
        );
        // On any error, fall back to the Demo Workspace source
        if (!mounted) return;
        startDemoWorkspace();
      }
    }

    void initializeFleet();

    return () => {
      mounted = false;
      offWorkspaceChanged?.();
      offDelegation?.();
      offAttention?.();
      offLiveBurn?.();
      offDemoFrame?.();
      manager.disconnect();
      demoTransportRef.current?.stop();
      demoTransportRef.current = null;
      localTransportRef.current?.stop();
      localTransportRef.current = null;
    };
  }, [
    manager,
    tenancyHydrated,
    demoTenantActive,
    demoSimulationTickMs,
    demoFrames,
  ]);

  // ENG-010 C2: configured Agent Sources contribute coworkers ALONGSIDE the
  // local fleet, never instead of it. The manager is keyed by source id, so
  // remote Agents upsert into the same state the local transport writes and
  // neither displaces the other.
  //
  // The Demo tenant is excluded on purpose: its fleet is an authored corpus,
  // not a set of connections, and joining live remote coworkers to it would
  // make the demo dishonest in both directions.
  useEffect(() => {
    if (!tenancyHydrated || demoTenantActive) return;
    const sources =
      typeof window !== 'undefined'
        ? window.electron?.connectedSources
        : undefined;
    if (!sources) return;

    const reads = createLatestRequest();
    const retry = readRetry();
    // Ids this effect put into the fleet, so it removes exactly its own.
    let placed: string[] = [];

    const sync = async () => {
      const ticket = reads.begin();
      const result = await readBridge('fleet.remoteAgents', () =>
        sources.agents()
      );
      if (!ticket.current) return;
      if (result.status !== 'answered') {
        retry.schedule(() => void sync());
        return;
      }
      retry.reset();
      const next = result.value.map(remoteAgentToExawattAgent);
      for (const agent of next) manager.upsertAgent(agent);
      const live = new Set(next.map(agent => agent.id));
      for (const id of placed) if (!live.has(id)) manager.removeAgent(id);
      placed = next.map(agent => agent.id);
    };

    void sync();
    // A tick names the source that moved and how fresh it is; the roster is
    // pulled here rather than pushed, so a reconnect ladder never costs a
    // topology payload per attempt.
    const off = sources.onChanged?.(() => {
      void sync();
    });

    return () => {
      reads.invalidate();
      retry.reset();
      off?.();
      for (const id of placed) manager.removeAgent(id);
      placed = [];
    };
  }, [manager, tenancyHydrated, demoTenantActive]);

  const value = useMemo(
    () => ({
      manager,
      attentionCommands:
        attentionOwner?.manager === manager ? attentionOwner.commands : null,
      isDemo,
      isLocal,
      projects,
      connectionStatus,
      demoTenantActive,
    }),
    [
      manager,
      attentionOwner,
      isDemo,
      isLocal,
      projects,
      connectionStatus,
      demoTenantActive,
    ]
  );

  return (
    <FleetContext.Provider value={value}>
      <DemoFleetFrameContext.Provider value={demoFrames}>
        {children}
      </DemoFleetFrameContext.Provider>
    </FleetContext.Provider>
  );
}

// --- Hooks ---

function useFleetContext(): FleetContextValue {
  const ctx = useContext(FleetContext);
  if (!ctx)
    throw new Error('useFleetContext must be used inside FleetProvider');
  return ctx;
}

function mergeActivities(
  base: AgentActivity[],
  incoming: AgentActivity[]
): AgentActivity[] {
  const byId = new Map<string, AgentActivity>();
  for (const activity of base) byId.set(activity.id, activity);
  for (const activity of incoming) byId.set(activity.id, activity);
  return Array.from(byId.values()).sort((a, b) => a.timestamp - b.timestamp);
}

/** Commands are owned by the currently mounted source, never by a harness guess. */
export function useSessionAttentionSource(): SessionAttentionCommands | null {
  return useFleetContext().attentionCommands;
}

/** The Demo tick's latest frame (ENG-027 W14), or null when the fleet source
 *  is not the Demo Workspace. Fixture Agents plus landings, as published. */
export function useDemoFleetFrame(): DemoFleetFrame | null {
  const store = useContext(DemoFleetFrameContext);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, () => null);
}

export function useFleetConnection(): {
  status: OCConnectionStatus | 'initializing';
  isDemo: boolean;
} {
  const { connectionStatus, isDemo } = useFleetContext();
  return { status: connectionStatus, isDemo };
}

export function useFleet(): {
  agents: ExawattAgent[];
  metrics: FleetMetrics;
  fleetState: FleetState;
  projects: ProjectCatalogEntry[];
} {
  const { manager, projects } = useFleetContext();
  const [fleetState, setFleetState] = useState<FleetState>({
    agents: {},
    metrics: {
      activeCount: 0,
      blockedCount: 0,
      idleCount: 0,
      totalCost: 0,
      totalTokens: 0,
      totalCostRate: 0,
      costByProject: {},
    },
    lastUpdated: Date.now(),
  });

  useEffect(() => {
    const onFleetUpdated = (state: FleetState) => setFleetState({ ...state });
    manager.on('fleet:updated', onFleetUpdated);

    // Get initial state
    setFleetState(manager.getFleetState());

    return () => {
      manager.off('fleet:updated', onFleetUpdated);
    };
  }, [manager]);

  const agents = Object.values(fleetState.agents);
  return { agents, metrics: fleetState.metrics, fleetState, projects };
}

export function useCron() {
  const { manager, isDemo, isLocal, connectionStatus } = useFleetContext();
  const [jobs, setJobs] = useState<ExawattCronJob[]>([]);
  const [loading, setLoading] = useState(true);

  // local-sessions mode has no cron backend (heartbeats come with OC/ENG-003);
  // the Demo Workspace has none either — absent, never simulated.
  const cronSource =
    isLocal || isDemo
      ? null
      : connectionStatus === 'connected'
        ? manager
        : null;

  useEffect(() => {
    if (!cronSource) {
      setLoading(connectionStatus === 'initializing');
      return;
    }

    let mounted = true;
    setLoading(true);

    const fetchJobs = async () => {
      try {
        const fetchedJobs = await cronSource.listCronJobs();
        if (mounted) {
          setJobs(fetchedJobs);
          setLoading(false);
        }
      } catch (error) {
        console.error('Failed to fetch cron jobs:', error);
        if (mounted) setLoading(false);
      }
    };

    void fetchJobs();

    return () => {
      mounted = false;
    };
  }, [cronSource, connectionStatus]);

  const addJob = useCallback(
    async (job: ExawattCronJobCreate) => {
      if (!cronSource) return;
      const newJob = await cronSource.addCronJob(job);
      setJobs(prev => [...prev, newJob]);
      return newJob;
    },
    [cronSource]
  );

  const runJob = useCallback(
    async (jobId: string) => {
      if (!cronSource) return;
      await cronSource.runCronJob(jobId);
      const updatedJobs = await cronSource.listCronJobs();
      setJobs(updatedJobs);
    },
    [cronSource]
  );

  const updateJob = useCallback(
    async (jobId: string, patch: Partial<ExawattCronJobCreate>) => {
      if (!cronSource) return;
      const updatedJob = await cronSource.updateCronJob(jobId, patch);
      setJobs(prev => prev.map(j => (j.id === jobId ? updatedJob : j)));
      return updatedJob;
    },
    [cronSource]
  );

  const removeJob = useCallback(
    async (jobId: string) => {
      if (!cronSource) return;
      await cronSource.removeCronJob(jobId);
      setJobs(prev => prev.filter(j => j.id !== jobId));
    },
    [cronSource]
  );

  const getJobRuns = useCallback(
    async (jobId: string): Promise<ExawattCronRun[]> => {
      if (!cronSource) return [];
      const result = await cronSource.getCronRuns(jobId);
      return result.runs;
    },
    [cronSource]
  );

  return { jobs, loading, addJob, runJob, updateJob, removeJob, getJobRuns };
}
