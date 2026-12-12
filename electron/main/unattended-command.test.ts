import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import {
  CommandFailed,
  commandOutput,
  configureCommandDiagnostics,
  runCommand,
  startCommand,
} from './unattended-command';
import { stopChildProcess } from './child-process-lifecycle';

/**
 * The owner against real processes: what it promises is about the operating
 * system (process groups, pipes a grandchild holds), and a fake child could
 * only restate the implementation. Every deadline below is far from the
 * behaviour asserted: a run that must beat a 30 s deadline finishes in
 * milliseconds, and a run that must time out can never finish early.
 */

vi.mock('child_process', async importOriginal => {
  const original = await importOriginal<typeof import('child_process')>();
  return { ...original, spawn: vi.fn(original.spawn) };
});

const SH = '/bin/sh';
const options = { label: 'test.command', timeoutMs: 30_000, maxBuffer: 4096 };

const recorded: Array<[string, Record<string, unknown> | undefined]> = [];
beforeEach(() => {
  recorded.length = 0;
  configureCommandDiagnostics((event, fields) =>
    recorded.push([event, fields])
  );
});
afterEach(() => {
  vi.useRealTimers();
  configureCommandDiagnostics(() => {});
});

describe.runIf(process.platform !== 'win32')('runCommand', () => {
  it('answers with the exit status and output of a command that ran', async () => {
    expect(
      await runCommand(SH, ['-c', 'echo out; echo err >&2; exit 3'], options)
    ).toEqual({
      kind: 'exited',
      exitCode: 3,
      stdout: 'out\n',
      stderr: 'err\n',
    });
    // A nonzero exit is the command's own answer, not a failure of the run.
    expect(recorded).toEqual([]);
  });

  it('writes stdin and closes it', async () => {
    expect(
      await runCommand('/bin/cat', [], { ...options, stdin: 'from exawatt' })
    ).toMatchObject({ kind: 'exited', exitCode: 0, stdout: 'from exawatt' });
  });

  // ENG-016 D49, the defect `execFile({ timeout })` has: the shell is
  // killed, its child keeps the pipes, and the callback never fires.
  it('answers at the deadline though a grandchild holds the pipes, and kills it', async () => {
    const run = await runCommand(
      SH,
      // The grandchild ignores the SIGTERM `execFile` would have sent.
      ['-c', "trap '' TERM; sleep 30 & wait"],
      { ...options, timeoutMs: 100 }
    );
    expect(run).toEqual({ kind: 'timed-out' });
    expect(recorded).toEqual([
      [
        'command.failed',
        { label: 'test.command', outcome: 'timed-out', timeoutMs: 100 },
      ],
    ]);
  });

  it('answers when the command exits, though something it started keeps its pipes open', async () => {
    const run = await runCommand(SH, ['-c', 'sleep 30 & echo done'], options);
    expect(run).toEqual({
      kind: 'exited',
      exitCode: 0,
      stdout: 'done\n',
      stderr: '',
    });
    expect(recorded).toEqual([
      ['command.failed', { label: 'test.command', outcome: 'pipes-held' }],
    ]);
  });

  it('allows a full quiet interval after bytes that arrive during the post-exit drain', async () => {
    vi.useFakeTimers();
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: 0,
      signalCode: null,
    });
    vi.mocked(spawn).mockReturnValueOnce(
      child as unknown as ChildProcessWithoutNullStreams
    );
    const run = runCommand(SH, [], options);
    child.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(120);
    child.stdout.write('first');
    await vi.advanceTimersByTimeAsync(60);
    child.stdout.write('second');
    child.emit('close', 0, null);
    expect(await run).toMatchObject({ kind: 'exited', stdout: 'firstsecond' });
    expect(recorded).toEqual([]);
  });

  it('reports again after the wall clock moves backwards', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const missing = () =>
      runCommand('/nonexistent/exawatt-no-such-tool', [], options);
    await missing();
    await missing();
    vi.setSystemTime(Date.now() - 1);
    await missing();
    expect(recorded).toHaveLength(2);
    expect(recorded[1][1]).toMatchObject({ unreported: 1 });
  });

  it('reads everything a command printed before it exited', async () => {
    const run = await runCommand(
      SH,
      // More than one pipe buffer, written right before exit.
      ['-c', 'head -c 300000 /dev/zero | tr "\\0" x'],
      { ...options, maxBuffer: 1024 * 1024 }
    );
    expect(run.kind === 'exited' && run.stdout.length).toBe(300_000);
  });

  it('says a command that could not start did not start', async () => {
    expect(
      await runCommand('/nonexistent/exawatt-no-such-tool', [], options)
    ).toEqual({ kind: 'not-started', code: 'ENOENT' });
    expect(recorded).toEqual([
      [
        'command.failed',
        { label: 'test.command', outcome: 'not-started', code: 'ENOENT' },
      ],
    ]);
  });

  it('ends a command that prints past its buffer, with no partial answer', async () => {
    expect(
      await runCommand(SH, ['-c', 'yes'], { ...options, maxBuffer: 64 })
    ).toEqual({ kind: 'overflowed' });
  });

  it('stops at a prompt on stderr instead of waiting out the deadline', async () => {
    expect(
      await runCommand(SH, ['-c', 'echo "Sign in at" >&2; sleep 30'], {
        ...options,
        stopOnStderr: /sign in/i,
      })
    ).toEqual({ kind: 'stopped' });
  });

  it('reports a signal it did not send as its own outcome', async () => {
    expect(await runCommand(SH, ['-c', 'kill -KILL $$'], options)).toEqual({
      kind: 'signalled',
      signal: 'SIGKILL',
    });
  });

  it('records one line per label for a run of failures, never the command line', async () => {
    const missing = () =>
      runCommand(
        '/nonexistent/exawatt-no-such-tool',
        ['--secret-path'],
        options
      );
    await missing();
    await missing();
    await missing();
    expect(recorded).toHaveLength(1);
    expect(JSON.stringify(recorded)).not.toContain('secret-path');
    expect(JSON.stringify(recorded)).not.toContain('nonexistent');
  });
});

describe.runIf(process.platform !== 'win32')('commandOutput', () => {
  it('is the stdout of a command that exited 0', async () => {
    expect(await commandOutput(SH, ['-c', 'echo ok'], options)).toBe('ok\n');
  });

  it('throws for every other outcome, naming it', async () => {
    const failure = await commandOutput(SH, ['-c', 'exit 2'], options).then(
      () => null,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(CommandFailed);
    expect((failure as CommandFailed).run).toMatchObject({
      kind: 'exited',
      exitCode: 2,
    });
    await expect(
      commandOutput(SH, ['-c', 'sleep 30'], { ...options, timeoutMs: 50 })
    ).rejects.toMatchObject({ run: { kind: 'timed-out' } });
  });
});

describe.runIf(process.platform !== 'win32')('startCommand', () => {
  it('rejects the launch of a missing server without waiting for an impossible exit', async () => {
    await expect(
      startCommand('/nonexistent/exawatt-no-such-server', [], options)
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(recorded).toEqual([
      [
        'command.failed',
        { label: options.label, outcome: 'not-started', code: 'ENOENT' },
      ],
    ]);
  });

  it('starts a child in its own process group, on pipes, that a group stop ends', async () => {
    const child = await startCommand(SH, ['-c', 'sleep 30 & cat'], options);
    try {
      expect(child.pid).toBeGreaterThan(1);
      // A write to a child that has gone is an `error` event on stdin; the
      // owner hears it, so it is never an uncaught exception.
      expect(child.stdin.listenerCount('error')).toBeGreaterThan(0);
    } finally {
      await stopChildProcess(child, {
        group: true,
        forceAfterMs: 2_000,
        failAfterMs: 5_000,
        failureMessage: 'did not stop',
      });
    }
    expect(child.signalCode).toBe('SIGTERM');
  });
});
