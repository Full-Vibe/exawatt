import {
  COMPATIBLE_SERVICE_FAILURE_CLASSES,
  type CompatibleServiceUnansweredReason,
} from '../distribution/service-protocol';

/**
 * What the renderer tells main about a feedback send, so the send's story is
 * in `logs/main.jsonl` (BUG-356). The renderer posts straight to the hosted
 * route, so without this record main never sees a report that did not
 * arrive: the operator's own bug report failed with nothing anywhere saying
 * why.
 *
 * One record per send that did not simply end `sent`: a failure, text saved
 * without its image, a retry that got through, and the operator finishing
 * without the image. It carries how the send ended, never what was sent: no
 * message, no image, no token, no endpoint and no query.
 */

export const FEEDBACK_DELIVERY_OUTCOMES = [
  /** The send ended in an error; `failure` and `stage` say which. */
  'failed',
  /** The report was saved and its image was not confirmed. */
  'partial',
  /** A retry of an attempt that had failed or was partial was confirmed. */
  'sent-after-retry',
  /** The operator accepted the saved report without its image. */
  'sent-without-image',
] as const;

export type FeedbackDeliveryOutcome =
  (typeof FEEDBACK_DELIVERY_OUTCOMES)[number];

/** Where a send was when it stopped: before any request existed, before
 *  response headers, or after them. */
const FEEDBACK_DELIVERY_STAGES = ['preparing', 'sending', 'reading'] as const;

export type FeedbackDeliveryStage = (typeof FEEDBACK_DELIVERY_STAGES)[number];

/** The hosted-call classes, plus what stops a send before it is a call. */
const FEEDBACK_DELIVERY_FAILURES = [
  ...COMPATIBLE_SERVICE_FAILURE_CLASSES,
  'signed-out',
  'not-configured',
  'too-large',
] as const;

export type FeedbackDeliveryFailure =
  (typeof FEEDBACK_DELIVERY_FAILURES)[number];

const KINDS = ['general', 'bug', 'idea', 'context_label'] as const;
const REASONS = [
  'timeout',
  'aborted',
  'transport',
] as const satisfies readonly CompatibleServiceUnansweredReason[];
const CERTAINTIES = ['unconfirmed', 'not_accepted'] as const;

export interface FeedbackDeliveryRecord {
  outcome: FeedbackDeliveryOutcome;
  /** The attempt's id, which is also its idempotency key: the one value that
   *  joins this line to the hosted row, if there is one. */
  attemptId: string | null;
  kind: (typeof KINDS)[number] | null;
  /** How many times this attempt has been sent, this send included. */
  send: number | null;
  /** Whether this send reused an earlier attempt and its key. */
  retry: boolean;
  /** How long this send took, to its answer or to its failure. */
  durationMs: number | null;
  /** The client deadline the send ran under. */
  deadlineMs: number | null;
  /** `navigator.onLine` when the send ended. False is reliable; true is not. */
  online: boolean | null;
  hasImage: boolean;
  hasDetails: boolean;
  /** Size of the request body, which decides how long an upload takes. */
  requestBytes: number | null;
  stage: FeedbackDeliveryStage | null;
  failure: FeedbackDeliveryFailure | null;
  /** For an unanswered call: what ended it. */
  reason: CompatibleServiceUnansweredReason | null;
  /** The HTTP status, whenever response headers arrived. */
  status: number | null;
  /** The service's problem code, or the protocol error's. */
  code: string | null;
  retryable: boolean | null;
  /** Whether an earlier write may exist (decision `0045`). */
  certainty: (typeof CERTAINTIES)[number] | null;
  /** The receipt's own word on whether this key was already saved. */
  duplicate: boolean | null;
  /** Fixed diagnostics derived from the classification at both ends. */
  errorName: string | null;
  errorMessage: string | null;
}

// Neither a platform exception nor a service response is safe diagnostic
// text. Reconstruct these fields in main, even for an older renderer.
const DESCRIPTIONS: Record<FeedbackDeliveryFailure, [string, string | null]> = {
  timeout: ['TimeoutError', 'The service deadline passed.'],
  aborted: ['AbortError', 'The request was cancelled.'],
  transport: ['TransportError', 'The connection failed.'],
  'response-lost': ['ResponseLostError', 'The response body was lost.'],
  protocol: ['CompatibleServiceProtocolError', 'Invalid service response.'],
  problem: ['CompatibleServiceProblemError', null],
  'signed-out': ['FeedbackSignedOutError', 'Sign-in required.'],
  'not-configured': ['FeedbackNotConfiguredError', 'No feedback service.'],
  'too-large': ['ProductFeedbackRequestSizeError', 'Report too large.'],
  unknown: ['UnknownError', null],
};

export function describeFeedbackFailure(
  failure: FeedbackDeliveryFailure | null
) {
  const [errorName, errorMessage] = failure
    ? DESCRIPTIONS[failure]
    : [null, null];
  return { errorName, errorMessage };
}

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CODE = /^[a-z][a-z0-9_]{0,63}$/;

function member<T extends string>(
  values: readonly T[],
  value: unknown
): T | null {
  return values.includes(value as T) ? (value as T) : null;
}

function bounded(value: unknown, minimum: number, maximum: number) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(maximum, Math.max(minimum, Math.round(value)))
    : null;
}

function flag(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/**
 * Validates a record crossing the renderer→main boundary. Only an outcome
 * main does not know is refused. Every other field is normalized instead: an
 * untrusted message is discarded and a value of the wrong shape becomes null,
 * because a record with one field missing still says the send failed, and a
 * refused record says nothing (the defect BUG-356 found in the operator-stats
 * recorder).
 */
export function parseFeedbackDeliveryRecord(
  value: unknown
): FeedbackDeliveryRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const outcome = member(FEEDBACK_DELIVERY_OUTCOMES, raw.outcome);
  if (!outcome) return null;
  const failure = member(FEEDBACK_DELIVERY_FAILURES, raw.failure);
  const status = bounded(raw.status, 0, 999);
  return {
    outcome,
    attemptId:
      typeof raw.attemptId === 'string' && UUID.test(raw.attemptId)
        ? raw.attemptId
        : null,
    kind: member(KINDS, raw.kind),
    send: bounded(raw.send, 1, 10_000),
    retry: raw.retry === true,
    durationMs: bounded(raw.durationMs, 0, 86_400_000),
    deadlineMs: bounded(raw.deadlineMs, 0, 86_400_000),
    online: flag(raw.online),
    hasImage: raw.hasImage === true,
    hasDetails: raw.hasDetails === true,
    requestBytes: bounded(raw.requestBytes, 0, Number.MAX_SAFE_INTEGER),
    stage: member(FEEDBACK_DELIVERY_STAGES, raw.stage),
    failure,
    reason: member(REASONS, raw.reason),
    status: status !== null && status >= 100 && status <= 599 ? status : null,
    code: typeof raw.code === 'string' && CODE.test(raw.code) ? raw.code : null,
    retryable: flag(raw.retryable),
    certainty: member(CERTAINTIES, raw.certainty),
    duplicate: flag(raw.duplicate),
    ...describeFeedbackFailure(failure),
  };
}
