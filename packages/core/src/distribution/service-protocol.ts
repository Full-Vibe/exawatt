import type { DistributionEndpointRefV1 } from './contract';
import { SERVICE_VERSION_HEADER } from '../service-protocol';

/** The wire header is deliberately independent of the distribution schema. */
export const EXAWATT_SERVICE_VERSION_HEADER = SERVICE_VERSION_HEADER;

export type CompatibleServiceProtocolErrorCode =
  | 'missing_response_version'
  | 'incompatible_response_version'
  | 'invalid_response_status'
  | 'invalid_response_body'
  | 'invalid_problem_body';

/**
 * A service answered, but not in the codec the distribution selected.
 *
 * These errors are never retryable. In particular, a mutating request must not
 * be replayed against another version in an attempt to negotiate a codec.
 */
export class CompatibleServiceProtocolError extends Error {
  readonly retryable = false as const;

  constructor(
    readonly code: CompatibleServiceProtocolErrorCode,
    message: string,
    readonly expectedVersion: number,
    readonly receivedVersion: string | null = null,
    options?: ErrorOptions,
    /** The HTTP status of the answer that broke the codec, for the record. */
    readonly status: number | null = null
  ) {
    super(message, options);
    this.name = 'CompatibleServiceProtocolError';
  }
}

/** Where a hosted call was when it stopped: before response headers, or
 *  after them while the body was read and decoded. */
export type CompatibleServiceCallStage = 'sending' | 'reading';

/** Why no answer could be read: the deadline passed, the caller cancelled,
 *  or the connection failed. */
export type CompatibleServiceUnansweredReason =
  | 'timeout'
  | 'aborted'
  | 'transport';

/**
 * A hosted call ended with no answer that could be read.
 *
 * This is its own outcome, never a protocol error (BUG-356): the service did
 * not answer outside its codec, it was not heard at all. For a mutating
 * request the outcome is unknown, in either stage: the request may have been
 * applied before the response was lost. It is therefore retryable, and only
 * with the same idempotency key.
 */
export class CompatibleServiceUnansweredError extends Error {
  readonly retryable = true as const;

  constructor(
    readonly reason: CompatibleServiceUnansweredReason,
    readonly stage: CompatibleServiceCallStage,
    /** The HTTP status, when headers arrived before the response was lost. */
    readonly status: number | null,
    options?: ErrorOptions
  ) {
    // Read by shape, not `instanceof Error`: an abort reason is a
    // DOMException, which need not share this realm's Error.
    const cause: unknown = options?.cause;
    const said =
      cause && typeof cause === 'object' && 'message' in cause
        ? cause.message
        : null;
    super(
      `Compatible service did not answer: ${reason} while ${stage}${
        typeof said === 'string' && said ? ` (${said})` : ''
      }`,
      options
    );
    this.name = 'CompatibleServiceUnansweredError';
  }
}

/** The longest problem `detail` the codec accepts. Anything that records a
 *  detail clips to this same bound, so no conforming answer is unrecordable
 *  (BUG-356: a 301-character detail used to be refused by the recorder). */
export const COMPATIBLE_SERVICE_PROBLEM_DETAIL_MAX = 500;

export interface CompatibleServiceProblemV1 {
  type: string;
  title: string;
  status: number;
  detail?: string;
  instance?: string;
  code: string;
  retryable: boolean;
  schemaVersion?: 1;
}

/** A conforming service refusal, distinct from transport and codec failures. */
export class CompatibleServiceProblemError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  /** Validated delta-seconds from Retry-After, or null when not supplied. */
  readonly retryAfterSeconds: number | null;

  constructor(
    readonly problem: CompatibleServiceProblemV1,
    retryAfterSeconds: number | null = null
  ) {
    super(`${problem.status}: ${problem.detail ?? problem.title}`);
    this.name = 'CompatibleServiceProblemError';
    this.status = problem.status;
    this.code = problem.code;
    this.retryable = problem.retryable;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export type CompatibleServiceFetch = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

function boundedString(
  value: unknown,
  maximum: number,
  optional = false
): string | undefined {
  if (value === undefined && optional) return undefined;
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maximum
    ? value
    : undefined;
}

function uriReference(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\u0000-\u0020\u007f]/.test(value)) {
    return undefined;
  }
  try {
    // A base admits relative references while URL parsing rejects malformed
    // percent escapes and other strings that are not URI references.
    new URL(value, 'https://compatible-service.invalid/');
    return value;
  } catch {
    return undefined;
  }
}

function retryAfterSeconds(response: Response): number | null {
  const value = response.headers.get('retry-after');
  if (value === null) return null;
  if (!/^[1-9][0-9]*$/.test(value)) {
    throw new TypeError('Retry-After is not a positive delta-seconds value');
  }
  const seconds = Number(value);
  // setTimeout cannot represent a larger delay without wrapping.
  if (!Number.isSafeInteger(seconds) || seconds > 2_147_483) {
    throw new TypeError('Retry-After is outside the supported range');
  }
  return seconds;
}

function protocolError(
  endpoint: DistributionEndpointRefV1,
  code: CompatibleServiceProtocolErrorCode,
  message: string,
  receivedVersion: string | null,
  status: number,
  cause?: unknown
): CompatibleServiceProtocolError {
  return new CompatibleServiceProtocolError(
    code,
    message,
    endpoint.protocolVersion,
    receivedVersion,
    cause === undefined ? undefined : { cause },
    status
  );
}

function errorName(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const name = (value as { name?: unknown }).name;
  return typeof name === 'string' ? name : null;
}

/**
 * Names why a call went unanswered. The request's own signal is the
 * authority when it has fired: `fetch` and a body read both reject with its
 * reason, and a deadline's reason is a `TimeoutError`. Otherwise the thrown
 * value decides, and anything that is not an abort is the connection.
 */
function unanswered(
  cause: unknown,
  stage: CompatibleServiceCallStage,
  status: number | null,
  signal: AbortSignal | null | undefined
): CompatibleServiceUnansweredError {
  const name = signal?.aborted ? errorName(signal.reason) : errorName(cause);
  const reason: CompatibleServiceUnansweredReason =
    name === 'TimeoutError'
      ? 'timeout'
      : signal?.aborted || name === 'AbortError'
        ? 'aborted'
        : 'transport';
  return new CompatibleServiceUnansweredError(reason, stage, status, { cause });
}

/**
 * Reads a response body to its end. A failure here is a lost response, not a
 * malformed one: the deadline or the connection ended the read, and nothing
 * about the service's codec is known.
 */
export async function readCompatibleServiceBody(
  response: Response,
  signal?: AbortSignal | null
): Promise<string> {
  try {
    return await response.text();
  } catch (cause) {
    throw unanswered(cause, 'reading', response.status, signal);
  }
}

/** Add the exact selected codec without mutating caller-owned headers. */
export function compatibleServiceRequestHeaders(
  endpoint: DistributionEndpointRefV1,
  headers?: HeadersInit
): Headers {
  const result = new Headers(headers);
  result.set(EXAWATT_SERVICE_VERSION_HEADER, String(endpoint.protocolVersion));
  return result;
}

/**
 * Fetch the exact configured operation URL and refuse a response encoded with
 * any codec other than the one selected by the distribution contract. A
 * request that produced no response is a `CompatibleServiceUnansweredError`.
 */
export async function fetchCompatibleService(
  endpoint: DistributionEndpointRefV1,
  init: RequestInit,
  fetcher: CompatibleServiceFetch = fetch
): Promise<Response> {
  let response: Response;
  try {
    response = await fetcher(endpoint.url, {
      ...init,
      headers: compatibleServiceRequestHeaders(endpoint, init.headers),
    });
  } catch (cause) {
    throw unanswered(cause, 'sending', null, init.signal);
  }
  const received = response.headers.get(EXAWATT_SERVICE_VERSION_HEADER);
  if (received === null) {
    throw protocolError(
      endpoint,
      'missing_response_version',
      `Compatible service response omitted ${EXAWATT_SERVICE_VERSION_HEADER}`,
      null,
      response.status
    );
  }
  if (received !== String(endpoint.protocolVersion)) {
    throw protocolError(
      endpoint,
      'incompatible_response_version',
      `Compatible service responded with protocol ${received}; expected ${endpoint.protocolVersion}`,
      received,
      response.status
    );
  }
  if (!response.ok) {
    const problem = await decodeCompatibleServiceProblem(
      endpoint,
      response,
      init.signal
    );
    let retryAfter: number | null;
    try {
      retryAfter = retryAfterSeconds(response);
    } catch (cause) {
      throw protocolError(
        endpoint,
        'invalid_problem_body',
        'Compatible service returned an invalid Retry-After header',
        received,
        response.status,
        cause
      );
    }
    throw new CompatibleServiceProblemError(problem, retryAfter);
  }
  return response;
}

/**
 * Parse a JSON success envelope and turn decoder failures into one typed
 * seam. Reading the body and decoding it fail differently: a read the
 * deadline or the connection ended is a lost response (`signal` is the
 * request's own, so the reason is exact), and only a body that arrived whole
 * and is wrong is a protocol error.
 */
export async function decodeCompatibleServiceJson<T>(
  endpoint: DistributionEndpointRefV1,
  response: Response,
  decode: (value: unknown) => T,
  signal?: AbortSignal | null
): Promise<T> {
  const mediaType = response.headers
    .get('content-type')
    ?.split(';', 1)[0]
    ?.trim()
    .toLowerCase();
  const invalid = (cause: unknown) =>
    protocolError(
      endpoint,
      'invalid_response_body',
      'Compatible service returned an invalid response body',
      String(endpoint.protocolVersion),
      response.status,
      cause
    );
  if (mediaType !== 'application/json') {
    throw invalid(new TypeError('response has invalid media type'));
  }
  const body = await readCompatibleServiceBody(response, signal);
  try {
    return decode(JSON.parse(body) as unknown);
  } catch (cause) {
    if (cause instanceof CompatibleServiceProtocolError) throw cause;
    throw invalid(cause);
  }
}

/**
 * Decode the bounded RFC 9457-compatible V1 error published by the spec. A
 * problem body the deadline or the connection cut short is a lost response
 * that carries the status the headers gave.
 */
export async function decodeCompatibleServiceProblem(
  endpoint: DistributionEndpointRefV1,
  response: Response,
  signal?: AbortSignal | null
): Promise<CompatibleServiceProblemV1> {
  const mediaType = response.headers
    .get('content-type')
    ?.split(';', 1)[0]
    ?.trim()
    .toLowerCase();
  const invalid = (cause: unknown) =>
    protocolError(
      endpoint,
      'invalid_problem_body',
      'Compatible service returned an invalid problem body',
      String(endpoint.protocolVersion),
      response.status,
      cause
    );
  if (mediaType !== 'application/problem+json') {
    throw invalid(new TypeError('problem has invalid media type'));
  }
  const body = await readCompatibleServiceBody(response, signal);
  try {
    const value: unknown = JSON.parse(body);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new TypeError('problem is not an object');
    }
    const input = value as Record<string, unknown>;
    const type = uriReference(input.type);
    const title = boundedString(input.title, 160);
    const detail =
      input.detail === undefined
        ? undefined
        : typeof input.detail === 'string' &&
            input.detail.length <= COMPATIBLE_SERVICE_PROBLEM_DETAIL_MAX
          ? input.detail
          : undefined;
    const instance =
      input.instance === undefined ? undefined : uriReference(input.instance);
    const code = boundedString(input.code, 64);
    if (
      !type ||
      !title ||
      !code ||
      (input.detail !== undefined && detail === undefined) ||
      (input.instance !== undefined && instance === undefined) ||
      !/^[a-z][a-z0-9_]{0,63}$/.test(code) ||
      !Number.isInteger(input.status) ||
      Number(input.status) < 400 ||
      Number(input.status) > 599 ||
      Number(input.status) !== response.status ||
      typeof input.retryable !== 'boolean' ||
      (input.schemaVersion !== undefined && input.schemaVersion !== 1)
    ) {
      throw new TypeError('problem has invalid fields');
    }
    return {
      type,
      title,
      status: Number(input.status),
      ...(detail === undefined ? {} : { detail }),
      ...(instance === undefined ? {} : { instance }),
      code,
      retryable: input.retryable,
      ...(input.schemaVersion === 1 ? { schemaVersion: 1 as const } : {}),
    };
  } catch (cause) {
    if (cause instanceof CompatibleServiceProtocolError) throw cause;
    throw invalid(cause);
  }
}

export function isCompatibleServiceProtocolError(
  value: unknown
): value is CompatibleServiceProtocolError {
  return value instanceof CompatibleServiceProtocolError;
}

export function isCompatibleServiceProblemError(
  value: unknown
): value is CompatibleServiceProblemError {
  return value instanceof CompatibleServiceProblemError;
}

export function isCompatibleServiceUnansweredError(
  value: unknown
): value is CompatibleServiceUnansweredError {
  return value instanceof CompatibleServiceUnansweredError;
}

/**
 * How a hosted call failed, in the one vocabulary every caller, record and
 * count shares:
 *
 * - `timeout`, `aborted`, `transport`: no response headers arrived. The
 *   deadline passed, the caller cancelled, or the connection failed.
 * - `response-lost`: headers arrived and the body did not; `reason` says
 *   which of the three ended the read.
 * - `protocol`: the service answered outside the selected codec.
 * - `problem`: the service refused, with its own status, code and
 *   `retryable`.
 * - `unknown`: the failure did not come from the call (a defect, or the
 *   caller's own precondition).
 */
export const COMPATIBLE_SERVICE_FAILURE_CLASSES = [
  'timeout',
  'aborted',
  'transport',
  'response-lost',
  'protocol',
  'problem',
  'unknown',
] as const;

export type CompatibleServiceFailureClass =
  (typeof COMPATIBLE_SERVICE_FAILURE_CLASSES)[number];

export interface CompatibleServiceFailure {
  class: CompatibleServiceFailureClass;
  /** Null when the failure did not come from the call itself. */
  stage: CompatibleServiceCallStage | null;
  /** The HTTP status, whenever response headers arrived. */
  status: number | null;
  /** The problem's code, or the protocol error's. */
  code: string | null;
  /** Why no answer could be read; null once one was. */
  reason: CompatibleServiceUnansweredReason | null;
  /** Whether sending the same request again can succeed. Independent of
   *  whether an earlier send was applied (decision `0045`). */
  retryable: boolean;
}

/** The one classification of a hosted call that threw. */
export function classifyCompatibleServiceFailure(
  cause: unknown
): CompatibleServiceFailure {
  if (cause instanceof CompatibleServiceProblemError) {
    return {
      class: 'problem',
      stage: 'reading',
      status: cause.status,
      code: cause.code,
      reason: null,
      retryable: cause.retryable,
    };
  }
  if (cause instanceof CompatibleServiceProtocolError) {
    return {
      class: 'protocol',
      stage: 'reading',
      status: cause.status,
      code: cause.code,
      reason: null,
      retryable: false,
    };
  }
  if (cause instanceof CompatibleServiceUnansweredError) {
    return {
      class: cause.stage === 'reading' ? 'response-lost' : cause.reason,
      stage: cause.stage,
      status: cause.status,
      code: null,
      reason: cause.reason,
      retryable: true,
    };
  }
  return {
    class: 'unknown',
    stage: null,
    status: null,
    code: null,
    reason: null,
    retryable: true,
  };
}
