/**
 * Roadmap lens data hook (ENG-017): reads the focused Project's roadmap
 * file over the dumb `roadmap:read` IPC, parses it renderer-side with
 * `@exawatt/core` (decision 0011), gathers per-session git evidence, runs
 * closed-vocabulary link inference, and builds the pure ui-model lens view.
 *
 * Refresh triggers: project switch, session set change, window focus (same
 * trigger the settings store uses), explicit refresh, and the main-process
 * roadmap file-change broadcast. The watch behind that broadcast belongs to
 * `useFleetRoadmapAttention`, which watches every open Project.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { callBridge } from '@/lib/bridge';
import { useLatestRequest } from '@/hooks/use-latest-request';
import {
  inferSessionLinks,
  parseRoadmap,
  type SessionLink,
  type SessionLinkCandidate,
} from '@exawatt/core';
import {
  buildRoadmapLens,
  type RoadmapLensRead,
  type RoadmapLensSessionInput,
  type RoadmapRecentChange,
  type RoadmapLensView,
} from '@exawatt/ui-model';
import type {
  RoadmapDeliveryRead,
  RoadmapSessionEvidence,
  RoadmapUndoResult,
  RoadmapWriteAction,
  RoadmapWriteResult,
} from '@exawatt/core/desktop-bridge';

/** A landing crosses the queue head in about ten seconds; the trail polls
 *  on that scale so the lens moves while the operator watches. */
const ACTIVITY_POLL_MS = 10_000;

/** What the workspace knows about a live session in the focused Project. */
export interface RoadmapSessionDescriptor {
  sessionId: string;
  tabId: string;
  title: string;
  harness: string;
  cwd: string;
  contextSummary: string | null;
  initialTask: string | null;
  needsAttention: boolean;
  startedAt: number | null;
  turnState: RoadmapLensSessionInput['turnState'];
}

type MutationFailure = { status: 'unanswered' | 'failed'; message: string };

export interface ProjectRoadmap {
  view: RoadmapLensView;
  refresh: () => void;
  write: (
    action: RoadmapWriteAction,
    confirmed?: boolean
  ) => Promise<RoadmapWriteResult | MutationFailure>;
  undo: (token: string) => Promise<RoadmapUndoResult | MutationFailure>;
}

/** `roadmap:read`-shaped result an injected source resolves to. */
export type RoadmapReadResult =
  | { status: 'ok'; text: string; file: string; mtimeMs: number }
  | { status: 'none'; checked: string[] }
  | { status: 'error'; error: string };

/**
 * Injected roadmap source (ENG-027 W2): the Demo Workspace serves fixture
 * markdown through the SAME hook and parser instead of the `roadmap:read`
 * IPC. Must be referentially stable (module fn / useCallback). When set, git
 * evidence and file watching are skipped — the source is not a filesystem.
 */
export type RoadmapReadSource = (
  projectDir: string
) => RoadmapReadResult | Promise<RoadmapReadResult>;

/**
 * Injected delivery-queue source (ENG-027 W14): the Demo Workspace draws its
 * tick's landings through the SAME lens instead of the `roadmap:activity`
 * IPC. Synchronous, because it projects a frame already in memory; null is
 * no readable queue, which the lens renders as nothing. Honoured only beside
 * an injected `readSource`: a live Project never reads an injected queue.
 */
export type RoadmapLandingsSource = (
  projectDir: string
) => RoadmapDeliveryRead | null;

export function useProjectRoadmap(
  projectDir: string | null,
  sessions: RoadmapSessionDescriptor[] = [],
  /** declared-at-launch links (S4); they override inference in the lens */
  declaredLinks: SessionLink[] = [],
  readSource?: RoadmapReadSource,
  landingsSource?: RoadmapLandingsSource
): ProjectRoadmap {
  const [read, setRead] = useState<RoadmapLensRead>({ status: 'loading' });
  const [evidence, setEvidence] = useState<
    Record<string, RoadmapSessionEvidence>
  >({});
  // The repository's activity (S13.4 commits, S16 delivery queue) arrives on
  // one read. A failed read leaves the queue null, which renders as nothing:
  // an unreadable queue is never shown as an empty one.
  const [activity, setActivity] = useState<{
    changes: RoadmapRecentChange[];
    landings: RoadmapDeliveryRead | null;
  }>({ changes: [], landings: null });
  // Two channels: a refresh of the document must not be overwritten by an
  // older document read, and likewise for the activity trail.
  const documentReads = useLatestRequest();
  const activityReads = useLatestRequest();

  const load = useCallback(() => {
    // Invalidate the previous Project even when the new one has no folder.
    const ticket = documentReads.begin();
    const api = window.electron?.roadmap;
    if (!projectDir || (!readSource && !api)) {
      setRead({ status: 'loading' });
      return;
    }
    const readDocument = async (): Promise<RoadmapReadResult> => {
      if (readSource) return readSource(projectDir);
      const outcome = await callBridge('roadmap.read', () =>
        api!.read(projectDir)
      );
      if (outcome.status === 'answered' && outcome.value.status !== 'error')
        return outcome.value;
      // A rejected invoke and a typed file error can both include local paths.
      return {
        status: 'error',
        error:
          outcome.status === 'unanswered'
            ? 'The read timed out. Check the file before editing again.'
            : 'Check that the roadmap file is accessible.',
      };
    };
    void readDocument()
      .then(result => {
        if (!ticket.current) return;
        if (result.status === 'ok') {
          const doc = parseRoadmap(result.text, {
            projectDir,
            file: result.file,
          });
          setRead(prev =>
            prev.status === 'ok' &&
            prev.doc.contentHash === doc.contentHash &&
            prev.doc.file === doc.file
              ? prev
              : { status: 'ok', doc, mtimeMs: result.mtimeMs }
          );
        } else if (result.status === 'none') {
          setRead({ status: 'none', checked: result.checked });
        } else {
          setRead({ status: 'error', error: result.error });
        }
      })
      .catch(() => {
        if (!ticket.current) return;
        setRead({
          status: 'error',
          error: 'Check the roadmap file and its format.',
        });
      });
  }, [documentReads, projectDir, readSource]);

  const loadActivity = useCallback(() => {
    const api = window.electron?.roadmap;
    const ticket = activityReads.begin();
    if (readSource || !projectDir || !api?.activity) {
      setActivity({ changes: [], landings: null });
      return;
    }
    void api
      .activity(projectDir)
      .then(result => {
        if (ticket.current)
          setActivity({ changes: result.changes, landings: result.landings });
      })
      .catch(() => {
        if (ticket.current) setActivity({ changes: [], landings: null });
      });
  }, [activityReads, projectDir, readSource]);

  useEffect(() => {
    // show the shimmer only across project switches, not focus refreshes
    setRead({ status: 'loading' });
    load();
    loadActivity();
  }, [load, loadActivity]);

  // Commits do not necessarily touch the roadmap file, and a landing moves
  // through the queue in seconds. Keep the bounded activity trail live while
  // the Project lens exists without adding a second watcher or treating git
  // as project state.
  useEffect(() => {
    if (readSource || !projectDir) return;
    const timer = window.setInterval(loadActivity, ACTIVITY_POLL_MS);
    return () => window.clearInterval(timer);
  }, [loadActivity, projectDir, readSource]);

  // git evidence per unique session cwd (worktrees carry their own branch)
  const cwdKey = useMemo(
    () => [...new Set(sessions.map(s => s.cwd))].sort().join('\n'),
    [sessions]
  );
  const loadEvidence = useCallback(() => {
    const api = window.electron?.roadmap;
    // an injected source is not a filesystem: no git evidence to gather
    if (readSource || !api || cwdKey === '') return;
    for (const cwd of cwdKey.split('\n')) {
      void api
        .sessionEvidence(cwd)
        .then(result =>
          setEvidence(prev =>
            prev[cwd]?.branch === result.branch &&
            prev[cwd]?.commitSubjects.join('\n') ===
              result.commitSubjects.join('\n')
              ? prev
              : { ...prev, [cwd]: result }
          )
        )
        .catch(() => {});
    }
  }, [cwdKey, readSource]);
  useEffect(loadEvidence, [loadEvidence]);

  useEffect(() => {
    const onFocus = () => {
      load();
      loadEvidence();
      loadActivity();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [load, loadEvidence, loadActivity]);

  // live updates (S5): main watches the roadmap file's directory and
  // broadcasts; a change to THIS project's roadmap reparses immediately —
  // an agent committing a roadmap edit shows up without a focus round-trip.
  //
  // This lens LISTENS but no longer owns the watch (BUG-026):
  // `useFleetRoadmapAttention` watches every open Project, and two owners of
  // one per-directory watcher fight — whichever unwatched first (a Project
  // switch here) would blind the other, and fleet-wide attention would go
  // stale for the Project the operator just left.
  useEffect(() => {
    const api = window.electron?.roadmap;
    // fixture sources never change on disk — nothing to listen for
    if (readSource || !projectDir || !api) return;
    const off = api.onFileChanged?.(({ projectDir: changed }) => {
      if (changed === projectDir) {
        load();
        loadActivity();
      }
    });
    return () => off?.();
  }, [projectDir, load, loadActivity, readSource]);

  const view = useMemo(() => {
    const inputs: RoadmapLensSessionInput[] = sessions.map(s => ({
      sessionId: s.sessionId,
      tabId: s.tabId,
      title: s.title,
      harness: s.harness,
      needsAttention: s.needsAttention,
      startedAt: s.startedAt,
      turnState: s.turnState,
    }));
    let links: SessionLink[] = declaredLinks;
    if (read.status === 'ok' && projectDir) {
      const candidates: SessionLinkCandidate[] = sessions.map(s => ({
        sessionId: s.sessionId,
        tabId: s.tabId,
        projectDir,
        title: s.title,
        contextSummary: s.contextSummary,
        initialTask: s.initialTask,
        cwd: s.cwd,
        branch: evidence[s.cwd]?.branch ?? null,
        worktreeDirname: evidence[s.cwd]?.worktreeDirname ?? null,
        commitSubjects: evidence[s.cwd]?.commitSubjects ?? [],
      }));
      const declaredSessions = new Set(declaredLinks.map(l => l.sessionId));
      links = [
        ...declaredLinks,
        ...inferSessionLinks(read.doc, candidates).filter(
          l => !declaredSessions.has(l.sessionId)
        ),
      ];
    }
    // An injected source is not a repository: its landings come from the
    // same injection (the Demo tick), never from the activity read, and a
    // live Project never reads an injected queue.
    const landings = readSource
      ? projectDir
        ? (landingsSource?.(projectDir) ?? null)
        : null
      : activity.landings;
    return buildRoadmapLens({
      read,
      sessions: inputs,
      links,
      recentChanges: activity.changes,
      landings,
    });
  }, [
    read,
    sessions,
    declaredLinks,
    evidence,
    projectDir,
    activity,
    readSource,
    landingsSource,
  ]);

  // A previous Project's completion must never start a new read of its
  // file and supersede the current Project's view (BUG-362).
  const mutations = useLatestRequest();
  useEffect(() => () => mutations.invalidate(), [load, mutations]);
  const runMutation = useCallback(
    async <T extends RoadmapWriteResult | RoadmapUndoResult>(
      label: 'roadmap.writeState' | 'roadmap.undoState',
      call: () => Promise<T>
    ): Promise<T | MutationFailure> => {
      const ticket = mutations.begin();
      const outcome = await callBridge(label, call);
      if (outcome.status === 'failed')
        return {
          status: 'failed',
          message: 'Couldn’t complete the roadmap request.',
        };
      // Main may still commit a timed-out edit. Refresh without replaying
      // it, and keep listening for the file-change broadcast.
      if (
        ticket.current &&
        (outcome.status === 'unanswered' ||
          outcome.value.status === 'applied' ||
          outcome.value.status === 'refused')
      )
        load();
      return outcome.status === 'answered'
        ? outcome.value
        : {
            status: 'unanswered',
            message:
              'Couldn’t confirm the change. Check the roadmap before trying again.',
          };
    },
    [load, mutations]
  );

  const write = useCallback<ProjectRoadmap['write']>(
    async (action, confirmed = false) => {
      const api = window.electron?.roadmap;
      if (!api?.writeState || !projectDir || read.status !== 'ok') {
        return {
          status: 'failed',
          message: 'Roadmap writes are unavailable',
          permission: 'roadmap-state-write',
        };
      }
      return runMutation('roadmap.writeState', () =>
        api.writeState({
          projectDir,
          file: read.doc.file,
          expectedContentHash: read.doc.contentHash,
          action,
          confirmed,
        })
      );
    },
    [runMutation, projectDir, read]
  );

  const undo = useCallback<ProjectRoadmap['undo']>(
    async token => {
      const api = window.electron?.roadmap;
      if (!api?.undoState)
        return { status: 'failed', message: 'Roadmap undo is unavailable' };
      return runMutation('roadmap.undoState', () => api.undoState(token));
    },
    [runMutation]
  );

  return { view, refresh: load, write, undo };
}
