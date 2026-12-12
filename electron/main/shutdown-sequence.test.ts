import type { IpcMainInvokeEvent, MessageBoxOptions } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SHEET_PRESENTATION_DEADLINE_MS,
  type MessageBoxOutcome,
} from './native-dialogs';
import {
  SHUTDOWN_WAITS,
  ShutdownCoordinator,
  shutdownCopy,
} from './shutdown-coordinator';
import {
  createBeforeQuitHandler,
  createCheckpointBroker,
  createShutdownSequence,
  type ShutdownSequenceDependencies,
} from './shutdown-sequence';

afterEach(() => {
  vi.useRealTimers();
});

interface FakeSession {
  exited: boolean;
  harness: string;
  durableSessionId: string;
  harnessSessionId?: string | null;
}

function fakeWindow(id = 11) {
  const sent: unknown[][] = [];
  return {
    sent,
    window: {
      isDestroyed: () => false,
      webContents: {
        id,
        send: (...args: unknown[]) => sent.push(args),
      },
    },
  };
}

const ownerEvent = (id: number) =>
  ({ sender: { id } }) as unknown as IpcMainInvokeEvent;

function call(
  channels: Record<string, unknown>,
  channel: string,
  event: IpcMainInvokeEvent,
  ...args: unknown[]
) {
  return (channels[channel] as (...a: unknown[]) => unknown)(event, ...args);
}

/**
 * A whole shutdown against fakes at every boundary: the Session manager, the
 * workspace store, the renderer, native dialogs, and cleanup. `log` records
 * each step in the order it happens.
 */
function world(
  options: {
    sessions?: FakeSession[];
    env?: NodeJS.ProcessEnv;
    responses?: string[];
    dialogResponse?: number;
    ask?: ShutdownSequenceDependencies['showMessageBox'];
    saveInstallFailure?: (reason: string) => Promise<void>;
    /** Per-dialog answers, in order; `dialogResponse` answers the rest. */
    dialogResponses?: number[];
    /** How a dialog ends when it is not the operator pressing a button. */
    dialogOutcome?: Exclude<MessageBoxOutcome, { status: 'answered' }>;
    /** Stands in for the Session manager's identity settle. */
    settleProviderIdentities?: (timeoutMs?: number) => Promise<void>;
    renderer?: 'owner' | 'none';
    storedLayout?: unknown;
    previousHeld?: Record<string, unknown>;
  } = {}
) {
  const log: string[] = [];
  const dialogs: MessageBoxOptions[] = [];
  const records: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const sessions = options.sessions ?? [];
  const broker = createCheckpointBroker({ randomUUID: () => 'req-1' });
  const { window, sent } = fakeWindow();
  if (options.renderer === 'owner') {
    void call(
      broker.channels,
      'app:set-workspace-checkpoint-owner',
      ownerEvent(window.webContents.id),
      true
    );
  }
  const stored = options.storedLayout ?? { tabs: [] };
  const deps: ShutdownSequenceDependencies = {
    productName: 'Exawatt',
    env: {
      ...(options.env ?? { EXAWATT_TEST: '1' }),
      ...(options.responses
        ? { EXAWATT_TEST_QUIT_RESPONSES: options.responses.join(', ') }
        : {}),
    },
    showMessageBox: async dialogOptions => {
      dialogs.push(dialogOptions);
      log.push(`dialog:${dialogOptions.title}`);
      if (options.ask) return options.ask(dialogOptions);
      return (
        options.dialogOutcome ?? {
          status: 'answered',
          response:
            options.dialogResponses?.shift() ?? options.dialogResponse ?? 1,
          checkboxChecked: false,
        }
      );
    },
    record: (event, fields) => {
      records.push({ event, fields });
      if (event === 'shutdown.native-dialog')
        log.push(`${event}:${fields.dialog}`);
      if (event === 'shutdown.identity-checkpoint-failed') log.push(event);
    },
    window: () => window,
    allWindows: () => [window],
    shutdownCancelled: () => void log.push('shutdown-cancelled'),
    checkpoints: broker,
    checkpointWorkspaceHarnessIdentities: async (ids, signal) => {
      signal?.throwIfAborted();
      log.push('workspace:load');
      const tabs = (stored as { tabs: FakeSession[] }).tabs;
      let changed = false;
      for (const tab of tabs) {
        const id = ids.get(tab.durableSessionId);
        if (id && tab.harnessSessionId !== id) {
          tab.harnessSessionId = id;
          changed = true;
        }
      }
      if (changed) log.push('workspace:save');
    },
    closing: [
      {
        name: 'roadmap-watchers',
        run: () => void log.push('cleanup:roadmap-watchers'),
      },
      {
        name: 'sessions',
        run: async () => {
          await new Promise(resolve => setImmediate(resolve));
          log.push('cleanup:pty');
        },
      },
      {
        name: 'renderer-server',
        run: () => void log.push('cleanup:renderer-server'),
      },
    ],
    prepareUpdate: async () => (log.push('prepare-update'), null),
    updateRefused: reason => void log.push(`update-refused:${reason}`),
    handOff: {
      // A successful install ends the process: the promise never settles.
      installUpdate: () => (
        log.push('finalize:install-update'),
        new Promise<string>(() => undefined)
      ),
      relaunch: () => void log.push('finalize:relaunch'),
      quit: () => void log.push('finalize:quit'),
    },
    runRecord: {
      saveHeldState: async held =>
        void log.push(`held:${JSON.stringify(held)}`),
      previousHeldState: () => options.previousHeld ?? null,
      saveInstallFailure:
        options.saveInstallFailure ??
        (async reason => void log.push(`install-failure:${reason}`)),
    },
    assertTrustedSender: event => {
      if ((event as unknown as { untrusted?: boolean }).untrusted) {
        throw new Error('untrusted');
      }
    },
    coordinator: () => coordinator,
  };
  const sequence = createShutdownSequence(deps);
  const dependencies = sequence.coordinatorDependencies({
    sessions: {
      list: () => sessions as never,
      settleProviderIdentities:
        options.settleProviderIdentities ??
        (async () => void log.push('settle')),
      pauseCreates: () => void log.push('pause'),
      resumeCreates: () => void log.push('resume'),
      settleStarts: async () => void log.push('settle-starts'),
      flushHistory: async () => void log.push('flush'),
      stopAll: async () => {
        log.push('stop-all');
        for (const session of sessions) session.exited = true;
      },
    },
    shutdownCopy,
    markClean: async intent => void log.push(`mark-clean:${intent}`),
  });
  const coordinator = new ShutdownCoordinator(dependencies);
  return {
    log,
    dialogs,
    records,
    sent,
    broker,
    sequence,
    dependencies,
    coordinator,
    window,
  };
}

const agent = (id: string): FakeSession => ({
  exited: false,
  harness: 'claude',
  durableSessionId: id,
  harnessSessionId: `claude-${id}`,
});

describe('the shutdown sequence', () => {
  it('runs a confirmed quit in one order: pause, checkpoint, stop, checkpoint, mark clean, clean up, finalize', async () => {
    // The stored layout predates the harness identity the Session settled on,
    // so the pre-stop refresh lands it and the stopped refresh has nothing to
    // write.
    const { log, coordinator } = world({
      sessions: [agent('a')],
      storedLayout: { tabs: [{ ...agent('a'), harnessSessionId: null }] },
    });

    expect(await coordinator.request('quit')).toBe(true);

    expect(log).toEqual([
      'pause',
      'settle-starts',
      'settle',
      'workspace:load',
      'workspace:save',
      'flush',
      'stop-all',
      'flush',
      'workspace:load',
      'mark-clean:quit',
      'cleanup:roadmap-watchers',
      'cleanup:pty',
      'cleanup:renderer-server',
      'finalize:quit',
    ]);
    expect(coordinator.allowsFinalExit).toBe(true);
  });

  it('checkpoints the store even with no current harness ids', async () => {
    const { coordinator, log } = world();
    await expect(coordinator.request('quit')).resolves.toBe(true);
    expect(log.filter(item => item === 'workspace:load')).toHaveLength(2);
  });

  it('BUG-050: quits from a non-workspace surface with only stopped Sessions and opens no native dialog', async () => {
    const stopped = { ...agent('a'), exited: true };
    const { log, dialogs, coordinator } = world({
      sessions: [stopped],
      env: {},
      renderer: 'none',
      storedLayout: { tabs: [{ ...stopped }] },
    });

    expect(await coordinator.request('quit')).toBe(true);

    expect(dialogs).toEqual([]);
    expect(log.some(entry => entry.startsWith('shutdown.native-dialog'))).toBe(
      false
    );
    expect(log[log.length - 1]).toBe('finalize:quit');
  });

  it('asks the owning renderer to checkpoint instead of writing the layout itself', async () => {
    const { log, sent, broker, coordinator, window } = world({
      renderer: 'owner',
    });
    const quitting = coordinator.request('quit');
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual([
      'app:checkpoint-request',
      { requestId: 'req-1', reason: 'quit', stage: 'pre-stop' },
    ]);

    await call(
      broker.channels,
      'app:complete-checkpoint',
      ownerEvent(window.webContents.id),
      'req-1',
      true
    );
    await vi.waitFor(() =>
      expect(
        sent.filter(([channel]) => channel === 'app:checkpoint-request')
      ).toHaveLength(2)
    );
    await call(
      broker.channels,
      'app:complete-checkpoint',
      ownerEvent(window.webContents.id),
      'req-1',
      true
    );

    expect(await quitting).toBe(true);
    expect(log).not.toContain('workspace:load');
    expect(log).toContain('mark-clean:quit');
  });

  it('leaves the run unclean when the window could not save the stopped checkpoint, and still finishes the quit', async () => {
    const { log, sent, broker, coordinator, window } = world({
      renderer: 'owner',
    });
    const quitting = coordinator.request('quit');
    const checkpoints = () =>
      sent.filter(([channel]) => channel === 'app:checkpoint-request');
    const complete = (ok: boolean) =>
      call(
        broker.channels,
        'app:complete-checkpoint',
        ownerEvent(window.webContents.id),
        'req-1',
        ok
      );
    await vi.waitFor(() => expect(checkpoints()).toHaveLength(1));
    await complete(true);
    await vi.waitFor(() => expect(checkpoints()).toHaveLength(2));
    await complete(false);

    expect(await quitting).toBe(true);
    expect(log).not.toContain('mark-clean:quit');
    expect(log[log.length - 1]).toBe('finalize:quit');
  });

  // BUG-355 (1.4): the window going quiet is not the window refusing.
  it('still records a clean run when the window never answers either checkpoint, and says which went unanswered', async () => {
    vi.useFakeTimers();
    const { log, records, coordinator } = world({
      renderer: 'owner',
      env: { EXAWATT_TEST: '1', EXAWATT_TEST_CHECKPOINT_FAILURE: 'confirm' },
    });
    const quitting = coordinator.request('quit');
    await vi.runAllTimersAsync();

    expect(await quitting).toBe(true);
    expect(log).toContain('mark-clean:quit');
    expect(log[log.length - 1]).toBe('finalize:quit');
    expect(
      records
        .filter(record => record.event === 'shutdown.checkpoint-unanswered')
        .map(record => record.fields.stage)
    ).toEqual(['pre-stop', 'stopped']);
  });

  // BUG-355 (1.3): the identity settle used to run for up to 22 s inside the
  // window's 15 s save, so the save "failed" without the window being asked.
  it('bounds the identity settle by the wait that contains it, and saves once it gives up', async () => {
    vi.useFakeTimers();
    const bounds: Array<number | undefined> = [];
    const { log, coordinator } = world({
      sessions: [agent('a')],
      settleProviderIdentities: timeoutMs => {
        bounds.push(timeoutMs);
        return new Promise(() => undefined);
      },
    });
    const quitting = coordinator.request('quit');
    await vi.runAllTimersAsync();

    expect(await quitting).toBe(true);
    expect(bounds).toEqual([SHUTDOWN_WAITS['agents-starting'].deadlineMs]);
    expect(log.some(line => line.includes('checkpoint-failed'))).toBe(false);
    expect(log).toContain('mark-clean:quit');
  });

  it.each(['confirming', 'checkpointing'] as const)(
    'can withdraw a lost %s prompt and ignores the late approval',
    async phase => {
      vi.useFakeTimers();
      let approve!: () => void;
      const lost = new Promise<MessageBoxOutcome>(resolve => {
        approve = () =>
          resolve({ status: 'answered', response: 1, checkboxChecked: false });
      });
      const { dependencies, dialogs, log, records } = world({
        sessions: phase === 'confirming' ? [agent('a')] : [],
        env: {},
        ask: () => lost,
      });
      const coordinator = new ShutdownCoordinator({
        ...dependencies,
        checkpoint: async () => 'failed',
      });
      const quitting = coordinator.request('quit');
      await vi.advanceTimersByTimeAsync(SHEET_PRESENTATION_DEADLINE_MS * 5);
      expect(coordinator.status).toMatchObject({ phase, cancellable: true });
      expect(log.includes('pause')).toBe(phase === 'checkpointing');
      expect(coordinator.cancel()).toBe(true);
      await expect(quitting).resolves.toBe(false);
      expect(dialogs[0].signal?.aborted).toBe(true);
      expect(log).toContain('resume');
      expect(coordinator.status).toMatchObject({
        phase: 'idle',
        stopped: { reason: 'cancelled' },
      });
      approve();
      await vi.advanceTimersByTimeAsync(0);
      expect(records.filter(r => r.event === 'shutdown.stopped')).toHaveLength(
        1
      );
      expect(log).not.toContain('stop-all');
    }
  );

  it('retries a lost confirmation on another Quit even without a renderer', async () => {
    vi.useFakeTimers();
    const { coordinator, dialogs, log } = world({
      sessions: [agent('a')],
      env: {},
      ask: vi
        .fn<ShutdownSequenceDependencies['showMessageBox']>()
        .mockImplementationOnce(() => new Promise(() => undefined))
        .mockResolvedValue({
          status: 'answered',
          response: 0,
          checkboxChecked: false,
        }),
    });
    const first = coordinator.request('quit');
    await vi.advanceTimersByTimeAsync(SHEET_PRESENTATION_DEADLINE_MS * 5);
    const retry = coordinator.request('quit');
    await vi.advanceTimersByTimeAsync(0);
    expect(dialogs).toHaveLength(2);
    expect(dialogs[0].signal?.aborted).toBe(true);
    await expect(first).resolves.toBe(false);
    await expect(retry).resolves.toBe(false);
    expect(log).not.toContain('stop-all');
  });

  // BUG-355: the quit confirmation never appeared and read as Cancel.
  it('stops a quit whose confirmation could not be asked, and says so in the record and the status', async () => {
    const { log, records, coordinator } = world({
      sessions: [agent('a')],
      env: {},
      dialogOutcome: { status: 'failed', detail: 'no display' },
    });

    expect(await coordinator.request('quit')).toBe(false);

    expect(log).not.toContain('stop-all');
    expect(coordinator.status).toMatchObject({
      phase: 'idle',
      stopped: {
        intent: 'quit',
        reason: 'could-not-ask',
        detail: 'no display',
      },
    });
    expect(records.map(record => record.event)).toEqual(
      expect.arrayContaining(['shutdown.dialog-unanswered', 'shutdown.stopped'])
    );
  });

  it('does not restart when the restart question could not be asked', async () => {
    const { log, sequence } = world({
      env: {},
      dialogOutcome: { status: 'failed', detail: 'no display' },
    });
    await sequence.promptWindowManagementRestart();
    expect(log).not.toContain('finalize:relaunch');
    expect(log).not.toContain('pause');
  });

  it('confirms live work with a native dialog outside automation, and names it first', async () => {
    const { log, dialogs, coordinator } = world({
      sessions: [agent('a')],
      env: {},
      dialogResponse: 0,
    });

    expect(await coordinator.request('quit')).toBe(false);

    expect(dialogs.map(dialog => dialog.buttons)).toEqual([
      ['Cancel', 'Quit and Stop'],
    ]);
    expect(log.slice(0, 2)).toEqual([
      'shutdown.native-dialog:confirm-quit',
      `dialog:${dialogs[0].title}`,
    ]);
    expect(log).toContain('resume');
    expect(log).not.toContain('stop-all');
  });

  it('answers the quit confirmation from automation in order, then from the standing answer', async () => {
    const first = world({
      sessions: [agent('a')],
      responses: ['cancel', 'confirm'],
    });
    expect(await first.coordinator.request('quit')).toBe(false);
    expect(await first.coordinator.request('quit')).toBe(true);
    expect(first.dialogs).toEqual([]);

    const standing = world({
      sessions: [agent('a')],
      env: { EXAWATT_TEST: '1', EXAWATT_TEST_QUIT_RESPONSE: 'cancel' },
    });
    expect(await standing.coordinator.request('quit')).toBe(false);
  });

  it('asks before quitting without a checkpoint, and stays open when refused', async () => {
    const { log, coordinator } = world({
      sessions: [agent('a')],
      env: {},
      // Confirm the live-work prompt, then refuse the checkpoint warning.
      dialogResponses: [1, 0],
      storedLayout: 'unreadable',
    });

    expect(await coordinator.request('quit')).toBe(false);

    expect(log).toContain('shutdown.identity-checkpoint-failed');
    expect(log).toContain('shutdown.native-dialog:checkpoint-failed');
    expect(log).not.toContain('stop-all');
  });

  it('hands the processes back when a quit that had begun is cancelled', async () => {
    const { log, coordinator } = world({
      env: { EXAWATT_TEST: '1', EXAWATT_TEST_CHECKPOINT_FAILURE: 'cancel' },
      storedLayout: 'unreadable',
      sessions: [{ ...agent('a'), exited: true }],
    });

    expect(await coordinator.request('quit')).toBe(false);

    expect(log).not.toContain('stop-all');
    expect(log[log.length - 1]).toBe('shutdown-cancelled');
    expect(log.filter(line => line === 'shutdown-cancelled')).toHaveLength(1);
  });

  it('hands nothing back after a quit that finished', async () => {
    const { log, coordinator } = world();

    expect(await coordinator.request('quit')).toBe(true);

    expect(log).not.toContain('shutdown-cancelled');
  });

  it('reports a Session it could not stop and stays open', async () => {
    const { log, dialogs, dependencies } = world({ env: {} });
    const failing = new ShutdownCoordinator({
      ...dependencies,
      stopProcesses: async () => {
        throw new Error('pid 42 ignored SIGKILL');
      },
    });

    expect(await failing.request('quit')).toBe(false);

    expect(log).toContain('shutdown.native-dialog:stop-failed');
    expect(dialogs[0].detail).toMatch(/^pid 42 ignored SIGKILL/);
    expect(log).not.toContain('finalize:quit');
  });

  it('hands an update restart to the installer instead of quitting', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { log, coordinator } = world();

    void coordinator.request('update');
    // No window answers the held-state request; its own timeout ends it.
    await vi.advanceTimersByTimeAsync(3_000);

    await vi.waitFor(() =>
      expect(log[log.length - 1]).toBe('finalize:install-update')
    );
    expect(log).not.toContain('finalize:quit');
  });

  // BUG-286: a failed install used to strand the app on "Closing…".
  it('keeps a failed install for the next launch and relaunches the current version', async () => {
    const { log, dependencies } = world();
    const failing = new ShutdownCoordinator({
      ...dependencies,
      handOff: async () => 'ShipIt refused the bundle',
    });

    expect(await failing.request('update')).toBe(true);

    expect(log.slice(-3)).toEqual([
      'install-failure:ShipIt refused the bundle',
      'finalize:relaunch',
      'finalize:quit',
    ]);
  });

  it('reopens once after an install failure even with the run record blocked behind held state', async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const held = new Promise<void>(resolve => {
      finish = resolve;
    });
    const { dependencies, log, records } = world({
      saveInstallFailure: () =>
        held.then(() => {
          log.push('late-write');
        }),
    });
    const coordinator = new ShutdownCoordinator({
      ...dependencies,
      closing: [],
      captureHeldState: () => held,
      markClean: () => held,
      handOff: async () => 'refused',
    });
    const updating = coordinator.request('update');
    await vi.advanceTimersByTimeAsync(
      SHUTDOWN_WAITS['window-saving'].deadlineMs +
        2 * SHUTDOWN_WAITS['run-recording'].deadlineMs
    );
    const exits = () => log.filter(value => value.startsWith('finalize:'));
    expect(exits()).toEqual(['finalize:relaunch', 'finalize:quit']);
    expect(records).toContainEqual(
      expect.objectContaining({ event: 'shutdown.install-record-failed' })
    );
    await expect(updating).resolves.toBe(true);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toContain('late-write');
    expect(exits()).toEqual(['finalize:relaunch', 'finalize:quit']);
  });

  // BUG-260: held state is captured from whichever window is open, owner or
  // not, and only for a restart or an update.
  it('saves what the window holds for a restart, and nothing for a quit', async () => {
    const restart = world({ renderer: 'none' });
    const restarting = restart.coordinator.request('restart');
    await vi.waitFor(() =>
      expect(
        restart.sent.find(([channel]) => channel === 'app:held-state-request')
      ).toBeDefined()
    );
    await call(
      restart.broker.channels,
      'app:complete-held-state',
      ownerEvent(restart.window.webContents.id),
      'req-1',
      { navigation: '/fleet/spatial' }
    );
    expect(await restarting).toBe(true);
    expect(restart.log).toContain('held:{"navigation":"/fleet/spatial"}');

    // A window that says it holds nothing is an answer, and is saved.
    const empty = world({ renderer: 'none' });
    const emptying = empty.coordinator.request('restart');
    await vi.waitFor(() =>
      expect(
        empty.sent.find(([channel]) => channel === 'app:held-state-request')
      ).toBeDefined()
    );
    await call(
      empty.broker.channels,
      'app:complete-held-state',
      ownerEvent(empty.window.webContents.id),
      'req-1',
      null
    );
    expect(await emptying).toBe(true);
    expect(empty.log).toContain('held:null');

    const quit = world({ renderer: 'none' });
    expect(await quit.coordinator.request('quit')).toBe(true);
    expect(quit.log.some(line => line.startsWith('held:'))).toBe(false);
  });

  // BUG-355 (1.5): a window that did not answer was saved as "holds nothing".
  it('leaves the record of what the window holds alone when the window does not say', async () => {
    vi.useFakeTimers();
    const { log, records, coordinator } = world({ renderer: 'none' });
    const restarting = coordinator.request('restart');
    await vi.runAllTimersAsync();

    expect(await restarting).toBe(true);
    expect(log.some(line => line.startsWith('held:'))).toBe(false);
    expect(records).toContainEqual({
      event: 'shutdown.held-state-not-captured',
      fields: { status: 'unanswered' },
    });
  });

  it('hands the previous held state to the trusted renderer once per launch', () => {
    const { sequence } = world({
      previousHeld: { 'session-storage': { 'exawatt:key': 'v' } },
    });
    let listener!: (event: { returnValue?: unknown }) => void;
    sequence.registerSync((_channel, registered) => {
      listener = registered as typeof listener;
    });
    const take = (event: Record<string, unknown> = {}) => {
      listener(event);
      return event.returnValue;
    };
    // The launch screen is not the renderer: it neither gets nor spends it.
    expect(take({ untrusted: true })).toBeNull();
    expect(take()).toEqual({ 'session-storage': { 'exawatt:key': 'v' } });
    expect(take()).toBeNull();
  });

  it('cancels from the renderer only through the coordinator', async () => {
    const { sequence } = world();
    expect(
      await call(sequence.channels, 'app:cancel-shutdown', ownerEvent(1))
    ).toBe(false);
  });

  it('broadcasts each phase to open windows', async () => {
    const { sent, coordinator } = world({ sessions: [agent('a')] });
    await coordinator.request('quit');

    expect(
      sent
        .filter(([channel]) => channel === 'app:shutdown-status')
        .map(([, status]) => (status as { phase: string }).phase)
        .filter((phase, index, all) => phase !== all[index - 1])
    ).toEqual(['confirming', 'checkpointing', 'stopping', 'finalizing']);
  });

  it('restarts through the coordinator only when the operator chooses Restart', async () => {
    const declined = world({ env: {}, dialogResponse: 0 });
    await declined.sequence.promptWindowManagementRestart();
    expect(declined.log).not.toContain('finalize:relaunch');

    const accepted = world({ env: {}, dialogResponse: 1 });
    await accepted.sequence.promptWindowManagementRestart();
    expect(accepted.log[0]).toBe(
      'shutdown.native-dialog:window-management-restart'
    );
    expect(accepted.log.slice(-2)).toEqual([
      'finalize:relaunch',
      'finalize:quit',
    ]);
  });
});

describe('createCheckpointBroker', () => {
  it('tells a renderer that never completes the checkpoint from one that could not save', async () => {
    vi.useFakeTimers();
    const broker = createCheckpointBroker({ randomUUID: () => 'r' });
    const { window } = fakeWindow();
    const silent = broker.request(window, 'quit', 'pre-stop');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await silent).toBe('unanswered');

    const refusing = broker.request(window, 'quit', 'pre-stop');
    await call(
      broker.channels,
      'app:complete-checkpoint',
      ownerEvent(1),
      'r',
      false
    );
    expect(await refusing).toBe('failed');
  });

  it('tells a window that holds nothing from one that did not say, or said something unusable', async () => {
    vi.useFakeTimers();
    const broker = createCheckpointBroker({ randomUUID: () => 'r' });
    const { window } = fakeWindow();
    const complete = (held: unknown) =>
      call(
        broker.channels,
        'app:complete-held-state',
        ownerEvent(1),
        'r',
        held
      );

    const silent = broker.requestHeld(window);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await silent).toEqual({ status: 'unanswered' });

    const nothing = broker.requestHeld(window);
    await complete(null);
    expect(await nothing).toEqual({ status: 'held', held: null });

    const tooLarge = broker.requestHeld(window);
    await complete({ draft: 'x'.repeat(70_000) });
    expect(await tooLarge).toEqual({ status: 'unusable' });

    const usable = broker.requestHeld(window);
    await complete({ navigation: '/fleet' });
    expect(await usable).toEqual({
      status: 'held',
      held: { navigation: '/fleet' },
    });
  });

  it('ignores completions for requests it did not make, and malformed ones', async () => {
    vi.useFakeTimers();
    const broker = createCheckpointBroker({ randomUUID: () => 'r' });
    const { window } = fakeWindow();
    const answer = broker.request(window, 'quit', 'pre-stop');
    await call(
      broker.channels,
      'app:complete-checkpoint',
      ownerEvent(1),
      'other',
      true
    );
    await call(
      broker.channels,
      'app:complete-checkpoint',
      ownerEvent(1),
      'r',
      'yes'
    );
    await call(
      broker.channels,
      'app:complete-checkpoint',
      ownerEvent(1),
      'r',
      true
    );
    expect(await answer).toBe('saved');
  });

  it('tracks ownership per web contents, set by the renderer and released by main', async () => {
    const broker = createCheckpointBroker({ randomUUID: () => 'r' });
    await call(
      broker.channels,
      'app:set-workspace-checkpoint-owner',
      ownerEvent(4),
      true
    );
    await call(
      broker.channels,
      'app:set-workspace-checkpoint-owner',
      ownerEvent(5),
      'yes'
    );
    expect(broker.owns(4)).toBe(true);
    expect(broker.owns(5)).toBe(false);

    broker.release(4);
    expect(broker.owns(4)).toBe(false);

    await call(
      broker.channels,
      'app:set-workspace-checkpoint-owner',
      ownerEvent(4),
      true
    );
    await call(
      broker.channels,
      'app:set-workspace-checkpoint-owner',
      ownerEvent(4),
      false
    );
    expect(broker.owns(4)).toBe(false);
  });
});

describe('createBeforeQuitHandler', () => {
  function harness(
    coordinator: {
      allowsFinalExit: boolean;
      request: (intent: string) => Promise<boolean>;
    } | null
  ) {
    const log: string[] = [];
    let stopResult: Promise<void> = Promise.resolve();
    const handler = createBeforeQuitHandler({
      disposeServices: () => log.push('dispose'),
      coordinator: () => coordinator as never,
      stopRendererServer: () => {
        log.push('stop-renderer');
        return stopResult;
      },
      quit: () => log.push('quit'),
      record: event => log.push(event),
    });
    const quitEvent = () => {
      let prevented = false;
      handler({ preventDefault: () => (prevented = true) });
      return prevented;
    };
    return {
      log,
      quitEvent,
      failStop: () => {
        stopResult = Promise.reject(new Error('stuck'));
      },
    };
  }

  it('before the command runtime exists, stops the renderer server and then quits, once', async () => {
    const { log, quitEvent } = harness(null);

    expect(quitEvent()).toBe(true);
    await vi.waitFor(() => expect(log).toContain('quit'));
    // The app.quit() that follows lands here again and must pass through.
    expect(quitEvent()).toBe(false);

    expect(log).toEqual(['dispose', 'stop-renderer', 'quit']);
  });

  it('still quits when the renderer server will not stop', async () => {
    const { log, quitEvent, failStop } = harness(null);
    failStop();
    quitEvent();
    await vi.waitFor(() => expect(log).toContain('quit'));
    expect(log).toContain('shutdown.renderer-stop-failed');
  });

  it('routes every quit through the coordinator, and lets its final exit through', () => {
    const requests: string[] = [];
    const coordinator = {
      allowsFinalExit: false,
      request: async (intent: string) => {
        requests.push(intent);
        return true;
      },
    };
    const { quitEvent } = harness(coordinator);

    expect(quitEvent()).toBe(true);
    expect(requests).toEqual(['quit']);

    coordinator.allowsFinalExit = true;
    expect(quitEvent()).toBe(false);
    expect(requests).toEqual(['quit']);
  });

  it('leaves services running for a quit the operator may still cancel', async () => {
    // The usage scanner, the Claude plan panel and connected sources are not
    // rebuilt once disposed, so disposing them before "Quit and Stop?" broke
    // them until relaunch whenever the operator chose Cancel. Their disposal
    // is the coordinator's final cleanup, after the quit is decided.
    const coordinator = {
      allowsFinalExit: false,
      request: async () => false,
    };
    const { log, quitEvent } = harness(coordinator);
    expect(quitEvent()).toBe(true);
    await Promise.resolve();
    expect(log).not.toContain('dispose');
  });
});
