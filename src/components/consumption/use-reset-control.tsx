'use client';

/**
 * "Use reset" on an account card (ENG-008 E17, operator pick 2026-10-05).
 *
 * Spending a banked reset is irreversible, so it sits behind an in-app
 * confirm with macOS semantics (the dialog primitive's one primary action,
 * Cancel beside it, Escape cancels) that states the effect in facts: which
 * limits go back to zero and how many resets remain. The result comes back
 * in the vendor's own terms and is said in place on the row.
 *
 * The confirm can always be left (BUG-362): Escape and the second button
 * close it while the spend is still out, the row says a reset is being used,
 * and the answer lands on the row whenever it arrives. A spend main never
 * answered is its own line, never "no reset was used": it may have been.
 */
import { useState } from 'react';
import type { PlanResetOutcome } from '@exawatt/core';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { usePendingAction } from '@/lib/bridge';
import { CONSUMPTION_CHROME as CHROME } from './flux';
import type { UsageAccount } from './accounts';

/** How a spend ended on the row: main's answer, or no answer in time. */
type ResetResult = PlanResetOutcome | 'unanswered';

const OUTCOME_LINE: Record<ResetResult, string> = {
  reset: 'Reset used. Limits are back to 0%.',
  'nothing-to-reset': 'Nothing to reset right now. No reset was used.',
  'no-credit': 'No free resets left.',
  failed:
    "Couldn't confirm the reset. Check this account's limits before trying again.",
  unanswered:
    "No answer yet. Check this account's limits before using another reset.",
};

/**
 * The spend itself: the bridge's promise, rejections included. The control
 * runs it through the bridge owner, which tells a refusal from no answer.
 */
export type UseAccountReset = (
  account: UsageAccount
) => Promise<PlanResetOutcome>;

export function UseResetControl({
  account,
  onUseReset,
}: {
  account: UsageAccount;
  onUseReset: UseAccountReset | null;
}) {
  const [open, setOpen] = useState(false);
  const spend = usePendingAction();
  const pending = spend.pending;
  const [outcome, setOutcome] = useState<ResetResult | null>(null);
  const available = account.resets?.available ?? 0;
  const limits = account.meters.filter(m => m.live && m.usedPercent > 0);

  const run = async () => {
    if (!onUseReset) return;
    const result = await spend.run('consumption.useReset', () =>
      onUseReset(account)
    );
    if (result.status === 'busy') return;
    setOutcome(
      result.status === 'answered'
        ? result.value
        : result.status === 'unanswered'
          ? 'unanswered'
          : 'failed'
    );
    setOpen(false);
  };

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        data-usage-use-reset={account.key}
        disabled={pending || !onUseReset}
        onClick={() => {
          setOutcome(null);
          setOpen(true);
        }}
      >
        Use reset
      </Button>
      {pending && !open && (
        <span
          role="status"
          data-usage-reset-pending=""
          className="basis-full text-right text-chrome-meta"
          style={{ color: CHROME.textDim }}
        >
          Using a reset…
        </span>
      )}
      {outcome && !pending && (
        <span
          role="status"
          data-usage-reset-outcome={outcome}
          className="basis-full text-right text-chrome-meta"
          style={{ color: CHROME.textDim }}
        >
          {OUTCOME_LINE[outcome]}
        </span>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          showCloseButton={false}
          className="sm:max-w-md"
          data-usage-reset-confirm={account.key}
          primaryAction={{
            label: 'Use reset',
            run: () => void run(),
            disabled: pending || !onUseReset,
          }}
        >
          <DialogHeader>
            <DialogTitle className="text-base">
              Use a free {account.name} reset?
            </DialogTitle>
            <DialogDescription>
              {available === 1
                ? 'This is your last free reset.'
                : `${available - 1} of ${available} free resets left after this.`}
            </DialogDescription>
          </DialogHeader>
          {limits.length > 0 && (
            <ul className="grid gap-1 text-sm">
              {limits.map(meter => (
                <li key={meter.key} className="flex justify-between gap-4">
                  <span>{meter.label}</span>
                  <span
                    className="tabular-nums"
                    style={{ color: CHROME.textDim }}
                  >
                    {Math.round(meter.usedPercent)}% to 0%
                  </span>
                </li>
              ))}
            </ul>
          )}
          <DialogFooter>
            <DialogClose asChild>
              {/* Leaving does not take the spend back, so it is not called
                  Cancel once the spend is out. */}
              <Button type="button" variant="outline">
                {pending ? 'Close' : 'Cancel'}
              </Button>
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
