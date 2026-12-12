import fs from 'fs';
import path from 'path';
import {
  redactDiagnosticText,
  redactDiagnosticFields,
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

function budgetWindows(budget: DiagnosticBudget): BudgetWindow[] {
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
  return [
    window('minute', MINUTE_MS, budget.perMinute),
    window('hour', HOUR_MS, budget.perHour),
    window('day', DAY_MS, budget.perDay),
  ];
}

/** Held records share one notice, one timer and one trailing count. */
interface HeldStretch {
  label: string;
  since: number;
  flushAt: number;
  window: BudgetWindow | null;
  suppressed: number;
  repeats: number;
  events: Map<string, number>;
}

/** Event names one summary line spells out. Additional names count as other. */
const MAX_SUMMARY_EVENTS = 8;

function identityOf(event: string, fields: DiagnosticFields): string | null {
  try {
    // Retain only what the log itself can show. In particular two errors
    // differing only in credentials are the same error for this purpose.
    return JSON.stringify([
      redactDiagnosticText(event, MAX_TEXT_LENGTH),
      redactDiagnosticFields(fields, MAX_TEXT_LENGTH),
    ]);
  } catch {
    return null;
  }
}

/** Only sources with an outstanding timer belong here. */
const pending = new Set<() => void>();

/** The normal quit path runs these synchronously before unref'd timers die. */
export function flushDiagnostics(): void {
  for (const flush of [...pending]) flush();
}

/**
 * A dropped run is visible even if main wedges immediately: its first held
 * event writes a notice. Its count follows at refill, on quit, or when a
 * backwards clock change invalidates the window. A repeat is counted until
 * the original is an hour old. Different errors can still be written during
 * that time, but cannot force a summary per pair in an A,A,B,B loop.
 */
export function boundDiagnosticRecorder(
  record: DiagnosticRecorder,
  options: BoundDiagnosticRecorderOptions
): DiagnosticRecorder {
  return withBudget(record, options, []);
}

function withBudget(
  record: DiagnosticRecorder,
  options: BoundDiagnosticRecorderOptions,
  shared: BudgetWindow[]
): DiagnosticRecorder {
  const {
    now = Date.now,
    schedule = scheduleUnref,
    label,
    countRepeats = false,
  } = options;
  const windows = [...budgetWindows(options), ...shared];
  let lastKey: string | null = null;
  let lastKeyAt = 0;
  let held: HeldStretch | null = null;
  let cancelFlush: (() => void) | null = null;

  function flush(): void {
    pending.delete(flush);
    cancelFlush?.();
    cancelFlush = null;
    const stretch = held;
    held = null;
    if (!stretch) return;
    try {
      record(`${stretch.label}.suppressed`, {
        suppressed: stretch.suppressed,
        ...(countRepeats ? { repeats: stretch.repeats } : {}),
        overMs: Math.max(0, now() - stretch.since),
        ...(stretch.window
          ? { window: stretch.window.name, limit: stretch.window.limit }
          : {}),
        events: Object.fromEntries(stretch.events),
      });
    } catch {
      // Neither a timer nor quit can hand an instrumentation failure back.
    }
  }

  function hold(at: number, event: string, spent: BudgetWindow | null): void {
    const first = !held;
    if (!held) {
      const flushAt = spent ? spent.startedAt + spent.ms : lastKeyAt + HOUR_MS;
      held = {
        label: label ?? event,
        since: at,
        flushAt,
        window: spent,
        suppressed: 0,
        repeats: 0,
        events: new Map(),
      };
      cancelFlush = schedule(flush, flushAt - at);
      pending.add(flush);
    }
    if (spent) {
      held.suppressed += 1;
      if (!held.window || spent.ms > held.window.ms) held.window = spent;
    } else {
      held.repeats += 1;
    }
    const name =
      held.events.has(event) || held.events.size < MAX_SUMMARY_EVENTS
        ? event
        : 'other';
    held.events.set(name, (held.events.get(name) ?? 0) + 1);
    if (first) {
      record(`${held.label}.suppressing`, {
        firstEvent: event,
        ...(spent
          ? { window: spent.name, limit: spent.limit }
          : { repeat: true }),
      });
    }
  }

  return (event, fields = {}) => {
    const at = now();
    if (held && (at < held.since || at >= held.flushAt)) flush();
    let spent: BudgetWindow | null = null;
    for (const candidate of windows) {
      if (
        at < candidate.startedAt ||
        at - candidate.startedAt >= candidate.ms
      ) {
        candidate.startedAt = at;
        candidate.count = 0;
      }
      // Wait for the last spent window to reopen.
      if (
        candidate.count >= candidate.limit &&
        (!spent ||
          candidate.startedAt + candidate.ms > spent.startedAt + spent.ms)
      ) {
        spent = candidate;
      }
    }
    if (at < lastKeyAt) lastKey = null;
    if (spent) {
      hold(at, event, spent);
      return;
    }
    const key = countRepeats ? identityOf(event, fields) : null;
    if (key !== null && key === lastKey && at - lastKeyAt < HOUR_MS) {
      hold(at, event, null);
      return;
    }
    for (const candidate of windows) candidate.count += 1;
    record(event, fields);
    lastKey = key;
    lastKeyAt = at;
  };
}

function boundDiagnosticRecorderPer(
  record: DiagnosticRecorder,
  bounds: Omit<BoundDiagnosticRecorderOptions, 'label'>,
  keyOf: (event: string) => string,
  shared: BudgetWindow[] = []
): DiagnosticRecorder {
  const byKey = new Map<string, DiagnosticRecorder>();
  return (event, fields) => {
    const key = keyOf(event);
    let bound = byKey.get(key);
    if (!bound) {
      bound = withBudget(record, { ...bounds, label: key }, shared);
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
  bounds: Omit<BoundDiagnosticRecorderOptions, 'label'>,
  shared?: DiagnosticBudget
): DiagnosticRecorder {
  return boundDiagnosticRecorderPer(
    record,
    bounds,
    event => event,
    shared && budgetWindows(shared)
  );
}

/**
 * Evidence available while a log cannot reach disk. The path stays private.
 * Any future bundle reader must apply its usual pseudonyms and byte limit.
 */
export interface DiagnosticsLogHealth {
  /** ISO time the current run of failed writes began. */
  failingSince: string;
  /** The failure's code (`EACCES`, `ENOSPC`, `ENOTDIR`), never a message. */
  error: string;
  /** Redacted JSONL lines recorded but not yet on disk, oldest first. */
  unwritten: string[];
  /** Lines dropped from `unwritten` because the tail was full. */
  lost: number;
}

/** Lines kept in memory while a log cannot be written. */
const UNWRITTEN_TAIL_LINES = 100;
/** How long a log that failed is left alone before the next attempt. */
const WRITE_RETRY_MS = 30_000;

const failingLogs = new Map<string, () => DiagnosticsLogHealth>();

/** Null for healthy logs and logs this process did not open. */
export function diagnosticsLogHealth(
  logPath: string
): DiagnosticsLogHealth | null {
  return failingLogs.get(path.resolve(logPath))?.() ?? null;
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
 * works, kept lines are written in order with their original timestamps.
 * Only then does `diagnostics.log-recovered` count all recovered and lost
 * lines, including any from earlier partial drains. While the failure lasts
 * `diagnosticsLogHealth` exposes the unwritten tail in process.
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
  const key = path.resolve(logPath);
  let directoryReady = false;
  let failure: {
    since: number;
    error: string;
    retryAt: number;
    recovered: number;
  } | null = null;
  const unwritten: string[] = [];
  let lost = 0;
  let cancelRetry: (() => void) | null = null;

  function append(line: string): void {
    if (!directoryReady) {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      directoryReady = true;
    }
    let size = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
    const bytes = Buffer.byteLength(line);
    if (size > 0 && size + bytes > maxBytes) {
      fs.renameSync(logPath, `${logPath}.1`);
      size = 0;
    }
    try {
      fs.appendFileSync(logPath, line, { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      // An append can write a prefix before a full disk stops it, or throw
      // on close after writing the entire line. Only roll back bytes that
      // match this writer's own incomplete line. A complete line stays put
      // and must not be replayed.
      if (!fs.existsSync(logPath)) throw error;
      const fd = fs.openSync(logPath, 'r+');
      try {
        const added = fs.fstatSync(fd).size - size;
        if (added > 0 && added <= bytes) {
          const tail = Buffer.alloc(added);
          if (
            fs.readSync(fd, tail, 0, added, size) === added &&
            tail.equals(Buffer.from(line).subarray(0, added))
          ) {
            if (added === bytes) return;
            fs.ftruncateSync(fd, size);
          }
        }
      } finally {
        fs.closeSync(fd);
      }
      throw error;
    }
  }

  function lineOf(at: number, event: string, fields: DiagnosticFields): string {
    const timestamp = new Date(at).toISOString();
    try {
      const safeEvent = redactDiagnosticText(event, MAX_TEXT_LENGTH);
      const entry: DiagnosticFields = { timestamp, event: safeEvent };
      try {
        const line = JSON.stringify({
          ...redactDiagnosticFields(fields, MAX_TEXT_LENGTH),
          ...entry,
        });
        if (Buffer.byteLength(line) + 1 > maxBytes) {
          return `${JSON.stringify({ ...entry, truncated: true })}\n`;
        }
        return `${line}\n`;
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
      const episode = { since: at, error: code, retryAt: 0, recovered: 0 };
      failure = episode;
      failingLogs.set(key, () => ({
        failingSince: new Date(episode.since).toISOString(),
        error: episode.error,
        unwritten: [...unwritten],
        lost,
      }));
    }
    failure.error = code;
    failure.retryAt = at + retryIn;
  }

  /** A retry only finishes when its summary is on disk too. */
  function drain(at: number): void {
    if (!failure) return;
    while (unwritten.length > 0) {
      append(unwritten[0]);
      unwritten.shift();
      failure.recovered += 1;
    }
    append(
      lineOf(at, 'diagnostics.log-recovered', {
        unwritableForMs: Math.max(0, at - failure.since),
        error: failure.error,
        held: failure.recovered,
        lost,
      })
    );
    cancelRetry?.();
    cancelRetry = null;
    failure = null;
    failingLogs.delete(key);
    lost = 0;
  }

  /** Held lines do not wait for the next record to be written. */
  function armRetry(): void {
    if (cancelRetry || !failure) return;
    cancelRetry = schedule(
      () => {
        cancelRetry = null;
        const at = now();
        try {
          drain(at);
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
      } catch (error) {
        failed(at, error);
        keep(line);
      }
    } catch {
      // A recorder is called on failure paths: it never adds a second one.
    }
  };
}
