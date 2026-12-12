import { isCalendarDate } from './calendar';
import type { OperatorStatsCoverage } from './types';

/**
 * Why a sync stopped, by the layer that stopped it. One vocabulary for the
 * renderer that performs the sync, the Electron settings store that
 * remembers the last one, the diagnostics log, and the owner's status line.
 */
const OPERATOR_STATS_SYNC_FAILURES = [
  /** The local Consumption view could not be read. */
  'local-scan',
  /** Publication state could not be read or written locally. */
  'local-state',
  /** The planner produced something the contract refuses: a defect, loud. */
  'local-contract',
  /** The account service did not say who is signed in or what is linked. A
   *  failed lookup is a failed sync, never "signed out" or "not linked". */
  'account',
  /** The sync did not finish inside its own deadline. */
  'timeout',
  'network',
  'unauthorized',
  'identity',
  /** The service refused the request as invalid. Retrying cannot help. */
  'rejected',
  'service',
] as const;

export type OperatorStatsSyncFailure =
  (typeof OPERATOR_STATS_SYNC_FAILURES)[number];

/** Failures that repeat identically until the software changes. A status
 *  line must say publishing stopped, never that it will retry (BUG-164). */
export function isTerminalSyncFailure(
  failure: OperatorStatsSyncFailure | null
): boolean {
  return failure === 'rejected' || failure === 'local-contract';
}

/** The durable record of the last failed sync; cleared by the next success. */
export interface OperatorStatsSyncFailureRecord {
  at: string;
  failure: OperatorStatsSyncFailure;
  /** Whether trying again unchanged can succeed. */
  retryable: boolean;
  /** The service's problem code, when the service answered. */
  code: string | null;
}

/** What one sync step tells the local publication record. */
export type OperatorStatsSyncEvent =
  | {
      kind: 'published';
      at: string;
      coverage: OperatorStatsCoverage;
      /** Present on the plan's last publication: the hosted history now
       *  reflects this derivation from consent onward. */
      derivation?: number;
    }
  | ({
      kind: 'failed';
      status: number | null;
      /** Classified diagnostic, never stored in settings or rendered. */
      detail: OperatorStatsSyncDetail | null;
    } & OperatorStatsSyncFailureRecord);

/** Diagnostics carry only the failing step or a classified hosted outcome.
 * Discard arbitrary prose at the IPC boundary without losing the failure. */
const SYNC_DETAILS = [
  'preference',
  'session',
  'identity',
  'publication-state',
  'hosted-profile',
  'plan',
  'publish',
  'record',
  'session timeout',
  'identity timeout',
  'timeout sending',
  'timeout reading',
  'aborted sending',
  'aborted reading',
  'transport sending',
  'transport reading',
  'protocol reading',
  'problem reading',
] as const;

export type OperatorStatsSyncDetail = (typeof SYNC_DETAILS)[number];

/** Supabase uses status 0 for a network failure with no HTTP response. */
export function operatorStatsHttpStatus(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
    ? value
    : null;
}

const CODE = /^[a-z0-9_]{1,64}$/;

function instant(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function parseOperatorStatsSyncFailureRecord(
  value: unknown
): OperatorStatsSyncFailureRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const at = instant(raw.at);
  if (
    !at ||
    !OPERATOR_STATS_SYNC_FAILURES.includes(
      raw.failure as OperatorStatsSyncFailure
    ) ||
    typeof raw.retryable !== 'boolean' ||
    !(
      raw.code === null ||
      (typeof raw.code === 'string' && CODE.test(raw.code))
    )
  ) {
    return null;
  }
  return {
    at,
    failure: raw.failure as OperatorStatsSyncFailure,
    retryable: raw.retryable,
    code: raw.code,
  };
}

/** Validates an event crossing the renderer→main boundary. */
export function parseOperatorStatsSyncEvent(
  value: unknown
): OperatorStatsSyncEvent | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (raw.kind === 'published') {
    const at = instant(raw.at);
    const coverage = raw.coverage as Record<string, unknown> | null;
    if (
      !at ||
      !coverage ||
      typeof coverage !== 'object' ||
      !isCalendarDate(coverage.from) ||
      !isCalendarDate(coverage.through) ||
      coverage.from > coverage.through ||
      (raw.derivation !== undefined &&
        !(Number.isInteger(raw.derivation) && Number(raw.derivation) > 0))
    ) {
      return null;
    }
    return {
      kind: 'published',
      at,
      coverage: { from: coverage.from, through: coverage.through },
      ...(raw.derivation === undefined
        ? {}
        : { derivation: Number(raw.derivation) }),
    };
  }
  if (raw.kind === 'failed') {
    const record = parseOperatorStatsSyncFailureRecord(raw);
    if (!record) return null;
    const detail = raw.detail as OperatorStatsSyncDetail;
    return {
      kind: 'failed',
      ...record,
      status: operatorStatsHttpStatus(raw.status),
      detail: SYNC_DETAILS.includes(detail) ? detail : null,
    };
  }
  return null;
}
