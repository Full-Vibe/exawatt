/**
 * ONE owner for every process Exawatt starts that nobody is watching: a
 * probe, a `git` read, `ps`, a source's own CLI, the Codex app-server
 * (BUG-357).
 *
 * `execFile`'s own `timeout` is not a deadline (ENG-016 D49). It sends
 * SIGTERM to the process it spawned and then keeps waiting for stdio EOF. A
 * login shell that does not `exec` its last command (fish), a `git` hook, a
 * credential helper: any grandchild inherits those pipes, survives its
 * parent's SIGTERM and holds stdout open, so the callback never fires.
 * Upstream of that one missing callback, `pty:listAgentModels` never
 * answered and the effort control span "Detecting…" for the rest of the run
 * (operator, 2026-08-04); the same call shape then held the registry's
 * single-flight, every bus delivery to an Agent, and every Session stop.
 *
 * So nothing in `electron/main` imports `child_process` to run a command
 * except this file (`unattended-command.ratchet.test.ts`), and this file has
 * no unbounded form:
 *
 * - `runCommand` starts a detached process GROUP and always answers by its
 *   deadline. At the deadline it kills the whole group. Every way a run can
 *   end without an answer is its own outcome in `CommandRun`; only `exited`
 *   carries output, so a timeout cannot be parsed as an empty result.
 * - A command is over when its process exits, not when its pipes close. A
 *   grandchild left holding the pipes does not turn an answer into a
 *   timeout: what the command printed is read, and the group is killed.
 * - `startCommand` is the long-lived form (the Codex app-server). The
 *   caller owns its end through `stopChildProcess` with `group: true`.
 *
 * What runs is the caller's decision, and for a login-shell command it is
 * never made here: `planUnattendedLaunch` (decision 0054) plans the sandbox
 * that keeps background work from opening an app or a browser tab.
 * `runLoginShell` in `pty/login-shell.ts` is that plan plus this runner.
 */
import {
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from 'child_process';
import { once } from 'events';
import { signalChildProcess } from './child-process-lifecycle';
import type { DiagnosticRecorder } from './diagnostics-log';

/** How one run ended. Resolved, never thrown. */
export type CommandRun =
  /** The command ran to its own exit status: the only outcome with output. */
  | { kind: 'exited'; exitCode: number; stdout: string; stderr: string }
  /** A signal Exawatt did not send ended it. */
  | { kind: 'signalled'; signal: NodeJS.Signals | null }
  /** The deadline passed and the process group was killed. */
  | { kind: 'timed-out' }
  /** stdout passed `maxBuffer`; the group was killed. */
  | { kind: 'overflowed' }
  /** stderr matched `stopOnStderr`; the group was killed. */
  | { kind: 'stopped' }
  /** The process never started (`ENOENT`, `EAGAIN`, a refused sandbox). */
  | { kind: 'not-started'; code: string };

export interface CommandOptions {
  /**
   * What this command is for, as `logs/main.jsonl` names it
   * (`source.probe`, `process-table`). Never the command line: that can
   * carry a path or the operator's words.
   */
  label: string;
  cwd?: string;
  /** Defaults to Exawatt's own environment. */
  env?: NodeJS.ProcessEnv;
  /** The deadline. There is no form without one. */
  timeoutMs: number;
  /** The most stdout, in characters, an answer may hold. */
  maxBuffer: number;
  /** Written to the command's stdin, which is then closed. */
  stdin?: string;
  /**
   * Stop as soon as stderr matches: a prompt nobody will answer (a sign-in)
   * is not worth waiting out to the deadline.
   */
  stopOnStderr?: RegExp;
}

/** stderr explains a failure; it is never the answer, so it is only cut. */
const MAX_STDERR_CHARS = 64 * 1024;
/** After exit, how long the pipes may stay quiet before they are taken as
 *  held by a grandchild instead of still draining. */
const PIPE_QUIET_MS = 150;
/** At most one failure line per label in this long; the next line says how
 *  many it stands for. */
const REPORT_INTERVAL_MS = 60_000;

let recorder: DiagnosticRecorder = () => {};
const reported = new Map<string, { at: number; unreported: number }>();

/** Send command failures to `logs/main.jsonl`. */
export function configureCommandDiagnostics(record: DiagnosticRecorder): void {
  recorder = record;
  reported.clear();
}

function reportFailure(
  label: string,
  outcome: string,
  fields: Record<string, unknown> = {}
): void {
  const now = Date.now();
  const last = reported.get(label);
  if (last && now >= last.at && now - last.at < REPORT_INTERVAL_MS) {
    last.unreported += 1;
    return;
  }
  reported.set(label, { at: now, unreported: 0 });
  recorder('command.failed', {
    label,
    outcome,
    ...fields,
    ...(last?.unreported ? { unreported: last.unreported } : {}),
  });
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' ? code : 'unknown';
}

/** A broken pipe to or from a child is that child's failure, reported by
 *  its exit. Unheard, a stream `error` is an uncaught exception in main. */
function absorbStreamErrors(child: ChildProcess): void {
  for (const stream of [child.stdin, child.stdout, child.stderr])
    stream?.on('error', () => {});
}

/**
 * Run `file args…` once and answer by `timeoutMs`, whatever the process or
 * anything it started does.
 */
export function runCommand(
  file: string,
  args: readonly string[],
  options: CommandOptions
): Promise<CommandRun> {
  return new Promise(resolve => {
    let child: ChildProcess;
    try {
      child = spawn(file, [...args], {
        cwd: options.cwd,
        env: options.env,
        // Its own process group, so the deadline can end everything the
        // command started and not only the process Exawatt spawned.
        detached: true,
        stdio: [
          options.stdin === undefined ? 'ignore' : 'pipe',
          'pipe',
          'pipe',
        ],
      });
    } catch (error) {
      const code = errorCode(error);
      reportFailure(options.label, 'not-started', { code });
      resolve({ kind: 'not-started', code });
      return;
    }
    absorbStreamErrors(child);

    let settled = false;
    let stdout = '';
    let stderr = '';
    /** Chunks read so far, to tell a draining pipe from a held one. */
    let chunks = 0;
    let exit: { code: number | null; signal: NodeJS.Signals | null } | null =
      null;
    let quiet: ReturnType<typeof setTimeout> | undefined;

    const endGroup = () => {
      try {
        signalChildProcess(child, 'SIGKILL', true);
      } catch {
        // The answer does not wait on a signal that could not be sent.
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const finish = (run: CommandRun, killGroup: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(quiet);
      if (killGroup) endGroup();
      resolve(run);
    };
    const fail = (
      run: Exclude<CommandRun, { kind: 'exited' }>,
      fields?: Record<string, unknown>
    ) => {
      if (settled) return;
      reportFailure(options.label, run.kind, fields);
      finish(run, true);
    };
    /** The process has exited: answer with what it printed. */
    const answer = (pipesHeld: boolean) => {
      if (settled || !exit) return;
      if (pipesHeld) reportFailure(options.label, 'pipes-held');
      if (exit.code === null) {
        reportFailure(options.label, 'signalled', { signal: exit.signal });
        finish({ kind: 'signalled', signal: exit.signal }, pipesHeld);
        return;
      }
      finish(
        { kind: 'exited', exitCode: exit.code, stdout, stderr },
        pipesHeld
      );
    };
    /**
     * `close` has not followed `exit`: something the command started still
     * holds its pipes. Bytes the command itself wrote are already in them,
     * so wait for one whole I/O pass that brings nothing, then answer.
     */
    const awaitQuietPipes = () => {
      if (settled) return;
      const seen = chunks;
      quiet = setTimeout(() => {
        // `setImmediate` runs after this loop turn's I/O phase.
        setImmediate(() => {
          if (settled) return;
          if (chunks === seen) answer(true);
          else awaitQuietPipes();
        });
      }, PIPE_QUIET_MS);
      quiet.unref?.();
    };

    const deadline = setTimeout(
      () => fail({ kind: 'timed-out' }, { timeoutMs: options.timeoutMs }),
      options.timeoutMs
    );
    deadline.unref?.();

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      chunks += 1;
      stdout += chunk;
      if (stdout.length > options.maxBuffer) fail({ kind: 'overflowed' });
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      chunks += 1;
      if (stderr.length < MAX_STDERR_CHARS)
        stderr = (stderr + chunk).slice(0, MAX_STDERR_CHARS);
      if (options.stopOnStderr?.test(stderr)) finish({ kind: 'stopped' }, true);
    });
    child.on('error', error => {
      // Also emitted when a signal could not be sent; only a process that
      // never got a pid failed to start.
      if (child.pid !== undefined) return;
      fail(
        { kind: 'not-started', code: errorCode(error) },
        {
          code: errorCode(error),
        }
      );
    });
    child.on('exit', (code, signal) => {
      exit = { code, signal };
      awaitQuietPipes();
    });
    child.on('close', () => answer(false));

    if (options.stdin !== undefined) child.stdin?.end(options.stdin);
  });
}

/** A command that did not run to a zero exit status. */
export class CommandFailed extends Error {
  constructor(
    label: string,
    readonly run: CommandRun
  ) {
    super(
      `${label} ${run.kind === 'exited' ? `exited ${run.exitCode}` : run.kind}`
    );
    this.name = 'CommandFailed';
  }
}

/**
 * The stdout of a command that exited 0. Everything else throws
 * `CommandFailed`: for a caller to whom every failure is the same case.
 */
export async function commandOutput(
  file: string,
  args: readonly string[],
  options: CommandOptions
): Promise<string> {
  const run = await runCommand(file, args, options);
  if (run.kind !== 'exited' || run.exitCode !== 0)
    throw new CommandFailed(options.label, run);
  return run.stdout;
}

/**
 * Start a process that outlives one answer (the Codex app-server), in its
 * own process group and on pipes. Its end is the caller's:
 * `stopChildProcess(child, { group: true, … })` signals the group and
 * confirms the exit. Detached here means "own group", never `unref`: the
 * child reads its stdin, which closes when Exawatt is gone.
 */
export async function startCommand(
  file: string,
  args: readonly string[],
  options: { label: string; cwd?: string; env?: NodeJS.ProcessEnv }
): Promise<ChildProcessWithoutNullStreams> {
  const child = spawn(file, [...args], {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  absorbStreamErrors(child);
  // Node reports ENOENT/EAGAIN asynchronously, with no pid and no exit.
  // Listen in the spawn turn, before a pending launch can be superseded.
  // Only hand off a real process whose exit the client can wait for.
  child.on('error', error => {
    reportFailure(
      options.label,
      child.pid === undefined ? 'not-started' : 'child-error',
      {
        code: errorCode(error),
      }
    );
  });
  await once(child, 'spawn');
  return child;
}
