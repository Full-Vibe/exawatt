import type { PtySessionRecord } from '@exawatt/core/desktop-bridge';
import { app } from 'electron';
import {
  JsonStoreRecoveryError,
  readJsonDocumentAsync,
  recordStoreDiagnostic,
  recoverJsonFile,
  storeErrorCode,
  writeJsonFileAtomicAsync,
  type JsonStoreRecoveryAction,
  type JsonValidator,
} from './atomic-json-file';
import type { DiagnosticRecorder } from './diagnostics-log';
import * as path from 'path';
import {
  goalVisualStore,
  migrateInlineGoalVisuals,
  referencedGoalVisualKeys,
} from './goal-visual-store';

type WorkspaceStoreOperation = 'load' | 'save' | 'recover';

/** One queued operation held the store past its bound and was passed over. */
export class WorkspaceStoreTimeoutError extends Error {
  constructor(readonly operation: WorkspaceStoreOperation) {
    super(`Workspace ${operation} did not finish in time.`);
    this.name = 'WorkspaceStoreTimeoutError';
  }
}

/** A write that was passed over must not land after the writes behind it. */
class AbandonedWriteError extends Error {}

/**
 * How long one operation may hold the queue. A save is one small file; this
 * is long enough for a loaded disk and far short of "the app stopped
 * saving".
 */
const WORKSPACE_STORE_LINK_TIMEOUT_MS = 15_000;

interface WorkspaceStoreOptions {
  record?: DiagnosticRecorder;
  linkTimeoutMs?: number;
}

/**
 * The minimum structure the renderer can hydrate (parsePersisted, v1–v7).
 * The renderer still owns upgrades, optional fields and source extensions.
 * Newer layouts stay in place for a build that knows how to open them.
 */
export const validWorkspaceLayout: JsonValidator = value => {
  if (!value || typeof value !== 'object') return false;
  const { v, initiatives, projects } = value as Record<string, unknown>;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) return false;
  if (v > 7) return 'unsupported';
  const groups = v === 1 ? initiatives : projects;
  return (
    Array.isArray(groups) &&
    groups.every(
      project =>
        project &&
        typeof project.dir === 'string' &&
        Array.isArray(project.tabs) &&
        project.tabs.every((tab: unknown) => {
          if (!tab || typeof tab !== 'object') return false;
          const record = tab as Record<string, unknown>;
          if (typeof record.id !== 'string') return false;
          if (v === 7 && record.kind === 'remote-agent') return true;
          return (
            typeof record.harness === 'string' &&
            typeof record.title === 'string' &&
            typeof record.cwd === 'string'
          );
        })
    )
  );
};

/**
 * Workspace layout persistence. The renderer owns the versioned shape; main
 * serializes atomic replacements so debounce and shutdown checkpoints cannot
 * race or reorder on disk.
 *
 * The layout is a SMALL-OBJECT record: ids, titles, cwds, lifecycle, and the
 * draft the operator is typing. Every field on it rides an all-or-nothing
 * write that fires 400 ms after a keystroke burst and on every tab switch, so
 * nothing large may live here. Large per-Session artifacts belong in a
 * content-addressed side store, referenced by id (BUG-031, `./content-store`).
 *
 * Every operation waits its turn in one queue, and no turn is unbounded
 * (BUG-359): an operation that has not settled within the link timeout is
 * passed over, its caller gets `WorkspaceStoreTimeoutError`, and the queue
 * moves on. A passed-over operation cannot quarantine or replace the file:
 * its last check and the rename happen in the same turn.
 *
 * Each save keeps the layout it replaces as `workspace.json.last-good`, the
 * copy recovery restores.
 */
export class WorkspaceStore {
  private tail: Promise<void> = Promise.resolve();
  private readonly record: DiagnosticRecorder;
  private readonly linkTimeoutMs: number;
  constructor(
    private readonly file: string,
    options: WorkspaceStoreOptions = {}
  ) {
    this.record = options.record ?? recordStoreDiagnostic;
    this.linkTimeoutMs =
      options.linkTimeoutMs ?? WORKSPACE_STORE_LINK_TIMEOUT_MS;
  }

  private enqueue<T>(
    operation: WorkspaceStoreOperation,
    run: (link: { abandoned: boolean }) => Promise<T>
  ): Promise<T> {
    const link = { abandoned: false };
    const previous = this.tail;
    const work = previous.then(() => run(link));
    const bounded = new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      // The bound covers this operation's own work, not its wait in line.
      void previous.then(() => {
        timer = setTimeout(() => {
          link.abandoned = true;
          this.record('workspace.queue-timeout', {
            operation,
            timeoutMs: this.linkTimeoutMs,
          });
          reject(new WorkspaceStoreTimeoutError(operation));
        }, this.linkTimeoutMs);
      });
      work.then(
        value => {
          clearTimeout(timer);
          resolve(value);
        },
        error => {
          clearTimeout(timer);
          reject(error);
        }
      );
    });
    this.tail = bounded.then(
      () => undefined,
      () => undefined
    );
    const late = () => {
      if (link.abandoned)
        this.record('workspace.queue-late-settle', { operation });
    };
    void work.then(late, late);
    return bounded;
  }

  private write(snapshot: unknown, signal?: AbortSignal): Promise<void> {
    return this.enqueue('save', link =>
      writeJsonFileAtomicAsync(this.file, snapshot, {
        keepLastGood: true,
        valid: validWorkspaceLayout,
        beforeRename: () => {
          signal?.throwIfAborted();
          if (link.abandoned) throw new AbandonedWriteError();
        },
      })
    );
  }

  /**
   * Read the layout, optionally rewriting it on the way through.
   *
   * `migrate` runs INSIDE the same serialized chain as `save`, and its rewrite
   * lands before the chain is released. That ordering is the whole point: a
   * migration that read, awaited disk writes for a quarter of a second, and
   * then saved would silently clobber any save that arrived while it was
   * awaiting. Nothing may observe the file between the read this returns and
   * the rewrite that migration implies.
   *
   * `migrate` returns whether it changed `state` in place.
   */
  load(
    migrate?: (state: unknown) => Promise<boolean>,
    signal?: AbortSignal
  ): Promise<unknown | null> {
    return this.enqueue('load', async link => {
      const state = await readJsonDocumentAsync(
        this.file,
        () => {
          signal?.throwIfAborted();
          if (link.abandoned) throw new AbandonedWriteError();
        },
        validWorkspaceLayout
      );
      if (state === null) return null;
      if (migrate && (await migrate(state))) {
        await writeJsonFileAtomicAsync(this.file, state, {
          keepLastGood: true,
          valid: validWorkspaceLayout,
          beforeRename: () => {
            signal?.throwIfAborted();
            if (link.abandoned) throw new AbandonedWriteError();
          },
        });
      }
      return state;
    });
  }

  save(state: unknown, signal?: AbortSignal): Promise<void> {
    const snapshot: unknown = JSON.parse(JSON.stringify(state));
    return this.write(snapshot, signal);
  }

  /** Deliberate recovery is serialized with pending workspace checkpoints. */
  recover(action: JsonStoreRecoveryAction): Promise<void> {
    return this.enqueue('recover', async () => {
      recoverJsonFile(this.file, action, validWorkspaceLayout);
    });
  }
}

export interface WorkspaceSaveFailure {
  /** When this run of failures began (epoch ms). */
  since: number;
  /** Saves that have failed in a row, retries included. */
  attempts: number;
}

/** 1 s, doubling, capped at five minutes. */
export function workspaceSaveRetryDelayMs(attempts: number): number {
  return Math.min(1_000 * 2 ** Math.max(0, attempts - 1), 5 * 60_000);
}

interface WorkspaceSaveHealthOptions {
  save: (state: unknown, signal?: AbortSignal) => Promise<void>;
  record: DiagnosticRecorder;
  /** Called with every layout that reached disk, retries included. */
  onSaved: (state: unknown) => void;
  /** Called whenever `failure()` changes. */
  onChange: () => void;
  now?: () => number;
}

/**
 * Save health is main's (BUG-359). The renderer hands a layout over and may
 * be gone a moment later; a save that fails is recorded, kept, and retried
 * with backoff until it or a newer layout reaches disk, and `failure()` says
 * so for as long as it lasts. A store waiting on recovery is not retried:
 * only the operator's choice ends that, and it is shown as recovery.
 */
export class WorkspaceSaveHealth {
  private pending: { state: unknown } | null = null;
  private streak: WorkspaceSaveFailure | null = null;
  private lastCode: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly now: () => number;

  constructor(private readonly options: WorkspaceSaveHealthOptions) {
    this.now = options.now ?? Date.now;
  }

  failure(): WorkspaceSaveFailure | null {
    return this.streak ? { ...this.streak } : null;
  }

  hasPendingSave(): boolean {
    return this.pending !== null;
  }

  /** Remounts and main's checkpoints start from the newest unsaved layout. */
  pendingLayout(): unknown | undefined {
    return structuredClone(this.pending?.state);
  }

  /** The caller's own save. Rejects as the store did; the retry is main's. */
  async save(state: unknown, signal?: AbortSignal): Promise<void> {
    const error = await this.attempt(state, signal);
    if (error) throw error.cause;
  }

  /** Drop what was waiting: recovery just decided what the layout is. */
  reset(): void {
    this.cancelRetry();
    this.pending = null;
    this.settle(null);
  }

  private cancelRetry(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private settle(streak: WorkspaceSaveFailure | null): void {
    const changed = (this.streak === null) !== (streak === null);
    this.streak = streak;
    if (streak === null) this.lastCode = null;
    if (changed) this.options.onChange();
  }

  private async attempt(
    state: unknown,
    signal?: AbortSignal
  ): Promise<{ cause: unknown } | null> {
    // The newest layout wins: a retry of an older one is not worth making.
    this.cancelRetry();
    const previous = signal ? this.pending : null;
    const pending = { state };
    this.pending = pending;
    try {
      if (signal) await this.options.save(state, signal);
      else await this.options.save(state);
    } catch (cause) {
      if (this.pending === pending) {
        // A cancelled shutdown must not leave its identity changes queued
        // for a later retry. The unsaved layout still needs its own retry.
        if (signal?.aborted && previous) this.pending = previous;
        this.failed(cause);
      }
      return { cause };
    }
    if (this.pending === pending) {
      this.pending = null;
      if (this.streak) {
        this.options.record('workspace.save-recovered', {
          attempts: this.streak.attempts,
        });
      }
      this.settle(null);
    }
    this.options.onSaved(state);
    return null;
  }

  private failed(cause: unknown): void {
    if (cause instanceof JsonStoreRecoveryError) {
      // Blocked on purpose. Recorded once; the recovery notice owns it.
      if (this.lastCode !== 'recovery-required') {
        this.options.record('workspace.save-failed', {
          code: 'recovery-required',
        });
      }
      this.pending = null;
      // A quarantine can happen on a write after the workspace has loaded.
      // Its recovery screen isn't mounted yet, so the save notice must stay
      // visible until the operator recovers the store.
      this.settle({
        since: this.streak?.since ?? this.now(),
        attempts: (this.streak?.attempts ?? 0) + 1,
      });
      this.lastCode = 'recovery-required';
      return;
    }
    const code =
      cause instanceof WorkspaceStoreTimeoutError
        ? 'timeout'
        : storeErrorCode(cause);
    const attempts = (this.streak?.attempts ?? 0) + 1;
    // First failure, a new cause, then every doubling: a failure that lasts
    // all day stays visible in the log without filling it.
    if (code !== this.lastCode || (attempts & (attempts - 1)) === 0) {
      this.options.record('workspace.save-failed', { code, attempt: attempts });
    }
    this.lastCode = code;
    this.settle({ since: this.streak?.since ?? this.now(), attempts });
    this.timer = setTimeout(() => {
      this.timer = null;
      const waiting = this.pending;
      if (waiting) void this.attempt(waiting.state);
    }, workspaceSaveRetryDelayMs(attempts));
    this.timer.unref?.();
  }
}

/**
 * Merge live harness identities into a persisted workspace state, keyed by
 * durable session id. Mutates `state` in place; returns whether anything
 * changed.
 *
 * Why main does this at all: the renderer owns the workspace shape and
 * normally performs this merge in its shutdown checkpoint. But the checkpoint
 * only reaches a renderer that has the workspace hook MOUNTED — quitting from
 * /settings, from the Fleet altitude, or while a non-personal tenant
 * Workspace has the shell unmounted (ENG-027 scope gate) would otherwise
 * persist harness session ids as of the last unmount, losing identities
 * settled later (settleProviderIdentities at pre-stop). Main owns both the
 * live sessions and the store, so it walks only the stable identity fields
 * (`projects[].tabs[].durableSessionId/harnessSessionId`) defensively and
 * touches nothing else of the renderer-owned shape.
 */
export function mergeHarnessIdentities(
  state: unknown,
  harnessIdsByDurableSession: ReadonlyMap<string, string>
): boolean {
  if (typeof state !== 'object' || state === null) return false;
  const projects = (state as { projects?: unknown }).projects;
  if (!Array.isArray(projects)) return false;
  let changed = false;
  for (const project of projects) {
    if (typeof project !== 'object' || project === null) continue;
    const tabs = (project as { tabs?: unknown }).tabs;
    if (!Array.isArray(tabs)) continue;
    for (const tab of tabs) {
      if (typeof tab !== 'object' || tab === null) continue;
      const record = tab as {
        durableSessionId?: unknown;
        harnessSessionId?: unknown;
      };
      if (typeof record.durableSessionId !== 'string') continue;
      const live = harnessIdsByDurableSession.get(record.durableSessionId);
      if (live && record.harnessSessionId !== live) {
        record.harnessSessionId = live;
        changed = true;
      }
    }
  }
  return changed;
}

/** Main supplies current Session metadata; storage never becomes a second owner. */
let sessionMetadata: () => readonly PtySessionRecord[] = () => [];
export function setWorkspaceSessionMetadataSource(
  source: () => readonly PtySessionRecord[]
): void {
  sessionMetadata = source;
}

/** The chosen link is an operator command, not a stale renderer-save decision. */
export function mergeSessionRoadmapAssignments(
  state: unknown,
  sessions: readonly Pick<
    PtySessionRecord,
    'durableSessionId' | 'roadmapItemId'
  >[]
): boolean {
  if (!state || typeof state !== 'object') return false;
  const projects = (state as { projects?: unknown }).projects;
  if (!Array.isArray(projects)) return false;
  const assignments = new Map(
    sessions
      .filter(session => session.roadmapItemId !== undefined)
      .map(session => [session.durableSessionId, session.roadmapItemId])
  );
  let changed = false;
  for (const project of projects) {
    if (!project || typeof project !== 'object' || !Array.isArray(project.tabs))
      continue;
    for (const tab of project.tabs) {
      if (
        !tab ||
        typeof tab !== 'object' ||
        typeof tab.durableSessionId !== 'string' ||
        !assignments.has(tab.durableSessionId)
      )
        continue;
      const itemId = assignments.get(tab.durableSessionId);
      if (tab.roadmapItemId === itemId) continue;
      tab.roadmapItemId = itemId;
      changed = true;
    }
  }
  return changed;
}

/**
 * Unowned renderer at shutdown. An unsaved layout wins even if no identity
 * changed. Take the snapshot and enqueue its replacement without yielding,
 * so a later renderer save cannot slip between them. Without a pending
 * layout the read and rewrite share one serialized turn.
 */
export async function checkpointWorkspaceHarnessIdentities(
  live: ReadonlyMap<string, string>,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  const pending = saveHealth?.pendingLayout();
  if (saveHealth && pending !== undefined) {
    mergeHarnessIdentities(pending, live);
    return saveHealth.save(pending, signal);
  }
  if (live.size === 0 && !saveHealth?.failure()) return;
  await store().load(
    async state => mergeHarnessIdentities(state, live),
    signal
  );
}

/** Serialize a command's metadata checkpoint with pending layout replacements. */
export async function checkpointWorkspaceSessionMetadata(): Promise<void> {
  const pending = saveHealth?.pendingLayout();
  // writeWorkspace folds in the latest metadata on this path too.
  if (saveHealth && pending !== undefined) return saveHealth.save(pending);
  await store().load(async state =>
    mergeSessionRoadmapAssignments(state, sessionMetadata())
  );
}

let defaultStore: WorkspaceStore | null = null;

export function workspaceFile(): string {
  return path.join(app.getPath('userData'), 'workspace.json');
}

function store(): WorkspaceStore {
  defaultStore ??= new WorkspaceStore(workspaceFile());
  return defaultStore;
}

/**
 * Deleting history requires a readable, committed layout (BUG-358).
 * A remount can use a pending layout, but it cannot authorize a purge:
 * either the disk or the pending layout could still contain the tab.
 * Check after the serialized read to catch a save arriving during it.
 */
export async function loadWorkspaceForReap(): Promise<unknown | null> {
  const saved = await store().load();
  if (saveHealth?.hasPendingSave())
    throw new Error('Workspace changes are still waiting to be saved.');
  return saved;
}

/**
 * Load the layout, moving any inline goal-visual pixels into the side store
 * on the way through.
 *
 * The migration runs HERE, not in the renderer, for two reasons: the renderer
 * would have to receive the 4.84 MB it exists to avoid, and a layout written
 * by an older build must shrink even if the operator never opens the composer
 * again. Migrating rewrites the file immediately, so the cost is paid once.
 */
export function loadWorkspace(): Promise<unknown | null> {
  const pending = saveHealth?.pendingLayout();
  if (pending !== undefined) return Promise.resolve(pending);
  return store().load(async state => {
    try {
      const { migrated, bytesReclaimed } =
        await migrateInlineGoalVisuals(state);
      if (migrated > 0) {
        recordStoreDiagnostic('workspace.goal-visuals-migrated', {
          migrated,
          bytesReclaimed,
        });
      }
      return migrated > 0;
    } catch (error) {
      // A failed migration keeps the inline copies. The layout stays large and
      // correct, which is strictly better than a layout that lost its visuals.
      recordStoreDiagnostic('workspace.goal-visual-migration-failed', {
        code: storeErrorCode(error),
      });
      return false;
    }
  });
}

// Renderer and shutdown checkpoints share the same retry owner. Otherwise
// a pending renderer retry could overwrite main's final identity checkpoint.
let saveHealth: WorkspaceSaveHealth | undefined;

export function configureWorkspaceSaves(
  options: Omit<WorkspaceSaveHealthOptions, 'save'>
): WorkspaceSaveHealth {
  saveHealth?.reset();
  saveHealth = new WorkspaceSaveHealth({ ...options, save: writeWorkspace });
  return saveHealth;
}

export function saveWorkspace(state: unknown): Promise<void> {
  if (validWorkspaceLayout(state) !== true)
    return Promise.reject(new Error('Invalid workspace layout.'));
  return saveHealth ? saveHealth.save(state) : writeWorkspace(state);
}

async function writeWorkspace(
  state: unknown,
  signal?: AbortSignal
): Promise<void> {
  mergeSessionRoadmapAssignments(state, sessionMetadata());
  await store().save(state, signal);
  // The save path is the eviction owner: it is the only place that knows the
  // complete set of identity keys the layout still refers to.
  void goalVisualStore()
    .sweep(referencedGoalVisualKeys(state))
    .catch(() => undefined);
}

/** Deliberate recovery is serialized with pending workspace checkpoints. */
export function recoverWorkspace(
  action: JsonStoreRecoveryAction
): Promise<void> {
  return store().recover(action);
}
