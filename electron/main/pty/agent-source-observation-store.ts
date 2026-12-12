/**
 * Disk-backed last-known-good Agent Source observations (BUG-062 / BUG-082).
 *
 * The registry's in-process cache lasts five seconds, so any ⌘T more than
 * five seconds after the last one re-ran every login-shell probe before the
 * composer would paint a chip or enable Start: thirteen shells and four to
 * five seconds on the operator's machine, in front of a design partner. What
 * the probes answer changes on the order of days. So the last COMPLETE
 * observation of each source is remembered here, the composer paints from it
 * immediately with its honest age, and this process revalidates behind it.
 *
 * Only a complete observation is remembered: one whose every probe answered
 * and whose state is a claim (`agentSourceObservationComplete`). A probe that
 * timed out writes nothing, so the memory stays what it was and ages, which
 * is exactly what "stale" means. Simulated sources are not remembered; they
 * cost nothing to produce.
 *
 * ## Size class (decision `0039`)
 *
 * - shape: one row per adapter id, keyed by adapter id;
 * - bound: at most one row per declared adapter (`AGENT_SOURCE_ADAPTER_IDS`),
 *   each no older than `OBSERVATION_MAX_AGE_MS` behind the NEWEST row
 *   (anchored on the data, not the clock), and every row observed through the
 *   same login shell as the newest write, because a shell change changes the
 *   PATH the facts were read from;
 * - future tolerance (decision `0039` amendment, BUG-182): the anchor is the
 *   newest row clamped to wall time plus a day (`retentionAnchorMs`, the
 *   rule consumption samples use), so one row stamped by a fast clock cannot
 *   evict the others; a row stamped past that is itself evicted, and a row
 *   stamped ahead of wall time never refuses a real observation;
 * - eviction owner: `AgentSourceObservationStore.remember` at every write,
 *   plus one sweep when the file is first loaded.
 */

import * as path from 'path';
import { describeUnreadableConfig } from '@exawatt/core/server';
import {
  recordStoreDiagnostic,
  replaceFileAtomicAsync,
  storeErrorCode,
} from '../atomic-json-file';
import { jsonStateGrammar, readPersistedState } from '../persisted-state-file';
import {
  AGENT_SOURCE_ADAPTER_IDS,
  agentSourceObservationComplete,
  retentionAnchorMs,
  type AgentSourceAdapterId,
  type AgentSourceSnapshot,
} from '@exawatt/core';

/** A memory older than this behind the newest one is not worth painting. */
export const OBSERVATION_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
const STORE_FILE = 'agent-source-observations.json';
const SCHEMA_VERSION = 1;

interface ObservationRow {
  /** The login shell the facts were read through. */
  shell: string;
  observedAt: number;
  snapshot: AgentSourceSnapshot;
}

interface ObservationFile {
  schemaVersion: number;
  rows: Partial<Record<AgentSourceAdapterId, ObservationRow>>;
}

function emptyFile(): ObservationFile {
  return { schemaVersion: SCHEMA_VERSION, rows: {} };
}

function isAdapterId(value: unknown): value is AgentSourceAdapterId {
  return (
    typeof value === 'string' &&
    (AGENT_SOURCE_ADAPTER_IDS as readonly string[]).includes(value)
  );
}

function validSnapshot(value: unknown): value is AgentSourceSnapshot {
  if (!value || typeof value !== 'object') return false;
  const snapshot = value as Partial<AgentSourceSnapshot>;
  return (
    isAdapterId(snapshot.adapterId) &&
    typeof snapshot.id === 'string' &&
    typeof snapshot.state === 'string' &&
    typeof snapshot.observedAt === 'number' &&
    Number.isFinite(snapshot.observedAt) &&
    Array.isArray(snapshot.unobservedProbes) &&
    snapshot.observation !== undefined &&
    snapshot.facts !== undefined &&
    snapshot.actions !== undefined
  );
}

/** Any JSON object is this store's file; rows are judged one by one below. */
const STORED = jsonStateGrammar<Record<string, unknown>>(value =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
);

function parseFile(raw: Record<string, unknown>): ObservationFile {
  const candidate = raw as Partial<ObservationFile>;
  if (candidate.schemaVersion !== SCHEMA_VERSION) return emptyFile();
  if (!candidate.rows || typeof candidate.rows !== 'object') {
    return emptyFile();
  }
  const rows: ObservationFile['rows'] = {};
  for (const [key, value] of Object.entries(candidate.rows)) {
    if (!isAdapterId(key) || !value || typeof value !== 'object') continue;
    const row = value as Partial<ObservationRow>;
    if (
      typeof row.shell !== 'string' ||
      typeof row.observedAt !== 'number' ||
      !Number.isFinite(row.observedAt) ||
      !validSnapshot(row.snapshot) ||
      row.snapshot.adapterId !== key
    ) {
      continue;
    }
    rows[key] = {
      shell: row.shell,
      observedAt: row.observedAt,
      snapshot: row.snapshot,
    };
  }
  return { schemaVersion: SCHEMA_VERSION, rows };
}

/**
 * The eviction owner. Pure over a parsed file so the bound is testable
 * without a disk, and called from every path that WRITES the file.
 *
 * `nowMs` is read at every call, never captured: it only bounds how far
 * ahead of wall time the newest row may move the anchor.
 *
 * Returns how many rows were removed.
 */
export function evictObservationRows(
  file: ObservationFile,
  options: { shell: string | null; nowMs: number; maxAgeMs?: number }
): number {
  const maxAgeMs = options.maxAgeMs ?? OBSERVATION_MAX_AGE_MS;
  let removed = 0;
  const rows = Object.entries(file.rows) as Array<
    [AgentSourceAdapterId, ObservationRow]
  >;
  const anchor = retentionAnchorMs(
    rows.reduce((max, [, row]) => Math.max(max, row.observedAt), 0),
    options.nowMs
  );
  for (const [key, row] of rows) {
    // Negative only for a row stamped past the tolerance: a memory that
    // cannot be dated honestly is not worth painting.
    const behind = anchor - row.observedAt;
    if (
      (options.shell !== null && row.shell !== options.shell) ||
      behind > maxAgeMs ||
      behind < 0
    ) {
      delete file.rows[key];
      removed += 1;
    }
  }
  return removed;
}

export class AgentSourceObservationStore {
  private file: ObservationFile | null = null;
  /**
   * Why the file on disk cannot be read, while it cannot. A memory that is
   * there and unreadable is not an empty one: nothing is written over it,
   * this process serves what it observes itself, and each access reads again.
   */
  private unreadable: string | null = null;
  private loading: Promise<ObservationFile> | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly directory: () => string,
    private readonly now: () => number = () => Date.now()
  ) {}

  private filePath(): string {
    return path.join(this.directory(), STORE_FILE);
  }

  private load(): Promise<ObservationFile> {
    if (this.file && this.unreadable === null) {
      return Promise.resolve(this.file);
    }
    this.loading ??= this.readFile().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  private async readFile(): Promise<ObservationFile> {
    const read = await readPersistedState(this.filePath(), STORED);
    if (read.status === 'unreadable') {
      const cause = describeUnreadableConfig(read.cause);
      if (cause !== this.unreadable) {
        recordStoreDiagnostic('store.read-unavailable', {
          store: STORE_FILE,
          cause,
        });
      }
      this.unreadable = cause;
      this.file ??= emptyFile();
      return this.file;
    }
    // Missing, or damaged and set aside with its bytes: a clean memory.
    const file = read.status === 'ok' ? parseFile(read.value) : emptyFile();
    // What this process observed while the file could not be read is newer.
    const observed = Object.keys(this.file?.rows ?? {}).length;
    Object.assign(file.rows, this.file?.rows);
    this.file = file;
    this.unreadable = null;
    // Reclaim under the bound on first touch, before any probe has run.
    const removed = evictObservationRows(file, {
      shell: null,
      nowMs: this.now(),
    });
    if (
      removed > 0 ||
      observed > 0 ||
      (read.status === 'ok' && read.value.schemaVersion !== SCHEMA_VERSION)
    ) {
      await this.persist(file);
    }
    return file;
  }

  /**
   * Every remembered observation read through `shell`. A row read through a
   * different shell is not painted: its PATH is not this PATH.
   */
  async read(
    shell: string
  ): Promise<Map<AgentSourceAdapterId, AgentSourceSnapshot>> {
    const file = await this.load();
    const remembered = new Map<AgentSourceAdapterId, AgentSourceSnapshot>();
    for (const [key, row] of Object.entries(file.rows) as Array<
      [AgentSourceAdapterId, ObservationRow]
    >) {
      if (row.shell === shell) remembered.set(key, row.snapshot);
    }
    return remembered;
  }

  /** Remember a complete live observation. Anything else writes nothing. */
  async remember(shell: string, snapshot: AgentSourceSnapshot): Promise<void> {
    if (
      snapshot.observation.origin !== 'live' ||
      snapshot.adapterId === 'demo' ||
      !agentSourceObservationComplete(snapshot)
    ) {
      return;
    }
    const file = await this.load();
    const now = this.now();
    const current = file.rows[snapshot.adapterId];
    // Only a genuinely newer row refuses: two probes of this process that
    // finished out of order. A row stamped ahead of wall time is not newer,
    // it is misdated, and holding it would pin the memory until the clock
    // caught up (BUG-182).
    if (
      current &&
      current.observedAt > snapshot.observedAt &&
      current.observedAt <= now
    ) {
      return;
    }
    file.rows[snapshot.adapterId] = {
      shell,
      observedAt: snapshot.observedAt,
      snapshot,
    };
    evictObservationRows(file, { shell, nowMs: now });
    await this.persist(file);
  }

  /** How many rows the store currently holds. Diagnostics and tests. */
  async size(): Promise<number> {
    return Object.keys((await this.load()).rows).length;
  }

  private persist(file: ObservationFile): Promise<void> {
    // Never replace a memory that could not be read.
    if (this.unreadable !== null) return this.writing;
    const snapshot = JSON.stringify(file);
    const target = this.filePath();
    // Serialize writes: two registry reads finishing together replace the
    // file one after the other.
    this.writing = this.writing.then(async () => {
      try {
        await replaceFileAtomicAsync(target, snapshot);
      } catch (error) {
        // A memory that cannot be persisted is a slower next launch, not a
        // broken one. The in-memory copy still serves this process.
        recordStoreDiagnostic('store.write-failed', {
          store: STORE_FILE,
          code: storeErrorCode(error),
        });
      }
    });
    return this.writing;
  }
}
