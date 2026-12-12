import { afterEach, describe, expect, it, vi } from 'vitest';
import { serviceJson } from '@exawatt/core';
import type { Authentication } from './authenticated-supabase';
import {
  runServiceRoute,
  SERVICE_ROUTE_DEADLINE_MS,
  ServiceRouteProblem,
  type ServiceRouteConfig,
  type ServiceRouteRecord,
} from './service-route';
import {
  backendReply,
  supabaseBackend,
  testUser,
} from './supabase-backend.test-support';

const SECRET = 'private words a person typed';

function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request('https://example.test/api/thing', {
    method: 'POST',
    headers: {
      authorization: 'Bearer private-token',
      'content-type': 'application/json',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

interface Thing {
  name: string;
}

function config(
  handle: ServiceRouteConfig<Thing>['handle'] = async () =>
    serviceJson({ saved: true })
): ServiceRouteConfig<Thing> {
  return {
    route: 'thing',
    body: {
      maxBytes: 200,
      parse(raw) {
        const value = JSON.parse(raw) as { name?: unknown };
        if (typeof value.name !== 'string') throw new Error('name is required');
        return { name: value.name };
      },
      rejectionIsLoggable: true,
    },
    unavailable: { code: 'thing_unavailable', title: 'Thing is unavailable' },
    handle,
  };
}

function boundary(authenticate = supabaseBackend().authenticated()) {
  const records: ServiceRouteRecord[] = [];
  return {
    records,
    authenticate: vi.fn(authenticate),
    record: (record: ServiceRouteRecord) => records.push(record),
    now: () => 1_000,
  };
}

describe('runServiceRoute', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('answers, marks the answer private, and records exactly one outcome', async () => {
    const edge = boundary();

    const response = await runServiceRoute(
      post({ name: SECRET }),
      config(async context => {
        context.phase('save');
        context.note({ attempt: 'abc' });
        return serviceJson({ saved: context.body.name.length > 0 });
      }),
      edge
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(edge.records).toEqual([
      {
        event: 'service-route',
        route: 'thing',
        method: 'POST',
        outcome: 'ok',
        phase: 'save',
        status: 200,
        durationMs: 0,
        attempt: 'abc',
      },
    ]);
  });

  it('refuses a missing token before authenticating or reading the body', async () => {
    const edge = boundary();
    const request = new Request('https://example.test/api/thing', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });

    const response = await runServiceRoute(request, config(), edge);

    expect(response.status).toBe(401);
    expect(edge.authenticate).not.toHaveBeenCalled();
    expect(request.bodyUsed).toBe(false);
    expect(edge.records).toMatchObject([
      { outcome: 'refused', phase: 'authorization', code: 'unauthorized' },
    ]);
  });

  it('answers a refused credential 401 and an auth outage a retryable 503', async () => {
    const refused = boundary(async () => ({
      status: 'rejected',
      reason: 'token-refused',
    }));
    const down = boundary(
      async (): Promise<Authentication> => ({
        status: 'unavailable',
        cause: new DOMException(SECRET, 'TimeoutError'),
      })
    );

    const rejected = await runServiceRoute(
      post({ name: 'a' }),
      config(),
      refused
    );
    const unavailable = await runServiceRoute(
      post({ name: 'a' }),
      config(),
      down
    );

    expect(rejected.status).toBe(401);
    await expect(rejected.json()).resolves.toMatchObject({ retryable: false });
    expect(unavailable.status).toBe(503);
    await expect(unavailable.json()).resolves.toMatchObject({
      code: 'authentication_unavailable',
      retryable: true,
    });
    expect(refused.records).toMatchObject([
      {
        outcome: 'refused',
        phase: 'authentication',
        rejection: 'token-refused',
      },
    ]);
    expect(down.records).toMatchObject([
      { outcome: 'failed', phase: 'authentication', cause: 'timeout' },
    ]);
  });

  it('maps an oversized, malformed or invalid body without running the handler', async () => {
    const handle = vi.fn(async () => serviceJson({}));
    const edge = boundary();

    const tooLarge = await runServiceRoute(
      post({ name: 'x'.repeat(400) }),
      config(handle),
      edge
    );
    const malformed = await runServiceRoute(
      post(`{"name": "${SECRET}`),
      config(handle),
      edge
    );
    const invalid = await runServiceRoute(post({}), config(handle), edge);
    const wrongType = await runServiceRoute(
      post({ name: 'a' }, { 'content-type': 'text/plain' }),
      config(handle),
      edge
    );

    expect([
      tooLarge.status,
      malformed.status,
      invalid.status,
      wrongType.status,
    ]).toEqual([413, 400, 400, 415]);
    expect(handle).not.toHaveBeenCalled();
    expect(edge.records.map(record => record.code)).toEqual([
      'request_too_large',
      'invalid_request',
      'invalid_request',
      'unsupported_media_type',
    ]);
    // The parser's own field-naming reason is recorded; a JSON syntax error,
    // which quotes the body, is not.
    expect(edge.records[2].rejected).toBe('name is required');
    expect(edge.records[1].rejected).toBeUndefined();
  });

  it("answers a named problem as given and anything else as the route's 503", async () => {
    const edge = boundary();

    const named = await runServiceRoute(
      post({ name: 'a' }),
      config(async context => {
        context.phase('quota');
        throw new ServiceRouteProblem(
          {
            status: 429,
            code: 'capacity_reached',
            title: 'At capacity',
            retryable: true,
            headers: { 'Retry-After': '60' },
          },
          { cause: { code: '57014', message: SECRET } }
        );
      }),
      edge
    );
    const unnamed = await runServiceRoute(
      post({ name: 'a' }),
      config(async context => {
        context.phase('save');
        throw new Error(SECRET);
      }),
      edge
    );

    expect(named.status).toBe(429);
    expect(named.headers.get('retry-after')).toBe('60');
    expect(unnamed.status).toBe(503);
    await expect(unnamed.json()).resolves.toMatchObject({
      code: 'thing_unavailable',
      retryable: true,
    });
    expect(edge.records).toMatchObject([
      {
        outcome: 'refused',
        phase: 'quota',
        code: 'capacity_reached',
        cause: '57014',
      },
      {
        outcome: 'failed',
        phase: 'save',
        code: 'thing_unavailable',
        cause: 'unknown',
      },
    ]);
  });

  it('stops reading a stalled upload at the deadline and never starts the handler', async () => {
    vi.useFakeTimers();
    const edge = boundary();
    const cancel = vi.fn();
    const body = new ReadableStream({ cancel });
    const incoming = post({});
    Object.defineProperty(incoming, 'body', { value: body });
    const handle = vi.fn(async () => serviceJson({ saved: true }));
    const pending = runServiceRoute(incoming, config(handle), edge);
    await vi.advanceTimersByTimeAsync(SERVICE_ROUTE_DEADLINE_MS);
    expect((await pending).status).toBe(503);
    expect(cancel).toHaveBeenCalledOnce();
    expect(handle).not.toHaveBeenCalled();
    expect(edge.records).toMatchObject([
      { phase: 'body', outcome: 'deadline' },
    ]);
  });

  it('answers at the deadline, names the phase, and aborts the call in flight', async () => {
    vi.useFakeTimers();
    const backend = supabaseBackend().rpc('slow', call =>
      backendReply.hang(call)
    );
    const edge = boundary(backend.authenticated(testUser()));
    let after: unknown = 'handler never resumed';

    const pending = runServiceRoute(
      post({ name: 'a' }),
      config(async context => {
        context.phase('slow_write');
        const { error } = await context.supabase.rpc('slow');
        after = error;
        return serviceJson({ saved: true });
      }),
      edge
    );
    await vi.advanceTimersByTimeAsync(SERVICE_ROUTE_DEADLINE_MS);
    const response = await pending;

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      code: 'deadline_exceeded',
      retryable: true,
    });
    expect(edge.records).toMatchObject([
      {
        outcome: 'deadline',
        phase: 'slow_write',
        status: 503,
        cause: 'timeout',
      },
    ]);
    // The write the handler was waiting on was cancelled, not left running.
    expect(backend.calls.at(-1)?.signal.aborted).toBe(true);
    await vi.waitFor(() => expect(after).toMatchObject({ code: '' }));
    expect(edge.records).toHaveLength(1);
  });

  it('never records a token, a body, or an exception message', async () => {
    const edge = boundary();

    await runServiceRoute(
      post({ name: SECRET }),
      config(async () => {
        throw new Error(SECRET);
      }),
      edge
    );
    await runServiceRoute(post(`{"name": "${SECRET}`), config(), edge);

    const written = JSON.stringify(edge.records);
    expect(written).not.toContain(SECRET);
    expect(written).not.toContain('private-token');
  });
});
