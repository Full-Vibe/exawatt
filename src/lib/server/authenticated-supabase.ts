import {
  createClient,
  isAuthRetryableFetchError,
  type AuthError,
  type SupabaseClient,
  type User,
} from '@supabase/supabase-js';
import { resolvedDistribution } from '@/lib/distribution/resolved';

/**
 * The one place a server path learns who is asking (BUG-363).
 *
 * supabase-js answers `getUser` with `{ user: null, error }` for a refused
 * token AND for an auth service that timed out or returned a 5xx. It does not
 * throw for either. Reading only `user` therefore turned every auth outage
 * into "Unauthorized, do not retry", and a signed-in person's report was
 * refused for good because a lookup was slow.
 *
 * So the answer has three shapes, and a caller cannot get a client without
 * saying what it does for the other two:
 *
 * - `ok`: the account service vouched for this user.
 * - `rejected`: the account service refused the credential (or the
 *   distribution has no account service to ask). Final.
 * - `unavailable`: nobody answered. Retryable, and never a verdict on the
 *   credential.
 */
type UserLookup =
  | { status: 'ok'; user: User }
  | { status: 'rejected' }
  | { status: 'unavailable'; cause: unknown };

export type Authentication =
  | { status: 'ok'; supabase: SupabaseClient; user: User }
  | { status: 'rejected'; reason: 'no-account-service' | 'token-refused' }
  | { status: 'unavailable'; cause: unknown };

/** Every account-service call a request makes is bounded by this. */
export const ACCOUNT_CALL_TIMEOUT_MS = 5_000;

/**
 * A refusal is an answer FROM the account service about the credential: a
 * 4xx. A 408 or 429 is the service declining to answer right now, and a
 * failure with no HTTP status never reached it.
 */
function isRefusal(error: AuthError): boolean {
  if (isAuthRetryableFetchError(error)) return false;
  const status = error.status;
  return (
    typeof status === 'number' &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
  );
}

function classifyUserLookup(result: {
  data: { user: User | null };
  error: AuthError | null;
}): UserLookup {
  if (result.error) {
    return isRefusal(result.error)
      ? { status: 'rejected' }
      : { status: 'unavailable', cause: result.error };
  }
  if (result.data.user) return { status: 'ok', user: result.data.user };
  // No user and no error is not something the account service says. Treat it
  // as no answer rather than inventing a refusal.
  return {
    status: 'unavailable',
    cause: new Error('account lookup was empty'),
  };
}

/**
 * Ask the account service who holds this client's credential. With `token`
 * the bearer is verified; without it the client's cookie session is.
 */
export async function lookUpUser(
  supabase: { auth: Pick<SupabaseClient['auth'], 'getUser'> },
  token?: string
): Promise<UserLookup> {
  try {
    return classifyUserLookup(await supabase.auth.getUser(token));
  } catch (cause) {
    return { status: 'unavailable', cause };
  }
}

/**
 * Bound one account-service call, and end it early when the request's own
 * deadline passes: a route that has already answered must not keep writing.
 */
export function boundedFetch(
  fetchImpl: typeof fetch,
  timeoutMs: number,
  deadline?: AbortSignal
): typeof fetch {
  return (input, init) => {
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (deadline) signals.push(deadline);
    if (init?.signal) signals.push(init.signal);
    return fetchImpl(input, {
      ...init,
      signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals),
    });
  };
}

export interface AuthenticateOptions {
  /** The request's deadline; aborts every call the returned client makes. */
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

export async function authenticateBearer(
  token: string,
  options: AuthenticateOptions = {}
): Promise<Authentication> {
  const account = resolvedDistribution().account;
  if (!account) return { status: 'rejected', reason: 'no-account-service' };
  const supabase = createClient(account.supabaseUrl, account.supabaseAnonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      headers: { Authorization: `Bearer ${token}` },
      fetch: boundedFetch(
        options.fetch ?? fetch,
        ACCOUNT_CALL_TIMEOUT_MS,
        options.signal
      ),
    },
  });
  const lookup = await lookUpUser(supabase, token);
  if (lookup.status === 'ok') {
    return { status: 'ok', supabase, user: lookup.user };
  }
  return lookup.status === 'rejected'
    ? { status: 'rejected', reason: 'token-refused' }
    : lookup;
}

export function bearerToken(request: Request): string | null {
  const authorization = request.headers.get('authorization') ?? '';
  if (!authorization.startsWith('Bearer ')) return null;
  return authorization.slice('Bearer '.length).trim() || null;
}
