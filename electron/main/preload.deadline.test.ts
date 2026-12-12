import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopBridge } from '@exawatt/core/desktop-bridge';
import { readBridgeTimeout } from '@exawatt/core/desktop-bridge';

// @scans packages/core/src/desktop-bridge/channels.ts

/**
 * Preload's `invoke` is the one door from the renderer to main, so the
 * deadline is tested here, through the real preload module over a fake
 * `ipcRenderer`: what a caller of `window.electron` sees when main answers,
 * refuses, or never answers (BUG-362).
 */
const ipc = vi.hoisted(() => ({
  invoke: vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>(),
  exposed: {} as Record<string, unknown>,
}));
vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (key: string, api: unknown) => {
      ipc.exposed[key] = api;
    },
  },
  ipcRenderer: {
    invoke: ipc.invoke,
    sendSync: () => undefined,
    on: () => undefined,
    removeListener: () => undefined,
  },
}));

type Preload = typeof import('./preload');

async function loadPreload(): Promise<{
  bridge: DesktopBridge;
  preload: Preload;
}> {
  vi.resetModules();
  const preload = await import('./preload');
  return { bridge: ipc.exposed.electron as DesktopBridge, preload };
}

/** Main's answers by channel; a channel left out is never answered. */
function main(answers: Record<string, () => Promise<unknown>>): void {
  ipc.invoke.mockImplementation(channel =>
    answers[channel] ? answers[channel]() : new Promise(() => undefined)
  );
}

const reports = () =>
  ipc.invoke.mock.calls.filter(
    ([channel]) => channel === 'app:bridge-unanswered'
  );

beforeEach(() => {
  vi.useFakeTimers();
  ipc.invoke.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the channel class table', () => {
  it('classes every request channel of the contract, and nothing else', async () => {
    const { preload } = await loadPreload();
    const contract = readFileSync(
      path.join(
        __dirname,
        '../../packages/core/src/desktop-bridge/channels.ts'
      ),
      'utf8'
    );
    const requests = contract.slice(
      contract.indexOf('interface RequestTable {'),
      contract.indexOf('interface SyncRequestTable {')
    );
    const channels = [...requests.matchAll(/^ {2}'([^']+)': Call</gm)].map(
      match => match[1]
    );
    expect(channels.length).toBeGreaterThan(100);
    expect(Object.keys(preload.BRIDGE_CHANNEL_CLASS).sort()).toEqual(
      [...channels].sort()
    );
    for (const channelClass of Object.values(preload.BRIDGE_CHANNEL_CLASS)) {
      expect(preload.BRIDGE_CLASS_DEADLINE_MS).toHaveProperty(channelClass);
    }
  });

  it('gives every class but the operator a deadline, longer for longer work', async () => {
    const { preload } = await loadPreload();
    const { read, write, probe, process, long, operator } =
      preload.BRIDGE_CLASS_DEADLINE_MS;
    expect(operator).toBeNull();
    expect(read).toBeGreaterThan(0);
    expect([read, write, probe, process, long]).toEqual(
      [read, write, probe, process, long].sort((a, b) => a - b)
    );
  });

  it("never gives up before main's own bound for the same work", async () => {
    const { preload } = await loadPreload();
    const { SHUTDOWN_WAITS } = await import('./shutdown-coordinator');
    const deadlines = preload.BRIDGE_CLASS_DEADLINE_MS;
    expect(deadlines.write).toBeGreaterThanOrEqual(
      SHUTDOWN_WAITS['history-saving'].deadlineMs
    );
    expect(deadlines.process).toBeGreaterThan(
      SHUTDOWN_WAITS['agents-starting'].deadlineMs
    );
  });

  it('puts no deadline on a call that waits on the person', async () => {
    const { bridge } = await loadPreload();
    main({});
    const settled = vi.fn();
    void bridge.dialog.openDirectory('Open').then(settled, settled);
    void bridge.app.moveToApplications().then(settled, settled);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(settled).not.toHaveBeenCalled();
    expect(reports()).toEqual([]);
  });
});

describe("preload's deadline", () => {
  it('hands back what main answered and holds no timer after', async () => {
    const { bridge } = await loadPreload();
    main({ 'workspace:load': async () => ({ projects: [] }) });
    await expect(bridge.workspace.load()).resolves.toEqual({ projects: [] });
    expect(vi.getTimerCount()).toBe(0);
    expect(reports()).toEqual([]);
  });

  it('waits for a slow Project scan across batches of Git probes', async () => {
    const { bridge } = await loadPreload();
    // A library of 200 directories at eight probes per batch can spend
    // 125 s in Git alone. Suggestions can join as many folders too.
    const scanMs = Math.ceil(200 / 8) * 5_000;
    let finish!: () => void;
    const scanned = new Promise<void>(resolve => {
      finish = resolve;
    });
    const scan = { ok: true, candidates: [] };
    const suggestions = {
      ok: true,
      suggestions: [],
      stores: [],
      readAt: Date.now(),
    };
    main({
      'projects:scan-directory': () => scanned.then(() => scan),
      'projects:suggestions': () => scanned.then(() => suggestions),
    });
    const results = Promise.allSettled([
      bridge.projects.scanDirectory('/work'),
      bridge.projects.suggestions(),
    ]);
    await vi.advanceTimersByTimeAsync(scanMs);
    finish();
    await expect(results).resolves.toEqual([
      { status: 'fulfilled', value: scan },
      { status: 'fulfilled', value: suggestions },
    ]);
    expect(reports()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects with main's own failure, which is not a timeout", async () => {
    const { bridge } = await loadPreload();
    const failure = new Error(
      "Error invoking remote method 'workspace:load': Error: unreadable"
    );
    main({ 'workspace:load': () => Promise.reject(failure) });
    const error = await bridge.workspace.load().catch(e => e);
    expect(error).toBe(failure);
    expect(readBridgeTimeout(error)).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    expect(reports()).toEqual([]);
  });

  it('ends a call main never answers at its deadline, not before, as a timeout the contract recognises', async () => {
    const { bridge, preload } = await loadPreload();
    main({ 'app:bridge-unanswered': async () => undefined });
    const deadlineMs =
      preload.BRIDGE_CLASS_DEADLINE_MS[
        preload.BRIDGE_CHANNEL_CLASS['workspace:load']
      ];
    const settled = vi.fn();
    const call = bridge.workspace.load();
    void call.then(settled, settled);

    await vi.advanceTimersByTimeAsync(deadlineMs - 1);
    expect(settled).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    const error = await call.catch(e => e);
    expect(error).toBeInstanceOf(Error);
    // contextBridge rebuilds the Error from its message and nothing else.
    expect(readBridgeTimeout(new Error((error as Error).message))).toEqual({
      channel: 'workspace:load',
      deadlineMs,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tells main which channel it stopped waiting on, once, with no deadline on the report itself', async () => {
    const { bridge, preload } = await loadPreload();
    main({});
    const deadlineMs =
      preload.BRIDGE_CLASS_DEADLINE_MS[
        preload.BRIDGE_CHANNEL_CLASS['pty:create']
      ];
    const call = bridge.pty
      .create({ harness: 'claude', cwd: '/work', cols: 80, rows: 24 })
      .catch(e => e);
    await vi.advanceTimersByTimeAsync(deadlineMs);
    await call;
    expect(reports()).toEqual([
      [
        'app:bridge-unanswered',
        { channel: 'pty:create', deadlineMs, at: Date.now(), suppressed: 0 },
      ],
    ]);
    // The report is unanswered too; it must not start a chain of reports.
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(reports()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives a call a fresh wait after suspension and takes its answer exactly once', async () => {
    const { bridge, preload } = await loadPreload();
    const deadline = preload.BRIDGE_CLASS_DEADLINE_MS.read;
    let reply!: () => void;
    main({
      'workspace:load': () =>
        new Promise(resolve => {
          reply = () => resolve({ projects: [] });
        }),
    });
    const call = bridge.workspace.load();
    vi.setSystemTime(Date.now() + 60 * 60_000);
    await vi.advanceTimersByTimeAsync(deadline);
    expect(reports()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(1);
    reply();
    await expect(call).resolves.toEqual({ projects: [] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still ends the call after repeated suspensions', async () => {
    const { bridge, preload } = await loadPreload();
    main({});
    const deadline = preload.BRIDGE_CLASS_DEADLINE_MS.read;
    const call = bridge.workspace.load().catch(readBridgeTimeout);
    for (let cycle = 0; cycle < 10 && vi.getTimerCount(); cycle++) {
      vi.setSystemTime(Date.now() + 60 * 60_000);
      await vi.advanceTimersByTimeAsync(deadline);
    }
    expect(vi.getTimerCount()).toBe(0);
    await expect(call).resolves.toEqual({
      channel: 'workspace:load',
      deadlineMs: deadline,
    });
    expect(reports()).toHaveLength(1);
  });

  it('a broken report cannot hold a timeout or turn it into a failure', async () => {
    const { bridge } = await loadPreload();
    main({
      'app:bridge-unanswered': () => {
        throw new Error('no channel');
      },
    });
    const call = bridge.pty.list().catch(readBridgeTimeout);
    await vi.runAllTimersAsync();
    await expect(call).resolves.toMatchObject({ channel: 'pty:list' });
  });

  it('drops an answer that arrives after the deadline, quietly', async () => {
    const { bridge } = await loadPreload();
    let answer: (value: unknown) => void = () => undefined;
    main({
      'workspace:save': () =>
        new Promise(resolve => {
          answer = resolve;
        }),
      'app:bridge-unanswered': async () => undefined,
    });
    const settled = vi.fn();
    void bridge.workspace.save({}).then(
      () => settled('answered'),
      () => settled('rejected')
    );
    await vi.runAllTimersAsync();
    answer(undefined);
    await vi.runAllTimersAsync();
    expect(settled.mock.calls).toEqual([['rejected']]);
  });

  it('limits the burst when main stops answering, then counts withheld reports on recovery', async () => {
    const { bridge, preload } = await loadPreload();
    main({});
    const calls = Array.from({ length: 30 }, () =>
      bridge.pty.list().catch(e => e)
    );
    await vi.runAllTimersAsync();
    const errors = await Promise.all(calls);
    expect(errors.every(error => readBridgeTimeout(error) !== null)).toBe(true);
    expect(reports().length).toBeGreaterThan(0);
    const sent = reports().length;
    expect(sent).toBeLessThan(calls.length);

    // Even if none of the original reports ever settles, they cannot
    // permanently silence the next deadline.
    await vi.advanceTimersByTimeAsync(preload.BRIDGE_CLASS_DEADLINE_MS.write);
    const retry = bridge.pty.list().catch(readBridgeTimeout);
    await vi.runAllTimersAsync();
    await retry;
    expect(reports()).toHaveLength(sent + 1);
    expect(reports()[sent][1]).toMatchObject({
      suppressed: calls.length - sent,
    });
  });

  it('reports again once main answered the earlier reports', async () => {
    const { bridge } = await loadPreload();
    main({ 'app:bridge-unanswered': async () => undefined });
    for (let round = 0; round < 30; round += 1) {
      const call = bridge.pty.list().catch(e => e);
      await vi.runAllTimersAsync();
      await call;
    }
    expect(reports()).toHaveLength(30);
  });
});
