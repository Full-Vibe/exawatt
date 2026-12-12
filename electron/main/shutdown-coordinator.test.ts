import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ShutdownStatus } from '@exawatt/core/desktop-bridge';
import {
  SHUTDOWN_WAITS,
  ShutdownCoordinator,
  shutdownCopy,
  type CheckpointResult,
  type Confirmation,
  type ShutdownDependencies,
} from './shutdown-coordinator';

const never = <T>() => new Promise<T>(() => undefined);
const confirmed: Confirmation = { status: 'confirmed' };
const declined: Confirmation = { status: 'declined' };
/** The `shutdown.stopped` record a recorder saw, if any. */
const stoppedRecord = (record: ReturnType<typeof vi.fn>) =>
  record.mock.calls.find(([event]) => event === 'shutdown.stopped')?.[1];

function dependencies(overrides: Partial<ShutdownDependencies> = {}) {
  const order: string[] = [];
  const statuses: ShutdownStatus[] = [];
  const deps: ShutdownDependencies = {
    countLive: () => ({ agents: 2, shells: 1 }),
    confirm: async () => (order.push('confirm'), confirmed),
    prepareUpdate: async () => (order.push('prepare'), null),
    updateRefused: reason => void order.push(`refused:${reason}`),
    pauseNewWork: () => void order.push('pause'),
    resumeNewWork: () => void order.push('resume'),
    settleStarts: async () => void order.push('settle'),
    settleIdentities: async () => void order.push('identities'),
    captureHeldState: async intent => void order.push(`held:${intent}`),
    checkpoint: async (_intent, stage) => (
      order.push(`checkpoint:${stage}`),
      'saved' as const
    ),
    confirmWithoutCheckpoint: async () => confirmed,
    flushHistory: async () => void order.push('flush'),
    stopProcesses: async () => void order.push('stop'),
    markClean: async () => void order.push('clean'),
    closing: [{ name: 'services', run: () => void order.push('close') }],
    handOff: async intent => (order.push(`handoff:${intent}`), null),
    recordInstallFailure: async reason => void order.push(`record:${reason}`),
    relaunchAfterFailedInstall: async () => void order.push('relaunch'),
    status: status => void statuses.push(status),
    ...overrides,
  };
  return { deps, order, statuses };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('ShutdownCoordinator', () => {
  it('cancels without checkpointing or stopping', async () => {
    const { deps, order } = dependencies({
      confirm: async () => declined,
    });
    const coordinator = new ShutdownCoordinator(deps);
    await expect(coordinator.request('quit')).resolves.toBe(false);
    expect(order).toEqual(['resume']);
    expect(coordinator.phase).toBe('idle');
  });

  // BUG-355: the confirmation never appeared, its timeout read as Cancel,
  // and the quit ended with nothing on screen and nothing in the log.
  describe('a quit that stops says why', () => {
    const endings: Array<{
      name: string;
      reason: string;
      intent?: 'quit' | 'update';
      patch: Partial<ShutdownDependencies>;
      /** Stops by itself; otherwise the test cancels the first wait. */
      cancel?: boolean;
    }> = [
      {
        name: 'the operator declines',
        reason: 'declined',
        patch: { confirm: async () => declined },
      },
      {
        name: 'the confirmation could not be asked',
        reason: 'could-not-ask',
        patch: {
          confirm: async () => ({ status: 'unasked', detail: 'no display' }),
        },
      },
      {
        name: 'the second confirmation could not be asked',
        reason: 'could-not-ask',
        patch: {
          checkpoint: async () => 'failed',
          confirmWithoutCheckpoint: async () => ({
            status: 'unasked',
            detail: 'no display',
          }),
        },
      },
      {
        name: 'the operator declines to go on without a save',
        reason: 'declined',
        patch: {
          checkpoint: async () => 'unanswered',
          confirmWithoutCheckpoint: async () => declined,
        },
      },
      {
        name: 'the installer refuses',
        reason: 'update-refused',
        intent: 'update',
        patch: { prepareUpdate: async () => 'bundle mismatch' },
      },
      {
        name: 'a step fails',
        reason: 'failed',
        patch: {
          stopProcesses: async () => {
            throw new Error('survivor');
          },
        },
      },
      {
        name: 'a confirmation throws',
        reason: 'failed',
        patch: {
          confirm: async () => {
            throw new Error('boom');
          },
        },
      },
      {
        name: 'the operator cancels a wait',
        reason: 'cancelled',
        patch: { settleStarts: () => never() },
        cancel: true,
      },
    ];

    for (const ending of endings) {
      it(`when ${ending.name}: one record, the reason on the idle status, and new work resumed`, async () => {
        const record = vi.fn();
        const { deps, order, statuses } = dependencies({
          record,
          now: () => 1_234,
          ...ending.patch,
        });
        const coordinator = new ShutdownCoordinator(deps);
        const intent = ending.intent ?? 'quit';
        const result = coordinator.request(intent);
        if (ending.cancel) {
          await vi.waitFor(() => expect(coordinator.cancel()).toBe(true));
        }

        await expect(result).resolves.toBe(false);

        expect(
          record.mock.calls.filter(([event]) => event === 'shutdown.stopped')
        ).toHaveLength(1);
        expect(stoppedRecord(record)).toMatchObject({
          intent,
          reason: ending.reason,
        });
        expect(statuses.at(-1)).toMatchObject({
          phase: 'idle',
          stopped: { intent, reason: ending.reason, at: 1_234 },
        });
        expect(order.at(-1)).toBe('resume');
        expect(coordinator.allowsFinalExit).toBe(false);
      });
    }

    it('when a step runs out of time, with the sentence the operator reads', async () => {
      vi.useFakeTimers();
      const record = vi.fn();
      const { deps, statuses } = dependencies({
        record,
        settleStarts: () => never(),
      });
      const result = new ShutdownCoordinator(deps).request('quit');
      await vi.advanceTimersByTimeAsync(
        SHUTDOWN_WAITS['agents-starting'].deadlineMs
      );

      await expect(result).resolves.toBe(false);
      expect(stoppedRecord(record)).toMatchObject({
        reason: 'timed-out',
        phase: 'checkpointing',
      });
      expect(statuses.at(-1)?.stopped?.detail).toBe(
        stoppedRecord(record).detail
      );
      expect(statuses.at(-1)?.stopped?.detail).toBeTruthy();
    });

    it('forgets the last stop when the next shutdown begins', async () => {
      let answer: Confirmation = declined;
      const { deps, statuses } = dependencies({ confirm: async () => answer });
      const coordinator = new ShutdownCoordinator(deps);
      await coordinator.request('quit');
      expect(coordinator.status.stopped).not.toBeNull();

      answer = confirmed;
      await coordinator.request('quit');

      expect(
        statuses.filter(status => status.phase !== 'idle')
      ).not.toHaveLength(0);
      expect(
        statuses
          .filter(status => status.phase !== 'idle')
          .every(status => status.stopped === null)
      ).toBe(true);
    });

    it('still returns to idle when resuming new work throws', async () => {
      const record = vi.fn();
      const { deps, statuses } = dependencies({
        record,
        confirm: async () => declined,
        resumeNewWork: () => {
          throw new Error('resume broke');
        },
      });
      await expect(new ShutdownCoordinator(deps).request('quit')).resolves.toBe(
        false
      );
      expect(statuses.at(-1)?.phase).toBe('idle');
      expect(record).toHaveBeenCalledWith('shutdown.resume-failed', {
        message: 'resume broke',
      });
    });

    it('does not wait on the failure report, and survives it throwing', async () => {
      const record = vi.fn();
      const { deps } = dependencies({
        record,
        stopProcesses: async () => {
          throw new Error('survivor');
        },
        failure: () => never(),
      });
      const coordinator = new ShutdownCoordinator(deps);
      await expect(coordinator.request('quit')).resolves.toBe(false);
      // Nothing is left running: the next quit starts a new shutdown.
      deps.failure = async () => {
        throw new Error('no box');
      };
      const again = new ShutdownCoordinator(deps);
      await expect(again.request('quit')).resolves.toBe(false);
      await vi.waitFor(() =>
        expect(record).toHaveBeenCalledWith('shutdown.failure-report-failed', {
          message: 'no box',
        })
      );
    });
  });

  it('runs the phases in one order and hands off last', async () => {
    const { deps, order } = dependencies();
    const coordinator = new ShutdownCoordinator(deps);
    await expect(coordinator.request('update')).resolves.toBe(true);
    expect(order).toEqual([
      'confirm',
      'prepare',
      'pause',
      'settle',
      'identities',
      'held:update',
      'checkpoint:pre-stop',
      'flush',
      'stop',
      'flush',
      'checkpoint:stopped',
      'clean',
      'close',
      'handoff:update',
    ]);
    expect(coordinator.allowsFinalExit).toBe(true);
  });

  it('saves held state for a restart but not for a quit', async () => {
    for (const intent of ['quit', 'restart'] as const) {
      const { deps, order } = dependencies();
      await new ShutdownCoordinator(deps).request(intent);
      expect(order.includes(`held:${intent}`)).toBe(intent === 'restart');
      expect(order).not.toContain('prepare');
    }
  });

  // BUG-286: the installer used to see the update only after every agent
  // had stopped, so its refusal stranded the app on "Closing…".
  it('stops nothing and returns to idle when the installer refuses the update', async () => {
    const { deps, order, statuses } = dependencies({
      prepareUpdate: async () => (order.push('prepare'), 'bundle mismatch'),
    });
    const coordinator = new ShutdownCoordinator(deps);
    await expect(coordinator.request('update')).resolves.toBe(false);
    expect(order).toEqual([
      'confirm',
      'prepare',
      'refused:bundle mismatch',
      'resume',
    ]);
    expect(
      statuses
        .map(status => status.phase)
        .filter((phase, index, all) => phase !== all[index - 1])
    ).toEqual(['confirming', 'preparing', 'idle']);
    expect(coordinator.allowsFinalExit).toBe(false);
  });

  // BUG-286: every wait is named, bounded, and cancellable while nothing has
  // stopped. A hung installer used to be three silent minutes of "Preparing…".
  it('names the installer wait at once and lets the operator cancel it', async () => {
    const { deps, order, statuses } = dependencies({
      prepareUpdate: () => never(),
    });
    const coordinator = new ShutdownCoordinator(deps);
    const result = coordinator.request('update');
    await vi.waitFor(() =>
      expect(coordinator.status).toMatchObject({
        phase: 'preparing',
        waitingOn: 'update-staging',
        cancellable: true,
      })
    );
    expect(coordinator.cancel()).toBe(true);
    await expect(result).resolves.toBe(false);
    expect(order).not.toContain('stop');
    expect(order).not.toContain('pause');
    expect(statuses.at(-1)).toMatchObject({ phase: 'idle', waitingOn: null });
  });

  it('reports a hung installer at its deadline with every Session still running', async () => {
    vi.useFakeTimers();
    const { deps, order } = dependencies({ prepareUpdate: () => never() });
    const result = new ShutdownCoordinator(deps).request('update');
    await vi.advanceTimersByTimeAsync(
      SHUTDOWN_WAITS['update-staging'].deadlineMs
    );
    await expect(result).resolves.toBe(false);
    expect(order.find(step => step.startsWith('refused:'))).toMatch(
      /did not finish within 180 seconds/
    );
    expect(order).not.toContain('stop');
  });

  it('cannot be cancelled once Sessions are stopping', async () => {
    let release!: () => void;
    const { deps } = dependencies({
      stopProcesses: () =>
        new Promise<void>(resolve => {
          release = resolve;
        }),
    });
    const coordinator = new ShutdownCoordinator(deps);
    const result = coordinator.request('quit');
    await vi.waitFor(() => expect(coordinator.phase).toBe('stopping'));
    expect(coordinator.cancel()).toBe(false);
    release();
    await expect(result).resolves.toBe(true);
  });

  it('ends the shutdown, naming the cause, when an agent never finishes starting', async () => {
    vi.useFakeTimers();
    const failure = vi.fn();
    const { deps, order, statuses } = dependencies({
      settleStarts: () => never(),
      failure,
    });
    const result = new ShutdownCoordinator(deps).request('quit');
    await vi.advanceTimersByTimeAsync(
      SHUTDOWN_WAITS['agents-starting'].visibleAfterMs
    );
    expect(statuses.at(-1)).toMatchObject({
      waitingOn: 'agents-starting',
      cancellable: true,
    });
    await vi.advanceTimersByTimeAsync(
      SHUTDOWN_WAITS['agents-starting'].deadlineMs
    );
    await expect(result).resolves.toBe(false);
    expect(order).not.toContain('stop');
    expect(String(failure.mock.calls[0]?.[0])).toMatch(/still starting/);
  });

  // BUG-355 (1.3): the identity wait ran inside the window's save, whose
  // deadline is shorter, so a slow identity read as "couldn't save".
  it('waits for agent identities under their own wait, before the window is asked to save', async () => {
    vi.useFakeTimers();
    const record = vi.fn();
    const askedToSave = vi.fn(async () => 'saved' as const);
    const fallback = vi.fn(async () => confirmed);
    const { deps, statuses } = dependencies({
      settleIdentities: () => never(),
      checkpoint: askedToSave,
      confirmWithoutCheckpoint: fallback,
      record,
    });
    const result = new ShutdownCoordinator(deps).request('quit');
    await vi.advanceTimersByTimeAsync(
      SHUTDOWN_WAITS['window-saving'].deadlineMs
    );
    // Past the save's own deadline, the save has not been charged for it.
    expect(askedToSave).not.toHaveBeenCalled();
    expect(statuses.at(-1)).toMatchObject({
      waitingOn: 'agents-starting',
      cancellable: true,
    });

    await vi.advanceTimersByTimeAsync(
      SHUTDOWN_WAITS['agents-starting'].deadlineMs
    );

    // The identity's deadline passes: the layout is saved with what is
    // known, and nobody is told the window could not save.
    await expect(result).resolves.toBe(true);
    expect(askedToSave).toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
  });

  // BUG-286 class, reproduced on the pre-owner coordinator: a closing step
  // that never settled left the window on "Closing…" for good and the
  // installer was never reached.
  it('skips a closing step that never settles and still hands off', async () => {
    vi.useFakeTimers();
    const record = vi.fn();
    const { deps, order } = dependencies({
      closing: [
        { name: 'stuck', run: () => never() },
        { name: 'after', run: () => void order.push('after') },
      ],
      record,
    });
    const result = new ShutdownCoordinator(deps).request('update');
    await vi.advanceTimersByTimeAsync(
      SHUTDOWN_WAITS['services-closing'].deadlineMs
    );
    await expect(result).resolves.toBe(true);
    expect(order.slice(-2)).toEqual(['after', 'handoff:update']);
    expect(record).toHaveBeenCalledWith('shutdown.step-skipped', {
      step: 'stuck',
    });
  });

  it('records a closing step that fails and continues', async () => {
    const record = vi.fn();
    const { deps, order } = dependencies({
      closing: [
        {
          name: 'renderer-server',
          run: async () => {
            throw new Error('did not stop');
          },
        },
      ],
      record,
    });
    await expect(new ShutdownCoordinator(deps).request('quit')).resolves.toBe(
      true
    );
    expect(order.at(-1)).toBe('handoff:quit');
    expect(record).toHaveBeenCalledWith('shutdown.step-failed', {
      step: 'renderer-server',
      message: 'did not stop',
    });
  });

  it('relaunches the current version when the install fails after everything stopped', async () => {
    const { deps, order } = dependencies({
      handOff: async () => 'Code signature did not pass validation',
    });
    await expect(new ShutdownCoordinator(deps).request('update')).resolves.toBe(
      true
    );
    expect(order.slice(-2)).toEqual([
      'record:Code signature did not pass validation',
      'relaunch',
    ]);
  });

  it('relaunches the current version when the installer never ends the app', async () => {
    vi.useFakeTimers();
    const { deps, order } = dependencies({ handOff: () => never() });
    const result = new ShutdownCoordinator(deps).request('update');
    await vi.advanceTimersByTimeAsync(SHUTDOWN_WAITS.installer.deadlineMs);
    await expect(result).resolves.toBe(true);
    expect(order.at(-2)).toMatch(
      /^record:Installing the update did not finish/
    );
    expect(order.at(-1)).toBe('relaunch');
  });

  it('keeps going without held state when capturing it fails', async () => {
    const record = vi.fn();
    const { deps, order } = dependencies({
      captureHeldState: async () => {
        throw new Error('no window');
      },
      record,
    });
    await expect(
      new ShutdownCoordinator(deps).request('restart')
    ).resolves.toBe(true);
    expect(order).toContain('handoff:restart');
    expect(record).toHaveBeenCalledWith('shutdown.held-state-failed', {
      message: 'no window',
    });
  });

  it('deduplicates concurrent quit requests', async () => {
    let release!: () => void;
    const waiting = new Promise<void>(resolve => {
      release = resolve;
    });
    const confirm = vi.fn(async () => {
      await waiting;
      return confirmed;
    });
    const { deps } = dependencies({ confirm });
    const coordinator = new ShutdownCoordinator(deps);
    const first = coordinator.request('quit');
    const second = coordinator.request('quit');
    expect(first).toBe(second);
    release();
    await first;
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('requires explicit approval when the workspace checkpoint fails', async () => {
    for (const result of ['failed', 'unanswered'] as const) {
      const fallback = vi.fn(async () => declined);
      const stop = vi.fn(async () => undefined);
      const record = vi.fn();
      const { deps } = dependencies({
        checkpoint: async () => result,
        confirmWithoutCheckpoint: fallback,
        stopProcesses: stop,
        record,
      });
      await expect(new ShutdownCoordinator(deps).request('quit')).resolves.toBe(
        false
      );
      expect(fallback).toHaveBeenCalledOnce();
      expect(stop).not.toHaveBeenCalled();
      // Which of the two it was is on the record.
      expect(record).toHaveBeenCalledWith(
        result === 'failed'
          ? 'shutdown.checkpoint-failed'
          : 'shutdown.checkpoint-unanswered',
        expect.objectContaining({ stage: 'pre-stop' })
      );
    }
  });

  it('broadcasts idle and reports dependency failures without handing off', async () => {
    const failure = vi.fn(async () => undefined);
    const handOff = vi.fn(async () => null);
    const { deps, statuses } = dependencies({
      stopProcesses: async () => {
        throw new Error('survivor');
      },
      failure,
      handOff,
    });
    const coordinator = new ShutdownCoordinator(deps);
    await expect(coordinator.request('quit')).resolves.toBe(false);
    await vi.waitFor(() => expect(failure).toHaveBeenCalledOnce());
    expect(failure).toHaveBeenCalledWith('survivor');
    expect(handOff).not.toHaveBeenCalled();
    expect(statuses.at(-1)?.phase).toBe('idle');
  });

  it('never records a clean run when the post-stop checkpoint fails', async () => {
    const clean = vi.fn(async () => undefined);
    const { deps, order } = dependencies({
      checkpoint: async (_intent, stage) =>
        stage === 'pre-stop' ? 'saved' : 'failed',
      markClean: clean,
    });
    await expect(new ShutdownCoordinator(deps).request('quit')).resolves.toBe(
      true
    );
    expect(clean).not.toHaveBeenCalled();
    expect(order.at(-1)).toBe('handoff:quit');
  });

  // BUG-355 (1.4): a window that did not answer in time read as a refusal,
  // so a restart that stopped everything cleanly came back as interrupted
  // and without the operator's place.
  it('records a clean run when the post-stop checkpoint goes unanswered, and says so', async () => {
    const clean = vi.fn(async () => undefined);
    const record = vi.fn();
    const { deps, order } = dependencies({
      checkpoint: async (_intent, stage) =>
        stage === 'pre-stop' ? 'saved' : 'unanswered',
      markClean: clean,
      record,
    });
    await expect(
      new ShutdownCoordinator(deps).request('restart')
    ).resolves.toBe(true);
    expect(clean).toHaveBeenCalledOnce();
    expect(order.at(-1)).toBe('handoff:restart');
    expect(record).toHaveBeenCalledWith('shutdown.checkpoint-unanswered', {
      stage: 'stopped',
    });
  });
});

// Review of 0.1.22: four steps were awaited outside `wait()` (both history
// flushes, the post-stop checkpoint and the clean mark), so one that never
// settled held the window on its phase for good, and a wait that ended left
// its step's own work running.
describe('ShutdownCoordinator bounds every step', () => {
  const stuck: Array<{
    step: string;
    waitingOn: keyof typeof SHUTDOWN_WAITS;
    patch: (order: string[]) => Partial<ShutdownDependencies>;
  }> = [
    {
      step: 'the history flush before stopping',
      waitingOn: 'history-saving',
      patch: () => ({ flushHistory: () => never() }),
    },
    {
      step: 'the history flush after stopping',
      waitingOn: 'history-saving',
      patch: order => ({
        flushHistory: async () => {
          if (order.includes('stop')) return never();
          order.push('flush');
        },
      }),
    },
    {
      step: 'the post-stop checkpoint',
      waitingOn: 'window-saving',
      patch: () => ({
        checkpoint: async (_intent, stage) =>
          stage === 'stopped' ? never<CheckpointResult>() : 'saved',
      }),
    },
    {
      step: 'the clean mark',
      waitingOn: 'run-recording',
      patch: () => ({ markClean: () => never() }),
    },
  ];

  for (const { step, waitingOn, patch } of stuck) {
    it(`ends ${step} at its deadline, naming the wait`, async () => {
      vi.useFakeTimers();
      const record = vi.fn();
      const { deps, order } = dependencies({
        record,
        failure: () => undefined,
      });
      Object.assign(deps, patch(order));
      let settled = false;
      void new ShutdownCoordinator(deps)
        .request('quit')
        .finally(() => (settled = true));
      for (let elapsed = 0; elapsed < 120_000 && !settled; elapsed += 1_000) {
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(settled).toBe(true);
      expect(record).toHaveBeenCalledWith(
        'shutdown.wait-timed-out',
        expect.objectContaining({ waitingOn })
      );
    });
  }

  it("stops a step's own work when the operator cancels its wait", async () => {
    let seen: AbortSignal | undefined;
    const { deps } = dependencies({
      settleStarts: signal => ((seen = signal), never()),
    });
    const coordinator = new ShutdownCoordinator(deps);
    const result = coordinator.request('quit');
    await vi.waitFor(() => expect(seen).toBeDefined());
    expect(seen?.aborted).toBe(false);
    expect(coordinator.cancel()).toBe(true);
    await expect(result).resolves.toBe(false);
    expect(seen?.aborted).toBe(true);
  });

  it("stops a step's own work when its wait reaches the deadline", async () => {
    vi.useFakeTimers();
    let seen: AbortSignal | undefined;
    const { deps } = dependencies({
      prepareUpdate: signal => ((seen = signal), never()),
    });
    const result = new ShutdownCoordinator(deps).request('update');
    await vi.advanceTimersByTimeAsync(
      SHUTDOWN_WAITS['update-staging'].deadlineMs
    );
    await expect(result).resolves.toBe(false);
    expect(seen?.aborted).toBe(true);
  });

  it('offers Cancel only while nothing has stopped', async () => {
    const seen: ShutdownStatus[] = [];
    let release!: () => void;
    const { deps } = dependencies({
      checkpoint: async (_intent, stage) =>
        stage === 'stopped'
          ? await new Promise<CheckpointResult>(resolve => {
              release = () => resolve('saved');
            })
          : 'saved',
      status: status => void seen.push(status),
    });
    vi.useFakeTimers();
    const result = new ShutdownCoordinator(deps).request('quit');
    await vi.advanceTimersByTimeAsync(
      SHUTDOWN_WAITS['window-saving'].visibleAfterMs
    );
    expect(seen.at(-1)).toMatchObject({
      phase: 'stopping',
      waitingOn: 'window-saving',
      cancellable: false,
    });
    release();
    await expect(result).resolves.toBe(true);
  });
});

describe('shutdownCopy', () => {
  it('names agent and shell impact without implying shell resume', () => {
    const counts = { agents: 4, shells: 1 };
    const copy = shutdownCopy('quit', counts);
    expect(copy.title).toContain(`${counts.agents} agents`);
    expect(copy.detail).toContain(`${counts.shells} shell`);
    expect(shutdownCopy('update', { agents: 0, shells: 2 }).title).toBe(
      'Restart Exawatt and stop 2 shells?'
    );
  });

  it('speaks of restarting, not quitting, for an operator restart', () => {
    expect(shutdownCopy('restart', { agents: 3, shells: 0 }).title).toBe(
      'Restart Exawatt and stop 3 agents?'
    );
  });

  it('uses the resolved distribution name', () => {
    const productName = 'Exawatt Community';
    expect(
      shutdownCopy('quit', { agents: 1, shells: 0 }, productName).title
    ).toContain(productName);
  });
});
