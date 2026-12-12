import type { Session, UserIdentity } from '@supabase/supabase-js';
import { COMPATIBLE_SERVICE_DEADLINE_MS } from '@exawatt/core/distribution';
import { operatorStatsHttpStatus } from '@exawatt/core';
import type { createOptionalClient } from '@/lib/supabase/client';

type Client = ReturnType<typeof createOptionalClient>;

/** A failed check never authorizes starting a link or reporting sign-out. */
export type AccountLookup<T> =
  | { status: 'found'; value: T }
  | { status: 'absent' }
  | { status: 'failed'; httpStatus: number | null; timedOut?: boolean };

/** Supabase has no signal for these operations. Only the winner may act on
 * the result. A late response cannot start a link or update the panel. */
export async function boundedAccountCall<T>(
  call: () => Promise<T>
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      call(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new DOMException('Account request timed out', 'TimeoutError')
            ),
          COMPATIBLE_SERVICE_DEADLINE_MS
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function lookupAccount<T>(
  read: () => Promise<AccountLookup<T>>
): Promise<AccountLookup<T>> {
  try {
    return await boundedAccountCall(read);
  } catch (cause) {
    return {
      status: 'failed',
      httpStatus: null,
      timedOut: cause instanceof DOMException && cause.name === 'TimeoutError',
    };
  }
}

export function readSession(client: Client): Promise<AccountLookup<Session>> {
  return lookupAccount<Session>(async () => {
    if (!client) return { status: 'absent' };
    const { data, error } = await client.auth.getSession();
    if (error || !data || data.session === undefined) {
      return {
        status: 'failed',
        httpStatus: operatorStatsHttpStatus(error?.status),
      };
    }
    return data.session
      ? { status: 'found', value: data.session }
      : { status: 'absent' };
  });
}

export function readGithub(
  client: Client
): Promise<AccountLookup<UserIdentity>> {
  return lookupAccount<UserIdentity>(async () => {
    if (!client) return { status: 'absent' };
    const { data, error } = await client.auth.getUserIdentities();
    if (error || !Array.isArray(data?.identities)) {
      return {
        status: 'failed',
        httpStatus: operatorStatsHttpStatus(error?.status),
      };
    }
    const github = data.identities.find(
      identity => identity.provider === 'github'
    );
    return github ? { status: 'found', value: github } : { status: 'absent' };
  });
}
