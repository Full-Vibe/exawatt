/**
 * ENG-035 — the schedule and the coalesced live executor, in a window.
 *
 * The schedule (launch delay, six-hour interval, flip-on trigger) exists only
 * on the desktop surface, and every overlapping trigger joins one in-flight
 * sync so nothing can double-post.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OPERATOR_STATS_LAUNCH_SYNC_DELAY_MS,
  OPERATOR_STATS_SYNC_DEADLINE_MS,
  OPERATOR_STATS_SYNC_INTERVAL_MS,
  __resetOperatorStatsSyncForTests,
  hydrateOperatorStatsSyncState,
  readOperatorStatsSyncState,
  removeOperatorStatsProfile,
  runOperatorStatsSync,
  startOperatorStatsAutoSync,
} from './auto-sync';
import {
  installBridgeDouble,
  removeBridgeDouble,
} from '@/test-support/desktop-bridge-double';
import type {
  OperatorStatsPublicationPlan,
  OperatorStatsSyncEvent,
} from '@exawatt/core';
import { COMPATIBLE_SERVICE_DEADLINE_MS } from '@exawatt/core/distribution';
import type {
  ExawattSettings,
  SettingsRead,
  OperatorProfileStateUpdate,
} from '@exawatt/core/desktop-bridge';
import { readySettings } from '@/test-support/settings-read';

const { supabaseClient, distributionState, createOptionalClient } = vi.hoisted(
  () => ({
    supabaseClient: { current: null as unknown },
    distributionState: { current: null as unknown },
    createOptionalClient: vi.fn(() => supabaseClient.current),
  })
);

vi.mock('@/lib/supabase/client', () => ({
  createOptionalClient,
}));

vi.mock('@/lib/distribution/resolved', () => ({
  resolvedDistribution: () => distributionState.current,
}));

const OPERATOR_STATS_URL = 'https://services.example.test/operator-stats';

function distribution(
  operatorStats: object | null = {
    url: OPERATOR_STATS_URL,
    protocolVersion: 1,
  }
) {
  return {
    schemaVersion: 1,
    brand: null,
    account: operatorStats
      ? {
          supabaseUrl: 'https://account.example.test',
          supabaseAnonKey: 'public-anon-key',
          recoveryOrigin: 'https://app.example.test',
        }
      : null,
    services: {
      productFeedback: null,
      operatorStats,
      projects: null,
      preferences: null,
      accountData: null,
    },
    enrichment: {
      contextLabels: null,
      conversationSummaries: null,
      goalVisuals: null,
    },
    analytics: null,
    updates: null,
  };
}

const SESSION = {
  access_token: 'header.payload.signature',
  user: { id: 'user-1' },
};

const GITHUB = {
  provider: 'github',
  identity_data: { user_name: 'operator', full_name: 'The Operator' },
};

const PLAN: OperatorStatsPublicationPlan = {
  derivation: 2,
  coverage: { from: '2026-08-10', through: '2026-08-16' },
  publications: [
    {
      schemaVersion: 2,
      consentVersion: 1,
      enabled: true,
      timezone: 'America/Los_Angeles',
      coverage: { from: '2026-08-10', through: '2026-08-16' },
      days: [],
      runs: [],
    },
  ],
  excluded: [],
  receiptsOmitted: 0,
  totals: { runs: 0, agentMs: 0, normalizedTokens: 0 },
};

function serviceResponse(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { 'Exawatt-Service-Version': '1' },
  });
}

const PUBLISH_RESPONSE = {
  schemaVersion: 1,
  handle: 'operator',
  days: 0,
  runs: 0,
};

function installBridge(
  options: { autoPublish?: boolean; startedAt?: boolean } = {}
) {
  let settings: ExawattSettings =
    options.autoPublish === undefined
      ? {}
      : {
          operatorProfile: {
            autoPublish: options.autoPublish,
            ...(options.autoPublish && options.startedAt !== false
              ? { startedAt: '2026-08-10T00:00:00.000Z' }
              : {}),
          },
        };
  const listeners = new Set<(next: SettingsRead) => void>();
  const plan = vi.fn(async () => PLAN);
  const record = vi.fn(async (event: OperatorStatsSyncEvent) => {
    const current = settings.operatorProfile ?? { autoPublish: false };
    settings = {
      ...settings,
      operatorProfile:
        event.kind === 'published'
          ? {
              ...current,
              lastSyncedAt: event.at,
              profileEnabled: true,
              publishedThrough: event.coverage.through,
            }
          : {
              ...current,
              lastFailure: {
                at: event.at,
                failure: event.failure,
                retryable: event.retryable,
                code: event.code,
              },
            },
    };
    for (const listener of listeners) listener(readySettings(settings));
    return settings;
  });
  const bridge = {
    platform: 'darwin',
    operatorStats: { plan, record },
    settings: {
      get: vi.fn(async () => readySettings(settings)),
      onChanged: vi.fn((handler: (next: SettingsRead) => void) => {
        listeners.add(handler);
        return () => listeners.delete(handler);
      }),
      setOperatorAutoPublish: vi.fn(async (autoPublish: boolean) => {
        settings = {
          ...settings,
          operatorProfile: { ...settings.operatorProfile, autoPublish },
        };
        for (const listener of listeners) listener(readySettings(settings));
        return settings;
      }),
      recordOperatorProfileState: vi.fn(
        async (state: OperatorProfileStateUpdate) => {
          // Main refuses this write when no preference was ever recorded.
          if (!settings.operatorProfile) {
            throw new Error('Publishing preference is unavailable');
          }
          settings = {
            ...settings,
            operatorProfile: { ...settings.operatorProfile, ...state },
          };
          for (const listener of listeners) listener(readySettings(settings));
          return settings;
        }
      ),
    },
  };
  installBridgeDouble(bridge);
  return {
    plan,
    record,
    settings: bridge.settings,
    emit(next: ExawattSettings) {
      settings = next;
      for (const listener of listeners) listener(readySettings(next));
    },
  };
}

function installSupabase() {
  const client = {
    auth: {
      // supabase-js answers `{ data, error }` and does not throw.
      getSession: vi.fn(
        async (): Promise<{
          data: { session: typeof SESSION | null };
          error: { message: string; status?: number } | null;
        }> => ({ data: { session: SESSION }, error: null })
      ),
      getUserIdentities: vi.fn(
        async (): Promise<{
          data: { identities: (typeof GITHUB)[] } | null;
          error: { message: string; status?: number } | null;
        }> => ({ data: { identities: [GITHUB] }, error: null })
      ),
    },
  };
  supabaseClient.current = client;
  return client;
}

beforeEach(() => {
  distributionState.current = distribution();
  createOptionalClient.mockClear();
  window.localStorage.clear();
});

afterEach(() => {
  __resetOperatorStatsSyncForTests();
  supabaseClient.current = null;
  removeBridgeDouble();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('runOperatorStatsSync', () => {
  it('does not advance the publication time for an empty plan', async () => {
    const { plan, record } = installBridge({ autoPublish: true });
    installSupabase();
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const lastSyncedAt = '2026-01-01T00:00:00.000Z';
    hydrateOperatorStatsSyncState({ lastSyncedAt });
    plan.mockResolvedValueOnce({ ...PLAN, coverage: null, publications: [] });

    expect(await runOperatorStatsSync()).toEqual({
      outcome: 'no-publication',
      failure: null,
      snapshot: null,
    });
    expect(readOperatorStatsSyncState()).toMatchObject({
      lastOutcome: 'no-publication',
      lastSyncedAt: Date.parse(lastSyncedAt),
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('drains the active POST before removal and suppresses the backlog and new syncs', async () => {
    vi.useFakeTimers();
    const { plan, record, settings } = installBridge({ autoPublish: true });
    installSupabase();
    plan.mockResolvedValueOnce({
      ...PLAN,
      publications: [...PLAN.publications, ...PLAN.publications],
    });
    let finish!: (response: Response) => void;
    const post = new Promise<Response>(resolve => {
      finish = resolve;
    });
    const fetcher = vi.fn<typeof fetch>(() => post);
    vi.stubGlobal('fetch', fetcher);
    const active = runOperatorStatsSync();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(1);

    const disable = vi.fn(async () => {});
    const removal = removeOperatorStatsProfile(disable);
    await vi.advanceTimersByTimeAsync(0);
    expect(settings.setOperatorAutoPublish).toHaveBeenCalledWith(false);
    expect(disable).not.toHaveBeenCalled();
    expect((await runOperatorStatsSync()).outcome).toBe('paused');
    finish(serviceResponse(PUBLISH_RESPONSE));
    expect((await active).outcome).toBe('paused');
    expect(await removal).toBe('removed');
    expect(record).toHaveBeenCalledBefore(disable);
    expect(disable).toHaveBeenCalledBefore(settings.recordOperatorProfileState);
    expect((await runOperatorStatsSync()).outcome).toBe('paused');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('rejects a stale enabled reply while removal is draining a preflight read', async () => {
    vi.useFakeTimers();
    const { settings } = installBridge({ autoPublish: true });
    installSupabase();
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const enabled = await settings.get();
    let reply!: (read: SettingsRead) => void;
    const pending = new Promise<SettingsRead>(resolve => {
      reply = resolve;
    });
    settings.get
      .mockResolvedValueOnce(enabled)
      .mockResolvedValueOnce(enabled)
      .mockImplementationOnce(() => pending);
    const active = runOperatorStatsSync();
    await vi.advanceTimersByTimeAsync(0);
    const disable = vi.fn(async () => {});
    const removal = removeOperatorStatsProfile(disable);
    reply(enabled);
    expect((await active).outcome).toBe('paused');
    expect(await removal).toBe('removed');
    expect(disable).toHaveBeenCalledTimes(1);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('does not remove if the saved pause cannot be confirmed', async () => {
    const { settings } = installBridge({ autoPublish: true });
    settings.get.mockResolvedValueOnce({ status: 'unreadable' });
    const disable = vi.fn(async () => {});
    expect(await removeOperatorStatsProfile(disable)).toBe('pause-failed');
    expect(disable).not.toHaveBeenCalled();
    expect(settings.recordOperatorProfileState).not.toHaveBeenCalled();
  });

  it('coalesces overlapping triggers into exactly one plan and one post', async () => {
    const { plan } = installBridge({ autoPublish: true });
    installSupabase();
    const fetchSpy = vi.fn<typeof fetch>(async () =>
      serviceResponse(PUBLISH_RESPONSE)
    );
    vi.stubGlobal('fetch', fetchSpy);

    const first = runOperatorStatsSync();
    const second = runOperatorStatsSync();
    expect(second).toBe(first);
    expect(readOperatorStatsSyncState().phase).toBe('syncing');

    const [a, b] = await Promise.all([first, second]);
    expect(a.outcome).toBe('synced');
    expect(b).toBe(a);
    expect(plan).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      OPERATOR_STATS_URL,
      expect.objectContaining({ method: 'POST' })
    );
    expect(
      new Headers(fetchSpy.mock.calls[0][1]?.headers).get(
        'Exawatt-Service-Version'
      )
    ).toBe('1');

    const state = readOperatorStatsSyncState();
    expect(state.phase).toBe('idle');
    expect(state.lastOutcome).toBe('synced');
    expect(state.lastSyncedAt).not.toBeNull();
  });

  // BUG-164: the refusal is remembered where the next launch reads it.
  it('records a refused publication durably and surfaces it as the status', async () => {
    const { record } = installBridge({ autoPublish: true });
    installSupabase();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(
          {
            type: 'about:blank',
            title: 'Invalid request',
            status: 400,
            code: 'invalid_request',
            detail: 'private text https://private.example/?token=private_token',
            retryable: false,
            schemaVersion: 1,
          },
          {
            status: 400,
            headers: {
              'Exawatt-Service-Version': '1',
              'Content-Type': 'application/problem+json',
            },
          }
        )
      )
    );

    const result = await runOperatorStatsSync();

    expect(result).toMatchObject({ outcome: 'failed', failure: 'rejected' });
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'failed',
        failure: 'rejected',
        retryable: false,
        detail: 'problem reading',
      })
    );
    expect(readOperatorStatsSyncState()).toMatchObject({
      lastOutcome: 'failed',
      lastFailure: 'rejected',
    });
  });

  // BUG-356 (8.5): supabase-js reports an auth-service failure as
  // `{ data, error }`. Read without `error`, it was "signed out" or "not
  // linked", nothing was recorded, and the panel kept its old "Up to date".
  it.each([
    [
      'session',
      (client: ReturnType<typeof installSupabase>) =>
        client.auth.getSession.mockResolvedValue({
          data: { session: null },
          error: { message: 'Failed to fetch' },
        }),
    ],
    [
      'identity',
      (client: ReturnType<typeof installSupabase>) =>
        client.auth.getUserIdentities.mockResolvedValue({
          data: null,
          error: { message: 'Service unavailable', status: 503 },
        }),
    ],
  ] as const)(
    'a failed %s lookup is a recorded failed sync, never signed out or unlinked',
    async (_step, fail) => {
      const { record, plan } = installBridge({ autoPublish: true });
      fail(installSupabase());
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      const result = await runOperatorStatsSync();

      expect(result).toMatchObject({ outcome: 'failed', failure: 'account' });
      expect(record).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ kind: 'failed', failure: 'account' })
      );
      expect(readOperatorStatsSyncState()).toMatchObject({
        phase: 'idle',
        lastOutcome: 'failed',
        lastFailure: 'account',
      });
      expect(plan).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    }
  );

  it.each(['session', 'identity'] as const)(
    'keeps %s network failures recordable without Supabase prose',
    async step => {
      const { record } = installBridge({ autoPublish: true });
      const { auth } = installSupabase();
      const error = {
        status: 0,
        message: 'private text https://private.example/?token=private_token',
      };
      if (step === 'session')
        auth.getSession.mockResolvedValue({ data: { session: null }, error });
      else auth.getUserIdentities.mockResolvedValue({ data: null, error });

      await runOperatorStatsSync();

      expect(record).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          failure: 'account',
          status: null,
          detail: step,
        })
      );
      expect(JSON.stringify(record.mock.calls)).not.toContain('private');
    }
  );

  it.each(['initial', 'before posting'] as const)(
    'records an unreadable preference (%s) without uploading',
    async step => {
      const { settings, record } = installBridge({ autoPublish: true });
      installSupabase();
      const fetcher = vi.fn();
      vi.stubGlobal('fetch', fetcher);
      if (step === 'before posting') {
        const current = await settings.get();
        settings.get
          .mockResolvedValueOnce(current)
          .mockResolvedValueOnce(current);
      }
      settings.get.mockRejectedValueOnce(new Error('private settings error'));
      hydrateOperatorStatsSyncState({
        lastSyncedAt: '2026-01-01T00:00:00.000Z',
      });

      expect(await runOperatorStatsSync()).toMatchObject({
        outcome: 'failed',
        failure: 'local-state',
      });
      expect(readOperatorStatsSyncState().lastOutcome).toBe('failed');
      expect(fetcher).not.toHaveBeenCalled();
      expect(record).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          failure: 'local-state',
          detail: 'preference',
        })
      );
    }
  );

  it('ignores an old timeout reply and stale broadcast after a newer sync succeeds', async () => {
    vi.useFakeTimers();
    const { record, plan } = installBridge({ autoPublish: true });
    installSupabase();
    vi.stubGlobal('fetch', async () => serviceResponse(PUBLISH_RESPONSE));
    plan.mockImplementationOnce(() => new Promise(() => undefined));
    let reply!: (settings: ExawattSettings) => void;
    const pending = new Promise<ExawattSettings>(resolve => {
      reply = resolve;
    });
    record.mockImplementationOnce(() => pending);
    const first = runOperatorStatsSync();
    await vi.advanceTimersByTimeAsync(OPERATOR_STATS_SYNC_DEADLINE_MS);
    expect((await first).failure).toBe('timeout');
    const stale = {
      autoPublish: true,
      lastSyncedAt: '2026-01-01T00:00:00.000Z',
      lastFailure: {
        at: new Date().toISOString(),
        failure: 'timeout' as const,
        code: null,
        retryable: true,
      },
    };
    vi.advanceTimersByTime(1);
    expect((await runOperatorStatsSync()).outcome).toBe('synced');
    const current = readOperatorStatsSyncState();
    reply({ operatorProfile: stale });
    await pending;
    expect(readOperatorStatsSyncState()).toEqual(current);
    hydrateOperatorStatsSyncState(stale);
    expect(readOperatorStatsSyncState()).toEqual(current);
  });

  it('a real signed-out answer is still signed out, with nothing recorded', async () => {
    const { record } = installBridge({ autoPublish: true });
    installSupabase().auth.getSession.mockResolvedValue({
      data: { session: null },
      error: null,
    });

    expect((await runOperatorStatsSync()).outcome).toBe('signed-out');
    expect(record).not.toHaveBeenCalled();
  });

  // BUG-356 (8.4): one step that never answers used to hold "Syncing…" and
  // the disabled Sync now button for the life of the window.
  it('lets go of a sync whose step never answers, records where it stopped, and can sync again', async () => {
    vi.useFakeTimers();
    const { record, plan } = installBridge({ autoPublish: true });
    installSupabase();
    plan.mockImplementationOnce(() => new Promise(() => undefined));
    const fetchSpy = vi.fn<typeof fetch>(async () =>
      serviceResponse(PUBLISH_RESPONSE)
    );
    vi.stubGlobal('fetch', fetchSpy);

    const stuck = runOperatorStatsSync();
    await vi.advanceTimersByTimeAsync(OPERATOR_STATS_SYNC_DEADLINE_MS - 1);
    expect(readOperatorStatsSyncState().phase).toBe('syncing');
    await vi.advanceTimersByTimeAsync(1);

    expect(await stuck).toMatchObject({
      outcome: 'failed',
      failure: 'timeout',
    });
    expect(readOperatorStatsSyncState()).toMatchObject({
      phase: 'idle',
      lastOutcome: 'failed',
      lastFailure: 'timeout',
    });
    expect(record).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        kind: 'failed',
        failure: 'timeout',
        detail: expect.stringContaining('plan'),
      })
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    const next = runOperatorStatsSync();
    expect(next).not.toBe(stuck);
    expect((await next).outcome).toBe('synced');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives every hosted call of a sync the client deadline', async () => {
    vi.useFakeTimers();
    const { record } = installBridge({ autoPublish: true });
    installSupabase();
    // The publication is sent and no response ever comes.
    vi.stubGlobal(
      'fetch',
      (_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason),
            { once: true }
          );
        })
    );

    const sync = runOperatorStatsSync();
    await vi.advanceTimersByTimeAsync(COMPATIBLE_SERVICE_DEADLINE_MS);

    expect(await sync).toMatchObject({ outcome: 'failed', failure: 'network' });
    expect(record).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        kind: 'failed',
        failure: 'network',
        retryable: true,
        detail: expect.stringContaining('timeout'),
      })
    );
    expect(readOperatorStatsSyncState().phase).toBe('idle');
  });

  it('keeps a failure whose record could not be written until a later success', async () => {
    const { record, emit, settings } = installBridge({ autoPublish: true });
    installSupabase();
    record.mockRejectedValueOnce(new Error('main is not answering'));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      })
    );

    await runOperatorStatsSync();
    // Any unrelated settings change arrives with the old successful sync and
    // no failure on record.
    emit({
      ...(await settings.get()),
      operatorProfile: {
        autoPublish: true,
        startedAt: '2026-08-10T00:00:00.000Z',
        lastSyncedAt: '2026-08-11T00:00:00.000Z',
      },
    });

    expect(readOperatorStatsSyncState()).toMatchObject({
      lastOutcome: 'failed',
      lastFailure: 'network',
    });
  });

  it('is a paused no-op end to end when the preference is absent', async () => {
    const { plan } = installBridge(); // no operatorProfile key at all
    installSupabase();
    const fetchSpy = vi.fn(async () => serviceResponse(PUBLISH_RESPONSE));
    vi.stubGlobal('fetch', fetchSpy);

    const result = await runOperatorStatsSync();

    expect(result.outcome).toBe('paused');
    expect(plan).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reports unavailable on surfaces without the desktop bridge', async () => {
    const result = await runOperatorStatsSync();
    expect(result.outcome).toBe('unavailable');
  });

  it('is unavailable before account auth, local plan, or fetch when the service is null', async () => {
    distributionState.current = distribution(null);
    const { plan } = installBridge({ autoPublish: true });
    const client = installSupabase();
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const result = await runOperatorStatsSync();

    expect(result.outcome).toBe('unavailable');
    expect(createOptionalClient).not.toHaveBeenCalled();
    expect(client.auth.getSession).not.toHaveBeenCalled();
    expect(client.auth.getUserIdentities).not.toHaveBeenCalled();
    expect(plan).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('runs again after a finished sync rather than reusing the settled promise', async () => {
    const { plan } = installBridge({ autoPublish: true });
    installSupabase();
    const fetchSpy = vi.fn(async () => serviceResponse(PUBLISH_RESPONSE));
    vi.stubGlobal('fetch', fetchSpy);

    await runOperatorStatsSync();
    await runOperatorStatsSync();

    expect(plan).toHaveBeenCalledTimes(2);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('uses the configured endpoint for owner GET and aggregate POST', async () => {
    installBridge({ autoPublish: true, startedAt: false });
    installSupabase();
    const fetchSpy = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) =>
        serviceResponse(
          init?.method === 'GET'
            ? { schemaVersion: 1, profile: null }
            : PUBLISH_RESPONSE
        )
    );
    vi.stubGlobal('fetch', fetchSpy);

    const result = await runOperatorStatsSync();

    expect(result.outcome).toBe('synced');
    expect(fetchSpy.mock.calls).toEqual([
      [OPERATOR_STATS_URL, expect.objectContaining({ method: 'GET' })],
      [OPERATOR_STATS_URL, expect.objectContaining({ method: 'POST' })],
    ]);
    for (const [, init] of fetchSpy.mock.calls) {
      expect(new Headers(init?.headers).get('Exawatt-Service-Version')).toBe(
        '1'
      );
    }
  });
});

describe('startOperatorStatsAutoSync', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not schedule anything without the desktop bridge', () => {
    const run = vi.fn(async () => ({
      outcome: 'synced' as const,
      snapshot: null,
      failure: null,
    }));

    expect(startOperatorStatsAutoSync(run)).toBeNull();

    vi.advanceTimersByTime(OPERATOR_STATS_SYNC_INTERVAL_MS * 2);
    expect(run).not.toHaveBeenCalled();
  });

  it('does not schedule or read settings when the service is null', () => {
    distributionState.current = distribution(null);
    const { settings } = installBridge({ autoPublish: true });
    const run = vi.fn(async () => ({
      outcome: 'synced' as const,
      snapshot: null,
      failure: null,
    }));

    expect(startOperatorStatsAutoSync(run)).toBeNull();
    vi.advanceTimersByTime(OPERATOR_STATS_SYNC_INTERVAL_MS * 2);

    expect(settings.get).not.toHaveBeenCalled();
    expect(settings.onChanged).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('runs once well past launch, then on the long interval', () => {
    installBridge({ autoPublish: true });
    const run = vi.fn(async () => ({
      outcome: 'synced' as const,
      snapshot: null,
      failure: null,
    }));

    const stop = startOperatorStatsAutoSync(run);
    expect(stop).not.toBeNull();

    // Delayed past startup: nothing competes with launch.
    vi.advanceTimersByTime(OPERATOR_STATS_LAUNCH_SYNC_DELAY_MS - 1);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(OPERATOR_STATS_SYNC_INTERVAL_MS);
    expect(run).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(OPERATOR_STATS_SYNC_INTERVAL_MS);
    expect(run).toHaveBeenCalledTimes(3);

    stop?.();
    vi.advanceTimersByTime(OPERATOR_STATS_SYNC_INTERVAL_MS * 3);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('ignores startup hydration overtaken by removal and still reacts to re-enabling', async () => {
    const { settings, emit } = installBridge({ autoPublish: true });
    let reply!: (read: SettingsRead) => void;
    settings.get.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          reply = resolve;
        })
    );
    const run = vi.fn(async () => ({
      outcome: 'synced' as const,
      snapshot: null,
      failure: null,
    }));
    const stop = startOperatorStatsAutoSync(run);
    emit({ operatorProfile: { autoPublish: false, profileEnabled: false } });
    reply(
      readySettings({
        operatorProfile: {
          autoPublish: true,
          profileEnabled: true,
          lastSyncedAt: '2026-01-01T00:00:00.000Z',
        },
      })
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(readOperatorStatsSyncState().lastSyncedAt).toBeNull();
    expect(run).not.toHaveBeenCalled();
    emit({ operatorProfile: { autoPublish: true } });
    expect(run).toHaveBeenCalledTimes(1);
    stop?.();
  });

  it('syncs the moment the preference flips on, from any surface', async () => {
    const { emit } = installBridge({ autoPublish: false });
    const run = vi.fn(async () => ({
      outcome: 'synced' as const,
      snapshot: null,
      failure: null,
    }));

    const stop = startOperatorStatsAutoSync(run);
    await vi.advanceTimersByTimeAsync(0); // settle the initial preference read

    emit({ operatorProfile: { autoPublish: true } });
    expect(run).toHaveBeenCalledTimes(1);

    // Repeated broadcasts of the same on-state are not new triggers.
    emit({ operatorProfile: { autoPublish: true } });
    expect(run).toHaveBeenCalledTimes(1);

    // Turning it off schedules nothing — paused means paused.
    emit({ operatorProfile: { autoPublish: false } });
    expect(run).toHaveBeenCalledTimes(1);

    emit({ operatorProfile: { autoPublish: true } });
    expect(run).toHaveBeenCalledTimes(2);
    stop?.();
  });
});
