import { describe, expect, it, vi } from 'vitest';
import {
  FEEDBACK_DELIVERY_ERROR_MESSAGE_MAX,
  FEEDBACK_DELIVERY_OUTCOMES,
  type FeedbackDeliveryRecord,
} from '@exawatt/core';
import { recordFeedbackDelivery } from './feedback-ipc';

/**
 * BUG-356: the renderer posts feedback straight to the hosted route, so this
 * handler is the only way a failed send reaches `logs/main.jsonl`. The
 * contract under test: a reported send always leaves a line, and the line
 * never carries what the report said.
 */

const ATTEMPT = '223e4567-e89b-42d3-a456-426614174000';

function delivery(
  overrides: Partial<FeedbackDeliveryRecord> = {}
): FeedbackDeliveryRecord {
  return {
    outcome: 'failed',
    attemptId: ATTEMPT,
    kind: 'bug',
    send: 1,
    retry: false,
    durationMs: 30_004,
    deadlineMs: 30_000,
    online: true,
    hasImage: true,
    hasDetails: true,
    requestBytes: 412_000,
    stage: 'sending',
    failure: 'timeout',
    reason: 'timeout',
    status: null,
    code: null,
    retryable: true,
    certainty: 'unconfirmed',
    duplicate: null,
    errorName: 'TimeoutError',
    errorMessage: 'The service deadline passed.',
    ...overrides,
  };
}

describe('recordFeedbackDelivery', () => {
  it('writes a failed send with its stage, cause, timing and attempt', () => {
    const record = vi.fn();
    const reported = delivery();
    recordFeedbackDelivery(reported, record);
    const { outcome: _outcome, ...fields } = reported;
    expect(record).toHaveBeenCalledExactlyOnceWith(
      'feedback.send-failed',
      fields
    );
  });

  it('gives every outcome its own event, so an attempt reads as one story', () => {
    const record = vi.fn();
    for (const outcome of FEEDBACK_DELIVERY_OUTCOMES) {
      recordFeedbackDelivery(delivery({ outcome }), record);
    }
    const events = record.mock.calls.map(([event]) => event);
    expect(new Set(events).size).toBe(FEEDBACK_DELIVERY_OUTCOMES.length);
    for (const event of events) expect(event).toMatch(/^feedback\./);
  });

  it('keeps the HTTP status and problem code of a refusal', () => {
    const record = vi.fn();
    recordFeedbackDelivery(
      delivery({
        stage: 'reading',
        failure: 'problem',
        reason: null,
        status: 503,
        code: 'authentication_unavailable',
      }),
      record
    );
    expect(record.mock.calls[0][1]).toMatchObject({
      stage: 'reading',
      failure: 'problem',
      status: 503,
      code: 'authentication_unavailable',
    });
  });

  it('clips and nulls what it does not accept rather than dropping the record', () => {
    const record = vi.fn();
    recordFeedbackDelivery(
      {
        ...delivery(),
        attemptId: 'not-a-uuid',
        stage: 'elsewhere',
        status: 9_000,
        code: 'Has Spaces',
        errorMessage: 'm'.repeat(FEEDBACK_DELIVERY_ERROR_MESSAGE_MAX * 3),
      },
      record
    );
    expect(record).toHaveBeenCalledOnce();
    expect(record.mock.calls[0][1]).toMatchObject({
      attemptId: null,
      stage: null,
      status: null,
      code: null,
      failure: 'timeout',
      errorMessage: 'm'.repeat(FEEDBACK_DELIVERY_ERROR_MESSAGE_MAX),
    });
  });

  it('never writes a field the record does not declare', () => {
    const record = vi.fn();
    recordFeedbackDelivery(
      {
        ...delivery(),
        message: 'What the operator typed',
        attachment: 'data:image/png;base64,AAAA',
        accessToken: 'header.payload.signature',
        url: 'https://feedback.example.test/v1/intake?key=secret',
      },
      record
    );
    const written = JSON.stringify(record.mock.calls[0][1]);
    expect(Object.keys(record.mock.calls[0][1]).sort()).toEqual(
      Object.keys(delivery())
        .filter(key => key !== 'outcome')
        .sort()
    );
    for (const secret of [
      'What the operator typed',
      'data:image',
      'header.payload.signature',
      'feedback.example.test',
    ]) {
      expect(written).not.toContain(secret);
    }
  });

  it('refuses an outcome it does not know, and writes that it did', () => {
    const record = vi.fn();
    expect(() =>
      recordFeedbackDelivery({ outcome: 'vanished', message: 'text' }, record)
    ).toThrow(/Invalid feedback delivery record/);
    expect(record).toHaveBeenCalledExactlyOnceWith('feedback.record-invalid', {
      fields: ['outcome', 'message'],
    });
    expect(() => recordFeedbackDelivery('nonsense', record)).toThrow();
    expect(record).toHaveBeenLastCalledWith('feedback.record-invalid', {
      fields: 'string',
    });
  });
});
