import type { SupabaseClient, User } from '@supabase/supabase-js';
import {
  rejectUnsupportedServiceMediaType,
  rejectUnsupportedServiceVersion,
  serviceProblem,
} from '@exawatt/core';
import {
  authenticateBearer,
  bearerToken,
  type AuthenticateOptions,
  type Authentication,
} from './authenticated-supabase';
import { failureCause } from './failure-cause';
import {
  readBoundedRequestBody,
  RequestBodyTooLargeError,
} from './request-body';

/**
 * The one boundary every bearer-authenticated hosted route runs through
 * (BUG-363).
 *
 * Each route used to carry its own copy of: version check, bearer parsing,
 * authentication, media type, bounded body read, and error-to-problem
 * mapping. The copies drifted (one route answered 413 as `invalid_request`,
 * one set `cache-control`, four logged nothing), and none of them had a
 * deadline, so a route could save a report after its client had given up.
 *
 * This owns, in order, for every request:
 *
 * 1. the service version, before anything else is read;
 * 2. the bearer token, then the authenticate owner's three answers
 *    (`rejected` is 401, `unavailable` is a retryable 503);
 * 3. the media type and a bounded body read, only after authentication;
 * 4. one deadline, shorter than the client's, that aborts every call the
 *    request's Supabase client makes and answers 503 if the handler has not;
 * 5. `cache-control: private, no-store` on every answer, since every answer
 *    is about one account;
 * 6. exactly one structured record of how the request ended.
 *
 * The record never carries a message, token, email, body or image: only the
 * route, the outcome, the phase it ended in, the status, the problem code, a
 * bounded machine cause, the duration, and whatever non-content notes the
 * handler adds.
 */

/** The desktop client stops waiting at 30 s; the service answers first. */
export const SERVICE_ROUTE_DEADLINE_MS = 25_000;

type RecordValue = string | number | boolean | null;

export interface ServiceRouteRecord {
  event: 'service-route';
  route: string;
  method: string;
  /** `refused` is a 4xx, `failed` a 5xx, `deadline` this boundary's timer. */
  outcome: 'ok' | 'refused' | 'failed' | 'deadline';
  /** Where the request ended: a boundary step or a phase the handler named. */
  phase: string;
  status: number;
  durationMs: number;
  code?: string;
  cause?: string;
  [note: string]: RecordValue | undefined;
}

export interface ServiceProblemSpec {
  status: number;
  code: string;
  title: string;
  retryable: boolean;
  detail?: string;
  headers?: HeadersInit;
}

/** A named non-success answer. Anything else a handler throws is `unavailable`. */
export class ServiceRouteProblem extends Error {
  constructor(
    readonly problem: ServiceProblemSpec,
    options?: { cause?: unknown }
  ) {
    super(problem.code, options);
    this.name = 'ServiceRouteProblem';
  }
}

export interface ServiceRouteContext<Body> {
  request: Request;
  supabase: SupabaseClient;
  user: User;
  body: Body;
  /** Aborts when the deadline passes. Pass it to every outbound call. */
  signal: AbortSignal;
  /** Time left for optional work before the route must return. */
  remainingMs(): number;
  /** Name the step about to run, so a failure or the deadline can say where. */
  phase(name: string): void;
  /** Add non-content facts to the request's record. */
  note(fields: Record<string, RecordValue | undefined>): void;
}

interface ServiceRouteBody<Body> {
  maxBytes: number;
  parse: (raw: string, request: Request) => Body;
  /**
   * True only when every message `parse` throws names a field and never a
   * value. The reason is then recorded, which is what made a client refused
   * every six hours for nine days diagnosable (BUG-164).
   */
  rejectionIsLoggable?: boolean;
}

interface ServiceRouteBase<Body> {
  /** Stable name for the record, e.g. `feedback`. */
  route: string;
  deadlineMs?: number;
  /** The retryable 503 for a failure the handler did not name. */
  unavailable: { code: string; title: string };
  handle: (context: ServiceRouteContext<Body>) => Promise<Response>;
}

export type ServiceRouteConfig<Body = undefined> = ServiceRouteBase<Body> &
  ([Body] extends [undefined]
    ? { body?: undefined }
    : { body: ServiceRouteBody<Body> });

export interface ServiceRouteBoundary {
  /** Retain already-started cleanup when the response deadline wins. */
  afterResponse?: (work: Promise<void>) => void;
  authenticate: (
    token: string,
    options: AuthenticateOptions
  ) => Promise<Authentication>;
  record: (record: ServiceRouteRecord) => void;
  now: () => number;
}

function writeRecord(record: ServiceRouteRecord): void {
  const line = JSON.stringify(record);
  if (record.status >= 500) console.error(line);
  else if (record.status >= 400) console.warn(line);
  else console.info(line);
}

const productionBoundary: ServiceRouteBoundary = {
  authenticate: authenticateBearer,
  record: writeRecord,
  now: () => Date.now(),
};

const UNAUTHORIZED: ServiceProblemSpec = {
  status: 401,
  code: 'unauthorized',
  title: 'Unauthorized',
  retryable: false,
};

interface Ending {
  response: Response;
  code?: string;
  cause?: string;
}

function problem(spec: ServiceProblemSpec, cause?: unknown): Ending {
  return {
    response: serviceProblem(spec),
    code: spec.code,
    ...(cause === undefined ? {} : { cause: failureCause(cause) }),
  };
}

export async function runServiceRoute<Body = undefined>(
  request: Request,
  config: ServiceRouteConfig<Body>,
  boundary: Partial<ServiceRouteBoundary> = {}
): Promise<Response> {
  const { authenticate, record, now } = { ...productionBoundary, ...boundary };
  const startedAt = now();
  const notes: Record<string, RecordValue | undefined> = {};
  let phase = 'version';

  const deadline = new AbortController();
  const timer = setTimeout(
    () =>
      deadline.abort(
        new DOMException('The service deadline passed', 'TimeoutError')
      ),
    config.deadlineMs ?? SERVICE_ROUTE_DEADLINE_MS
  );
  const expired = new Promise<null>(resolve => {
    deadline.signal.addEventListener('abort', () => resolve(null), {
      once: true,
    });
  });

  async function respond(): Promise<Ending> {
    const versionError = rejectUnsupportedServiceVersion(request);
    if (versionError) {
      return { response: versionError, code: 'unsupported_service_version' };
    }

    phase = 'authorization';
    const token = bearerToken(request);
    if (!token) return problem(UNAUTHORIZED);

    phase = 'authentication';
    let authentication: Authentication;
    try {
      authentication = await authenticate(token, { signal: deadline.signal });
    } catch (cause) {
      authentication = { status: 'unavailable', cause };
    }
    if (authentication.status === 'unavailable') {
      return problem(
        {
          status: 503,
          code: 'authentication_unavailable',
          title: 'Authentication is temporarily unavailable',
          retryable: true,
        },
        authentication.cause
      );
    }
    if (authentication.status === 'rejected') {
      notes.rejection = authentication.reason;
      return problem(UNAUTHORIZED);
    }

    let body = undefined as Body;
    if (config.body) {
      phase = 'media_type';
      const mediaTypeError = rejectUnsupportedServiceMediaType(request);
      if (mediaTypeError) {
        return { response: mediaTypeError, code: 'unsupported_media_type' };
      }
      phase = 'body';
      try {
        body = config.body.parse(
          await readBoundedRequestBody(
            request,
            config.body.maxBytes,
            deadline.signal
          ),
          request
        );
      } catch (cause) {
        if (cause instanceof RequestBodyTooLargeError) {
          return problem({
            status: 413,
            code: 'request_too_large',
            title: 'Request is too large',
            detail: cause.message,
            retryable: false,
          });
        }
        const detail = cause instanceof Error ? cause.message : undefined;
        // A JSON syntax error quotes the body it could not read.
        if (
          config.body.rejectionIsLoggable &&
          detail &&
          !(cause instanceof SyntaxError)
        ) {
          notes.rejected = detail.slice(0, 200);
        }
        return problem({
          status: 400,
          code: 'invalid_request',
          title: 'Invalid request',
          detail,
          retryable: false,
        });
      }
    }

    phase = 'handler';
    try {
      deadline.signal.throwIfAborted();
      const response = await config.handle({
        request,
        supabase: authentication.supabase,
        user: authentication.user,
        body,
        signal: deadline.signal,
        remainingMs() {
          const limit = config.deadlineMs ?? SERVICE_ROUTE_DEADLINE_MS;
          return Math.max(0, limit - Math.max(0, now() - startedAt));
        },
        phase(name) {
          phase = name;
        },
        note(fields) {
          Object.assign(notes, fields);
        },
      });
      return { response };
    } catch (cause) {
      if (cause instanceof ServiceRouteProblem) {
        return problem(cause.problem, cause.cause);
      }
      return problem(
        { status: 503, retryable: true, ...config.unavailable },
        cause
      );
    }
  }

  const answer = respond().catch(cause =>
    problem({ status: 503, retryable: true, ...config.unavailable }, cause)
  );
  const settled = await Promise.race([answer, expired]);
  clearTimeout(timer);
  const expiredFirst = settled === null;
  // The caller gets its answer now. On hosted paid routes the platform
  // also needs to know about the handler's bounded accounting cleanup.
  if (expiredFirst) boundary.afterResponse?.(answer.then(() => undefined));
  const ending: Ending = settled ?? {
    ...problem({
      status: 503,
      code: 'deadline_exceeded',
      title: 'The service took too long to answer',
      retryable: true,
    }),
    cause: 'timeout',
  };

  const { response } = ending;
  response.headers.set('cache-control', 'private, no-store');
  record({
    ...notes,
    event: 'service-route',
    route: config.route,
    method: request.method,
    outcome: expiredFirst
      ? 'deadline'
      : response.status >= 500
        ? 'failed'
        : response.status >= 400
          ? 'refused'
          : 'ok',
    phase,
    status: response.status,
    durationMs: Math.max(0, Math.round(now() - startedAt)),
    ...(ending.code ? { code: ending.code } : {}),
    ...(ending.cause ? { cause: ending.cause } : {}),
  });
  return response;
}
