/**
 * ENG-035 — automatic public-profile sync, governed by one durable preference.
 *
 * Publishing used to be a two-step ritual (preview, then publish) on every
 * sync. The operator's 2026-08-10 direction: "I don't want to preview local
 * stats as a user. Just auto-publish or pause publishing, based on a
 * preference switch." The preference is `operatorProfile.autoPublish` in the
 * Electron settings store — default OFF, and turning it on is the decision
 * `0029` consent act.
 *
 * THE RENDERER OWNS THE SCHEDULE, deliberately. Everything a sync needs lives
 * here and nowhere else: the Supabase session (Electron main has none of its
 * own), the server-verified GitHub identity, the authenticated POST to
 * `/api/operator-stats`, and the allowlisted analytics path (decision `0034`:
 * main never talks to an analytics host). A main-side timer could only ever
 * nudge the renderer to do all of that anyway, over a new IPC channel carrying
 * no information this module cannot read from the settings bridge it already
 * subscribes to. Main keeps what is genuinely its own: the trusted local
 * plan (`operator-stats:plan`), the durable publication record and its
 * diagnostics line (`operator-stats:record`), and the persisted preference.
 *
 * The hard rule, enforced structurally: NO upload may happen while the switch
 * is off or absent. Every trigger — launch delay, interval, flip-on, the
 * panel's Sync now — funnels through one coalesced executor that re-reads the
 * preference at execution time and returns before any network or scan work
 * when it is off. A paused, signed-out, or unlinked state performs no hosted
 * call and therefore never emits `hosted_call_failed`; only a genuine
 * attempt-and-fail does (service `operator_stats`).
 *
 * Two more rules, from BUG-356. A sync always ends: every hosted call has
 * the client deadline, and the executor has its own, so "Syncing…" cannot
 * outlive a step that never answers. And signed-out and unlinked are things
 * the account service SAID: a lookup that failed is a failed sync with a
 * recorded reason, never one of those two.
 */

import { createLatestRequest } from '@/hooks/use-latest-request';
import { observeSettings, settingsOrThrow } from '@/lib/settings/settings-read';
import type { Session, UserIdentity } from '@supabase/supabase-js';
import type {
  OperatorStatsPublication,
  OperatorStatsPublicationCursor,
  OperatorStatsPublicationPlan,
  OperatorStatsPublishPayload,
  OperatorStatsSyncEvent,
  OperatorStatsSyncFailure,
  OperatorStatsSyncFailureRecord,
} from '@exawatt/core';
import {
  isTerminalSyncFailure,
  operatorStatsHttpStatus,
  type OperatorStatsSyncDetail,
} from '@exawatt/core';
import {
  COMPATIBLE_SERVICE_DEADLINE_MS,
  classifyCompatibleServiceFailure,
  getOperatorStatsProfile,
  publishOperatorStats,
} from '@exawatt/core/distribution';
import {
  analyticsSurface,
  captureAnalyticsEvent,
  hostedFailureForStatus,
  type HostedFailure,
} from '@/lib/analytics';
import { createOptionalClient } from '@/lib/supabase/client';
import { isOperatorAutoPublishEnabled } from '@/lib/hosted-features/contract';
import { resolvedDistribution } from '@/lib/distribution/resolved';

import { readGithub, readSession, type AccountLookup } from './account';

export type { OperatorStatsSyncFailure } from '@exawatt/core';

/** Well past startup so a sync never competes with launch work. */
export const OPERATOR_STATS_LAUNCH_SYNC_DELAY_MS = 2 * 60_000;
export const OPERATOR_STATS_SYNC_INTERVAL_MS = 6 * 60 * 60_000;
/**
 * How long one sync may run before the executor lets go of it. A backlog is
 * many publications, each with its own 30 s call deadline, so this is long;
 * a sync cut off here loses nothing, because every publication that arrived
 * already moved the cursor and the next sync resumes from it.
 */
export const OPERATOR_STATS_SYNC_DEADLINE_MS = 5 * 60_000;

export type OperatorStatsSyncOutcome =
  /** The switch is off or absent. Nothing was read and nothing left. */
  | 'paused'
  /** No Exawatt session; publishing waits for sign-in. */
  | 'signed-out'
  /** No GitHub identity on the account; nothing is attempted without one. */
  | 'unlinked'
  /** Not the desktop app — there is no local source to scan. */
  | 'unavailable'
  /** The plan contained nothing to POST. No publication time advanced. */
  | 'no-publication'
  | 'synced'
  | 'failed';

export interface OperatorProfilePublicationState {
  startedAt?: string;
  lastSyncedAt?: string;
  profileEnabled?: boolean;
  publishedThrough?: string;
  publishedDerivation?: number;
  lastFailure?: OperatorStatsSyncFailureRecord;
}

export interface HostedOperatorProfileState {
  enabled: boolean;
  startedAt: string;
  lastSyncedAt: string;
}

export interface OperatorStatsSyncSnapshot {
  runs: number;
  agentMs: number;
  normalizedTokens: number;
}

export interface OperatorStatsSyncResult {
  outcome: OperatorStatsSyncOutcome;
  snapshot: OperatorStatsSyncSnapshot | null;
  failure: OperatorStatsSyncFailure | null;
}

export interface OperatorStatsPlanRequest {
  since: string;
  timezone: string;
  cursor: OperatorStatsPublicationCursor | null;
}

/** The step a sync is on, so one that never ends says where it stopped. */
type OperatorStatsSyncStep =
  | 'preference'
  | 'session'
  | 'identity'
  | 'publication-state'
  | 'hosted-profile'
  | 'plan'
  | 'publish'
  | 'record';

/** One run as its executor sees it: `signal` aborts when the executor has
 *  let go, after which the run sends and records nothing more. */
interface OperatorStatsSyncRun {
  signal: AbortSignal;
  at(step: OperatorStatsSyncStep): void;
}

export interface OperatorStatsSyncDeps {
  isAutoPublishEnabled: () => Promise<boolean>;
  getSession: () => Promise<AccountLookup<Session>>;
  getGithubIdentity: () => Promise<AccountLookup<UserIdentity>>;
  getPublicationState: () => Promise<OperatorProfilePublicationState>;
  getHostedProfileState: (
    accessToken: string,
    signal?: AbortSignal
  ) => Promise<{
    ok: boolean;
    status: number;
    profile: HostedOperatorProfileState | null;
  }>;
  recordPublicationState: (
    state: OperatorProfilePublicationState
  ) => Promise<void>;
  plan: (
    request: OperatorStatsPlanRequest
  ) => Promise<OperatorStatsPublicationPlan>;
  post: (
    body: string,
    accessToken: string,
    signal?: AbortSignal
  ) => Promise<{ ok: boolean; status: number }>;
  /** Folds one step into the durable record (and main's diagnostics log). */
  recordSync: (event: OperatorStatsSyncEvent) => Promise<void>;
  captureFailure: (failure: HostedFailure, statusCode: number | null) => void;
  now: () => number;
  timezone: () => string;
}

/** One publication as it is sent — decision `0029`'s allowlisted aggregate
 *  for the dates it covers, plus the GitHub-seeded identity, nothing else. */
export function buildPublishBody(
  publication: OperatorStatsPublication,
  github: UserIdentity
): string {
  const data = github.identity_data ?? {};
  const handle = String(data.user_name ?? data.preferred_username ?? '');
  const payload: OperatorStatsPublishPayload = {
    ...publication,
    identity: {
      provider: 'github',
      providerHandle: handle,
      handle: handle.toLowerCase(),
      displayName: String(data.full_name ?? data.name ?? handle),
      avatarUrl: typeof data.avatar_url === 'string' ? data.avatar_url : null,
      links: [`https://github.com/${handle}`],
    },
  };
  return JSON.stringify(payload);
}

interface SyncFailure {
  failure: OperatorStatsSyncFailure;
  retryable: boolean;
  status: number | null;
  code: string | null;
  detail: OperatorStatsSyncDetail | null;
}

/**
 * What a refusal means for publishing, from what the service said about it.
 * Auth and identity have their own remedies. Otherwise the service's own
 * `retryable` decides: a refusal it says can succeed later (rate limits,
 * maintenance, a missing route mid-deploy) is transient whatever its status,
 * and only a refusal it calls final stops publishing.
 */
function syncFailureForStatus(
  status: number,
  retryable: boolean
): OperatorStatsSyncFailure {
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 409) return 'identity';
  if (!retryable && status >= 400 && status < 500) return 'rejected';
  return 'service';
}

/** Without a problem document, only the statuses that refuse the request
 *  itself are final; a 404, 408, 425 or 429 from an edge or a deploy is not. */
const FINAL_BARE_STATUSES = new Set([400, 413, 415, 422]);

/**
 * Classifies a hosted call that threw, through the one classification every
 * hosted caller shares, and counts it (decision `0034`). A deadline and a
 * dropped connection are counted apart; both are `network` to the status
 * line, which only needs to know that trying again can work, and the detail
 * says which one it was and at what stage.
 */
function hostedFailure(
  cause: unknown,
  deps: OperatorStatsSyncDeps
): SyncFailure {
  const call = classifyCompatibleServiceFailure(cause);
  if (call.class === 'problem' && call.status !== null) {
    deps.captureFailure(hostedFailureForStatus(call.status), call.status);
    return {
      failure: syncFailureForStatus(call.status, call.retryable),
      retryable: call.retryable,
      status: call.status,
      code: call.code,
      detail: 'problem reading',
    };
  }
  const timedOut =
    call.class === 'timeout' ||
    (call.class === 'response-lost' && call.reason !== 'transport');
  deps.captureFailure(
    call.class === 'protocol'
      ? 'invalid_response'
      : timedOut
        ? 'timeout'
        : 'network',
    null
  );
  return {
    failure: call.class === 'protocol' ? 'service' : 'network',
    retryable: call.retryable,
    status: operatorStatsHttpStatus(call.status),
    code: call.code,
    detail:
      call.class === 'protocol'
        ? 'protocol reading'
        : call.reason && call.stage
          ? `${call.reason} ${call.stage}`
          : null,
  };
}

function statusFailure(status: number, deps: OperatorStatsSyncDeps) {
  deps.captureFailure(hostedFailureForStatus(status), status);
  const failure = syncFailureForStatus(
    status,
    !FINAL_BARE_STATUSES.has(status)
  );
  return {
    failure,
    retryable: !isTerminalSyncFailure(failure),
    status,
    code: null,
    detail: null,
  } satisfies SyncFailure;
}

/** A lookup the account service did not answer. A session it rejected has
 *  its own remedy; anything else is the service, and is tried again. */
function accountFailure(
  lookup: Extract<AccountLookup<unknown>, { status: 'failed' }>,
  step: 'session' | 'identity'
): SyncFailure {
  const rejected = lookup.httpStatus === 401 || lookup.httpStatus === 403;
  return {
    failure: rejected ? 'unauthorized' : 'account',
    retryable: !rejected,
    status: operatorStatsHttpStatus(lookup.httpStatus),
    code: null,
    detail: lookup.timedOut ? `${step} timeout` : step,
  };
}

async function lookedUp<T>(
  read: () => Promise<AccountLookup<T>>
): Promise<AccountLookup<T>> {
  try {
    return await read();
  } catch {
    return { status: 'failed', httpStatus: null };
  }
}

/**
 * One sync attempt, gates first. Pure orchestration over injected deps so the
 * never-when-paused/signed-out/unlinked contract is unit-testable.
 *
 * Main plans; this sends. The plan is a sequence of publications that each
 * fit the hosted contract and each replace only the dates they cover
 * (BUG-164), sent oldest first. Every publication that lands moves the
 * durable cursor, so an interrupted backlog resumes instead of restarting;
 * every failure is recorded durably and in main's diagnostics log, so a
 * profile that stops updating says why.
 */
export async function performOperatorStatsSync(
  deps: OperatorStatsSyncDeps,
  run?: OperatorStatsSyncRun
): Promise<OperatorStatsSyncResult> {
  // Once the executor has let go of this run, it has already reported the
  // outcome. Whatever the run learns afterwards is neither sent nor recorded.
  const abandoned = () => run?.signal.aborted === true;
  const failed = async (
    failure: SyncFailure
  ): Promise<OperatorStatsSyncResult> => {
    if (!abandoned()) {
      run?.at('record');
      try {
        await deps.recordSync({
          kind: 'failed',
          at: new Date(deps.now()).toISOString(),
          ...failure,
        });
      } catch {
        // The record is the status line's memory, not the sync's outcome.
        // Main writes its own line for a record it cannot read.
      }
    }
    return { outcome: 'failed', snapshot: null, failure: failure.failure };
  };

  const timedOut = {
    outcome: 'failed',
    snapshot: null,
    failure: 'timeout',
  } as const;
  const checkPreference = async (): Promise<OperatorStatsSyncResult | null> => {
    run?.at('preference');
    try {
      const enabled = await deps.isAutoPublishEnabled();
      if (abandoned()) return timedOut;
      return enabled
        ? null
        : { outcome: 'paused', snapshot: null, failure: null };
    } catch {
      return failed({
        failure: 'local-state',
        retryable: true,
        status: null,
        code: null,
        detail: 'preference',
      });
    }
  };

  const gate = await checkPreference();
  if (gate) return gate;
  run?.at('session');
  const sessionLookup = await lookedUp(deps.getSession);
  if (abandoned()) return timedOut;
  if (sessionLookup.status === 'absent') {
    return { outcome: 'signed-out', snapshot: null, failure: null };
  }
  if (sessionLookup.status === 'failed') {
    return failed(accountFailure(sessionLookup, 'session'));
  }
  const session = sessionLookup.value;
  run?.at('identity');
  const githubLookup = await lookedUp(deps.getGithubIdentity);
  if (abandoned()) return timedOut;
  if (githubLookup.status === 'absent') {
    return { outcome: 'unlinked', snapshot: null, failure: null };
  }
  if (githubLookup.status === 'failed') {
    return failed(accountFailure(githubLookup, 'identity'));
  }
  const github = githubLookup.value;

  run?.at('publication-state');
  let publication: OperatorProfilePublicationState;
  try {
    publication = await deps.getPublicationState();
    if (abandoned()) return timedOut;
  } catch {
    return failed({
      failure: 'local-state',
      retryable: true,
      status: null,
      code: null,
      detail: 'publication-state',
    });
  }

  let since = publication.startedAt ?? null;
  if (!since) {
    let hosted: Awaited<
      ReturnType<OperatorStatsSyncDeps['getHostedProfileState']>
    >;
    run?.at('hosted-profile');
    try {
      hosted = await deps.getHostedProfileState(
        session.access_token,
        run?.signal
      );
    } catch (cause) {
      if (abandoned()) return timedOut;
      return failed(hostedFailure(cause, deps));
    }
    if (abandoned()) return timedOut;
    if (!hosted.ok) return failed(statusFailure(hosted.status, deps));
    // Existing profiles prove an earlier consent boundary. New profiles start
    // exactly now. Persist before scanning so a renderer-port change can never
    // move this anchor or silently backfill pre-consent history.
    since = hosted.profile?.startedAt ?? new Date(deps.now()).toISOString();
    try {
      await deps.recordPublicationState({
        startedAt: since,
        ...(hosted.profile
          ? {
              lastSyncedAt: hosted.profile.lastSyncedAt,
              profileEnabled: hosted.profile.enabled,
            }
          : { profileEnabled: false }),
      });
      if (abandoned()) return timedOut;
    } catch {
      return failed({
        failure: 'local-state',
        retryable: true,
        status: null,
        code: null,
        detail: 'publication-state',
      });
    }
  }

  const cursor =
    publication.publishedThrough && publication.publishedDerivation
      ? {
          publishedThrough: publication.publishedThrough,
          derivation: publication.publishedDerivation,
        }
      : null;
  let plan: OperatorStatsPublicationPlan;
  run?.at('plan');
  try {
    plan = await deps.plan({ since, timezone: deps.timezone(), cursor });
  } catch (cause) {
    // A local read failure is not a hosted call; nothing to count. A planner
    // that produced something the contract refuses is a defect, not a
    // transient: it says so instead of promising a retry.
    const contract = /OperatorStatsContractError/.test(String(cause));
    return failed({
      failure: contract ? 'local-contract' : 'local-scan',
      retryable: !contract,
      status: null,
      code: null,
      detail: 'plan',
    });
  }

  if (abandoned()) return timedOut;
  if (plan.publications.length === 0)
    return { outcome: 'no-publication', snapshot: null, failure: null };
  const last = plan.publications.length - 1;
  for (const [index, next] of plan.publications.entries()) {
    // The switch may have flipped while planning or sending. Once it is off,
    // nothing more leaves — re-check before every network write.
    if (abandoned()) return timedOut;
    const gate = await checkPreference();
    if (gate) return gate;
    run?.at('publish');
    try {
      const response = await deps.post(
        buildPublishBody(next, github),
        session.access_token,
        run?.signal
      );
      if (abandoned()) return timedOut;
      if (!response.ok) return failed(statusFailure(response.status, deps));
    } catch (cause) {
      if (abandoned()) {
        return { outcome: 'failed', snapshot: null, failure: 'timeout' };
      }
      return failed(hostedFailure(cause, deps));
    }
    run?.at('record');
    try {
      await deps.recordSync({
        kind: 'published',
        at: new Date(deps.now()).toISOString(),
        coverage: next.coverage,
        ...(index === last ? { derivation: plan.derivation } : {}),
      });
    } catch {
      // Hosted truth already advanced. A lost cursor only means the next sync
      // republishes these dates, which replaces them with the same rows.
    }
  }

  if (abandoned()) return timedOut;
  return {
    outcome: 'synced',
    failure: null,
    snapshot: { ...plan.totals },
  };
}

/* ------------------------------------------------------------------ *
 * Live status — one store so the panel renders exactly what the
 * executor is doing, whoever triggered it.
 * ------------------------------------------------------------------ */

export interface OperatorStatsSyncState {
  phase: 'idle' | 'syncing';
  lastOutcome: OperatorStatsSyncOutcome | null;
  lastFailure: OperatorStatsSyncFailure | null;
  /** Epoch ms of the last successful sync from this device, persisted. */
  lastSyncedAt: number | null;
  lastSnapshot: OperatorStatsSyncSnapshot | null;
}

let state: OperatorStatsSyncState = {
  phase: 'idle',
  lastOutcome: null,
  lastFailure: null,
  lastSyncedAt: null,
  lastSnapshot: null,
};

const listeners = new Set<() => void>();

/**
 * When the failure the state shows happened. Only a success recorded after
 * it may clear it: a failure whose own record could not be written has no
 * durable trace, and any unrelated settings change used to read that absence
 * as "a later success cleared it" and put "Up to date" back (BUG-356).
 */
let failedAt: number | null = null;

function setState(patch: Partial<OperatorStatsSyncState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

export function readOperatorStatsSyncState(): OperatorStatsSyncState {
  return state;
}

/**
 * Adopts the durable publication record. Main writes it after every attempt
 * that got past the gates, so it is the latest truth about publishing even
 * across relaunches: a profile that stopped updating last week still says so
 * on today's first render, instead of reading as quietly up to date.
 */
export function hydrateOperatorStatsSyncState(
  publication: OperatorProfilePublicationState | undefined
): void {
  const parsed = publication?.lastSyncedAt
    ? Date.parse(publication.lastSyncedAt)
    : NaN;
  const patch: Partial<OperatorStatsSyncState> = {};
  const previousSuccess = state.lastSyncedAt ?? -Infinity;
  if (Number.isFinite(parsed) && parsed > previousSuccess) {
    patch.lastSyncedAt = parsed;
  }
  // Initial reads, change broadcasts and IPC responses can arrive in any
  // order. A stale record must not replace either a newer failure or success.
  const failure = publication?.lastFailure;
  const at = failure ? Date.parse(failure.at) : NaN;
  const latestSuccess = patch.lastSyncedAt ?? previousSuccess;
  if (failure && at > latestSuccess && at > (failedAt ?? -Infinity)) {
    failedAt = at;
    patch.lastOutcome = 'failed';
    patch.lastFailure = failure.failure;
  } else if (failedAt !== null && parsed > failedAt) {
    patch.lastOutcome = 'synced';
    patch.lastFailure = null;
    failedAt = null;
  }
  if (Object.keys(patch).length > 0) setState(patch);
}

export function subscribeOperatorStatsSync(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/* ------------------------------------------------------------------ *
 * The real executor — coalesced so overlapping triggers (launch timer,
 * interval, flip-on, Sync now) can never double-post.
 * ------------------------------------------------------------------ */

// A removal revokes the entire pending sync, including a consent read
// that may settle after the removal itself has finished.
const publicationConsent = createLatestRequest();

function defaultDeps(signal: AbortSignal): OperatorStatsSyncDeps | null {
  const distribution = resolvedDistribution();
  const endpoint = distribution.services.operatorStats;
  // Service absence is checked before the desktop bridge, settings, account
  // session, local scan, or fetch. Community is a true no-op, not signed out.
  if (!endpoint) return null;
  const localApi = window.electron?.operatorStats;
  if (!localApi) return null;
  const consent = publicationConsent.current();
  const settingsBridge = window.electron?.settings;
  const supabase = createOptionalClient(distribution);
  return {
    isAutoPublishEnabled: async () => {
      if (!settingsBridge) throw new Error('Publishing preference unavailable');
      const settings = settingsOrThrow(await settingsBridge.get());
      return consent.current && isOperatorAutoPublishEnabled(settings);
    },
    getSession: () => readSession(supabase),
    getGithubIdentity: () => readGithub(supabase),
    getPublicationState: async () => {
      if (!settingsBridge) return {};
      // Unreadable is a failed read, never "nothing published yet".
      const settings = settingsOrThrow(await settingsBridge.get());
      return settings.operatorProfile ?? {};
    },
    getHostedProfileState: async (accessToken, signal) => {
      const body = await getOperatorStatsProfile(endpoint, accessToken, {
        signal,
      });
      return {
        ok: true,
        status: 200,
        profile: body.profile,
      };
    },
    recordPublicationState: async publication => {
      if (!settingsBridge?.recordOperatorProfileState) {
        throw new Error('Operator profile state is unavailable');
      }
      const settings =
        await settingsBridge.recordOperatorProfileState(publication);
      if (!signal.aborted)
        hydrateOperatorStatsSyncState(settings.operatorProfile);
    },
    plan: request => localApi.plan(request),
    post: async (body, accessToken, signal) => {
      await publishOperatorStats(
        endpoint,
        accessToken,
        JSON.parse(body) as OperatorStatsPublishPayload,
        { signal }
      );
      return { ok: true, status: 200 };
    },
    recordSync: async event => {
      // The executor commits its own result. Settings broadcasts carry
      // other windows' updates. Never re-apply a delayed IPC reply.
      await localApi.record(event);
    },
    captureFailure: (failure, statusCode) => {
      captureAnalyticsEvent({
        name: 'hosted_call_failed',
        surface: analyticsSurface(),
        service: 'operator_stats',
        failure,
        statusCode,
      });
    },
    now: Date.now,
    timezone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

let inFlight: Promise<OperatorStatsSyncResult> | null = null;
let removing = false;

// A POST re-enables a profile. Serialize the preference check and all writes
// with removal across same-origin desktop windows. Each task has its own
// deadline. The signal bounds the wait to acquire the lock.
async function withPublicationLock<T>(
  task: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  if (!navigator.locks) return task();
  return await navigator.locks.request(
    'exawatt-operator-stats-publication',
    { signal: signal ?? AbortSignal.timeout(COMPATIBLE_SERVICE_DEADLINE_MS) },
    task
  );
}

type RemovalResult =
  | 'pause-failed'
  | 'remove-failed'
  | 'record-failed'
  | 'removed';

/** Save the pause before taking the profile down. Drain an already-sent
 * POST instead of racing it with DELETE. A failed DELETE stays paused. */
export async function removeOperatorStatsProfile(
  disable: () => Promise<void>
): Promise<RemovalResult> {
  const settings = window.electron?.settings;
  if (removing || !settings) return 'pause-failed';
  removing = true;
  publicationConsent.invalidate();
  try {
    const saved = await settings.setOperatorAutoPublish(false);
    if (saved.operatorProfile?.autoPublish !== false) return 'pause-failed';
    if (inFlight) await inFlight;
    return await withPublicationLock<RemovalResult>(async () => {
      // The operator could have switched publishing back on in Settings.
      const current = settingsOrThrow(await settings.get());
      if (current.operatorProfile?.autoPublish !== false) return 'pause-failed';
      try {
        await disable();
      } catch {
        return 'remove-failed';
      }
      setState({
        lastOutcome: 'paused',
        lastSnapshot: null,
        lastFailure: null,
      });
      try {
        const recorded = await settings.recordOperatorProfileState({
          profileEnabled: false,
        });
        if (
          recorded.operatorProfile?.autoPublish !== false ||
          recorded.operatorProfile.profileEnabled !== false
        )
          return 'record-failed';
        return 'removed';
      } catch {
        return 'record-failed';
      }
    });
  } catch {
    return 'pause-failed';
  } finally {
    removing = false;
  }
}

/**
 * Trigger a sync (or join the one already running). Safe to call from
 * anywhere; every gate lives inside.
 */
export function runOperatorStatsSync(): Promise<OperatorStatsSyncResult> {
  if (removing)
    return Promise.resolve({
      outcome: 'paused',
      snapshot: null,
      failure: null,
    });
  if (inFlight) return inFlight;
  if (typeof window === 'undefined') {
    return Promise.resolve({
      outcome: 'unavailable',
      snapshot: null,
      failure: null,
    });
  }
  const abandon = new AbortController();
  const deps = defaultDeps(abandon.signal);
  if (!deps) {
    return Promise.resolve({
      outcome: 'unavailable',
      snapshot: null,
      failure: null,
    });
  }
  setState({ phase: 'syncing' });
  // The executor's own bound: whatever a step waits on (the settings bridge,
  // the account service, the local scan), `inFlight` clears, the panel stops
  // saying "Syncing…" and Sync now works again (BUG-356). The run it lets go
  // of is aborted, so it sends and records nothing afterwards.
  let step: OperatorStatsSyncStep = 'preference';
  let timer: number | undefined;
  const deadline = new Promise<OperatorStatsSyncResult>(resolve => {
    timer = window.setTimeout(() => {
      abandon.abort(
        new DOMException('The sync deadline passed.', 'TimeoutError')
      );
      void deps
        .recordSync({
          kind: 'failed',
          at: new Date(deps.now()).toISOString(),
          failure: 'timeout',
          retryable: true,
          status: null,
          code: null,
          detail: step,
        })
        .catch(() => undefined);
      resolve({ outcome: 'failed', snapshot: null, failure: 'timeout' });
    }, OPERATOR_STATS_SYNC_DEADLINE_MS);
  });
  inFlight = withPublicationLock(
    () =>
      Promise.race([
        performOperatorStatsSync(deps, {
          signal: abandon.signal,
          at: next => {
            step = next;
          },
        }),
        deadline,
      ]),
    abandon.signal
  )
    .catch((): OperatorStatsSyncResult => {
      if (abandon.signal.aborted)
        return { outcome: 'failed', snapshot: null, failure: 'timeout' };
      // Nothing in a sync is meant to throw past its own handling, so this
      // is a defect; it still leaves its line.
      void deps
        .recordSync({
          kind: 'failed',
          at: new Date(deps.now()).toISOString(),
          failure: 'service',
          retryable: true,
          status: null,
          code: null,
          detail: step,
        })
        .catch(() => undefined);
      return { outcome: 'failed', snapshot: null, failure: 'service' };
    })
    .then(result => {
      window.clearTimeout(timer);
      if (result.outcome === 'failed') failedAt = deps.now();
      else if (result.outcome === 'synced') failedAt = null;
      setState({
        phase: 'idle',
        lastOutcome: result.outcome,
        lastFailure: result.failure,
        ...(result.outcome === 'synced'
          ? { lastSyncedAt: Date.now(), lastSnapshot: result.snapshot }
          : {}),
      });
      return result;
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

/**
 * The schedule: one delayed launch sync, then a long interval, plus a sync the
 * moment the preference flips on anywhere (leaderboard panel or Settings →
 * Privacy — both write the same preference through the same bridge). Returns
 * a stop function, or null when this surface has no local source (web).
 */
export function startOperatorStatsAutoSync(
  run: () => Promise<OperatorStatsSyncResult> = runOperatorStatsSync
): (() => void) | null {
  if (typeof window === 'undefined') return null;
  if (!resolvedDistribution().services.operatorStats) return null;
  const settingsBridge = window.electron?.settings;
  if (!window.electron?.operatorStats || !settingsBridge) return null;

  const launchTimer = window.setTimeout(
    () => void run(),
    OPERATOR_STATS_LAUNCH_SYNC_DELAY_MS
  );
  const interval = window.setInterval(
    () => void run(),
    OPERATOR_STATS_SYNC_INTERVAL_MS
  );

  let last: boolean | null = null;
  const offChanged = observeSettings(settingsBridge, read => {
    // Unreadable settings say nothing about the preference: no transition.
    if (read.status !== 'ready') return;
    const settings = read.settings;
    hydrateOperatorStatsSyncState(settings.operatorProfile);
    const next = isOperatorAutoPublishEnabled(settings);
    // Only the off→on transition triggers: enabling is the moment the
    // operator expects the profile to appear or refresh. Turning it off
    // schedules nothing — paused means paused.
    if (last === false && next) void run();
    last = next;
  });

  return () => {
    window.clearTimeout(launchTimer);
    window.clearInterval(interval);
    offChanged();
  };
}

/** Test seam: forget status and coalescing between suites. */
export function __resetOperatorStatsSyncForTests(): void {
  inFlight = null;
  failedAt = null;
  state = {
    phase: 'idle',
    lastOutcome: null,
    lastFailure: null,
    lastSyncedAt: null,
    lastSnapshot: null,
  };
  listeners.clear();
}
