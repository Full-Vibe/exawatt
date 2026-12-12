/**
 * Session operations in flight: a resume, a model change, or a Project pause.
 *
 * Two facts ride on them. A tab with an operation in flight refuses a second
 * one (and a close). And a PTY exit can arrive before the IPC reply that
 * introduces the replacement incarnation, so an exit for a Session with an
 * operation in flight is kept, by incarnation, until that operation ends —
 * otherwise the reply would adopt a process that is already gone.
 *
 * The exits live in a Session-scoped map the workspace declares through its
 * one owner (BUG-037), so a Session the layout forgets is released here too.
 */
import { callBridge } from '@/lib/bridge';
import type {
  PtyCreateOptions,
  PtyCreateResult,
  PtySessionRecord,
} from '@exawatt/core/desktop-bridge';
import type { ObservedExit, Project } from './workspace-model';
import { isSessionTab } from './workspace-model';

/** Closing cancels Shell input even if the process proves impossible to
 * stop. Its ledger still has to reflect that the Session is running. */
export interface PendingLaunch {
  transfer: () => Promise<void>;
  sendInput?: (id: string) => void;
}

export class SessionOperations {
  /** tab ids with an operation in flight */
  private readonly busy = new Set<string>();

  // These are bounded requests, including launches whose tab doesn't
  // exist yet. A start push can beat a lost reply AND an unanswered list.
  private readonly starts = new Map<string, PtySessionRecord | null>();

  recordStart(session: PtySessionRecord): boolean {
    if (!this.starts.has(session.durableSessionId)) {
      // The reply and the follow-up list may both have timed out before
      // this push. Consume the pending launch before the tab goes live.
      this.completeLaunch(session);
      return false;
    }
    this.starts.set(session.durableSessionId, session);
    return true;
  }

  /** Never mint a replacement id on silence. The only retry is explicit,
   * against the same durable Session (main's ensureRunning joins it). */
  async start(
    api: NonNullable<typeof window.electron>['pty'],
    options: PtyCreateOptions & { durableSessionId: string }
  ): Promise<PtyCreateResult | 'unanswered'> {
    const id = options.durableSessionId;
    if (this.starts.has(id)) return 'unanswered';
    this.starts.set(id, null);
    try {
      const result = await callBridge('pty.create', () => api.create(options));
      const pushed = this.starts.get(id);
      if (pushed && (result.status !== 'answered' || !result.value.ok))
        return { ok: true, session: pushed };
      if (result.status === 'answered') {
        if (
          result.value.ok &&
          pushed?.exited &&
          pushed.id === result.value.session.id
        ) {
          return { ok: true, session: pushed };
        }
        return result.value;
      }
      if (result.status === 'failed')
        return { ok: false, error: result.message };
      const list = await callBridge('pty.list', () => api.list());
      const observed = this.starts.get(id);
      // An earlier, stopped incarnation can still be in main's list. Only
      // a live row or a start observed during this request identifies it.
      const session =
        observed ??
        (list.status === 'answered'
          ? list.value.find(row => row.durableSessionId === id && !row.exited)
          : null);
      return session ? { ok: true, session } : 'unanswered';
    } finally {
      this.starts.delete(id);
    }
  }

  isStarting(id: string) {
    return this.starts.has(id);
  }

  /** A pending tab owns its launch effects until one answer claims them.
   * A retry and a late broadcast compete for the same completion. */
  deferLaunch(id: string, launch: PendingLaunch) {
    this.pending.current.set(id, launch);
  }

  hasPendingLaunch(id: string) {
    return this.pending.current.has(id);
  }

  /** Only an explicit launch or retry supplies fresh input authority. */
  completeLaunch(session: PtySessionRecord, request?: PendingLaunch) {
    const id = session.durableSessionId;
    const effects = request ?? this.pending.current.get(id);
    this.pending.current.delete(id);
    if (!effects) return;
    void effects.transfer();
    if (!session.exited) effects.sendInput?.(session.id);
  }

  cancelLaunch(id: string): PendingLaunch | undefined {
    const pending = this.pending.current.get(id);
    this.pending.current.delete(id);
    if (pending) return { transfer: pending.transfer };
  }

  constructor(
    /** exits by durable Session, then by PTY incarnation id */
    private readonly exits: {
      readonly current: Map<string, Record<string, ObservedExit>>;
    },
    private readonly pending: {
      readonly current: Map<string, PendingLaunch>;
    }
  ) {}

  isBusy(tabId: string): boolean {
    return this.busy.has(tabId);
  }

  /** Admit an operation. Admission precedes every await in the verb. */
  begin(tabId: string): void {
    this.busy.add(tabId);
  }

  /** The operation settled: its tab is free and its raced exits are spent. */
  end(tabId: string, durableSessionId: string): void {
    this.busy.delete(tabId);
    this.exits.current.delete(durableSessionId);
  }

  /** Keep an exit only while its Session has an operation in flight. */
  recordExit(
    projects: readonly Project[],
    event: {
      id: string;
      durableSessionId: string;
      exitCode: number;
      exitSignal: string | null;
    }
  ): void {
    const { id, durableSessionId, exitCode, exitSignal } = event;
    const start = this.starts.get(durableSessionId);
    if (start?.id === id)
      this.starts.set(durableSessionId, {
        ...start,
        exited: true,
        exitCode,
        exitSignal,
      });
    if (
      projects.some(project =>
        project.tabs.some(
          tab =>
            isSessionTab(tab) &&
            tab.durableSessionId === durableSessionId &&
            this.busy.has(tab.id)
        )
      )
    ) {
      this.exits.current.set(durableSessionId, {
        ...this.exits.current.get(durableSessionId),
        [id]: { exitCode, exitSignal },
      });
    }
  }

  /** How that incarnation ended, if its exit beat the reply. */
  observedExit(
    durableSessionId: string,
    incarnationId: string
  ): ObservedExit | undefined {
    return this.exits.current.get(durableSessionId)?.[incarnationId];
  }
}
