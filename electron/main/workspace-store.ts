import type { PtySessionRecord } from '@exawatt/core/desktop-bridge';
import { app } from 'electron';
import {
  readJsonDocumentAsync,
  readJsonFile,
  recoverJsonFile,
  writeJsonFileAtomicAsync,
} from './atomic-json-file';
import * as path from 'path';
import {
  goalVisualStore,
  migrateInlineGoalVisuals,
  referencedGoalVisualKeys,
} from './goal-visual-store';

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
 */
export class WorkspaceStore {
  private saveTail: Promise<void> = Promise.resolve();

  constructor(private readonly file: string) {}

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
  async load(
    migrate?: (state: unknown) => Promise<boolean>
  ): Promise<unknown | null> {
    const operation = this.saveTail.then(async () => {
      const state = await readJsonDocumentAsync(this.file);
      if (state === null) return null;
      if (migrate && (await migrate(state))) {
        await writeJsonFileAtomicAsync(this.file, state);
      }
      return state;
    });
    this.saveTail = operation.then(
      () => undefined,
      () => undefined
    );
    return operation;
  }

  async save(state: unknown): Promise<void> {
    const snapshot: unknown = JSON.parse(JSON.stringify(state));
    const operation = this.saveTail.then(() =>
      writeJsonFileAtomicAsync(this.file, snapshot)
    );
    this.saveTail = operation.catch(() => undefined);
    await operation;
  }
  async recover(action: 'retry' | 'reset'): Promise<void> {
    const operation = this.saveTail.then(() =>
      recoverJsonFile(this.file, action)
    );
    this.saveTail = operation.catch(() => undefined);
    await operation;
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

/** A quit without a renderer takes one turn for the read and rewrite.
 * A later layout save must never be overwritten with our earlier read. */
export async function checkpointWorkspaceHarnessIdentities(
  live: ReadonlyMap<string, string>,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  await store().load(async state => {
    signal?.throwIfAborted();
    return mergeHarnessIdentities(state, live);
  });
}

/** Serialize a command's metadata checkpoint with pending layout replacements. */
export async function checkpointWorkspaceSessionMetadata(): Promise<void> {
  await store().load(async state =>
    mergeSessionRoadmapAssignments(state, sessionMetadata())
  );
}

let defaultStore: WorkspaceStore | null = null;

function store(): WorkspaceStore {
  defaultStore ??= new WorkspaceStore(
    path.join(app.getPath('userData'), 'workspace.json')
  );
  return defaultStore;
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
  return store().load(async state => {
    try {
      const { migrated, bytesReclaimed } =
        await migrateInlineGoalVisuals(state);
      if (migrated > 0) {
        console.log(
          `[workspace] moved ${migrated} inline goal visual(s) ` +
            `(${bytesReclaimed} bytes) into the content store`
        );
      }
      return migrated > 0;
    } catch (error) {
      // A failed migration keeps the inline copies. The layout stays large and
      // correct, which is strictly better than a layout that lost its visuals.
      console.error('Goal visual migration failed', error);
      return false;
    }
  });
}

export async function saveWorkspace(state: unknown): Promise<void> {
  mergeSessionRoadmapAssignments(state, sessionMetadata());
  await store().save(state);
  // The save path is the eviction owner: it is the only place that knows the
  // complete set of identity keys the layout still refers to.
  void goalVisualStore()
    .sweep(referencedGoalVisualKeys(state))
    .catch(() => undefined);
}

/** Deliberate recovery is serialized with pending workspace checkpoints. */
export function recoverWorkspace(action: 'retry' | 'reset'): Promise<void> {
  return store().recover(action);
}

export function workspaceStorageRecovery(): {
  required: boolean;
  recoveryFile?: string;
  originalFile?: string;
} {
  const originalFile = path.join(app.getPath('userData'), 'workspace.json');
  const result = readJsonFile(originalFile);
  return result.status === 'corrupt'
    ? { required: true, recoveryFile: result.recoveryFile, originalFile }
    : { required: false, originalFile };
}
