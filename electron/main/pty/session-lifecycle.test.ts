import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiagnosticFields } from '../diagnostics-log';

/**
 * BUG-358: the Session lifecycle on the REAL manager.
 *
 * Two rules. A start holds things other operations wait on (its `starts`
 * entry, its place in `creating`, typed input), and every one of those holds
 * ends at a deadline whether or not what the start awaited ever returns. And
 * there is one way a process is stopped, so "Exawatt stopped it" is said only
 * about a stop that happened.
 *
 * The doubles are the boundaries the manager cannot own: node-pty's process,
 * the process-group stop, and the source catalog read. Each does only what
 * the real one does, including never answering.
 */
interface NodePtyExit {
  exitCode: number;
  signal?: number;
}

const spawned: FakePty[] = [];
let nextPid = 5000;

class FakePty {
  pid = nextPid++;
  written: string[] = [];
  private dataHandlers: Array<(data: string) => void> = [];
  private exitHandlers: Array<(event: NodePtyExit) => void> = [];
  onData(handler: (data: string) => void): { dispose(): void } {
    this.dataHandlers.push(handler);
    return { dispose() {} };
  }
  onExit(handler: (event: NodePtyExit) => void): { dispose(): void } {
    this.exitHandlers.push(handler);
    return { dispose() {} };
  }
  emit(data: string): void {
    for (const handler of this.dataHandlers) handler(data);
  }
  exit(event: NodePtyExit): void {
    for (const handler of this.exitHandlers) handler(event);
  }
  write(data: string): void {
    this.written.push(data);
  }
  resize(): void {}
  /** Dies by the signal, as zsh and fish die by SIGHUP. */
  kill(signal = 'SIGHUP'): void {
    this.exit({
      exitCode: 0,
      signal: os.constants.signals[signal as keyof typeof os.constants.signals],
    });
  }
}

vi.mock('node-pty', () => ({
  spawn: () => {
    const proc = new FakePty();
    spawned.push(proc);
    return proc;
  },
}));

/**
 * `stops`: the groups end. `survives`: the real module's failure, thrown
 * when a group is still there after SIGKILL. `slow`: the groups end only
 * once `finish` is called, as when the verifying `ps` is slow.
 */
const groups = vi.hoisted(() => ({
  mode: 'stops' as 'stops' | 'survives' | 'slow',
  finish: null as (() => void) | null,
  asked: 0,
}));
vi.mock('./process-groups', () => ({
  stopProcessGroups: async (
    pids: number[],
    fallback: (pid: number, signal: string) => void
  ) => {
    groups.asked += 1;
    if (groups.mode === 'survives') {
      throw new Error(`Could not stop process groups: ${pids.join(', ')}`);
    }
    if (groups.mode === 'slow') {
      await new Promise<void>(resolve => {
        groups.finish = resolve;
      });
    }
    for (const pid of pids) fallback(pid, 'SIGHUP');
  },
}));

/** The source catalog. `null` lists nothing; a function is the read. */
const catalog = vi.hoisted(() => ({
  read: null as ((harness: string) => Promise<Array<{ id: string }>>) | null,
}));
vi.mock('./resume-candidates', () => ({
  listResumeCandidates: (harness: string) =>
    catalog.read ? catalog.read(harness) : Promise.resolve([]),
  invalidateResumeCandidates: () => {},
  reconcileResumeIdentities: async () => [],
  opencodeSessionAgent: async () => null,
}));

const { PtySessionManager } = await import('./session-manager');
const { SessionIdentityStore } = await import('./session-identity-store');

let cwd: string;
let store: string;

beforeEach(() => {
  spawned.length = 0;
  groups.mode = 'stops';
  groups.finish = null;
  groups.asked = 0;
  catalog.read = null;
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'exawatt-lifecycle-cwd-'));
  store = fs.mkdtempSync(path.join(os.tmpdir(), 'exawatt-lifecycle-store-'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const proc of spawned) proc.exit({ exitCode: 0 });
  fs.rmSync(cwd, { recursive: true, force: true });
  fs.rmSync(store, { recursive: true, force: true });
});

interface Recorded {
  event: string;
  fields: DiagnosticFields;
}

function manager() {
  const created = new PtySessionManager();
  const recorded: Recorded[] = [];
  created.setDiagnostics((event, fields = {}) => {
    recorded.push({ event, fields });
  });
  const exits: unknown[][] = [];
  created.on('exit', (...args: unknown[]) => exits.push(args));
  return { manager: created, recorded, exits };
}

const never = <T>() => new Promise<T>(() => {});

describe('a start that hangs releases what it holds', () => {
  /** A working directory on a dead network mount: `stat` never answers. */
  function deadMount(): string {
    const dead = path.join(cwd, 'dead-mount');
    const real = fs.promises.stat.bind(fs.promises);
    vi.spyOn(fs.promises, 'stat').mockImplementation(((
      target: fs.PathLike,
      ...rest: unknown[]
    ) =>
      target === dead
        ? never<fs.Stats>()
        : (real as (...args: unknown[]) => Promise<fs.Stats>)(
            target,
            ...rest
          )) as typeof fs.promises.stat);
    return dead;
  }

  it('times out, says which step hung, and leaves the Session startable', async () => {
    vi.useFakeTimers();
    const { manager: sessions, recorded } = manager();
    const dead = deadMount();

    const hung = sessions.ensureRunning({
      harness: 'shell',
      cwd: dead,
      durableSessionId: 'session-hung',
    });
    const refused = expect(hung).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(60_000);
    await refused;

    expect(recorded).toEqual([
      {
        event: 'session.start-timed-out',
        fields: expect.objectContaining({
          sessionId: 'session-hung',
          harness: 'shell',
          step: 'working-directory',
        }),
      },
    ]);
    expect(spawned).toHaveLength(0);

    // A quit waits on starts: this one no longer counts.
    await sessions.settleStarts();
    // Close does not find a start in its way.
    await sessions.closeSession('session-hung');
    // And asking again starts the Session; it does not join the dead start.
    vi.useRealTimers();
    const { answer } = await sessions.ensureRunning({
      harness: 'shell',
      cwd,
      durableSessionId: 'session-hung',
    });
    expect(answer).toBe('started');
    expect(spawned).toHaveLength(1);
  });

  it('never spawns for a start that was abandoned, and gives back its wiring', async () => {
    vi.useFakeTimers();
    const { manager: sessions, recorded } = manager();
    let answer!: (extension: {
      env: Record<string, string>;
      pathPrepend: string[];
      release(): void;
    }) => void;
    sessions.setLaunchEnvironmentProvider(
      () =>
        new Promise(resolve => {
          answer = resolve;
        })
    );
    const hung = sessions.ensureRunning({
      harness: 'shell',
      cwd,
      durableSessionId: 'session-late',
    });
    const refused = expect(hung).rejects.toThrow();
    // Real disk and git reads precede the provider; wait until it is asked.
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    await vi.advanceTimersByTimeAsync(60_000);
    await refused;
    expect(recorded.map(entry => entry.fields.step)).toEqual([
      'launch-environment',
    ]);

    // The provider answers at last. The launch it was for is over.
    const release = vi.fn();
    answer({ env: {}, pathPrepend: [], release });
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
    expect(spawned).toHaveLength(0);
    expect(sessions.list()).toEqual([]);
  });

  it('answers with the running Session when only its identity checkpoint hangs', async () => {
    vi.useFakeTimers();
    const { manager: sessions, recorded } = manager();
    await sessions.configurePersistence(path.join(store, 'sessions'));
    vi.spyOn(SessionIdentityStore.prototype, 'remember').mockImplementation(
      () => never()
    );

    const starting = sessions.ensureRunning({
      harness: 'claude',
      cwd,
      durableSessionId: 'session-checkpoint',
    });
    await vi.waitFor(() => expect(spawned).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(60_000);

    const { session } = await starting;
    expect(session).toMatchObject({ exited: false });
    expect(recorded.map(entry => entry.event)).toContain(
      'session.identity-checkpoint-timed-out'
    );
    await sessions.settleStarts();
  });

  it('releases typed input when the catalog read it waits on never returns', async () => {
    const { manager: sessions, recorded } = manager();
    const { session } = await sessions.ensureRunning({
      harness: 'opencode',
      cwd,
      durableSessionId: 'session-input',
    });
    const proc = spawned.at(-1)!;

    vi.useFakeTimers();
    catalog.read = () => never();
    expect(sessions.write(session.id, 'fix the build\r')).toBe(true);
    expect(sessions.write(session.id, 'held too')).toBe(true);
    expect(proc.written).toEqual([]);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(recorded).toContainEqual({
      event: 'session.start-timed-out',
      fields: expect.objectContaining({
        sessionId: 'session-input',
        step: 'identity-baseline',
      }),
    });
    // The hold is over: what the operator types next reaches the process.
    sessions.write(session.id, 'x');
    expect(proc.written).toEqual(['x']);
  });
});

describe('one stop path', () => {
  async function running(sessions: InstanceType<typeof PtySessionManager>) {
    const { session } = await sessions.ensureRunning({
      harness: 'shell',
      cwd,
      durableSessionId: `session-${spawned.length + 1}`,
    });
    return { session, proc: spawned.at(-1)! };
  }

  it('records a crash after a failed stop as a crash', async () => {
    const { manager: sessions, recorded, exits } = manager();
    const { session, proc } = await running(sessions);

    groups.mode = 'survives';
    await expect(sessions.stop(session.id)).rejects.toThrow();
    expect(recorded.map(entry => entry.event)).toEqual(['session.stop-failed']);

    // An hour later the process is OOM-killed. Exawatt did not stop it.
    proc.exit({ exitCode: 0, signal: 9 });
    expect(sessions.list()[0]).toMatchObject({
      exited: true,
      exitSignal: 'SIGKILL',
    });
    expect(exits).toEqual([
      [session.id, 0, session.durableSessionId, 'SIGKILL', false],
    ]);
  });

  it('does not claim a crash after an unconfirmed stop', async () => {
    const { manager: sessions, recorded, exits } = manager();
    const { session, proc } = await running(sessions);
    // The platform fallback can return after signalling a process that stays alive.
    vi.spyOn(proc, 'kill').mockImplementation(() => {});
    vi.useFakeTimers();
    const rejected = expect(
      sessions.stopAndConfirmExit(session.id)
    ).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(10_000);
    await rejected;
    expect(recorded).toContainEqual({
      event: 'session.stop-unconfirmed',
      fields: expect.objectContaining({ sessionId: session.durableSessionId }),
    });
    proc.exit({ exitCode: 17 });
    expect(exits).toEqual([
      [session.id, 17, session.durableSessionId, null, false],
    ]);
  });

  it('still records the stop that worked as a stop', async () => {
    const { manager: sessions, exits } = manager();
    const { session } = await running(sessions);
    await sessions.stop(session.id);
    expect(exits).toEqual([
      [session.id, 0, session.durableSessionId, null, true],
    ]);
  });

  it('stops nothing once its caller has given up', async () => {
    const { manager: sessions } = manager();
    const { session } = await running(sessions);
    const controller = new AbortController();
    controller.abort(new Error('the wait ended'));

    await expect(sessions.stopAll(controller.signal)).rejects.toThrow(
      'the wait ended'
    );
    expect(groups.asked).toBe(0);
    expect(sessions.list()).toMatchObject([{ id: session.id, exited: false }]);
  });

  it('drops only what it stopped when it outlives its caller', async () => {
    const { manager: sessions, exits } = manager();
    const before = await running(sessions);

    groups.mode = 'slow';
    const controller = new AbortController();
    const stopping = sessions.stopAll(controller.signal);
    const ended = expect(stopping).rejects.toThrow('the wait ended');
    await vi.waitFor(() => expect(groups.finish).toBeTypeOf('function'));

    // The quit gives up on the stop, creates resume, and the operator
    // starts another Session.
    controller.abort(new Error('the wait ended'));
    sessions.resumeCreates();
    groups.mode = 'stops';
    const after = await running(sessions);

    // The old stop finishes now.
    groups.finish!();
    await ended;

    // The Session started since is untouched, and the one that was stopped
    // is still there, recorded as stopped, for the tab that shows it.
    expect(sessions.list()).toMatchObject([
      { id: before.session.id, exited: true, exitCode: 0, exitSignal: null },
      { id: after.session.id, exited: false },
    ]);
    expect(exits).toEqual([
      [before.session.id, 0, before.session.durableSessionId, null, true],
    ]);
  });

  it('keeps stopped tabs when the final history write fails', async () => {
    const { manager: sessions } = manager();
    const { session, proc } = await running(sessions);
    proc.emit('last output');
    const failure = new Error('history write failed');
    vi.spyOn(sessions, 'flushHistory').mockRejectedValueOnce(failure);
    await expect(sessions.stopAll()).rejects.toBe(failure);
    expect(sessions.list()).toMatchObject([{ id: session.id, exited: true }]);
    expect(sessions.buffer(session.id)).toContain('last output');
  });

  it('keeps stopped tabs if shutdown gives up during the final write', async () => {
    const { manager: sessions } = manager();
    const { session } = await running(sessions);
    let writing!: () => void;
    const started = new Promise<void>(resolve => {
      writing = resolve;
    });
    let finish!: () => void;
    vi.spyOn(sessions, 'flushHistory').mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finish = resolve;
          writing();
        })
    );
    const controller = new AbortController();
    const stopping = sessions.stopAll(controller.signal);
    await started;
    const timeout = new Error('shutdown timed out');
    controller.abort(timeout);
    sessions.resumeCreates();
    const next = await running(sessions);
    finish();
    await expect(stopping).rejects.toBe(timeout);
    expect(sessions.list()).toMatchObject([
      { id: session.id, exited: true },
      { id: next.session.id, exited: false },
    ]);
  });

  it('drops the records it stopped when its caller is still waiting', async () => {
    const { manager: sessions, exits } = manager();
    const { session, proc } = await running(sessions);
    proc.exit({ exitCode: 2 });
    const live = await running(sessions);

    await sessions.stopAll(new AbortController().signal);
    // The Session that had already exited keeps its record.
    expect(sessions.list()).toMatchObject([{ id: session.id, exitCode: 2 }]);
    expect(exits.at(-1)).toEqual([
      live.session.id,
      0,
      live.session.durableSessionId,
      null,
      true,
    ]);
  });
});

describe('terminal history across a start', () => {
  async function persistent() {
    const made = manager();
    await made.manager.configurePersistence(path.join(store, 'sessions'));
    return made;
  }

  /** Stall a real journal append after its snapshot has committed. */
  async function blockedSave() {
    const made = await persistent();
    const sessions = made.manager;
    const options = {
      harness: 'codex' as const,
      cwd,
      durableSessionId: 'session-blocked',
      resumeSessionId: 'saved-conversation',
    };
    const { session } = await sessions.ensureRunning(options);
    const proc = spawned.at(-1)!;
    proc.emit('snapshot\r\n');
    await sessions.flushHistory();
    let release!: () => void;
    const blocked = new Promise<void>(resolve => {
      release = resolve;
    });
    let started!: () => void;
    const writing = new Promise<void>(resolve => {
      started = resolve;
    });
    const append = fs.promises.appendFile.bind(fs.promises);
    vi.spyOn(fs.promises, 'appendFile').mockImplementationOnce(
      async (...args) => {
        started();
        await blocked;
        await append(...args);
      }
    );
    proc.emit('queued tail\r\n');
    const saving = sessions.flushHistory();
    await writing;
    return { ...made, options, session, release, saving };
  }

  it('closes a different Session while a journal append is blocked', async () => {
    const {
      manager: sessions,
      recorded,
      release,
      saving,
    } = await blockedSave();
    try {
      const { session } = await sessions.ensureRunning({
        harness: 'shell',
        cwd,
        durableSessionId: 'session-other',
      });
      const closed = vi.fn();
      const closing = sessions
        .closeSession(session.durableSessionId)
        .then(closed);
      await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
      await closing;
      expect(recorded.map(line => line.event)).not.toContain(
        'session.history-checkpoint-timed-out'
      );
      expect(sessions.list().map(item => item.id)).not.toContain(session.id);
    } finally {
      release();
      await saving;
    }
  });

  it('refuses a discard behind a stalled append before stopping the process', async () => {
    const {
      manager: sessions,
      recorded,
      options,
      session,
      release,
      saving,
    } = await blockedSave();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const refusal = expect(
        sessions.closeSession(session.durableSessionId, true)
      ).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(10_000);
      await refusal;
      expect(recorded.map(line => line.event)).toContain(
        'session.discard-blocked'
      );
      expect(groups.asked).toBe(0);
      expect((await sessions.ensureRunning(options)).answer).toBe('running');
    } finally {
      release();
      await saving;
    }
    expect(sessions.buffer(session.id)).toContain('queued tail');
    await sessions.closeSession(session.durableSessionId, true);
    expect(await sessions.retainedHistory(session.durableSessionId)).toEqual({
      status: 'absent',
    });
  });

  it('keeps an already exited Session when discard is blocked and never discards a replacement', async () => {
    const {
      manager: sessions,
      options,
      session,
      release,
      saving,
    } = await blockedSave();
    spawned.at(-1)!.exit({ exitCode: 0 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const refusal = expect(
        sessions.closeSession(session.durableSessionId, true)
      ).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(10_000);
      await refusal;
      expect(sessions.list()).toMatchObject([{ id: session.id, exited: true }]);
    } finally {
      release();
      await saving;
    }
    const replacement = await sessions.ensureRunning(options);
    await expect(
      sessions.closeSession(session.durableSessionId, {
        discardExitedPtyId: session.id,
      })
    ).rejects.toThrow();
    expect(groups.asked).toBe(0);
    expect(sessions.buffer(replacement.session.id)).toContain('queued tail');
    spawned.at(-1)!.exit({ exitCode: 0 });
    await expect(
      sessions.closeSession(session.durableSessionId, {
        discardExitedPtyId: session.id,
      })
    ).rejects.toThrow();
    expect(sessions.buffer(replacement.session.id)).toContain('queued tail');
    await sessions.closeSession(session.durableSessionId, {
      discardExitedPtyId: replacement.session.id,
    });
    expect(await sessions.retainedHistory(session.durableSessionId)).toEqual({
      status: 'absent',
    });
  });

  it.each(['pause', 'model', 'close'])(
    'releases %s after exit even if the stopped Session’s own write is stuck',
    async action => {
      const {
        manager: sessions,
        recorded,
        options,
        session,
        release,
        saving,
      } = await blockedSave();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const done = vi.fn();
        const operation =
          action === 'model'
            ? sessions.changeModel(session.id, { model: 'next' })
            : action === 'pause'
              ? sessions.pauseSession(session.id)
              : sessions.closeSession(session.durableSessionId);
        const result = operation.then(done);
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
        await result;
        expect(recorded).toContainEqual({
          event: 'session.history-checkpoint-timed-out',
          fields: expect.objectContaining({
            sessionId: session.durableSessionId,
          }),
        });
        const { session: resumed, answer } =
          await sessions.ensureRunning(options);
        expect(answer).toBe(action === 'model' ? 'running' : 'started');
        if (action === 'model') expect(resumed.launchModel).toBe('next');
        expect(sessions.buffer(resumed.id)).toContain('queued tail');
        spawned.at(-1)!.emit('resumed output\r\n');
      } finally {
        release();
        await saving;
        await sessions.flushHistory();
      }
      const cold = await persistent();
      const retained = await cold.manager.retainedHistory(
        session.durableSessionId
      );
      expect(retained).toMatchObject({
        text: expect.stringContaining('queued tail'),
      });
      expect(retained).toMatchObject({
        text: expect.stringContaining('resumed output'),
      });
    }
  );

  it('keeps output the last flush had not reached when a Session resumes in the same run', async () => {
    const { manager: sessions } = await persistent();
    const first = await sessions.ensureRunning({
      harness: 'shell',
      cwd,
      durableSessionId: 'session-resumed',
    });
    spawned.at(-1)!.emit('saved\r\n');
    await sessions.flushHistory();
    spawned.at(-1)!.emit('the last thing it printed\r\n');
    // It dies on its own: nothing flushes on the way out.
    spawned.at(-1)!.exit({ exitCode: 1 });

    const second = await sessions.ensureRunning({
      harness: 'shell',
      cwd,
      durableSessionId: 'session-resumed',
    });
    expect(second.session.id).not.toBe(first.session.id);
    expect(sessions.buffer(second.session.id)).toContain(
      'the last thing it printed'
    );
  });

  it('starts a Session whose history is damaged without writing over it', async () => {
    const { manager: sessions, recorded } = await persistent();
    const snapshot = path.join(store, 'sessions', 'session-damaged.json');
    fs.writeFileSync(snapshot, '{"v":1,"text":"hours of out');

    const { session } = await sessions.ensureRunning({
      harness: 'shell',
      cwd,
      durableSessionId: 'session-damaged',
    });
    // The pane does not open on an empty terminal as if nothing was ever
    // printed, and the cause is in the log.
    expect(sessions.buffer(session.id)).not.toBe('');
    expect(recorded.map(entry => entry.event)).toContain(
      'session-history.set-aside'
    );

    spawned.at(-1)!.emit('new work\r\n');
    await sessions.flushHistory();

    const kept = fs
      .readdirSync(path.join(store, 'sessions'))
      .filter(name => name.startsWith('session-damaged.json.corrupt-'));
    expect(kept).toHaveLength(1);
    expect(fs.readFileSync(path.join(store, 'sessions', kept[0]), 'utf8')).toBe(
      '{"v":1,"text":"hours of out'
    );
    expect(JSON.parse(fs.readFileSync(snapshot, 'utf8')).text).toContain(
      'new work'
    );
  });

  it('reports unreadable history as unreadable, not as no output', async () => {
    const { manager: sessions } = await persistent();
    fs.writeFileSync(
      path.join(store, 'sessions', 'session-paused.json'),
      'not json'
    );
    expect(await sessions.retainedTranscript('session-paused')).toMatchObject({
      lines: [],
      corrupt: true,
    });
    expect(await sessions.retainedTranscript('session-never')).toMatchObject({
      lines: [],
      corrupt: false,
    });
  });
});

describe('failures a Session survives are recorded', () => {
  it('records an unreadable directory without disclosing its path', async () => {
    const { manager: sessions, recorded } = manager();
    const inaccessible = path.join(cwd, 'loop');
    fs.symlinkSync(inaccessible, inaccessible);
    await expect(
      sessions.ensureRunning({ harness: 'shell', cwd: inaccessible })
    ).rejects.toThrow();
    expect(recorded).toContainEqual({
      event: 'session.start-failed',
      fields: expect.objectContaining({
        step: 'working-directory',
        code: 'ELOOP',
      }),
    });
    expect(JSON.stringify(recorded)).not.toContain(inaccessible);
  });

  it('records a launch that went ahead without its environment extension', async () => {
    const { manager: sessions, recorded } = manager();
    sessions.setLaunchEnvironmentProvider(async () => {
      throw new Error('bus unavailable: private launch command');
    });
    await sessions.ensureRunning({
      harness: 'shell',
      cwd,
      durableSessionId: 'session-degraded',
    });
    expect(spawned).toHaveLength(1);
    expect(JSON.stringify(recorded)).not.toContain('private launch command');
    expect(recorded).toEqual([
      {
        event: 'session.launch-degraded',
        fields: expect.objectContaining({
          sessionId: 'session-degraded',
          without: 'environment-extension',
        }),
      },
    ]);
  });
});
