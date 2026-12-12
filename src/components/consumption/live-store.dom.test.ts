/**
 * ENG-008 E5 — the live store against a faked preload bridge: unavailable
 * without the bridge (the web fallback path), ready with joined fleet
 * identity once a snapshot lands, and revision-gated refetching so stale
 * notifications never cause a pull.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  emptyLiveConsumptionSnapshot,
  localLogAssurance,
  type ConsumptionSample,
  type ConsumptionUpdatedEvent,
  type LiveConsumptionSnapshot,
} from '@exawatt/core';
import { gridRows } from '@/app/usage/derive';
import {
  getLiveConsumption,
  resetLiveConsumptionForTests,
  subscribeLiveConsumption,
} from './live-store';
import {
  installBridgeDouble,
  ptySessionInfo,
  removeBridgeDouble,
  unansweredBridgeCall,
} from '@/test-support/desktop-bridge-double';
import type {
  ClosedSessionEntry,
  PtySessionInfo,
} from '@exawatt/core/desktop-bridge';

const NOW = Date.now();
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

function codexSample(
  providerSessionId: string,
  atMs: number
): ConsumptionSample {
  return {
    at: iso(atMs),
    source: 'codex',
    model: 'gpt-5.3-codex',
    effort: null,
    providerSessionId,
    cwd: '/Users/op/Code/exawatt',
    gitBranch: null,
    usage: {
      inputTokens: 1_000,
      cacheReadTokens: 40_000,
      cacheWriteTokens: 4_000,
      outputTokens: 2_500,
      reasoningTokens: 1_500,
      webSearches: 0,
      webFetches: 0,
    },
    assurance: localLogAssurance('codex'),
    idempotencyKey: `${providerSessionId}:${atMs}`,
    contextWindow: 272_000,
    sourceFile: null,
    delegation: null,
    entrypoint: 'codex-tui',
  };
}

function readySnapshot(): LiveConsumptionSnapshot {
  const snapshot = emptyLiveConsumptionSnapshot(NOW);
  snapshot.scanState = {
    phase: 'idle',
    progress: null,
    lastScanAt: iso(NOW - 2 * 60_000),
    corpusBytes: 1_000,
    firstScanComplete: true,
    revision: 1,
    cancelled: false,
  };
  snapshot.samples = [
    codexSample('prov-1', NOW - 2 * HOUR),
    codexSample('prov-1', NOW - 1 * HOUR),
  ];
  snapshot.sessionIdentities = [
    {
      source: 'codex',
      providerSessionId: 'prov-1',
      durableSessionId: 'durable-1',
      cwd: '/Users/op/Code/exawatt',
    },
  ];
  return snapshot;
}

interface FakeBridge {
  snapshotCalls: number;
  pushUpdate: (event: ConsumptionUpdatedEvent) => void;
}

function installFakeBridge(
  snapshot: LiveConsumptionSnapshot,
  reportBridgeFailure = vi.fn(async () => {})
): FakeBridge {
  const fake: FakeBridge = { snapshotCalls: 0, pushUpdate: () => {} };
  const handlers = new Set<(event: ConsumptionUpdatedEvent) => void>();
  fake.pushUpdate = event => {
    for (const h of handlers) h(event);
  };
  installBridgeDouble({
    app: { reportBridgeFailure },
    consumption: {
      snapshot: async () => {
        fake.snapshotCalls += 1;
        return snapshot;
      },
      rescan: async () => {},
      cancelScan: async () => {},
      onUpdated: (handler: (event: ConsumptionUpdatedEvent) => void) => {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
    },
    pty: {
      list: async () => [
        ptySessionInfo({
          id: 'pty-1',
          durableSessionId: 'durable-1',
          harness: 'codex',
          title: 'worktree bootstrap',
          cwd: '/Users/op/Code/exawatt',
          projectDir: '/Users/op/Code/exawatt',
          projectName: 'exawatt',
          startedAt: NOW - 3 * HOUR,
          lastDataAt: NOW,
          harnessSessionId: 'prov-1',
        }),
      ],
      closedSessions: async () => [],
    },
    workspace: {
      load: async () => ({
        projects: [
          {
            dir: '/Users/op/Code/exawatt',
            name: 'exawatt',
            color: '#19E6FF',
            tabs: [],
          },
        ],
      }),
      onChanged: () => () => {},
    },
  });
  return fake;
}

afterEach(() => {
  resetLiveConsumptionForTests();
  removeBridgeDouble();
  vi.useRealTimers();
});

describe('live store', () => {
  it('is permanently unavailable without the bridge (web fallback path)', () => {
    const a = getLiveConsumption();
    expect(a.status).toBe('unavailable');
    expect(a.view).toBeNull();
    // referential stability for useSyncExternalStore
    expect(getLiveConsumption()).toBe(a);
  });

  it('serves an honest empty pending view, then the joined live view', async () => {
    const fake = installFakeBridge(readySnapshot());
    const off = subscribeLiveConsumption(() => {});
    // synchronously: a pending EMPTY live view — never demo numbers
    const before = getLiveConsumption();
    expect(before.status === 'pending' || before.status === 'ready').toBe(true);
    if (before.status === 'pending') {
      expect(before.view?.workspace.sessionCount).toBe(0);
    }
    await vi.waitFor(() => expect(getLiveConsumption().status).toBe('ready'));
    const state = getLiveConsumption();
    // fleet identity joined: the session carries its workspace title
    const rows = gridRows(state.view!);
    expect(rows).toHaveLength(1);
    expect(rows[0].identified).toBe(true);
    expect(rows[0].title).toBe('worktree bootstrap');
    expect(rows[0].projectName).toBe('exawatt');
    // burn is exported for the entity carriers by provider id
    expect(state.burnByProviderId.get('prov-1')?.rawTokens).toBeGreaterThan(0);
    expect(state.scan?.firstScanComplete).toBe(true);
    expect(fake.snapshotCalls).toBe(1);
    off();
  });

  it('reports a failed projection once until a complete view is built', async () => {
    vi.useFakeTimers();
    const report = vi.fn(async () => {});
    const fake = installFakeBridge(readySnapshot(), report);
    const off = subscribeLiveConsumption(() => {});
    const malformed = { ...readySnapshot(), sessionIdentities: null };
    const snapshot = vi.spyOn(window.electron!.consumption, 'snapshot');
    const broken = malformed as unknown as LiveConsumptionSnapshot;
    snapshot
      .mockResolvedValueOnce(broken)
      .mockResolvedValueOnce(broken)
      .mockResolvedValueOnce(readySnapshot())
      .mockResolvedValueOnce(broken);
    await vi.advanceTimersByTimeAsync(0);
    const notify = () =>
      fake.pushUpdate({ revision: 2, scanState: readySnapshot().scanState });
    notify();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(report).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(getLiveConsumption().stale).toBe(false);
    notify();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(report).toHaveBeenCalledTimes(2);
    off();
  });

  it('never applies a snapshot older than the one on screen', async () => {
    const newer = readySnapshot();
    newer.scanState = { ...newer.scanState, revision: 5 };
    const fake = installFakeBridge(newer);
    const off = subscribeLiveConsumption(() => {});
    await vi.waitFor(() => expect(getLiveConsumption().status).toBe('ready'));
    expect(getLiveConsumption().revision).toBe(5);
    const applied = getLiveConsumption();

    // a regressed server response (older revision) must be dropped
    const older = emptyLiveConsumptionSnapshot(NOW);
    older.scanState = { ...older.scanState, revision: 3 };
    (
      window as unknown as {
        electron: { consumption: { snapshot: () => Promise<unknown> } };
      }
    ).electron.consumption.snapshot = async () => {
      fake.snapshotCalls += 1;
      return older;
    };
    fake.pushUpdate({ revision: 6, scanState: older.scanState });
    await vi.waitFor(() => expect(fake.snapshotCalls).toBe(2));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(getLiveConsumption()).toBe(applied);
    expect(getLiveConsumption().revision).toBe(5);
    off();
  });

  it('refetches only when the revision advances', async () => {
    const fake = installFakeBridge(readySnapshot());
    const off = subscribeLiveConsumption(() => {});
    await vi.waitFor(() => expect(getLiveConsumption().status).toBe('ready'));
    expect(fake.snapshotCalls).toBe(1);

    // stale revision: no pull
    fake.pushUpdate({
      revision: 1,
      scanState: readySnapshot().scanState,
    });
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(fake.snapshotCalls).toBe(1);

    // advancing revision: exactly one debounced pull
    fake.pushUpdate({
      revision: 2,
      scanState: { ...readySnapshot().scanState, revision: 2 },
    });
    await vi.waitFor(() => expect(fake.snapshotCalls).toBe(2));
    off();
  });
});

/* ------------------------------------------------------------------ */
/* BUG-016 — a bridge whose command engine is not running               */
/* ------------------------------------------------------------------ */

interface StoppedBridgeOptions {
  /** Main answers the engine channel with this phase. */
  phase?: 'starting' | 'ready' | 'paused';
  /** `consumption:snapshot` rejects, the way an unregistered channel does. */
  snapshotRejects?: boolean;
}

function installStoppedBridge(options: StoppedBridgeOptions): void {
  installFakeBridge(readySnapshot());
  const electron = (window as unknown as { electron: Record<string, unknown> })
    .electron;
  if (options.snapshotRejects) {
    (electron.consumption as { snapshot: () => Promise<unknown> }).snapshot =
      async () => {
        throw new Error("No handler registered for 'consumption:snapshot'");
      };
  }
  if (options.phase) {
    electron.commandEngine = {
      phase: async () => options.phase,
      onChanged: () => () => {},
    };
  }
}

describe('a command engine that is not running', () => {
  it('is `paused`, not `pending`, when main reports the engine paused', async () => {
    installStoppedBridge({ phase: 'paused', snapshotRejects: true });
    const off = subscribeLiveConsumption(() => {});
    await vi.waitFor(() => expect(getLiveConsumption().status).toBe('paused'));
    const state = getLiveConsumption();
    // still the LIVE side of the seam: an empty read, never demo numbers
    expect(state.view?.workspace.sessionCount).toBe(0);
    // referential stability for useSyncExternalStore
    expect(getLiveConsumption()).toBe(state);
    off();
  });

  it('retries without blaming the engine when the bridge cannot answer', async () => {
    // No engine channel: an older main, or a scanner that died after boot.
    // The fact on screen is identical, so the state is identical.
    installStoppedBridge({ snapshotRejects: true });
    const off = subscribeLiveConsumption(() => {});
    await vi.waitFor(() =>
      expect(getLiveConsumption().status).toBe('retrying')
    );
    off();
  });

  it.each(['list', 'closedSessions', 'load', 'snapshot'] as const)(
    'freezes the last joined view while %s fails, then recovers without a push',
    async method => {
      vi.useFakeTimers();
      const fake = installFakeBridge(readySnapshot());
      const off = subscribeLiveConsumption(() => {});
      await vi.advanceTimersByTimeAsync(0);
      const first = getLiveConsumption();
      expect(first.status).toBe('ready');
      const { workspace, pty, consumption } = window.electron!;
      const down = async (): Promise<never> => {
        throw new Error('offline');
      };
      const broken =
        method === 'load'
          ? vi
              .spyOn(workspace, 'load')
              .mockImplementation(unansweredBridgeCall('workspace:load', 100))
          : method === 'snapshot'
            ? vi.spyOn(consumption, 'snapshot').mockImplementation(down)
            : vi.spyOn(pty, method).mockImplementation(down);
      fake.pushUpdate({ revision: 2, scanState: readySnapshot().scanState });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(getLiveConsumption().view).toBe(first.view);
      expect(getLiveConsumption().stale).toBe(true);
      broken.mockRestore();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(getLiveConsumption().stale).toBe(false);
      expect(getLiveConsumption().status).toBe('ready');
      off();
    }
  );

  it('stays `unavailable` with no bridge — the demo corpus is honest there', () => {
    expect(getLiveConsumption().status).toBe('unavailable');
  });
});

/* ------------------------------------------------------------------ */
/* D3 — a Session is named identically on every surface                */
/* ------------------------------------------------------------------ */

interface NamingFleet {
  ptys?: PtySessionInfo[];
  closed?: ClosedSessionEntry[];
  layout?: unknown;
}

/** The same bridge, with the fleet records the naming path actually reads. */
function installNamingBridge(fleet: NamingFleet): void {
  const snapshot = readySnapshot();
  installBridgeDouble({
    consumption: {
      snapshot: async () => snapshot,
      rescan: async () => {},
      cancelScan: async () => {},
      onUpdated: () => () => {},
    },
    pty: {
      list: async () => fleet.ptys ?? [],
      closedSessions: async () => fleet.closed ?? [],
    },
    workspace: {
      load: async () => fleet.layout ?? { projects: [] },
      onChanged: () => () => {},
    },
  });
}

async function readyTitle(): Promise<string> {
  const off = subscribeLiveConsumption(() => {});
  await vi.waitFor(() => expect(getLiveConsumption().status).toBe('ready'));
  const rows = gridRows(getLiveConsumption().view!);
  off();
  expect(rows).toHaveLength(1);
  return rows[0].title;
}

const livePty = (over: Partial<PtySessionInfo> = {}) =>
  ptySessionInfo({
    id: 'pty-1',
    durableSessionId: 'durable-1',
    harness: 'codex',
    title: 'Codex',
    cwd: '/Users/op/Code/exawatt',
    projectDir: '/Users/op/Code/exawatt',
    projectName: 'exawatt',
    startedAt: NOW - 3 * HOUR,
    lastDataAt: NOW,
    harnessSessionId: 'prov-1',
    ...over,
  });

describe('session naming', () => {
  it('prefers the context summary over an unrenamed harness title', async () => {
    // The defect verbatim: 14 of 14 rows read "Claude Code" because the
    // store took `title` raw. The Team altitude, calling the resolver on
    // the same Session, showed its real work.
    installNamingBridge({
      ptys: [
        livePty({
          contextSummary: 'Unified consumption dashboard across AI platforms',
        }),
      ],
    });
    expect(await readyTitle()).toBe(
      'Unified consumption dashboard across AI platforms'
    );
  });

  it('keeps an operator rename primary over the context summary', async () => {
    installNamingBridge({
      ptys: [
        livePty({
          title: 'gateway reconnect backoff',
          contextSummary: 'Unified consumption dashboard',
        }),
      ],
    });
    expect(await readyTitle()).toBe('gateway reconnect backoff');
  });

  it('falls back to New agent rather than printing the harness name', async () => {
    installNamingBridge({ ptys: [livePty()] });
    expect(await readyTitle()).toBe('New agent');
  });

  it.each(['codex', 'future-source', 'toString'])(
    "reads a closed Session's goal without requiring a known source: %s",
    async harness => {
      installNamingBridge({
        ptys: [],
        closed: [
          {
            durableSessionId: 'durable-1',
            title: 'Codex',
            titleKind: 'default',
            goal: 'ENG-004 V3.3 F7 fleet board composition',
            harness,
            cwd: '/Users/op/Code/exawatt',
            projectDir: '/Users/op/Code/exawatt',
            projectName: 'exawatt',
            harnessSessionId: 'prov-1',
            initialTask: null,
            closedAt: NOW - HOUR,
          },
        ],
      });
      expect(await readyTitle()).toBe(
        'ENG-004 V3.3 F7 fleet board composition'
      );
    }
  );

  it('reads a persisted workspace tab the same way the tab strip does', async () => {
    installNamingBridge({
      ptys: [],
      layout: {
        projects: [
          {
            dir: '/Users/op/Code/exawatt',
            name: 'exawatt',
            tabs: [
              {
                id: 'tab-1',
                durableSessionId: 'durable-1',
                harness: 'codex',
                title: 'Codex',
                titleKind: 'default',
                lifecycle: 'stopped-clean',
                contextSummary: 'Plan remote agent harness for Hetzner VPS',
              },
            ],
          },
        ],
      },
    });
    expect(await readyTitle()).toBe(
      'Plan remote agent harness for Hetzner VPS'
    );
  });
});

describe('provider plan accounts cross the bridge (D1/D2)', () => {
  it('carries account state onto the built view instead of dropping it', async () => {
    const snapshot = readySnapshot();
    snapshot.providerPlanAccounts = [
      {
        source: 'claude-code',
        status: 'unavailable',
        observedAt: iso(NOW - 3 * HOUR),
        planType: 'max',
        spend: {
          usedMinor: 20_160,
          limitMinor: 20_000,
          currency: 'USD',
          exponent: 2,
          percent: 100.8,
          enabled: true,
        },
      },
    ];
    installBridgeDouble({
      consumption: {
        snapshot: async () => snapshot,
        rescan: async () => {},
        cancelScan: async () => {},
        onUpdated: () => () => {},
      },
      pty: { list: async () => [], closedSessions: async () => [] },
      workspace: {
        load: async () => ({ projects: [] }),
        onChanged: () => () => {},
      },
    });
    const off = subscribeLiveConsumption(() => {});
    await vi.waitFor(() => expect(getLiveConsumption().status).toBe('ready'));
    const view = getLiveConsumption().view!;
    const claude = view.sources.find(s => s.harness === 'claude-code')!;
    expect(claude.accountRead?.status).toBe('unavailable');
    expect(claude.accountRead?.spend?.usedMinor).toBe(20_160);
    off();
  });
});
