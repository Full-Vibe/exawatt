'use client';

import { useCallback, useRef, useState } from 'react';
import { callBridge, type BridgeOutcome } from './call-bridge';

/** What `run` resolves to: the call's outcome, or `busy` when it did not
 *  run because the previous one has not ended. */
export type PendingActionOutcome<T> = BridgeOutcome<T> | { status: 'busy' };

/**
 * "Disabled while pending" for a control that calls main (BUG-362), with a
 * hold that always lets go: on an answer, on a failure and on the bridge's
 * deadline.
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
 * rejects.
 *
 * The hold belongs to the call and to nothing else. It is taken when the
 * call starts and released when the call ends; no effect touches it, so a
 * component whose effects are torn down and set up again while a call is
 * pending (strict mode, a hidden `Activity`) keeps the hold it has. A
 * component that unmounts takes its state with it, and `run` still resolves
 * with the real outcome for follow-up that is not this component's state.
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
      setPending(false);
      return outcome;
    },
    []
  );

  return { pending, run };
}
