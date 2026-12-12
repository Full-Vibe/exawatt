/**
 * ENG-008 E5 — the live local-consumption IPC contract.
 *
 * The one shape Electron main hands the renderer when Consumption goes live.
 * Main owns the incremental watermarked scanner (the corpus is 2.66 GB — a
 * cold scan costs 19.3 s and can never run inline, see
 * `docs/engineering/projects/consumption-spine.md` §5); the renderer owns the
 * view-model. This file is the seam both sides import, so it carries types and
 * pure constructors only — no Electron, no Node, no React.
 *
 * Channels (registered in `electron/main/consumption-ipc.ts`, exposed by the
 * preload as `window.electron.consumption`):
 *
 * - `consumption:snapshot`   invoke(request?) -> `LiveConsumptionSnapshot`.
 *   The first call this launch starts the BACKGROUND first scan; the call
 *   itself returns immediately with whatever is known (persisted state, or an
 *   empty snapshot whose `scanState` says a first scan is running). It never
 *   blocks on scanning.
 * - `consumption:updated`    push `ConsumptionUpdatedEvent` — deliberately
 *   tiny (revision + scan state, never samples). The renderer pulls a fresh
 *   snapshot when it cares about the new revision.
 * - `consumption:rescan`     invoke() -> void. Request an incremental pass
 *   now (debounced; a no-op while a pass is already running).
 * - `consumption:cancel-scan` invoke() -> void. Cancel the in-flight pass.
 *   Work already done is kept: samples stay, completed files keep their
 *   watermarks, and `scanState.cancelled` reads true until the next pass.
 *
 * Honesty rules the snapshot inherits from the spine:
 *
 * - Claude Code reports NO plan window anywhere on disk (definitive, §4).
 *   The LOCAL parse therefore never emits a `claude-code` window, and
 *   `SOURCE_CAPABILITIES` still states that capability truthfully. Claude
 *   windows that DO appear here arrived through ENG-038's separate
 *   account source class (`origin: 'provider-account'`, read through the
 *   operator's own `claude`) — never from a local file, and never fabricated.
 *   When that read is off or failing, the entries are simply absent again.
 * - Degenerate windows (`windowMinutes <= 0`) are discarded before the
 *   snapshot, but counted in `discardedDegenerateWindows` — dropped from use,
 *   never dropped in silence.
 * - `planWindows` is keyed by `limitId` (plan identity is not global — two
 *   limitIds appear on one real machine), holds the LATEST observation per
 *   window bucket, and carries `observedAt` so the renderer's existing
 *   `windowFreshness` rule (live / stale / expired) keeps working unchanged.
 * - Until `scanState.firstScanComplete` is true the samples are a PARTIAL
 *   corpus and every surface must say so rather than presenting a low total
 *   as truth.
 */
import type { ConsumptionIncompleteSource } from './ports';
import type { ConsumptionSourceId, PlanAccountSourceId } from './types';
import type {
  ConsumptionDiagnostics,
  ConsumptionSample,
  PlanWindow,
} from './types';
import { emptyDiagnostics } from './types';

/**
 * ENG-038 — one provider's plan-account read, as carried on the snapshot.
 *
 * This is the OTHER source class beside the local parse: a read-only ask of
 * the vendor's own account state, made through the operator's own harness
 * binary and sign-in (Claude: `claude -p "/usage"`; Codex: its app-server;
 * Google: `agy -p "/usage"`), so Exawatt holds no credential. Its windows enter
 * `LiveConsumptionSnapshot.planWindows` with `origin: 'provider-account'`
 * and flow through the same freshness rules; this record carries the
 * account-level facts that are not windows.
 *
 * Honesty rules:
 * - `unavailable` (the read failed, or its answer was not understood) never
 *   presents as zero or as a fresh figure: any windows still on the snapshot
 *   keep their true (old) `observedAt` for the freshness rule to judge, and
 *   `failure` names why when the source knows.
 * - `disabled` means the operator switched the read off: nothing is fetched
 *   and no windows from this account ride the snapshot at all.
 * - `spend` is the vendor's usage-credit figure (the spend-class dimension,
 *   captured for the model; deliberately no UI in ENG-038 slice 1).
 */
export type ProviderPlanAccountStatus = 'ok' | 'unavailable' | 'disabled';

/**
 * Why the last account read produced nothing (ENG-038 slice 3). Each is its
 * own fact, so the surface can say which one instead of one blanket failure:
 *
 * - `presence-unreadable` the local harness directory could not be checked.
 * - `not-installed`  the harness binary was not found.
 * - `no-plan`        the harness ran but reported no plan limits: it is
 *                    signed out, or signed in with an API key rather than a
 *                    subscription.
 * - `timed-out`      the harness did not answer in time.
 * - `exited`         the harness stopped with an error.
 * - `unrecognized`   the harness answered in a format Exawatt does not know.
 *                    Never read as zero.
 */
export type PlanAccountFailureCause =
  | 'presence-unreadable'
  | 'not-installed'
  | 'no-plan'
  | 'timed-out'
  | 'exited'
  | 'unrecognized';

/** Vendor-reported usage-credit spend, in minor currency units. */
export interface ProviderPlanSpend {
  /** e.g. 20160 with exponent 2 = $201.60. */
  usedMinor: number;
  /** null when the vendor reports no limit. */
  limitMinor: number | null;
  currency: string;
  exponent: number;
  /** Vendor's own 0-100 figure when reported. */
  percent: number | null;
  /** Whether extra usage / credits are currently enabled on the account. */
  enabled: boolean;
}

/**
 * One banked reset the vendor granted the account (ENG-038 slice 2): spending
 * it restores the plan's limits early. Codex reports these as "Full reset"
 * credits with an expiry; one that expires unused is allowance thrown away,
 * which is why the expiry is carried and not only the count.
 */
export interface PlanResetCredit {
  /** The vendor's opaque id, used to spend exactly this credit; null when
   *  the source did not report one. Never displayed. */
  id?: string | null;
  /** The vendor's own display title, e.g. `Full reset`. null when unlabelled. */
  title: string | null;
  /** ISO 8601 expiry; null when the credit never expires. */
  expiresAt: string | null;
  /** ISO 8601 grant instant; null when not reported. */
  grantedAt: string | null;
}

export interface PlanResets {
  /** Available resets as the vendor counts them. May exceed `credits.length`
   *  because the vendor may cap its detail list. */
  available: number;
  /** Detail rows, soonest expiry first. null when only the count is known. */
  credits: PlanResetCredit[] | null;
}

/** A prepaid credit balance the vendor draws on past the plan's limits. */
export interface PlanCreditBalance {
  /** The vendor's own balance figure; null when it reports none. */
  balance: number | null;
  unlimited: boolean;
}

export interface ProviderPlanAccountState {
  /** The account: a ledgered source, or a vendor account read without a
   *  local ledger (ENG-038 slice 4, `PlanAccountSourceId`). */
  source: PlanAccountSourceId;
  status: ProviderPlanAccountStatus;
  /** Why the latest read failed. Absent while reads succeed and when the
   *  source cannot say. Never persisted: the next read decides it afresh. */
  failure?: PlanAccountFailureCause;
  /** ISO 8601 instant of the last SUCCESSFUL fetch; null before one. */
  observedAt: string | null;
  /** The account's own plan identity, e.g. `max`. */
  planType: string | null;
  spend: ProviderPlanSpend | null;
  /**
   * The vendor's own tier id within the plan, e.g. Claude's
   * `default_claude_max_20x`. Absent or null when not reported.
   */
  rateLimitTier?: string | null;
  /**
   * Banked resets. ABSENT means this source cannot report them at all, which
   * is a different fact from `{ available: 0 }`: never render absence as none.
   */
  resets?: PlanResets;
  /** Prepaid credit balance. Absent when the source cannot report one. */
  credits?: PlanCreditBalance;
  /** The account can spend a banked reset through Exawatt (Codex). */
  canUseReset?: boolean;
}

/**
 * What spending a banked reset did (ENG-008 E17), in the vendor's own terms:
 * `reset` restored the eligible windows; `nothing-to-reset` means no window
 * was eligible and no credit was spent; `no-credit` means none was left;
 * `failed` means the request did not complete and nothing is known spent.
 */
export type PlanResetOutcome = 'reset' | 'nothing-to-reset' | 'no-credit' | 'failed';

export const LIVE_CONSUMPTION_SNAPSHOT_VERSION = 1 as const;

/**
 * What the scanner is doing right now.
 *
 * - `idle`         — no pass running. Before the first snapshot request the
 *                    scanner has not started at all.
 * - `first-scan`   — the explicitly backgrounded, cancellable full corpus
 *                    read. Only ever runs when no usable persisted state
 *                    exists; progress is meaningful and worth rendering.
 * - `incremental`  — a cheap watermarked pass over changed files only.
 */
export type ConsumptionScanPhase = 'idle' | 'first-scan' | 'incremental';

export interface ConsumptionScanProgress {
  /** Files inspected so far in this pass. */
  filesSeen: number;
  /** Files this pass intends to inspect. */
  filesTotal: number;
  /** Bytes actually read so far in this pass. */
  bytesRead: number;
}

export interface ConsumptionScanState {
  phase: ConsumptionScanPhase;
  /** Present only while a pass is running; null when `phase` is `idle`. */
  progress: ConsumptionScanProgress | null;
  /** ISO 8601 instant the last COMPLETED pass finished. null before one has. */
  lastScanAt: string | null;
  /** Total on-disk bytes of the corpus at the last completed pass. */
  corpusBytes: number | null;
  /**
   * A full scan has completed at least once — this launch or a previous one
   * whose state persisted. Until true, `samples` is a partial corpus.
   */
  firstScanComplete: boolean;
  /**
   * Monotonic within a launch; bumps whenever snapshot contents change.
   * `consumption:updated` carries it so the renderer can skip stale pulls.
   */
  revision: number;
  /** The most recent pass was cancelled before it finished. */
  cancelled: boolean;
}

/**
 * One durable-Session ↔ provider-conversation link, from the main-owned
 * identity index (`SessionIdentityStore`). This is the E2 attribution join:
 * samples carry `providerSessionId`/`cwd`/`gitBranch`, and this record is how
 * the renderer rolls a provider conversation up into the Exawatt Session that
 * launched it — main exposes the index, the renderer never re-derives it.
 * A provider session with no link here is honestly outside the fleet record.
 */
export interface LiveSessionIdentityLink {
  source: ConsumptionSourceId;
  providerSessionId: string;
  durableSessionId: string;
  /** Launch directory the identity was recorded under. */
  cwd: string;
}

/**
 * One point of a plan window's observed history, downsampled and bounded by
 * main. `PlanWindow` is the latest state; this series is how pace becomes
 * observable (%/h needs two observations spaced in time). Bucket identity is
 * `planWindowKey()` from `./plan-window-history` — never `limitId` alone,
 * because one limitId carries both a primary and a secondary window.
 */
export interface PlanWindowObservation {
  source: PlanAccountSourceId;
  limitId: string | null;
  scope: 'primary' | 'secondary';
  windowMinutes: number;
  usedPercent: number;
  /** ms epoch of the harness's own observation instant. */
  observedAtMs: number;
}

export interface LiveConsumptionSnapshot {
  version: typeof LIVE_CONSUMPTION_SNAPSHOT_VERSION;
  /** ms epoch instant main assembled this snapshot. */
  generatedAtMs: number;
  scanState: ConsumptionScanState;
  /**
   * Corpus-globally merged samples (E0's idempotency-key rule — parent and
   * subagent records never double-count), sorted ascending by `at`. Bounded
   * by `LiveConsumptionSnapshotRequest.sinceMs` when the caller sets it.
   */
  samples: ConsumptionSample[];
  /**
   * Capacity truth (E1): the latest observation per plan-window bucket,
   * keyed by `limitId` — never by source. Degenerate records are already
   * discarded; freshness stays the renderer's judgment via `observedAt`.
   * Contains no entry at all for a source that reports nothing (Claude Code).
   */
  planWindows: PlanWindow[];
  /** `windowMinutes <= 0` records discarded from `planWindows`. */
  discardedDegenerateWindows: number;
  /** Bounded observed history per window, ascending by `observedAtMs`. */
  windowObservations: PlanWindowObservation[];
  /**
   * Observed consumption rate in percent per hour, derived by main from
   * `windowObservations` within the current reset cycle. Keyed by
   * `planWindowKey()` (`./plan-window-history`) — limitId + scope +
   * windowMinutes, since one limitId carries two windows. A bucket ABSENT
   * from this record has no derivable rate yet (a single observation cannot
   * state a pace) — absent, never zero; a genuinely flat window reports `0`.
   */
  windowRates: Record<string, number>;
  /**
   * ENG-038 — per-provider plan-account reads (the credentialed source
   * class). Their windows already ride `planWindows` with
   * `origin: 'provider-account'`; this carries the account-level state.
   * Absent on snapshots produced before the field existed and when no
   * account source is configured — absent, never an empty claim.
   */
  providerPlanAccounts?: ProviderPlanAccountState[];
  /** The durable-Session identity index. See `LiveSessionIdentityLink`. */
  sessionIdentities: LiveSessionIdentityLink[];
  /** Accumulated scan diagnostics — everything unused is counted, not lost. */
  diagnostics: ConsumptionDiagnostics;
  /** Sources whose corpus directory held zero files (harness not installed). */
  emptySources: ConsumptionSourceId[];
  /**
   * Sources whose corpus directory could not be listed in full on the latest
   * pass: a folder or file that exists and could not be read, or more files
   * than the scan lists. Their numbers are what could be read, not the
   * whole; such a source is never in `emptySources` on that account.
   */
  incompleteSources: ConsumptionIncompleteSource[];
}

export interface LiveConsumptionSnapshotRequest {
  /**
   * Only samples with `at >= sinceMs` are returned. The full corpus is ~96k
   * samples; a surface that renders a window should ask for that window
   * rather than shipping the whole history over IPC on every pull.
   * `planWindows`, identities, diagnostics, and scan state are unaffected.
   */
  sinceMs?: number;
}

/** Payload of every `consumption:updated` push. Small on purpose. */
export interface ConsumptionUpdatedEvent {
  revision: number;
  scanState: ConsumptionScanState;
}

export function idleScanState(): ConsumptionScanState {
  return {
    phase: 'idle',
    progress: null,
    lastScanAt: null,
    corpusBytes: null,
    firstScanComplete: false,
    revision: 0,
    cancelled: false,
  };
}

export function emptyLiveConsumptionSnapshot(
  generatedAtMs: number
): LiveConsumptionSnapshot {
  return {
    version: LIVE_CONSUMPTION_SNAPSHOT_VERSION,
    generatedAtMs,
    scanState: idleScanState(),
    samples: [],
    planWindows: [],
    discardedDegenerateWindows: 0,
    windowObservations: [],
    windowRates: {},
    sessionIdentities: [],
    diagnostics: emptyDiagnostics(),
    emptySources: [],
    incompleteSources: [],
  };
}
