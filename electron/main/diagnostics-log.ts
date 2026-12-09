import fs from 'fs';
import path from 'path';
import {
  redactDiagnosticText,
  redactDiagnosticValue,
} from './diagnostics-redaction';

/**
 * Persistent JSONL diagnostics (D28): one append-only line per event with
 * single-generation rotation. A subsystem that fails silently in the
 * packaged app (whose stdout goes nowhere) must leave evidence that a
 * dogfood report can read back as a file, not reconstruct by archaeology.
 *
 * Sibling of auth-diagnostics.ts. Both now share one redaction pass
 * (`diagnostics-redaction.ts`, ENG-025 F5.1); this module used to only clip
 * long strings, which was safe while nothing read these files off the
 * machine and stopped being safe when F5 started attaching their tails to
 * bug reports.
 *
 * ## Recording a failure from another module
 *
 * Take a `DiagnosticRecorder` as a dependency and call it:
 * `record('thing.failed', { reason })`. The composition root hands in main's
 * (`openMainDiagnostics`, `logs/main.jsonl`). Everything a module needs is
 * exported from here:
 *
 * - `DiagnosticRecorder`, `DiagnosticFields`: the types to depend on.
 * - `noopDiagnosticRecorder`: the default for a dependency that has no log
 *   yet. Named so a reader can find every caller that records nowhere.
 * - `recordingDiagnostics()` in `diagnostics-log.test-support.ts`: the test
 *   double. It can do exactly what a recorder does: take lines.
 * - `boundDiagnosticRecorder` and its per-family and per-event forms: for a
 *   source that can repeat (a retry ladder, a page raising the same error
 *   many times a second), so it cannot push every other source's lines out
 *   of the file.
 *
 * A recorder never throws and never returns anything, so recording is safe
 * on a failure path. Fields carry identities, kinds, counts and reasons:
 * never a secret, file contents or the operator's text. Strings are redacted
 * and cut at 400 characters on write, arrays at 16 items.
 */
export type DiagnosticFields = Record<string, unknown>;
export type DiagnosticRecorder = (
  event: string,
  fields?: DiagnosticFields
) => void;

/** Records nowhere: the default for a dependency that was handed no log. */
export const noopDiagnosticRecorder: DiagnosticRecorder = () => {};

const DEFAULT_MAX_BYTES = 1_000_000;
const MAX_TEXT_LENGTH = 400;

function clip(value: unknown): unknown {
  return redactDiagnosticValue(value, 0, MAX_TEXT_LENGTH);
}

type Schedule = (run: () => void, ms: number) => () => void;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function scheduleUnref(run: () => void, ms: number): () => void {
  const timer = setTimeout(run, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/**
 * How many records one source may write. Every window refills, so no budget
 * lasts the life of the process: a run of 25 days records its last failure
 * as readily as its first (BUG-360).
 *
 * `perMinute` bounds a burst. `perHour` and `perDay` bound how much of the
 * file one source can take while it loops, which is what protects the other
 * sources' lines from rotating out. Choose them from the source's real rate:
 * several times its worst healthy hour and day, and far below what would
 * turn the file over. A log whose rotation alone is the bound passes
 * `Number.POSITIVE_INFINITY` and says so.
 */
export interface DiagnosticBudget {
  perMinute: number;
  perHour: number;
  perDay: number;
}

interface BoundDiagnosticRecorderOptions extends DiagnosticBudget {
  /**
   * Count a record identical to the line written before it (same event, same
   * fields) instead of writing it again or charging the budget. For failure
   * records, where a loop repeats one line; not for timelines, where each
   * line's own timestamp is the evidence.
   */
  countRepeats?: boolean;
  /** Names the summary lines; the first held event's name otherwise. */
  label?: string;
  now?: () => number;
  /** Runs `run` once `ms` have passed (default: an unref'd timer). */
  schedule?: Schedule;
}

interface BudgetWindow {
  name: 'minute' | 'hour' | 'day';
  ms: number;
  limit: number;
  startedAt: number;
  count: number;
}

/** Consecutive records that were counted instead of written. */
interface HeldStretch {
  label: string;
  since: number;
  /** When its summary is due if no written record ends it first. */
  flushAt: number;
  /** When records like these are written again. */
  until: number;
  window: BudgetWindow | null;
  suppressed: number;
  repeats: number;
  events: Map<string, number>;
}

/** Event names one summary line spells out; the rest are counted as `other`. */
const MAX_SUMMARY_EVENTS = 8;

function identityOf(event: string, fields: DiagnosticFields): string | null {
  try {
    return `${event}\n${JSON.stringify(fields)}`;
  } catch {
    // Not comparable, so never a repeat.
    return null;
  }
}

/**
 * Bound a recorder with a budget that refills. Standing instrumentation must
 * never be able to turn a misbehaving fleet into a log that holds nothing
 * else, and must never go dark either.
 *
 * A record is written while every window has room. Otherwise it is held:
 * counted, not written. A stretch of held records leaves one
 * `<label>.suppressed` line when it ends (the next record is written, or the
 * spent window refills), saying what was held (`events`), how many
 * (`suppressed` over budget, `repeats` identical to the line before), over
 * how long (`overMs`) and which window was spent (`window`, `limit`). A
 * reader of a rotated log therefore still learns that records are missing.
 *
 * A stretch that will last longer than a minute (a spent hour or day, or a
 * repeating line) writes its count so far after one minute, with
 * `reopensInMs`, and the rest when it ends. Without that first line, an app
 * force-quit in the middle of an error storm would leave a log that reads as
 * if the storm had stopped by itself.
 *
 * With `countRepeats`, a repeating line is written in full again once an
 * hour, so the rotated log always holds one copy of what is repeating.
 */
export function boundDiagnosticRecorder(
  record: DiagnosticRecorder,
  options: BoundDiagnosticRecorderOptions
): DiagnosticRecorder {
  const {
    now = Date.now,
    schedule = scheduleUnref,
    label,
    countRepeats = false,
  } = options;
  const window = (
    name: BudgetWindow['name'],
    ms: number,
    limit: number
  ): BudgetWindow => ({
    name,
    ms,
    limit,
    startedAt: Number.NEGATIVE_INFINITY,
    count: 0,
  });
  const windows = [
    window('minute', MINUTE_MS, options.perMinute),
    window('hour', HOUR_MS, options.perHour),
    window('day', DAY_MS, options.perDay),
  ];
  let lastKey: string | null = null;
  let lastKeyAt = 0;
  let held: HeldStretch | null = null;
  /** The latest reopening a first-minute summary has already announced. */
  let noticedUntil = 0;
  let cancelFlush: (() => void) | null = null;

  /** The spent window that refills last, if any is spent. */
  function spentWindow(): BudgetWindow | null {
    let spent: BudgetWindow | null = null;
    for (const candidate of windows) {
      if (candidate.count < candidate.limit) continue;
      if (
        !spent ||
        candidate.startedAt + candidate.ms > spent.startedAt + spent.ms
      ) {
        spent = candidate;
      }
    }
    return spent;
  }

  function flush(at: number, ended: boolean): void {
    cancelFlush?.();
    cancelFlush = null;
    const stretch = held;
    held = null;
    if (!stretch) return;
    record(`${stretch.label}.suppressed`, {
      suppressed: stretch.suppressed,
      ...(countRepeats ? { repeats: stretch.repeats } : {}),
      overMs: at - stretch.since,
      ...(stretch.window
        ? { window: stretch.window.name, limit: stretch.window.limit }
        : {}),
      ...(!ended && stretch.until > at
        ? { reopensInMs: stretch.until - at }
        : {}),
      events: Object.fromEntries(stretch.events),
    });
  }

  function hold(
    at: number,
    event: string,
    reason: 'suppressed' | 'repeats',
    until: number,
    spent: BudgetWindow | null
  ): void {
    if (!held) {
      // The first summary of a long stretch comes after a minute; the same
      // closed period is not announced a second time.
      const flushAt =
        until > noticedUntil ? Math.min(until, at + MINUTE_MS) : until;
      noticedUntil = Math.max(noticedUntil, until);
      held = {
        label: label ?? event,
        since: at,
        flushAt,
        until,
        window: spent,
        suppressed: 0,
        repeats: 0,
        events: new Map(),
      };
      cancelFlush = schedule(() => {
        try {
          flush(Math.max(now(), flushAt), false);
        } catch {
          // A timer has no caller to tell: the next record meets the same
          // recorder and its caller hears of it.
        }
      }, flushAt - at);
    }
    held[reason] += 1;
    if (until > held.until) held.until = until;
    // The summary names the widest window the stretch found spent.
    if (spent && (!held.window || spent.ms > held.window.ms)) {
      held.window = spent;
    }
    const name =
      held.events.has(event) || held.events.size < MAX_SUMMARY_EVENTS
        ? event
        : 'other';
    held.events.set(name, (held.events.get(name) ?? 0) + 1);
  }

  return (event, fields = {}) => {
    const at = now();
    // The timer is unref'd and a sleeping machine runs it late: a summary
    // that is due is written before anything newer.
    if (held && at >= held.flushAt) flush(at, false);
    for (const candidate of windows) {
      if (at - candidate.startedAt >= candidate.ms) {
        candidate.startedAt = at;
        candidate.count = 0;
      }
    }
    const key = countRepeats ? identityOf(event, fields) : null;
    if (key !== null && key === lastKey && at - lastKeyAt < HOUR_MS) {
      hold(at, event, 'repeats', lastKeyAt + HOUR_MS, null);
      return;
    }
    const spent = spentWindow();
    if (spent) {
      hold(at, event, 'suppressed', spent.startedAt + spent.ms, spent);
      return;
    }
    // This record ends the stretch: its summary goes first, in order.
    flush(at, true);
    for (const candidate of windows) candidate.count += 1;
    lastKey = key;
    lastKeyAt = at;
    record(event, fields);
  };
}

function boundDiagnosticRecorderPer(
  record: DiagnosticRecorder,
  bounds: Omit<BoundDiagnosticRecorderOptions, 'label'>,
  keyOf: (event: string) => string
): DiagnosticRecorder {
  const byKey = new Map<string, DiagnosticRecorder>();
  return (event, fields) => {
    const key = keyOf(event);
    let bound = byKey.get(key);
    if (!bound) {
      bound = boundDiagnosticRecorder(record, { ...bounds, label: key });
      byKey.set(key, bound);
    }
    bound(event, fields);
  };
}

/**
 * One `boundDiagnosticRecorder` per event family (`renderer.gone` and
 * `renderer.recovery-choice` are the family `renderer`), so a family in a
 * crash loop spends its own budget and never silences the others.
 */
export function boundDiagnosticRecorderPerFamily(
  record: DiagnosticRecorder,
  bounds: Omit<BoundDiagnosticRecorderOptions, 'label'>
): DiagnosticRecorder {
  return boundDiagnosticRecorderPer(
    record,
    bounds,
    event => event.split('.', 1)[0]
  );
}

/**
 * One `boundDiagnosticRecorder` per event name, for a door that carries
 * several kinds of record: a noisy kind spends its own budget.
 */
export function boundDiagnosticRecorderPerEvent(
  record: DiagnosticRecorder,
  bounds: Omit<BoundDiagnosticRecorderOptions, 'label'>
): DiagnosticRecorder {
  return boundDiagnosticRecorderPer(record, bounds, event => event);
}

/**
 * Whether a log is reaching its file. A bug report is the only thing that
 * leaves the machine, so when a log cannot be written the report builder
 * reads this instead of finding no file and calling that "nothing happened".
 */
export interface DiagnosticsLogHealth {
  logPath: string;
  /** ISO time the current run of failed writes began; null while writing. */
  failingSince: string | null;
  /** The failure's code (`EACCES`, `ENOSPC`, `ENOTDIR`), never a message. */
  error: string | null;
  /** Redacted JSONL lines recorded but not yet on disk, oldest first. */
  unwritten: string[];
  /** Lines dropped from `unwritten` because the tail was full. */
  lost: number;
}

/** Lines kept in memory while a log cannot be written. */
const UNWRITTEN_TAIL_LINES = 100;
/** How long a log that failed is left alone before the next attempt. */
const WRITE_RETRY_MS = 30_000;

const openLogs = new Map<string, () => DiagnosticsLogHealth>();

/** The health of a log this process opened, or null for a path it did not. */
export function diagnosticsLogHealth(
  logPath: string
): DiagnosticsLogHealth | null {
  return openLogs.get(path.resolve(logPath))?.() ?? null;
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string') return code;
  return error instanceof Error ? error.name : 'unknown';
}

/**
 * Open a JSONL log. Opening never throws and the recorder never throws: a
 * log that cannot be written must not keep the app from booting, and must
 * not be silent about it either (BUG-360).
 *
 * While the file cannot be written (a blocked or deleted directory, a full
 * disk), the newest `UNWRITTEN_TAIL_LINES` lines are kept in memory, already
 * redacted, and the write is tried again every `WRITE_RETRY_MS`. When it
 * works, one `diagnostics.log-recovered` line says how long the log was
 * unwritable and how many lines follow or were lost, then the kept lines are
 * written with their own timestamps. Until then `diagnosticsLogHealth` is
 * where a bug report learns of it.
 *
 * Rotation is what bounds the disk: the file is renamed to `.1` before a
 * line would take it past `maxBytes`, so a log is at most two generations of
 * `maxBytes` whatever its sources do.
 */
export function createDiagnosticsLog(
  logPath: string,
  maxBytes = DEFAULT_MAX_BYTES,
  {
    now = Date.now,
    schedule = scheduleUnref,
  }: { now?: () => number; schedule?: Schedule } = {}
): DiagnosticRecorder {
  const directory = path.dirname(logPath);
  let directoryReady = false;
  let failure: {
    since: number;
    error: string;
    retryAt: number;
    announced: boolean;
  } | null = null;
  const unwritten: string[] = [];
  let lost = 0;
  let cancelRetry: (() => void) | null = null;

  function append(line: string): void {
    if (!directoryReady) {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      directoryReady = true;
    }
    const size = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
    if (size > 0 && size + Buffer.byteLength(line) > maxBytes) {
      fs.renameSync(logPath, `${logPath}.1`);
    }
    fs.appendFileSync(logPath, line, { encoding: 'utf8', mode: 0o600 });
  }

  function lineOf(at: number, event: string, fields: DiagnosticFields): string {
    const timestamp = new Date(at).toISOString();
    try {
      const safeEvent = redactDiagnosticText(event, MAX_TEXT_LENGTH);
      const entry: DiagnosticFields = { timestamp, event: safeEvent };
      try {
        for (const [key, value] of Object.entries(fields)) {
          entry[key] = clip(value);
        }
        return `${JSON.stringify(entry)}\n`;
      } catch {
        return `${JSON.stringify({
          timestamp,
          event: safeEvent,
          unserializable: true,
        })}\n`;
      }
    } catch {
      return `${JSON.stringify({ timestamp, unserializable: true })}\n`;
    }
  }

  function failed(at: number, error: unknown, retryIn = WRITE_RETRY_MS): void {
    // The directory may be what went away; make it again on the next try.
    directoryReady = false;
    const code = errorCode(error);
    if (!failure) {
      failure = { since: at, error: code, retryAt: 0, announced: false };
      // Once per failure, for a development terminal. The packaged app keeps
      // no console: `diagnosticsLogHealth` and the recovery line carry it.
      console.warn('[diagnostics] cannot write', path.basename(logPath), code);
    }
    failure.error = code;
    failure.retryAt = at + retryIn;
  }

  /** Write what the failure held back. Throws while the log is still shut. */
  function drain(at: number): void {
    if (!failure) return;
    if (!failure.announced && unwritten.length > 0) {
      append(
        lineOf(at, 'diagnostics.log-recovered', {
          unwritableForMs: at - failure.since,
          error: failure.error,
          held: unwritten.length,
          lost,
        })
      );
      failure.announced = true;
    }
    while (unwritten.length > 0) {
      append(unwritten[0]);
      unwritten.shift();
    }
  }

  /** A write reached the file: the failure, if there was one, is over. */
  function wrote(): void {
    if (!failure) return;
    cancelRetry?.();
    cancelRetry = null;
    failure = null;
    lost = 0;
  }

  /** Held lines do not wait for the next record to be written. */
  function armRetry(): void {
    if (cancelRetry || !failure || unwritten.length === 0) return;
    cancelRetry = schedule(
      () => {
        cancelRetry = null;
        const at = now();
        try {
          drain(at);
          wrote();
        } catch (error) {
          failed(at, error);
          armRetry();
        }
      },
      Math.max(0, failure.retryAt - now())
    );
  }

  function keep(line: string): void {
    unwritten.push(line);
    if (unwritten.length > UNWRITTEN_TAIL_LINES) {
      unwritten.shift();
      lost += 1;
    }
    armRetry();
  }

  openLogs.set(path.resolve(logPath), () => ({
    logPath,
    failingSince: failure ? new Date(failure.since).toISOString() : null,
    error: failure?.error ?? null,
    unwritten: [...unwritten],
    lost,
  }));

  // As before, the directory exists from the moment the log is opened. A
  // failure here is the first failed write: the first record tries again.
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    directoryReady = true;
  } catch (error) {
    failed(now(), error, 0);
  }

  return (event, fields = {}) => {
    try {
      const at = now();
      const line = lineOf(at, event, fields);
      if (failure && at < failure.retryAt) {
        keep(line);
        return;
      }
      try {
        drain(at);
        append(line);
        wrote();
      } catch (error) {
        failed(at, error);
        keep(line);
      }
    } catch {
      // A recorder is called on failure paths: it never adds a second one.
    }
  };
}
