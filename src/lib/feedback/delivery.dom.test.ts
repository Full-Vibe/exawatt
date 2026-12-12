import { afterEach, describe, expect, it } from 'vitest';
import {
  CompatibleServiceProblemError,
  CompatibleServiceProtocolError,
  CompatibleServiceUnansweredError,
  FEEDBACK_REQUEST_DEADLINE_MS,
  fetchCompatibleService,
  ProductFeedbackRequestSizeError,
} from '@exawatt/core/distribution';
import { parseFeedbackDeliveryRecord } from '@exawatt/core';
import {
  classifyFeedbackFailure,
  feedbackDeliveryRecord,
  FeedbackNotConfiguredError,
  FeedbackSignedOutError,
  reportFeedbackDelivery,
} from './delivery';
import {
  installBridgeDouble,
  removeBridgeDouble,
} from '@/test-support/desktop-bridge-double';

function problem(status: number, retryable: boolean) {
  return new CompatibleServiceProblemError({
    type: 'about:blank',
    title: 'Refused',
    status,
    code: 'operation_refused',
    detail: 'prose about one report',
    retryable,
    schemaVersion: 1,
  });
}

const REQUEST = {
  kind: 'bug' as const,
  message: 'A distinctive report body 7f3a',
  surface: 'quick-capture',
  context: { schemaVersion: 1, diagnostics: { reportVersion: 1 } },
  attachment: { dataUrl: 'data:image/png;base64,cG5n', name: 'shot' },
  idempotencyKey: ['223e4567', 'e89b', '42d3', 'a456', '426614174000'].join('-'),
};

// BUG-356: the composer, the diagnostics record and the analytics count read
// one classification, so what the user is told is what the log says.
describe('classifyFeedbackFailure', () => {
  it.each([
    {
      name: 'a deadline before any answer',
      cause: new CompatibleServiceUnansweredError('timeout', 'sending', null),
      expected: {
        failure: 'timeout',
        stage: 'sending',
        retryable: true,
        certainty: 'unconfirmed',
        cause: 'no-answer',
        analytics: 'timeout',
      },
    },
    {
      name: 'a deadline while the body was read',
      cause: new CompatibleServiceUnansweredError('timeout', 'reading', 201),
      expected: {
        failure: 'response-lost',
        stage: 'reading',
        status: 201,
        retryable: true,
        certainty: 'unconfirmed',
        cause: 'no-answer',
        analytics: 'timeout',
      },
    },
    {
      name: 'a dropped connection',
      cause: new CompatibleServiceUnansweredError('transport', 'sending', null),
      expected: {
        failure: 'transport',
        retryable: true,
        certainty: 'unconfirmed',
        cause: 'unreachable',
        analytics: 'network',
      },
    },
    {
      name: 'a service fault',
      cause: problem(503, true),
      expected: {
        failure: 'problem',
        status: 503,
        code: 'operation_refused',
        retryable: true,
        certainty: 'unconfirmed',
        cause: 'service',
        analytics: 'server_error',
      },
    },
    {
      name: 'a refused report',
      cause: problem(400, false),
      expected: {
        failure: 'problem',
        retryable: false,
        certainty: 'not_accepted',
        cause: null,
      },
    },
    {
      name: 'an expired sign-in',
      cause: problem(401, false),
      expected: {
        failure: 'problem',
        certainty: 'not_accepted',
        cause: 'signed-out',
        analytics: 'unauthorized',
      },
    },
    {
      name: 'an answer that does not conform',
      cause: new CompatibleServiceProtocolError(
        'invalid_response_body',
        'not JSON',
        1,
        '1',
        undefined,
        201
      ),
      expected: {
        failure: 'protocol',
        status: 201,
        retryable: false,
        certainty: 'unconfirmed',
        analytics: 'invalid_response',
      },
    },
    {
      name: 'a report too large to send',
      cause: new ProductFeedbackRequestSizeError(),
      expected: {
        failure: 'too-large',
        stage: 'preparing',
        retryable: false,
        certainty: 'not_accepted',
        analytics: null,
      },
    },
    {
      name: 'nobody signed in',
      cause: new FeedbackSignedOutError(),
      expected: {
        failure: 'signed-out',
        stage: 'preparing',
        retryable: true,
        certainty: 'not_accepted',
        cause: 'signed-out',
        analytics: 'unauthorized',
      },
    },
    {
      name: 'no feedback service',
      cause: new FeedbackNotConfiguredError(),
      expected: {
        failure: 'not-configured',
        stage: 'preparing',
        retryable: false,
        certainty: 'not_accepted',
      },
    },
    {
      name: 'something nobody classified',
      cause: new RangeError('unexpected'),
      expected: {
        failure: 'unknown',
        retryable: true,
        certainty: 'unconfirmed',
        analytics: 'unknown',
      },
    },
  ])('$name', ({ cause, expected }) => {
    expect(classifyFeedbackFailure(cause, true)).toMatchObject(expected);
  });

  it('calls a dropped connection offline only when the browser says so', () => {
    const cause = new CompatibleServiceUnansweredError(
      'transport',
      'sending',
      null
    );
    expect(classifyFeedbackFailure(cause, false).cause).toBe('offline');
    expect(classifyFeedbackFailure(cause, null).cause).toBe('unreachable');
  });

  it.each(['transport', 'header'] as const)(
    'keeps private %s text out of the exception message and the record',
    async source => {
      const secret =
        'private report https://private.example/?token=private_token';
      const cause = await fetchCompatibleService(
        { url: 'https://example.test', protocolVersion: 1 },
        {},
        async () => {
          if (source === 'transport')
            throw Object.assign(new Error(secret), { name: secret });
          return new Response(null, {
            headers: { 'Exawatt-Service-Version': secret },
          });
        }
      ).catch((error: Error) => error);
      expect(cause).toBeInstanceOf(Error);
      if (!(cause instanceof Error)) throw new Error('Expected a failure');
      const failure = classifyFeedbackFailure(cause, true);
      const record = feedbackDeliveryRecord({
        outcome: 'failed',
        request: REQUEST,
        sends: 1,
        durationMs: 12,
        failure,
      });
      expect(record.failure).toBe(
        source === 'transport' ? 'transport' : 'protocol'
      );
      expect(
        JSON.stringify([
          cause.message,
          record,
          parseFeedbackDeliveryRecord(record),
        ])
      ).not.toContain('private');
    }
  );
});

describe('feedbackDeliveryRecord', () => {
  it('describes the request by shape and never by content', () => {
    const failure = classifyFeedbackFailure(problem(503, true), true);
    const record = feedbackDeliveryRecord({
      outcome: 'failed',
      request: REQUEST,
      sends: 2,
      durationMs: 1_234,
      failure,
    });

    expect(record).toMatchObject({
      outcome: 'failed',
      attemptId: REQUEST.idempotencyKey,
      kind: 'bug',
      send: 2,
      retry: true,
      durationMs: 1_234,
      deadlineMs: FEEDBACK_REQUEST_DEADLINE_MS,
      hasImage: true,
      hasDetails: true,
      failure: 'problem',
      status: 503,
      certainty: 'unconfirmed',
    });
    expect(record.requestBytes).toBeGreaterThan(0);
    const written = JSON.stringify(record);
    expect(written).not.toContain(REQUEST.message);
    expect(written).not.toContain(REQUEST.attachment.dataUrl);
    expect(written).not.toContain('prose about one report');
    // Main accepts exactly what the renderer builds.
    expect(parseFeedbackDeliveryRecord(record)).toEqual(record);
  });

  it('keeps the certainty the attempt holds over what one send proves', () => {
    const refused = classifyFeedbackFailure(problem(400, false), true);
    expect(
      feedbackDeliveryRecord({
        outcome: 'failed',
        request: REQUEST,
        sends: 2,
        durationMs: 10,
        failure: refused,
        certainty: 'unconfirmed',
      }).certainty
    ).toBe('unconfirmed');
  });
});

describe('reportFeedbackDelivery', () => {
  afterEach(() => removeBridgeDouble());

  it('is a no-op where there is no main process to record in', () => {
    const record = feedbackDeliveryRecord({
      outcome: 'partial',
      request: REQUEST,
      sends: 1,
      durationMs: 5,
    });
    expect(() => reportFeedbackDelivery(record)).not.toThrow();
  });

  it('hands the record to main and survives main refusing it', async () => {
    const calls: unknown[] = [];
    installBridgeDouble({
      feedback: {
        recordDelivery: async record => {
          calls.push(record);
          throw new Error('Invalid feedback delivery record');
        },
      },
    });
    const record = feedbackDeliveryRecord({
      outcome: 'partial',
      request: REQUEST,
      sends: 1,
      durationMs: 5,
    });

    reportFeedbackDelivery(record);
    await Promise.resolve();
    await Promise.resolve();

    expect(calls).toEqual([record]);
  });
});
