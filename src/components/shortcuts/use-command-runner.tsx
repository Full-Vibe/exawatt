'use client';

import { useCallback, useState } from 'react';
import { callBridge } from '@/lib/bridge';
import { NoticeLaneItem } from '@/components/ui/notice-lane';
import { OperationReceipt } from '@/components/ui/operation-receipt';

/**
 * A command can throw before returning or fail after the palette has gone.
 * No user text in diagnostics, no promise abandoned by a void event handler,
 * and never replay an action whose outcome is unknown.
 */
export function useCommandRunner() {
  const [failure, setFailure] = useState<
    'failed' | 'unanswered' | 'handoff' | null
  >(null);
  const runCommand = useCallback((label: string, run: () => unknown) => {
    void callBridge(label, async () => run()).then(outcome => {
      if (outcome.status !== 'answered') setFailure(outcome.status);
    });
  }, []);
  return {
    runCommand,
    setFailure,
    notice: failure && (
      <NoticeLaneItem lane="hint">
        <OperationReceipt
          data-command-failure={failure}
          state={failure === 'unanswered' ? 'partial' : 'error'}
          title={
            failure === 'handoff'
              ? 'The command didn’t start. Open the command palette and try again.'
              : failure === 'unanswered'
                ? 'No answer yet. Check the result before running the command again.'
                : 'The command failed. Try again.'
          }
          onDismiss={() => setFailure(null)}
        />
      </NoticeLaneItem>
    ),
  };
}
