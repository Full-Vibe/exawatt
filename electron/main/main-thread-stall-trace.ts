import {
  boundDiagnosticRecorder,
  type DiagnosticBudget,
  type DiagnosticRecorder,
} from './diagnostics-log';

/**
 * Main-thread stall trace: standing instrumentation, not a diagnostic for any
 * one defect.
 *
 * A macOS beachball means one thing — a process is not servicing its run loop —
 * and when it is Electron's MAIN process the whole app freezes, every window
 * and every IPC reply. Exawatt has now had two such stalls found by hand, each
 * costing a full investigation because nothing recorded what the main thread
 * was doing while it was blocked. This exists so the NEXT one self-diagnoses
 * without anyone being present to attach a profiler. It never fixes a stall and
 * is deliberately not sized around any particular one.
 *
 * ## How it detects
 *
 * A `setInterval` at `sampleMs` is itself a probe: if the loop stops being
 * serviced, the callback runs late by exactly the amount the loop was blocked.
 * Lateness beyond `thresholdMs` is a stall.
 *
 * Except when the whole machine slept. Every clock Node exposes on macOS keeps
 * counting through system sleep, so a closed lid used to read as a
 * fifteen-minute main-thread stall, and a day of sleeps spent the run's record
 * budget, which then switched the trace off for real stalls (BUG-223). The
 * system's `suspend` and `resume` notifications bracket the sleep; lateness
 * that arrives between them is the machine's, not the loop's.
 *
 * ## How it knows what was running
 *
 * `handleTrusted` is already the single door every renderer→main IPC call goes
 * through, so one wrapper there names every unit of renderer-driven work. Two
 * views are kept, because a stall can end either way:
 *
 * - `inFlight` — work still open when the loop resumed (an async handler that
 *   blocked before settling).
 * - `during` — work that STARTED OR ENDED inside the blocked window. A handler
 *   that blocks synchronously and returns has already closed by the time the
 *   late timer fires, so `inFlight` alone would report nothing.
 *
 * An empty pair is itself a finding: the blocker was not renderer-driven IPC.
 *
 * ## The operator's constraint: "make sure it never runs away or causes issues"
 *
 * Treated as a hard design requirement, each bullet pinned by a test in
 * `main-thread-stall-trace.test.ts`:
 *
 * - **Bounded on disk.** Writes go through `createDiagnosticsLog`, which
 *   rotates a single generation at a byte cap. The caller passes
 *   `STALL_LOG_MAX_BYTES`, so the ceiling is two files of that size.
 * - **Rate limited, and never for good.** Records go through
 *   `boundDiagnosticRecorder` under `STALL_BUDGET`, which refills every
 *   minute, hour and day. A machine that stalls continuously writes its
 *   budget and one `main.stall.suppressed` line per stretch it dropped, with
 *   the count. The trace keeps sampling: a budget that lasted the whole run
 *   went dark on the 25th day of one (BUG-360).
 * - **Free when nothing is wrong.** The steady state is one timer callback per
 *   `sampleMs` doing a subtraction, plus a Map write/delete per IPC call. No
 *   allocation per sample, no I/O, no work proportional to fleet size.
 *   Measured on an M-series Mac, 2026-08-16: **46 ns per sample** — about
 *   92 ns of main-thread time per second at the 500 ms default — and **134 ns
 *   per IPC call** for the begin/end pair.
 * - **Never blocks the main thread.** Nothing is written unless a stall was
 *   already detected — the recorder cannot be the reason the app is slow,
 *   because it only writes after the app was already stopped.
 * - **A failing recorder is left alone, then tried again.** A throw from the
 *   recorder never leaves `sample`, and the trace records nothing for
 *   `RECORDER_FAILURE_PAUSE_MS` instead of retrying into the same failure.
 *   Later records carry how many stalls went unrecorded (`unrecorded`).
 *   Instrumentation that can break the app it watches is worse than none; so
 *   is instrumentation that one bad write switches off for the run.
 * - **Local only.** One JSONL file beside the logs OS1.6 already writes. No
 *   network, no upload, no background service.
 */

/** Byte cap for `main.jsonl`; rotation keeps one prior generation. */
export const STALL_LOG_MAX_BYTES = 262_144;

/**
 * From the operator's own log (2026-10-22 to 2026-12-09): stalls arrive in
 * clusters, at most 9 inside one hour and 10 on the worst day, on about one
 * day in five, and a record is 485 bytes on average and 1,040 at most. The
 * hour allows three such clusters and the day twelve. A machine that stalls
 * all day writes at most 120 records, about 125 KB at the largest size: a
 * quarter of what rotation keeps, so it cannot push the rest of the log out.
 */
export const STALL_BUDGET: DiagnosticBudget = {
  perMinute: 6,
  perHour: 30,
  perDay: 120,
};

/** How long the trace records nothing after its recorder threw. */
export const RECORDER_FAILURE_PAUSE_MS = 10 * 60_000;

export interface StallTraceOptions {
  record: DiagnosticRecorder;
  /** Heartbeat period. */
  sampleMs?: number;
  /** Lateness that counts as a stall. */
  thresholdMs?: number;
  budget?: DiagnosticBudget;
  /** Completed-activity ring size. */
  historySize?: number;
  /** Activities reported per record, before the log's own array cap. */
  maxReportedActivities?: number;
  now?: () => number;
  /** The budget's summary timer; injected so a test owns it. */
  schedule?: (run: () => void, ms: number) => () => void;
}

interface OpenActivity {
  label: string;
  startedAt: number;
}

interface ClosedActivity {
  label: string;
  startedAt: number;
  endedAt: number;
}

const DEFAULTS = {
  sampleMs: 500,
  thresholdMs: 1_000,
  historySize: 64,
  maxReportedActivities: 12,
};

export class MainThreadStallTrace {
  private readonly opts: Required<
    Omit<StallTraceOptions, 'record' | 'now' | 'budget' | 'schedule'>
  > & {
    record: DiagnosticRecorder;
    now: () => number;
  };

  /** The recorder threw: nothing is recorded before this time. */
  private pausedUntil = 0;
  /** Stalls this run that the recorder refused; every later record says. */
  private unrecorded = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastTickAt = 0;
  private startedAt = 0;

  private nextToken = 1;
  private readonly open = new Map<number, OpenActivity>();

  /** Fixed-size ring; never grows, never allocates after construction. */
  private readonly history: Array<ClosedActivity | null>;
  private historyAt = 0;

  /** Between the system's `suspend` and `resume`, including dark wakes. */
  private asleep = false;

  constructor(options: StallTraceOptions) {
    const now = options.now ?? Date.now;
    this.opts = {
      record: boundDiagnosticRecorder(options.record, {
        ...(options.budget ?? STALL_BUDGET),
        label: 'main.stall',
        now,
        ...(options.schedule ? { schedule: options.schedule } : {}),
      }),
      now,
      sampleMs: options.sampleMs ?? DEFAULTS.sampleMs,
      thresholdMs: options.thresholdMs ?? DEFAULTS.thresholdMs,
      historySize: options.historySize ?? DEFAULTS.historySize,
      maxReportedActivities:
        options.maxReportedActivities ?? DEFAULTS.maxReportedActivities,
    };
    this.history = new Array<ClosedActivity | null>(
      Math.max(1, this.opts.historySize)
    ).fill(null);
  }

  /** Whether a recorder that threw has the trace waiting to try again. */
  get isPaused(): boolean {
    return this.opts.now() < this.pausedUntil;
  }

  start(): void {
    if (this.timer) return;
    const now = this.opts.now();
    this.startedAt = now;
    this.lastTickAt = now;
    this.timer = setInterval(() => this.sample(), this.opts.sampleMs);
    // The trace must never be the reason the process stays alive.
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /** The system is going to sleep: nothing late from here is a stall. */
  suspend(): void {
    this.asleep = true;
  }

  /** The system woke: measure from now, not from before the sleep. */
  resume(): void {
    this.asleep = false;
    this.lastTickAt = this.opts.now();
  }

  /** Open an activity. Returns a token to pass to `end`. */
  begin(label: string): number {
    const token = this.nextToken++;
    this.open.set(token, { label, startedAt: this.opts.now() });
    return token;
  }

  end(token: number): void {
    if (token === 0) return;
    const entry = this.open.get(token);
    if (!entry) return;
    this.open.delete(token);
    this.history[this.historyAt] = {
      label: entry.label,
      startedAt: entry.startedAt,
      endedAt: this.opts.now(),
    };
    this.historyAt = (this.historyAt + 1) % this.history.length;
  }

  /** Run one heartbeat. Exposed so tests drive time instead of waiting on it. */
  sample(): void {
    const now = this.opts.now();
    const expected = this.lastTickAt + this.opts.sampleMs;
    const stallMs = now - expected;
    const windowStart = this.lastTickAt;
    this.lastTickAt = now;
    if (stallMs < this.opts.thresholdMs || this.asleep) return;
    if (now < this.pausedUntil) {
      this.unrecorded += 1;
      return;
    }
    try {
      this.recordStall(stallMs, windowStart, now);
    } catch {
      this.unrecorded += 1;
      this.pausedUntil = now + RECORDER_FAILURE_PAUSE_MS;
    }
  }

  private recordStall(stallMs: number, windowStart: number, now: number): void {
    const cap = this.opts.maxReportedActivities;
    const inFlight = Array.from(this.open.values())
      .sort((a, b) => a.startedAt - b.startedAt)
      .slice(0, cap)
      .map(entry => ({
        label: entry.label,
        openMs: Math.round(now - entry.startedAt),
      }));
    const during: Array<{ label: string; ms: number }> = [];
    for (const entry of this.history) {
      if (!entry) continue;
      if (entry.endedAt < windowStart) continue;
      during.push({
        label: entry.label,
        ms: Math.round(entry.endedAt - entry.startedAt),
      });
    }
    during.sort((a, b) => b.ms - a.ms);

    this.opts.record('main.stall', {
      stallMs: Math.round(stallMs),
      thresholdMs: this.opts.thresholdMs,
      uptimeMs: Math.round(now - this.startedAt),
      inFlight,
      during: during.slice(0, cap),
      openCount: this.open.size,
      rssMb: readRssMb(),
      ...(this.unrecorded > 0 ? { unrecorded: this.unrecorded } : {}),
    });
  }
}

function readRssMb(): number | null {
  try {
    // `memoryUsage.rss()` is the cheap variant: one syscall, no object with
    // heap statistics behind it.
    return Math.round(process.memoryUsage.rss() / (1024 * 1024));
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Process-wide instance. `handleTrusted` needs to reach the trace      */
/* without every IPC module taking a dependency on main.ts's wiring.    */
/* ------------------------------------------------------------------ */

let active: MainThreadStallTrace | null = null;

export function installMainThreadStallTrace(
  trace: MainThreadStallTrace
): MainThreadStallTrace {
  active?.stop();
  active = trace;
  trace.start();
  return trace;
}

export function uninstallMainThreadStallTrace(): void {
  active?.stop();
  active = null;
}

/** Zero when no trace is installed, which is the normal state in tests. */
export function beginMainThreadActivity(label: string): number {
  return active ? active.begin(label) : 0;
}

export function endMainThreadActivity(token: number): void {
  if (token !== 0) active?.end(token);
}
