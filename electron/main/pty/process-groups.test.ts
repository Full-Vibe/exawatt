import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'child_process';
import { once } from 'events';
import { stopProcessGroups } from './process-groups';

/** The process table, read by the test alone: an oracle the code under test
 *  no longer shares. */
function processTable(): Array<{ pid: number; pgid: number }> {
  return execFileSync('/bin/ps', ['-axo', 'pid=,pgid='], { encoding: 'utf8' })
    .split('\n')
    .map(line => line.trim().split(/\s+/).map(Number))
    .filter(parts => parts.length === 2 && parts.every(Number.isFinite))
    .map(([pid, pgid]) => ({ pid, pgid }));
}

afterEach(() => vi.restoreAllMocks());

describe.runIf(process.platform !== 'win32')('stopProcessGroups', () => {
  it('escalates and removes a process group with descendants', async () => {
    const child = spawn('/bin/sh', ['-c', "trap '' HUP; sleep 30 & wait"], {
      detached: true,
      stdio: 'ignore',
    });
    if (!child.pid) throw new Error('No child pid');
    try {
      await vi.waitFor(
        () =>
          expect(processTable()).toContainEqual({
            pid: child.pid,
            pgid: child.pid,
          }),
        { timeout: 3_000, interval: 10 }
      );
      await stopProcessGroups(
        [child.pid],
        (_pid, signal) => child.kill(signal as NodeJS.Signals),
        50
      );
      expect(processTable().some(entry => entry.pgid === child.pid)).toBe(
        false
      );
    } finally {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Already verified gone.
      }
    }
  });

  // BUG-357: the stop used to fork `/bin/ps` before it signalled anything,
  // so a machine that could not fork, or a `ps` that hung, stopped nothing.
  it('signals and verifies through kill alone, starting no process', async () => {
    const child = spawn('/bin/sh', ['-c', 'sleep 30'], {
      detached: true,
      stdio: 'ignore',
    });
    if (!child.pid) throw new Error('No child pid');
    const signals: Array<[number, string | number | undefined]> = [];
    const kill = process.kill.bind(process);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      signals.push([pid, signal]);
      return kill(pid, signal);
    });
    try {
      await stopProcessGroups([child.pid], () => {}, 1_500);
    } finally {
      try {
        kill(-child.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    // The first thing the stop does is signal the group.
    expect(signals[0]).toEqual([-child.pid, 'SIGHUP']);
    // Everything it did, it did to that one group.
    expect(signals.every(([pid]) => pid === -child.pid!)).toBe(true);
  });

  it('limits the stop to the owned group when a child starts an independent job', async () => {
    const root = spawn(
      process.execPath,
      [
        '-e',
        `
      const job = require('child_process').spawn('/bin/sleep', ['30'], {
        detached: true, stdio: 'ignore'
      });
      console.log(job.pid);
    `,
      ],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    if (!root.pid) throw new Error('No child pid');
    let job = 0;
    try {
      const [bytes] = await once(root.stdout, 'data');
      job = Number(String(bytes).trim());
      expect(job).toBeGreaterThan(1);
      expect(processTable()).toContainEqual({ pid: job, pgid: job });
      await stopProcessGroups([root.pid], () => {});
      const remaining = processTable();
      expect(remaining.some(item => item.pgid === root.pid)).toBe(false);
      expect(remaining).toContainEqual({ pid: job, pgid: job });
    } finally {
      root.kill('SIGKILL');
      if (job > 1) {
        process.kill(job, 'SIGKILL');
        await expect
          .poll(() => processTable().some(item => item.pid === job))
          .toBe(false);
      }
    }
  });

  it('asks the process itself when its pid names no group', async () => {
    // Not a group leader: `-pid` names nothing.
    const child = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
    if (!child.pid) throw new Error('No child pid');
    const asked: Array<[number, string]> = [];
    try {
      await stopProcessGroups(
        [child.pid],
        (pid, signal) => {
          asked.push([pid, signal]);
          child.kill(signal as NodeJS.Signals);
        },
        50
      );
      expect(asked).toEqual([[child.pid, 'SIGHUP']]);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('never signals a group id that is not a child’s: 0, 1 or its own', async () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const asked: number[] = [];
    await stopProcessGroups(
      [0, 1, process.pid, Number.NaN],
      pid => asked.push(pid),
      10
    );
    // `kill(-0)` is Exawatt's own group and `kill(-1)` every process.
    expect(kill).not.toHaveBeenCalled();
    expect(asked).toEqual([0, 1, process.pid, Number.NaN]);
  });

  it('reports a group it could not stop', async () => {
    // A group that exists but takes no signal from Exawatt, as kill(2)
    // reports one whose members belong to another user.
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    });
    await expect(stopProcessGroups([424_242], () => {}, 10)).rejects.toThrow(
      /Could not stop process groups: 424242/
    );
  });
});
