'use client';

/**
 * Workspace hydration (ENG-018): on mount, adopt what main still runs and
 * restore the saved layout without spawning anything; then stay subscribed
 * to main's PTY event stream for the life of the workspace.
 *
 * One effect owns both on purpose. Events that arrive between the `pty:list`
 * snapshot resolving and the seed merge must win over that snapshot, and the
 * only way to know which ones did is to be the subscriber while the read is
 * in flight. Starts and exits are the strongest case (BUG-305): main pushes
 * every one to every window, the ones that arrive during the read are folded
 * into the snapshot the restore reads, and every later one moves the layout
 * directly, so no tab depends on the one read taken at mount.
 *
 * Hydration is an explicit state (BUG-361): loading, ready, failed or
 * unanswered. Three reads are essential: the session list, the saved layout
 * and the recovery marker. One that main refuses fails the load; one main
 * does not answer by the bridge's deadline leaves it unanswered. Neither is
 * a first launch: both surface as a load failure and keep every save gated
 * behind readiness until a retry lands. Everything else the restore asks
 * main for is cosmetic (context labels, goal visuals, recovered provider
 * identities). It never fails the load: the saved value stays in place and
 * main's answer, or its later push, replaces it.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import {
  useLatestRequest,
  type RequestTicket,
} from '@/hooks/use-latest-request';
import type {
  GoalVisual,
  GoalVisualRef,
  PtyAttention,
  PtyReentryRecap,
  PtySessionRecord,
  SessionDelegation,
} from '@exawatt/core/desktop-bridge';
import { callBridge, type BridgeOutcome } from '@/lib/bridge';
import {
  readWorkspaceLoadFailure,
  type WorkspaceLoadFailure,
} from '../workspace-storage-recovery';
import { loadTerminalFont } from '../terminal-font';
import {
  isSessionTab,
  type Latest,
  type Project,
  type WorkspaceLayout,
} from './workspace-model';
import { dropDetachedRemoteTabs, parsePersisted } from './persisted-layout';
import {
  persistedContextSummaries,
  persistedGoalVisualRefs,
  restoreLayout,
  resumeIdentityHints,
  seedSessionStores,
  unresolvedGoalVisual,
  unrestoredGoalVisual,
  withReconciledIdentities,
  withRuntimeEvents,
  type RuntimeEvent,
} from './layout-restore';
import {
  adoptObservedIdentity,
  adoptRecoveredIdentity,
  adoptStartedSession,
  markPtyExited,
} from './project-list';
import type { RecentProjects } from './recent-projects';
import type { SessionOperations } from './session-operations';

type Setter<T> = Dispatch<SetStateAction<T>>;

/**
 * Where the workspace's load stands. Only `ready` means the layout on screen
 * is the saved one: `loading` has not been answered yet, `failed` was
 * refused, and `unanswered` passed the bridge's deadline while main may
 * still be running every Agent. None of the three is an empty workspace.
 */
export type WorkspaceHydration =
  | { status: 'loading' }
  | { status: 'ready' }
  | { status: 'failed' | 'unanswered'; failure: WorkspaceLoadFailure };

/** A read this build has no bridge member for answers with its default. */
function answered<T>(value: T): BridgeOutcome<T> {
  return { status: 'answered', value };
}

/** How many times an essential read is asked before the load is declared
 *  unanswered. Each ask already waited out the bridge's own deadline. */
const ESSENTIAL_READ_ATTEMPTS = 3;

/**
 * One essential read. The reads are idempotent, and a cold launch with many
 * Agents is main's busiest moment, so an unanswered one is asked again
 * before the load gives up. A read main refused is not asked again: main
 * answered, and the answer was no.
 */
async function readEssential<T>(
  label: string,
  call: () => Promise<T>,
  stillWanted: () => boolean
): Promise<BridgeOutcome<T>> {
  let outcome = await callBridge(label, call);
  for (
    let attempt = 1;
    outcome.status === 'unanswered' &&
    attempt < ESSENTIAL_READ_ATTEMPTS &&
    stillWanted();
    attempt += 1
  ) {
    outcome = await callBridge(label, call);
  }
  return outcome;
}

/**
 * The ids of the sources Exawatt still has a record of.
 *
 * `null` means Exawatt could not ask — no desktop bridge, or a read that
 * failed or was not answered. That is not the same answer as "no sources",
 * and the caller must not treat it as one.
 */
async function readConfiguredSourceIds(): Promise<ReadonlySet<string> | null> {
  const api = window.electron?.connectedSources;
  if (!api?.list) return null;
  const outcome = await callBridge('connectedSources.list', () => api.list());
  return outcome.status === 'answered'
    ? new Set(outcome.value.map(source => source.id))
    : null;
}

/** A load that failed outside the bridge (an unsupported saved format, a
 *  restore that threw) leaves its line too; `callBridge` records the rest. */
function recordHydrationFailure(cause: unknown): void {
  const message = cause instanceof Error ? cause.message : String(cause);
  void window.electron?.app
    ?.reportRenderError?.({
      kind: 'error',
      message: `Workspace hydration failed. ${message.slice(0, 300)}`,
      stack: cause instanceof Error ? (cause.stack ?? null) : null,
      source: 'workspace-hydration',
      pathname: window.location.pathname,
    })
    ?.catch(() => undefined);
}

export function useWorkspaceHydration({
  stateRef,
  observedIdentitiesRef,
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
}: {
  stateRef: Latest<WorkspaceLayout>;
  /** identities main announced before React committed their tab; this hook
   *  is the one writer */
  observedIdentitiesRef: Latest<Map<string, string>>;
  /** durable Sessions this window is starting: the answer to its own ask
   *  places the tab, so their start push must not place a second one */
  operations: SessionOperations;
  recents: RecentProjects;
  setProjects: Setter<Project[]>;
  setActiveDir: Setter<string | null>;
  setLastUsedDir: Setter<string>;
  setPinnedTabId: Setter<string | null>;
  setHydration: Setter<WorkspaceHydration>;
  setSummaries: Setter<Record<string, string>>;
  setGoalVisuals: Setter<Record<string, GoalVisual>>;
  setAttention: Setter<Record<string, PtyAttention>>;
  setActivity: Setter<Record<string, boolean>>;
  setEngaged: Setter<Record<string, boolean>>;
  setDelegation: Setter<Record<string, SessionDelegation>>;
  setReentryRecap: Setter<PtyReentryRecap | null>;
  addSession: (session: PtySessionRecord, tabId?: string) => string;
  reconcileWithRegistry: (ticket: RequestTicket) => void;
}) {
  const hydrationRef = useRef<WorkspaceHydration>({ status: 'loading' });
  const [hydrationAttempt, setHydrationAttempt] = useState(0);
  const settle = useCallback(
    (next: WorkspaceHydration) => {
      hydrationRef.current = next;
      setHydration(next);
    },
    [setHydration]
  );
  const retryWorkspaceLoad = useCallback(async () => {
    const current = hydrationRef.current;
    if (current.status === 'loading' || current.status === 'ready') return;
    settle({ status: 'loading' });
    setHydrationAttempt(attempt => attempt + 1);
  }, [settle]);

  // ---- mount: adopt live sessions, restore ended layout without spawning ----
  /** One hydration read per mount (or per retry); a newer one, or unmount,
   *  supersedes it. */
  const hydrationRequests = useLatestRequest();
  useEffect(() => {
    const api = window.electron?.pty;
    const ws = window.electron?.workspace;
    if (!api) return;
    const hydration = hydrationRequests.begin();
    // flags cleared by events BETWEEN the pty:list snapshot resolving and
    // the seed merge must stay cleared — main won't re-broadcast for them
    const clearedBeforeSeed = new Set<string>();
    // Same race guard for D29's working ride-along: a quiet transition after
    // main captured the list must not be overwritten by the stale snapshot.
    const quietBeforeSeed = new Set<string>();
    // And for delegation (ENG-023 D3a): the last child ending between the
    // snapshot and the seed merge publishes null, which deletes nothing from
    // an empty map — without this guard the stale snapshot then resurrects a
    // rail no future event will clear until the next spawn.
    const settledBeforeSeed = new Set<string>();
    // Starts and exits main pushed before the restore landed, in arrival
    // order; null once it has, after which each one moves the layout itself.
    let runtimeBeforeRestore: RuntimeEvent[] | null = [];

    /** Not a first launch: say what the storage owner knows and stay gated. */
    const stop = async (status: 'failed' | 'unanswered') => {
      const storage = await callBridge(
        'storage.health',
        readWorkspaceLoadFailure
      );
      if (!hydration.current) return;
      // A failed attempt has no future restore to consume the buffer.
      // The retry subscribes afresh and takes its own snapshot.
      runtimeBeforeRestore = [];
      settle({
        status,
        failure: (storage?.status === 'answered' ? storage.value : null) ?? {
          required: false,
        },
      });
    };

    /**
     * The cosmetic restores (BUG-361). The saved label and the saved visual's
     * reference are already on screen and in the next save; main's answer
     * replaces them while they are still what is shown, and a restore main
     * refuses or does not answer leaves them as they are. Main also pushes
     * every label and visual it restores, so a late answer still arrives.
     */
    const restoreCosmetics = (
      summaries: ReadonlyArray<readonly [string, string]>,
      visuals: ReadonlyArray<readonly [string, GoalVisualRef, GoalVisual]>
    ) => {
      const restoreContext = api.restoreContext;
      if (restoreContext) {
        for (const [durableSessionId, saved] of summaries) {
          void callBridge('pty.restoreContext', () =>
            restoreContext(durableSessionId, saved)
          ).then(outcome => {
            if (!hydration.current || outcome.status !== 'answered') return;
            const restored = outcome.value;
            setSummaries(prev => {
              // a newer label from main outranks the answer to the restore
              if (prev[durableSessionId] !== saved || restored === saved)
                return prev;
              const next = { ...prev };
              if (restored) next[durableSessionId] = restored;
              else delete next[durableSessionId];
              return next;
            });
          });
        }
      }
      const restoreGoalVisual = api.restoreGoalVisual;
      if (restoreGoalVisual) {
        for (const [durableSessionId, saved, placeholder] of visuals) {
          void callBridge('pty.restoreGoalVisual', () =>
            restoreGoalVisual(durableSessionId, saved)
          ).then(outcome => {
            if (!hydration.current || outcome.status !== 'answered') return;
            const restored = outcome.value;
            setGoalVisuals(prev => {
              if (prev[durableSessionId] !== placeholder) return prev;
              const next = { ...prev };
              if (restored) next[durableSessionId] = restored;
              else delete next[durableSessionId];
              return next;
            });
          });
        }
      }
    };

    const stillWanted = () => hydration.current;
    void (async () => {
      // the font settles here too: the revive loop below reads the spawn
      // size via getInitialSize, whose cell metrics come from the resolved
      // font — spawning with defaults while a custom font loads recreates
      // the TUI init-width race
      const [listed, loaded, recovered, configuredSourceIds] =
        await Promise.all([
          readEssential('pty.list', () => api.list(), stillWanted),
          ws
            ? readEssential('workspace.load', () => ws.load(), stillWanted)
            : answered<unknown>(null),
          ws
            ? readEssential(
                'workspace.recovery',
                () => ws.recovery(),
                stillWanted
              )
            : answered({ previousRunInterrupted: false }),
          // Which sources are still configured. A DETACHED source is gone by
          // operator decision, and its coworker tabs must not come back with
          // the layout. Only an ANSWERED list decides that: a read that failed,
          // or a build with no connected-sources capability at all, is not
          // evidence that anything was detached, so the tabs stay and the pane
          // says what it could not read (BUG-063's rule).
          readConfiguredSourceIds(),
          loadTerminalFont(),
        ]);
      if (!hydration.current) return;
      // The essential reads. Absence is not an answer: an unanswered list is
      // not "no Agents" and an unanswered layout is not "no Projects".
      if (
        listed.status !== 'answered' ||
        loaded.status !== 'answered' ||
        recovered.status !== 'answered'
      ) {
        const refused = [listed, loaded, recovered].some(
          outcome => outcome.status === 'failed'
        );
        await stop(refused ? 'failed' : 'unanswered');
        return;
      }
      const live = listed.value;
      const persistedRaw: unknown = loaded.value;
      const recovery = recovered.value;
      const decoded = parsePersisted(persistedRaw);
      if (persistedRaw !== null && persistedRaw !== undefined && !decoded) {
        throw new Error('Saved workspace format is not supported');
      }
      let persisted = dropDetachedRemoteTabs(decoded, configuredSourceIds);
      /** identities main could not be asked for; asked again once ready */
      let identitiesOwed: ReturnType<typeof resumeIdentityHints> = [];
      const reconcile = api.reconcileResumeIdentities;
      if (persisted && reconcile) {
        const hints = resumeIdentityHints(persisted);
        if (hints.some(tab => !tab.harnessSessionId)) {
          const outcome = await callBridge(
            'pty.reconcileResumeIdentities',
            () => reconcile(hints)
          );
          if (!hydration.current) return;
          if (outcome.status === 'answered') {
            persisted = withReconciledIdentities(persisted, outcome.value);
          } else {
            identitiesOwed = hints;
          }
        }
      }
      // goal subtitles (D21) and their last ready visual: the persisted
      // layout restores each Session's goal first, through main's stores.
      const savedSummaries = persisted
        ? persistedContextSummaries(persisted)
        : [];
      const savedVisuals = (
        persisted ? persistedGoalVisualRefs(persisted) : []
      ).map(
        ([durableSessionId, saved]) =>
          [
            durableSessionId,
            saved,
            // Only main can turn the reference back into pixels; a bridge
            // without that member leaves an honest fallback.
            typeof api.restoreGoalVisual === 'function'
              ? unrestoredGoalVisual(saved)
              : unresolvedGoalVisual(saved),
          ] as const
      );
      const seeds = seedSessionStores(
        live,
        {
          summaries: savedSummaries,
          goalVisuals: savedVisuals.map(
            ([durableSessionId, , placeholder]) =>
              [durableSessionId, placeholder] as const
          ),
          attention: persisted?.projects.flatMap(project =>
            project.tabs.flatMap(tab =>
              tab.kind === 'session' && tab.attention
                ? [[tab.durableSessionId, tab.attention] as const]
                : []
            )
          ),
        },
        {
          attentionCleared: clearedBeforeSeed,
          quiet: quietBeforeSeed,
          settled: settledBeforeSeed,
        }
      );
      if (Object.keys(seeds.summaries).length > 0) {
        setSummaries(prev => ({ ...seeds.summaries, ...prev }));
      }
      if (Object.keys(seeds.goalVisuals).length > 0) {
        setGoalVisuals(prev => ({ ...seeds.goalVisuals, ...prev }));
      }
      if (Object.keys(seeds.attention).length > 0) {
        setAttention(prev => ({ ...seeds.attention, ...prev }));
      }
      if (Object.keys(seeds.activity).length > 0) {
        setActivity(prev => ({ ...seeds.activity, ...prev }));
      }
      if (Object.keys(seeds.engaged).length > 0) {
        setEngaged(prev => ({ ...seeds.engaged, ...prev }));
      }
      if (Object.keys(seeds.delegation).length > 0) {
        setDelegation(prev => ({ ...seeds.delegation, ...prev }));
      }
      // Synchronous from here to the last `setProjects`: no push can land
      // between the fold and the restore it feeds.
      const runtime = withRuntimeEvents(live, runtimeBeforeRestore ?? []);
      runtimeBeforeRestore = null;
      const { restored, unclaimed } = restoreLayout(persisted, runtime, {
        observedIdentities: observedIdentitiesRef.current,
        previousRunInterrupted: recovery.previousRunInterrupted,
      });
      /** where the restored layout put the operator, if anywhere */
      let restoredActiveDir: string | null = null;
      if (restored) {
        setProjects(restored.projects);
        restoredActiveDir = restored.activeDir;
        setActiveDir(restoredActiveDir);
        setLastUsedDir(restored.lastUsedDir);
        recents.replace(restored.recentProjects);
        if (restored.pinnedTabId) setPinnedTabId(restored.pinnedTabId);
      }
      // PTY incarnations unknown to the persisted layout (e.g. created or
      // exited since the last save) — or the whole fresh-start case. Exited
      // entries reconstruct an honest stopped tab; dropping them here would
      // make Terminal disagree with the local Fleet/Spatial inventory.
      //
      // Adoption appends and moves nobody. Only a workspace with no restored
      // position needs one, and it lands on the FIRST adopted Session rather
      // than on whichever one happened to be enumerated last.
      for (const s of unclaimed) {
        addSession(s, s.exited ? s.durableSessionId : undefined);
      }
      if (!restoredActiveDir) {
        const [firstAdopted] = unclaimed;
        if (firstAdopted) setActiveDir(firstAdopted.projectDir);
      }
      settle({ status: 'ready' });
      // Only seeds still on screen are restored: a live Session's own label
      // or visual already replaced its saved one.
      restoreCosmetics(
        savedSummaries.filter(
          ([durableSessionId, saved]) =>
            seeds.summaries[durableSessionId] === saved
        ),
        savedVisuals.filter(
          ([durableSessionId, , placeholder]) =>
            seeds.goalVisuals[durableSessionId] === placeholder
        )
      );
      if (reconcile && identitiesOwed.length > 0) {
        // Asked once more now that the layout is up; an identity main
        // recovers makes its stopped tab resumable in place.
        const hints = identitiesOwed;
        void callBridge('pty.reconcileResumeIdentities', () =>
          reconcile(hints)
        ).then(outcome => {
          if (!hydration.current || outcome.status !== 'answered') return;
          for (const identity of outcome.value) {
            setProjects(prev => adoptRecoveredIdentity(prev, identity));
          }
        });
      }
      // reconcile durable identity (S5 P3) — async, so a slow/offline registry
      // never delays the terminal.
      reconcileWithRegistry(hydration);
    })().catch(async cause => {
      // Failed reads are not first launch. Keep every save/checkpoint gated
      // behind readiness until the operator can load the preserved layout.
      recordHydrationFailure(cause);
      await stop('failed');
    });

    const offStart = api.onStart?.(session => {
      if (
        hydrationRef.current.status === 'failed' ||
        hydrationRef.current.status === 'unanswered'
      )
        return;
      if (runtimeBeforeRestore) {
        runtimeBeforeRestore.push({ kind: 'start', session });
        return;
      }
      const placeUnclaimed = !operations.recordStart(session);
      setProjects(prev => adoptStartedSession(prev, session, placeUnclaimed));
    });
    const offExit = api.onExit(exit => {
      operations.recordExit(stateRef.current.projects, exit);
      if (
        hydrationRef.current.status === 'failed' ||
        hydrationRef.current.status === 'unanswered'
      )
        return;
      if (runtimeBeforeRestore) {
        runtimeBeforeRestore.push({ kind: 'exit', exit });
        return;
      }
      setProjects(prev => markPtyExited(prev, exit));
    });
    const offIdentity = api.onIdentity?.(
      ({ id, durableSessionId, harnessSessionId }) => {
        observedIdentitiesRef.current.set(durableSessionId, harnessSessionId);
        setProjects(prev =>
          adoptObservedIdentity(prev, {
            id,
            durableSessionId,
            harnessSessionId,
          })
        );
      }
    );
    const offContext = api.onContext?.(({ durableSessionId, summary }) => {
      setSummaries(prev => ({ ...prev, [durableSessionId]: summary }));
    });
    const offGoalVisual = api.onGoalVisual?.(({ durableSessionId, visual }) => {
      setGoalVisuals(prev => ({ ...prev, [durableSessionId]: visual }));
    });
    const offRecap = api.onRecap?.(next => {
      const { projects: groups, activeDir: dir } = stateRef.current;
      const active = groups.find(group => group.dir === dir);
      const tab = active?.tabs.find(
        candidate => candidate.id === active.activeTabId
      );
      if (tab && isSessionTab(tab) && tab.sessionId === next.id) {
        setReentryRecap(next);
      }
    });
    const offActivity = api.onActivity?.(({ id, working }) => {
      if (working) quietBeforeSeed.delete(id);
      else quietBeforeSeed.add(id);
      setActivity(prev => {
        if (working) return prev[id] ? prev : { ...prev, [id]: true };
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
    });
    const offEngaged = api.onEngaged?.(({ id }) => {
      setEngaged(prev => (prev[id] ? prev : { ...prev, [id]: true }));
    });
    // Harness-reported delegation (ENG-023). A Session that finishes its last
    // child drops out of the record entirely, so surfaces read "no delegated
    // work" rather than "zero children" — absent is not the same as none.
    const offDelegation = api.onDelegation?.(({ id, delegation: next }) => {
      if (next) settledBeforeSeed.delete(id);
      else settledBeforeSeed.add(id);
      // Main decides what is worth publishing and sends null otherwise, so
      // the liveness rule lives in exactly one place. Re-deriving it here is
      // what let the switcher and the strip disagree about one Session.
      setDelegation(prev => {
        if (!next) {
          if (!(id in prev)) return prev;
          const cleared = { ...prev };
          delete cleared[id];
          return cleared;
        }
        return { ...prev, [id]: next };
      });
    });
    const offAttention = api.onAttention?.(
      ({ id, durableSessionId, runtimeEnded, attention: att }) => {
        // Process cleanup is not evidence that its outstanding work was resolved.
        if (runtimeEnded && !att) return;
        const key =
          durableSessionId ??
          stateRef.current.projects
            .flatMap(project => project.tabs)
            .filter(isSessionTab)
            .find(tab => tab.sessionId === id)?.durableSessionId ??
          id;
        if (att) clearedBeforeSeed.delete(id);
        else clearedBeforeSeed.add(id);
        setAttention(prev => {
          if (att) return { ...prev, [key]: att };
          if (!(key in prev)) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
    );
    return () => {
      hydrationRequests.invalidate();
      offStart?.();
      offExit();
      offIdentity?.();
      offContext?.();
      offGoalVisual?.();
      offRecap?.();
      offActivity?.();
      offEngaged?.();
      offDelegation?.();
      offAttention?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrationAttempt]);

  return { retryWorkspaceLoad };
}
