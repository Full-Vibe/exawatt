import type { ProductUpdateCheckOutcome } from '@exawatt/core/desktop-bridge';
import type { DiagnosticRecorder } from './diagnostics-log';

/**
 * When the app asks its update feed whether a newer version exists
 * (BUG-365). `updater.ts` owns the one instance.
 *
 * The app used to ask once, five seconds after launch, and never again: a
 * process that ran for 25 days was never offered a release, and a check that
 * failed at launch left its error on screen for the run. A check now recurs
 * for as long as the app runs.
 *
 * The policy, and why:
 *
 * - **Every four hours.** Releases are occasional (a few a week at most) and
 *   the feed is GitHub's release feed, a static file read per check. Six
 *   reads a day per running app cost nothing, and a running app sees a
 *   release within four hours of it being published.
 * - **By the wall clock, re-read on wake.** A timer does not advance while
 *   the Mac sleeps, so a laptop awake two hours a day would take two days to
 *   count four hours. Every wake signal re-reads the clock, and no single
 *   timer runs longer than `tickMs`, so a missed wake signal costs at most
 *   that much awake time. A check that came due during sleep runs on wake.
 * - **Backoff after a failure.** Five minutes, fifteen, an hour, then the
 *   normal interval: a laptop that woke before its network did recovers in
 *   minutes, and a feed that stays down is not asked more often than a
 *   healthy one.
 * - **Its own deadline.** electron-updater's request timeout listens for a
 *   Node `socket` event that Electron's network requests never emit, and it
 *   clears its single-flight check only when the request settles, so one
 *   stalled request used to end checking for the run. A check that has not
 *   answered by `deadlineMs` is `timed-out`: it is recorded, its requests
 *   are ended (`abort`), and the next check is scheduled like any failure.
 * - **Never during a shutdown.** A restart that is staging or installing an
 *   update must not have the download replaced underneath it.
 *
 * An automatic check that fails is quiet: it is recorded and retried, and
 * the owner decides what the operator sees (`finished`). A check that did
 * not answer is its own outcome and is never reported as "up to date".
 */

export type UpdateCheckTrigger =
  | 'startup'
  | 'interval'
  | 'wake'
  | 'retry'
  | 'renderer'
  | 'menu';

export const UPDATE_CHECK_POLICY = {
  firstCheckMs: 5_000,
  intervalMs: 4 * 60 * 60_000,
  retryMs: [5 * 60_000, 15 * 60_000, 60 * 60_000],
  deadlineMs: 60_000,
  tickMs: 30 * 60_000,
  /** How soon to look again after a check was put off. */
  deferMs: 5 * 60_000,
} as const;

/**
 * What Check for Updates says before checking has started: the app is still
 * starting, or its startup failed. Never the "no update channel" sentence,
 * which is a claim about the build.
 */
export const UPDATES_NOT_STARTED_DIALOG = {
  type: 'info',
  message: 'Updates can be checked once startup finishes.',
  detail: 'If startup failed, choose View > Retry Startup.',
  buttons: ['OK'],
} as const;

/** One finished check, as its owner hears it. */
export interface UpdateCheckFinished {
  trigger: UpdateCheckTrigger;
  outcome: ProductUpdateCheckOutcome;
  at: number;
  /** The failure's own words; null for an answer or a timeout. */
  error: string | null;
  /** How long checks have been failing without one answer between them. */
  failingForMs: number;
}

/** What a request for a check now came to. */
export type UpdateCheckRun =
  | { ran: true; outcome: ProductUpdateCheckOutcome }
  | { ran: false; because: 'shutting-down' | 'downloading' };

interface SchedulerTimers {
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: SchedulerTimers = {
  set: (run, ms) => {
    const timer = setTimeout(run, ms);
    timer.unref?.();
    return timer;
  },
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface UpdateCheckSchedulerDependencies {
  /** Asks the feed once. Resolves whether a newer version was found;
   *  rejects with the failure. May never settle: the deadline covers it. */
  check: (trigger: UpdateCheckTrigger) => Promise<boolean>;
  /** Ends the requests of a check that did not answer in time. */
  abort: () => void | Promise<void>;
  finished: (result: UpdateCheckFinished) => void;
  /** True once a shutdown is past its confirmation. */
  isShuttingDown: () => boolean;
  /** True while an update is downloading: asking again would only join it. */
  isDownloading: () => boolean;
  record: DiagnosticRecorder;
  now?: () => number;
  timers?: SchedulerTimers;
  policy?: typeof UPDATE_CHECK_POLICY;
}

export interface UpdateCheckScheduler {
  /** Begins checking: the first check after `firstDelayMs`, then on the
   *  policy's interval. A second call changes nothing. */
  start(firstDelayMs: number): void;
  /** A check the operator asked for, now. Joins one already in flight. */
  request(trigger: 'renderer' | 'menu'): Promise<UpdateCheckRun>;
  /** The host woke, or may have: re-read the clock. */
  wake(): void;
  stop(): void;
}

const messageOf = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 300);

export function createUpdateCheckScheduler(
  deps: UpdateCheckSchedulerDependencies
): UpdateCheckScheduler {
  const now = deps.now ?? Date.now;
  const timers = deps.timers ?? realTimers;
  const policy = deps.policy ?? UPDATE_CHECK_POLICY;

  let running = false;
  /** Wall-clock time of the next automatic check. */
  let dueAt = 0;
  let nextTrigger: UpdateCheckTrigger = 'startup';
  let timer: unknown = null;
  let inFlight: Promise<ProductUpdateCheckOutcome> | null = null;
  let consecutiveFailures = 0;
  let failingSince: number | null = null;

  function arm(): void {
    if (timer !== null) timers.clear(timer);
    timer = null;
    if (!running) return;
    const wait = Math.max(0, dueAt - now());
    timer = timers.set(onTimer, Math.min(wait, policy.tickMs));
  }

  function defer(trigger: UpdateCheckTrigger, reason: string): void {
    deps.record('updater.check-deferred', { trigger, reason });
    dueAt = now() + policy.deferMs;
    arm();
  }

  function onTimer(): void {
    timer = null;
    if (!running) return;
    if (now() < dueAt) {
      arm();
      return;
    }
    automatic(nextTrigger);
  }

  function automatic(trigger: UpdateCheckTrigger): void {
    if (inFlight) return;
    if (deps.isShuttingDown()) return defer(trigger, 'shutting-down');
    if (deps.isDownloading()) return defer(trigger, 'downloading');
    void run(trigger);
  }

  function run(
    trigger: UpdateCheckTrigger
  ): Promise<ProductUpdateCheckOutcome> {
    inFlight ??= attempt(trigger).finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  async function attempt(
    trigger: UpdateCheckTrigger
  ): Promise<ProductUpdateCheckOutcome> {
    deps.record('updater.check-requested', { trigger });
    const startedAt = now();
    let deadline: unknown = null;
    const asked = (async () => deps.check(trigger))().then(
      found => ({
        outcome: found ? ('update-found' as const) : ('up-to-date' as const),
        error: null,
      }),
      (error: unknown) => ({
        outcome: 'failed' as const,
        error: messageOf(error),
      })
    );
    const answer = await Promise.race([
      asked,
      new Promise<{ outcome: 'timed-out'; error: null }>(resolve => {
        deadline = timers.set(
          () => resolve({ outcome: 'timed-out', error: null }),
          policy.deadlineMs
        );
      }),
    ]);
    if (deadline !== null) timers.clear(deadline);

    if (answer.outcome === 'timed-out') {
      deps.record('updater.check-timed-out', {
        trigger,
        waitedMs: policy.deadlineMs,
      });
      // The stalled request is ended so the next check is a new one. Its
      // eventual answer is on the record, and changes nothing here.
      void Promise.resolve()
        .then(() => deps.abort())
        .catch(error =>
          deps.record('updater.check-abort-failed', {
            message: messageOf(error),
          })
        );
      void asked.then(late => {
        deps.record('updater.check-settled-late', {
          trigger,
          outcome: late.outcome,
          afterMs: now() - startedAt,
        });
      });
    }

    const at = now();
    const failed =
      answer.outcome === 'failed' || answer.outcome === 'timed-out';
    let nextCheckInMs: number;
    if (failed) {
      failingSince ??= at;
      nextCheckInMs = policy.retryMs[consecutiveFailures] ?? policy.intervalMs;
      consecutiveFailures += 1;
      nextTrigger = 'retry';
    } else {
      failingSince = null;
      consecutiveFailures = 0;
      nextCheckInMs = policy.intervalMs;
      nextTrigger = 'interval';
    }
    dueAt = at + nextCheckInMs;
    deps.record('updater.check-finished', {
      trigger,
      outcome: answer.outcome,
      tookMs: at - startedAt,
      nextCheckInMs,
      consecutiveFailures,
      ...(answer.error ? { message: answer.error } : {}),
    });
    deps.finished({
      trigger,
      outcome: answer.outcome,
      at,
      error: answer.error,
      failingForMs: failingSince === null ? 0 : at - failingSince,
    });
    arm();
    return answer.outcome;
  }

  return {
    start(firstDelayMs) {
      if (running) return;
      running = true;
      dueAt = now() + firstDelayMs;
      arm();
    },
    async request(trigger) {
      if (!inFlight) {
        if (deps.isShuttingDown()) {
          deps.record('updater.check-deferred', {
            trigger,
            reason: 'shutting-down',
          });
          return { ran: false, because: 'shutting-down' };
        }
        if (deps.isDownloading()) {
          return { ran: false, because: 'downloading' };
        }
      }
      return { ran: true, outcome: await run(trigger) };
    },
    wake() {
      if (!running) return;
      if (now() >= dueAt) {
        if (nextTrigger === 'interval') nextTrigger = 'wake';
        if (timer !== null) timers.clear(timer);
        timer = null;
        automatic(nextTrigger);
        return;
      }
      arm();
    },
    stop() {
      running = false;
      if (timer !== null) timers.clear(timer);
      timer = null;
    },
  };
}
