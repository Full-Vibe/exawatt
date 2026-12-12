'use client';

import { useEffect, useState } from 'react';
import type {
  MoveToApplicationsOffer,
  MoveToApplicationsOutcome,
  NoticeDismissals,
} from '@exawatt/core/desktop-bridge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { callBridge, usePendingAction } from '@/lib/bridge';
import { NoticeLaneItem } from '@/components/ui/notice-lane';
import { OperationReceipt } from '@/components/ui/operation-receipt';
import { useLatestRequest } from '@/hooks/use-latest-request';
import {
  isDismissed,
  moveToApplicationsNotice,
} from '@/lib/notices/notice-identity';

/** What stopped a move, in the words that say what to do next. */
type Stayed = Exclude<MoveToApplicationsOutcome, 'moving'> | 'unanswered';
const STAYED: Record<Stayed, string> = {
  'not-moved':
    'The app stayed where it was. Check the copy in Applications before trying again.',
  unanswered: 'Check Applications before trying the move again.',
  'other-copy-open':
    'Quit the {product} open from Applications, then try again.',
  failed: "{product} couldn't move itself. Drag it to Applications in Finder.",
};

/**
 * The offer an official build running outside Applications makes once per
 * location (BUG-305): move there, or Not Now. macOS semantics: the move is
 * the default button, Not Now and Escape decline, and declining is kept in
 * main's one record of dismissed notices, so it does not ask again here.
 */
export function MoveToApplicationsDialog() {
  const [productName, setProductName] = useState('Exawatt');
  const [offer, setOffer] = useState<MoveToApplicationsOffer | null>(null);
  const [dismissals, setDismissals] = useState<NoticeDismissals | null>(null);
  const action = usePendingAction();
  const [moving, setMoving] = useState(false);
  const pending = action.pending || moving;
  const [hidden, setHidden] = useState(false);
  const [stayed, setStayed] = useState<Stayed | null>(null);

  const offerReads = useLatestRequest();
  const dismissalReads = useLatestRequest();

  useEffect(() => {
    const api = window.electron?.app;
    if (!api?.moveToApplicationsOffer) return;
    const offerRead = offerReads.begin();
    void callBridge('app.getBuildInfo', () => api.getBuildInfo()).then(info => {
      if (offerRead.current && info.status === 'answered')
        setProductName(info.value.distribution.identity.productName);
    });
    void callBridge('app.moveOffer', () => api.moveToApplicationsOffer()).then(
      next => {
        if (offerRead.current && next.status === 'answered')
          setOffer(next.value);
      }
    );
    // A push supersedes a read still in flight.
    const dismissalRead = dismissalReads.begin();
    void callBridge('app.noticeDismissals', () => api.noticeDismissals()).then(
      next => {
        if (dismissalRead.current && next.status === 'answered')
          setDismissals(next.value);
      }
    );
    const off = api.onNoticeDismissalsChanged(next => {
      dismissalReads.begin();
      setDismissals(next);
    });
    return () => {
      offerReads.invalidate();
      dismissalReads.invalidate();
      off();
    };
  }, [offerReads, dismissalReads]);

  const notice = moveToApplicationsNotice(offer);
  const open =
    notice !== null && dismissals !== null && !isDismissed(notice, dismissals);
  if (!notice) return null;

  const decline = () => {
    // Closing while macOS is asking permission does not decline the offer.
    if (pending) {
      setHidden(true);
      return;
    }
    // Hidden at once; main's record makes it hold everywhere.
    dismissalReads.begin();
    setDismissals(current => ({ ...current, [notice.id]: notice.version }));
    void callBridge('app.dismissNotice', () =>
      window.electron!.app.dismissNotice(notice.id, notice.version)
    );
  };
  const move = async () => {
    if (pending) return;
    setStayed(null);
    const outcome = await action.run('app.moveToApplications', () =>
      window.electron!.app.moveToApplications()
    );
    if (outcome.status === 'busy') return;
    const result =
      outcome.status === 'answered' ? outcome.value : outcome.status;
    if (result === 'moving') setMoving(true);
    else setStayed(result);
  };
  const stayedLine = stayed
    ? STAYED[stayed].replaceAll('{product}', productName)
    : undefined;
  if (hidden)
    return stayedLine ? (
      <NoticeLaneItem lane="hint">
        <OperationReceipt
          state="error"
          data-move-result={stayed ?? undefined}
          title={stayedLine}
          onDismiss={() => setStayed(null)}
        />
      </NoticeLaneItem>
    ) : null;

  return (
    <Dialog open={open} onOpenChange={next => !next && decline()}>
      <DialogContent
        showCloseButton={false}
        className="sm:max-w-md"
        data-move-to-applications=""
        primaryAction={{
          label: 'Move to Applications',
          run: () => void move(),
          disabled: pending,
        }}
      >
        <DialogHeader>
          <DialogTitle className="text-base">
            Move {productName} to Applications?
          </DialogTitle>
          <DialogDescription data-move-result={stayed ?? undefined}>
            {stayedLine ??
              `${productName} keeps itself up to date from the Applications folder.`}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            data-move-to-applications-decline=""
            onClick={decline}
          >
            {pending ? 'Close' : 'Not Now'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
