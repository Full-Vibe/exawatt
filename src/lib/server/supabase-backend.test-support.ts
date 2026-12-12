import {
  createClient,
  type SupabaseClient,
  type User,
} from '@supabase/supabase-js';
import {
  boundedFetch,
  type AuthenticateOptions,
  type Authentication,
} from './authenticated-supabase';

/**
 * The one Supabase test double for server code (BUG-363).
 *
 * It is the REAL supabase-js client over a scripted HTTP backend. A test can
 * only decide what the network does: answer with a status and a body, or fail
 * the transport. Everything a caller then sees (`{ data, error }`, a query
 * that never throws, an auth outage reported as `{ user: null, error }`, a
 * timeout reported as a plain object with `code: ''`) is supabase-js's own
 * behaviour, so the double cannot be more capable than the boundary it stands
 * in for.
 *
 * The hand-built `{ from: () => ({ insert: ... }) } as never` clients this
 * replaces threw where supabase-js returns an error, which kept four routes'
 * outage branches green while production answered an auth outage with
 * "Unauthorized, do not retry".
 */

const BACKEND_URL = 'https://supabase.test';

export interface BackendCall {
  method: string;
  /** Path under the project URL, e.g. `/rest/v1/product_feedback`. */
  path: string;
  query: URLSearchParams;
  headers: Headers;
  bytes: Uint8Array;
  text: string;
  /** The parsed JSON body, or `undefined` when the body is not JSON. */
  json: unknown;
  signal: AbortSignal;
}

/** Return a response, or throw to fail the transport. */
type BackendResponder = (
  call: BackendCall
) => Response | Promise<Response>;

interface Route {
  method: string;
  path: string | RegExp;
  responder: BackendResponder;
}

export const backendReply = {
  json(value: unknown, status = 200, headers?: HeadersInit): Response {
    return Response.json(value, { status, headers });
  },
  /**
   * Rows as PostgREST returns them for this call: one object for `.single()`
   * (406 `PGRST116` unless exactly one row), a count for a HEAD request, an
   * array otherwise.
   */
  rows(
    call: BackendCall,
    rows: readonly Record<string, unknown>[],
    status = call.method === 'POST' ? 201 : 200
  ): Response {
    if (call.method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: { 'content-range': `*/${rows.length}` },
      });
    }
    const accept = call.headers.get('accept') ?? '';
    if (accept.includes('application/vnd.pgrst.object+json')) {
      if (rows.length !== 1) {
        return Response.json(
          {
            code: 'PGRST116',
            details: `The result contains ${rows.length} rows`,
            hint: null,
            message: 'JSON object requested, multiple (or no) rows returned',
          },
          { status: 406 }
        );
      }
      return Response.json(rows[0], { status });
    }
    return Response.json(rows, {
      status,
      headers: { 'content-range': `0-${rows.length}/${rows.length}` },
    });
  },
  noContent(status = 204): Response {
    return new Response(null, { status });
  },
  /** A refusal from Postgres or PostgREST, in PostgREST's error envelope. */
  postgresError(code: string, message: string, status = 400): Response {
    return Response.json(
      { code, message, details: null, hint: null },
      { status }
    );
  },
  storageError(status: number, message: string): Response {
    return Response.json(
      { statusCode: String(status), error: message, message },
      { status }
    );
  },
  authError(status: number, code: string, message: string): Response {
    return Response.json(
      { code: status, error_code: code, msg: message },
      {
        status,
      }
    );
  },
  bytes(bytes: Uint8Array, contentType: string): Response {
    return new Response(Uint8Array.from(bytes), {
      status: 200,
      headers: { 'content-type': contentType },
    });
  },
  /** The request never reached the service. */
  unreachable(): never {
    throw new TypeError('fetch failed');
  },
  /** The per-call timeout fired before the service answered. */
  timeout(): never {
    throw new DOMException(
      'The operation was aborted due to timeout',
      'TimeoutError'
    );
  },
  /** The service never answers; the call ends only when its signal aborts. */
  hang(call: BackendCall): Promise<Response> {
    return new Promise((_resolve, reject) => {
      const fail = () => reject(call.signal.reason);
      if (call.signal.aborted) fail();
      else call.signal.addEventListener('abort', fail, { once: true });
    });
  },
};

export function testUser(overrides: Partial<User> = {}): User {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    aud: 'authenticated',
    role: 'authenticated',
    email: 'person@example.test',
    email_confirmed_at: '2026-01-01T00:00:00.000Z',
    app_metadata: {},
    user_metadata: {},
    identities: [],
    created_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

export class SupabaseBackend {
  readonly calls: BackendCall[] = [];
  /** Calls no responder matched. A passing test leaves this empty. */
  readonly unmatched: string[] = [];
  private readonly routes: Route[] = [];

  /** Later registrations win, so a test can override a default. */
  on(method: string, path: string | RegExp, responder: BackendResponder): this {
    this.routes.unshift({ method, path, responder });
    return this;
  }

  /** `supabase.auth.getUser()`: a user, or any scripted answer. */
  user(answer: User | BackendResponder): this {
    return this.on(
      'GET',
      '/auth/v1/user',
      typeof answer === 'function' ? answer : () => backendReply.json(answer)
    );
  }

  /** `supabase.from(table)`: `GET` select, `POST` insert, `PATCH` update. */
  rest(method: string, table: string, responder: BackendResponder): this {
    return this.on(method, `/rest/v1/${table}`, responder);
  }

  /** `supabase.rpc(name)`. The arguments are the call's JSON body. */
  rpc(name: string, responder: BackendResponder): this {
    return this.on('POST', `/rest/v1/rpc/${name}`, responder);
  }

  /** `supabase.storage.from(bucket)`: object paths under one bucket. */
  objects(method: string, bucket: string, responder: BackendResponder): this {
    return this.on(
      method,
      new RegExp(`^/storage/v1/object/${bucket}/`),
      responder
    );
  }

  /** `supabase.storage.from(bucket).list(prefix)`. */
  objectList(bucket: string, responder: BackendResponder): this {
    return this.on('POST', `/storage/v1/object/list/${bucket}`, responder);
  }

  callsTo(method: string, path: string | RegExp): BackendCall[] {
    return this.calls.filter(
      call =>
        call.method === method &&
        (typeof path === 'string' ? call.path === path : path.test(call.path))
    );
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const bytes = new Uint8Array(await request.arrayBuffer());
    const text = new TextDecoder().decode(bytes);
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    const call: BackendCall = {
      method: request.method,
      path: url.pathname,
      query: url.searchParams,
      headers: request.headers,
      bytes,
      text,
      json,
      signal: request.signal,
    };
    this.calls.push(call);
    if (call.signal.aborted) throw call.signal.reason;
    const route = this.routes.find(
      candidate =>
        candidate.method === call.method &&
        (typeof candidate.path === 'string'
          ? candidate.path === call.path
          : candidate.path.test(call.path))
    );
    if (!route) {
      this.unmatched.push(`${call.method} ${call.path}`);
      throw new TypeError(`No responder for ${call.method} ${call.path}`);
    }
    return route.responder(call);
  };

  /** A real supabase-js client whose every call lands on this backend. */
  client(options: { signal?: AbortSignal; timeoutMs?: number } = {}) {
    return createClient(BACKEND_URL, 'test-anon-key', {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        headers: { Authorization: 'Bearer test-token' },
        fetch: boundedFetch(
          this.fetch,
          options.timeoutMs ?? 5_000,
          options.signal
        ),
      },
    }) as SupabaseClient;
  }

  /**
   * The authenticate boundary a route takes, answering `ok` with a client
   * bound to the request's deadline.
   */
  authenticated(user: User = testUser()) {
    return async (
      _token: string,
      options: AuthenticateOptions
    ): Promise<Authentication> => ({
      status: 'ok',
      supabase: this.client({ signal: options.signal }),
      user,
    });
  }
}

export function supabaseBackend(): SupabaseBackend {
  return new SupabaseBackend();
}
