import {
  parseFeedbackDeliveryRecord,
  type FeedbackDeliveryOutcome,
} from '@exawatt/core';
import type { DiagnosticRecorder } from './diagnostics-log';

/** The diagnostics event each reported outcome is written under. */
const FEEDBACK_DELIVERY_EVENTS: Record<FeedbackDeliveryOutcome, string> = {
  failed: 'feedback.send-failed',
  partial: 'feedback.send-partial',
  'sent-after-retry': 'feedback.sent-after-retry',
  'sent-without-image': 'feedback.sent-without-image',
};

/**
 * Writes one renderer-reported feedback send to the diagnostics log: the line
 * a "my report did not send" investigation starts from (BUG-356). The
 * renderer posts to the hosted route itself, so this record is the only way
 * main's log learns that a send failed, at which stage, and why.
 *
 * The parser discards what it does not accept; only an outcome it does
 * not know is refused, and that refusal is itself written down, so no report
 * of a failed send can vanish at this boundary.
 */
export function recordFeedbackDelivery(
  raw: unknown,
  record: DiagnosticRecorder
): void {
  const delivery = parseFeedbackDeliveryRecord(raw);
  if (!delivery) {
    record('feedback.record-invalid', {
      // Even a field name may contain the report. Only check known keys.
      fields:
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? ['outcome', 'stage', 'failure', 'status'].filter(key =>
              Object.prototype.hasOwnProperty.call(raw, key)
            )
          : typeof raw,
    });
    throw new Error('Invalid feedback delivery record');
  }
  const { outcome, ...fields } = delivery;
  record(FEEDBACK_DELIVERY_EVENTS[outcome], fields);
}
