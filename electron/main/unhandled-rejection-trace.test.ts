import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { manualSchedule } from './diagnostics-log.test-support';
import { RECORDER_FAILURE_PAUSE_MS } from './main-thread-stall-trace';
import {
  UnhandledRejectionTrace,
  installUnhandledRejectionTrace,
  uninstallUnhandledRejectionTrace,
} from './unhandled-rejection-trace';

/**
 * The operator's constraint on standing instrumentation, applied to the
 * rejection trace exactly as `main-thread-stall-trace.test.ts` applies it to
 * the stall trace: bounded, rate limited, and unable to break the process it
 * watches. The clock is injected, so no test waits on real time.
 */

interface Recorded {
  event: string;
  fields: Record<string, unknown>;
}

function harness(
  overrides: Partial<
    ConstructorParameters<typeof UnhandledRejectionTrace>[0]
  > = {}
) {
  let now = 1_000_000;
  const events: Recorded[] = [];
  const warnings: string[] = [];
  // The budget's summary timer, fired by hand.
  const timers = manualSchedule();
  const trace = new UnhandledRejectionTrace({
    record: (event, fields = {}) => {
      events.push({ event, fields });
    },
    now: () => now,
    schedule: timers.schedule,
    warn: message => {
      warnings.push(message);
    },
    ...overrides,
  });
  return {
    trace,
    events,
    warnings,
    timers,
    advance(ms: number) {
      now += ms;
    },
  };
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

afterEach(() => {
  uninstallUnhandledRejectionTrace();
});

describe('UnhandledRejectionTrace', () => {
  it('records the rejection with its name, message, and a bounded stack', () => {
    const h = harness();
    const reason = new TypeError(
      "Cannot read properties of null (reading 'type')"
    );

    h.trace.handle(reason);

    expect(h.events).toHaveLength(1);
    expect(h.events[0]!.event).toBe('main.unhandled-rejection');
    expect(h.events[0]!.fields).toMatchObject({
      name: 'TypeError',
      message: "Cannot read properties of null (reading 'type')",
    });
    const stack = h.events[0]!.fields.stack;
    expect(typeof stack).toBe('string');
    expect((stack as string).split('\n').length).toBeLessThanOrEqual(12);
    // The console keeps the line Node would have printed itself.
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).toContain('unhandled promise rejection');
  });

  it('describes a reason that is not an Error without throwing', () => {
    const h = harness();
    // Each differs from the one before it, so none is counted as a repeat.
    h.trace.handle(undefined);
    h.trace.handle(new Error('between'));
    h.trace.handle('a bare string');
    h.trace.handle({ code: 'EFOO' });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    h.trace.handle(circular);

    expect(h.events.map(event => event.event)).toEqual(
      new Array(5).fill('main.unhandled-rejection')
    );
    expect(h.events[2]!.fields).toMatchObject({ message: 'a bare string' });
    expect(h.events[3]!.fields).toMatchObject({ message: '{"code":"EFOO"}' });
    expect(h.trace.isPaused).toBe(false);
  });

  it('writes at most the per-minute budget, then one suppressed line for the stretch', () => {
    const h = harness({ budget: { perMinute: 3, perHour: 100, perDay: 100 } });
    for (let index = 0; index < 10; index += 1) {
      h.trace.handle(new Error(`burst ${index}`));
    }
    expect(h.events.map(event => event.event)).toEqual([
      'main.unhandled-rejection',
      'main.unhandled-rejection',
      'main.unhandled-rejection',
      'main.unhandled-rejection.suppressing',
    ]);

    // The window turns over: the suppressed count is written once, and the
    // budget is fresh.
    h.advance(MINUTE);
    h.trace.handle(new Error('next window'));
    expect(h.events.map(event => event.event)).toEqual([
      'main.unhandled-rejection',
      'main.unhandled-rejection',
      'main.unhandled-rejection',
      'main.unhandled-rejection.suppressing',
      'main.unhandled-rejection.suppressed',
      'main.unhandled-rejection',
    ]);
    expect(h.events[4]!.fields).toMatchObject({
      suppressed: 7,
      window: 'minute',
      limit: 3,
    });
  });

  it('refills: a spent day does not silence the next one (BUG-360)', () => {
    const h = harness({ budget: { perMinute: 100, perHour: 100, perDay: 2 } });
    for (let index = 0; index < 5; index += 1) {
      h.trace.handle(new Error(`day one ${index}`));
    }
    h.advance(DAY);
    h.trace.handle(new Error('day two'));

    expect(h.events.map(event => event.event)).toEqual([
      'main.unhandled-rejection',
      'main.unhandled-rejection',
      'main.unhandled-rejection.suppressing',
      'main.unhandled-rejection.suppressed',
      'main.unhandled-rejection',
    ]);
    expect(h.events[3]!.fields).toMatchObject({ suppressed: 3, window: 'day' });
    expect(h.events[4]!.fields).toMatchObject({ message: 'day two' });
  });

  it('counts one rejection looping instead of spending the budget on it', () => {
    // The shipped budget.
    const h = harness();
    const looping = new Error('socket closed');
    for (let index = 0; index < 1_000; index += 1) h.trace.handle(looping);
    h.trace.handle(new Error('a different failure, the one that matters'));
    h.timers.fire();

    expect(h.events.map(event => event.event)).toEqual([
      'main.unhandled-rejection',
      'main.unhandled-rejection.suppressing',
      'main.unhandled-rejection',
      'main.unhandled-rejection.suppressed',
    ]);
    expect(h.events[3]!.fields).toMatchObject({ repeats: 999, suppressed: 0 });
  });

  it('records the last rejection of a 25-day run as readily as the first', () => {
    const h = harness();
    for (let day = 0; day < 25; day += 1) {
      for (let n = 0; n < 8; n += 1) {
        h.trace.handle(new Error(`day ${day} rejection ${n}`));
        h.advance(DAY / 8);
      }
    }
    h.trace.handle(new Error('the 201st'));

    expect(h.events.map(event => event.event)).toEqual(
      new Array(201).fill('main.unhandled-rejection')
    );
  });

  it('stands back when the recorder throws, never throws itself, then records again', () => {
    let calls = 0;
    let broken = true;
    const written: Recorded[] = [];
    const h = harness({
      record: (event, fields = {}) => {
        calls += 1;
        if (broken) throw new Error('disk full');
        written.push({ event, fields });
      },
    });

    expect(() => h.trace.handle(new Error('first'))).not.toThrow();
    expect(h.trace.isPaused).toBe(true);
    expect(() => h.trace.handle(new Error('second'))).not.toThrow();
    // Paused means paused: the recorder is not asked again yet.
    expect(calls).toBe(1);

    broken = false;
    h.advance(RECORDER_FAILURE_PAUSE_MS);
    h.trace.handle(new Error('third'));
    expect(written.map(event => event.fields.message)).toEqual(['third']);
  });

  it('keeps recording even when the console throws', () => {
    const h = harness({
      warn: () => {
        throw new Error('no console');
      },
    });
    expect(() => h.trace.handle(new Error('first'))).not.toThrow();
    expect(h.trace.isPaused).toBe(false);
    h.trace.handle(new Error('second'));
    expect(h.events.map(e => e.fields.message)).toEqual(['first', 'second']);
  });
});

describe('installUnhandledRejectionTrace', () => {
  it('attaches one listener, replaces it on reinstall, and detaches cleanly', () => {
    const target = new EventEmitter() as unknown as NodeJS.Process;
    const first = harness();
    const second = harness();

    installUnhandledRejectionTrace(first.trace, target);
    installUnhandledRejectionTrace(second.trace, target);
    expect(target.listenerCount('unhandledRejection')).toBe(1);

    target.emit('unhandledRejection', new Error('escaped'), Promise.resolve());
    expect(first.events).toHaveLength(0);
    expect(second.events).toHaveLength(1);

    uninstallUnhandledRejectionTrace();
    expect(target.listenerCount('unhandledRejection')).toBe(0);
    target.emit('unhandledRejection', new Error('after'), Promise.resolve());
    expect(second.events).toHaveLength(1);
  });
});
