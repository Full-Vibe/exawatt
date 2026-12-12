/**
 * One bounded machine word for why a server-side call failed, safe to log.
 *
 * Nothing a caller passes in is echoed: a database message can quote a row, an
 * exception message can quote a URL or a token. Only a SQLSTATE, a PostgREST
 * code, an HTTP status, or a fixed word chosen here leaves this function.
 *
 * Three boundaries report failure three ways, and all of them arrive here:
 *
 * - postgrest-js answers a query that never reached the database with a PLAIN
 *   OBJECT `{ code: '', message: 'TimeoutError: ...' }`, not an `Error`. A
 *   classifier that only knows SQLSTATEs and `Error` names calls that
 *   `unknown`, which is how a database timeout stayed anonymous (BUG-363).
 * - storage-js and auth-js answer with `Error` subclasses carrying `status`.
 * - `fetch` rejects with a `DOMException` (`TimeoutError`, `AbortError`) or a
 *   `TypeError`.
 */
type FailureCause = string;

const SQLSTATE = /^[0-9A-Z]{5}$/;
const POSTGREST = /^PGRST\d{3}$/;

function transportWord(text: string): FailureCause | null {
  if (/^TimeoutError\b/.test(text)) return 'timeout';
  if (/^AbortError\b/.test(text)) return 'aborted';
  if (/^(?:TypeError|FetchError)\b/.test(text)) return 'network';
  return null;
}

export function failureCause(cause: unknown): FailureCause {
  return classify(cause, 4);
}

function classify(cause: unknown, depth: number): FailureCause {
  if (depth === 0) return 'unknown';
  if (cause === null || cause === undefined) return 'unknown';
  if (typeof cause !== 'object') return 'unknown';

  const record = cause as {
    code?: unknown;
    name?: unknown;
    message?: unknown;
    status?: unknown;
    originalError?: unknown;
    cause?: unknown;
  };

  if (typeof record.code === 'string') {
    if (SQLSTATE.test(record.code) || POSTGREST.test(record.code)) {
      return record.code;
    }
  }

  const name = typeof record.name === 'string' ? record.name : '';
  if (name === 'TimeoutError') return 'timeout';
  if (name === 'AbortError') return 'aborted';

  // postgrest-js: `{ code: '', message: '<ErrorName>: <text>' }`.
  if (!(cause instanceof Error) && typeof record.message === 'string') {
    const word = transportWord(record.message);
    if (word) return word;
  }

  // storage-js wraps the transport failure; auth-js and storage-js carry the
  // upstream HTTP status.
  if (record.originalError !== undefined) {
    const inner = classify(record.originalError, depth - 1);
    if (inner !== 'unknown') return inner;
  }
  if (
    typeof record.status === 'number' &&
    Number.isInteger(record.status) &&
    record.status >= 100 &&
    record.status <= 599
  ) {
    return `http_${record.status}`;
  }
  if (record.status === 0 || name === 'AuthRetryableFetchError') {
    return 'network';
  }
  if (name === 'TypeError') return 'network';

  if (record.cause !== undefined && record.cause !== cause) {
    const inner = classify(record.cause, depth - 1);
    if (inner !== 'unknown') return inner;
  }
  return 'unknown';
}
