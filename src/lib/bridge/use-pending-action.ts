'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { callBridge, type BridgeOutcome } from './call-bridge';

/** What `run` resolves to: the call's outcome, or `busy` when it did not
 *  run because the previous one has not ended. */
export type PendingActionOutcome<T> = BridgeOutcome<T> | { status: 'busy' };

/**
 * "Disabled while pending" for a control that calls main (BUG-362), with a
 * hold that always lets go: on an answer, on a failure, on the bridge's
 * deadline, and on unmount.
 *
 *     const save = usePendingAction();
 *     <Button
 *       disabled={save.pending}
 *       onClick={async () => {
 *         const outcome = await save.run('settings.setDockBadge', () =>
 *           window.electron!.settings.setDockBadge(true)
 *         );
 *         if (outcome.status === 'failed') setError(outcome.message);
 *         if (outcome.status === 'unanswered') setNote('Still saving');
 *       }}
 *     />
 *
 * One action at a time per hook: a second `run` while one is pending
 * resolves to `{ status: 'busy' }` without calling main. `run` never
 * rejects. After unmount it still resolves with the real outcome, for
 * follow-up that is not this component's state.
 */
export function usePendingAction(): {
  pending: boolean;
  run: <T>(
    label: string,
    call: () => Promise<T>
  ) => Promise<PendingActionOutcome<T>>;
} {
  const [pending, setPending] = useState(false);
  const held = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      held.current = false;
    };
  }, []);

  const run = useCallback(
    async <T>(
      label: string,
      call: () => Promise<T>
    ): Promise<PendingActionOutcome<T>> => {
      if (held.current) return { status: 'busy' };
      held.current = true;
      setPending(true);
      const outcome = await callBridge(label, call);
      held.current = false;
      if (mounted.current) setPending(false);
      return outcome;
    },
    []
  );

  return { pending, run };
}
