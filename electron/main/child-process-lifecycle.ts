import type { ChildProcess } from 'child_process';

export interface StopChildProcessOptions {
  forceAfterMs: number;
  failAfterMs: number;
  failureMessage: string;
  /**
   * The child leads its own process group (it was spawned detached, as
   * `startCommand` does): signal the group, so a grandchild that outlives a
   * wrapper shell is stopped with it. Under fish, which does not `exec` its
   * last command, a signal to the shell alone leaves the real program
   * running.
   */
  group?: boolean;
}

function hasStopped(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** Signal a process group. False when it has no member left to take it. */
function signalGroup(pgid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * Signal a child, or the process group it leads. A child that is not a
 * group leader after all is signalled itself, so `group` can never turn a
 * signal into nothing. A child with no pid never started: there is no group
 * to name, and Exawatt's own group is never one.
 */
export function signalChildProcess(
  child: ChildProcess,
  signal: NodeJS.Signals,
  group: boolean
): void {
  if (group && child.pid !== undefined && signalGroup(child.pid, signal)) {
    return;
  }
  if (!hasStopped(child)) child.kill(signal);
}

/**
 * The leader has exited. Whatever it left running in its group gets the
 * grace it had, then SIGKILL. Nothing is scheduled for an empty group, whose
 * id the system is free to hand to another process.
 */
function endOrphanedGroup(
  child: ChildProcess,
  graceMs: number,
  alreadyAsked: boolean
): void {
  const pgid = child.pid;
  if (pgid === undefined) return;
  if (!signalGroup(pgid, alreadyAsked ? 0 : 'SIGTERM')) return;
  const timer = setTimeout(() => signalGroup(pgid, 'SIGKILL'), graceMs);
  timer.unref?.();
}

/** One truthful child-process shutdown edge: graceful signal, bounded force,
 * then rejection. Ownership stays with the caller until this resolves, so a
 * failed stop remains retryable instead of orphaning the process handle.
 *
 * A child has stopped when it EXITS, which is what `exitCode` reports. Its
 * `close` waits for stdio as well, and a grandchild holding the pipes keeps
 * that from ever arriving: the stop then rejected "did not exit" for a child
 * that had (BUG-357). */
export async function stopChildProcess(
  child: ChildProcess,
  options: StopChildProcessOptions
): Promise<void> {
  const group = options.group === true;
  if (hasStopped(child)) {
    if (group) endOrphanedGroup(child, options.forceAfterMs, false);
    return;
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    let failureTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      clearTimeout(failureTimer);
      child.off('exit', exited);
      if (error) reject(error);
      else resolve();
    };
    const exited = () => {
      if (group) endOrphanedGroup(child, options.forceAfterMs, true);
      finish();
    };
    child.once('exit', exited);

    try {
      signalChildProcess(child, 'SIGTERM', group);
    } catch (cause) {
      finish(cause instanceof Error ? cause : new Error(String(cause)));
      return;
    }
    if (hasStopped(child)) {
      exited();
      return;
    }

    forceTimer = setTimeout(() => {
      if (hasStopped(child)) return;
      try {
        signalChildProcess(child, 'SIGKILL', group);
      } catch (cause) {
        finish(cause instanceof Error ? cause : new Error(String(cause)));
      }
    }, options.forceAfterMs);
    failureTimer = setTimeout(
      () => finish(new Error(options.failureMessage)),
      options.failAfterMs
    );
  });
}
