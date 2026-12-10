import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createUpdateCheckScheduler,
  UPDATE_CHECK_POLICY,
  type UpdateCheckFinished,
} from './update-check-scheduler';

const { firstCheckMs, intervalMs, retryMs, deadlineMs, tickMs, deferMs } =
  UPDATE_CHECK_POLICY;
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/**
 * The feed as the scheduler sees it: one question that answers, fails, or
 * never settles. `abort` is the only way to end one that never settles, and
 * it ends it the way a closed connection does, with a rejection.
 */
function world() {
  const records: Array<[string, Record<string, unknown> | undefined]> = [];
  const finished: UpdateCheckFinished[] = [];
  const state = {
    answer: 'none' as 'none' | 'found' | 'fail' | 'stall',
    shuttingDown: false,
    downloading: false,
    checks: 0,
    aborts: 0,
  };
  let endStalled: ((error: Error) => void) | null = null;
  const scheduler = createUpdateCheckScheduler({
    check: () => {
      state.checks += 1;
      if (state.answer === 'fail') {
        return Promise.reject(new Error('net::ERR_INTERNET_DISCONNECTED'));
      }
      if (state.answer === 'stall') {
        return new Promise<boolean>((_resolve, reject) => {
          endStalled = reject;
        });
      }
      return Promise.resolve(state.answer === 'found');
    },
    abort: () => {
      state.aborts += 1;
      endStalled?.(new Error('net::ERR_ABORTED'));
      endStalled = null;
    },
    finished: result => void finished.push(result),
    isShuttingDown: () => state.shuttingDown,
    isDownloading: () => state.downloading,
    record: (event, fields) => void records.push([event, fields]),
  });
  const events = () => records.map(([event]) => event);
  return { scheduler, state, finished, records, events };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-14T08:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('update check scheduler', () => {
  it('asks shortly after launch', async () => {
    const { scheduler, state, finished } = world();
    scheduler.start(firstCheckMs);
    expect(state.checks).toBe(0);

    await vi.advanceTimersByTimeAsync(firstCheckMs);

    expect(state.checks).toBe(1);
    expect(finished).toEqual([
      expect.objectContaining({ trigger: 'startup', outcome: 'up-to-date' }),
    ]);
  });

  // BUG-365 (11.1): one process ran for 25 days and asked once.
  it('keeps asking for as long as the app runs, so a release is seen within a day', async () => {
    const { scheduler, state, finished } = world();
    scheduler.start(firstCheckMs);
    await vi.advanceTimersByTimeAsync(20 * DAY);
    const before = state.checks;
    expect(before).toBeGreaterThanOrEqual((20 * DAY) / intervalMs);

    // A release is published on day 20.
    state.answer = 'found';
    await vi.advanceTimersByTimeAsync(DAY);

    expect(finished.some(result => result.outcome === 'update-found')).toBe(
      true
    );
    const found = finished.find(result => result.outcome === 'update-found')!;
    expect(
      found.at - Date.parse('2026-11-14T08:00:00Z') - 20 * DAY
    ).toBeLessThan(DAY);
    expect(found.trigger).toBe('interval');
  });

  it('retries a failed check sooner, backing off to the normal interval', async () => {
    const { scheduler, state, finished } = world();
    state.answer = 'fail';
    scheduler.start(firstCheckMs);
    await vi.advanceTimersByTimeAsync(firstCheckMs);
    expect(finished.at(-1)).toMatchObject({
      outcome: 'failed',
      error: 'net::ERR_INTERNET_DISCONNECTED',
    });

    for (const [index, wait] of [...retryMs, intervalMs].entries()) {
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(state.checks).toBe(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(state.checks).toBe(index + 2);
      expect(finished.at(-1)?.trigger).toBe('retry');
    }
    expect(finished.at(-1)?.failingForMs).toBe(
      retryMs.reduce((sum, wait) => sum + wait, intervalMs)
    );

    // The feed answers: the failure streak ends and the interval resumes.
    state.answer = 'none';
    await vi.advanceTimersByTimeAsync(intervalMs);
    expect(finished.at(-1)).toMatchObject({
      outcome: 'up-to-date',
      failingForMs: 0,
    });
    const checks = state.checks;
    await vi.advanceTimersByTimeAsync(retryMs[0]);
    expect(state.checks).toBe(checks);
  });

  // electron-updater keeps one stalled request as "the check in progress"
  // for the life of the process.
  it('ends a check that never answers at its deadline, as its own outcome', async () => {
    const { scheduler, state, finished, events } = world();
    state.answer = 'stall';
    scheduler.start(firstCheckMs);

    await vi.advanceTimersByTimeAsync(firstCheckMs + deadlineMs - 1);
    expect(finished).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect(finished).toEqual([
      expect.objectContaining({ outcome: 'timed-out', error: null }),
    ]);
    expect(state.aborts).toBe(1);
    expect(events()).toContain('updater.check-timed-out');
    expect(events()).toContain('updater.check-settled-late');

    // Nothing is left holding the next check.
    state.answer = 'none';
    await vi.advanceTimersByTimeAsync(retryMs[0]);
    expect(state.checks).toBe(2);
    expect(finished.at(-1)).toMatchObject({ outcome: 'up-to-date' });
  });

  it('runs a check that came due while the Mac slept, on wake', async () => {
    const { scheduler, state, finished } = world();
    scheduler.start(firstCheckMs);
    await vi.advanceTimersByTimeAsync(firstCheckMs);
    expect(state.checks).toBe(1);

    // Asleep for nine hours: the clock moves and no timer runs.
    vi.setSystemTime(Date.now() + 9 * HOUR);
    scheduler.wake();
    await vi.advanceTimersByTimeAsync(0);

    expect(state.checks).toBe(2);
    expect(finished.at(-1)?.trigger).toBe('wake');
  });

  it('does not ask on a wake before a check is due', async () => {
    const { scheduler, state } = world();
    scheduler.start(firstCheckMs);
    await vi.advanceTimersByTimeAsync(firstCheckMs);

    vi.setSystemTime(Date.now() + HOUR);
    scheduler.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.checks).toBe(1);

    // The remaining three hours still count from the wall clock.
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(state.checks).toBe(2);
  });

  it('notices a due check within one tick when no wake signal arrives', async () => {
    const { scheduler, state } = world();
    scheduler.start(firstCheckMs);
    await vi.advanceTimersByTimeAsync(firstCheckMs);

    vi.setSystemTime(Date.now() + 9 * HOUR);
    await vi.advanceTimersByTimeAsync(tickMs);

    expect(state.checks).toBe(2);
  });

  it('puts a check off while a shutdown is in progress, and asks once it is not', async () => {
    const { scheduler, state, events } = world();
    state.shuttingDown = true;
    scheduler.start(firstCheckMs);
    await vi.advanceTimersByTimeAsync(firstCheckMs);
    expect(state.checks).toBe(0);
    expect(events()).toContain('updater.check-deferred');
    await expect(scheduler.request('menu')).resolves.toEqual({
      ran: false,
      because: 'shutting-down',
    });

    // The shutdown was cancelled.
    state.shuttingDown = false;
    await vi.advanceTimersByTimeAsync(deferMs);
    expect(state.checks).toBe(1);
  });

  it('does not ask again while an update is downloading', async () => {
    const { scheduler, state } = world();
    state.downloading = true;
    scheduler.start(firstCheckMs);
    await vi.advanceTimersByTimeAsync(firstCheckMs);
    expect(state.checks).toBe(0);
    await expect(scheduler.request('renderer')).resolves.toEqual({
      ran: false,
      because: 'downloading',
    });
  });

  it('answers a requested check now, and counts the interval from it', async () => {
    const { scheduler, state, finished } = world();
    scheduler.start(firstCheckMs);
    await vi.advanceTimersByTimeAsync(firstCheckMs + HOUR);

    await expect(scheduler.request('menu')).resolves.toEqual({
      ran: true,
      outcome: 'up-to-date',
    });
    expect(finished.at(-1)?.trigger).toBe('menu');

    await vi.advanceTimersByTimeAsync(intervalMs - 1);
    expect(state.checks).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.checks).toBe(3);
  });

  it('joins a requested check to the one in flight', async () => {
    const { scheduler, state } = world();
    state.answer = 'stall';
    scheduler.start(firstCheckMs);
    await vi.advanceTimersByTimeAsync(firstCheckMs);

    const first = scheduler.request('menu');
    const second = scheduler.request('renderer');
    await vi.advanceTimersByTimeAsync(deadlineMs);

    await expect(first).resolves.toEqual({ ran: true, outcome: 'timed-out' });
    await expect(second).resolves.toEqual({ ran: true, outcome: 'timed-out' });
    expect(state.checks).toBe(1);
  });

  it('asks nothing after stop', async () => {
    const { scheduler, state } = world();
    scheduler.start(firstCheckMs);
    scheduler.stop();
    await vi.advanceTimersByTimeAsync(DAY);
    scheduler.wake();
    expect(state.checks).toBe(0);
  });
});
