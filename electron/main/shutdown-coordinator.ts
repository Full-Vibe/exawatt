import { SHEET_PRESENTATION_DEADLINE_MS } from './native-dialogs';
import type {
  ShutdownIntent,
  ShutdownPhase,
  ShutdownStatus,
  ShutdownStop,
  ShutdownStopReason,
  ShutdownWait,
} from '@exawatt/core/desktop-bridge';

/**
 * The one owner of "the app is going away": Cmd-Q, Dock Quit, an operator
 * restart, Restart to Update, and the relaunch that recovers a failed
 * install. Nothing else in main quits, relaunches or installs.
 *
 * The phases run in one order, and every wait inside them is bounded,
 * visible and, while nothing has stopped yet, cancellable:
 *
 *   1. confirming     the operator agrees to stop what is running
 *   2. preparing      (update) the installer accepts the update first
 *   3. checkpointing  new Sessions are refused, starting ones settle, then
 *                     the layout, what the operator was holding and the
 *                     terminal history are saved
 *   4. stopping       Sessions stop, history is flushed again, and the run
 *                     is recorded as ended cleanly
 *   5. finalizing     services close, then the handoff: quit, relaunch, or
 *                     the installer
 *
 * BUG-286 was this lifecycle without an owner for its waits: each step's
 * deadline (or lack of one) lived in the module that did the work, so a
 * closing step that never settled left the window on "Closing Exawatt…" for
 * good. The 0.1.22 review found the same class four more times: steps
 * awaited beside the waits table rather than through it.
 *
 * So the order of the phases (`runShutdown`) is a script with no handle on
 * any step. It reaches a step only by naming it to `ShutdownScript.step`,
 * which runs it inside the step's wait (`STEP_WAITS`, then `SHUTDOWN_WAITS`)
 * and hands the step an `AbortSignal` that aborts when its wait is cancelled
 * or reaches its deadline, so the step stops its own work instead of
 * running on behind a wait that has already ended. A step can be added only
 * by naming its wait, and awaited only through it.
 *
 * The operator's own answers (the confirmations) are questions, not waits:
 * the decision has no deadline. A missing dialog can be withdrawn from
 * the notice or replaced by asking to quit again, even if Electron never
 * settles the call. An unasked confirmation is never a decision (BUG-355).
 *
 * Every way a shutdown that was asked for ends with the app still open goes
 * through one place (`ShutdownCoordinator.request`): new work resumes, one
 * `shutdown.stopped` record says why, and the idle status carries the same
 * reason to the window, so a quit that stops is never silent.
 */

interface WaitPolicy {
  /** A wait shorter than this is not worth naming on screen. */
  visibleAfterMs: number;
  deadlineMs: number;
  /** Cancelling leaves the app as it was. Honoured only while nothing has
   *  stopped, whatever the wait. */
  cancellable: boolean;
}

export const SHUTDOWN_WAITS: Readonly<Record<ShutdownWait, WaitPolicy>> = {
  // Squirrel fetches the zip from localhost, unzips and verifies it. A 150 MB
  // update takes seconds; three minutes is a hung helper.
  'update-staging': {
    visibleAfterMs: 0,
    deadlineMs: 180_000,
    cancellable: true,
  },
  'agents-starting': {
    visibleAfterMs: 1_000,
    deadlineMs: 30_000,
    cancellable: true,
  },
  // The renderer answers its own checkpoint within three seconds or refuses
  // (`createCheckpointBroker`); this bounds main's side of the same step.
  'window-saving': {
    visibleAfterMs: 1_000,
    deadlineMs: 15_000,
    cancellable: true,
  },
  // A flush is a few appends per Session; fifteen seconds is a wedged disk.
  'history-saving': {
    visibleAfterMs: 1_000,
    deadlineMs: 15_000,
    cancellable: true,
  },
  'processes-stopping': {
    visibleAfterMs: 2_000,
    deadlineMs: 60_000,
    cancellable: false,
  },
  // One small file. Past the deadline the run stays recorded as unclean,
  // which is what recovery should then believe.
  'run-recording': {
    visibleAfterMs: 1_000,
    deadlineMs: 10_000,
    cancellable: false,
  },
  // Per closing step. Closing is a courtesy: a step past its deadline is
  // recorded and skipped, never waited on.
  'services-closing': {
    visibleAfterMs: 2_000,
    deadlineMs: 10_000,
    cancellable: false,
  },
  // After a staged install starts, the app should be gone within seconds.
  installer: { visibleAfterMs: 2_000, deadlineMs: 30_000, cancellable: false },
  relaunching: {
    visibleAfterMs: 2_000,
    deadlineMs: 10_000,
    cancellable: false,
  },
};

export interface LiveProcessCounts {
  agents: number;
  shells: number;
}

export interface ClosingStep {
  /** Named in diagnostics when it fails or passes its deadline. */
  name: string;
  /** `signal` aborts at the step's deadline. */
  run: (signal: AbortSignal) => Promise<void> | void;
}

interface Timers {
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

const realTimers: Timers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout),
};

/**
 * The lifecycle's steps. Each takes the `AbortSignal` of its wait last and
 * stops its own work when it aborts: a step that polls, listens or asks
 * another process must honour it; a single write may finish. Only
 * `ShutdownScript.step` calls them.
 */
interface ShutdownSteps {
  /** Hands the update to the installer before anything stops. Resolves null
   *  once it is accepted, or with the installer's reason for refusing. */
  prepareUpdate: (signal: AbortSignal) => Promise<string | null>;
  /** Resolves once no Session is part-way through starting. */
  settleStarts: (signal: AbortSignal) => Promise<void>;
  /** Resolves once every started Session has reported the identity its
   *  harness gave it, so the layout saved next can resume it. */
  settleIdentities: (signal: AbortSignal) => Promise<void>;
  /** Saves what the operator was holding outside the layout (BUG-260). */
  captureHeldState: (
    intent: ShutdownIntent,
    signal: AbortSignal
  ) => Promise<void>;
  checkpoint: (
    intent: ShutdownIntent,
    stage: 'pre-stop' | 'stopped',
    signal: AbortSignal
  ) => Promise<CheckpointResult>;
  flushHistory: (signal: AbortSignal) => Promise<void>;
  stopProcesses: (signal: AbortSignal) => Promise<void>;
  /** Records the run as ended cleanly, and how. */
  markClean: (intent: ShutdownIntent, signal: AbortSignal) => Promise<void>;
  /**
   * The last step. A quit or restart ends the process. An update resolves
   * only if the install fails, with the reason.
   */
  handOff: (
    intent: ShutdownIntent,
    signal: AbortSignal
  ) => Promise<string | null>;
  /** Keep the reason for the next launch without holding up the relaunch. */
  recordInstallFailure: (reason: string, signal: AbortSignal) => Promise<void>;
  relaunchAfterFailedInstall: (signal: AbortSignal) => Promise<void>;
}

type StepName = keyof ShutdownSteps;
type StepArgs<K extends StepName> = ShutdownSteps[K] extends (
  ...args: [...infer A, AbortSignal]
) => unknown
  ? A
  : never;
type StepResult<K extends StepName> = Awaited<ReturnType<ShutdownSteps[K]>>;

/** Which wait bounds each step. A step without one does not compile. */
const STEP_WAITS: Readonly<Record<StepName, ShutdownWait>> = {
  prepareUpdate: 'update-staging',
  settleStarts: 'agents-starting',
  settleIdentities: 'agents-starting',
  captureHeldState: 'window-saving',
  checkpoint: 'window-saving',
  flushHistory: 'history-saving',
  stopProcesses: 'processes-stopping',
  markClean: 'run-recording',
  handOff: 'installer',
  recordInstallFailure: 'run-recording',
  relaunchAfterFailedInstall: 'relaunching',
};

/**
 * How the window's save ended. `unanswered` is not `failed`: a window that
 * said nothing said nothing against what was already saved.
 */
export type CheckpointResult = 'saved' | 'failed' | 'unanswered';

/** How a confirmation ended. Only the operator's own button is an answer. */
export type Confirmation =
  | { status: 'confirmed' }
  | { status: 'declined' }
  | { status: 'withdrawn' }
  /** He could not be asked. */
  | { status: 'unasked'; detail: string };

export interface ShutdownDependencies extends ShutdownSteps {
  countLive: () => LiveProcessCounts;
  confirm: (
    intent: ShutdownIntent,
    counts: LiveProcessCounts,
    signal: AbortSignal
  ) => Promise<Confirmation>;
  confirmWithoutCheckpoint: (
    intent: ShutdownIntent,
    signal: AbortSignal
  ) => Promise<Confirmation>;
  /** The update did not go ahead; the notice shows why (BUG-286). */
  updateRefused: (reason: string) => void;
  pauseNewWork: () => void;
  resumeNewWork: () => void;
  /** Released in order once every Session has stopped. */
  closing: ReadonlyArray<ClosingStep>;
  /** Tells the operator why a step left the app open. The status carries
   *  the same reason, so nothing waits on this. */
  failure?: (detail: string) => Promise<void> | void;
  status?: (status: ShutdownStatus) => void;
  record?: (event: string, fields: Record<string, unknown>) => void;
  timers?: Timers;
  now?: () => number;
}

/** How one run of the phases ended. */
type ShutdownEnd =
  | { exited: true }
  | { exited: false; reason: ShutdownStopReason; detail: string | null };

const stop = (
  reason: ShutdownStopReason,
  detail: string | null = null
): ShutdownEnd => ({ exited: false, reason, detail });

const unconfirmed = (confirmation: Confirmation): ShutdownEnd =>
  confirmation.status === 'unasked'
    ? stop('could-not-ask', confirmation.detail)
    : stop(confirmation.status === 'withdrawn' ? 'cancelled' : 'declined');

type WaitOutcome<T> =
  | { kind: 'done'; value: T }
  | { kind: 'failed'; error: unknown }
  | { kind: 'timed-out' }
  | { kind: 'cancelled' };

/** Why a step's signal aborted: its wait ended without it. */
class ShutdownWaitEnded extends Error {
  constructor(
    readonly waitingOn: ShutdownWait,
    readonly outcome: 'timed-out' | 'cancelled'
  ) {
    super(`The shutdown stopped waiting on ${waitingOn} (${outcome}).`);
    this.name = 'AbortError';
  }
}

/** Everything the phase order may do. It holds no step. */
interface ShutdownScript {
  countLive(): LiveProcessCounts;
  confirm(
    intent: ShutdownIntent,
    counts: LiveProcessCounts
  ): Promise<Confirmation>;
  confirmWithoutCheckpoint(intent: ShutdownIntent): Promise<Confirmation>;
  step<K extends StepName>(
    name: K,
    ...args: StepArgs<K>
  ): Promise<WaitOutcome<StepResult<K>>>;
  closing(): ReadonlyArray<{
    name: string;
    close(): Promise<WaitOutcome<void>>;
  }>;
  setPhase(
    phase: ShutdownPhase,
    intent: ShutdownIntent,
    counts: LiveProcessCounts
  ): void;
  pauseNewWork(): void;
  updateRefused(reason: string): void;
  allowFinalExit(): void;
  record(event: string, fields: Record<string, unknown>): void;
}

const IDLE_COUNTS: LiveProcessCounts = { agents: 0, shells: 0 };

/** Phases in which nothing has stopped, so a Cancel leaves the app whole. */
const NOTHING_STOPPED: ReadonlySet<ShutdownPhase> = new Set([
  'confirming',
  'preparing',
  'checkpointing',
]);

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const seconds = (wait: ShutdownWait) =>
  Math.round(SHUTDOWN_WAITS[wait].deadlineMs / 1000);

export class ShutdownCoordinator {
  private active: Promise<boolean> | null = null;
  private _status: ShutdownStatus = {
    phase: 'idle',
    ...IDLE_COUNTS,
    intent: null,
    waitingOn: null,
    cancellable: false,
    stopped: null,
  };
  private _allowsFinalExit = false;
  private cancelCurrentWait: (() => void) | null = null;
  private readonly timers: Timers;
  private readonly record: (
    event: string,
    fields: Record<string, unknown>
  ) => void;
  private readonly script: ShutdownScript;
  private readonly publishStatus: (status: ShutdownStatus) => void;
  private readonly reportFailure: (detail: string) => void;
  private readonly returnToIdle: (stopped: ShutdownStop) => void;
  private readonly now: () => number;

  constructor(deps: ShutdownDependencies) {
    this.timers = deps.timers ?? realTimers;
    this.record = deps.record ?? (() => {});
    this.publishStatus = deps.status ?? (() => {});
    this.now = deps.now ?? Date.now;
    this.reportFailure = detail => {
      void Promise.resolve()
        .then(() => deps.failure?.(detail))
        .catch(error =>
          this.record('shutdown.failure-report-failed', {
            message: messageOf(error),
          })
        );
    };
    this.returnToIdle = stopped => {
      // Each on its own: one that throws must not keep the other from
      // happening, or Session creation stays paused behind a status that
      // never returned to idle.
      try {
        deps.resumeNewWork();
      } catch (error) {
        this.record('shutdown.resume-failed', { message: messageOf(error) });
      }
      let counts = IDLE_COUNTS;
      try {
        counts = deps.countLive();
      } catch (error) {
        this.record('shutdown.count-failed', { message: messageOf(error) });
      }
      this.publish({
        phase: 'idle',
        ...counts,
        intent: null,
        waitingOn: null,
        cancellable: false,
        stopped,
      });
    };
    // The only place a step is called: inside its wait.
    const runStep = <K extends StepName>(
      name: K,
      args: StepArgs<K>,
      signal: AbortSignal
    ): Promise<StepResult<K>> =>
      (
        deps[name] as unknown as (
          ...stepArgs: [...StepArgs<K>, AbortSignal]
        ) => Promise<StepResult<K>>
      )(...args, signal);
    this.script = {
      countLive: () => deps.countLive(),
      confirm: (intent, counts) =>
        this.question(signal => deps.confirm(intent, counts, signal)),
      confirmWithoutCheckpoint: intent =>
        this.question(signal => deps.confirmWithoutCheckpoint(intent, signal)),
      step: (name, ...args) =>
        this.wait(STEP_WAITS[name], signal => runStep(name, args, signal)),
      closing: () =>
        deps.closing.map(step => ({
          name: step.name,
          close: () =>
            this.wait('services-closing', signal => step.run(signal)),
        })),
      setPhase: (phase, intent, counts) =>
        this.publish({
          phase,
          ...counts,
          intent,
          waitingOn: null,
          cancellable: false,
          stopped: null,
        }),
      pauseNewWork: () => deps.pauseNewWork(),
      updateRefused: reason => deps.updateRefused(reason),
      allowFinalExit: () => {
        this._allowsFinalExit = true;
      },
      record: (event, fields) => this.record(event, fields),
    };
  }

  get phase(): ShutdownPhase {
    return this._status.phase;
  }

  get status(): ShutdownStatus {
    return this._status;
  }

  get allowsFinalExit(): boolean {
    return this._allowsFinalExit;
  }

  /**
   * True once the app is going away. False is every other ending, and each
   * one leaves the app as it was, a `shutdown.stopped` record, and its
   * reason on the idle status. Concurrent requests join it except when
   * the operator asks again after the confirmation's presentation deadline.
   */
  request(intent: ShutdownIntent): Promise<boolean> {
    if (this.active) {
      const current = this.active;
      // A repeated Quit is also a way out when the renderer is gone.
      // Immediate duplicates still join the same question.
      if (
        this._status.cancellable &&
        !this._status.waitingOn &&
        this.cancel()
      ) {
        return current.then(() => this.request(intent));
      }
      return current;
    }
    this.active = this.run(intent).finally(() => {
      this.active = null;
    });
    return this.active;
  }

  private async run(intent: ShutdownIntent): Promise<boolean> {
    let end: ShutdownEnd;
    try {
      end = await runShutdown(intent, this.script);
    } catch (error) {
      end = stop('failed', messageOf(error) || 'No reason was reported.');
    }
    if (end.exited) return true;
    const stopped: ShutdownStop = {
      intent,
      reason: end.reason,
      phase: this._status.phase,
      detail: end.detail,
      at: this.now(),
    };
    this.record('shutdown.stopped', { ...stopped });
    // Past the final exit there is nothing to return to: services are
    // closed. The record above is what is left to say.
    if (this._allowsFinalExit) return false;
    this.returnToIdle(stopped);
    if (end.reason === 'failed' || end.reason === 'timed-out') {
      this.reportFailure(end.detail ?? 'No reason was reported.');
    }
    return false;
  }

  /**
   * The operator's Cancel. Honoured only while the current wait is
   * cancellable, which is only before anything has stopped.
   */
  cancel(): boolean {
    if (!this.cancelCurrentWait) return false;
    this.cancelCurrentWait();
    return true;
  }

  private publish(status: ShutdownStatus): void {
    this._status = status;
    this.publishStatus(status);
  }

  /** Only the escape hatch is timed. A real decision can take any length
   * of time. Cancel resolves independently of Electron honouring abort. */
  private async question(
    ask: (signal: AbortSignal) => Promise<Confirmation>
  ): Promise<Confirmation> {
    const controller = new AbortController();
    const withdrawn = new Promise<Confirmation>(resolve => {
      controller.signal.addEventListener(
        'abort',
        () => resolve({ status: 'withdrawn' }),
        { once: true }
      );
    });
    const show = this.timers.setTimeout(() => {
      this.cancelCurrentWait = () => {
        this.cancelCurrentWait = null;
        controller.abort();
      };
      this.publish({ ...this._status, cancellable: true });
    }, SHEET_PRESENTATION_DEADLINE_MS);
    try {
      const answer = await Promise.race([withdrawn, ask(controller.signal)]);
      return controller.signal.aborted ? { status: 'withdrawn' } : answer;
    } finally {
      this.timers.clearTimeout(show);
      this.cancelCurrentWait = null;
      if (this._status.cancellable) {
        this.publish({ ...this._status, cancellable: false });
      }
    }
  }

  /**
   * Every wait in the lifecycle: named on screen once it outlasts its
   * `visibleAfterMs`, ended at its deadline, and cancellable when its policy
   * allows and nothing has stopped. Ending a wait aborts its work's signal.
   * A step that throws is a `failed` outcome, its caller's to judge.
   */
  private wait<T>(
    name: ShutdownWait,
    work: (signal: AbortSignal) => Promise<T> | T
  ): Promise<WaitOutcome<T>> {
    const policy = SHUTDOWN_WAITS[name];
    const cancellable =
      policy.cancellable && NOTHING_STOPPED.has(this._status.phase);
    const controller = new AbortController();
    return new Promise(resolve => {
      let settled = false;
      const finish = (outcome: WaitOutcome<T>) => {
        if (settled) return;
        settled = true;
        if (visible !== null) this.timers.clearTimeout(visible);
        this.timers.clearTimeout(deadline);
        this.cancelCurrentWait = null;
        if (outcome.kind === 'timed-out' || outcome.kind === 'cancelled') {
          controller.abort(new ShutdownWaitEnded(name, outcome.kind));
        }
        if (this._status.waitingOn !== null || this._status.cancellable) {
          this.publish({
            ...this._status,
            waitingOn: null,
            cancellable: false,
          });
        }
        resolve(outcome);
      };
      if (cancellable) {
        this.cancelCurrentWait = () => {
          this.record('shutdown.cancelled', { waitingOn: name });
          finish({ kind: 'cancelled' });
        };
      }
      const show = () =>
        this.publish({ ...this._status, waitingOn: name, cancellable });
      let visible: unknown = null;
      if (policy.visibleAfterMs === 0) show();
      else visible = this.timers.setTimeout(show, policy.visibleAfterMs);
      const deadline = this.timers.setTimeout(() => {
        this.record('shutdown.wait-timed-out', {
          waitingOn: name,
          deadlineMs: policy.deadlineMs,
        });
        finish({ kind: 'timed-out' });
      }, policy.deadlineMs);
      // A synchronous throw is a failure like a rejection.
      Promise.resolve()
        .then(() => work(controller.signal))
        .then(
          value => finish({ kind: 'done', value }),
          error => finish({ kind: 'failed', error })
        );
    });
  }
}

/**
 * The phases in order. It reaches a step only through `io.step`, and it
 * ends in exactly one of two ways: the app is going away, or a stop with
 * its reason.
 */
async function runShutdown(
  intent: ShutdownIntent,
  io: ShutdownScript
): Promise<ShutdownEnd> {
  const counts = io.countLive();
  if (counts.agents + counts.shells > 0) {
    io.setPhase('confirming', intent, counts);
    const confirmed = await io.confirm(intent, counts);
    if (confirmed.status !== 'confirmed') return unconfirmed(confirmed);
  }

  if (intent === 'update') {
    io.setPhase('preparing', intent, counts);
    const staged = await io.step('prepareUpdate');
    if (staged.kind === 'cancelled') return stop('cancelled');
    if (staged.kind === 'failed')
      return stop('failed', messageOf(staged.error));
    const refusal =
      staged.kind === 'timed-out'
        ? `Preparing the update did not finish within ${seconds('update-staging')} seconds.`
        : staged.value;
    if (refusal !== null) {
      io.updateRefused(refusal);
      return stop('update-refused', refusal);
    }
  }

  // Stop accepting new work, then let what had already started settle, so
  // the checkpoint below sees every Session that will exist.
  io.pauseNewWork();
  io.setPhase('checkpointing', intent, counts);
  const starts = await io.step('settleStarts');
  if (starts.kind === 'cancelled') return stop('cancelled');
  if (starts.kind === 'failed') return stop('failed', messageOf(starts.error));
  if (starts.kind === 'timed-out') {
    return stop(
      'timed-out',
      'An agent was still starting, so nothing was stopped. Check it, then try again.'
    );
  }
  // An agent that has only just started may not have its harness's own
  // session id yet. It gets its own wait, so the window's save below is
  // never charged for it (BUG-355: it used to run inside that save's
  // shorter deadline and read as "couldn't save"). Without the id the
  // layout is saved with what is known, which is what the wait's own
  // deadline used to do.
  const identities = await io.step('settleIdentities');
  if (identities.kind === 'cancelled') return stop('cancelled');
  if (identities.kind === 'failed') {
    io.record('shutdown.identities-failed', {
      message: messageOf(identities.error),
    });
  }

  if (intent !== 'quit') {
    const held = await io.step('captureHeldState', intent);
    if (held.kind === 'cancelled') return stop('cancelled');
    // The layout below is the contract; held state is what it cannot
    // carry. Losing it costs the operator his place, not his work.
    if (held.kind === 'failed') {
      io.record('shutdown.held-state-failed', {
        message: messageOf(held.error),
      });
    }
  }

  const saved = await io.step('checkpoint', intent, 'pre-stop');
  if (saved.kind === 'cancelled') return stop('cancelled');
  if (checkpointResult(io, 'pre-stop', saved) !== 'saved') {
    const anyway = await io.confirmWithoutCheckpoint(intent);
    if (anyway.status !== 'confirmed') return unconfirmed(anyway);
  }

  const flushed = await io.step('flushHistory');
  if (flushed.kind === 'cancelled') return stop('cancelled');
  if (flushed.kind === 'failed')
    return stop('failed', messageOf(flushed.error));
  if (flushed.kind === 'timed-out') {
    return stop(
      'timed-out',
      `Terminal history did not finish saving within ${seconds('history-saving')} seconds, so nothing was stopped.`
    );
  }

  io.setPhase('stopping', intent, counts);
  const stopped = await io.step('stopProcesses');
  if (stopped.kind === 'failed')
    return stop('failed', messageOf(stopped.error));
  if (stopped.kind !== 'done') {
    return stop(
      'timed-out',
      'Some Sessions did not stop in time. Check them before quitting again.'
    );
  }
  // Every Session has stopped. What remains is recorded, never waited on
  // past its deadline: the app stays open only when history would be lost.
  const reflushed = await io.step('flushHistory');
  if (reflushed.kind === 'failed') {
    return stop('failed', messageOf(reflushed.error));
  }
  if (reflushed.kind !== 'done') {
    return stop(
      'timed-out',
      `Terminal history did not finish saving within ${seconds('history-saving')} seconds. Quit again to retry.`
    );
  }
  // Persist stopped-clean only after process-group verification succeeds. A
  // window that tried to save and could not leaves the run marker unclean,
  // so recovery is honest. A window that did not answer said nothing
  // against the run: every Session stopped under main's own check, the
  // history is flushed and the last saved layout stands, so the run ended
  // cleanly, and reading it as interrupted would also throw away what the
  // operator was holding.
  const committed = await io.step('checkpoint', intent, 'stopped');
  if (checkpointResult(io, 'stopped', committed) !== 'failed') {
    const clean = await io.step('markClean', intent);
    if (clean.kind === 'failed') {
      io.record('shutdown.mark-clean-failed', {
        message: messageOf(clean.error),
      });
    }
  }

  io.setPhase('finalizing', intent, counts);
  for (const step of io.closing()) {
    const closed = await step.close();
    if (closed.kind === 'failed') {
      io.record('shutdown.step-failed', {
        step: step.name,
        message: messageOf(closed.error),
      });
    } else if (closed.kind !== 'done') {
      io.record('shutdown.step-skipped', { step: step.name });
    }
  }

  io.allowFinalExit();
  const installed = await io.step('handOff', intent);
  const failure =
    installed.kind === 'timed-out'
      ? `Installing the update did not finish within ${seconds('installer')} seconds.`
      : installed.kind === 'failed'
        ? messageOf(installed.error) || 'No reason was reported.'
        : installed.kind === 'done'
          ? installed.value
          : null;
  if (failure !== null) {
    io.record('shutdown.install-failed', { reason: failure });
    const savedFailure = await io.step('recordInstallFailure', failure);
    if (savedFailure.kind !== 'done') {
      io.record('shutdown.install-record-failed', {
        outcome: savedFailure.kind,
        ...(savedFailure.kind === 'failed'
          ? { message: messageOf(savedFailure.error) }
          : {}),
      });
    }
    const relaunched = await io.step('relaunchAfterFailedInstall');
    if (relaunched.kind === 'failed') {
      io.record('shutdown.relaunch-failed', {
        message: messageOf(relaunched.error),
      });
    }
  }
  return { exited: true };
}

/**
 * Reads the checkpoint step's wait as one of the three ways a save ends,
 * and records the two that are not `saved`.
 */
function checkpointResult(
  io: ShutdownScript,
  stage: 'pre-stop' | 'stopped',
  outcome: WaitOutcome<CheckpointResult>
): CheckpointResult {
  if (outcome.kind === 'done' && outcome.value === 'saved') return 'saved';
  if (outcome.kind === 'failed') {
    io.record('shutdown.checkpoint-failed', {
      stage,
      message: messageOf(outcome.error),
    });
    return 'failed';
  }
  if (outcome.kind === 'done' && outcome.value === 'failed') {
    io.record('shutdown.checkpoint-failed', {
      stage,
      message: 'The window could not save.',
    });
    return 'failed';
  }
  io.record('shutdown.checkpoint-unanswered', { stage });
  return 'unanswered';
}

export function shutdownCopy(
  intent: ShutdownIntent,
  counts: LiveProcessCounts,
  appName = 'Exawatt'
): { title: string; detail: string } {
  const action =
    intent === 'quit'
      ? `Quit ${appName} and stop`
      : `Restart ${appName} and stop`;
  const subject =
    counts.agents > 0
      ? `${counts.agents} ${counts.agents === 1 ? 'agent' : 'agents'}`
      : `${counts.shells} ${counts.shells === 1 ? 'shell' : 'shells'}`;
  const shellSuffix =
    counts.agents > 0 && counts.shells > 0
      ? ` ${counts.shells} ${counts.shells === 1 ? 'shell will' : 'shells will'} also stop.`
      : '';
  const base =
    counts.agents > 0
      ? 'Tabs, purpose, read status, unanswered requests and terminal history will be saved. Agents reopen paused; you choose when to resume.'
      : 'Terminal history will be saved. Shells reopen as new processes in the same directories.';
  return {
    title: `${action} ${subject}?`,
    detail: `${base}${shellSuffix}`,
  };
}
