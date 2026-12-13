'use client';

/**
 * Closing tabs, and Recently closed: the soft-close ledger's two halves (D23).
 *
 * Close grammar (D27): ⌘W closes, like Chrome. A started live Agent gets one
 * in-app confirm; drafts, unstarted tabs, and stopped tabs close at once.
 * Removal is optimistic and the stop and archive run behind it, so a close
 * never flickers through stopped or restore states. Reopen (⌘⇧T, D39)
 * restores a stopped tab from main's ledger; it never starts a process.
 */
import {
  useCallback,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { safeSourceExtensions } from '@exawatt/core/desktop-bridge';
import { callBridge } from '@/lib/bridge';
import { operatorPosition } from '@/components/nav/operator-position';
import type {
  ClosedSessionEntry,
  SessionDelegation,
} from '@exawatt/core/desktop-bridge';
import {
  sessionDelegationBusy,
  sessionGlyphState,
  sessionReportedBlocked,
} from '../session-status';
import {
  isRemoteAgentTab,
  isSessionTab,
  runtimeAdoptionPatch,
  type SessionTab,
  newTabId,
  tabFromClosedEntry,
  tabIsLive,
  type CloseOutcome,
  type Latest,
  type Project,
  type WorkspaceLayout,
} from './workspace-model';
import { placeTab, removeTab } from './project-list';
import type { SessionOperations } from './session-operations';

export function useRecentlyClosed({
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
  setActiveDir,
  setEngaged,
  setError,
}: {
  stateRef: Latest<WorkspaceLayout>;
  readyRef: Latest<boolean>;
  operations: SessionOperations;
  summariesRef: Latest<Record<string, string>>;
  engagedRef: Latest<Record<string, boolean>>;
  activityRef: Latest<Record<string, boolean>>;
  delegationRef: Latest<Record<string, SessionDelegation>>;
  /** the closed-count overlay that covers an immediate ⌘W → ⌘⇧T */
  beginPendingClose: () => () => void;
  moveOperator: (dir: string, tabId: string | null) => void;
  setProjects: Dispatch<SetStateAction<Project[]>>;
  setPinnedTabId: Dispatch<SetStateAction<string | null>>;
  setSummaries: Dispatch<SetStateAction<Record<string, string>>>;
  setActiveDir: Dispatch<SetStateAction<string | null>>;
  setEngaged: Dispatch<SetStateAction<Record<string, boolean>>>;
  setError: Dispatch<SetStateAction<string | null>>;
}) {
  /**
   * How many drafts have been thrown away (BUG-041).
   *
   * The empty-Project composer and the draft tab that continues it are ONE
   * React element, so materialising that tab must not remount the surface the
   * operator is mid-gesture in. That continuity has to end somewhere, and a
   * DISCARDED draft is the only place it should: the composer that replaces a
   * thrown-away draft is a new one and must not inherit its task or its setup.
   *
   * Deliberately a count, not a Record keyed by Project. Only the active
   * Project's composer is ever mounted, and a draft can only be closed from
   * the Project it belongs to, so a per-Project key would buy precision no
   * reachable interaction can observe — while making this hook hold a
   * `Record<string, …>` that is not keyed by a Session identity, which is the
   * one thing `session-scope.test.tsx` asks it never to do (BUG-037).
   */
  const [draftDiscards, setDraftDiscards] = useState(0);
  /** Close/archive work is tracked so browser-style reopen cannot race the
   * optimistic strip removal and read the ledger before the entry lands. */
  const closeInFlightRef = useRef<Set<Promise<CloseOutcome>>>(new Set());

  /** Repeated ⌘⇧T requests are a FIFO queue over a LIFO ledger: each request
   * waits for the previous take, then restores the next-newest entry. */
  const reopenLastClosedQueueRef = useRef<Promise<void>>(Promise.resolve());

  /** remove a tab from the layout (shared by every close path); closing
   *  the active tab activates its right neighbor, like Chrome (D24) */
  const removeTabFromLayout = useCallback(
    (tabId: string) => {
      setPinnedTabId(cur => (cur === tabId ? null : cur));
      setProjects(prev => removeTab(prev, tabId));
    },
    [setPinnedTabId, setProjects]
  );

  // One preflight for a tab and a whole Project. A busy member must
  // refuse the entire Project before any sibling vanishes.
  const closeBlocked = useCallback(
    (tabId: string): string | null => {
      const tab = stateRef.current.projects
        .flatMap(group => group.tabs)
        .find(item => item.id === tabId);
      if (!tab) return 'This tab is already closed.';
      if (isRemoteAgentTab(tab)) return null;
      if (!window.electron?.pty)
        return 'Reconnect to the desktop app before closing this tab.';
      if (
        operations.isBusy(tabId) ||
        // A start push can promote the tab before a retry answers. Keep
        // its close blocked through both phases so an optimistic rollback
        // cannot hide cancellation from the outstanding Shell command.
        (tab.lifecycle !== 'draft' &&
          operations.isStarting(tab.durableSessionId)) ||
        (tab.resumeState === 'resuming' && !tab.unconfirmedStart)
      )
        return 'A Session is still changing. Try closing it again when it finishes.';
      return null;
    },
    [operations, stateRef]
  );

  /** Close grammar (D27): ⌘W CLOSES, like Chrome. A started live agent
   *  gets ONE in-app confirm (the caller renders it and re-calls with
   *  force); drafts, unstarted tabs, and stopped tabs close instantly.
   *  The removal is OPTIMISTIC — the tab leaves the strip in a single
   *  transition and the stop/archive runs behind it, so a close never
   *  flickers through stopped/restore states. */
  const closeTab = useCallback(
    (tabId: string, opts: { force?: boolean } = {}): Promise<CloseOutcome> => {
      const operation = (async (): Promise<CloseOutcome> => {
        const { projects: gs } = stateRef.current;
        const g = gs.find(x => x.tabs.some(t => t.id === tabId));
        const tab = g?.tabs.find(t => t.id === tabId);
        const blocked = closeBlocked(tabId);
        if (blocked || !g || !tab)
          return {
            kind: 'noop',
            reason: blocked ?? 'This tab is already closed.',
          };
        if (isRemoteAgentTab(tab)) {
          // ⌘W on a coworker closes the VIEW (doc: "closing its tab closes
          // the Exawatt view, not the remote worker"). No confirm, because
          // nothing is lost; no stop, no archive, no ledger entry, and not one
          // byte to the source. Its work carries on and Exawatt stops looking.
          removeTabFromLayout(tabId);
          return { kind: 'view-closed', title: tab.title };
        }
        // Everything past here stops or archives a local process, so it needs
        // the PTY bridge; closing a coworker's view never did.
        const api = window.electron!.pty;
        if (tab.lifecycle === 'draft') {
          // ⌘T ⌘W is a friction-free no-op — nothing exists yet
          removeTabFromLayout(tabId);
          // …and the empty-Project composer that takes its place is a NEW
          // draft, not the one just discarded (BUG-041).
          setDraftDiscards(current => current + 1);
          return { kind: 'discarded' };
        }
        const goal = summariesRef.current[tab.durableSessionId] ?? null;
        const live =
          tabIsLive(tab) || !!tab.unconfirmedStart || !!tab.unconfirmedClose;
        const engaged = !!(tab.sessionId && engagedRef.current[tab.sessionId]);
        const discard =
          live &&
          !engaged &&
          !goal &&
          !tab.unconfirmedStart &&
          tab.unconfirmedClose !== true;
        if (live && !discard) {
          if (!opts.force) {
            const sessionDelegation = tab.sessionId
              ? delegationRef.current[tab.sessionId]
              : undefined;
            return {
              kind: 'needs-confirm',
              // The same derivation the tab's own light uses. Asking the
              // activity map directly called a mid-tool-call Agent idle for
              // the three seconds it took to think (BUG-008).
              turn: sessionGlyphState({
                working: !!(
                  tab.sessionId && activityRef.current[tab.sessionId]
                ),
                agent: tab.harness !== 'shell',
                started: true,
                delegatedBusy: sessionDelegationBusy(sessionDelegation),
                blocked: sessionReportedBlocked(sessionDelegation),
                ownTurn: sessionDelegation?.ownTurn,
              }),
            };
          }
        }
        operations.begin(tabId);
        // Optimistic removal releases Session-scoped data on commit. Keep
        // a pending launch here so a refused close can restore its effects.
        const pendingLaunch = operations.cancelLaunch(tab.durableSessionId);
        // one clean transition, then stop + archive behind the strip
        removeTabFromLayout(tabId);
        // Recovery availability follows the same optimistic boundary as the
        // disappearing tab. Main remains authoritative for the durable count;
        // this pending overlay covers immediate ⌘W → ⌘⇧T.
        const settlePendingClose = discard ? null : beginPendingClose();
        const entryData = {
          durableSessionId: tab.durableSessionId,
          title: tab.title,
          titleKind: tab.titleKind,
          goal,
          harness: tab.harness,
          cwd: tab.cwd,
          projectDir: g.dir,
          projectName: g.name,
          harnessSessionId: tab.harnessSessionId,
          initialTask: tab.initialTask,
          sourceRecordExtensions: safeSourceExtensions(
            tab.sourceRecordExtensions
          ),
        };
        // The tab may already have left the strip, or even its Project.
        // Roll it back once, without taking focus from a later gesture.
        const restore = (
          recovered: SessionTab,
          reason: string,
          observedEngagement = false
        ): CloseOutcome => {
          if (pendingLaunch && recovered.unconfirmedStart)
            operations.deferLaunch(recovered.durableSessionId, pendingLaunch);
          setProjects(prev => {
            if (
              prev.some(group =>
                group.tabs.some(
                  item =>
                    isSessionTab(item) &&
                    item.durableSessionId === recovered.durableSessionId
                )
              )
            )
              return prev;
            const index = g.tabs.indexOf(tab);
            const group = prev.find(item => item.dir === g.dir);
            if (!group)
              return [
                ...prev,
                { ...g, tabs: [recovered], activeTabId: recovered.id },
              ];
            const tabs = [...group.tabs];
            tabs.splice(index, 0, recovered);
            return prev.map(item =>
              item === group
                ? {
                    ...group,
                    tabs,
                    activeTabId: group.activeTabId ?? recovered.id,
                  }
                : item
            );
          });
          setActiveDir(current => current ?? g.dir);
          if (goal)
            setSummaries(prev => ({ ...prev, [tab.durableSessionId]: goal }));
          if ((engaged || observedEngagement) && recovered.sessionId) {
            const id = recovered.sessionId;
            setEngaged(prev => ({ ...prev, [id]: true }));
          }
          return { kind: 'noop', reason };
        };
        const stopped: SessionTab = live
          ? {
              ...tab,
              sessionId: null,
              lifecycle: 'stopped-clean',
              resumeState: tab.harnessSessionId
                ? 'ended-resumable'
                : 'identity-missing',
              unconfirmedStart: undefined,
              unconfirmedClose: undefined,
            }
          : tab;
        try {
          if (live) {
            const retry =
              discard && typeof tab.unconfirmedClose === 'object'
                ? tab.unconfirmedClose
                : undefined;
            const stop = await callBridge('pty.closeSession', () =>
              api.closeSession(tab.durableSessionId, retry ?? discard)
            );
            if (stop.status !== 'answered' || !stop.value) {
              const list = await callBridge('pty.list', () => api.list());
              if (list.status !== 'answered')
                return restore(
                  { ...tab, unconfirmedClose: retry ?? true },
                  'Couldn’t confirm the stop. Check this tab again.'
                );
              const current = list.value.find(
                item => item.durableSessionId === tab.durableSessionId
              );
              if (current && !current.exited) {
                void pendingLaunch?.transfer();
                return restore(
                  { ...tab, ...runtimeAdoptionPatch(tab, current, undefined) },
                  'The Session is still running. Try closing it again.',
                  current.engaged
                );
              }
              if (discard) {
                const originalId = retry?.discardExitedPtyId ?? tab.sessionId;
                if (current && current.id === originalId)
                  return restore(
                    {
                      ...stopped,
                      unconfirmedClose: { discardExitedPtyId: current.id },
                    },
                    'The Session stopped. Try closing again to finish discarding it.'
                  );
                return restore(
                  current
                    ? {
                        ...tab,
                        ...runtimeAdoptionPatch(tab, current, undefined),
                      }
                    : stopped,
                  'Couldn’t confirm the discard. Check this Session before closing.'
                );
              }
              if (tab.unconfirmedStart)
                return restore(
                  tab,
                  'Couldn’t confirm the start was cancelled. Check this tab again.'
                );
            }
            if (discard) return { kind: 'discarded' };
          }
          const archive = await callBridge('pty.archiveSession', () =>
            api.archiveSession(entryData)
          );
          if (archive.status === 'answered')
            return { kind: 'closed', entry: archive.value };
          if (archive.status === 'unanswered') {
            const ledger = await callBridge('pty.closedSessions', () =>
              api.closedSessions()
            );
            const entry =
              ledger.status === 'answered' &&
              ledger.value.find(
                item => item.durableSessionId === tab.durableSessionId
              );
            if (entry) return { kind: 'closed', entry };
          }
          return restore(
            stopped,
            'Couldn’t confirm the archive. Check Recently closed before trying again.'
          );
        } finally {
          operations.end(tabId, tab.durableSessionId);
          settlePendingClose?.();
        }
      })();
      closeInFlightRef.current.add(operation);
      void operation.then(
        () => closeInFlightRef.current.delete(operation),
        () => closeInFlightRef.current.delete(operation)
      );
      return operation;
    },
    [
      activityRef,
      beginPendingClose,
      closeBlocked,
      setActiveDir,
      setEngaged,
      setProjects,
      setSummaries,
      delegationRef,
      engagedRef,
      operations,
      removeTabFromLayout,
      stateRef,
      summariesRef,
    ]
  );

  const listClosedSessions = useCallback(async (): Promise<
    ClosedSessionEntry[]
  > => {
    const outcome = await callBridge('pty.closedSessions', () =>
      window.electron!.pty.closedSessions()
    );
    if (outcome.status !== 'answered')
      throw new Error('Couldn’t read Recently closed.');
    return outcome.value;
  }, []);

  /** resurrect a soft-closed Session whole: tab, goal, provider identity,
   *  retained history — the ledger's other half (D23) */
  const reopenClosedSession = useCallback(
    async (
      selected: string | ClosedSessionEntry,
      reuseTabId?: string
    ): Promise<boolean> => {
      const api = window.electron?.pty;
      if (!api?.reopenSession) return false;
      // The ledger read is a main-process round trip; ⌘⇧T must not land on
      // whichever tab the operator moved to while it was in flight.
      const claim = reuseTabId
        ? operatorPosition.claimTab(
            stateRef.current.projects.find(group =>
              group.tabs.some(tab => tab.id === reuseTabId)
            )?.dir ?? '',
            reuseTabId
          )
        : operatorPosition.claimHere();
      let entry: ClosedSessionEntry | null;
      let tab: ReturnType<typeof tabFromClosedEntry>;
      try {
        // Main takes the entry before sending its reply. Keep the actual
        // selection until we know which side now owns it.
        const saved =
          typeof selected === 'string'
            ? (await listClosedSessions()).find(
                item => item.durableSessionId === selected
              )
            : selected;
        if (!saved) {
          setError('This Session is no longer in Recently closed.');
          return false;
        }
        const { durableSessionId } = saved;
        const outcome = await callBridge('pty.reopenSession', () =>
          api.reopenSession(durableSessionId)
        );
        if (outcome.status === 'failed') throw new Error(outcome.message);
        if (outcome.status === 'unanswered') {
          const ledger = await callBridge('pty.closedSessions', () =>
            api.closedSessions()
          );
          if (
            ledger.status === 'answered' &&
            ledger.value.some(
              item => item.durableSessionId === durableSessionId
            )
          ) {
            setError('Couldn’t confirm the reopen. Check Recently closed.');
            return false;
          }
          // If both replies were lost keep a stopped tab. It can be
          // reconciled by durable id without launching a process.
          if (ledger.status !== 'answered')
            setError(
              'The tab was restored. Check Recently closed before reopening it again.'
            );
          entry = saved;
        } else {
          entry = outcome.value;
        }
        if (!entry) {
          setError('This Session is no longer in Recently closed.');
          return false;
        }
        tab = tabFromClosedEntry(entry, reuseTabId ?? newTabId());
      } catch (cause) {
        const detail = cause instanceof Error ? ` ${cause.message}` : '';
        setError(`Could not reopen this Session.${detail}`);
        return false;
      }
      if (entry.goal) {
        setSummaries(prev => ({
          ...prev,
          [entry.durableSessionId]: entry.goal as string,
        }));
      }
      const mayMove = claim.stillCurrent();
      const matches = (candidate: Project['tabs'][number]) =>
        isSessionTab(candidate) &&
        candidate.durableSessionId === entry.durableSessionId;
      const existing = stateRef.current.projects.find(project =>
        project.tabs.some(matches)
      );
      const target = existing?.tabs.find(matches);
      setProjects(prev =>
        prev.some(project => project.tabs.some(matches))
          ? prev
          : placeTab(
              prev,
              { dir: entry.projectDir, name: entry.projectName },
              tab,
              reuseTabId
            )
      );
      if (mayMove)
        moveOperator(existing?.dir ?? entry.projectDir, target?.id ?? tab.id);
      return true;
    },
    [
      listClosedSessions,
      moveOperator,
      setError,
      setProjects,
      setSummaries,
      stateRef,
    ]
  );

  /** Browser-style reopen (D39): each request runs after any earlier request
   * and after all close operations already in flight, then takes the ledger's
   * newest entry. Reopen restores a stopped tab; it never starts a process. */
  const reopenLastClosedSession = useCallback((): boolean => {
    const api = window.electron?.pty;
    if (!readyRef.current || !api?.closedSessions || !api.reopenSession) {
      return false;
    }
    // Capture only prior closes. Each stage awaits a finite set of
    // preload-bounded bridge calls. A dropped close must never reopen
    // an unrelated, older entry.
    const closing = [...closeInFlightRef.current];
    const run = reopenLastClosedQueueRef.current.then(async () => {
      const outcomes = await Promise.all(closing);
      if (outcomes.some(outcome => outcome.kind === 'noop')) {
        setError(
          'A tab couldn’t close. Check Recently closed before reopening.'
        );
        return;
      }
      const [latest] = await listClosedSessions();
      if (!latest) return;
      await reopenClosedSession(latest);
    });
    reopenLastClosedQueueRef.current = run.catch(() => {
      setError('Could not reopen the last closed tab.');
    });
    return true;
  }, [listClosedSessions, readyRef, reopenClosedSession, setError]);

  return {
    draftDiscards,
    closeTab,
    closeBlocked,
    reopenClosedSession,
    reopenLastClosedSession,
    listClosedSessions,
  };
}
