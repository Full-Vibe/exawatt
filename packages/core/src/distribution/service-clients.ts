import {
  MAX_PUBLICATION_DAYS,
  MAX_PUBLICATION_RUNS,
} from '../operator-stats/contract';
import type { OperatorStatsPublishPayload } from '../operator-stats';
import type { DistributionEndpointRefV1 } from './contract';
import {
  CompatibleServiceProtocolError,
  decodeCompatibleServiceJson,
  fetchCompatibleService,
  readCompatibleServiceBody,
  type CompatibleServiceFetch,
} from './service-protocol';

/**
 * How long any hosted call may stay unanswered, headers and body together.
 * No caller waits on a service without a bound (BUG-356): a call that names
 * no deadline of its own gets this one.
 */
export const COMPATIBLE_SERVICE_DEADLINE_MS = 30_000;

/** Leave time to receive a cold generation after the route's 58s budget. */
const GOAL_VISUAL_DEADLINE_MS = 65_000;

/** V1 measures the whole data URL, including the base64 expansion. */
export const MAX_GOAL_VISUAL_DATA_URL_CHARS = 2_666_731;

export interface CompatibleServiceCallOptions {
  fetcher?: CompatibleServiceFetch;
  /** The caller's own cancellation; it never replaces the deadline. */
  signal?: AbortSignal;
  /** This call's deadline, when the default does not fit it. */
  deadlineMs?: number;
}

export interface ContextLabelRequestV1 {
  schemaVersion: 1;
  sessionKey: string;
  projectName?: string | null;
  currentLabel?: string | null;
  currentLabelSource?:
    | 'provisional'
    | 'accepted'
    | 'operator'
    | 'restored'
    | null;
  initialInstruction?: string | null;
  recentInstructions: Array<{ text: string; submittedAt: number }>;
}

export interface ContextLabelResponseV1 {
  label: string;
  relationship: 'same_context' | 'new_context';
  confidence: number;
}

export interface ConversationSummariesRequestV1 {
  schemaVersion: 1;
  conversations: Array<{ key: string; turns: string[] }>;
}

export interface ConversationSummariesResponseV1 {
  conversations: Array<{ key: string; title: string; summary: string }>;
}

export interface GoalVisualRequestV1 {
  schemaVersion: 1;
  identityKey: string;
}

export interface GoalVisualResponseV1 {
  identityKey: string;
  dataUrl: string;
}

export type ProductFeedbackKindV1 =
  | 'general'
  | 'bug'
  | 'idea'
  | 'context_label';

export interface ProductFeedbackRequestV1 {
  schemaVersion: 1;
  kind: ProductFeedbackKindV1;
  sentiment?: -1 | 1 | null;
  message?: string | null;
  surface: string;
  appVersion?: string | null;
  buildSha?: string | null;
  platform?: string | null;
  context?: Record<string, unknown>;
  idempotencyKey: string;
  attachment?: { dataUrl: string; name?: string | null } | null;
}

export interface ProductFeedbackResponseV1 {
  id: string;
  duplicate: boolean;
  attachmentStored: boolean;
}

/** Base64 plus the bounded metadata must fit the hosted function's ingress limit. */
export const MAX_FEEDBACK_ATTACHMENT_BYTES = 3 * 1024 * 1024;
export const MAX_FEEDBACK_REQUEST_BYTES = 4_500_000;

/** This rejection happens before transport, so no report has been submitted. */
export class ProductFeedbackRequestSizeError extends RangeError {
  constructor() {
    super('This feedback is too large to send. Choose a smaller image.');
    this.name = 'ProductFeedbackRequestSizeError';
  }
}

/**
 * Foreground feedback never remains pending indefinitely; retries retain its
 * key. Decision `0045` sets this value, and the hosted route must answer
 * inside it, so it is named apart from the shared default.
 */
export const FEEDBACK_REQUEST_DEADLINE_MS = 30_000;

export interface OperatorStatsProfileV1 {
  enabled: boolean;
  startedAt: string;
  lastSyncedAt: string;
}

export interface OperatorStatsProfileResponseV1 {
  profile: OperatorStatsProfileV1 | null;
}

export interface OperatorStatsPublishResponseV1 {
  handle: string;
  days: number;
  runs: number;
}

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const GOAL_IDENTITY = /^[a-f0-9]{64}$/;
const JPEG_DATA_URL = /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/;

function object(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} is not an object`);
  }
  return value as Record<string, unknown>;
}

function expectedStatus(
  endpoint: DistributionEndpointRefV1,
  response: Response,
  allowed: readonly number[]
): void {
  if (allowed.includes(response.status)) return;
  throw new CompatibleServiceProtocolError(
    'invalid_response_status',
    `Compatible service returned unexpected success status ${response.status}`,
    endpoint.protocolVersion,
    String(endpoint.protocolVersion),
    undefined,
    response.status
  );
}

function authorizedHeaders(accessToken: string, json = false): HeadersInit {
  return {
    authorization: `Bearer ${accessToken}`,
    ...(json ? { 'content-type': 'application/json' } : {}),
  };
}

/**
 * The one door for a hosted call. It owns the deadline, which covers the
 * request, the response headers and the body read, and every failure leaves
 * it as one of the three typed errors `classifyCompatibleServiceFailure`
 * reads: unanswered, protocol, or problem.
 *
 * The deadline is a timer the call clears when it settles, and it aborts with
 * a `TimeoutError` like `AbortSignal.timeout` does, so a lost response names
 * the deadline rather than a bare abort.
 */
async function callService<T>(
  endpoint: DistributionEndpointRefV1,
  accessToken: string,
  request: { method: 'GET' | 'POST' | 'DELETE'; body?: string },
  allowedStatuses: readonly number[],
  read: (response: Response, signal: AbortSignal) => Promise<T>,
  options: CompatibleServiceCallOptions
): Promise<T> {
  const deadline = new AbortController();
  const timer = setTimeout(
    () =>
      deadline.abort(
        new DOMException('The service deadline passed.', 'TimeoutError')
      ),
    options.deadlineMs ?? COMPATIBLE_SERVICE_DEADLINE_MS
  );
  const signal = options.signal
    ? AbortSignal.any([options.signal, deadline.signal])
    : deadline.signal;
  try {
    const response = await fetchCompatibleService(
      endpoint,
      {
        method: request.method,
        headers: authorizedHeaders(accessToken, request.body !== undefined),
        ...(request.body === undefined ? {} : { body: request.body }),
        signal,
      },
      options.fetcher
    );
    expectedStatus(endpoint, response, allowedStatuses);
    return await read(response, signal);
  } finally {
    clearTimeout(timer);
  }
}

function callJson<T>(
  endpoint: DistributionEndpointRefV1,
  accessToken: string,
  method: 'GET' | 'POST',
  body: unknown | undefined,
  allowedStatuses: readonly number[],
  decode: (value: unknown) => T,
  options: CompatibleServiceCallOptions,
  maximumRequestBytes?: number
): Promise<T> {
  const encodedBody = body === undefined ? undefined : JSON.stringify(body);
  if (
    encodedBody !== undefined && maximumRequestBytes !== undefined &&
    new TextEncoder().encode(encodedBody).byteLength > maximumRequestBytes
  ) {
    return Promise.reject(new ProductFeedbackRequestSizeError());
  }
  return callService(
    endpoint,
    accessToken,
    { method, ...(encodedBody === undefined ? {} : { body: encodedBody }) },
    allowedStatuses,
    (response, signal) =>
      decodeCompatibleServiceJson(endpoint, response, decode, signal),
    options
  );
}

function decodeContextLabel(value: unknown): ContextLabelResponseV1 {
  const input = object(value, 'context-label response');
  if (
    input.schemaVersion !== 1 ||
    typeof input.label !== 'string' ||
    input.label.length < 1 ||
    input.label.length > 72 ||
    (input.relationship !== 'same_context' &&
      input.relationship !== 'new_context') ||
    typeof input.confidence !== 'number' ||
    !Number.isFinite(input.confidence) ||
    input.confidence < 0 ||
    input.confidence > 1
  ) {
    throw new TypeError('context-label response is invalid');
  }
  return {
    label: input.label,
    relationship: input.relationship,
    confidence: input.confidence,
  };
}

function decodeConversationSummaries(
  value: unknown
): ConversationSummariesResponseV1 {
  const input = object(value, 'conversation-summaries response');
  if (
    input.schemaVersion !== 1 ||
    !Array.isArray(input.conversations) ||
    input.conversations.length > 8
  ) {
    throw new TypeError('conversation-summaries response is invalid');
  }
  return {
    conversations: input.conversations.map(value => {
      const row = object(value, 'conversation-summaries row');
      if (
        typeof row.key !== 'string' ||
        row.key.length < 1 ||
        row.key.length > 240 ||
        typeof row.title !== 'string' ||
        row.title.length < 1 ||
        row.title.length > 72 ||
        typeof row.summary !== 'string' ||
        row.summary.length < 1 ||
        row.summary.length > 220
      ) {
        throw new TypeError('conversation-summaries row is invalid');
      }
      return { key: row.key, title: row.title, summary: row.summary };
    }),
  };
}

function decodeGoalVisual(
  value: unknown,
  expectedIdentityKey: string
): GoalVisualResponseV1 {
  const input = object(value, 'goal-visual response');
  if (
    input.schemaVersion !== 1 ||
    input.identityKey !== expectedIdentityKey ||
    !GOAL_IDENTITY.test(expectedIdentityKey) ||
    typeof input.dataUrl !== 'string' ||
    input.dataUrl.length > MAX_GOAL_VISUAL_DATA_URL_CHARS ||
    !JPEG_DATA_URL.test(input.dataUrl)
  ) {
    throw new TypeError('goal-visual response is invalid');
  }
  return { identityKey: expectedIdentityKey, dataUrl: input.dataUrl };
}

function decodeProductFeedback(value: unknown): ProductFeedbackResponseV1 {
  const input = object(value, 'product-feedback response');
  if (
    input.schemaVersion !== 1 ||
    typeof input.id !== 'string' ||
    !UUID.test(input.id) ||
    typeof input.duplicate !== 'boolean' ||
    typeof input.attachmentStored !== 'boolean'
  ) {
    throw new TypeError('product-feedback response is invalid');
  }
  return {
    id: input.id,
    duplicate: input.duplicate,
    attachmentStored: input.attachmentStored,
  };
}

function decodeOperatorStatsProfile(
  value: unknown
): OperatorStatsProfileResponseV1 {
  const input = object(value, 'operator-stats profile response');
  if (input.schemaVersion !== 1) {
    throw new TypeError('operator-stats profile response is invalid');
  }
  if (input.profile === null) return { profile: null };
  const profile = object(input.profile, 'operator-stats profile');
  if (
    typeof profile.enabled !== 'boolean' ||
    typeof profile.startedAt !== 'string' ||
    !Number.isFinite(Date.parse(profile.startedAt)) ||
    typeof profile.lastSyncedAt !== 'string' ||
    !Number.isFinite(Date.parse(profile.lastSyncedAt))
  ) {
    throw new TypeError('operator-stats profile response is invalid');
  }
  return {
    profile: {
      enabled: profile.enabled,
      startedAt: profile.startedAt,
      lastSyncedAt: profile.lastSyncedAt,
    },
  };
}

function decodeOperatorStatsPublish(
  value: unknown
): OperatorStatsPublishResponseV1 {
  const input = object(value, 'operator-stats publish response');
  if (
    input.schemaVersion !== 1 ||
    typeof input.handle !== 'string' ||
    input.handle.length > 39 ||
    !Number.isInteger(input.days) ||
    Number(input.days) < 0 ||
    Number(input.days) > MAX_PUBLICATION_DAYS ||
    !Number.isInteger(input.runs) ||
    Number(input.runs) < 0 ||
    Number(input.runs) > MAX_PUBLICATION_RUNS
  ) {
    throw new TypeError('operator-stats publish response is invalid');
  }
  return {
    handle: input.handle,
    days: Number(input.days),
    runs: Number(input.runs),
  };
}

/** Exact production V1 operation used by Electron context-label enrichment. */
export function createContextLabel(
  endpoint: DistributionEndpointRefV1,
  accessToken: string,
  request: ContextLabelRequestV1,
  options: CompatibleServiceCallOptions = {}
): Promise<ContextLabelResponseV1> {
  return callJson(
    endpoint,
    accessToken,
    'POST',
    request,
    [200],
    decodeContextLabel,
    options
  );
}

/** Exact production V1 operation used by the recent-conversation catalog. */
export function summarizeConversations(
  endpoint: DistributionEndpointRefV1,
  accessToken: string,
  request: ConversationSummariesRequestV1,
  options: CompatibleServiceCallOptions = {}
): Promise<ConversationSummariesResponseV1> {
  return callJson(
    endpoint,
    accessToken,
    'POST',
    request,
    [200],
    decodeConversationSummaries,
    options
  );
}

/** Exact production V1 operation used by Electron and the HUD study. */
export function createGoalVisual(
  endpoint: DistributionEndpointRefV1,
  accessToken: string,
  request: GoalVisualRequestV1,
  options: CompatibleServiceCallOptions = {}
): Promise<GoalVisualResponseV1> {
  return callJson(
    endpoint,
    accessToken,
    'POST',
    request,
    [200],
    value => decodeGoalVisual(value, request.identityKey),
    { ...options, deadlineMs: options.deadlineMs ?? GOAL_VISUAL_DEADLINE_MS }
  );
}

/** Exact production V1 operation used by the product-feedback provider. */
export function submitProductFeedback(
  endpoint: DistributionEndpointRefV1,
  accessToken: string,
  request: ProductFeedbackRequestV1,
  options: CompatibleServiceCallOptions = {}
): Promise<ProductFeedbackResponseV1> {
  return callJson(
    endpoint,
    accessToken,
    'POST',
    request,
    [200, 201],
    decodeProductFeedback,
    { deadlineMs: FEEDBACK_REQUEST_DEADLINE_MS, ...options },
    MAX_FEEDBACK_REQUEST_BYTES
  );
}

/**
 * Exact production V1 GET of the feedback capability document. The caller
 * owns the document's shape, so it supplies the decoder.
 */
export function getProductFeedbackCapability<T>(
  endpoint: DistributionEndpointRefV1,
  accessToken: string,
  decode: (value: unknown) => T,
  options: CompatibleServiceCallOptions = {}
): Promise<T> {
  return callJson(endpoint, accessToken, 'GET', undefined, [200], decode, options);
}

/** Exact production V1 GET used by automatic operator-stat publication. */
export function getOperatorStatsProfile(
  endpoint: DistributionEndpointRefV1,
  accessToken: string,
  options: CompatibleServiceCallOptions = {}
): Promise<OperatorStatsProfileResponseV1> {
  return callJson(
    endpoint,
    accessToken,
    'GET',
    undefined,
    [200],
    decodeOperatorStatsProfile,
    options
  );
}

/** Exact production V1 POST used by automatic operator-stat publication. */
export function publishOperatorStats(
  endpoint: DistributionEndpointRefV1,
  accessToken: string,
  request: OperatorStatsPublishPayload,
  options: CompatibleServiceCallOptions = {}
): Promise<OperatorStatsPublishResponseV1> {
  return callJson(
    endpoint,
    accessToken,
    'POST',
    request,
    [200],
    decodeOperatorStatsPublish,
    options
  );
}

/** Exact production V1 DELETE used by the operator-profile removal control. */
export async function disableOperatorStatsProfile(
  endpoint: DistributionEndpointRefV1,
  accessToken: string,
  options: CompatibleServiceCallOptions = {}
): Promise<void> {
  await callService(
    endpoint,
    accessToken,
    { method: 'DELETE' },
    [204],
    async (response, signal) => {
      const contentLength = response.headers.get('content-length');
      if (
        (contentLength !== null && contentLength !== '0') ||
        (await readCompatibleServiceBody(response, signal)).length !== 0
      ) {
        throw new CompatibleServiceProtocolError(
          'invalid_response_body',
          'Compatible service returned a body for a 204 response',
          endpoint.protocolVersion,
          String(endpoint.protocolVersion),
          undefined,
          response.status
        );
      }
    },
    options
  );
}
