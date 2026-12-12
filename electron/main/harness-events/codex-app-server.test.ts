import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import type { ChildProcessWithoutNullStreams } from 'child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DelegationMonitor,
  type DelegationReportSink,
} from './delegation-monitor';
import {
  CODEX_OBSERVER_MAX_CONCURRENT_READS,
  CodexAppServerClient,
  CodexDelegationObserver,
  CodexProtocolIncompatibleError,
  CodexSessionDataError,
  codexProtocolVersion,
  codexProtocolVersionSupported,
  isPermanentVerdict,
  isSessionDataError,
  parseCodexLatestTurn,
  parseCodexSubagentActivity,
  parseCodexThreadPage,
  type CodexChildThread,
  type CodexDelegationProtocol,
  type CodexSubagentActivity,
  type CodexTurnSummary,
} from './codex-app-server';
import { DelegationObservations } from './delegation-observation';
import { CodexProtocolReadError } from './codex-app-server';
import { sessionGlyphState } from '../../../src/components/workspace/session-status';
import {
  sessionStatus,
  sessionToAgent,
} from '../../../packages/core/src/transports/local-sessions';
import {
  selectSpatialBoardLayout,
  selectSpatialDelegationUnits,
} from '../../../packages/ui-model/src/spatial-board';
import type { PtySessionRecord } from '@exawatt/core/desktop-bridge';

const ROOT = '019fedc3-d5fb-77c0-8922-19d3ee31d297';

const session = (over: Partial<PtySessionRecord> = {}): PtySessionRecord => ({
  id: 'pty-codex',
  durableSessionId: 'durable-codex',
  harness: 'codex',
  title: 'Codex',
  cwd: '/code/exawatt',
  projectDir: '/code/exawatt',
  projectName: 'Exawatt',
  cols: 120,
  rows: 40,
  startedAt: 1,
  exited: false,
  exitCode: null,
  exitSignal: null,
  lastDataAt: 1,
  harnessSessionId: ROOT,
  ...over,
});

const child = (
  id: string,
  createdAt: number,
  over: Partial<CodexChildThread> = {}
): CodexChildThread => ({
  id,
  parentThreadId: ROOT,
  agentNickname: null,
  agentRole: null,
  agentPath: `/root/${id}`,
  createdAt,
  updatedAt: createdAt,
  ...over,
});

class FakeProtocol implements CodexDelegationProtocol {
  connectCalls = 0;
  closeCalls = 0;
  latestTurnCalls = 0;
  fail = false;
  /** A permanent verdict `connect` answers with, when the binary is judged. */
  connectVerdict: Error | null = null;
  /** A permanent verdict a read answers with, when a frame is refused. */
  readVerdict: Error | null = null;
  descendants: CodexChildThread[] = [];
  turns = new Map<string, CodexTurnSummary | null>();
  activity = new Map<string, CodexSubagentActivity>();

  async connect(): Promise<void> {
    this.connectCalls += 1;
    if (this.fail) throw new Error('unavailable');
    if (this.connectVerdict) throw this.connectVerdict;
  }

  close(): void {
    this.closeCalls += 1;
  }

  async listDescendants(_root?: string): Promise<CodexChildThread[]> {
    if (this.fail) throw new Error('disconnected');
    if (this.readVerdict) throw this.readVerdict;
    return this.descendants;
  }

  async latestTurn(threadId: string): Promise<CodexTurnSummary | null> {
    this.latestTurnCalls += 1;
    if (this.fail) throw new Error('disconnected');
    return this.turns.get(threadId) ?? null;
  }

  async latestSubagentActivity(
    _parent: string
  ): Promise<Map<string, CodexSubagentActivity>> {
    if (this.fail) throw new Error('disconnected');
    return this.activity;
  }
}

function running(): CodexTurnSummary {
  // Verified on the installed 0.147 app-server while a Code-mode child is
  // live in another TUI process: external active turns currently project as
  // interrupted with no completion timestamp.
  return { status: 'interrupted', completedAt: null };
}

function completed(at = 10): CodexTurnSummary {
  return { status: 'completed', completedAt: at };
}

describe('Codex 0.147 protocol shape', () => {
  it('version-probes the initialized server and rejects the older schema', () => {
    expect(
      codexProtocolVersion('exawatt-delegation/0.147.0 (Mac OS; arm64) Exawatt')
    ).toEqual([0, 147, 0]);
    expect(codexProtocolVersionSupported([0, 147, 0])).toBe(true);
    expect(codexProtocolVersionSupported([0, 146, 9])).toBe(false);
    expect(codexProtocolVersion('not-a-codex-agent')).toBeNull();
  });

  it('accepts only parented thread and lifecycle fields owned by app-server', () => {
    expect(
      parseCodexThreadPage({
        data: [
          {
            id: 'child-1',
            parentThreadId: ROOT,
            agentNickname: 'Copernicus',
            agentRole: null,
            createdAt: 10,
            updatedAt: 11,
            source: {
              subAgent: {
                thread_spawn: { agent_path: '/root/map_release' },
              },
            },
          },
        ],
        nextCursor: null,
      }).data[0]
    ).toEqual({
      id: 'child-1',
      parentThreadId: ROOT,
      agentNickname: 'Copernicus',
      agentRole: null,
      agentPath: '/root/map_release',
      createdAt: 10,
      updatedAt: 11,
    });
    expect(
      parseCodexLatestTurn({
        data: [{ status: 'inProgress', completedAt: null }],
      })
    ).toEqual({ status: 'inProgress', completedAt: null });
    expect(() =>
      parseCodexThreadPage({ data: [{}], nextCursor: null })
    ).toThrow('invalid child shape');
  });

  it('takes the newest parent-reported child activity from descending items', () => {
    const activity = parseCodexSubagentActivity({
      data: [
        {
          item: {
            type: 'subAgentActivity',
            agentThreadId: 'child-1',
            kind: 'interacted',
          },
        },
        {
          item: {
            type: 'subAgentActivity',
            agentThreadId: 'child-1',
            kind: 'interrupted',
          },
        },
      ],
    });
    expect(activity.get('child-1')).toBe('interacted');
  });

  it("accepts the parent's completed activity, as the installed 0.160.1 emits it", () => {
    // Measured 2026-10-05 on the operator's real fan-out threads: the newest
    // `subAgentActivity` for a finished child is `completed`, a kind the
    // 0.147 schema never produced. Refusing it dropped every unresolved
    // sibling of a finished child from the census.
    const activity = parseCodexSubagentActivity({
      data: [
        {
          turnId: '01a109f0-4d20-70e0-af32-1673b0545c68',
          item: {
            type: 'subAgentActivity',
            id: 'subagent-completed-01a109f0-b7b5-7760-a773-6d2f19710ffb',
            kind: 'completed',
            agentThreadId: '01a0f393-7921-7ac3-82ef-a0500d33b075',
            agentPath: '/root/email_recovery',
          },
        },
        {
          turnId: '01a109f0-4d20-70e0-af32-1673b0545c68',
          item: {
            type: 'subAgentActivity',
            id: 'call_EnQrp75q1pIHzhQlvDGGb8Xd',
            kind: 'interacted',
            agentThreadId: '01a0f3b3-2741-70b2-b955-3375544a445e',
            agentPath: '/root/review_auth',
          },
        },
      ],
    });
    expect(activity.get('01a0f393-7921-7ac3-82ef-a0500d33b075')).toBe(
      'completed'
    );
    expect(activity.get('01a0f3b3-2741-70b2-b955-3375544a445e')).toBe(
      'interacted'
    );
  });
});

/**
 * The stdio and lifecycle surface of a spawned child, as far as the client
 * uses it: it is running until a signal it honours ends it, and it says so
 * with `exit`, as a real child does. `ignores` scripts one that does not.
 */
function fakeChild(ignores: NodeJS.Signals[] = []) {
  const events = new EventEmitter();
  return Object.assign(events, {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    killed: false,
    signals: [] as NodeJS.Signals[],
    kill(signal: NodeJS.Signals = 'SIGTERM') {
      this.killed = true;
      this.signals.push(signal);
      if (ignores.includes(signal) || this.signalCode) return true;
      this.signalCode = signal;
      queueMicrotask(() => events.emit('exit', null, signal));
      return true;
    },
  });
}

function fakeAppServer(ignores: NodeJS.Signals[] = []) {
  const process = fakeChild(ignores);
  process.stdin.on('data', bytes => {
    const request = JSON.parse(String(bytes));
    if (request.id === undefined) return;
    process.stdout.write(
      JSON.stringify({
        id: request.id,
        result:
          request.method === 'initialize'
            ? { userAgent: 'exawatt-delegation/0.147.0 (fixture)' }
            : { data: [], nextCursor: null },
      }) + '\n'
    );
  });
  return process as unknown as ChildProcessWithoutNullStreams & {
    stdout: PassThrough;
    signals: NodeJS.Signals[];
  };
}

describe('Codex app-server connection custody', () => {
  it.each([
    'thread/items/list is not supported yet',
    'Unsupported method: thread/items/list',
    'Method thread/items/list is not supported',
  ])(
    'distinguishes a refused method from a transient read error: %s',
    message => {
      expect(
        new CodexProtocolReadError(
          'thread/items/list',
          message.startsWith('thread/') ? -32601 : -32000,
          message
        ).unsupported
      ).toBe(true);
      expect(
        new CodexProtocolReadError(
          'thread/items/list',
          -32000,
          'Read timed out'
        ).unsupported
      ).toBe(false);
    }
  );

  it('preserves refused RPC identity and the initialized provider version', async () => {
    const process = fakeAppServer();
    const client = new CodexAppServerClient(async () => process);
    await client.connect();
    expect(client.version).toBe('0.147.0');
    process.stdin.removeAllListeners('data');
    process.stdin.on('data', bytes => {
      const request = JSON.parse(String(bytes));
      process.stdout.write(
        JSON.stringify({
          id: request.id,
          error: { code: -32601, message: 'method not supported' },
        }) + '\n'
      );
    });
    await expect(
      client.latestSubagentActivity(ROOT, ['child'])
    ).rejects.toMatchObject({
      method: 'thread/items/list',
      code: -32601,
      unsupported: true,
    });
    client.close();
  });

  it('ignores late output, errors and exit from a closed process after reconnect', async () => {
    const first = fakeAppServer();
    const second = fakeAppServer();
    const processes = [first, second];
    const client = new CodexAppServerClient(async () => processes.shift()!);
    await client.connect();
    client.close();
    await client.connect();
    first.stdout.emit('data', 'invalid stale frame\n');
    first.emit('error', new Error('old connection failed'));
    first.emit('exit', 1, null);
    expect(await client.listDescendants(ROOT)).toEqual([]);
    expect(second.killed).toBe(false);
    client.close();
  });

  it('closes a late launch and shares concurrent connect attempts', async () => {
    const child = fakeAppServer();
    let resolve!: (child: ChildProcessWithoutNullStreams) => void;
    let launches = 0;
    const client = new CodexAppServerClient(() => {
      launches += 1;
      return new Promise(done => {
        resolve = done;
      });
    });
    const first = client.connect();
    const second = client.connect();
    const outcomes = Promise.allSettled([first, second]);
    expect(launches).toBe(1);
    client.close();
    resolve(child);
    expect((await outcomes).map(result => result.status)).toEqual([
      'rejected',
      'rejected',
    ]);
    expect(child.killed).toBe(true);
    expect(() => child.emit('error', new Error('superseded'))).not.toThrow();
  });
});

describe('an app-server that dies or will not stop (BUG-357)', () => {
  afterEach(() => vi.useRealTimers());

  // A write to a child that has gone fails after `write` returns, as an
  // `error` event on stdin. With no listener that event is an uncaught
  // exception in the main process.
  it('fails the connection, not the app, when a write meets a dead app-server', async () => {
    const first = fakeAppServer();
    const second = fakeAppServer();
    const processes = [first, second];
    const client = new CodexAppServerClient(async () => processes.shift()!);
    await client.connect();
    // The app-server is gone but its exit has not been seen yet: the next
    // request is written into a pipe nobody reads.
    first.stdin.removeAllListeners('data');
    const read = client.listDescendants(ROOT);
    const broken = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    // Emitting with no listener throws, exactly as it would crash main.
    expect(() => first.stdin.emit('error', broken)).not.toThrow();
    await expect(read).rejects.toBe(broken);
    expect(first.signals).toEqual(['SIGTERM']);
    // The next poll starts a fresh one.
    await client.connect();
    expect(await client.listDescendants(ROOT)).toEqual([]);
    client.close();
  });

  it('kills an app-server that ignores the request to stop', async () => {
    vi.useFakeTimers();
    const child = fakeAppServer(['SIGTERM']);
    const recorded: string[] = [];
    const client = new CodexAppServerClient(
      async () => child,
      event => recorded.push(event)
    );
    await client.connect();
    client.close();
    expect(child.signals).toEqual(['SIGTERM']);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
    await vi.advanceTimersByTimeAsync(60_000);
    // It exited: nothing to report.
    expect(recorded).toEqual([]);
  });

  it('records an app-server whose exit was never confirmed', async () => {
    vi.useFakeTimers();
    const child = fakeAppServer(['SIGTERM', 'SIGKILL']);
    const recorded: Array<[string, Record<string, unknown> | undefined]> = [];
    const client = new CodexAppServerClient(
      async () => child,
      (event, fields) => recorded.push([event, fields])
    );
    await client.connect();
    client.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(recorded).toEqual([
      ['codex-app-server.stop-failed', { version: '0.147.0' }],
    ]);
  });
});

/**
 * An app-server whose answers the test scripts per method. Everything else is
 * the same stdio shape `fakeAppServer` presents.
 */
function fakeAppServerAnswering(
  answer: (method: string, params: Record<string, unknown>) => unknown,
  frame: (id: number, result: unknown) => string = (id, result) =>
    JSON.stringify({ id, result })
) {
  const process = fakeChild();
  process.stdin.on('data', bytes => {
    const request = JSON.parse(String(bytes));
    if (request.id === undefined) return;
    const result = answer(request.method, request.params ?? {});
    // `undefined` scripts a request the server never answers.
    if (result === undefined) return;
    // Real stdout arrives in pipe-sized pieces, so a large frame reaches the
    // client across many chunks, as it does from the real process.
    const text = frame(request.id, result) + '\n';
    for (let at = 0; at < text.length; at += 65_536) {
      process.stdout.write(text.slice(at, at + 65_536));
    }
  });
  return process as unknown as ChildProcessWithoutNullStreams;
}

describe('permanent verdicts about the installed app-server (BUG-146)', () => {
  it('reports an app-server older than the schema as a verdict, not a failed attempt', async () => {
    const child = fakeAppServerAnswering(method =>
      method === 'initialize'
        ? { userAgent: 'exawatt-delegation/0.140.0 (fixture)' }
        : { data: [], nextCursor: null }
    );
    const client = new CodexAppServerClient(async () => child);
    const outcome = await client.connect().then(
      () => null,
      (error: unknown) => error
    );
    expect(outcome).toBeInstanceOf(CodexProtocolIncompatibleError);
    expect(isPermanentVerdict(outcome)).toBe(true);
    // The judged version survives the failed connect, for the record.
    expect(client.version).toBe('0.140.0');
    expect(child.killed).toBe(true);
  });

  // BUG-183. The 2 MiB cap is Exawatt's own limit meeting ONE Session's
  // page. It used to fail the whole connection as a verdict about Codex,
  // rejecting every other Session's in-flight read with it.
  it('fails only the read whose response is over the frame cap, and keeps the connection', async () => {
    const huge = 'x'.repeat(2_200_000);
    const child = fakeAppServerAnswering((method, params) =>
      method === 'initialize'
        ? { userAgent: 'exawatt-delegation/0.147.0 (fixture)' }
        : method === 'thread/items/list' && params.threadId === 'large'
          ? {
              data: [{ item: { type: 'agentMessage', text: huge } }],
              nextCursor: null,
            }
          : { data: [], nextCursor: null }
    );
    const client = new CodexAppServerClient(async () => child);
    await client.connect();
    const [large, other] = await Promise.allSettled([
      client.latestSubagentActivity('large', ['child']),
      client.latestSubagentActivity('small', ['child']),
    ]);
    expect(large.status).toBe('rejected');
    const reason = (large as PromiseRejectedResult).reason;
    expect(isSessionDataError(reason)).toBe(true);
    expect(isPermanentVerdict(reason)).toBe(false);
    expect((reason as Error).message).toMatch(/Exawatt's 2 MiB read limit/u);
    expect(other).toEqual({ status: 'fulfilled', value: new Map() });
    // The same connection keeps serving.
    await expect(client.listDescendants(ROOT)).resolves.toEqual([]);
    expect(child.killed).toBe(false);
    client.close();
  });

  it('attributes an oversize error frame by its trailing id and drops an oversize notification', async () => {
    const huge = 'x'.repeat(2_200_000);
    const child = fakeAppServerAnswering(
      method =>
        method === 'initialize'
          ? { userAgent: 'exawatt-delegation/0.147.0 (fixture)' }
          : { data: [], nextCursor: null },
      (id, result) =>
        id === 1
          ? JSON.stringify({ id, result })
          : // The installed app-server writes error frames id-last.
            `${JSON.stringify({ method: 'fixture/noise', params: { huge } })}\n` +
            JSON.stringify({ error: { code: -32000, message: huge }, id })
    );
    const client = new CodexAppServerClient(async () => child);
    await client.connect();
    const outcome = await client.listDescendants(ROOT).then(
      () => null,
      (error: unknown) => error
    );
    expect(isSessionDataError(outcome)).toBe(true);
    expect(child.killed).toBe(false);
    client.close();
  });

  it('treats a request that timed out or a process that exited as a failed attempt', async () => {
    // Answers `initialize` and nothing else, so the read is still pending
    // when the process goes away.
    const exited = fakeAppServerAnswering(method =>
      method === 'initialize'
        ? { userAgent: 'exawatt-delegation/0.147.0 (fixture)' }
        : undefined
    );
    const client = new CodexAppServerClient(async () => exited);
    await client.connect();
    const pending = client.listDescendants(ROOT).then(
      () => null,
      (error: unknown) => error
    );
    exited.emit('exit', 1, null);
    const outcome = await pending;
    expect(outcome).toBeInstanceOf(Error);
    expect(isPermanentVerdict(outcome)).toBe(false);
  });

  /**
   * An observer whose binary the test controls. `autoPoll` is off, so every
   * poll below is one the test asked for; the assertions are about how many
   * app-servers a verdict costs, which is the defect.
   */
  function verdictHarness(options: { resolvedBinary?: string | null } = {}) {
    const protocol = new FakeProtocol();
    let fingerprint = 'inode-1:size-1:mtime-1';
    let resolves = 0;
    const cleared: string[] = [];
    const observer = new CodexDelegationObserver({
      clientFactory: () => protocol,
      pollIntervalMs: 60_000,
      autoPoll: false,
      sink: {
        report: () => {},
        reconcileReportedChildren: () => {},
        clearReportedChildren: id => {
          cleared.push(id);
        },
      },
      resolveBinary: async () => {
        resolves += 1;
        return options.resolvedBinary === undefined
          ? '/opt/fixture/bin/codex'
          : options.resolvedBinary;
      },
      fingerprintBinary: () => fingerprint,
    });
    observer.observe(session());
    return {
      protocol,
      observer,
      cleared,
      resolves: () => resolves,
      replaceBinary() {
        fingerprint = 'inode-2:size-2:mtime-2';
      },
    };
  }

  it('holds a verdict instead of spawning again on every poll', async () => {
    const h = verdictHarness();
    h.protocol.connectVerdict = new CodexProtocolIncompatibleError(
      'installed app-server is older than 0.147.0'
    );

    await h.observer.pollNow();
    expect(h.protocol.connectCalls).toBe(1);
    expect(h.observer.verdict?.error).toBe(h.protocol.connectVerdict);
    expect(h.cleared).toEqual(['pty-codex']);
    // The binary is resolved once, at verdict time, and never on a poll.
    await vi.waitFor(() =>
      expect(h.observer.verdict?.binaryPath).not.toBeNull()
    );
    expect(h.resolves()).toBe(1);

    await h.observer.pollNow();
    await h.observer.pollNow();
    expect(h.protocol.connectCalls).toBe(1);
    expect(h.resolves()).toBe(1);
  });

  it('looks again once the binary on disk changes', async () => {
    const h = verdictHarness();
    h.protocol.connectVerdict = new CodexProtocolIncompatibleError(
      'installed app-server is older than 0.147.0'
    );
    await h.observer.pollNow();
    await vi.waitFor(() =>
      expect(h.observer.verdict?.fingerprint).not.toBeNull()
    );
    await h.observer.pollNow();
    expect(h.protocol.connectCalls).toBe(1);

    // The operator upgraded Codex.
    h.replaceBinary();
    h.protocol.connectVerdict = null;
    await h.observer.pollNow();
    expect(h.protocol.connectCalls).toBe(2);
    expect(h.observer.verdict).toBeNull();
  });

  it('looks again once a new Codex Session is observed', async () => {
    const h = verdictHarness({ resolvedBinary: null });
    h.protocol.connectVerdict = new CodexProtocolIncompatibleError(
      'installed app-server is older than 0.147.0'
    );
    await h.observer.pollNow();
    await h.observer.pollNow();
    expect(h.protocol.connectCalls).toBe(1);

    h.observer.observe(
      session({ id: 'pty-codex-2', harnessSessionId: `${ROOT.slice(0, -1)}0` })
    );
    await h.observer.pollNow();
    expect(h.protocol.connectCalls).toBe(2);
    h.observer.drop('pty-codex-2');
    h.observer.drop('pty-codex');
  });

  it('holds a verdict a read produced, not only one the connect produced', async () => {
    const h = verdictHarness();
    h.protocol.readVerdict = new CodexProtocolIncompatibleError(
      'JSON-RPC response has no result'
    );
    await h.observer.pollNow();
    expect(h.protocol.connectCalls).toBe(1);
    expect(h.protocol.closeCalls).toBe(1);
    expect(h.observer.verdict?.error).toBe(h.protocol.readVerdict);

    await h.observer.pollNow();
    expect(h.protocol.connectCalls).toBe(1);
    h.observer.drop('pty-codex');
  });

  it('still retries a transient failure through the ladder', async () => {
    const h = verdictHarness();
    h.protocol.fail = true;
    await h.observer.pollNow();
    expect(h.observer.verdict).toBeNull();
    h.protocol.fail = false;
    await h.observer.pollNow();
    expect(h.protocol.connectCalls).toBe(2);
    h.observer.drop('pty-codex');
  });
});

describe('Codex root history coverage', () => {
  it('does not advance an older-page cursor when the following lifecycle read fails', async () => {
    let badTurn = true;
    const cursors: string[] = [];
    const process = fakeAppServerAnswering((method, params) => {
      if (method === 'initialize')
        return { userAgent: 'exawatt-delegation/0.160.0 (fixture)' };
      if (method === 'thread/turns/list')
        return badTurn
          ? { data: [{}] }
          : {
              data: [{ id: 'turn', status: 'interrupted', completedAt: null }],
            };
      if (method === 'thread/items/list') {
        const cursor =
          typeof params.cursor === 'string' ? params.cursor : 'latest';
        cursors.push(cursor);
        if (cursor === 'latest')
          return {
            data: [{ item: { id: 'newest', type: 'reasoning' } }],
            nextCursor: 'older',
          };
        return {
          data: [
            {
              item: {
                id: 'question',
                type: 'agentMessage',
                delivery: 'async',
                questions: [{ title: 'Choose' }],
              },
            },
          ],
          nextCursor: 'oldest',
        };
      }
      return { data: [], nextCursor: null };
    });
    const client = new CodexAppServerClient(async () => process);
    try {
      await client.connect();
      await expect(client.rootObservation(ROOT)).rejects.toThrow(
        'invalid turn identity'
      );
      badTurn = false;
      expect((await client.rootObservation(ROOT)).questions).toContainEqual({
        id: 'question:0',
        turnId: null,
      });
      expect(cursors).toEqual(['latest', 'older', 'latest', 'older']);
    } finally {
      client.close();
    }
  });

  it('continues older pages across polls and catches a gap beyond the fresh page', async () => {
    let phase = 0;
    const itemReads: string[] = [];
    const row = (id: string, extra = {}) => ({
      item: { id, type: 'reasoning', ...extra },
    });
    const process = fakeAppServerAnswering((method, params) => {
      if (method === 'initialize')
        return { userAgent: 'exawatt-delegation/0.160.0 (fixture)' };
      if (method === 'thread/turns/list')
        return {
          data: [{ id: 'turn', status: 'interrupted', completedAt: null }],
        };
      if (method === 'thread/items/list') {
        const cursor =
          typeof params.cursor === 'string' ? params.cursor : 'latest';
        itemReads.push(cursor);
        if (cursor === 'latest')
          return phase === 0
            ? { data: [row('a')], nextCursor: 'older' }
            : { data: [row('c')], nextCursor: 'gap' };
        if (cursor === 'older')
          return { data: [row('old')], nextCursor: 'oldest' };
        if (cursor === 'oldest')
          return { data: [row('first')], nextCursor: null };
        if (cursor === 'gap')
          return {
            data: [
              row('question', {
                type: 'agentMessage',
                delivery: 'async',
                questions: [{ title: 'Choose' }],
              }),
              row('a'),
            ],
            nextCursor: 'older',
          };
      }
      return { data: [], nextCursor: null };
    });
    const client = new CodexAppServerClient(async () => process);
    try {
      await client.connect();
      expect((await client.rootObservation(ROOT)).coverage).toBe('partial');
      expect(itemReads).toEqual(['latest', 'older']);
      expect((await client.rootObservation(ROOT)).coverage).toBe('complete');
      phase = 1;
      const gap = await client.rootObservation(ROOT);
      expect(gap.questions).toContainEqual({ id: 'question:0', turnId: null });
      expect(gap.coverage).toBe('complete');
      expect(itemReads).toEqual([
        'latest',
        'older',
        'latest',
        'oldest',
        'latest',
        'gap',
      ]);
    } finally {
      client.close();
    }
  });
});

describe('CodexDelegationObserver', () => {
  const observers: CodexDelegationObserver[] = [];

  afterEach(() => {
    for (const observer of observers) observer.drop('pty-codex');
    observers.length = 0;
  });

  function harness() {
    const protocol = new FakeProtocol();
    const observations = new DelegationObservations();
    const monitor = new DelegationMonitor();
    const lifecycle: unknown[] = [];
    monitor.on('harness-event', (_id, event) => lifecycle.push(event));
    const sink: DelegationReportSink = {
      report: (id, event) => monitor.report(id, event),
      reconcileReportedChildren: (id, children, completed) =>
        monitor.reconcileReportedChildren(id, children, completed),
      clearReportedChildren: id => monitor.clearReportedChildren(id),
    };
    const observer = new CodexDelegationObserver({
      observations,
      clientFactory: () => protocol,
      pollIntervalMs: 60_000,
      sink,
      autoPoll: false,
    });
    observers.push(observer);
    observer.observe(session());
    return { protocol, monitor, lifecycle, observer, observations };
  }

  it('withdraws execution authority when the shared connection fails', async () => {
    const h = harness();
    Object.assign(h.protocol, {
      rootObservation: async () => ({
        turn: { id: 'turn', status: 'inProgress', completedAt: null },
        questions: [],
        answered: [],
      }),
    });
    await h.observer.pollNow();
    expect(h.monitor.getLive('pty-codex')?.ownTurn).toBe('generating');
    h.protocol.connect = async () => {
      throw new Error('disconnected');
    };
    await h.observer.pollNow();
    expect(h.monitor.getLive('pty-codex')).toMatchObject({
      ownTurn: 'unknown',
      requestCoverage: 'unavailable',
    });
  });

  it('publishes newly discovered live children before a positive root completion', async () => {
    const h = harness();
    let status = 'interrupted';
    Object.assign(h.protocol, {
      rootObservation: async () => ({
        turn: {
          id: 'root-turn',
          status,
          completedAt: status === 'completed' ? 10 : null,
        },
        questions: [],
        answered: [],
      }),
    });
    await h.observer.pollNow();
    status = 'completed';
    h.protocol.descendants = [child('new-child', 10)];
    h.protocol.turns.set('new-child', running());
    h.protocol.activity.set('new-child', 'started');
    const busyAtCompletion: boolean[] = [];
    h.monitor.on('harness-event', (_id, event) => {
      if (event.kind === 'turn-end')
        busyAtCompletion.push(h.monitor.isBusy('pty-codex'));
    });
    await h.observer.pollNow();
    expect(busyAtCompletion).toEqual([true]);
  });

  it('reads root lifecycle independently of child discovery and keeps a queued question through its turn', async () => {
    const h = harness();
    let status = 'interrupted';
    const questions = [{ id: 'question:0', turnId: 'root-turn' }];
    let answered: string[] = [];
    Object.assign(h.protocol, {
      rootObservation: async () => ({
        turn: {
          id: 'root-turn',
          status,
          completedAt: status === 'completed' ? 10 : null,
        },
        questions,
        answered,
      }),
    });
    await h.observer.pollNow();
    expect(h.monitor.getLive('pty-codex')).toMatchObject({
      ownTurn: 'unknown',
      blockedOn: 'question',
      request: 'working',
    });
    // A repeated snapshot is not a second request.
    await h.observer.pollNow();
    expect(
      h.lifecycle.filter(
        event => (event as { kind: string }).kind === 'blocked'
      )
    ).toHaveLength(1);
    answered = ['question:0'];
    await h.observer.pollNow();
    expect(h.monitor.getLive('pty-codex')).toMatchObject({
      ownTurn: 'unknown',
      blockedOn: null,
    });
    status = 'completed';
    await h.observer.pollNow();
    expect(h.monitor.getLive('pty-codex')).toBeNull();
    expect(
      h.lifecycle.filter(
        event => (event as { kind: string }).kind === 'turn-end'
      )
    ).toHaveLength(1);
  });

  it('releases a queued question with the turn that asked it, reply or no reply (BUG-264)', async () => {
    // The TUI clears its pending questions when the live turn completes
    // (`chatwidget/turn_runtime.rs`); holding one past that lit tabs amber for
    // questions Codex itself had dropped.
    const h = harness();
    let status = 'interrupted';
    Object.assign(h.protocol, {
      rootObservation: async () => ({
        turn: {
          id: 'root-turn',
          status,
          completedAt: status === 'completed' ? 10 : null,
        },
        questions: [{ id: 'question:0', turnId: 'root-turn' }],
        answered: [],
      }),
    });
    await h.observer.pollNow();
    expect(h.monitor.getLive('pty-codex')).toMatchObject({
      blockedOn: 'question',
      request: 'working',
    });
    status = 'completed';
    await h.observer.pollNow();
    expect(h.monitor.getLive('pty-codex')).toBeNull();
    expect(h.lifecycle).toContainEqual({
      kind: 'unblocked',
      reason: 'question',
      requestId: 'question:0',
    });
  });

  it('a child the parent reports completed is a finished child, not a live one', async () => {
    const h = harness();
    h.protocol.descendants = [child('email_recovery', 10)];
    h.protocol.turns.set('email_recovery', running());
    h.protocol.activity.set('email_recovery', 'completed');
    await h.observer.pollNow();
    expect(h.monitor.isBusy('pty-codex')).toBe(false);
    expect(h.monitor.getLive('pty-codex')).toBeNull();
  });

  it('never applies root truth after the source identity changes during its read', async () => {
    const h = harness();
    let resolve!: (value: {
      turn: null;
      questions: { id: string; turnId: string | null }[];
      answered: string[];
    }) => void;
    let started!: () => void;
    const reading = new Promise<void>(done => {
      started = done;
    });
    Object.assign(h.protocol, {
      rootObservation: () =>
        new Promise(done => {
          resolve = done;
          started();
        }),
    });
    const poll = h.observer.pollNow();
    await reading;
    h.observer.observe(session({ harnessSessionId: 'other-root' }));
    resolve({
      turn: null,
      questions: [{ id: 'wrong-question:0', turnId: null }],
      answered: [],
    });
    await poll;
    expect(h.monitor.getLive('pty-codex')).toBeNull();
  });

  it('reports an exact two-child census once and ends children by source ID', async () => {
    const h = harness();
    h.protocol.descendants = [child('map_release', 10), child('audit_ci', 20)];
    h.protocol.turns.set('map_release', running());
    h.protocol.turns.set('audit_ci', running());
    h.protocol.activity.set('map_release', 'started');
    h.protocol.activity.set('audit_ci', 'started');

    await h.observer.pollNow();
    expect(h.monitor.getLive('pty-codex')?.children).toEqual([
      {
        id: 'map_release',
        agentType: 'Codex',
        description: 'map release',
        startedAt: 10_000,
      },
      {
        id: 'audit_ci',
        agentType: 'Codex',
        description: 'audit ci',
        startedAt: 20_000,
      },
    ]);
    await h.observer.pollNow();
    expect(h.lifecycle).toHaveLength(2); // unchanged snapshots are idempotent

    h.protocol.descendants[0] = child('map_release', 10, { updatedAt: 30 });
    h.protocol.turns.set('map_release', completed());
    await h.observer.pollNow();
    expect(
      h.monitor.getLive('pty-codex')?.children.map(item => item.id)
    ).toEqual(['audit_ci']);
    expect(h.lifecycle[h.lifecycle.length - 1]).toEqual({
      kind: 'child-end',
      childId: 'map_release',
    });
  });

  it('uses parent-reported interruption and never process or recency heuristics', async () => {
    const h = harness();
    h.protocol.descendants = [child('stopped', 10)];
    h.protocol.turns.set('stopped', running());
    h.protocol.activity.set('stopped', 'interrupted');

    await h.observer.pollNow();
    expect(h.monitor.getLive('pty-codex')).toBeNull();
    expect(h.lifecycle).toEqual([]);
  });

  it('fails to absent and reconnects with a fresh authoritative snapshot', async () => {
    const h = harness();
    h.protocol.descendants = [child('child-1', 10)];
    h.protocol.turns.set('child-1', running());
    h.protocol.activity.set('child-1', 'started');
    await h.observer.pollNow();
    expect(h.monitor.isBusy('pty-codex')).toBe(true);

    h.protocol.fail = true;
    await h.observer.pollNow();
    expect(h.monitor.getLive('pty-codex')).toBeNull();
    // Withdrawing observation is not child completion.
    expect(
      h.lifecycle.filter(
        event => (event as { kind?: string }).kind === 'child-end'
      )
    ).toEqual([]);

    h.protocol.fail = false;
    await h.observer.pollNow();
    expect(h.monitor.getLive('pty-codex')?.children).toHaveLength(1);
  });

  it('restores a resumed child even when the provider timestamp did not change', async () => {
    const h = harness();
    h.protocol.descendants = [child('resumed', 10)];
    h.protocol.turns.set('resumed', {
      status: 'inProgress',
      completedAt: null,
    });
    await h.observer.pollNow();
    h.protocol.turns.set('resumed', completed());
    await h.observer.pollNow();
    expect(h.monitor.isBusy('pty-codex')).toBe(false);
    h.protocol.turns.set('resumed', {
      status: 'inProgress',
      completedAt: null,
    });
    await h.observer.pollNow();
    expect(
      h.monitor.getLive('pty-codex')?.children.map(item => item.id)
    ).toEqual(['resumed']);
  });

  it.each(['failed', 'interrupted', 'absent'] as const)(
    'withdraws a %s child without announcing a completed result',
    async status => {
      const h = harness();
      h.protocol.descendants = [child('child', 10)];
      h.protocol.turns.set('child', {
        status: 'inProgress',
        completedAt: null,
      });
      await h.observer.pollNow();
      if (status === 'absent') h.protocol.descendants = [];
      else h.protocol.turns.set('child', { status, completedAt: 20 });
      await h.observer.pollNow();
      expect(h.monitor.isBusy('pty-codex')).toBe(false);
      expect(h.lifecycle).not.toContainEqual({
        kind: 'child-end',
        childId: 'child',
      });
    }
  );

  it('does not publish an in-flight census after an A → B → A identity change', async () => {
    const h = harness();
    let resolve!: (value: CodexChildThread[]) => void;
    h.protocol.listDescendants = () =>
      new Promise(done => {
        resolve = done;
      });
    const poll = h.observer.pollNow();
    // Wait for the protocol read to begin, not for an arbitrary duration.
    await Promise.resolve();
    h.observer.observe(session({ harnessSessionId: 'other-root' }));
    h.observer.observe(session());
    h.protocol.turns.set('old-child', {
      status: 'inProgress',
      completedAt: null,
    });
    resolve([child('old-child', 10)]);
    await poll;
    expect(h.monitor.getLive('pty-codex')).toBeNull();
    expect(h.lifecycle).toEqual([]);
  });

  it('keeps a healthy Session current when another snapshot fails', async () => {
    const h = harness();
    h.observer.observe(
      session({ id: 'other-pty', harnessSessionId: 'other-root' })
    );
    h.protocol.listDescendants = async (root?: string) => {
      if (root === 'other-root') throw new Error('unavailable thread');
      return [child('healthy-child', 10)];
    };
    h.protocol.turns.set('healthy-child', {
      status: 'inProgress',
      completedAt: null,
    });
    await h.observer.pollNow();
    expect(
      h.monitor.getLive('pty-codex')?.children.map(item => item.id)
    ).toEqual(['healthy-child']);
    expect(h.monitor.getLive('other-pty')).toBeNull();
    h.observer.drop('other-pty');
  });

  // BUG-183, the release-candidate reproduction. Session A's lineage page is
  // over Exawatt's own 2 MiB frame cap. That used to be stored as a verdict
  // about the binary with no expiry: every later poll skipped every Session,
  // so Session B's finished child stayed painted live, and the health line
  // said Codex refused a read. Driven through the real client, whose frame
  // handling is where the cross-Session failure began.
  it("does not let one Session's unreadable data freeze another Session", async () => {
    const OTHER = 'other-root';
    let otherChild: CodexTurnSummary = {
      status: 'inProgress',
      completedAt: null,
    };
    const process = fakeAppServerAnswering((method, params) => {
      if (method === 'initialize')
        return { userAgent: 'exawatt-delegation/0.147.0 (fixture)' };
      if (method === 'thread/list')
        return params.ancestorThreadId === ROOT
          ? {
              data: [
                child('huge', 1, { agentNickname: 'x'.repeat(2_200_000) }),
              ],
              nextCursor: null,
            }
          : {
              data: [child('b-child', 5, { parentThreadId: OTHER })],
              nextCursor: null,
            };
      if (method === 'thread/turns/list')
        return {
          data: [
            params.threadId === ROOT || params.threadId === OTHER
              ? { id: 'baseline', status: 'completed', completedAt: 1 }
              : otherChild,
          ],
        };
      return { data: [], nextCursor: null };
    });
    const client = new CodexAppServerClient(async () => process);
    const observations = new DelegationObservations();
    const monitor = new DelegationMonitor();
    const observer = new CodexDelegationObserver({
      observations,
      clientFactory: () => client,
      pollIntervalMs: 60_000,
      autoPoll: false,
      sink: {
        report: (id, event) => monitor.report(id, event),
        reconcileReportedChildren: (id, children, completed) =>
          monitor.reconcileReportedChildren(id, children, completed),
        clearReportedChildren: id => monitor.clearReportedChildren(id),
      },
    });
    observers.push(observer);
    observer.observe(session());
    observer.observe(session({ id: 'pty-other', harnessSessionId: OTHER }));

    await observer.pollNow();
    expect(monitor.getLive('pty-other')?.children.map(c => c.id)).toEqual([
      'b-child',
    ]);
    expect(monitor.getLive('pty-codex')).toBeNull();
    expect(observer.verdict).toBeNull();

    // Session B's child finishes. B must say so on the next poll.
    otherChild = completed();
    await observer.pollNow();
    expect(monitor.getLive('pty-other')).toBeNull();
    expect(observer.verdict).toBeNull();
    expect(process.killed).toBe(false);

    // The health line names Exawatt's reading of one Session, not Codex.
    const fact = observations.fact('codex');
    expect(fact?.state).toBe('degraded');
    expect(fact?.detail).toMatch(/Exawatt could not read/u);
    expect(fact?.detail).not.toMatch(/does not support|refused/u);
    observer.drop('pty-other');
  });

  it("retries one Session's unreadable read on its own ladder, not every poll", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const h = harness();
      let lineageReads = 0;
      h.protocol.listDescendants = async () => {
        lineageReads += 1;
        throw new CodexSessionDataError(
          'thread/list row 0 has an invalid child shape'
        );
      };
      await h.observer.pollNow();
      await h.observer.pollNow();
      expect(lineageReads).toBe(1);
      expect(h.protocol.closeCalls).toBe(0);
      expect(h.observations.fact('codex')?.state).toBe('unavailable');
      now += 1_000;
      await h.observer.pollNow();
      expect(lineageReads).toBe(2);
      // The ladder doubles; a success clears it.
      now += 1_000;
      await h.observer.pollNow();
      expect(lineageReads).toBe(2);
      h.protocol.listDescendants = async () => {
        lineageReads += 1;
        return [];
      };
      now += 1_000;
      await h.observer.pollNow();
      await h.observer.pollNow();
      expect(lineageReads).toBe(4);
      expect(h.observations.fact('codex')?.state).toBe('ready');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('withdraws every Session when a read meets a verdict about the binary', async () => {
    const h = harness();
    h.observer.observe(
      session({ id: 'other-pty', harnessSessionId: 'other-root' })
    );
    h.protocol.listDescendants = async (root?: string) => {
      if (root === 'other-root')
        throw new CodexProtocolIncompatibleError(
          'JSON-RPC response has no result'
        );
      return [child('healthy-child', 10)];
    };
    h.protocol.turns.set('healthy-child', {
      status: 'inProgress',
      completedAt: null,
    });
    await h.observer.pollNow();
    expect(h.observer.verdict).not.toBeNull();
    // A verdict stops every Session's reads, so none may keep a census
    // painted from before it.
    expect(h.monitor.getLive('pty-codex')).toBeNull();
    expect(h.monitor.getLive('other-pty')).toBeNull();
    expect(h.observations.fact('codex')?.detail).toMatch(/does not support/u);
    h.observer.drop('other-pty');
  });

  it('bounds protocol concurrency across historical children and multiple Sessions', async () => {
    const h = harness();
    const roots = Array.from(
      { length: CODEX_OBSERVER_MAX_CONCURRENT_READS + 1 },
      (_, i) => `root-${i}`
    );
    for (const root of roots)
      h.observer.observe(session({ id: root, harnessSessionId: root }));
    h.protocol.descendants = Array.from(
      { length: CODEX_OBSERVER_MAX_CONCURRENT_READS * 2 },
      (_, i) => child(`child-${i}`, i)
    );
    let inFlight = 0;
    let peak = 0;
    let reads = 0;
    h.protocol.latestTurn = async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      // Yield one protocol response turn; host speed does not affect the bound.
      await Promise.resolve();
      inFlight -= 1;
      reads += 1;
      return completed();
    };
    await h.observer.pollNow();
    expect(peak).toBeLessThanOrEqual(CODEX_OBSERVER_MAX_CONCURRENT_READS);
    expect(reads).toBe((roots.length + 1) * h.protocol.descendants.length);
    expect(inFlight).toBe(0);
    for (const root of roots) h.observer.drop(root);
  });

  it('settles every child read despite failures without leaking work', async () => {
    const h = harness();
    h.protocol.descendants = Array.from(
      { length: CODEX_OBSERVER_MAX_CONCURRENT_READS * 2 },
      (_, i) => child(`child-${i}`, i)
    );
    let reads = 0;
    let inFlight = 0;
    h.protocol.latestTurn = async () => {
      reads += 1;
      inFlight += 1;
      await Promise.resolve();
      inFlight -= 1;
      throw new Error('disconnected');
    };
    await h.observer.pollNow();
    expect(reads).toBe(h.protocol.descendants.length);
    expect(inFlight).toBe(0);
    expect(h.monitor.getLive('pty-codex')).toBeNull();
  });

  it('isolates failed turn reads, parent activity refusals, and missing activities', async () => {
    const h = harness();
    h.protocol.descendants = [
      child('unreadable', 1),
      child('verified', 2),
      child('ambiguous', 3),
      child('nested', 4, { parentThreadId: 'other-parent' }),
    ];
    h.protocol.latestTurn = async id => {
      if (id === 'unreadable') throw new Error('thread unavailable');
      return id === 'verified'
        ? { status: 'inProgress', completedAt: null }
        : running();
    };
    h.protocol.latestSubagentActivity = async parent => {
      if (parent === ROOT)
        throw new CodexProtocolReadError(
          'thread/items/list',
          -32601,
          'method not supported'
        );
      return new Map<string, CodexSubagentActivity>([['nested', 'started']]);
    };
    await h.observer.pollNow();
    expect(
      h.monitor.getLive('pty-codex')?.children.map(item => item.id)
    ).toEqual(['verified', 'nested']);
    expect(h.observations.fact('codex')).toMatchObject({
      state: 'degraded',
      basis: 'observed',
    });
    expect(
      h.lifecycle.filter(
        event => (event as { kind: string }).kind === 'child-end'
      )
    ).toEqual([]);
    // Recovery is live protocol evidence, never a version blacklist.
    h.protocol.latestTurn = async () => ({
      status: 'inProgress',
      completedAt: null,
    });
    await h.observer.pollNow();
    expect(h.monitor.getLive('pty-codex')?.children).toHaveLength(4);
    expect(h.observations.fact('codex')?.state).toBe('ready');
    h.protocol.latestTurn = async () => running();
    h.protocol.latestSubagentActivity = async () => new Map();
    await h.observer.pollNow();
    expect(h.monitor.getLive('pty-codex')).toBeNull();
    expect(h.observations.fact('codex')?.state).toBe('unavailable');
  });

  it('publishes successful zero separately from an unavailable census and drops exited roots', async () => {
    const h = harness();
    await h.observer.pollNow();
    expect(h.monitor.getLive('pty-codex')).toBeNull();
    expect(h.observations.fact('codex')?.state).toBe('ready');
    h.protocol.fail = true;
    await h.observer.pollNow();
    expect(h.observations.fact('codex')?.state).toBe('unavailable');
    h.observer.drop('pty-codex');
    expect(h.observations.fact('codex')).toBeNull();
  });

  it('drives Agent, Team, and Fleet through the existing source-agnostic model', async () => {
    const h = harness();
    h.protocol.descendants = [child('alpha', 10), child('beta', 20)];
    h.protocol.turns.set('alpha', running());
    h.protocol.turns.set('beta', running());
    h.protocol.activity.set('alpha', 'started');
    h.protocol.activity.set('beta', 'started');
    await h.observer.pollNow();
    const delegation = h.monitor.getLive('pty-codex')!;

    // Agent altitude: a quiet parent with live children is still working.
    expect(
      sessionGlyphState({
        working: false,
        agent: true,
        started: true,
        delegatedBusy: delegation.children.length > 0,
        ownTurn: delegation.ownTurn,
      })
    ).toBe('working');

    // Team altitude: the shared local transport makes the same decision.
    expect(
      sessionStatus(
        {
          exited: false,
          exitCode: null,
          harness: 'codex',
          working: false,
          engaged: true,
          delegation,
        },
        1,
        100_000,
        15_000
      )
    ).toBe('working');

    // Fleet altitude: the existing board selector receives two real units.
    const agent = sessionToAgent(
      {
        ...session(),
        delegation,
        working: false,
        engaged: true,
      },
      1,
      100_000,
      15_000
    );
    const layout = selectSpatialBoardLayout({
      agents: { [agent.id]: agent },
      metrics: {
        activeCount: 1,
        blockedCount: 0,
        idleCount: 0,
        totalCost: 0,
        totalTokens: 0,
        totalCostRate: 0,
        costByProject: {},
      },
      lastUpdated: 1,
    });
    expect(selectSpatialDelegationUnits(layout)).toHaveLength(2);
  });
});

describe('the account usage read (ENG-038 slice 2)', () => {
  it('asks the app-server for account rate limits with reset details', async () => {
    const seen: Array<{ method: string; params: Record<string, unknown> }> = [];
    const child = fakeAppServerAnswering((method, params) => {
      seen.push({ method, params });
      return method === 'initialize'
        ? { userAgent: 'exawatt-delegation/0.158.0 (fixture)' }
        : { rateLimits: { limitId: 'codex' } };
    });
    const client = new CodexAppServerClient(async () => child);
    await client.connect();
    await expect(client.accountRateLimits()).resolves.toEqual({
      rateLimits: { limitId: 'codex' },
    });
    const read = seen.find(r => r.method === 'account/rateLimits/read');
    // Details are requested: skipping them would drop every expiry.
    expect(read?.params).toEqual({});
    client.close();
  });
});
