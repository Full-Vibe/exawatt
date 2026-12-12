import { createClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { distribution } = vi.hoisted(() => ({
  distribution: {
    account: null as {
      supabaseUrl: string;
      supabaseAnonKey: string;
      recoveryOrigin: string;
    } | null,
  },
}));

vi.mock('@/lib/distribution/resolved', () => ({
  resolvedDistribution: () => distribution,
}));

import { authenticateBearer, lookUpUser } from './authenticated-supabase';
import {
  backendReply,
  supabaseBackend,
  testUser,
} from './supabase-backend.test-support';

describe('authenticateBearer', () => {
  beforeEach(() => {
    distribution.account = {
      supabaseUrl: 'https://account.example.test',
      supabaseAnonKey: 'contract-anon-key',
      recoveryOrigin: 'https://app.example.test',
    };
  });

  it('rejects without any transport when the distribution has no account service', async () => {
    distribution.account = null;
    const backend = supabaseBackend();

    await expect(
      authenticateBearer('token', { fetch: backend.fetch })
    ).resolves.toEqual({ status: 'rejected', reason: 'no-account-service' });
    expect(backend.calls).toEqual([]);
  });

  it('asks only the resolved account contract, with the bearer token', async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://poisoned.example.test';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'poisoned-key';
    const user = testUser();
    const backend = supabaseBackend().user(user);
    const seen: string[] = [];

    const result = await authenticateBearer('token', {
      fetch: (input, init) => {
        seen.push(new Request(input, init).url);
        return backend.fetch(input, init);
      },
    });

    expect(result).toMatchObject({ status: 'ok', user: { id: user.id } });
    expect(seen).toEqual(['https://account.example.test/auth/v1/user']);
    expect(backend.calls[0].headers.get('authorization')).toBe('Bearer token');
    expect(backend.calls[0].headers.get('apikey')).toBe('contract-anon-key');
  });

  it('rejects a token the account service refuses', async () => {
    const backend = supabaseBackend().user(() =>
      backendReply.authError(403, 'bad_jwt', 'invalid JWT')
    );

    await expect(
      authenticateBearer('token', { fetch: backend.fetch })
    ).resolves.toEqual({ status: 'rejected', reason: 'token-refused' });
  });

  it.each([
    ['a timeout', () => backendReply.timeout()],
    ['an unreachable service', () => backendReply.unreachable()],
    ['a 503', () => backendReply.json({ msg: 'upstream down' }, 503)],
    ['a 500', () => backendReply.authError(500, 'unexpected_failure', 'boom')],
    [
      'a rate limit',
      () => backendReply.authError(429, 'over_request_rate_limit', 'slow down'),
    ],
    ['an unreadable answer', () => new Response('<html>', { status: 520 })],
  ])('reports %s as unavailable, never as a refusal', async (_name, answer) => {
    const backend = supabaseBackend().user(answer);

    const result = await authenticateBearer('token', { fetch: backend.fetch });

    expect(result.status).toBe('unavailable');
  });

  it('ends the lookup when the request deadline passes', async () => {
    const backend = supabaseBackend().user(call => backendReply.hang(call));
    const deadline = new AbortController();

    const pending = authenticateBearer('token', {
      fetch: backend.fetch,
      signal: deadline.signal,
    });
    deadline.abort(new DOMException('deadline', 'TimeoutError'));

    await expect(pending).resolves.toMatchObject({ status: 'unavailable' });
  });
});

describe('lookUpUser', () => {
  it('reports a signed-out cookie session as rejected', async () => {
    // No Authorization header and no stored session: supabase-js answers
    // AuthSessionMissingError without calling the network.
    const backend = supabaseBackend();
    const signedOut = createClient('https://supabase.test', 'anon-key', {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: backend.fetch },
    });

    await expect(lookUpUser(signedOut)).resolves.toEqual({
      status: 'rejected',
    });
    expect(backend.calls).toEqual([]);
  });

  it('reports a thrown lookup as unavailable', async () => {
    await expect(
      lookUpUser({
        auth: {
          getUser: async () => {
            throw new Error('unexpected');
          },
        },
      })
    ).resolves.toMatchObject({ status: 'unavailable' });
  });
});
