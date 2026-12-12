'use client';

import { useEffect, useRef, useState } from 'react';
import type {
  StorageHealth,
  StorageRecoveryAction,
  StorageRecoveryState,
  StorageStoreId,
} from '@exawatt/core/desktop-bridge';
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
    paused: 'Settings changes are not saved until you choose.',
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
          ? 'That did not work, and nothing on disk was changed. The damaged file is still kept.'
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
  useEffect(() => {
    const storage = window.electron?.storage;
    if (!storage) return;
    let active = true;
    // A push that arrives before the first read answers is the newer fact.
    let pushed = false;
    const off = storage.onHealthChanged(next => {
      pushed = true;
      if (active) setHealth(next);
    });
    void storage.health().then(
      next => {
        if (active && !pushed) setHealth(next);
      },
      () => undefined
    );
    return () => {
      active = false;
      off();
    };
  }, []);

  if (!health) return null;
  const storage = window.electron?.storage;
  const recoveries = health.recovery.filter(state => STORES[state.store]);
  if (!storage || (!health.saveFailure && recoveries.length === 0)) return null;
  return (
    <NoticeLaneItem lane="hint">
      <div className="flex flex-col gap-2">
        {health.saveFailure && (
          <OperationReceipt
            data-storage-save-failure=""
            state="error"
            title="Your workspace isn't saving"
            description="Exawatt keeps retrying. Changes to your Projects and tabs since the last save are held in this window until it succeeds, so keep it open."
          />
        )}
        {recoveries.map(state => (
          <StoreRecoveryNotice
            key={state.store}
            state={state}
            onRecover={async action => {
              setHealth(await storage.recover(state.store, action));
            }}
            onReveal={() => storage.reveal(state.store)}
          />
        ))}
      </div>
    </NoticeLaneItem>
  );
}
