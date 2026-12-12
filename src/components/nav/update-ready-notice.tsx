'use client';

import { useEffect, useRef, useState } from 'react';
import {
  useLatestRequest,
  type LatestRequest,
} from '@/hooks/use-latest-request';
import { ArrowUpRight, RefreshCw } from 'lucide-react';
import type {
  NoticeDismissals,
  PreviousVersion,
  ProductUpdateStatus,
  ShutdownStatus,
  ShutdownStop,
  ShutdownWait,
  UpdateReadyNotice as InstalledBuild,
} from '@exawatt/core/desktop-bridge';
import { Button } from '@/components/ui/button';
import { OperationReceipt } from '@/components/ui/operation-receipt';
import { NoticeLaneItem } from '@/components/ui/notice-lane';
import {
  isDismissed,
  localBuildNotice,
  productUpdateNotice,
  shutdownStoppedNotice,
  whatsNewNotice,
} from '@/lib/notices/notice-identity';
import { EXAWATT_HOSTED_ORIGIN } from '@/lib/analytics/config';
import { changelogEntryUrl } from '@/lib/changelog/versions.mjs';

/** What a stalled shutdown is waiting on, in the operator's words (BUG-286). */
const WAITING_ON: Record<ShutdownWait, string> = {
  'update-staging': 'Waiting for macOS to accept the update.',
  'agents-starting': 'Waiting for an agent that is still starting.',
  'window-saving': 'Waiting for the window to save your place.',
  'history-saving': 'Waiting for terminal history to save.',
  'processes-stopping': 'Waiting for agents and shells to stop.',
  'run-recording': 'Waiting to record that everything stopped.',
  'services-closing': 'Waiting for background services to close.',
  installer: 'Waiting for the installer.',
  relaunching: 'Waiting to reopen the current version.',
};

/**
 * One fact main both answers on request and pushes. Every push, and every
 * change this window makes, supersedes a read still in flight, so a read
 * commits only while nothing newer has landed (the 0.1.22 review: a mount
 * read that answered late put an older answer back on screen).
 */
function orderedFact<T>(channel: LatestRequest, commit: (value: T) => void) {
  return {
    read(request: Promise<T> | undefined): void {
      const ticket = channel.begin();
      void request
        ?.then(value => {
          if (ticket.current) commit(value);
        })
        .catch(() => undefined);
    },
    push(value: T): void {
      channel.begin();
      commit(value);
    },
  };
}

/**
 * The update lane: a newer local build, the product updater's progress, the
 * lifecycle owner's shutdown progress, and what is new in the version the
 * app just started on (ENG-031 W28). Every fact is read from main on
 * mount as well as subscribed, ordered against its pushes, and dismissal is
 * main's one record, so a reload, a new window or returning to the app shows
 * exactly what the last window showed (BUG-285).
 */
export function UpdateReadyNotice() {
  const [productName, setProductName] = useState('Exawatt');
  const [installed, setInstalled] = useState<InstalledBuild | null>(null);
  const [status, setStatus] = useState<ProductUpdateStatus | null>(null);
  const [dismissals, setDismissals] = useState<NoticeDismissals>({});
  const [shutdown, setShutdown] = useState<ShutdownStatus | null>(null);
  // Fixed for the run, so read once and never pushed.
  const [previousVersion, setPreviousVersion] =
    useState<PreviousVersion | null>(null);
  // An update error that arrives while the restart is finalizing is the
  // installer refusing; one already showing when a quit began is not.
  const finalizing = useRef(false);
  const [installRefused, setInstallRefused] = useState(false);
  // The Cancel request itself did not reach main (BUG-355, 7.4).
  const [cancelFailed, setCancelFailed] = useState(false);
  // The request to restart never reached main, so nothing else will say so.
  const [unsentVersion, setUnsentVersion] = useState<string | null>(null);
  const installedReads = useLatestRequest();
  const statusReads = useLatestRequest();
  const dismissalReads = useLatestRequest();
  const shutdownReads = useLatestRequest();

  useEffect(() => {
    const api = window.electron?.app;
    if (!api) return;
    const ignore = () => undefined;
    void api
      .getBuildInfo()
      .then(info => setProductName(info.distribution.identity.productName))
      .catch(ignore);
    const installedFact = orderedFact(installedReads, setInstalled);
    const dismissalFact = orderedFact(dismissalReads, setDismissals);
    const shutdownFact = orderedFact<ShutdownStatus>(shutdownReads, next => {
      finalizing.current =
        next.intent === 'update' && next.phase === 'finalizing';
      setShutdown(next);
    });
    const statusFact = orderedFact(statusReads, setStatus);
    installedFact.read(api.installedBuild?.());
    dismissalFact.read(api.noticeDismissals?.());
    shutdownFact.read(api.shutdownStatus?.());
    void api.previousVersion?.().then(setPreviousVersion).catch(ignore);
    const updates = api.updates;
    if (updates) statusFact.read(updates.getStatus());
    const offLocal = api.onUpdateReady(installedFact.push);
    const offDismissals =
      api.onNoticeDismissalsChanged?.(dismissalFact.push) ?? ignore;
    const offProduct = updates
      ? updates.onStatus(next => {
          statusFact.push(next);
          if (next.phase === 'error' && finalizing.current) {
            setInstallRefused(true);
          }
        })
      : ignore;
    const offShutdown = api.onShutdownStatus(next => {
      shutdownFact.push(next);
      if (!finalizing.current) setInstallRefused(false);
      if (!next.cancellable) setCancelFailed(false);
    });
    return () => {
      offLocal();
      offDismissals();
      offProduct();
      offShutdown();
    };
  }, [installedReads, statusReads, dismissalReads, shutdownReads]);

  const localNotice = localBuildNotice(installed);
  const productNotice = productUpdateNotice(status);
  const whatsNew = whatsNewNotice(previousVersion, status);
  const showLocal =
    localNotice !== null && !isDismissed(localNotice, dismissals);
  const showProduct =
    productNotice !== null && !isDismissed(productNotice, dismissals);
  const showWhatsNew = whatsNew !== null && !isDismissed(whatsNew, dismissals);
  // The installer's refusal outranks "Closing…": hiding its reason is how a
  // failed install read as a hang (BUG-286, incident 0026).
  const shutdownActive =
    shutdown &&
    !installRefused &&
    ((shutdown.phase === 'confirming' && shutdown.cancellable) ||
      shutdown.phase === 'preparing' ||
      shutdown.phase === 'checkpointing' ||
      shutdown.phase === 'stopping' ||
      shutdown.phase === 'finalizing');
  // Hidden at once; main's record makes it hold everywhere. The write
  // supersedes any read in flight, and main's answer commits only if nothing
  // newer arrived first.
  const dismiss = (notice: { id: string; version: string }) => {
    const ticket = dismissalReads.begin();
    setDismissals(current => ({ ...current, [notice.id]: notice.version }));
    void window.electron?.app
      ?.dismissNotice?.(notice.id, notice.version)
      .then(next => {
        if (ticket.current) setDismissals(next);
      })
      .catch(() => undefined);
  };

  // A quit, restart or update that stopped says why (BUG-355). It outranks
  // update news: the operator asked for something and it did not happen.
  const stoppedNotice = shutdownActive ? null : shutdownStoppedNotice(shutdown);
  if (
    shutdown?.stopped &&
    stoppedNotice &&
    !isDismissed(stoppedNotice, dismissals)
  ) {
    return (
      <ShutdownStoppedNotice
        productName={productName}
        stopped={shutdown.stopped}
        onDismiss={() => dismiss(stoppedNotice)}
      />
    );
  }

  if (!showLocal && !showProduct && !showWhatsNew && !shutdownActive)
    return null;

  // Cancel is main's to grant. "No" means the shutdown has moved past the
  // point where cancelling leaves everything running, so show what main
  // says now; a request that never arrived says so and stays available.
  const cancelShutdown = () => {
    const api = window.electron?.app;
    setCancelFailed(false);
    void Promise.resolve(api?.cancelShutdown?.() ?? false).then(
      cancelled => {
        if (cancelled) return;
        const ticket = shutdownReads.begin();
        void api
          ?.shutdownStatus?.()
          .then(next => {
            if (!ticket.current) return;
            finalizing.current =
              next.intent === 'update' && next.phase === 'finalizing';
            setShutdown(next);
          })
          .catch(() => undefined);
      },
      () => setCancelFailed(true)
    );
  };
  // News waits behind anything the operator may have to act on.
  const news =
    !shutdownActive && !showLocal && !showProduct && showWhatsNew
      ? whatsNew
      : null;

  const message = shutdownActive
    ? shutdown.cancellable && !shutdown.waitingOn
      ? 'Waiting for your confirmation…'
      : shutdown.phase === 'preparing'
        ? `Preparing ${productName} ${status?.ready?.version ?? status?.availableVersion ?? 'update'}…`
        : shutdown.phase === 'checkpointing'
          ? 'Saving Session state…'
          : shutdown.phase === 'stopping'
            ? `Stopping ${shutdown.agents} ${shutdown.agents === 1 ? 'agent' : 'agents'}${shutdown.shells > 0 ? ` and ${shutdown.shells} ${shutdown.shells === 1 ? 'shell' : 'shells'}` : ''}…`
            : `Closing ${productName}…`
    : showLocal
      ? 'New local build installed. Restart when convenient.'
      : news
        ? `What's new in ${news.version}`
        : status?.phase === 'checking'
          ? 'Checking for updates…'
          : status?.phase === 'available'
            ? `${productName} ${status.availableVersion} is available.`
            : status?.phase === 'downloading'
              ? `Downloading ${productName} ${status.availableVersion} · ${Math.round(status.percent ?? 0)}%`
              : status?.phase === 'downloaded'
                ? `${productName} ${status.ready?.version ?? status.availableVersion} is ready to install.`
                : // the reason is the whole value of this line: without it a
                  // stuck user can only report "it failed" (ENG-030 OS1.6)
                  `Update failed, so ${productName} ${status?.currentVersion} stays installed. ${status?.error ?? 'No reason was reported.'}`;

  const dismissed = showLocal ? localNotice : (news ?? productNotice);
  const waitingOn = shutdownActive ? shutdown.waitingOn : null;
  const cancelUnsent = shutdownActive && shutdown.cancellable && cancelFailed;
  // The version main holds downloaded. It stays through a later failed
  // check, a newer download and a refused install, so the restart stays
  // offered beside whatever the line above says (BUG-365).
  const readyVersion =
    !shutdownActive && !installRefused && !showLocal && !news
      ? (status?.ready?.version ?? null)
      : null;

  // Names the version the button was shown for: main refuses a restart into
  // a download that replaced it, and the status it holds now is read back.
  const restartToUpdate = (version: string) => {
    const updates = window.electron?.app?.updates;
    if (!updates) return;
    setUnsentVersion(null);
    void updates
      .restart(version)
      .then(outcome => {
        if (outcome === 'started') return;
        const ticket = statusReads.begin();
        void updates
          .getStatus()
          .then(next => {
            if (ticket.current) setStatus(next);
          })
          .catch(() => setUnsentVersion(version));
      })
      .catch(() => setUnsentVersion(version));
  };

  return (
    <NoticeLaneItem lane="update">
      <OperationReceipt
        data-update-notice={shutdownActive ? 'shutdown' : dismissed?.id}
        data-shutdown-waiting={waitingOn ?? undefined}
        data-shutdown-cancel={cancelUnsent ? 'unsent' : undefined}
        state={
          news
            ? 'neutral'
            : shutdownActive ||
                (!showLocal &&
                  (status?.phase === 'checking' ||
                    status?.phase === 'downloading'))
              ? 'pending'
              : readyVersion && unsentVersion === readyVersion
                ? 'error'
                : showLocal || status?.phase === 'downloaded'
                  ? 'success'
                  : status?.phase === 'error'
                    ? 'error'
                    : 'neutral'
        }
        title={message}
        description={
          cancelUnsent
            ? 'Cancel did not go through. Try again.'
            : waitingOn
              ? WAITING_ON[waitingOn]
              : shutdownActive && shutdown.cancellable
                ? 'If the dialog is missing, cancel and try again.'
                : readyVersion && unsentVersion === readyVersion
                  ? 'The restart did not start. Try again.'
                  : !shutdownActive &&
                      !news &&
                      (showLocal || status?.phase === 'downloaded')
                    ? 'Tabs, purpose, read status and unanswered requests are saved, and so is where you are. Agents reopen paused; you choose when to resume.'
                    : undefined
        }
        actions={
          shutdownActive && shutdown.cancellable ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-update-action="cancel"
              onClick={cancelShutdown}
            >
              Cancel
            </Button>
          ) : news ? (
            <Button asChild size="sm" variant="outline">
              {/* Opened in the browser: main hands an https window to it. */}
              <a
                href={changelogEntryUrl(EXAWATT_HOSTED_ORIGIN, news.version)}
                target="_blank"
                rel="noreferrer"
                data-whats-new={news.version}
                onClick={() => dismiss(news)}
              >
                Read
                <ArrowUpRight className="size-4" aria-hidden="true" />
              </a>
            </Button>
          ) : readyVersion ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-update-action="restart"
              onClick={() => restartToUpdate(readyVersion)}
            >
              <RefreshCw className="size-4" aria-hidden="true" />
              Restart to Update
            </Button>
          ) : undefined
        }
        dismissLabel="Dismiss update notice"
        onDismiss={
          shutdownActive || !dismissed ? undefined : () => dismiss(dismissed)
        }
      />
    </NoticeLaneItem>
  );
}

/** The request each intent was, as the operator made it. */
const STOPPED_TITLE: Record<ShutdownStop['intent'], (name: string) => string> =
  {
    quit: name => `${name} did not quit`,
    restart: name => `${name} did not restart`,
    update: name => `${name} did not restart to update`,
  };

/**
 * A shutdown the operator asked for that left the app open, and why. Main
 * names the reason (`ShutdownStop`); a step's own sentence is shown as it
 * is, because it says what to check.
 */
function ShutdownStoppedNotice({
  productName,
  stopped,
  onDismiss,
}: {
  productName: string;
  stopped: ShutdownStop;
  onDismiss: () => void;
}) {
  return (
    <NoticeLaneItem lane="update">
      <OperationReceipt
        data-update-notice="shutdown-stopped"
        data-shutdown-stopped={stopped.reason}
        state="error"
        title={STOPPED_TITLE[stopped.intent](productName)}
        description={
          stopped.reason === 'could-not-ask'
            ? 'Nothing was stopped. Try again.'
            : (stopped.detail ?? 'Try again.')
        }
        dismissLabel="Dismiss notice"
        onDismiss={onDismiss}
      />
    </NoticeLaneItem>
  );
}
