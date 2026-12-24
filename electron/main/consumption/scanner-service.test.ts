/**
 * ENG-008 E5 — the incremental scanner service, end to end over a real
 * temp-dir corpus (hand-authored fixture content; never operator data):
 * first scan, persisted watermark resume, incremental tail reads,
 * parent+subagent idempotency, capacity-truth rules, cancellation, identity
 * links, and the never-writes-outside-userData privacy invariant.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Worker } from 'worker_threads';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeConsumptionFileSystem } from '@exawatt/core/server';
import type {
  ConsumptionChunk,
  ConsumptionFileSystem,
  ConsumptionListing,
  ConsumptionPassMessage,
  ConsumptionUpdatedEvent,
} from '@exawatt/core';
import {
  CONSUMPTION_SAMPLE_HORIZON_MS,
  CONSUMPTION_SAMPLE_MAX_HORIZON_MS,
  localLogAssurance,
  planWindowKey,
  totalTokens,
} from '@exawatt/core';
import {
  CLAUDE_DELEGATED_JSONL,
  CLAUDE_DELEGATED_META_JSON,
  CLAUDE_ORDINARY_JSONL,
} from '../../../packages/core/src/__tests__/consumption-fixtures';
import { configureJsonStoreDiagnostics } from '../atomic-json-file';
import { inThreadPassLauncher } from './scan-pass.test-support';
import { launchPassThread } from './scan-thread';
import { ConsumptionScannerService } from './scanner-service';
import { ConsumptionStateStore } from './state-store';

/* ------------------------------------------------------------------ */
/* fixture corpus on disk                                              */
/* ------------------------------------------------------------------ */

const codexLine = (record: unknown) => JSON.stringify(record);

const codexMeta = (sessionId: string, cwd: string, at: string) =>
  codexLine({
    timestamp: at,
    type: 'session_meta',
    payload: { session_id: sessionId, cwd, originator: 'codex-tui' },
  });

const codexTurn = (at: string) =>
  codexLine({
    timestamp: at,
    type: 'turn_context',
    payload: {
      model: 'gpt-5.6-sol',
      cwd: '/w/acme',
      collaboration_mode: { settings: { reasoning_effort: 'high' } },
    },
  });

const usageBlock = ([
  input,
  cached,
  cacheWrite,
  output,
  reasoning,
  total,
]: number[]) => ({
  input_tokens: input,
  cached_input_tokens: cached,
  cache_write_input_tokens: cacheWrite,
  output_tokens: output,
  reasoning_output_tokens: reasoning,
  total_tokens: total,
});

interface RateLimitsSpec {
  usedPercent: number;
  observedResets?: number;
  secondaryWindowMinutes?: number;
}

const rateLimits = (spec: RateLimitsSpec) => ({
  limit_id: 'codex',
  limit_name: null,
  primary: {
    used_percent: spec.usedPercent,
    window_minutes: 10_080,
    resets_at: spec.observedResets ?? 1_785_262_479,
  },
  secondary: {
    used_percent: 12.5,
    window_minutes: spec.secondaryWindowMinutes ?? 300,
    resets_at: 1_784_950_000,
  },
  plan_type: 'pro',
});

const codexTokenCount = (
  at: string,
  cumulative: number[],
  delta: number[],
  limits?: ReturnType<typeof rateLimits>
) =>
  codexLine({
    timestamp: at,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: usageBlock(cumulative),
        last_token_usage: usageBlock(delta),
        model_context_window: 272_000,
      },
      ...(limits ? { rate_limits: limits } : {}),
    },
  });

const CODEX_BASE =
  [
    codexMeta('codex-sess-live', '/w/acme', '2026-08-10T08:00:00.000Z'),
    codexTurn('2026-08-10T08:00:01.000Z'),
    codexTokenCount(
      '2026-08-10T08:10:00.000Z',
      [1_000, 600, 0, 50, 10, 1_050],
      [1_000, 600, 0, 50, 10, 1_050],
      rateLimits({ usedPercent: 40 })
    ),
    codexTokenCount(
      '2026-08-10T09:10:00.000Z',
      [3_000, 1_800, 0, 150, 30, 3_150],
      [2_000, 1_200, 0, 100, 20, 2_100],
      rateLimits({ usedPercent: 49.4 })
    ),
  ].join('\n') + '\n';

const CODEX_APPENDED =
  codexTokenCount(
    '2026-08-10T10:10:00.000Z',
    [6_000, 3_600, 0, 300, 60, 6_300],
    [3_000, 1_800, 0, 150, 30, 3_150],
    rateLimits({ usedPercent: 58.8 })
  ) + '\n';

/** A degenerate window that must be discarded, not divided by. */
const CODEX_DEGENERATE =
  [
    codexMeta('codex-sess-degen', '/w/beta', '2026-08-09T08:00:00.000Z'),
    codexTurn('2026-08-09T08:00:01.000Z'),
    codexLine({
      timestamp: '2026-08-09T08:10:00.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: usageBlock([500, 0, 0, 20, 0, 520]),
          last_token_usage: usageBlock([500, 0, 0, 20, 0, 520]),
          model_context_window: 272_000,
        },
        // Only a degenerate window: window_minutes 0 must be discarded and
        // counted, and must not create a window bucket.
        rate_limits: {
          limit_id: 'codex',
          limit_name: null,
          secondary: {
            used_percent: 5,
            window_minutes: 0,
            resets_at: 1_784_950_000,
          },
          plan_type: 'pro',
        },
      },
    }),
  ].join('\n') + '\n';

let root: string;
let stateDir: string;
let claudeRoot: string;
let codexRoot: string;
let services: ConsumptionScannerService[];

async function writeCorpus(): Promise<void> {
  claudeRoot = path.join(root, 'claude-projects');
  codexRoot = path.join(root, 'codex-sessions');
  const claudeSession = path.join(claudeRoot, '-w-acme');
  const subagents = path.join(claudeSession, 'sess-claude-1', 'subagents');
  await fs.promises.mkdir(subagents, { recursive: true });
  await fs.promises.mkdir(path.join(codexRoot, '2026/08/10'), {
    recursive: true,
  });
  await fs.promises.writeFile(
    path.join(claudeSession, 'sess-claude-1.jsonl'),
    CLAUDE_ORDINARY_JSONL
  );
  await fs.promises.writeFile(
    path.join(subagents, 'agent-fixture-1.jsonl'),
    CLAUDE_DELEGATED_JSONL
  );
  await fs.promises.writeFile(
    path.join(subagents, 'agent-fixture-1.meta.json'),
    CLAUDE_DELEGATED_META_JSON
  );
  await fs.promises.writeFile(
    path.join(
      codexRoot,
      '2026/08/10',
      'rollout-2026-08-10T08-00-00-codex-sess-live.jsonl'
    ),
    CODEX_BASE
  );
  await fs.promises.writeFile(
    path.join(
      codexRoot,
      '2026/08/10',
      'rollout-2026-08-09T08-00-00-codex-sess-degen.jsonl'
    ),
    CODEX_DEGENERATE
  );
}

function makeService(
  overrides: Partial<
    ConstructorParameters<typeof ConsumptionScannerService>[0]
  > = {}
): ConsumptionScannerService {
  const service = new ConsumptionScannerService({
    stateDir,
    claudeRoot,
    codexRoot,
    grokRoot: path.join(root, 'grok-sessions'),
    watch: false,
    initialDelayMs: 0,
    debounceMs: 5,
    minPassIntervalMs: 0,
    staleAfterMs: Number.POSITIVE_INFINITY,
    // The corpus fixture deliberately spans 2026-07-01 to 2026-08-10 so the
    // idempotency and capacity rules are exercised across sources. That is
    // wider than the default sample retention (BUG-032), so these tests widen
    // it explicitly; retention itself is asserted in its own test below.
    sampleHorizonMs: CONSUMPTION_SAMPLE_MAX_HORIZON_MS,
    // From source on this thread; `the pass thread` below runs real ones.
    launchPass: inThreadPassLauncher(),
    ...overrides,
  });
  services.push(service);
  return service;
}

beforeEach(async () => {
  services = [];
  root = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), 'exa-consumption-scan-')
  );
  stateDir = path.join(root, 'state');
  await writeCorpus();
});

afterEach(async () => {
  for (const service of services) await service.dispose();
  await fs.promises.rm(root, { recursive: true, force: true });
});

describe('first scan', () => {
  it('scans in the background, completes, and serves the merged corpus', async () => {
    const service = makeService();
    const events: ConsumptionUpdatedEvent[] = [];
    service.onUpdated(event => events.push(event));

    const initial = await service.snapshot();
    // snapshot() never blocks on scanning.
    expect(initial.scanState.firstScanComplete).toBe(false);

    await service.settle();
    const done = await service.snapshot();
    expect(done.scanState.phase).toBe('idle');
    expect(done.scanState.firstScanComplete).toBe(true);
    expect(done.scanState.lastScanAt).not.toBeNull();
    expect(done.scanState.corpusBytes).toBeGreaterThan(0);
    expect(done.scanState.cancelled).toBe(false);
    expect(events.some(e => e.scanState.phase === 'first-scan')).toBe(true);

    // Corpus-global idempotency: the parent turn and the fork run share
    // req_fixture_a and must appear once each (delegation is in the key).
    const shared = done.samples.filter(s =>
      s.idempotencyKey.includes('req_fixture_a')
    );
    expect(shared).toHaveLength(2);
    expect(shared.filter(s => s.delegation !== null)).toHaveLength(1);

    // Both sources arrived.
    expect(new Set(done.samples.map(s => s.source))).toEqual(
      new Set(['claude-code', 'codex'])
    );
  });

  it('enforces the capacity-truth rules at the snapshot boundary', async () => {
    const service = makeService();
    await service.snapshot();
    await service.settle();
    const snapshot = await service.snapshot();

    // Latest per bucket, keyed by limitId+scope+window — never by source.
    const primaries = snapshot.planWindows.filter(w => w.scope === 'primary');
    expect(primaries).toHaveLength(1);
    expect(primaries[0].usedPercent).toBe(49.4); // the latest observation
    expect(primaries[0].observedAt).toBe('2026-08-10T09:10:00.000Z');

    // Degenerate windows are discarded AND counted.
    expect(snapshot.planWindows.some(w => w.windowMinutes <= 0)).toBe(false);
    expect(snapshot.discardedDegenerateWindows).toBeGreaterThan(0);

    // Claude Code has no window record at all — absent, never zero.
    expect(snapshot.planWindows.some(w => w.source === 'claude-code')).toBe(
      false
    );

    // Pace is observable from the corpus's own history: 9.4%/h.
    const key = planWindowKey(primaries[0]);
    expect(snapshot.windowRates[key]).toBeCloseTo(9.4, 3);
    expect(snapshot.windowObservations.length).toBeGreaterThan(1);
  });

  it('bounds the sample payload when asked for a window', async () => {
    const service = makeService();
    await service.snapshot();
    await service.settle();
    const all = await service.snapshot();
    const bounded = await service.snapshot({
      sinceMs: Date.parse('2026-08-10T00:00:00.000Z'),
    });
    expect(bounded.samples.length).toBeGreaterThan(0);
    expect(bounded.samples.length).toBeLessThan(all.samples.length);
    expect(
      bounded.samples.every(
        s => Date.parse(s.at) >= Date.parse('2026-08-10T00:00:00.000Z')
      )
    ).toBe(true);
  });

  it('serves a settled samples-only projection without assembling window history', async () => {
    const service = makeService();
    const all = (await service.settledSampleView(0)).samples;
    const recent = (
      await service.settledSampleView(Date.parse('2026-08-10T08:30:00.000Z'))
    ).samples;

    expect(all.length).toBeGreaterThan(recent.length);
    expect(recent.length).toBeGreaterThan(0);
    expect(
      recent.every(
        sample =>
          Date.parse(sample.at) >= Date.parse('2026-08-10T08:30:00.000Z')
      )
    ).toBe(true);
  });

  it('exposes the main-owned identity index, mapped to consumption sources', async () => {
    const service = makeService({
      identities: () => [
        {
          durableSessionId: 'exa-1',
          harness: 'claude',
          harnessSessionId: 'sess-claude-1',
          cwd: '/w/acme',
        },
        {
          durableSessionId: 'exa-2',
          harness: 'codex',
          harnessSessionId: 'codex-sess-live',
          cwd: '/w/acme',
        },
        {
          durableSessionId: 'exa-3',
          harness: 'opencode',
          harnessSessionId: 'oc-1',
          cwd: '/w/acme',
        },
      ],
    });
    const snapshot = await service.snapshot();
    expect(snapshot.sessionIdentities).toEqual([
      {
        source: 'claude-code',
        providerSessionId: 'sess-claude-1',
        durableSessionId: 'exa-1',
        cwd: '/w/acme',
      },
      {
        source: 'codex',
        providerSessionId: 'codex-sess-live',
        durableSessionId: 'exa-2',
        cwd: '/w/acme',
      },
    ]);
  });
});

describe('persistence and incremental passes', () => {
  it('a restarted service resumes from persisted state without re-reading the corpus', async () => {
    const first = makeService();
    await first.snapshot();
    await first.settle();
    const scanned = await first.snapshot();
    await first.dispose();

    const second = makeService();
    const warm = await second.snapshot();
    // Persisted samples are served before any pass runs.
    expect(warm.scanState.firstScanComplete).toBe(true);
    expect(warm.samples.map(s => s.idempotencyKey).sort()).toEqual(
      scanned.samples.map(s => s.idempotencyKey).sort()
    );
    // The automatic warm pass is incremental and reads nothing.
    const bytesBefore = warm.diagnostics.bytesRead;
    await second.settle();
    const after = await second.snapshot();
    expect(after.diagnostics.bytesRead).toBe(bytesBefore);
    expect(after.scanState.phase).toBe('idle');
  });

  it('an appended rollout tail is read from the watermark, not from zero', async () => {
    const service = makeService();
    await service.snapshot();
    await service.settle();
    const before = await service.snapshot();
    const codexTotal = (samples: typeof before.samples) =>
      samples
        .filter(
          s => s.source === 'codex' && s.providerSessionId === 'codex-sess-live'
        )
        .reduce((n, s) => n + totalTokens(s.usage), 0);
    expect(codexTotal(before.samples)).toBe(3_150);

    const rollout = path.join(
      codexRoot,
      '2026/08/10',
      'rollout-2026-08-10T08-00-00-codex-sess-live.jsonl'
    );
    await fs.promises.appendFile(rollout, CODEX_APPENDED);
    service.rescan();
    await service.settle();

    const after = await service.snapshot();
    // The delta telescopes: one new turn of 3,150 raw tokens.
    expect(codexTotal(after.samples)).toBe(6_300);
    // Only the appended bytes were read.
    expect(after.diagnostics.bytesRead - before.diagnostics.bytesRead).toBe(
      Buffer.byteLength(CODEX_APPENDED, 'utf8')
    );
    // Capacity truth advanced with the tail.
    const primary = after.planWindows.find(w => w.scope === 'primary');
    expect(primary?.usedPercent).toBe(58.8);
    expect(after.scanState.phase).toBe('idle');
  });
});

describe('saved history that cannot be read (BUG-247)', () => {
  it('scans in memory without touching it, refuses to publish, and adopts it once it reads', async () => {
    const first = makeService();
    await first.snapshot();
    await first.settle();
    await first.dispose();
    // Usage whose transcript the harness has since deleted: only the log
    // still holds it.
    const store = new ConsumptionStateStore(stateDir);
    await store.load();
    await store.append({
      samples: [
        {
          at: '2026-08-10T07:00:00.000Z',
          source: 'claude-code',
          model: 'claude-sonnet-5',
          effort: null,
          providerSessionId: 'deleted-session',
          cwd: '/w/acme',
          gitBranch: 'main',
          usage: {
            inputTokens: 10,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 5,
            reasoningTokens: 0,
            webSearches: 0,
            webFetches: 0,
          },
          assurance: localLogAssurance('claude-code'),
          idempotencyKey: 'deleted-transcript',
          contextWindow: null,
          sourceFile: '/deleted.jsonl',
          delegation: null,
          entrypoint: 'cli',
        },
      ],
      observations: [],
      marks: [],
    });
    await store.flush();
    const meta = path.join(stateDir, 'meta-v1.json');
    const log = path.join(stateDir, 'log-v1.jsonl');
    const saved = [
      await fs.promises.readFile(meta),
      await fs.promises.readFile(log),
    ];

    await fs.promises.chmod(meta, 0o000);
    try {
      const second = makeService();
      await second.snapshot();
      await second.settle();
      expect((await second.snapshot()).scanState.firstScanComplete).toBe(true);
      await expect(second.settledSampleView(0)).rejects.toThrow(/unreadable/);
      await fs.promises.chmod(meta, 0o600);
      expect([
        await fs.promises.readFile(meta),
        await fs.promises.readFile(log),
      ]).toEqual(saved);

      second.rescan();
      await second.settle();
      const view = await second.settledSampleView(0);
      expect(view.samples.map(sample => sample.idempotencyKey)).toContain(
        'deleted-transcript'
      );
    } finally {
      await fs.promises.chmod(meta, 0o600);
    }
  });
});

describe('a usage folder that cannot be read (BUG-364)', () => {
  /** `chmod 000` does not stop root, so the case cannot be set up as root. */
  const asRoot = process.getuid?.() === 0;
  const project = () => path.join(claudeRoot, '-w-acme');
  let lockedProject: string | null = null;

  afterEach(async () => {
    if (lockedProject) await fs.promises.chmod(lockedProject, 0o700);
    lockedProject = null;
  });

  /** Counts every read from byte 0, per file. */
  class FullReadCounter implements ConsumptionFileSystem {
    private readonly real = new NodeConsumptionFileSystem();
    readonly fullReads = new Map<string, number>();
    listFiles(dir: string): Promise<ConsumptionListing> {
      return this.real.listFiles(dir);
    }
    readFrom(
      p: string,
      fromByte: number,
      maxBytes?: number
    ): Promise<ConsumptionChunk | null> {
      if (fromByte === 0) {
        this.fullReads.set(p, (this.fullReads.get(p) ?? 0) + 1);
      }
      return this.real.readFrom(p, fromByte, maxBytes);
    }
  }

  it.skipIf(asRoot)(
    'is an incomplete pass: marks kept, harness still installed, view refused',
    async () => {
      const recorded: Array<[string, Record<string, unknown> | undefined]> = [];
      const fileSystem = new FullReadCounter();
      const service = makeService({
        launchPass: inThreadPassLauncher(fileSystem),
        record: (event, fields) => recorded.push([event, fields]),
      });
      await service.snapshot();
      await service.settle();
      const before = (await service.settledSampleView(0)).samples.length;
      expect(before).toBeGreaterThan(0);

      lockedProject = project();
      await fs.promises.chmod(lockedProject, 0o000);
      service.rescan();
      await service.settle();

      const during = await service.snapshot();
      expect(during.incompleteSources).toEqual([
        { source: 'claude-code', unreadable: 1, truncated: false },
      ]);
      // Zero files listed is not "Claude Code is not installed".
      expect(during.emptySources).not.toContain('claude-code');
      await expect(service.settledSampleView(0)).rejects.toThrow(
        /could not be read completely/
      );
      expect(recorded).toContainEqual([
        'consumption.scan-incomplete',
        {
          sources: [{ source: 'claude-code', unreadable: 1, truncated: false }],
        },
      ]);
      expect(recorded).toContainEqual([
        'consumption.view-refused',
        { reason: 'folders-unreadable', sources: ['claude-code'] },
      ]);

      await fs.promises.chmod(lockedProject, 0o700);
      service.rescan();
      await service.settle();

      expect((await service.snapshot()).incompleteSources).toEqual([]);
      expect((await service.settledSampleView(0)).samples).toHaveLength(before);
      expect(recorded.map(([event]) => event)).toContain(
        'consumption.scan-complete-again'
      );
      // The marks survived the unreadable pass: nothing was read twice.
      const transcript = path.join(project(), 'sess-claude-1.jsonl');
      expect(fileSystem.fullReads.get(transcript)).toBe(1);
    }
  );

  it('refuses publication when a file shrinks to a partial line after stat', async () => {
    const fileSystem = new NodeConsumptionFileSystem();
    const original = fileSystem.listFiles.bind(fileSystem);
    const transcript = path.join(project(), 'sess-claude-1.jsonl');
    vi.spyOn(fileSystem, 'listFiles').mockImplementation(async dir =>
      dir === claudeRoot
        ? {
            files: [{ path: transcript, size: 100, mtimeMs: 1 }],
            coverage: { status: 'complete' },
          }
        : original(dir)
    );
    const read = fileSystem.readFrom.bind(fileSystem);
    let attempts = 0;
    vi.spyOn(fileSystem, 'readFrom').mockImplementation(
      async (file, from, max) => {
        if (file !== transcript) return read(file, from, max);
        if (++attempts > 2) throw new Error('retry did not advance');
        return { fromByte: from, toByte: from + 3, text: 'abc' };
      }
    );
    const service = makeService({
      launchPass: inThreadPassLauncher(fileSystem),
    });
    await expect(service.settledSampleView(0)).rejects.toThrow(
      /could not be read completely/
    );
    expect(attempts).toBeLessThanOrEqual(2);
    expect((await service.snapshot()).incompleteSources).toContainEqual({
      source: 'claude-code',
      unreadable: 1,
      truncated: false,
    });
  });

  it('drains delayed siblings after rejection and requires a new successful pass', async () => {
    const fileSystem = new NodeConsumptionFileSystem();
    const service = makeService({
      launchPass: inThreadPassLauncher(fileSystem),
    });
    await service.settledSampleView(0);
    const original = fileSystem.listFiles.bind(fileSystem);
    let release!: () => void;
    const blocked = new Promise<void>(resolve => {
      release = resolve;
    });
    let entered!: () => void;
    const delayed = new Promise<void>(resolve => {
      entered = resolve;
    });
    const listing = vi
      .spyOn(fileSystem, 'listFiles')
      .mockImplementation(async dir => {
        if (dir === claudeRoot) throw new Error('failed listing');
        if (dir === codexRoot) {
          entered();
          await blocked;
        }
        return original(dir);
      });
    service.rescan();
    await delayed;
    await new Promise<void>(resolve => setImmediate(resolve));
    const during = await service.snapshot();
    release();
    expect(during.scanState.phase).not.toBe('idle');
    await expect(service.settledSampleView(0)).rejects.toThrow(/incomplete/);
    listing.mockRestore();
    service.rescan();
    await expect(service.settledSampleView(0)).resolves.toBeDefined();
  });

  it('refuses a view the file cap cut short', async () => {
    const recorded: Array<[string, Record<string, unknown> | undefined]> = [];
    const service = makeService({
      launchPass: inThreadPassLauncher(
        new NodeConsumptionFileSystem({ maxFiles: 1 })
      ),
      record: (event, fields) => recorded.push([event, fields]),
    });
    await service.snapshot();
    await service.settle();

    const snapshot = await service.snapshot();
    expect(snapshot.incompleteSources).toContainEqual({
      source: 'claude-code',
      unreadable: 0,
      truncated: true,
    });
    expect(recorded.map(([event]) => event)).toContain(
      'consumption.scan-incomplete'
    );
    await expect(service.settledSampleView(0)).rejects.toThrow(
      /could not be read completely/
    );
  });
});

describe('a state write that fails (BUG-364)', () => {
  afterEach(() => {
    configureJsonStoreDiagnostics(() => {});
  });

  it('leaves a line, once, and the pass still finishes', async () => {
    const recorded: Array<[string, Record<string, unknown>]> = [];
    configureJsonStoreDiagnostics((event, fields) =>
      recorded.push([event, fields ?? {}])
    );
    // The state directory's place is taken by a file: nothing can be saved.
    await fs.promises.writeFile(stateDir, 'not a directory');
    const service = makeService();
    await service.snapshot();
    await service.settle();
    service.rescan();
    await service.settle();

    expect((await service.snapshot()).scanState.firstScanComplete).toBe(true);
    const failures = recorded.filter(
      ([event]) => event === 'store.write-failed'
    );
    expect(failures.map(([, fields]) => fields.write).sort()).toEqual([
      'append',
      'meta',
    ]);
    for (const [, fields] of failures) {
      expect(typeof fields.code).toBe('string');
      expect(Object.keys(fields).sort()).toEqual(['code', 'store', 'write']);
    }
  });
});

describe('cancellation', () => {
  /** Wraps the real filesystem with a delay per read, so a pass is slow
   *  enough to cancel deterministically. */
  class SlowFileSystem implements ConsumptionFileSystem {
    private readonly real = new NodeConsumptionFileSystem();
    constructor(private readonly delayMs: number) {}
    listFiles(dir: string): Promise<ConsumptionListing> {
      return this.real.listFiles(dir);
    }
    async readFrom(
      p: string,
      fromByte: number,
      maxBytes?: number
    ): Promise<ConsumptionChunk | null> {
      await new Promise(resolve => setTimeout(resolve, this.delayMs));
      return this.real.readFrom(p, fromByte, maxBytes);
    }
  }

  it('cancel keeps completed work, reads phase idle, and a later pass finishes the job', async () => {
    const service = makeService({
      launchPass: inThreadPassLauncher(new SlowFileSystem(60)),
    });
    const events: ConsumptionUpdatedEvent[] = [];
    service.onUpdated(event => events.push(event));
    await service.snapshot(); // starts the slow first scan
    await new Promise(resolve => setTimeout(resolve, 100));
    service.cancelScan();
    await service.settle();

    const cancelled = await service.snapshot();
    expect(cancelled.scanState.cancelled).toBe(true);
    expect(cancelled.scanState.phase).toBe('idle');
    expect(cancelled.scanState.firstScanComplete).toBe(false);

    service.rescan();
    await service.settle();
    const done = await service.snapshot();
    expect(done.scanState.firstScanComplete).toBe(true);
    expect(done.scanState.cancelled).toBe(false);
    const shared = done.samples.filter(s =>
      s.idempotencyKey.includes('req_fixture_a')
    );
    expect(shared).toHaveLength(2);
  });
});

/**
 * BUG-249 — the store's hand-written source pair dropped every Grok sample on
 * reload and kept the watermarks that certified them, so a Grok file read
 * once was never read again. The repair re-reads those files once.
 */
describe('state saved before BUG-249', () => {
  const grokLine = JSON.stringify({
    timestamp: 1_786_000_000,
    method: '_x.ai/session/update',
    params: {
      sessionId: 'grok-sess-1',
      update: {
        sessionUpdate: 'turn_completed',
        prompt_id: 'p1',
        stop_reason: 'end_turn',
        usage: {
          inputTokens: 12_000,
          cachedReadTokens: 9_000,
          cacheCreationTokens: 1_000,
          outputTokens: 800,
          reasoningTokens: 300,
          numTurns: 1,
        },
      },
    },
  });

  /** Counts every read from byte 0, per file, across services. */
  class CountingFileSystem implements ConsumptionFileSystem {
    private readonly real = new NodeConsumptionFileSystem();
    readonly fullReads = new Map<string, number>();
    listFiles(dir: string): Promise<ConsumptionListing> {
      return this.real.listFiles(dir);
    }
    readFrom(
      p: string,
      fromByte: number,
      maxBytes?: number
    ): Promise<ConsumptionChunk | null> {
      if (fromByte === 0) {
        this.fullReads.set(p, (this.fullReads.get(p) ?? 0) + 1);
      }
      return this.real.readFrom(p, fromByte, maxBytes);
    }
  }

  it('re-reads the files whose samples were dropped exactly once, and nothing else', async () => {
    const grokRoot = path.join(root, 'grok-sessions');
    const grokFile = path.join(
      grokRoot,
      '%2Fw%2Facme',
      '018f-uuid',
      'updates.jsonl'
    );
    await fs.promises.mkdir(path.dirname(grokFile), { recursive: true });
    await fs.promises.writeFile(grokFile, `${grokLine}\n`);
    const reads = new CountingFileSystem();

    const first = makeService({ launchPass: inThreadPassLauncher(reads) });
    await first.snapshot();
    await first.settle();
    const grokKeys = (await first.snapshot()).samples
      .filter(s => s.source === 'grok')
      .map(s => s.idempotencyKey);
    expect(grokKeys).toHaveLength(1);
    await first.dispose();

    // Reproduce what the old store left on disk after a compaction: Grok's
    // watermark kept, Grok's samples gone, and no repair recorded.
    const logPath = path.join(stateDir, 'log-v1.jsonl');
    const metaPath = path.join(stateDir, 'meta-v1.json');
    const log = await fs.promises.readFile(logPath, 'utf8');
    await fs.promises.writeFile(
      logPath,
      log
        .split('\n')
        .filter(
          line =>
            !(line.includes('"k":"sample"') && line.includes('"source":"grok"'))
        )
        .join('\n')
    );
    const { repairVersion: _absent, ...legacyMeta } = JSON.parse(
      await fs.promises.readFile(metaPath, 'utf8')
    );
    await fs.promises.writeFile(metaPath, JSON.stringify(legacyMeta));
    // A successful stat followed by a failed read, and a capped listing,
    // both leave the Grok repair owing across process restarts.
    for (const failure of ['read', 'cap'] as const) {
      const real = new NodeConsumptionFileSystem();
      const interrupted = makeService({
        launchPass: inThreadPassLauncher({
          listFiles: async dir =>
            dir === grokRoot && failure === 'cap'
              ? {
                  files: [],
                  coverage: {
                    status: 'incomplete',
                    unreadable: 0,
                    truncated: true,
                  },
                }
              : real.listFiles(dir),
          readFrom: async (file, from, max) =>
            file === grokFile ? null : real.readFrom(file, from, max),
        }),
      });
      await expect(interrupted.settledSampleView(0)).rejects.toThrow(
        /could not be read completely/
      );
      expect((await interrupted.snapshot()).incompleteSources).toContainEqual({
        source: 'grok',
        unreadable: failure === 'read' ? 1 : 0,
        truncated: failure === 'cap',
      });
      await interrupted.dispose();
    }
    const readsBefore = new Map(reads.fullReads);

    const repaired = makeService({ launchPass: inThreadPassLauncher(reads) });
    const lost = await repaired.snapshot();
    expect(lost.samples.some(s => s.source === 'grok')).toBe(false);
    await repaired.settle();
    const recovered = await repaired.snapshot();
    expect(
      recovered.samples
        .filter(s => s.source === 'grok')
        .map(s => s.idempotencyKey)
    ).toEqual(grokKeys);
    await repaired.dispose();
    // Only the dropped source was read again; the others resumed.
    for (const [file, count] of reads.fullReads) {
      expect(count - (readsBefore.get(file) ?? 0)).toBe(
        file === grokFile ? 1 : 0
      );
    }

    const later = makeService({ launchPass: inThreadPassLauncher(reads) });
    await later.snapshot();
    await later.settle();
    const kept = await later.snapshot();
    expect(kept.samples.filter(s => s.source === 'grok')).toHaveLength(1);
    // The repair is recorded: a third launch reads the Grok file no more.
    expect(reads.fullReads.get(grokFile)).toBe(2);
  });
});

/**
 * A fresh profile's first pass reads the operator's whole history, gigabytes
 * of it on a heavy user's Mac, which on Electron main's thread was tens of
 * seconds of CPU shared with every IPC reply. The invariant is where the
 * reading happens, not how long it takes: main's thread never opens, stats or
 * lists a corpus file. The thread loads core's built runtime (`dist-cjs`),
 * which the type-check and `electron:compile` rebuild.
 */
describe('the pass thread', () => {
  /** Every corpus path main's own `fs` is asked about while `run` runs. */
  async function corpusTouchesOnMain(run: () => Promise<void>) {
    const touched: string[] = [];
    const inCorpus = (p: unknown) => {
      const file = typeof p === 'string' ? p : String(p);
      return [claudeRoot, codexRoot].some(dir => file.startsWith(dir));
    };
    const spies = (
      ['readdir', 'stat', 'lstat', 'open', 'readFile'] as const
    ).map(name => {
      const real = fs.promises[name].bind(fs.promises) as (
        ...args: unknown[]
      ) => Promise<unknown>;
      return vi.spyOn(fs.promises, name).mockImplementation((async (
        p: unknown,
        ...rest: unknown[]
      ) => {
        if (inCorpus(p)) touched.push(`${name} ${String(p)}`);
        return real(p, ...rest);
      }) as never);
    });
    try {
      await run();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    return touched;
  }

  /** Everything a pass decides, without when it ran. */
  async function scanned(service: ConsumptionScannerService) {
    await service.snapshot();
    await service.settle();
    const {
      generatedAtMs: _generated,
      scanState: { lastScanAt: _at, revision: _revision, ...scanState },
      samples,
      ...rest
    } = await service.snapshot();
    return {
      ...rest,
      scanState,
      samples: samples.sort((left, right) =>
        left.idempotencyKey < right.idempotencyKey ? -1 : 1
      ),
    };
  }

  /** A pass thread whose body is `source`, with `port` and `request` bound. */
  async function threadRunning(source: string) {
    const entry = path.join(root, 'pass-thread.cjs');
    await fs.promises.writeFile(
      entry,
      `const { parentPort: port, workerData: request } = require('worker_threads');\n${source}`
    );
    return (request: Parameters<typeof launchPassThread>[0]) =>
      launchPassThread(request, entry);
  }

  it("reads the whole corpus without main's thread touching a corpus file", async () => {
    // A folder that cannot be read has to cross the thread too (BUG-364).
    const locked = path.join(claudeRoot, '-w-locked');
    await fs.promises.mkdir(locked);
    await fs.promises.chmod(locked, 0o000);
    try {
      // Control: the same detector sees a pass that runs on this thread, so
      // an empty result below is the pass's absence, not a blind detector.
      let onThisThread: unknown;
      const touchedInThread = await corpusTouchesOnMain(async () => {
        onThisThread = await scanned(makeService());
      });
      expect(touchedInThread.length).toBeGreaterThan(0);

      stateDir = path.join(root, 'state-worker');
      let viaPassThread: Awaited<ReturnType<typeof scanned>> | undefined;
      const touched = await corpusTouchesOnMain(async () => {
        // The production launcher: no `launchPass`, so a worker thread.
        viaPassThread = await scanned(makeService({ launchPass: undefined }));
      });
      expect(touched).toEqual([]);
      expect(viaPassThread!.samples.length).toBeGreaterThan(0);
      expect(viaPassThread).toEqual(onThisThread);
    } finally {
      await fs.promises.chmod(locked, 0o700);
    }
  });

  it('stops at the next boundary when asked to cancel', async () => {
    const pass = launchPassThread({
      claudeRoot,
      codexRoot,
      grokRoot: path.join(root, 'grok-sessions'),
      watermarks: {},
      reread: [],
      maxChunkBytes: 64,
    });
    try {
      const ended = new Promise<ConsumptionPassMessage>(resolve =>
        pass.onMessage(message => {
          if (message.kind === 'end') resolve(message);
        })
      );
      pass.cancel();
      expect(await ended).toMatchObject({
        failure: null,
        sources: expect.arrayContaining([
          expect.objectContaining({ aborted: true }),
        ]),
      });
    } finally {
      pass.close();
    }
  });

  it.each([
    [
      'throws',
      'setImmediate(() => { throw new TypeError("/a/path"); });',
      'TypeError',
    ],
    ['exits', 'process.exit(3);', 'UsageScanThreadExit'],
    ['cannot load', 'require("./not-in-this-build.js");', 'Error'],
  ])(
    'a thread that %s fails its pass, keeps what it merged, and the next pass resumes',
    async (_how, death, errorName) => {
      const done = path.join(claudeRoot, '-w-acme', 'sess-claude-1.jsonl');
      const { size, mtimeMs } = await fs.promises.stat(done);
      const mark = { path: done, size, mtimeMs, consumedBytes: size };
      const dying = await threadRunning(
        `port.postMessage(${JSON.stringify({ kind: 'file-scanned', mark })});\n${death}`
      );
      const reads = new Set<string>();
      const real = new NodeConsumptionFileSystem();
      const healthy = inThreadPassLauncher({
        listFiles: dir => real.listFiles(dir),
        readFrom: (file, from, max) => {
          reads.add(file);
          return real.readFrom(file, from, max);
        },
      });
      let passes = 0;
      const recorded: Array<[string, Record<string, unknown> | undefined]> = [];
      const service = makeService({
        launchPass: request => (passes++ === 0 ? dying : healthy)(request),
        record: (event, fields) => recorded.push([event, fields]),
      });

      // A pass that died is not a finished scan, so nothing publishes it.
      await expect(service.settledSampleView(0)).rejects.toThrow(/incomplete/);
      const failed = await service.snapshot();
      expect(failed.scanState).toMatchObject({
        phase: 'idle',
        firstScanComplete: false,
        cancelled: false,
      });
      const failure = recorded.find(
        ([event]) => event === 'consumption.pass-failed'
      );
      expect(failure?.[1]).toMatchObject({ errorName });
      expect(JSON.stringify(failure)).not.toContain('/a/path');

      service.rescan();
      await expect(service.settledSampleView(0)).resolves.toBeDefined();
      expect(reads.size).toBeGreaterThan(0);
      expect(reads.has(done)).toBe(false);
    }
  );

  it('a throw that overtakes results already posted does not cut them off', async () => {
    // Node reports a throw on another channel than the results, so it can
    // arrive first when main is busy. The events are delivered in that order
    // here, on a real thread that is only waiting.
    const waiting = await threadRunning("port.on('message', () => {});");
    const listening = vi.spyOn(Worker.prototype, 'on');
    let thread: Worker;
    let pass: ReturnType<typeof waiting>;
    try {
      pass = waiting({
        claudeRoot,
        codexRoot,
        grokRoot: path.join(root, 'grok-sessions'),
        watermarks: {},
        reread: [],
        maxChunkBytes: 64,
      });
      thread = listening.mock.contexts[0] as Worker;
    } finally {
      listening.mockRestore();
    }
    const received: ConsumptionPassMessage[] = [];
    pass.onMessage(message => received.push(message));
    const result: ConsumptionPassMessage = {
      kind: 'file-scanned',
      mark: { path: 'posted', size: 0, mtimeMs: 0, consumedBytes: 0 },
    };
    thread.emit('error', new TypeError('/a/path'));
    thread.emit('message', result);
    thread.emit('exit', 1);
    pass.close();
    expect(received).toEqual([
      result,
      { kind: 'end', sources: [], failure: { name: 'TypeError' } },
    ]);
  });

  it('disposing mid-pass asks the thread to stop and waits for it', async () => {
    // Ends only when told to: without the cancel, `dispose` never resolves.
    const obedient = await threadRunning(
      `port.on('message', () => port.postMessage({ kind: 'end', sources: [], failure: null }));`
    );
    let started!: () => void;
    const running = new Promise<void>(resolve => {
      started = resolve;
    });
    const service = makeService({
      launchPass: request => {
        started();
        return obedient(request);
      },
    });
    await service.snapshot();
    await running;
    await service.dispose();
    expect((await service.snapshot()).scanState).toMatchObject({
      phase: 'idle',
      firstScanComplete: false,
    });
  });
});

describe('privacy', () => {
  it('a full scan writes only under its own state directory and mutates nothing in the corpus', async () => {
    const statBefore = new Map<string, { mtimeMs: number; size: number }>();
    const corpusFiles: string[] = [];
    for (const dir of [claudeRoot, codexRoot]) {
      const walk = async (d: string) => {
        for (const entry of await fs.promises.readdir(d, {
          withFileTypes: true,
        })) {
          const full = path.join(d, entry.name);
          if (entry.isDirectory()) await walk(full);
          else {
            corpusFiles.push(full);
            const stat = await fs.promises.stat(full);
            statBefore.set(full, { mtimeMs: stat.mtimeMs, size: stat.size });
          }
        }
      };
      await walk(dir);
    }

    const written = new Set<string>();
    const record = (p: unknown) => {
      if (typeof p === 'string') written.add(p);
    };
    const realAppend = fs.promises.appendFile.bind(fs.promises);
    const realWrite = fs.promises.writeFile.bind(fs.promises);
    const realMkdir = fs.promises.mkdir.bind(fs.promises);
    const realRename = fs.promises.rename.bind(fs.promises);
    // fs.createWriteStream cannot be spied under ESM; it is used only by log
    // compaction, whose write containment the state-store test pins.
    const spies = [
      vi
        .spyOn(fs.promises, 'appendFile')
        .mockImplementation(async (p, ...rest) => {
          record(p);
          return realAppend(p as never, ...(rest as [never]));
        }),
      vi
        .spyOn(fs.promises, 'writeFile')
        .mockImplementation(async (p, ...rest) => {
          record(p);
          return realWrite(p as never, ...(rest as [never]));
        }),
      vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (p, ...rest) => {
        record(p);
        return realMkdir(p as never, ...(rest as [never]));
      }),
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        record(from);
        record(to);
        return realRename(from as never, to as never);
      }),
    ];
    try {
      const service = makeService();
      await service.snapshot();
      await service.settle();
      await service.dispose();

      expect(written.size).toBeGreaterThan(0);
      for (const p of written) {
        expect(p === stateDir || p.startsWith(stateDir + path.sep)).toBe(true);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    // The corpus itself is untouched: same sizes, same mtimes, no new files.
    for (const file of corpusFiles) {
      const stat = await fs.promises.stat(file);
      const before = statBefore.get(file)!;
      expect(stat.size).toBe(before.size);
      expect(stat.mtimeMs).toBe(before.mtimeMs);
    }
  });
});

/**
 * BUG-032 — retention is enforced where samples are WRITTEN.
 *
 * The corpus fixture spans 2026-07-01 to 2026-08-10, so a default-horizon
 * service sees the Codex half as current and the Claude half as history. That
 * split is the assertion: state and hydration retain the same horizon even
 * when concurrent adapters deliver older samples before newer ones. The
 * append-only log can carry samples admitted before the horizon advanced;
 * compaction eventually rewrites it from the retained state.
 */
describe('sample retention', () => {
  it('admits only what the horizon covers, and says how much it dropped', async () => {
    const bounded = makeService({
      sampleHorizonMs: CONSUMPTION_SAMPLE_HORIZON_MS,
    });
    await bounded.snapshot();
    await bounded.settle();
    const snapshot = await bounded.snapshot();

    // The Codex fixture (2026-08-09/10) is inside the window; the Claude
    // fixture (2026-07-01..04) is forty days behind it and is not.
    expect(new Set(snapshot.samples.map(s => s.source))).toEqual(
      new Set(['codex'])
    );
    expect(snapshot.samples.length).toBeGreaterThan(0);
  });

  it.each(['claude-code', 'codex'] as const)(
    'restart preserves retention when %s arrives first',
    async firstSource => {
      const real = new NodeConsumptionFileSystem();
      let releaseLaterSource!: () => void;
      const laterSourceReady = new Promise<void>(resolve => {
        releaseLaterSource = resolve;
      });
      const laterRoot = firstSource === 'codex' ? claudeRoot : codexRoot;
      const fileSystem: ConsumptionFileSystem = {
        async listFiles(dir) {
          if (dir === laterRoot) await laterSourceReady;
          return real.listFiles(dir);
        },
        readFrom: (file, fromByte, maxBytes) =>
          real.readFrom(file, fromByte, maxBytes),
      };
      const bounded = makeService({
        sampleHorizonMs: CONSUMPTION_SAMPLE_HORIZON_MS,
        launchPass: inThreadPassLauncher(fileSystem),
      });
      await bounded.snapshot();
      try {
        await vi.waitFor(async () => {
          const partial = await bounded.snapshot();
          expect(
            partial.samples.some(sample => sample.source === firstSource)
          ).toBe(true);
        });
      } finally {
        releaseLaterSource();
      }
      await bounded.settle();
      const retained = await bounded.snapshot();
      expect(retained.samples.length).toBeGreaterThan(0);
      expect(retained.samples.every(sample => sample.source === 'codex')).toBe(
        true
      );
      await bounded.dispose();

      const log = await fs.promises.readFile(
        path.join(stateDir, 'log-v1.jsonl'),
        'utf8'
      );
      const samples = log
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line))
        .filter(envelope => envelope.k === 'sample');
      expect(samples.length).toBeGreaterThan(0);
      // Samples already expired at admission must never enter the log. When
      // Claude arrives first, later compaction may remove its admitted samples;
      // restart equivalence below protects retention regardless of that timing.
      if (firstSource === 'codex') {
        expect(samples.every(envelope => envelope.v.source === 'codex')).toBe(
          true
        );
      }

      // And a restart agrees: nothing outside the horizon comes back.
      const restarted = makeService({
        sampleHorizonMs: CONSUMPTION_SAMPLE_HORIZON_MS,
      });
      const after = await restarted.snapshot();
      expect(after.samples).toEqual(retained.samples);
    }
  );

  it('a widened horizon is the same service seeing more', async () => {
    const wide = makeService({
      sampleHorizonMs: CONSUMPTION_SAMPLE_MAX_HORIZON_MS,
    });
    await wide.snapshot();
    await wide.settle();
    const snapshot = await wide.snapshot();
    expect(new Set(snapshot.samples.map(s => s.source))).toEqual(
      new Set(['claude-code', 'codex'])
    );
  });
});
