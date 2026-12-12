/**
 * Stop PTY process groups and verify they are gone.
 *
 * A stop needs no other process. This used to fork `/bin/ps` first, with no
 * deadline, to learn each group before signalling it: when the fork failed
 * (a machine out of processes is exactly when the operator closes Agents) or
 * `ps` hung, nothing was signalled at all and the stop never answered
 * (BUG-357). Now the group is signalled first and asked afterwards, both
 * through `kill(2)`, which cannot hang: signal 0 to a group answers whether
 * any member is left. This covers only the group led by each PTY root.
 * A job-control shell may create other groups. Exawatt has no authority
 * over their lifetime merely because it launched that shell.
 */

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type GroupSignal = 'sent' | 'empty' | 'refused';

/**
 * A PTY child's pid names its own process group and nothing else: node-pty
 * starts each one as a session leader, and the system never hands a live
 * group's id to another process. So `-pid` is that Session's group or no
 * group at all (`ESRCH`); it cannot be Exawatt's own group, whose id is the
 * pid of a process that is not Exawatt's child. Ids that would mean "my own
 * group" (0) or "every process" (1) are never signalled as groups.
 */
function namesChildGroup(pid: number): boolean {
  return Number.isInteger(pid) && pid > 1 && pid !== process.pid;
}

function signalGroup(pgid: number, signal: NodeJS.Signals | 0): GroupSignal {
  try {
    process.kill(-pgid, signal);
    return 'sent';
  } catch (error) {
    // `ESRCH`: no such group, or its last member is gone. Anything else
    // (`EPERM`: members Exawatt may not signal) is a group that exists.
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
      ? 'empty'
      : 'refused';
  }
}

function remaining(groups: Set<number>): Set<number> {
  return new Set(
    Array.from(groups).filter(group => signalGroup(group, 0) !== 'empty')
  );
}

/** Stop and verify PTY process groups without ever signaling Exawatt's group. */
export async function stopProcessGroups(
  pids: number[],
  fallback: (pid: number, signal: string) => void,
  graceMs = 1_500
): Promise<void> {
  if (pids.length === 0) return;
  if (process.platform === 'win32') {
    for (const pid of pids) fallback(pid, 'SIGTERM');
    return;
  }

  const groups = new Set<number>();
  for (const pid of pids) {
    const sent = namesChildGroup(pid) ? signalGroup(pid, 'SIGHUP') : 'empty';
    if (sent !== 'empty') groups.add(pid);
    // Not a group leader, already gone, or a group that refused the signal:
    // the process itself is still asked.
    if (sent !== 'sent') fallback(pid, 'SIGHUP');
  }

  const deadline = performance.now() + graceMs;
  let unresolved = remaining(groups);
  while (unresolved.size > 0 && performance.now() < deadline) {
    await sleep(75);
    unresolved = remaining(unresolved);
  }
  for (const group of unresolved) signalGroup(group, 'SIGKILL');
  if (unresolved.size > 0) {
    await sleep(100);
    const survivors = remaining(unresolved);
    if (survivors.size > 0) {
      throw new Error(
        `Could not stop process groups: ${Array.from(survivors).join(', ')}`
      );
    }
  }
}
