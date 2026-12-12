import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { transientAllocation } from './cost.test-support';
import { createDiagnosticsLog } from './diagnostics-log';
import { manualSchedule } from './diagnostics-log.test-support';
import {
  MainThreadStallTrace,
  RECORDER_FAILURE_PAUSE_MS,
  STALL_BUDGET,
  STALL_LOG_MAX_BYTES,
  beginMainThreadActivity,
  endMainThreadActivity,
  installMainThreadStallTrace,
  uninstallMainThreadStallTrace,
} from './main-thread-stall-trace';

const dirs: string[] = [];

afterEach(async () => {
  uninstallMainThreadStallTrace();
  for (const dir of dirs.splice(0)) {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exawatt-stall-'));
  dirs.push(dir);
  return dir;
}

interface Recorded {
  event: string;
  fields: Record<string, unknown>;
}

/** A trace whose clock the test owns, so no test waits on real time. */
function harness(
  overrides: Partial<ConstructorParameters<typeof MainThreadStallTrace>[0]> = {}
) {
  let now = 1_000_000;
  const events: Recorded[] = [];
  // The budget's summary timer, fired by hand.
  const timers = manualSchedule();
  const trace = new MainThreadStallTrace({
    record: (event, fields = {}) => {
      events.push({ event, fields });
    },
    now: () => now,
    schedule: timers.schedule,
    sampleMs: 500,
    thresholdMs: 1_000,
    ...overrides,
  });
  // Arm the clocks, then drop the real interval: every test below drives
  // `sample()` on its own clock. That the interval itself detects a real block
  // is proved separately, with real timers, at the end of this file.
  trace.start();
  trace.stop();
  return {
    trace,
    events,
    timers,
    advance(ms: number) {
      now += ms;
    },
    /** One stall of `ms`, from a loop that was on time before it. */
    stall(ms = 4_000) {
      now += 500;
      trace.sample();
      now += 500 + ms;
      trace.sample();
    },
    /** Time that passes with the machine asleep, which is not a stall. */
    sleep(ms: number) {
      trace.suspend();
      now += ms;
      trace.sample();
      trace.resume();
    },
  };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe('system sleep (BUG-223)', () => {
  // Every clock Node exposes on macOS counts through sleep, so a closed lid
  // reads as lateness. On 2026-09-24 that lateness was recorded as
  // fifteen-minute stalls until it spent the run's budget and switched the
  // trace off.
  it('records nothing for lateness that arrives while the system sleeps', () => {
    const h = harness();
    h.trace.suspend();
    h.advance(15 * 60_000);
    h.trace.sample();
    h.trace.resume();
    h.advance(500);
    h.trace.sample();
    expect(h.events).toEqual([]);
  });

  it('measures from the wake when the wake is heard before the late sample', () => {
    const h = harness();
    h.trace.suspend();
    h.advance(15 * 60_000);
    h.trace.resume();
    h.advance(500);
    h.trace.sample();
    expect(h.events).toEqual([]);
  });

  it('still records a real stall after the system wakes', () => {
    const h = harness();
    h.trace.suspend();
    h.advance(15 * 60_000);
    h.trace.resume();
    h.advance(500 + 4_000);
    h.trace.sample();
    expect(h.events.map(e => e.event)).toEqual(['main.stall']);
    expect(h.events[0].fields.stallMs).toBe(4_000);
  });

  it('does not spend the budget on sleeps', () => {
    const h = harness({ budget: { perMinute: 2, perHour: 2, perDay: 2 } });
    for (let i = 0; i < 10; i += 1) {
      h.trace.suspend();
      h.advance(60_000);
      h.trace.sample();
      h.trace.resume();
    }
    h.advance(500 + 2_000);
    h.trace.sample();
    expect(h.events.map(e => e.event)).toEqual(['main.stall']);
  });
});

describe('detection', () => {
  it('records nothing while the loop is serviced on time', () => {
    const h = harness();
    for (let i = 0; i < 100; i += 1) {
      h.advance(500);
      h.trace.sample();
    }
    expect(h.events).toEqual([]);
  });

  it('records lateness beyond the threshold as a stall', () => {
    const h = harness();
    h.advance(500);
    h.trace.sample();
    h.advance(4_500); // 4s late for a 500ms heartbeat
    h.trace.sample();
    expect(h.events).toHaveLength(1);
    expect(h.events[0].event).toBe('main.stall');
    expect(h.events[0].fields.stallMs).toBe(4_000);
  });

  it('ignores lateness under the threshold, which is ordinary jitter', () => {
    const h = harness();
    h.advance(500);
    h.trace.sample();
    h.advance(1_400);
    h.trace.sample();
    expect(h.events).toEqual([]);
  });
});

describe('what was running', () => {
  it('names work that was still open when the loop resumed', () => {
    const h = harness();
    h.advance(500);
    h.trace.sample();
    const token = h.trace.begin('pty:create');
    h.advance(4_500);
    h.trace.sample();
    h.trace.end(token);
    expect(h.events[0].fields.inFlight).toEqual([
      { label: 'pty:create', openMs: 4_500 },
    ]);
  });

  it('names work that STARTED AND FINISHED inside the blocked window', () => {
    // The case a naive in-flight snapshot misses entirely: a handler that
    // blocks synchronously has already closed by the time the late timer runs.
    const h = harness();
    h.advance(500);
    h.trace.sample();
    const token = h.trace.begin('pty:retained-history');
    h.advance(3_900);
    h.trace.end(token);
    h.advance(600);
    h.trace.sample();
    expect(h.events[0].fields.inFlight).toEqual([]);
    expect(h.events[0].fields.during).toEqual([
      { label: 'pty:retained-history', ms: 3_900 },
    ]);
  });

  it('leaves both lists empty when the blocker was not IPC, which is itself a finding', () => {
    const h = harness();
    h.advance(500);
    h.trace.sample();
    h.advance(4_500);
    h.trace.sample();
    expect(h.events[0].fields.inFlight).toEqual([]);
    expect(h.events[0].fields.during).toEqual([]);
  });

  it('does not report work that closed before the blocked window', () => {
    const h = harness();
    const old = h.trace.begin('app:settings');
    h.advance(10);
    h.trace.end(old);
    h.advance(490);
    h.trace.sample();
    h.advance(4_500);
    h.trace.sample();
    expect(h.events[0].fields.during).toEqual([]);
  });

  it('caps how many activities one record can name', () => {
    const h = harness({ maxReportedActivities: 3 });
    h.advance(500);
    h.trace.sample();
    for (let i = 0; i < 40; i += 1) h.trace.begin(`channel:${i}`);
    h.advance(4_500);
    h.trace.sample();
    expect((h.events[0].fields.inFlight as unknown[]).length).toBe(3);
    expect(h.events[0].fields.openCount).toBe(40);
  });
});

describe('it can never run away', () => {
  it('rate limits to a fixed number of records per minute', () => {
    const h = harness({ budget: { ...STALL_BUDGET, perMinute: 3 } });
    // Ten stalls inside one minute of simulated time.
    for (let i = 0; i < 10; i += 1) {
      h.advance(500);
      h.trace.sample();
      h.advance(2_500);
      h.trace.sample();
    }
    const stalls = h.events.filter(e => e.event === 'main.stall');
    const suppressed = h.events.filter(
      e => e.event === 'main.stall.suppressed'
    );
    expect(stalls).toHaveLength(3);
    expect(suppressed).toEqual([]);
    expect(h.events.at(-1)).toMatchObject({
      event: 'main.stall.suppressing',
      fields: { window: 'minute', limit: 3 },
    });

    // The minute ends: one line says how many stalls it dropped.
    h.timers.fire();
    expect(h.events.at(-1)).toMatchObject({
      event: 'main.stall.suppressed',
      fields: { suppressed: 7, window: 'minute', limit: 3 },
    });
    expect(h.events).toHaveLength(5);
  });

  it('reopens the budget on the next minute, so a later stall is not lost', () => {
    const h = harness({ budget: { ...STALL_BUDGET, perMinute: 1 } });
    h.advance(500);
    h.trace.sample();
    h.advance(4_500);
    h.trace.sample();
    h.advance(500);
    h.trace.sample();
    h.advance(4_500);
    h.trace.sample();
    expect(h.events.filter(e => e.event === 'main.stall')).toHaveLength(1);

    h.advance(60_000);
    h.trace.sample();
    h.advance(500);
    h.trace.sample();
    h.advance(4_500);
    h.trace.sample();
    expect(h.events.filter(e => e.event === 'main.stall')).toHaveLength(2);
  });

  it('keeps sampling when the day is spent, and records again when it refills', () => {
    const h = harness({ budget: { perMinute: 100, perHour: 100, perDay: 5 } });
    for (let i = 0; i < 50; i += 1) h.stall();
    expect(h.events.filter(e => e.event === 'main.stall')).toHaveLength(5);

    // The old run-long ceiling switched the trace off here, for good.
    h.sleep(DAY);
    h.stall(2_000);

    const stalls = h.events.filter(e => e.event === 'main.stall');
    expect(stalls).toHaveLength(6);
    expect(stalls[5].fields.stallMs).toBe(2_000);
    // And the 45 it dropped are counted in the log, before that record.
    const dropped = h.events
      .filter(e => e.event === 'main.stall.suppressed')
      .reduce((sum, e) => sum + (e.fields.suppressed as number), 0);
    expect(dropped).toBe(45);
  });

  it('records the last stall of a 25-day run as readily as the first (BUG-360)', () => {
    // The shipped budget. Eight stalls a day for 25 days is 200 records,
    // which is exactly where the run-long budget went dark.
    const h = harness();
    for (let day = 0; day < 25; day += 1) {
      for (let n = 0; n < 8; n += 1) {
        h.stall();
        h.sleep(DAY / 8 - 5_000);
      }
    }
    h.stall(3_000);

    expect(h.events.map(e => e.event)).toEqual(
      new Array(201).fill('main.stall')
    );
    expect(h.events.at(-1)!.fields.stallMs).toBe(3_000);
  });

  it('allows a bad hour its detail and still bounds a machine that stalls all day', () => {
    const h = harness();
    // A stall every five seconds for a whole day.
    for (let i = 0; i < DAY / 5_000; i += 1) h.stall(4_000);

    const stalls = h.events.filter(e => e.event === 'main.stall');
    expect(stalls).toHaveLength(STALL_BUDGET.perDay);
    // The first hour holds its full hourly budget, not a minute's worth.
    expect(
      stalls.filter(e => (e.fields.uptimeMs as number) <= HOUR)
    ).toHaveLength(STALL_BUDGET.perHour);
  });

  it('has a hard disk ceiling, proved by writing far past it', () => {
    const dir = tempDir();
    const logPath = path.join(dir, 'main.jsonl');
    const record = createDiagnosticsLog(logPath, STALL_LOG_MAX_BYTES);
    const trace = new MainThreadStallTrace({
      record,
      sampleMs: 1,
      thresholdMs: 1,
      budget: {
        perMinute: Number.POSITIVE_INFINITY,
        perHour: Number.POSITIVE_INFINITY,
        perDay: Number.POSITIVE_INFINITY,
      },
      now: (() => {
        let t = 0;
        return () => (t += 10_000);
      })(),
    });
    trace.start();
    trace.stop();
    for (let i = 0; i < 4_000; i += 1) trace.sample();

    const total = fs
      .readdirSync(dir)
      .map(name => fs.statSync(path.join(dir, name)).size)
      .reduce((sum, size) => sum + size, 0);
    // One live file plus one rotated generation, each capped.
    expect(total).toBeLessThanOrEqual(2 * STALL_LOG_MAX_BYTES + 4_096);
    expect(fs.readdirSync(dir).sort()).toEqual(['main.jsonl', 'main.jsonl.1']);
  });

  it('stands back when the recorder throws, then records again', () => {
    let broken = true;
    const written: Recorded[] = [];
    const h = harness({
      record: (event, fields = {}) => {
        if (broken) throw new Error('disk is gone');
        written.push({ event, fields });
      },
    });
    expect(() => h.stall()).not.toThrow();
    expect(h.trace.isPaused).toBe(true);
    // It does not retry into the same failure on every stall.
    expect(() => h.stall()).not.toThrow();
    expect(written).toEqual([]);
    // Work is still named while it waits: nothing about the trace is off.
    expect(h.trace.begin('pty:create')).not.toBe(0);

    broken = false;
    h.sleep(RECORDER_FAILURE_PAUSE_MS);
    expect(h.trace.isPaused).toBe(false);
    h.stall(2_000);

    expect(written.map(e => e.event)).toEqual(['main.stall']);
    // The record says the two stalls before it were seen and not written.
    expect(written[0].fields).toMatchObject({ stallMs: 2_000, unrecorded: 2 });
  });

  it('is inert, not throwing, when no trace is installed', () => {
    uninstallMainThreadStallTrace();
    expect(beginMainThreadActivity('pty:create')).toBe(0);
    expect(() => endMainThreadActivity(0)).not.toThrow();
  });

  it('holds no memory proportional to how much work has run', () => {
    const h = harness({ historySize: 8 });
    for (let i = 0; i < 10_000; i += 1) {
      const token = h.trace.begin(`channel:${i}`);
      h.advance(1);
      h.trace.end(token);
    }
    h.advance(500);
    h.trace.sample();
    h.advance(4_500);
    h.trace.sample();
    // The ring is the only retained history, and it is fixed size.
    expect((h.events[0].fields.during as unknown[]).length).toBeLessThanOrEqual(
      8
    );
    expect(h.events[0].fields.openCount).toBe(0);
  });
});

describe('steady-state cost', () => {
  it('does no work worth measuring when nothing is wrong', () => {
    // The whole steady state is: one timer callback per sample doing a
    // subtraction, and a Map write/delete per IPC call. The sampler must not
    // grow real work — capturing a stack, snapshotting the open Map, or
    // formatting a message per sample would all make the trace cost more than
    // the stalls it exists to find.
    //
    // Read as bytes rather than as the nanoseconds it used to be. Every shape
    // that regression can take builds something per call, so allocation states
    // the claim directly, and unlike a nanosecond budget it is the same number
    // whether or not three other agent worktrees own the cores (BUG-057).
    const trace = new MainThreadStallTrace({ record: () => {} });
    installMainThreadStallTrace(trace);

    const SAMPLES = 200_000;
    const sampling = transientAllocation(() => {
      for (let i = 0; i < SAMPLES; i += 1) trace.sample();
    });

    const CALLS = 200_000;
    const calling = transientAllocation(() => {
      for (let i = 0; i < CALLS; i += 1) {
        endMainThreadActivity(beginMainThreadActivity('pty:list'));
      }
    });

    // A subtraction allocates nothing at all; the budget is slack for the
    // worker's own background garbage, not a per-sample allowance.
    expect(sampling.bytes).toBeLessThan(SAMPLES * 2);
    // One short-lived Map entry per call, measured at ~330 bytes and budgeted
    // at four times that. A sampler that captured a stack per call would be
    // several kilobytes and would not fit under it.
    expect(calling.bytes).toBeLessThan(CALLS * 1_024);
  });
});

describe('against a real blocked event loop', () => {
  it('catches a genuine synchronous block and names the work that caused it', async () => {
    const events: Array<{ event: string; fields: Record<string, unknown> }> =
      [];
    const trace = new MainThreadStallTrace({
      record: (event, fields = {}) => events.push({ event, fields }),
      sampleMs: 10,
      thresholdMs: 120,
    });
    installMainThreadStallTrace(trace);

    // Real timers, real Date.now, a real busy-wait — no simulated clock.
    await new Promise(resolve => setTimeout(resolve, 40));
    const token = beginMainThreadActivity('pty:create');
    const until = Date.now() + 400;
    while (Date.now() < until) {
      // Block the loop exactly the way a synchronous main-process defect does.
    }
    endMainThreadActivity(token);
    await new Promise(resolve => setTimeout(resolve, 60));

    // A host running several agent worktrees at once starves this process
    // before the busy-wait too, and that starvation is itself a stall the
    // trace correctly reports — so the FIRST recorded stall is not reliably
    // the one this test caused (BUG-057). The claim is that the trace names
    // the work that was open across a block, so find the stall that spans the
    // block and read it. A trace that stopped attributing work still fails,
    // because then no stall names it at all.
    const stalls = events.filter(e => e.event === 'main.stall');
    expect(stalls.length).toBeGreaterThanOrEqual(1);
    const attributed = stalls.filter(stall =>
      (stall.fields.during as Array<{ label: string }>).some(
        entry => entry.label === 'pty:create'
      )
    );
    expect(attributed).toHaveLength(1);
    expect(attributed[0].fields.stallMs as number).toBeGreaterThan(200);
  });
});
