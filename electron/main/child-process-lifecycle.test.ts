import { EventEmitter, once } from 'events';
import { spawn, type ChildProcess } from 'child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stopChildProcess } from './child-process-lifecycle';

function fakeChild() {
  const emitter = new EventEmitter() as EventEmitter & {
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    kill: ReturnType<typeof vi.fn>;
  };
  emitter.exitCode = null;
  emitter.signalCode = null;
  emitter.kill = vi.fn(() => true);
  return emitter as unknown as ChildProcess;
}

afterEach(() => vi.useRealTimers());

describe('stopChildProcess', () => {
  // BUG-357: the stop waited for `close`, which also needs every holder of
  // the child's pipes to let go. A grandchild holding them made the stop of
  // a child that HAD exited reject "did not exit". Exit is the answer.
  it('is finished by the child’s exit, without waiting for its pipes to close', async () => {
    vi.useFakeTimers();
    const child = fakeChild();
    const stopping = stopChildProcess(child, {
      forceAfterMs: 50,
      failAfterMs: 100,
      failureMessage: 'did not stop',
    });
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    (child as { signalCode: NodeJS.Signals | null }).signalCode = 'SIGTERM';
    child.emit('exit', null, 'SIGTERM');
    await expect(stopping).resolves.toBeUndefined();
    // No `close` ever comes, and nothing more is done to the child.
    await vi.advanceTimersByTimeAsync(200);
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it('escalates, then rejects without pretending the child stopped', async () => {
    vi.useFakeTimers();
    const child = fakeChild();
    const stopping = stopChildProcess(child, {
      forceAfterMs: 50,
      failAfterMs: 100,
      failureMessage: 'did not stop',
    });
    const rejection = expect(stopping).rejects.toThrow('did not stop');
    await vi.advanceTimersByTimeAsync(50);
    expect(child.kill).toHaveBeenLastCalledWith('SIGKILL');
    await vi.advanceTimersByTimeAsync(50);
    await rejection;
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
  });

  it('rejects when forced termination itself fails', async () => {
    vi.useFakeTimers();
    const child = fakeChild();
    vi.mocked(child.kill)
      .mockReturnValueOnce(true)
      .mockImplementationOnce(() => {
        throw new Error('kill failed');
      });
    const stopping = stopChildProcess(child, {
      forceAfterMs: 50,
      failAfterMs: 100,
      failureMessage: 'did not stop',
    });
    const rejection = expect(stopping).rejects.toThrow('kill failed');
    await vi.advanceTimersByTimeAsync(50);
    await rejection;
  });
});

/** Whether a process group still has a member. */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.runIf(process.platform !== 'win32')(
  'stopChildProcess with a process group',
  () => {
    const groups: number[] = [];
    afterEach(() => {
      for (const pgid of groups.splice(0)) {
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch {
          // Already gone, which is what each test asserts.
        }
      }
    });

    /** A wrapper shell and the program it started, as fish leaves them: the
     *  wrapper does not `exec`, so the program is a second process that
     *  holds the wrapper's pipes. It prints once both are running. */
    async function wrapperWithProgram(script: string): Promise<ChildProcess> {
      const child = spawn('/bin/sh', ['-c', script], {
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (!child.pid) throw new Error('No child pid');
      groups.push(child.pid);
      await once(child.stdout!, 'data');
      return child;
    }

    it('stops the program a wrapper shell started, not only the wrapper', async () => {
      const child = await wrapperWithProgram('sleep 30 & echo up; wait');
      await stopChildProcess(child, {
        group: true,
        forceAfterMs: 2_000,
        failAfterMs: 5_000,
        failureMessage: 'did not stop',
      });
      expect(child.signalCode).toBe('SIGTERM');
      await expect.poll(() => groupAlive(child.pid!)).toBe(false);
    });

    it('kills a group that ignores the request', async () => {
      // An ignored signal is inherited, so `sleep` ignores SIGTERM too.
      const child = await wrapperWithProgram(
        "trap '' TERM; sleep 30 & echo up; wait"
      );
      await stopChildProcess(child, {
        group: true,
        forceAfterMs: 20,
        failAfterMs: 5_000,
        failureMessage: 'did not stop',
      });
      expect(child.signalCode).toBe('SIGKILL');
      await expect.poll(() => groupAlive(child.pid!)).toBe(false);
    });

    it('ends what an exited wrapper left behind', async () => {
      const child = await wrapperWithProgram('sleep 30 & echo up');
      if (child.exitCode === null) await once(child, 'exit');
      expect(groupAlive(child.pid!)).toBe(true);
      await stopChildProcess(child, {
        group: true,
        forceAfterMs: 2_000,
        failAfterMs: 5_000,
        failureMessage: 'did not stop',
      });
      await expect.poll(() => groupAlive(child.pid!)).toBe(false);
    });
  }
);
