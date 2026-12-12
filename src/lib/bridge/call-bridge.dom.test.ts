import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BridgeFailureReport } from '@exawatt/core/desktop-bridge';
import {
  installBridgeDouble,
  removeBridgeDouble,
  unansweredBridgeCall,
} from '@/test-support/desktop-bridge-double';
import {
  callBridge,
  readBridge,
  resetBridgeReadsForTests,
} from './call-bridge';

function bridge(
  spec: Omit<Parameters<typeof installBridgeDouble>[0], 'app'> = {}
) {
  const reports: BridgeFailureReport[] = [];
  const renderError = vi.fn(async () => undefined);
  installBridgeDouble({
    ...spec,
    app: {
      reportRenderError: renderError,
      reportBridgeFailure: async report => {
        reports.push(report);
      },
    },
  });
  return reports;
}

afterEach(() => {
  removeBridgeDouble();
  resetBridgeReadsForTests();
  vi.useRealTimers();
});

describe('callBridge', () => {
  it("answers with main's value and reports nothing", async () => {
    const reports = bridge({ pty: { list: async () => [] } });
    await expect(
      callBridge('pty.list', () => window.electron!.pty.list())
    ).resolves.toEqual({ status: 'answered', value: [] });
    expect(reports).toEqual([]);
  });

  it("maps main's refusal to failed, with main's sentence and the original error", async () => {
    const refusal = new Error(
      "Error invoking remote method 'pty:close-session': Error: This Session already has an operation in progress."
    );
    const reports = bridge({
      pty: { closeSession: () => Promise.reject(refusal) },
    });
    const outcome = await callBridge('pty.closeSession', () =>
      window.electron!.pty.closeSession('session-1')
    );
    expect(outcome).toEqual({
      status: 'failed',
      error: refusal,
      message: 'This Session already has an operation in progress.',
    });
    expect(reports).toEqual([{ label: 'pty.closeSession' }]);
    expect(window.electron!.app.reportRenderError).not.toHaveBeenCalled();
  });

  it('maps a call main never answers to unanswered, never to failed or to an empty answer', async () => {
    vi.useFakeTimers();
    const reports = bridge({
      pty: { closeSession: unansweredBridgeCall('pty:close-session', 2_000) },
    });
    const settled = vi.fn();
    const call = callBridge('pty.closeSession', () =>
      window.electron!.pty.closeSession('session-1')
    );
    void call.then(settled);

    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(await call).toEqual({
      status: 'unanswered',
      timeout: { channel: 'pty:close-session', deadlineMs: 2_000 },
    });
    expect(reports).toEqual([]);
    expect(window.electron!.app.reportRenderError).not.toHaveBeenCalled();
  });

  it('keeps what the call was given out of the report', async () => {
    const reports = bridge({
      pty: {
        copyText: (text: string) =>
          Promise.reject(new Error(`cannot copy ${text}`)),
      },
    });
    await callBridge('pty.copyText', () =>
      window.electron!.pty.copyText('the operator typed this')
    );
    expect(JSON.stringify(reports)).not.toContain('the operator typed this');
  });

  it('never rejects: a call that throws before it starts is failed', async () => {
    const reports = bridge();
    const outcome = await callBridge('pty.list', () =>
      // No `pty` namespace on this bridge: the member read throws.
      window.electron!.pty.list()
    );
    expect(outcome.status).toBe('failed');
    expect(reports).toHaveLength(1);
  });

  it('classifies an unreadable rejection without rejecting the caller', async () => {
    const reports = bridge();
    const unreadable = Object.create(null);
    await expect(
      callBridge('pty.list', () => Promise.reject(unreadable))
    ).resolves.toMatchObject({ status: 'failed' });
    expect(reports).toEqual([{ label: 'pty.list' }]);
  });

  it('still answers when the report cannot be made', async () => {
    installBridgeDouble({
      app: {
        reportBridgeFailure: () => {
          throw new Error('no log');
        },
      },
      pty: { list: () => Promise.reject(new Error('nope')) },
    });
    await expect(
      callBridge('pty.list', () => window.electron!.pty.list())
    ).resolves.toMatchObject({ status: 'failed', message: 'nope' });

    removeBridgeDouble();
    await expect(
      callBridge('pty.list', () => Promise.reject(new Error('no bridge')))
    ).resolves.toMatchObject({ status: 'failed', message: 'no bridge' });
  });
});

describe('readBridge', () => {
  it('reports a run of failed reads once, until it recovers', async () => {
    let answers = false;
    const reports = bridge({
      pty: {
        list: () =>
          answers ? Promise.resolve([]) : Promise.reject(new Error('down')),
      },
    });
    const poll = () =>
      readBridge('pty.list', () => window.electron!.pty.list());

    expect((await poll()).status).toBe('failed');
    expect((await poll()).status).toBe('failed');
    expect((await poll()).status).toBe('failed');
    expect(reports).toHaveLength(1);
    expect(reports).toEqual([{ label: 'pty.list' }]);

    answers = true;
    expect(await poll()).toEqual({ status: 'answered', value: [] });
    expect(reports).toHaveLength(1);

    // A healthy read says nothing, and a new run is reported again.
    await poll();
    expect(reports).toHaveLength(1);
    answers = false;
    await poll();
    expect(reports).toHaveLength(2);
  });

  it('preserves a typed refusal, reports it once and contains a malformed answer', async () => {
    const reports = bridge();
    const answer = { ok: false, reason: 'private' };
    const read = () =>
      readBridge(
        'bus.list',
        async () => answer,
        result => result.ok
      );
    expect(await read()).toEqual({ status: 'answered', value: answer });
    await read();
    await expect(
      readBridge(
        'bus.list',
        async () => null,
        () => {
          throw new Error('malformed');
        }
      )
    ).resolves.toMatchObject({ status: 'failed' });
    expect(reports).toEqual([{ label: 'bus.list' }]);
  });

  it('keeps each label to its own run', async () => {
    const reports = bridge({
      pty: {
        list: () => Promise.reject(new Error('down')),
        closedSessions: () => Promise.reject(new Error('down')),
      },
    });
    await readBridge('pty.list', () => window.electron!.pty.list());
    await readBridge('pty.closedSessions', () =>
      window.electron!.pty.closedSessions()
    );
    await readBridge('pty.list', () => window.electron!.pty.list());
    expect(reports.map(report => report.label)).toEqual([
      expect.stringContaining('pty.list'),
      expect.stringContaining('pty.closedSessions'),
    ]);
  });

  it('gives a poll main never answers the unanswered outcome on every tick without duplicating preload reports', async () => {
    vi.useFakeTimers();
    const reports = bridge({
      workspace: { load: unansweredBridgeCall('workspace:load', 1_000) },
    });
    const outcomes: string[] = [];
    const tick = () =>
      void readBridge('workspace.load', () =>
        window.electron!.workspace.load()
      ).then(outcome => outcomes.push(outcome.status));
    tick();
    await vi.advanceTimersByTimeAsync(500);
    tick();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(outcomes).toEqual(['unanswered', 'unanswered']);
    expect(reports).toEqual([]);
  });
});
