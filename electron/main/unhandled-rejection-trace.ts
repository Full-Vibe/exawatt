import {
  boundDiagnosticRecorder,
  type DiagnosticBudget,
  type DiagnosticRecorder,
} from './diagnostics-log';
import { RECORDER_FAILURE_PAUSE_MS } from './main-thread-stall-trace';

/**
 * Unhandled-rejection trace for the main process: standing instrumentation,
 * not a diagnostic for any one defect (BUG-146, the main-process half of
 * BUG-129).
 *
 * A `void`ed async handler that throws, a rejected `invoke` nobody awaited, a
 * frame from a Gateway that does not match the protocol: each ends as an
 * unhandled promise rejection in main, and until now that was the end of it.
 * Node prints a warning to a stdout the packaged app does not keep, no line
 * reaches `logs/main.jsonl`, and the team rule to read that log first on any
 * "I saw an error" report finds nothing. This exists so the NEXT one leaves
 * evidence. It never recovers from a rejection and never changes what the
 * rejected code does.
 *
 * It follows `main-thread-stall-trace.ts` on the operator's constraint that
 * instrumentation must "never run away or cause issues", each bullet pinned by
 * a test in `unhandled-rejection-trace.test.ts`:
 *
 * - **Bounded on disk.** Writes go through the recorder the caller passes,
 *   which is `createDiagnosticsLog` with its byte cap and single-generation
 *   rotation. Fields are clipped and redacted there before they land.
 * - **Rate limited, and never for good.** Records go through
 *   `boundDiagnosticRecorder` under `UNHANDLED_REJECTION_BUDGET`, which
 *   refills every minute, hour and day (BUG-360: the budget used to last the
 *   run, and a run lasts weeks). A loop that rejects with the same reason is
 *   counted, not rewritten, so it cannot spend the budget a different
 *   rejection needs. What is held back is summed in one
 *   `main.unhandled-rejection.suppressed` line per stretch.
 * - **A failing recorder is left alone, then tried again.** A throw from the
 *   recorder never leaves `handle`, and the trace records
 *   nothing for `RECORDER_FAILURE_PAUSE_MS` instead of retrying into the same
 *   failure. A diagnostics path that can itself throw inside
 *   `process.on('unhandledRejection')` is worse than no diagnostics; so is
 *   one that a single bad write switches off for the run. A broken development
 *   console cannot pause a healthy recorder.
 * - **Free when nothing is wrong.** Nothing runs until a rejection has already
 *   escaped, so the trace cannot be the reason main is slow.
 * - **Local only.** One JSONL file beside the logs D28 already writes.
 *
 * Registering a listener changes one thing about Node: with a listener
 * present it no longer prints its own warning for the rejection. The console
 * line below keeps a development terminal as informative as before.
 */

interface UnhandledRejectionTraceOptions {
  record: DiagnosticRecorder;
  budget?: DiagnosticBudget;
  now?: () => number;
  /** The budget's summary timer; injected so a test owns it. */
  schedule?: (run: () => void, ms: number) => () => void;
  /** Injected in tests; the real one prints the warning Node used to. */
  warn?: (message: string) => void;
}

/**
 * A healthy run has none of these, so the numbers only shape a bad one: the
 * same burst, hour and fixed 24-hour window the stall trace allows.
 */
const UNHANDLED_REJECTION_BUDGET: DiagnosticBudget = {
  perMinute: 6,
  perHour: 30,
  perDay: 120,
};

/** Enough of a stack to place the rejection; the recorder clips further. */
const MAX_STACK_LINES = 12;

/**
 * The fields a record carries. Always the same shape, so a reader of the log
 * can grep one event name and get one schema.
 */
function describeReason(reason: unknown): {
  name: string | null;
  message: string | null;
  stack: string | null;
} {
  if (reason instanceof Error) {
    return {
      name: reason.name || null,
      message: reason.message || null,
      stack:
        typeof reason.stack === 'string'
          ? reason.stack.split('\n').slice(0, MAX_STACK_LINES).join('\n')
          : null,
    };
  }
  if (reason === null || reason === undefined) {
    return { name: null, message: null, stack: null };
  }
  let message: string;
  try {
    message = typeof reason === 'string' ? reason : JSON.stringify(reason);
  } catch {
    message = String(reason);
  }
  return { name: typeof reason, message, stack: null };
}

export class UnhandledRejectionTrace {
  private readonly record: DiagnosticRecorder;
  private readonly now: () => number;
  private readonly warn: (message: string) => void;

  /** The recorder threw. */
  private pausedUntil = 0;

  constructor(options: UnhandledRejectionTraceOptions) {
    this.now = options.now ?? Date.now;
    this.record = boundDiagnosticRecorder(options.record, {
      ...(options.budget ?? UNHANDLED_REJECTION_BUDGET),
      countRepeats: true,
      label: 'main.unhandled-rejection',
      now: this.now,
      ...(options.schedule ? { schedule: options.schedule } : {}),
    });
    this.warn =
      options.warn ??
      ((message: string) => {
        if (process.env.NODE_ENV === 'development')
          process.emitWarning(message);
      });
  }

  /** Whether a throw has the trace waiting to try again. */
  get isPaused(): boolean {
    return this.now() < this.pausedUntil;
  }

  /**
   * One escaped rejection. Total: it never throws, whatever `reason` is and
   * whatever the recorder does.
   */
  handle(reason: unknown): void {
    const at = this.now();
    if (at < this.pausedUntil) return;
    let described: ReturnType<typeof describeReason>;
    try {
      described = describeReason(reason);
    } catch {
      // A rejected object can even have a throwing message getter.
      described = { name: 'unreadable', message: null, stack: null };
    }
    try {
      this.record('main.unhandled-rejection', described);
    } catch {
      // Instrumentation that can break the process it watches is worse than
      // none. Stand back, then try again: never off for the run.
      this.pausedUntil = at + RECORDER_FAILURE_PAUSE_MS;
    }
    try {
      this.warn(
        `[main] unhandled promise rejection: ${described.message ?? 'no message'}`
      );
    } catch {
      // A development warning is independent of persistent evidence.
    }
  }
}

let installed: {
  target: NodeJS.Process;
  listener: (reason: unknown) => void;
} | null = null;

/**
 * Attach one trace to the process. Idempotent per process: a second install
 * replaces the first, so a test can never leave two listeners behind.
 */
export function installUnhandledRejectionTrace(
  trace: UnhandledRejectionTrace,
  target: NodeJS.Process = process
): void {
  uninstallUnhandledRejectionTrace();
  const listener = (reason: unknown): void => {
    trace.handle(reason);
  };
  target.on('unhandledRejection', listener);
  installed = { target, listener };
}

export function uninstallUnhandledRejectionTrace(): void {
  if (!installed) return;
  installed.target.off('unhandledRejection', installed.listener);
  installed = null;
}
