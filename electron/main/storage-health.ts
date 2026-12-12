import * as path from 'node:path';
import {
  STORAGE_RECOVERY_ACTIONS,
  STORAGE_STORE_IDS,
  type StorageHealth,
  type StorageRecoveryAction,
  type StorageRecoveryState,
  type StorageStoreId,
} from '@exawatt/core/desktop-bridge';
import {
  jsonStoreRecoveryState,
  recoverJsonFile,
  type JsonValidator,
} from './atomic-json-file';
import type { DiagnosticRecorder } from './diagnostics-log';
import type { WorkspaceSaveFailure } from './workspace-store';

/**
 * One owner for the health of saved state (BUG-359).
 *
 * A store with a write interlock (`atomic-json-file.ts`) sets damaged bytes
 * aside and refuses every later write until the operator chooses. That
 * choice used to exist for the workspace only, and only as "retry after
 * repairing the file by hand"; settings, the closed-Session list and the
 * connected-source files had no way out short of deleting a marker file.
 * Every interlocked store is declared here once, and this is the only place
 * a quarantine ends:
 *
 * - `restore` brings back the saved copy (a document the operator put back,
 *   or the generation saved before the damage) and keeps the damaged file;
 * - `fresh` starts an empty store and keeps every copy beside it.
 *
 * It also carries the one save failure main retries on its own (the
 * workspace layout), so a single read and a single push tell a window
 * everything that is wrong with what it saves.
 */
export interface RecoverableStore {
  id: StorageStoreId;
  file: () => string;
  /** What a restorable document must satisfy; a JSON object by default. */
  valid?: JsonValidator;
  /** Performs the recovery in the store's own queue, when it has one. */
  recover?: (action: StorageRecoveryAction) => void | Promise<void>;
  /** Runs after a recovery, e.g. to announce the settings that now apply. */
  recovered?: () => void;
}

interface StorageHealthOptions {
  stores: readonly RecoverableStore[];
  saveFailure: () => WorkspaceSaveFailure | null;
  reveal: (file: string) => void;
  record: DiagnosticRecorder;
  /** Called with the new snapshot whenever it differs from the last one. */
  onChange: (health: StorageHealth) => void;
}

interface StorageHealthOwner {
  snapshot(): StorageHealth;
  recover(store: unknown, action: unknown): Promise<StorageHealth>;
  reveal(store: unknown): void;
  /** Something that feeds the snapshot may have changed: read it again. */
  refresh(): void;
}

/** What the operator knows each store as, for the system notification. */
export const STORAGE_STORE_LABELS: Record<StorageStoreId, string> = {
  workspace: 'workspace',
  settings: 'settings',
  'closed-sessions': 'closed Sessions',
  'connected-sources': 'connected sources',
  'connected-agent-projection': 'coworker assignments',
  'connected-source-secrets': 'connected source credentials',
};

function isStoreId(value: unknown): value is StorageStoreId {
  return (STORAGE_STORE_IDS as readonly unknown[]).includes(value);
}

function isAction(value: unknown): value is StorageRecoveryAction {
  return (STORAGE_RECOVERY_ACTIONS as readonly unknown[]).includes(value);
}

export function createStorageHealth(
  options: StorageHealthOptions
): StorageHealthOwner {
  const stores = new Map(options.stores.map(store => [store.id, store]));
  let announced = '';

  function stateOf(store: RecoverableStore): StorageRecoveryState | null {
    const file = store.file();
    let state;
    try {
      state = jsonStoreRecoveryState(file, store.valid);
    } catch {
      // The marker's directory cannot be read. That is an unreadable store,
      // which its own reads report; it is not a recovery to offer.
      return null;
    }
    if (!state.required) return null;
    return {
      store: store.id,
      canRestore: state.canRestore,
      file,
      ...(state.preservedFile ? { preservedFile: state.preservedFile } : {}),
    };
  }

  function snapshot(): StorageHealth {
    const recovery: StorageRecoveryState[] = [];
    for (const store of stores.values()) {
      const state = stateOf(store);
      if (state) recovery.push(state);
    }
    return { recovery, saveFailure: options.saveFailure() };
  }

  function refresh(): void {
    const health = snapshot();
    const serialized = JSON.stringify(health);
    if (serialized === announced) return;
    announced = serialized;
    options.onChange(health);
  }

  function requireStore(id: unknown): RecoverableStore {
    const store = isStoreId(id) ? stores.get(id) : undefined;
    if (!store) throw new Error('Unknown saved-data store.');
    return store;
  }

  return {
    snapshot,
    refresh,
    async recover(id, action) {
      const store = requireStore(id);
      if (!isAction(action)) throw new Error('Invalid recovery action.');
      try {
        if (store.recover) await store.recover(action);
        else recoverJsonFile(store.file(), action, store.valid);
      } catch (error) {
        options.record('store.recovery-failed', {
          store: path.basename(store.file()),
          action,
        });
        throw error;
      }
      store.recovered?.();
      refresh();
      return snapshot();
    },
    reveal(id) {
      const store = requireStore(id);
      const state = stateOf(store);
      options.reveal(state?.preservedFile ?? store.file());
    },
  };
}
