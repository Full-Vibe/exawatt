'use client';

import { useEffect, useRef, useState } from 'react';
import type {
  StorageHealth,
  StorageRecoveryAction,
  StorageRecoveryState,
  StorageStoreId,
} from '@exawatt/core/desktop-bridge';
import { useLatestRequest } from '@/hooks/use-latest-request';
import { Button } from '@/components/ui/button';
import { NoticeLaneItem } from '@/components/ui/notice-lane';
import { OperationReceipt } from '@/components/ui/operation-receipt';

/**
 * What each damaged store is to the operator, and what starting fresh means
 * for it. The workspace is absent on purpose: its recovery is a whole screen
 * (`workspace-storage-recovery.tsx`), shown where the workspace would be.
 */
const STORES: Partial<
  Record<StorageStoreId, { title: string; paused: string; fresh: string }>
> = {
  settings: {
    title: 'Your settings file is damaged',
    paused:
      'Choose how to save settings again. Public profile publishing stays paused until you turn it on.',
    fresh: 'Start fresh to return to the default settings.',
  },
  'closed-sessions': {
    title: 'Your closed Sessions list is damaged',
    paused: 'Closed Sessions are not recorded until you choose.',
    fresh: 'Start fresh to begin an empty list.',
  },
  'connected-sources': {
    title: 'Your connected sources file is damaged',
    paused: 'Connected sources are unavailable until you choose.',
    fresh: 'Start fresh to connect your sources again.',
  },
  'connected-agent-projection': {
    title: 'Your saved coworker assignments are damaged',
    paused: 'Coworker assignments are unavailable until you choose.',
    fresh: 'Start fresh to set up your coworker names and Projects again.',
  },
  'connected-source-secrets': {
    title: 'Your connected source credentials are damaged',
    paused: 'Connected sources cannot sign in until you choose.',
    fresh: 'Start fresh to pair your sources again.',
  },
};

function StoreRecoveryNotice({
  state,
  onRecover,
  onReveal,
}: {
  state: StorageRecoveryState;
  onRecover: (action: StorageRecoveryAction) => Promise<void>;
  onReveal: () => Promise<void>;
}) {
  const copy = STORES[state.store];
  const operation = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!copy) return null;
  const run = async (action: () => Promise<void>) => {
    if (operation.current) return;
    operation.current = true;
    setBusy(true);
    setFailed(false);
    try {
      await action();
    } catch {
      setFailed(true);
    } finally {
      operation.current = false;
      setBusy(false);
    }
  };
  return (
    <OperationReceipt
      data-storage-recovery={state.store}
      state={busy ? 'pending' : 'error'}
      title={copy.title}
      description={
        failed
          ? 'Couldn’t confirm that action. Check the saved file and try again.'
          : `${copy.paused} ${
              state.canRestore
                ? 'Restore your last saved copy, or start fresh.'
                : copy.fresh
            } The damaged file is kept either way.`
      }
      actions={
        <>
          {state.canRestore && (
            <Button
              size="sm"
              data-storage-recovery-action="restore"
              disabled={busy}
              onClick={() => void run(() => onRecover('restore'))}
            >
              Restore last saved copy
            </Button>
          )}
          <Button
            size="sm"
            variant={state.canRestore ? 'outline' : 'default'}
            data-storage-recovery-action="fresh"
            disabled={busy}
            onClick={() => void run(() => onRecover('fresh'))}
          >
            Start fresh
          </Button>
          <Button
            size="sm"
            variant="outline"
            data-storage-recovery-action="reveal"
            disabled={busy}
            onClick={() => void run(onReveal)}
          >
            Reveal file
          </Button>
        </>
      }
    />
  );
}

/**
 * The health of what Exawatt saves, mounted once for the app (BUG-359).
 *
 * Main owns the facts; this only shows them, for as long as they hold. A
 * workspace that is not reaching disk says so while main keeps retrying, and
 * every damaged store that has no screen of its own offers its way out here:
 * restore the saved copy, or start fresh.
 */
export function StorageHealthNotice() {
  const [health, setHealth] = useState<StorageHealth | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const reads = useLatestRequest();
  useEffect(() => {
    const storage = window.electron?.storage;
    if (!storage) return;
    const lifetime = new AbortController();
    // A push that arrives before the first read answers is the newer fact.
    const ticket = reads.begin();
    const off = storage.onHealthChanged(next => {
      if (!lifetime.signal.aborted) {
        reads.invalidate();
        setUnavailable(false);
        setHealth(next);
      }
    });
    void storage.health().then(
      next => {
        if (ticket.current) setHealth(next);
      },
      () => {
        if (ticket.current) setUnavailable(true);
      }
    );
    return () => {
      lifetime.abort();
      reads.invalidate();
      off();
    };
  }, [attempt, reads]);

  if (unavailable)
    return (
      <NoticeLaneItem lane="hint">
        <OperationReceipt
          data-storage-health-unavailable=""
          state="error"
          title="Couldn’t check saved files"
          description="Try again to check whether your workspace and settings are saving."
          actions={
            <Button
              size="sm"
              onClick={() => {
                setUnavailable(false);
                setAttempt(n => n + 1);
              }}
            >
              Try again
            </Button>
          }
        />
      </NoticeLaneItem>
    );
  if (!health) return null;
  const storage = window.electron?.storage;
  const blocked = health.recovery.some(state => state.store === 'workspace');
  const recoveries = health.recovery.filter(state => STORES[state.store]);
  if (!storage || (!health.saveFailure && recoveries.length === 0)) return null;
  return (
    <NoticeLaneItem lane="hint">
      <div className="flex flex-col gap-2">
        {health.saveFailure && (
          <OperationReceipt
            data-storage-save-failure={blocked ? 'blocked' : 'retrying'}
            state="error"
            title="Your workspace isn't saving"
            description={
              blocked
                ? 'Your workspace file is damaged. Copy any unsaved drafts, then reopen your workspace to choose a recovery option.'
                : 'Exawatt keeps retrying. Keep the app open until your changes are saved.'
            }
          />
        )}
        {recoveries.map(state => (
          <StoreRecoveryNotice
            key={state.store}
            state={state}
            onRecover={async action => {
              const pending = reads.current();
              const next = await storage.recover(state.store, action);
              if (pending.current) {
                reads.invalidate();
                setHealth(next);
              }
            }}
            onReveal={() => storage.reveal(state.store)}
          />
        ))}
      </div>
    </NoticeLaneItem>
  );
}
