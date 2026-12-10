import type {
  FeedbackDeliveryFailure,
  FeedbackDeliveryOutcome,
  FeedbackDeliveryRecord,
  FeedbackDeliveryStage,
} from '@exawatt/core';
import {
  classifyCompatibleServiceFailure,
  FEEDBACK_REQUEST_DEADLINE_MS,
  isCompatibleServiceProblemError,
  isCompatibleServiceUnansweredError,
  ProductFeedbackRequestSizeError,
  type CompatibleServiceUnansweredReason,
} from '@exawatt/core/distribution';
import { hostedFailureForStatus, type HostedFailure } from '@/lib/analytics';
import type { FeedbackFailureCause } from './attempt-store';
import {
  PRODUCT_FEEDBACK_SCHEMA_VERSION,
  type ProductFeedbackRequest,
} from './contract';

/**
 * What a feedback send that did not end `sent` means, decided once (BUG-356).
 *
 * The composer, the diagnostics record and the analytics count all read this
 * one classification, so they cannot disagree about a send: what the user is
 * told is what the log says happened.
 */

/** No signed-in account to send as. Nothing left the machine. */
export class FeedbackSignedOutError extends Error {
  constructor() {
    super('No signed-in account to send feedback as');
    this.name = 'FeedbackSignedOutError';
  }
}

/** This build has no feedback service. Nothing left the machine. */
export class FeedbackNotConfiguredError extends Error {
  constructor() {
    super('No feedback service is configured');
    this.name = 'FeedbackNotConfiguredError';
  }
}

export interface FeedbackFailure {
  failure: FeedbackDeliveryFailure;
  /** Null only when the failure did not come from the send itself. */
  stage: FeedbackDeliveryStage | null;
  reason: CompatibleServiceUnansweredReason | null;
  status: number | null;
  code: string | null;
  /** Whether sending the same attempt again can succeed. */
  retryable: boolean;
  /**
   * What this send proves about the report (decision `0045`): `not_accepted`
   * only when nothing can have been saved by it, `unconfirmed` whenever the
   * request may have reached the service.
   */
  certainty: 'unconfirmed' | 'not_accepted';
  /** What the user can act on, when the failure names something. */
  cause: FeedbackFailureCause | null;
  /** The class counted in analytics; null for a failure that is not a hosted
   *  call failing (an over-size report is the user's to fix). */
  analytics: HostedFailure | null;
  errorName: string | null;
  errorMessage: string | null;
}

function described(cause: unknown): Pick<
  FeedbackFailure,
  'errorName' | 'errorMessage'
> {
  // A problem's text is the service's `detail`, written about one report;
  // the record keeps its status and code and leaves the prose out.
  if (isCompatibleServiceProblemError(cause)) {
    return { errorName: cause.name, errorMessage: null };
  }
  // An unanswered call wraps the platform's own error; that is the one worth
  // reading ("Failed to fetch", "The service deadline passed."). It is read
  // by shape: a DOMException need not share this realm's Error.
  const origin: unknown =
    isCompatibleServiceUnansweredError(cause) && cause.cause
      ? cause.cause
      : cause;
  if (!origin || typeof origin !== 'object') {
    return { errorName: null, errorMessage: null };
  }
  const name = 'name' in origin ? origin.name : null;
  const message = 'message' in origin ? origin.message : null;
  return {
    errorName: typeof name === 'string' ? name : null,
    errorMessage: typeof message === 'string' ? message : null,
  };
}

/** `online` is `navigator.onLine`: false is reliable, true is not. */
export function classifyFeedbackFailure(
  cause: unknown,
  online: boolean | null
): FeedbackFailure {
  const text = described(cause);
  const beforeSending = (
    failure: FeedbackDeliveryFailure,
    retryable: boolean,
    actionable: FeedbackFailureCause | null,
    analytics: HostedFailure | null
  ): FeedbackFailure => ({
    failure,
    stage: 'preparing',
    reason: null,
    status: null,
    code: null,
    retryable,
    certainty: 'not_accepted',
    cause: actionable,
    analytics,
    ...text,
  });
  if (cause instanceof ProductFeedbackRequestSizeError) {
    return beforeSending('too-large', false, null, null);
  }
  if (cause instanceof FeedbackSignedOutError) {
    return beforeSending('signed-out', true, 'signed-out', 'unauthorized');
  }
  if (cause instanceof FeedbackNotConfiguredError) {
    return beforeSending('not-configured', false, null, 'unknown');
  }

  const call = classifyCompatibleServiceFailure(cause);
  const base = {
    failure: call.class,
    stage: call.stage,
    reason: call.reason,
    status: call.status,
    code: call.code,
    retryable: call.retryable,
    ...text,
  };
  const unreachable: FeedbackFailureCause =
    online === false ? 'offline' : 'unreachable';
  switch (call.class) {
    case 'problem': {
      const status = call.status ?? 0;
      // A refusal below 500 other than a request timeout is the service
      // declining this report: nothing was saved by this send.
      const refused = status < 500 && status !== 408;
      return {
        ...base,
        certainty: refused ? 'not_accepted' : 'unconfirmed',
        cause:
          status === 401 || status === 403
            ? 'signed-out'
            : refused && status !== 429
              ? null
              : 'service',
        analytics: hostedFailureForStatus(status),
      };
    }
    case 'protocol':
      return {
        ...base,
        certainty: 'unconfirmed',
        cause: (call.status ?? 0) >= 500 ? 'service' : null,
        analytics: 'invalid_response',
      };
    case 'timeout':
      return {
        ...base,
        certainty: 'unconfirmed',
        cause: 'no-answer',
        analytics: 'timeout',
      };
    case 'transport':
      return {
        ...base,
        certainty: 'unconfirmed',
        cause: unreachable,
        analytics: 'network',
      };
    case 'response-lost':
      return {
        ...base,
        certainty: 'unconfirmed',
        cause: call.reason === 'transport' ? unreachable : 'no-answer',
        analytics: call.reason === 'transport' ? 'network' : 'timeout',
      };
    case 'aborted':
      return {
        ...base,
        certainty: 'unconfirmed',
        cause: null,
        analytics: 'timeout',
      };
    case 'unknown':
      return {
        ...base,
        certainty: 'unconfirmed',
        cause: null,
        analytics: 'unknown',
      };
  }
}

function requestBytes(request: ProductFeedbackRequest): number | null {
  try {
    return new TextEncoder().encode(
      JSON.stringify({
        schemaVersion: PRODUCT_FEEDBACK_SCHEMA_VERSION,
        ...request,
      })
    ).byteLength;
  } catch {
    return null;
  }
}

/**
 * The record of one send. It is built from the request's shape and the
 * send's outcome, and takes nothing from the report's content: sizes and
 * booleans about the message, image and details, never the things
 * themselves.
 */
export function feedbackDeliveryRecord(input: {
  outcome: FeedbackDeliveryOutcome;
  request: ProductFeedbackRequest;
  /** Sends of this attempt so far, this one included. */
  sends: number;
  /** Null when no request was made (finishing without the image). */
  durationMs: number | null;
  failure?: FeedbackFailure | null;
  /** The certainty the attempt holds after this send, which an earlier
   *  unconfirmed send can keep above what this one proves. */
  certainty?: 'unconfirmed' | 'not_accepted' | null;
  duplicate?: boolean | null;
}): FeedbackDeliveryRecord {
  const { request, failure = null } = input;
  return {
    outcome: input.outcome,
    attemptId: request.idempotencyKey,
    kind: request.kind,
    send: input.sends,
    retry: input.sends > 1,
    durationMs: input.durationMs,
    deadlineMs: FEEDBACK_REQUEST_DEADLINE_MS,
    online: typeof navigator === 'undefined' ? null : navigator.onLine,
    hasImage: !!request.attachment,
    hasDetails: request.context?.diagnostics !== undefined,
    requestBytes: requestBytes(request),
    stage: failure?.stage ?? null,
    failure: failure?.failure ?? null,
    reason: failure?.reason ?? null,
    status: failure?.status ?? null,
    code: failure?.code ?? null,
    retryable: failure?.retryable ?? null,
    certainty: input.certainty ?? failure?.certainty ?? null,
    duplicate: input.duplicate ?? null,
    errorName: failure?.errorName ?? null,
    errorMessage: failure?.errorMessage ?? null,
  };
}

/**
 * Hands a send's record to main's diagnostics log. A web build has no main
 * process and so no log; there the analytics count is the only trace. The
 * record never decides the send's outcome, so a bridge that cannot take it
 * changes nothing the user sees (main writes its own line when it refuses
 * one).
 */
export function reportFeedbackDelivery(record: FeedbackDeliveryRecord): void {
  const send = window.electron?.feedback?.recordDelivery;
  if (!send) return;
  void Promise.resolve()
    .then(() => send(record))
    .catch(() => undefined);
}
