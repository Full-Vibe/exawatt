import { safeSourceExtensions } from '@exawatt/core/desktop-bridge';
import { readJsonDocument, writeJsonFileAtomic } from '../atomic-json-file';
import type { ClosedSessionEntry } from '@exawatt/core/desktop-bridge';
import type { DiagnosticRecorder } from '../diagnostics-log';
import { sessionFailureCode } from './session-failure-code';

/**
 * Recently-closed Session ledger (ENG-016 D23).
 *
 * Closing a stopped tab is a soft delete: the Session's identity (title,
 * goal, provider conversation id, project, stated task) lands here while
 * its retained terminal history stays on disk. "Reopen closed Session"
 * takes the entry back and the tab resurrects whole. Entries past the
 * retention window are reaped — only then is retained history deleted,
 * making the reap the app's ONLY destroyer of session data.
 *
 * The reap asks one more question before it destroys anything (BUG-358): is
 * this Session still a tab in the saved workspace layout? A Force Quit just
 * after an archive, before the layout save, leaves the Session in both
 * places. The operator sees an open tab, so its history is kept.
 *
 * Pure Node (no Electron imports) so it unit-tests directly.
 */

export const CLOSED_SESSION_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

interface StoredLedgerV1 {
  v: 1;
  entries: ClosedSessionEntry[];
}

function validEntry(e: unknown): e is ClosedSessionEntry {
  if (typeof e !== 'object' || e === null) return false;
  const entry = e as Record<string, unknown>;
  return (
    typeof entry.durableSessionId === 'string' &&
    entry.durableSessionId.length > 0 &&
    typeof entry.title === 'string' &&
    // `titleKind` is deliberately not judged here: a kind a newer build
    // wrote is not damage. `readable` drops it for this run and the stored
    // entry keeps it (BUG-359).
    typeof entry.harness === 'string' &&
    (entry.sourceRecordExtensions === undefined ||
      (entry.sourceRecordExtensions !== null &&
        typeof entry.sourceRecordExtensions === 'object' &&
        !Array.isArray(entry.sourceRecordExtensions))) &&
    typeof entry.cwd === 'string' &&
    typeof entry.projectDir === 'string' &&
    typeof entry.projectName === 'string' &&
    typeof entry.closedAt === 'number' &&
    (entry.goal === null || typeof entry.goal === 'string') &&
    (entry.harnessSessionId === null ||
      typeof entry.harnessSessionId === 'string') &&
    (entry.initialTask === null || typeof entry.initialTask === 'string')
  );
}

/** The entry as this build reads it; the stored entry is left as written. */
function readable(entry: ClosedSessionEntry): ClosedSessionEntry {
  const { titleKind, ...rest } = entry;
  return {
    ...rest,
    ...(titleKind === 'default' || titleKind === 'operator'
      ? { titleKind }
      : {}),
    sourceRecordExtensions: safeSourceExtensions(entry.sourceRecordExtensions),
  };
}

export function validClosedSessionLedger(value: unknown): boolean {
  const ledger = value as Partial<StoredLedgerV1> | null;
  return (
    ledger?.v === 1 &&
    Array.isArray(ledger.entries) &&
    ledger.entries.every(validEntry)
  );
}

/**
 * Follow the durable identity upgrades in workspace-state/persisted-layout.ts.
 * An unreadable local tab makes deletion unsafe. Remote tabs have no PTY
 * history. A null layout means no workspace was ever saved.
 */
export function layoutSessionIds(layout: unknown): Set<string> {
  const ids = new Set<string>();
  if (layout === null) return ids;
  const saved = layout as {
    v?: number;
    projects?: unknown;
    initiatives?: unknown;
  };
  if (
    saved?.v !== undefined &&
    (!Number.isInteger(saved.v) || saved.v < 1 || saved.v > 7)
  ) {
    throw new Error('Unsupported saved workspace layout');
  }
  const legacy = saved?.v !== undefined && saved.v < 5;
  const projects = saved?.v === 1 ? saved.initiatives : saved?.projects;
  if (!Array.isArray(projects)) {
    throw new Error('The saved workspace layout has no project list');
  }
  for (const project of projects) {
    if (!Array.isArray(project?.tabs)) {
      throw new Error('A saved project has no tab list');
    }
    for (const tab of project.tabs) {
      if (tab?.kind === 'remote-agent') continue;
      const id = legacy ? tab?.id : tab?.durableSessionId || tab?.id;
      if (typeof id !== 'string' || !id.trim()) {
        throw new Error('A saved tab has no Session identity');
      }
      if (ids.has(id)) {
        if (typeof tab.id !== 'string' || !tab.id.trim()) {
          throw new Error('A duplicate saved Session has no tab identity');
        }
        ids.add(`${tab.id}-session`);
      } else {
        ids.add(id);
      }
    }
  }
  return ids;
}

interface ClosedSessionReapChecks {
  /**
   * The durable Session ids that are still tabs in the saved layout, read
   * fresh for each reap. A rejection means it cannot tell, and the reap
   * deletes nothing.
   */
  openSessionIds?: () => Promise<ReadonlySet<string>>;
  /** `logs/main.jsonl`. */
  record?: DiagnosticRecorder;
}

export class ClosedSessionLedger {
  private entries: ClosedSessionEntry[] | null = null;
  /** Kept entries already recorded, so one stays one line per run. */
  private readonly keptRecorded = new Set<string>();

  constructor(
    private readonly file: string,
    /** deletes a session's retained history — called only at reap time */
    private readonly purgeHistory: (durableSessionId: string) => Promise<void>,
    private readonly now: () => number = () => Date.now(),
    private readonly retentionMs: number = CLOSED_SESSION_RETENTION_MS,
    private readonly checks: ClosedSessionReapChecks = {}
  ) {}

  /** A recovery may have replaced a generation we had already cached. */
  invalidate(): void {
    this.entries = null;
  }

  private load(): ClosedSessionEntry[] {
    if (this.entries) return this.entries;
    const raw = readJsonDocument(
      this.file,
      validClosedSessionLedger
    ) as StoredLedgerV1 | null;
    this.entries = raw?.entries ?? [];
    return this.entries;
  }

  private persist(entries: ClosedSessionEntry[]): void {
    const stored: StoredLedgerV1 = { v: 1, entries };
    writeJsonFileAtomic(this.file, stored, validClosedSessionLedger, {
      keepLastGood: true,
    });
    this.entries = entries;
  }

  /** newest first — the palette's listing order */
  list(): ClosedSessionEntry[] {
    return this.load()
      .map(readable)
      .sort((a, b) => b.closedAt - a.closedAt);
  }

  add(entry: Omit<ClosedSessionEntry, 'closedAt'>): ClosedSessionEntry {
    const stamped: ClosedSessionEntry = {
      ...entry,
      sourceRecordExtensions: safeSourceExtensions(
        entry.sourceRecordExtensions
      ),
      closedAt: this.now(),
    };
    if (!validEntry(stamped)) {
      throw new Error('invalid closed-session entry');
    }
    readJsonDocument(this.file, validClosedSessionLedger);
    // re-closing the same durable Session replaces its older entry
    const next = this.load().filter(
      candidate => candidate.durableSessionId !== entry.durableSessionId
    );
    next.push(stamped);
    this.persist(next);
    return stamped;
  }

  /** remove and return an entry for reopen — history stays untouched */
  take(durableSessionId: string): ClosedSessionEntry | null {
    readJsonDocument(this.file, validClosedSessionLedger);
    const entries = this.load();
    const entry = entries.find(
      candidate => candidate.durableSessionId === durableSessionId
    );
    if (!entry) return null;
    // Reopen restores saved work only. Runtime admission belongs to the
    // source capability boundary; raw identity is valid recovery data.
    this.persist(entries.filter(candidate => candidate !== entry));
    return readable(entry);
  }

  /**
   * Delete expired entries AND their retained history.
   *
   * An expired entry whose Session is still a tab in the saved layout is
   * kept, entry and history both, and looked at again on the next reap: once
   * the tab is closed for real it re-enters the ledger with a new date.
   */
  async reap(): Promise<number> {
    const cutoff = this.now() - this.retentionMs;
    readJsonDocument(this.file, validClosedSessionLedger);
    if (!this.load().some(entry => entry.closedAt <= cutoff)) return 0;
    const open = (await this.checks.openSessionIds?.()) ?? new Set<string>();
    // The layout read was awaited: a Session reopened meanwhile has left the
    // ledger, and must not be reaped from the list read before it.
    readJsonDocument(this.file, validClosedSessionLedger);
    const entries = this.load();
    const expired: ClosedSessionEntry[] = [];
    for (const entry of entries) {
      if (entry.closedAt > cutoff) continue;
      if (!open.has(entry.durableSessionId)) {
        expired.push(entry);
        continue;
      }
      if (this.keptRecorded.has(entry.durableSessionId)) continue;
      this.keptRecorded.add(entry.durableSessionId);
      this.checks.record?.('closed-sessions.reap-kept-open-tab', {
        sessionId: entry.durableSessionId,
      });
    }
    if (expired.length === 0) return 0;
    this.persist(entries.filter(entry => !expired.includes(entry)));
    for (const entry of expired) {
      try {
        await this.purgeHistory(entry.durableSessionId);
      } catch (error) {
        // a failed purge must not resurrect the entry or halt the reap;
        // the orphaned history file is retried implicitly if the session
        // id ever re-enters the ledger
        this.checks.record?.('closed-sessions.purge-failed', {
          sessionId: entry.durableSessionId,
          error: sessionFailureCode(error),
        });
      }
    }
    return expired.length;
  }
}
