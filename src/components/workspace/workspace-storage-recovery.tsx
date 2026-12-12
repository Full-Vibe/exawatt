'use client';

import { useRef, useState } from 'react';
import type { StorageRecoveryAction } from '@exawatt/core/desktop-bridge';
import { Button } from '@/components/ui/button';

export interface WorkspaceLoadFailure {
  /** The saved workspace is damaged, set aside, and waiting on a choice. */
  required: boolean;
  /** A saved copy exists that "restore" would bring back. */
  canRestore?: boolean;
  /** Where the damaged file was set aside. */
  recoveryFile?: string;
  originalFile?: string;
}

/**
 * What main knows about the workspace's saved file once a load has failed:
 * damaged and waiting on a choice, or simply not readable right now.
 */
export async function readWorkspaceLoadFailure(): Promise<WorkspaceLoadFailure> {
  const health = await window.electron?.storage?.health();
  const state = health?.recovery.find(entry => entry.store === 'workspace');
  if (!state) return { required: false };
  return {
    required: true,
    canRestore: state.canRestore,
    originalFile: state.file,
    ...(state.preservedFile ? { recoveryFile: state.preservedFile } : {}),
  };
}

function storage() {
  const api = window.electron?.storage;
  if (!api) throw new Error('Saved-data recovery is unavailable');
  return api;
}

/**
 * The workspace stays unready, including persistence, until a read succeeds.
 *
 * A damaged workspace has two ways out, both here (BUG-359): restore the
 * last saved copy, or start fresh. Neither removes the damaged file.
 */
export function WorkspaceStorageRecovery({
  failure,
  onRetry,
}: {
  failure: WorkspaceLoadFailure;
  /** Load the workspace again; rejects when it still cannot be loaded. */
  onRetry: () => Promise<void>;
}) {
  const operation = useRef(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const run = async (action: () => Promise<void>, error: string) => {
    if (operation.current) return;
    operation.current = true;
    setBusy(true);
    setActionError(null);
    try {
      await action();
    } catch {
      setActionError(error);
    } finally {
      operation.current = false;
      setBusy(false);
    }
  };
  const recover = (action: StorageRecoveryAction, error: string) =>
    run(async () => {
      await storage().recover('workspace', action);
      await onRetry();
    }, error);
  const restorable = failure.required && failure.canRestore === true;

  // Design system: body/title type, reading-card spacing, semantic chrome,
  // and the shared primary/outline action recipe. No new status vocabulary.
  return (
    <div
      data-workspace-load-failure={
        !failure.required ? 'unreadable' : restorable ? 'restorable' : 'damaged'
      }
      className="flex h-full items-center justify-center bg-background p-8 font-ui text-foreground"
    >
      <section
        aria-labelledby="workspace-recovery-title"
        className="w-full max-w-lg space-y-4 rounded-lg border border-border bg-card px-5 py-4"
      >
        <h1 id="workspace-recovery-title" className="text-lg font-semibold">
          Your workspace couldn’t be loaded
        </h1>
        <p role="alert" className="text-sm text-muted-foreground">
          {!failure.required
            ? 'Exawatt could not read your workspace. Saving is paused until it loads, so nothing on disk changes.'
            : restorable
              ? 'The saved workspace file is damaged. Restore the last saved copy to get your Projects and tabs back as they were just before the damage.'
              : 'The saved workspace file is damaged and there is no earlier copy to restore. Start fresh to open an empty workspace.'}{' '}
          Running Agents have not been stopped.
        </p>
        {failure.required && (
          <p className="text-sm text-muted-foreground">
            The damaged file stays on disk whichever you choose:
          </p>
        )}
        {failure.recoveryFile && (
          <p className="break-all font-mono text-chrome-label text-muted-foreground">
            {failure.recoveryFile}
          </p>
        )}
        {actionError && (
          <p role="alert" className="text-sm text-destructive">
            {actionError}
          </p>
        )}
        <div className="flex flex-wrap gap-2" aria-busy={busy}>
          {restorable && (
            <Button
              data-workspace-recovery-action="restore"
              disabled={busy}
              onClick={() =>
                void recover(
                  'restore',
                  'The saved copy could not be restored. Nothing on disk was changed.'
                )
              }
            >
              Restore last saved copy
            </Button>
          )}
          {failure.required && (
            <Button
              data-workspace-recovery-action="fresh"
              variant={restorable ? 'outline' : 'default'}
              disabled={busy}
              onClick={() =>
                void recover(
                  'fresh',
                  'A fresh workspace could not be started. Nothing on disk was changed.'
                )
              }
            >
              Start fresh
            </Button>
          )}
          {!failure.required && (
            <Button
              data-workspace-recovery-action="retry"
              disabled={busy}
              onClick={() =>
                void run(
                  onRetry,
                  'The workspace could not be loaded. Please try again.'
                )
              }
            >
              Retry
            </Button>
          )}
          <Button
            data-workspace-recovery-action="reveal"
            variant="outline"
            disabled={busy}
            onClick={() =>
              void run(
                () => storage().reveal('workspace'),
                'The saved data could not be revealed. Please try again.'
              )
            }
          >
            Reveal saved data
          </Button>
        </div>
      </section>
    </div>
  );
}
