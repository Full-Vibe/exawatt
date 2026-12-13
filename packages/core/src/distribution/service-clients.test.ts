import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OperatorStatsPublishPayload } from '../operator-stats';
import type { DistributionEndpointRefV1 } from './contract';
import {
  COMPATIBLE_SERVICE_DEADLINE_MS,
  createContextLabel,
  createGoalVisual,
  disableOperatorStatsProfile,
  FEEDBACK_REQUEST_DEADLINE_MS,
  getOperatorStatsProfile,
  getProductFeedbackCapability,
  publishOperatorStats,
  submitProductFeedback,
  MAX_FEEDBACK_ATTACHMENT_BYTES,
  MAX_FEEDBACK_REQUEST_BYTES,
  ProductFeedbackRequestSizeError,
  summarizeConversations,
  type CompatibleServiceCallOptions,
} from './service-clients';
import {
  classifyCompatibleServiceFailure,
  CompatibleServiceProblemError,
  CompatibleServiceUnansweredError,
  EXAWATT_SERVICE_VERSION_HEADER,
} from './service-protocol';

const endpoint: DistributionEndpointRefV1 = {
  url: 'https://service.example.test/operation',
  protocolVersion: 1,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      [EXAWATT_SERVICE_VERSION_HEADER]: '1',
    },
  });
}

function problem(
  overrides: Record<string, unknown> = {},
  headers: Record<string, string> = {}
): Response {
  const status = Number(overrides.status ?? 503);
  return new Response(
    JSON.stringify({
      type: 'https://service.example.test/problems/unavailable',
      title: 'Unavailable',
      status,
      code: 'service_unavailable',
      retryable: true,
      ...overrides,
    }),
    {
      status,
      headers: {
        'content-type': 'application/problem+json',
        [EXAWATT_SERVICE_VERSION_HEADER]: '1',
        ...headers,
      },
    }
  );
}

/** `fetch` with no answer: it settles only when its signal aborts, and then
 *  rejects with the signal's reason, as the platform's does. */
const unansweredFetch: typeof fetch = (_url, init) =>
  new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) return reject(signal.reason);
    signal?.addEventListener('abort', () => reject(signal.reason), {
      once: true,
    });
  });

/** A response whose headers arrived and whose body never ends. As with the
 *  platform's, aborting the request errors the body with the signal's reason. */
function stalledBody(
  init: RequestInit | undefined,
  status: number,
  contentType: string
): { response: Response; drop(cause: unknown): void } {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller;
      const signal = init?.signal;
      signal?.addEventListener('abort', () => controller.error(signal.reason), {
        once: true,
      });
    },
  });
  return {
    response: new Response(body, {
      status,
      headers: {
        'content-type': contentType,
        [EXAWATT_SERVICE_VERSION_HEADER]: '1',
      },
    }),
    drop: cause => stream.error(cause),
  };
}

const FEEDBACK_REQUEST = {
  schemaVersion: 1 as const,
  kind: 'bug' as const,
  message: 'Send only once',
  surface: 'test',
  idempotencyKey: '550e8400-e29b-41d4-a716-446655440000',
};

const EVERY_OPERATION: Array<
  [string, (options: CompatibleServiceCallOptions) => Promise<unknown>]
> = [
  [
    'context label',
    options =>
      createContextLabel(
        endpoint,
        'token',
        { schemaVersion: 1, sessionKey: 'session', recentInstructions: [] },
        options
      ),
  ],
  [
    'conversation summaries',
    options =>
      summarizeConversations(
        endpoint,
        'token',
        { schemaVersion: 1, conversations: [] },
        options
      ),
  ],
  [
    'feedback capability',
    options =>
      getProductFeedbackCapability(endpoint, 'token', value => value, options),
  ],
  [
    'operator-stats profile',
    options => getOperatorStatsProfile(endpoint, 'token', options),
  ],
  [
    'operator-stats publication',
    options =>
      publishOperatorStats(
        endpoint,
        'token',
        {} as OperatorStatsPublishPayload,
        options
      ),
  ],
  [
    'operator-stats removal',
    options => disableOperatorStatsProfile(endpoint, 'token', options),
  ],
];

afterEach(() => {
  vi.useRealTimers();
});

describe('every hosted call has a deadline and one classified outcome', () => {
  it.each(EVERY_OPERATION)(
    'an unanswered %s stops at the shared deadline',
    async (_name, call) => {
      vi.useFakeTimers();
      const outcome = call({ fetcher: unansweredFetch }).catch(
        (cause: unknown) => cause
      );
      await vi.advanceTimersByTimeAsync(COMPATIBLE_SERVICE_DEADLINE_MS - 1);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      const failure = await outcome;
      expect(failure).toBeInstanceOf(CompatibleServiceUnansweredError);
      expect(classifyCompatibleServiceFailure(failure)).toEqual({
        class: 'timeout',
        stage: 'sending',
        status: null,
        code: null,
        reason: 'timeout',
        retryable: true,
      });
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it('bounds a cold goal visual while honoring caller cancellation', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(unansweredFetch);
    const request = { schemaVersion: 1 as const, identityKey: 'a'.repeat(64) };
    const call = (signal?: AbortSignal) =>
      createGoalVisual(endpoint, 'token', request, { fetcher, signal })
        .catch((cause: unknown) => classifyCompatibleServiceFailure(cause));
    const timedOut = call();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await timedOut).toMatchObject({ class: 'timeout' });

    const caller = new AbortController();
    const cancelled = call(caller.signal);
    caller.abort();
    expect(await cancelled).toMatchObject({ class: 'aborted' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a caller may name a different deadline, and an answered call releases its timer', async () => {
    vi.useFakeTimers();
    const outcome = getOperatorStatsProfile(endpoint, 'token', {
      fetcher: unansweredFetch,
      deadlineMs: 2_000,
    }).catch((cause: unknown) => cause);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(classifyCompatibleServiceFailure(await outcome).class).toBe(
      'timeout'
    );

    await getOperatorStatsProfile(endpoint, 'token', {
      fetcher: async () => json({ schemaVersion: 1, profile: null }),
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('feedback keeps its own deadline, and a caller cancellation is not a timeout', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(unansweredFetch);
    const timedOut = submitProductFeedback(endpoint, 'token', FEEDBACK_REQUEST, {
      fetcher,
    }).catch((cause: unknown) => cause);
    await vi.advanceTimersByTimeAsync(FEEDBACK_REQUEST_DEADLINE_MS);
    expect(classifyCompatibleServiceFailure(await timedOut)).toMatchObject({
      class: 'timeout',
      retryable: true,
    });

    const caller = new AbortController();
    const cancelled = submitProductFeedback(
      endpoint,
      'token',
      FEEDBACK_REQUEST,
      { fetcher, signal: caller.signal }
    ).catch((cause: unknown) => cause);
    const reason = new DOMException('Cancelled', 'AbortError');
    caller.abort(reason);
    const failure = await cancelled;
    expect(classifyCompatibleServiceFailure(failure)).toMatchObject({
      class: 'aborted',
      stage: 'sending',
    });
    expect((failure as Error).cause).toBe(reason);
    // Neither path replays, and both carried the one frozen key.
    expect(fetcher).toHaveBeenCalledTimes(2);
    for (const [, init] of fetcher.mock.calls) {
      expect(JSON.parse(String(init?.body)).idempotencyKey).toBe(
        FEEDBACK_REQUEST.idempotencyKey
      );
    }
  });

  it('a connection that fails before headers is a transport failure', async () => {
    const failure = await submitProductFeedback(
      endpoint,
      'token',
      FEEDBACK_REQUEST,
      {
        fetcher: async () => {
          throw new TypeError('Failed to fetch');
        },
      }
    ).catch((cause: unknown) => cause);
    expect(classifyCompatibleServiceFailure(failure)).toEqual({
      class: 'transport',
      stage: 'sending',
      status: null,
      code: null,
      reason: 'transport',
      retryable: true,
    });
  });

  // BUG-356 (8.2): the write may be saved by the time the body is lost, so
  // this is an unknown, retryable outcome and never a codec failure.
  it('a deadline during the body read is a lost response, not a protocol error', async () => {
    vi.useFakeTimers();
    const outcome = submitProductFeedback(endpoint, 'token', FEEDBACK_REQUEST, {
      fetcher: async (_url, init) =>
        stalledBody(init, 201, 'application/json').response,
    }).catch((cause: unknown) => cause);
    await vi.advanceTimersByTimeAsync(FEEDBACK_REQUEST_DEADLINE_MS);
    const failure = await outcome;
    expect(failure).toBeInstanceOf(CompatibleServiceUnansweredError);
    expect(classifyCompatibleServiceFailure(failure)).toEqual({
      class: 'response-lost',
      stage: 'reading',
      status: 201,
      code: null,
      reason: 'timeout',
      retryable: true,
    });
  });

  it('a connection dropped during the body read is a lost response', async () => {
    let drop!: (cause: unknown) => void;
    const outcome = submitProductFeedback(endpoint, 'token', FEEDBACK_REQUEST, {
      fetcher: async (_url, init) => {
        const stalled = stalledBody(init, 201, 'application/json');
        drop = stalled.drop;
        return stalled.response;
      },
    }).catch((cause: unknown) => cause);
    await vi.waitFor(() => expect(drop).toBeTypeOf('function'));
    drop(new TypeError('network error'));
    expect(classifyCompatibleServiceFailure(await outcome)).toMatchObject({
      class: 'response-lost',
      reason: 'transport',
      status: 201,
      retryable: true,
    });
  });

  it('a problem body cut short keeps the status its headers gave', async () => {
    vi.useFakeTimers();
    const outcome = getOperatorStatsProfile(endpoint, 'token', {
      fetcher: async (_url, init) =>
        stalledBody(init, 503, 'application/problem+json').response,
    }).catch((cause: unknown) => cause);
    await vi.advanceTimersByTimeAsync(COMPATIBLE_SERVICE_DEADLINE_MS);
    expect(classifyCompatibleServiceFailure(await outcome)).toMatchObject({
      class: 'response-lost',
      reason: 'timeout',
      status: 503,
    });
  });

  it('classifies a refusal and a codec failure with what the service said', async () => {
    const refused = await getOperatorStatsProfile(endpoint, 'token', {
      fetcher: async () => problem({ status: 429, code: 'capacity_reached' }),
    }).catch((cause: unknown) => cause);
    expect(classifyCompatibleServiceFailure(refused)).toEqual({
      class: 'problem',
      stage: 'reading',
      status: 429,
      code: 'capacity_reached',
      reason: null,
      retryable: true,
    });

    const malformed = await getOperatorStatsProfile(endpoint, 'token', {
      fetcher: async () => json({ schemaVersion: 2 }),
    }).catch((cause: unknown) => cause);
    expect(classifyCompatibleServiceFailure(malformed)).toEqual({
      class: 'protocol',
      stage: 'reading',
      status: 200,
      code: 'invalid_response_body',
      reason: null,
      retryable: false,
    });

    expect(classifyCompatibleServiceFailure(new Error('not a call'))).toEqual({
      class: 'unknown',
      stage: null,
      status: null,
      code: null,
      reason: null,
      retryable: true,
    });
  });
});

describe('production compatible-service operations', () => {
  it('rejects oversized UTF-8 feedback before sending any request', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const request = {
      schemaVersion: 1 as const,
      kind: 'bug' as const,
      message: 'Keep my draft',
      surface: 'test',
      idempotencyKey: '550e8400-e29b-41d4-a716-446655440000',
      context: { oversized: '🪐'.repeat(Math.ceil(MAX_FEEDBACK_REQUEST_BYTES / 4)) },
    };
    await expect(submitProductFeedback(endpoint, 'token', request, { fetcher }))
      .rejects.toBeInstanceOf(ProductFeedbackRequestSizeError);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('fits a maximum image and bounded metadata within hosted ingress', async () => {
    const receipt = { schemaVersion: 1, id: '550e8400-e29b-41d4-a716-446655440001', duplicate: false, attachmentStored: true };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json(receipt, 201));
    const request = {
      schemaVersion: 1 as const,
      kind: 'bug' as const,
      message: '🪐'.repeat(6_000),
      surface: 'test',
      context: { diagnostics: 'x'.repeat(31_000) },
      idempotencyKey: '550e8400-e29b-41d4-a716-446655440000',
      attachment: { dataUrl: `data:image/png;base64,${Buffer.alloc(MAX_FEEDBACK_ATTACHMENT_BYTES).toString('base64')}` },
    };
    await expect(submitProductFeedback(endpoint, 'token', request, { fetcher })).resolves.toMatchObject({ attachmentStored: true });
    const body = String(fetcher.mock.calls[0][1]?.body);
    expect(new TextEncoder().encode(body).byteLength).toBeLessThanOrEqual(MAX_FEEDBACK_REQUEST_BYTES);
    expect(JSON.parse(body).idempotencyKey).toBe(request.idempotencyKey);
  });

  it('builds and decodes all seven published operations', async () => {
    const identityKey = 'a'.repeat(64);
    const cases = [
      {
        method: 'POST',
        call: (fetcher: typeof fetch) =>
          createContextLabel(
            endpoint,
            'token',
            {
              schemaVersion: 1,
              sessionKey: 'session',
              recentInstructions: [{ text: 'Ship it', submittedAt: 1 }],
            },
            { fetcher }
          ),
        response: {
          schemaVersion: 1,
          label: 'Ship release',
          relationship: 'same_context',
          confidence: 0.9,
          serviceTrace: 'ignored',
        },
      },
      {
        method: 'POST',
        call: (fetcher: typeof fetch) =>
          summarizeConversations(
            endpoint,
            'token',
            {
              schemaVersion: 1,
              conversations: [{ key: 'one', turns: ['Ship it'] }],
            },
            { fetcher }
          ),
        response: {
          schemaVersion: 1,
          conversations: [
            { key: 'one', title: 'Release', summary: 'Shipped release' },
          ],
          serviceTrace: 'ignored',
        },
      },
      {
        method: 'POST',
        call: (fetcher: typeof fetch) =>
          createGoalVisual(
            endpoint,
            'token',
            { schemaVersion: 1, identityKey },
            { fetcher }
          ),
        response: {
          schemaVersion: 1,
          identityKey,
          dataUrl: 'data:image/jpeg;base64,YQ==',
          serviceTrace: 'ignored',
        },
      },
      {
        method: 'POST',
        status: 201,
        call: (fetcher: typeof fetch) =>
          submitProductFeedback(
            endpoint,
            'token',
            {
              schemaVersion: 1,
              kind: 'bug',
              message: 'It broke',
              surface: 'test',
              idempotencyKey: '550e8400-e29b-41d4-a716-446655440000',
            },
            { fetcher }
          ),
        response: {
          schemaVersion: 1,
          id: '550e8400-e29b-41d4-a716-446655440000',
          duplicate: false,
          attachmentStored: false,
          serviceTrace: 'ignored',
        },
      },
      {
        method: 'GET',
        call: (fetcher: typeof fetch) =>
          getOperatorStatsProfile(endpoint, 'token', { fetcher }),
        response: { schemaVersion: 1, profile: null, serviceTrace: 'ignored' },
      },
      {
        method: 'POST',
        call: (fetcher: typeof fetch) =>
          publishOperatorStats(
            endpoint,
            'token',
            {} as OperatorStatsPublishPayload,
            { fetcher }
          ),
        response: {
          schemaVersion: 1,
          handle: 'operator',
          days: 1,
          runs: 2,
          serviceTrace: 'ignored',
        },
      },
    ] as const;

    for (const operation of cases) {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          json(
            operation.response,
            'status' in operation ? operation.status : 200
          )
        );
      const value = await operation.call(fetcher);
      expect(fetcher).toHaveBeenCalledOnce();
      const [url, init] = fetcher.mock.calls[0];
      expect(url).toBe(endpoint.url);
      expect(init?.method).toBe(operation.method);
      expect(new Headers(init?.headers).get('authorization')).toBe(
        'Bearer token'
      );
      expect(
        new Headers(init?.headers).get(EXAWATT_SERVICE_VERSION_HEADER)
      ).toBe('1');
      expect(value).not.toHaveProperty('serviceTrace');
    }

    const deleteFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(null, {
        status: 204,
        headers: { [EXAWATT_SERVICE_VERSION_HEADER]: '1' },
      })
    );
    await disableOperatorStatsProfile(endpoint, 'token', {
      fetcher: deleteFetch,
    });
    expect(deleteFetch.mock.calls[0][1]?.method).toBe('DELETE');
  });

  it('rejects operation-specific success statuses without replay', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      json(
        {
          schemaVersion: 1,
          label: 'Label',
          relationship: 'same_context',
          confidence: 1,
        },
        202
      )
    );
    await expect(
      createContextLabel(
        endpoint,
        'token',
        {
          schemaVersion: 1,
          sessionKey: 'session',
          recentInstructions: [{ text: 'Ship it', submittedAt: 1 }],
        },
        { fetcher }
      )
    ).rejects.toMatchObject({
      code: 'invalid_response_status',
      retryable: false,
    });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('requires DELETE to return exactly 204 with an empty body', async () => {
    const wrongStatus = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(null, {
        status: 200,
        headers: { [EXAWATT_SERVICE_VERSION_HEADER]: '1' },
      })
    );
    await expect(
      disableOperatorStatsProfile(endpoint, 'token', { fetcher: wrongStatus })
    ).rejects.toMatchObject({ code: 'invalid_response_status' });

    // Fetch implementations discard 204 bodies, so a declared non-empty body
    // is independently non-conforming even when the exposed stream is empty.
    const declaredBody = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(null, {
        status: 204,
        headers: {
          [EXAWATT_SERVICE_VERSION_HEADER]: '1',
          'content-length': '1',
        },
      })
    );
    await expect(
      disableOperatorStatsProfile(endpoint, 'token', { fetcher: declaredBody })
    ).rejects.toMatchObject({ code: 'invalid_response_body' });
  });

  it('rejects malformed JPEG padding in the production goal decoder', async () => {
    const identityKey = 'a'.repeat(64);
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      json({
        schemaVersion: 1,
        identityKey,
        dataUrl: 'data:image/jpeg;base64,a=b',
      })
    );
    await expect(
      createGoalVisual(
        endpoint,
        'token',
        { schemaVersion: 1, identityKey },
        { fetcher }
      )
    ).rejects.toMatchObject({ code: 'invalid_response_body' });
  });

  it('retains a validated Retry-After and rejects malformed problem metadata', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(problem({}, { 'retry-after': '3600' }));
    const thrown = await getOperatorStatsProfile(endpoint, 'token', { fetcher })
      .then(() => null)
      .catch(value => value);
    expect(thrown).toBeInstanceOf(CompatibleServiceProblemError);
    expect(thrown).toMatchObject({
      status: 503,
      retryable: true,
      retryAfterSeconds: 3600,
    });

    for (const response of [
      problem({}, { 'retry-after': 'tomorrow' }),
      problem({ type: 'bad uri with spaces' }),
    ]) {
      const invalid = vi.fn<typeof fetch>().mockResolvedValue(response);
      await expect(
        getOperatorStatsProfile(endpoint, 'token', { fetcher: invalid })
      ).rejects.toMatchObject({ code: 'invalid_problem_body' });
    }
  });
});
