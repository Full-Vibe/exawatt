'use client';

import { observeSettings } from '@/lib/settings/settings-read';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { Session } from '@supabase/supabase-js';
import type { ProductUpdateStatus } from '@exawatt/core/desktop-bridge';
import { disableOperatorStatsProfile } from '@exawatt/core/distribution';
import {
  boundedAccountCall,
  readGithub,
  readSession,
} from '@/lib/operator-stats/account';
import { createOptionalClient } from '@/lib/supabase/client';
import { resolvedDistribution } from '@/lib/distribution/resolved';
import { useLatestRequest } from '@/hooks/use-latest-request';
import { useOptionalWorkspaceTenancy } from '@/lib/tenancy/tenancy-provider';
import {
  AUTH_INTENT_PARAM,
  AUTH_LINK_PARAM,
  classifyLinkOutcome,
  GENERIC_LINK_FAILURE,
  isAuthLinkOutcome,
  isAuthLinkSuccess,
  linkOutcomeMessage,
  LINK_SUCCESS_MESSAGES,
} from '@/components/auth/callback-failures';
import { isOperatorAutoPublishEnabled } from '@/lib/hosted-features/contract';
import { isTerminalSyncFailure } from '@exawatt/core';
import {
  hydrateOperatorStatsSyncState,
  readOperatorStatsSyncState,
  removeOperatorStatsProfile,
  runOperatorStatsSync,
  subscribeOperatorStatsSync,
  type OperatorStatsSyncFailure,
  type OperatorStatsSyncState,
} from '@/lib/operator-stats/auto-sync';
import {
  formatAgentHoursLong,
  formatElapsedSince,
  formatSyncedAt,
  formatTokens,
} from './format';
import styles from './operator-stats.module.css';

/**
 * ENG-035 — the publish panel as a status surface, not a ritual.
 *
 * Publishing is one durable preference (`operatorProfile.autoPublish`, the
 * Electron settings store; also on Settings → Privacy — same preference, same
 * bridge, so the two can never disagree). Turning it on is the decision `0029`
 * consent act and carries the disclosure inline; while it is on, syncs run
 * automatically (`src/lib/operator-stats/auto-sync.ts`). The old mandatory
 * preview-then-publish two-step is gone per the operator's 2026-08-10
 * direction. Pausing stops updates; **Remove public profile** takes the
 * profile down — deliberately distinct actions.
 */

const SERVER_SYNC_STATE: OperatorStatsSyncState = {
  phase: 'idle',
  lastOutcome: null,
  lastFailure: null,
  lastSyncedAt: null,
  lastSnapshot: null,
};

// A retry is promised only where one can succeed. A refused update repeats
// identically until the app changes, and the old line ("Sync will retry
// automatically") sat above a profile that stayed frozen for nine days
// (BUG-164). A final refusal names an update only when one exists: a newer
// build is the one remedy the operator can act on, and without one the line
// says what happened instead of sending him looking for it.
const SYNC_FAILURE_COPY: Record<OperatorStatsSyncFailure, string> = {
  'local-scan': 'Local usage scan failed. Sync will retry automatically.',
  'local-state': 'Publishing settings unavailable. Try syncing again.',
  'local-contract': 'Publishing stopped. The last sync was declined.',
  account: 'Couldn’t check your account. Sync will retry automatically.',
  timeout: 'The last sync didn’t finish. Sync will retry automatically.',
  network:
    'Couldn’t reach the publishing service. Sync will retry automatically.',
  unauthorized: 'Sign in again to resume publishing.',
  identity: 'Relink GitHub to resume publishing.',
  rejected: 'Publishing stopped. The last sync was declined.',
  service: 'Publishing service unavailable. Sync will retry automatically.',
};

/** A sync that could not start, in the words of what unblocks it. */
const WAITING_COPY = {
  'signed-out': SYNC_FAILURE_COPY.unauthorized,
  unlinked: 'Link GitHub to resume publishing.',
  'no-publication': 'Nothing to publish yet.',
} as const;

const UPDATE_PHASES = new Set(['available', 'downloading', 'downloaded']);

/** The newer Exawatt version the updater has found, or null when there is
 *  none, the channel is off, or the status cannot be read. */
function useNewerVersion(): string | null {
  const [version, setVersion] = useState<string | null>(null);
  const requests = useLatestRequest();
  useEffect(() => {
    const updates = window.electron?.app?.updates;
    if (!updates) return;
    const adopt = (status: ProductUpdateStatus) =>
      setVersion(
        status.enabled &&
          UPDATE_PHASES.has(status.phase) &&
          status.availableVersion
          ? status.availableVersion
          : null
      );
    const ticket = requests.begin();
    void updates.getStatus().then(
      status => {
        if (ticket.current) adopt(status);
      },
      () => undefined
    );
    // A pushed status is newer than the first read: it supersedes it.
    const off = updates.onStatus(status => {
      requests.begin();
      adopt(status);
    });
    return () => {
      requests.invalidate();
      off();
    };
  }, [requests]);
  return version;
}

type PanelAccount =
  | { status: 'checking' | 'failed' | 'signed-out' }
  | { status: 'signed-in'; session: Session; linked: boolean };

function recordAccountFailure(
  step: 'session' | 'identity' | 'link',
  timedOut: boolean
) {
  void window.electron?.operatorStats
    ?.recordAccountFailure?.(step, timedOut)
    .catch(() => undefined);
}

export function PublishPanel() {
  const tenancy = useOptionalWorkspaceTenancy();
  const inDemoWorkspace = tenancy?.activeWorkspace.kind === 'demo';
  const distribution = useMemo(() => resolvedDistribution(), []);
  const operatorStatsEndpoint = distribution.services.operatorStats;
  const operatorStatsAvailable = operatorStatsEndpoint !== null;
  const supabase = useMemo(
    () => (operatorStatsEndpoint ? createOptionalClient(distribution) : null),
    [distribution, operatorStatsEndpoint]
  );
  const [account, setAccount] = useState<PanelAccount>({ status: 'checking' });
  const session = account.status === 'signed-in' ? account.session : null;
  const accountRequests = useLatestRequest();
  const [inElectron, setInElectron] = useState(false);
  const [preference, setPreference] = useState<
    'loading' | 'ready' | 'unreadable'
  >('loading');
  const [autoPublish, setAutoPublish] = useState(false);
  const [published, setPublished] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The desktop error channel is shared with sign-in. Only a link this panel
  // started is this panel's to report.
  const linkInFlight = useRef(false);
  const sync = useSyncExternalStore(
    subscribeOperatorStatsSync,
    readOperatorStatsSyncState,
    () => SERVER_SYNC_STATE
  );
  const newerVersion = useNewerVersion();

  // The session snapshot may predate a successful link. Only a verified
  // empty identity list permits linking. A failed check gives a retry.
  const checkAccount = useCallback(
    async (known?: Session | null) => {
      const ticket = accountRequests.begin();
      setAccount({ status: 'checking' });
      const current =
        known === undefined
          ? await readSession(supabase)
          : known
            ? { status: 'found' as const, value: known }
            : { status: 'absent' as const };
      if (!ticket.current) return null;
      if (current.status === 'failed') {
        recordAccountFailure('session', current.timedOut === true);
        setAccount({ status: 'failed' });
        return null;
      }
      if (current.status === 'absent') {
        setAccount({ status: 'signed-out' });
        return null;
      }
      const github = await readGithub(supabase);
      if (!ticket.current) return null;
      if (github.status === 'failed') {
        recordAccountFailure('identity', github.timedOut === true);
        setAccount({ status: 'failed' });
        return null;
      }
      const result = {
        status: 'signed-in' as const,
        session: current.value,
        linked: github.status === 'found',
      };
      setAccount(result);
      return result;
    },
    [accountRequests, supabase]
  );

  /**
   * One entry point for every verdict on a link attempt, from the web return
   * URL, the desktop deep link, or a throw. Successes and failures both land
   * here because "already linked" is a SUCCESS: the operator asked for that
   * identity to be on his account, and it is. Whatever arrives, only copy this
   * product wrote is rendered.
   */
  const reportLinkOutcome = useCallback(
    async (raw: unknown) => {
      linkInFlight.current = false;
      setBusy(false);
      if (!isAuthLinkOutcome(raw)) {
        setMessage(null);
        setError(GENERIC_LINK_FAILURE);
        return;
      }
      if (isAuthLinkSuccess(raw)) {
        setError(null);
        setMessage(linkOutcomeMessage(raw));
        await checkAccount();
        return;
      }
      setMessage(null);
      setError(linkOutcomeMessage(raw));
    },
    [checkAccount]
  );

  useEffect(() => {
    setInElectron(Boolean(window.electron?.isElectron));
    if (!supabase) {
      setAccount({ status: 'signed-out' });
      return;
    }
    void checkAccount();
    const { data } = supabase.auth.onAuthStateChange((event, next) => {
      // getSession above owns the initial answer, including its error.
      if (event !== 'INITIAL_SESSION') void checkAccount(next);
    });
    const offElectron = window.electron?.auth?.onComplete(() => {
      linkInFlight.current = false;
      setBusy(false);
      void checkAccount().then(result => {
        if (result) window.location.reload();
      });
    });
    // A desktop link that Supabase answered without a code — including the
    // already-linked case that used to reach nobody at all.
    const offLinkOutcome = window.electron?.auth?.onLinkOutcome?.(outcome => {
      void reportLinkOutcome(outcome);
    });
    const offAuthError = window.electron?.auth?.onError(cause => {
      if (!linkInFlight.current) return;
      recordAccountFailure('link', false);
      void reportLinkOutcome(classifyLinkOutcome(cause));
    });
    return () => {
      data.subscription.unsubscribe();
      offElectron?.();
      offLinkOutcome?.();
      offAuthError?.();
    };
  }, [supabase, reportLinkOutcome, checkAccount]);

  // The publishing preference, live. The settings store is the single source
  // of truth; Settings → Privacy writes through the same bridge.
  useEffect(() => {
    const bridge = window.electron?.settings;
    if (!bridge) {
      setPreference('unreadable');
      return;
    }
    return observeSettings(bridge, read => {
      setPreference(read.status);
      if (read.status !== 'ready') return;
      const settings = read.settings;
      setAutoPublish(isOperatorAutoPublishEnabled(settings));
      setPublished(settings.operatorProfile?.profileEnabled === true);
      hydrateOperatorStatsSyncState(settings.operatorProfile);
    });
  }, []);

  // A sync that succeeded (from any trigger) means the profile exists.
  useEffect(() => {
    if (sync.lastOutcome === 'synced') setPublished(true);
  }, [sync.lastOutcome]);

  // The web flow returns here, not to /sign-in, and says what happened on the
  // way in. Consumed once: a reload should not replay a stale verdict.
  useEffect(() => {
    const url = new URL(window.location.href);
    const outcome = url.searchParams.get(AUTH_LINK_PARAM);
    if (!outcome) return;
    url.searchParams.delete(AUTH_LINK_PARAM);
    window.history.replaceState(
      null,
      '',
      `${url.pathname}${url.search}${url.hash}`
    );
    void reportLinkOutcome(outcome);
  }, [reportLinkOutcome]);

  async function linkGithub() {
    if (!supabase) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      // Ask the server before starting a flow. A link that already succeeded
      // still renders as unlinked while the session's snapshot is stale, so
      // the button that looks like the fix is the one that fails — which is
      // exactly how an operator ended up reading `Identity is already linked`.
      const verified = await checkAccount();
      if (!verified) return;
      if (verified.linked) {
        setMessage(LINK_SUCCESS_MESSAGES.already_linked);
        return;
      }
      linkInFlight.current = true;
      const auth = window.electron?.auth;
      if (auth) {
        const account = distribution.account;
        if (!account) throw new Error('Authentication is not configured.');
        await boundedAccountCall(() =>
          auth.linkGithub({
            supabaseUrl: account.supabaseUrl,
            supabaseAnonKey: account.supabaseAnonKey,
            redirectTo: `${window.location.origin}/auth/electron-callback`,
            session: {
              accessToken: verified.session.access_token,
              refreshToken: verified.session.refresh_token,
            },
          })
        );
      } else {
        const callback = new URL('/auth/callback', window.location.origin);
        callback.searchParams.set(AUTH_INTENT_PARAM, 'link');
        // The attempt returns to the surface that started it. The route
        // validates this against open redirects and falls back on its own.
        callback.searchParams.set('next', window.location.pathname);
        const { error: linkError } = await boundedAccountCall(() =>
          supabase.auth.linkIdentity({
            provider: 'github',
            options: { redirectTo: callback.toString() },
          })
        );
        if (linkError) throw linkError;
      }
    } catch (cause) {
      recordAccountFailure(
        'link',
        cause instanceof DOMException && cause.name === 'TimeoutError'
      );
      await reportLinkOutcome(classifyLinkOutcome(cause));
    } finally {
      setBusy(false);
    }
  }

  async function setPublishing(next: boolean) {
    const bridge = window.electron?.settings;
    if (!bridge?.setOperatorAutoPublish) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await bridge.setOperatorAutoPublish(next);
      setAutoPublish(next);
      // Enabling is the moment the operator expects the profile to appear or
      // refresh. The executor re-checks the preference and coalesces with any
      // scheduled trigger, so this can never double-post.
      if (next) void runOperatorStatsSync();
    } catch {
      setError(
        'Couldn’t save your publishing choice. Check your settings and try again.'
      );
    } finally {
      setBusy(false);
    }
  }

  async function removeProfile() {
    if (!session || !operatorStatsEndpoint) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const outcome = await removeOperatorStatsProfile(() =>
        disableOperatorStatsProfile(operatorStatsEndpoint, session.access_token)
      );
      if (outcome === 'pause-failed') {
        setError(
          'Couldn’t confirm publishing is paused. Try removing the profile again.'
        );
        return;
      }
      if (outcome === 'remove-failed') {
        setError('Publishing is paused. Couldn’t confirm removal. Try again.');
        return;
      }
      setPublished(false);
      if (outcome === 'record-failed') {
        setError(
          'Profile removed. Check your local publishing settings before resuming.'
        );
        return;
      }
      setMessage('Public profile removed. Local history was not changed.');
      window.setTimeout(() => window.location.reload(), 700);
    } catch {
      setError('Profile could not be removed.');
    } finally {
      setBusy(false);
    }
  }

  if (inDemoWorkspace) {
    return (
      <aside className={styles.publishPanel}>
        <div>
          <h2>Demo operator profile</h2>
          <p>
            Demo Mode exercises this public arena without scanning or publishing
            personal harness data. Switch to the Personal Workspace to publish
            your real aggregate.
          </p>
        </div>
        <button type="button" className={styles.buttonQuiet} disabled>
          Publishing disabled in Demo
        </button>
      </aside>
    );
  }

  if (!operatorStatsAvailable) {
    return (
      <aside className={styles.publishPanel} data-operator-stats="unavailable">
        <div>
          <h2>Operator publishing</h2>
          <p>Not configured in this build. Local usage stays on this device.</p>
        </div>
      </aside>
    );
  }

  if (account.status === 'checking' || account.status === 'failed') {
    const failed = account.status === 'failed';
    return (
      <aside
        className={styles.publishPanel}
        data-account-state={account.status}
      >
        <div>
          <h2>Operator publishing</h2>
          <p
            className={failed ? styles.error : styles.syncStatus}
            role={failed ? 'alert' : 'status'}
          >
            {failed ? 'Couldn’t check your account.' : 'Checking your account…'}
          </p>
        </div>
        {failed && (
          <button
            type="button"
            className={styles.button}
            onClick={() => void checkAccount()}
          >
            Try again
          </button>
        )}
      </aside>
    );
  }

  if (!session) {
    return (
      <aside className={styles.publishPanel}>
        <div>
          <h2>Put your fleet on the board</h2>
          <p>
            Public profiles are opt-in. Sign in, link GitHub, and turn on
            publishing when you are ready.
          </p>
        </div>
        <a className={styles.button} href="/sign-in">
          Sign in
        </a>
      </aside>
    );
  }

  if (account.status === 'signed-in' && !account.linked) {
    return (
      <aside className={styles.publishPanel}>
        <div>
          <h2>Claim your operator identity</h2>
          <p>
            GitHub seeds your public handle and avatar. The profile model is
            provider-neutral.
          </p>
          {autoPublish && (
            <p className={styles.syncStatus} data-sync-state="waiting-for-link">
              Publishing is on and waiting for GitHub. Syncing resumes once your
              account is linked.
            </p>
          )}
          {message && (
            <p
              className={styles.success}
              role="status"
              data-panel-status="success"
            >
              {message}
            </p>
          )}
          {error && (
            <p className={styles.error} role="alert" data-panel-status="error">
              {error}
            </p>
          )}
        </div>
        <button
          type="button"
          className={styles.button}
          disabled={busy}
          onClick={linkGithub}
        >
          Link GitHub
        </button>
      </aside>
    );
  }

  if (!inElectron) {
    return (
      <aside className={styles.publishPanel}>
        <div>
          <h2>Publish from Exawatt desktop</h2>
          <p>
            The local app derives aggregates on your machine. Harness logs never
            pass through this website.
          </p>
          {message && (
            <p
              className={styles.success}
              role="status"
              data-panel-status="success"
            >
              {message}
            </p>
          )}
          {error && (
            <p className={styles.error} role="alert" data-panel-status="error">
              {error}
            </p>
          )}
        </div>
      </aside>
    );
  }

  if (preference !== 'ready') {
    return (
      <aside className={styles.publishPanel} data-publishing={preference}>
        <div>
          <h2>Operator publishing</h2>
          {message && (
            <p
              className={styles.success}
              role="status"
              data-panel-status="success"
            >
              {message}
            </p>
          )}
          {error && (
            <p className={styles.error} role="alert">
              {error}
            </p>
          )}
          <p role={message ? undefined : 'status'}>
            {preference === 'loading'
              ? 'Checking your publishing settings…'
              : 'Couldn’t read your publishing settings. Check your settings file and reopen this page.'}
          </p>
        </div>
      </aside>
    );
  }

  const syncing = sync.phase === 'syncing';
  const failing = sync.lastOutcome === 'failed';
  // The line states the last outcome. A sync that stopped because nobody was
  // signed in, or no GitHub identity was linked, published nothing, so an
  // older `lastSyncedAt` is not "Up to date" (BUG-356).
  const waitingOn =
    sync.lastOutcome === 'signed-out' ||
    sync.lastOutcome === 'unlinked' ||
    sync.lastOutcome === 'no-publication'
      ? sync.lastOutcome
      : null;
  const stopped = failing && isTerminalSyncFailure(sync.lastFailure);
  const remedyUpdate = stopped && newerVersion !== null;
  const statusLine = !autoPublish
    ? published
      ? 'Paused. Your profile stays visible and stops updating.'
      : null
    : syncing
      ? 'Syncing…'
      : remedyUpdate
        ? `Publishing stopped. Update to Exawatt ${newerVersion} to resume.`
        : failing
          ? sync.lastFailure
            ? SYNC_FAILURE_COPY[sync.lastFailure]
            : 'Sync failed. Sync will retry automatically.'
          : waitingOn
            ? WAITING_COPY[waitingOn]
            : sync.lastSyncedAt
              ? `Up to date · synced ${formatSyncedAt(sync.lastSyncedAt)}`
              : 'Publishing on. First sync runs shortly.';
  const syncState = !autoPublish
    ? 'paused'
    : syncing
      ? 'syncing'
      : stopped
        ? 'stopped'
        : failing
          ? 'failed'
          : waitingOn
            ? waitingOn
            : sync.lastSyncedAt
              ? 'synced'
              : 'waiting';
  // Whenever the public profile is not current, say how old it is: the age
  // is the one number that tells an owner whether the board still shows him.
  const staleSince =
    published && sync.lastSyncedAt && (failing || waitingOn || !autoPublish)
      ? sync.lastSyncedAt
      : null;

  return (
    <aside className={styles.publishPanel}>
      <div>
        <h2>
          {published
            ? 'Your public operator profile'
            : 'Publish your operator profile'}
        </h2>
        {statusLine && (
          <p
            className={styles.syncStatus}
            data-sync-state={syncState}
            data-sync-remedy={remedyUpdate ? 'update' : undefined}
            aria-live="polite"
          >
            {statusLine}
          </p>
        )}
        {staleSince && (
          <p className={styles.syncAge}>
            Last published{' '}
            <time
              dateTime={new Date(staleSince).toISOString()}
              title={formatSyncedAt(staleSince)}
            >
              {formatElapsedSince(staleSince)}
            </time>
          </p>
        )}
        {autoPublish && sync.lastSnapshot && (
          <p>
            {sync.lastSnapshot.runs} Runs ·{' '}
            {formatAgentHoursLong(sync.lastSnapshot.agentMs)} ·{' '}
            {formatTokens(sync.lastSnapshot.normalizedTokens)} tokens used
          </p>
        )}
        {/* The first-consent disclosure. Only before the first publish: a
            paused owner already consented, and for him "recording starts when
            you turn it on" would be false — resuming uploads from the
            original consent anchor. */}
        {!autoPublish && !published && (
          <p className={styles.disclosure}>
            Turning publishing on shares aggregate daily totals and Run records
            (agent hours, fleet size, durations, and token counts) under your
            GitHub handle, name, and avatar. Prompts, responses, code, Project
            names, and file paths never leave this machine. Recording starts
            when you turn it on; earlier local history is not uploaded.
          </p>
        )}
        {message && (
          <p
            className={styles.success}
            role="status"
            data-panel-status="success"
          >
            {message}
          </p>
        )}
        {error && (
          <p className={styles.error} role="alert" data-panel-status="error">
            {error}
          </p>
        )}
      </div>
      <div className={styles.publishActions}>
        {published && (
          <button
            type="button"
            className={styles.buttonQuiet}
            disabled={busy}
            data-publish-action="remove"
            onClick={removeProfile}
          >
            Remove public profile
          </button>
        )}
        {autoPublish && (
          <button
            type="button"
            className={styles.buttonQuiet}
            disabled={busy || syncing}
            data-publish-action="sync"
            onClick={() => void runOperatorStatsSync()}
          >
            Sync now
          </button>
        )}
        <button
          type="button"
          role="switch"
          aria-checked={autoPublish}
          disabled={busy}
          className={styles.publishSwitch}
          data-publishing={autoPublish ? 'on' : 'paused'}
          onClick={() => void setPublishing(!autoPublish)}
        >
          <span className={styles.switchTrack} aria-hidden="true">
            <span className={styles.switchThumb} />
          </span>
          {autoPublish ? 'Publishing on' : 'Publishing paused'}
        </button>
      </div>
    </aside>
  );
}
