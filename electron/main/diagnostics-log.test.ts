import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  boundDiagnosticRecorder,
  boundDiagnosticRecorderPerEvent,
  boundDiagnosticRecorderPerFamily,
  createDiagnosticsLog,
  diagnosticsLogHealth,
  flushDiagnostics,
  noopDiagnosticRecorder,
  type DiagnosticsLogHealth,
} from './diagnostics-log';
import { recordingDiagnostics } from './diagnostics-log.test-support';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Every window below runs on Vitest's clock: nothing waits on the host's. */
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-09T12:00:00.000Z'));
});
afterEach(() => {
  flushDiagnostics();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const summaries = (out: ReturnType<typeof recordingDiagnostics>) =>
  out.lines.filter(line => line.event.endsWith('.suppressed'));

describe('boundDiagnosticRecorder', () => {
  it('bounds a burst and says once what the minute dropped', () => {
    const out = recordingDiagnostics();
    const record = boundDiagnosticRecorder(out.record, {
      perMinute: 2,
      perHour: 100,
      perDay: 100,
    });
    record('x', { n: 1 });
    record('x', { n: 2 });
    vi.advanceTimersByTime(SECOND);
    record('x', { n: 3 });
    record('x', { n: 4 });
    record('y', { n: 5 });
    expect(out.events()).toEqual(['x', 'x', 'x.suppressing']);

    vi.advanceTimersByTime(MINUTE);

    expect(summaries(out)).toEqual([
      {
        event: 'x.suppressed',
        fields: {
          suppressed: 3,
          overMs: 59 * SECOND,
          window: 'minute',
          limit: 2,
          events: { x: 2, y: 1 },
        },
      },
    ]);
    // Nothing more is written about that stretch, however long we wait.
    vi.advanceTimersByTime(DAY);
    expect(summaries(out)).toHaveLength(1);
  });

  it('writes the summary before the record that ends the stretch, and only once', () => {
    const out = recordingDiagnostics();
    // A clock the test moves without running timers: the summary's timer has
    // not fired when the next record arrives, as on a machine that slept.
    let clock = 0;
    const record = boundDiagnosticRecorder(out.record, {
      perMinute: 1,
      perHour: 100,
      perDay: 100,
      label: 'source',
      now: () => clock,
    });
    record('x', { n: 1 });
    record('x', { n: 2 });
    clock += MINUTE;
    record('x', { n: 3 });

    expect(out.lines).toEqual([
      { event: 'x', fields: { n: 1 } },
      {
        event: 'source.suppressing',
        fields: { firstEvent: 'x', window: 'minute', limit: 1 },
      },
      {
        event: 'source.suppressed',
        fields: {
          suppressed: 1,
          overMs: MINUTE,
          window: 'minute',
          limit: 1,
          events: { x: 1 },
        },
      },
      { event: 'x', fields: { n: 3 } },
    ]);
    vi.advanceTimersByTime(DAY);
    expect(summaries(out)).toHaveLength(1);
  });

  it('refills every window: the minute, the hour and the day', () => {
    const out = recordingDiagnostics();
    const record = boundDiagnosticRecorder(out.record, {
      perMinute: 2,
      perHour: 3,
      perDay: 4,
    });
    const written = () => out.lines.filter(line => line.event === 'x').length;

    record('x');
    record('x');
    record('x');
    expect(written()).toBe(2);

    vi.advanceTimersByTime(MINUTE);
    record('x');
    record('x');
    expect(written()).toBe(3);

    vi.advanceTimersByTime(HOUR);
    record('x');
    record('x');
    expect(written()).toBe(4);

    vi.advanceTimersByTime(DAY);
    record('x');
    expect(written()).toBe(5);
  });

  it('announces a hold immediately, then flushes its count once on quit', () => {
    const out = recordingDiagnostics();
    const record = boundDiagnosticRecorder(out.record, {
      perMinute: 10,
      perHour: 2,
      perDay: 100,
    });
    record('x');
    record('x');
    record('x');
    expect(out.events()).toEqual(['x', 'x', 'x.suppressing']);
    vi.advanceTimersByTime(SECOND);
    record('x');
    flushDiagnostics();
    flushDiagnostics();
    vi.advanceTimersByTime(DAY);
    expect(summaries(out)).toEqual([
      {
        event: 'x.suppressed',
        fields: {
          suppressed: 2,
          overMs: SECOND,
          window: 'hour',
          limit: 2,
          events: { x: 2 },
        },
      },
    ]);
  });

  it('expires spent windows and the repeat identity when the clock moves back', () => {
    const out = recordingDiagnostics();
    const record = boundDiagnosticRecorder(out.record, {
      perMinute: 1,
      perHour: 1,
      perDay: 1,
      countRepeats: true,
    });
    record('x');
    record('x');
    vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'));
    record('x');
    expect(out.events()).toEqual(['x', 'x.suppressing', 'x.suppressed', 'x']);
    expect(summaries(out)[0].fields).toMatchObject({
      suppressed: 1,
      overMs: 0,
    });
  });

  it('does not inspect fields when a record is over budget', () => {
    const out = recordingDiagnostics();
    const record = boundDiagnosticRecorder(out.record, {
      perMinute: 1,
      perHour: 100,
      perDay: 100,
      countRepeats: true,
    });
    const read = vi.fn();
    record('x');
    record('x', {
      get data() {
        return read();
      },
    });
    expect(read).not.toHaveBeenCalled();
  });

  it('compares only the redacted, clipped contents of a line', () => {
    const out = recordingDiagnostics();
    const record = boundDiagnosticRecorder(out.record, {
      perMinute: 10,
      perHour: 100,
      perDay: 100,
      countRepeats: true,
    });
    record('x', { message: 'token=first', text: 'foo '.repeat(100) + 'first' });
    record('x', {
      message: 'token=second',
      text: 'foo '.repeat(100) + 'second',
    });
    flushDiagnostics();
    expect(summaries(out)[0].fields).toMatchObject({ repeats: 1 });
  });

  it('does not turn alternating pairs into as many summaries as errors', () => {
    const out = recordingDiagnostics();
    const record = boundDiagnosticRecorder(out.record, {
      perMinute: 100,
      perHour: 100,
      perDay: 100,
      countRepeats: true,
    });
    for (let n = 0; n < 40; n++) {
      record('x', { n });
      record('x', { n });
    }
    vi.advanceTimersByTime(HOUR);
    expect(out.lines.filter(l => l.event === 'x')).toHaveLength(40);
    expect(
      out.lines.filter(l => l.event.endsWith('.suppressing'))
    ).toHaveLength(1);
    expect(summaries(out)).toHaveLength(1);
    expect(summaries(out)[0].fields).toMatchObject({ repeats: 40 });
  });

  it('accounts for every record of a day-long flood: written or counted, never lost', () => {
    const out = recordingDiagnostics();
    const record = boundDiagnosticRecorder(out.record, {
      perMinute: 6,
      perHour: 30,
      perDay: 120,
    });
    let sent = 0;
    for (let tick = 0; tick < DAY / (5 * SECOND); tick += 1) {
      record('x', { tick });
      sent += 1;
      vi.advanceTimersByTime(5 * SECOND);
    }
    vi.advanceTimersByTime(DAY);

    const written = out.lines.filter(line => line.event === 'x').length;
    const counted = summaries(out).reduce(
      (sum, line) => sum + (line.fields.suppressed as number),
      0
    );
    expect(written).toBe(120);
    expect(written + counted).toBe(sent);
    // The summaries are themselves bounded: a handful per spent hour.
    expect(summaries(out).length).toBeLessThan(40);
  });

  it('never goes dark: 25 days at 8 records a day are all written', () => {
    const out = recordingDiagnostics();
    const record = boundDiagnosticRecorder(out.record, {
      perMinute: 6,
      perHour: 30,
      perDay: 120,
    });
    for (let day = 0; day < 25; day += 1) {
      for (let n = 0; n < 8; n += 1) {
        record('main.stall', { day, n });
        vi.advanceTimersByTime(DAY / 8);
      }
    }
    // The run-long budget this replaces was 200: the 201st was dropped.
    record('main.stall', { day: 25, n: 0 });

    expect(out.events()).toEqual(new Array(201).fill('main.stall'));
  });

  it('counts a repeating record instead of spending the budget on it', () => {
    const out = recordingDiagnostics();
    const record = boundDiagnosticRecorder(out.record, {
      perMinute: 2,
      perHour: 3,
      perDay: 100,
      countRepeats: true,
    });
    for (let n = 0; n < 500; n += 1) record('x', { message: 'same' });
    // The budget is intact for a different failure.
    record('x', { message: 'different' });

    flushDiagnostics();
    expect(out.lines).toEqual([
      { event: 'x', fields: { message: 'same' } },
      { event: 'x.suppressing', fields: { firstEvent: 'x', repeat: true } },
      { event: 'x', fields: { message: 'different' } },
      {
        event: 'x.suppressed',
        fields: { suppressed: 0, repeats: 499, overMs: 0, events: { x: 499 } },
      },
    ]);
  });

  it('writes a repeating record in full again each hour, so a rotated log holds a copy', () => {
    const out = recordingDiagnostics();
    const record = boundDiagnosticRecorder(out.record, {
      perMinute: 6,
      perHour: 30,
      perDay: 120,
      countRepeats: true,
    });
    for (let minute = 0; minute < 3 * 60; minute += 1) {
      record('x', { message: 'same' });
      vi.advanceTimersByTime(MINUTE);
    }

    expect(out.lines.filter(line => line.event === 'x')).toHaveLength(3);
    const counted = summaries(out).reduce(
      (sum, line) => sum + (line.fields.repeats as number),
      0
    );
    expect(counted).toBe(3 * 60 - 3);
    expect(summaries(out)).toHaveLength(3);
  });

  it('treats records it cannot compare as distinct', () => {
    const out = recordingDiagnostics();
    const record = boundDiagnosticRecorder(out.record, {
      perMinute: 6,
      perHour: 30,
      perDay: 120,
      countRepeats: true,
    });
    const unreadable = {
      get value(): never {
        throw new Error('unavailable');
      },
    };
    record('x', unreadable);
    record('x', unreadable);

    expect(out.events()).toEqual(['x', 'x']);
  });

  it('names at most eight events in one summary and counts the rest', () => {
    const out = recordingDiagnostics();
    const record = boundDiagnosticRecorder(out.record, {
      perMinute: 1,
      perHour: 100,
      perDay: 100,
      label: 'family',
    });
    record('family.first');
    for (let n = 0; n < 12; n += 1) record(`family.kind-${n}`);
    vi.advanceTimersByTime(MINUTE);

    const events = summaries(out)[0].fields.events as Record<string, number>;
    expect(Object.keys(events)).toHaveLength(9);
    expect(events.other).toBe(4);
  });
});

describe('budgets that do not starve each other', () => {
  it('gives each event family its own budget, so one crash loop cannot silence another', () => {
    const out = recordingDiagnostics();
    const record = boundDiagnosticRecorderPerFamily(out.record, {
      perMinute: 2,
      perHour: 100,
      perDay: 100,
    });
    for (let i = 0; i < 50; i += 1) record('child.gone', { i });
    record('renderer.gone', { action: 'reload' });
    record('renderer.recovery-choice', { choice: 'reload' });
    record('renderer-server.exited', { action: 'restart' });

    vi.advanceTimersByTime(MINUTE);

    expect(out.events()).toEqual([
      'child.gone',
      'child.gone',
      'child.suppressing',
      'renderer.gone',
      'renderer.recovery-choice',
      'renderer-server.exited',
      'child.suppressed',
    ]);
    expect(out.lines[out.lines.length - 1].fields).toMatchObject({
      suppressed: 48,
      window: 'minute',
      limit: 2,
    });
  });

  it('gives each event name its own budget through one door', () => {
    const out = recordingDiagnostics();
    const record = boundDiagnosticRecorderPerEvent(out.record, {
      perMinute: 100,
      perHour: 100,
      perDay: 3,
    });
    // One kind spends its whole day.
    for (let i = 0; i < 50; i += 1) record('renderer.error', { i });
    record('renderer.unhandled-rejection', { i: 0 });
    record('renderer.error-boundary', { i: 0 });

    expect(out.events().filter(event => event === 'renderer.error')).toEqual(
      new Array(3).fill('renderer.error')
    );
    expect(out.events().slice(-2)).toEqual([
      'renderer.unhandled-rejection',
      'renderer.error-boundary',
    ]);
  });
});

describe('noopDiagnosticRecorder', () => {
  it('takes a record and does nothing', () => {
    expect(noopDiagnosticRecorder('anything', { a: 1 })).toBeUndefined();
  });
});

describe('createDiagnosticsLog', () => {
  let directory: string;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'diagnostics-log-'));
  });
  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  /** The health of a log the test opened. */
  function healthOf(logPath: string): DiagnosticsLogHealth {
    const health = diagnosticsLogHealth(logPath);
    if (!health) throw new Error(`no log was opened at ${logPath}`);
    return health;
  }

  const read = (file: string) =>
    fs
      .readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as Record<string, unknown>);

  it('appends one redacted line per record', () => {
    const logPath = path.join(directory, 'logs', 'main.jsonl');
    const record = createDiagnosticsLog(logPath);
    record('thing.failed', {
      reason: 'word '.repeat(200),
      where: os.homedir(),
    });

    const [line] = read(logPath);
    expect(line).toMatchObject({
      timestamp: '2026-12-09T12:00:00.000Z',
      event: 'thing.failed',
      where: '~',
    });
    expect((line.reason as string).length).toBe(400);
    expect(diagnosticsLogHealth(logPath)).toBeNull();
  });

  it('keeps one oversized record from exceeding a generation', () => {
    const logPath = path.join(directory, 'main.jsonl');
    const record = createDiagnosticsLog(logPath, 4_096);
    record('x', { data: Array(16).fill('🙂'.repeat(400)) });
    expect(fs.statSync(logPath).size).toBeLessThanOrEqual(4_096);
    expect(read(logPath)[0]).toMatchObject({ event: 'x', truncated: true });
  });

  it('keeps at most two generations of its byte cap, whatever is written', () => {
    const logPath = path.join(directory, 'main.jsonl');
    const maxBytes = 4_096;
    const record = createDiagnosticsLog(logPath, maxBytes);
    for (let n = 0; n < 2_000; n += 1) record('x', { n, pad: 'p'.repeat(100) });

    expect(fs.readdirSync(directory).sort()).toEqual([
      'main.jsonl',
      'main.jsonl.1',
    ]);
    for (const name of fs.readdirSync(directory)) {
      expect(fs.statSync(path.join(directory, name)).size).toBeLessThanOrEqual(
        maxBytes
      );
    }
    // The newest record is always the last line of the live file.
    expect(read(logPath).at(-1)).toMatchObject({ n: 1_999 });
  });

  it('keeps what it cannot write, says so, and writes it when the file opens', () => {
    // A file where the log's directory should be: the log cannot open.
    const blocker = path.join(directory, 'logs');
    fs.writeFileSync(blocker, '');
    const logPath = path.join(blocker, 'main.jsonl');

    const record = createDiagnosticsLog(logPath);
    record('first.failure', { n: 1 });
    vi.advanceTimersByTime(10 * SECOND);
    record('second.failure', { n: 2 });

    const health = healthOf(logPath);
    expect(health.failingSince).toBe('2026-12-09T12:00:00.000Z');
    expect(typeof health.error).toBe('string');
    expect(health.unwritten.map(line => JSON.parse(line).event)).toEqual([
      'first.failure',
      'second.failure',
    ]);
    expect(health).not.toHaveProperty('logPath');

    // The obstacle goes away. Nothing new is recorded: the retry writes the
    // held lines by itself.
    fs.rmSync(blocker);
    vi.advanceTimersByTime(MINUTE);

    const lines = read(logPath);
    expect(lines.map(line => line.event)).toEqual([
      'first.failure',
      'second.failure',
      'diagnostics.log-recovered',
    ]);
    expect(lines[2]).toMatchObject({ held: 2, lost: 0, error: health.error });
    expect(lines[2].unwritableForMs).toBeGreaterThanOrEqual(30 * SECOND);
    // Held lines keep the time they were recorded, not the time they landed.
    expect(lines[0].timestamp).toBe('2026-12-09T12:00:00.000Z');
    expect(lines[1].timestamp).toBe('2026-12-09T12:00:10.000Z');
    expect(diagnosticsLogHealth(logPath)).toBeNull();
  });

  it('drains each log at quit after writing suppression counts, even if another log stays blocked', () => {
    const blocked = path.join(directory, 'blocked');
    const recovered = path.join(directory, 'recovered');
    for (const dir of [blocked, recovered]) fs.writeFileSync(dir, '');
    const otherPath = path.join(blocked, 'other.jsonl');
    createDiagnosticsLog(otherPath)('other');
    const logPath = path.join(recovered, 'main.jsonl');
    const record = boundDiagnosticRecorder(createDiagnosticsLog(logPath), {
      perMinute: 1,
      perHour: 10,
      perDay: 100,
    });
    record('x');
    record('x');
    fs.rmSync(recovered);

    flushDiagnostics();
    expect(healthOf(otherPath).unwritten).toHaveLength(1);
    expect(diagnosticsLogHealth(logPath)).toBeNull();
    expect(read(logPath)).toMatchObject([
      { event: 'x' },
      { event: 'x.suppressing' },
      { event: 'x.suppressed', suppressed: 1 },
      { event: 'diagnostics.log-recovered', held: 3, lost: 0 },
    ]);

    fs.rmSync(blocked);
    flushDiagnostics();
    vi.advanceTimersByTime(MINUTE);
    expect(read(otherPath).map(line => line.event)).toEqual([
      'other',
      'diagnostics.log-recovered',
    ]);
    expect(read(logPath)).toHaveLength(4);
  });

  it('bounds the lines it holds in memory and counts the ones it let go', () => {
    const blocker = path.join(directory, 'logs');
    fs.writeFileSync(blocker, '');
    const logPath = path.join(blocker, 'main.jsonl');
    const record = createDiagnosticsLog(logPath);

    for (let n = 0; n < 150; n += 1) record('x', { n });

    const health = healthOf(logPath);
    expect(health.unwritten).toHaveLength(100);
    expect(health.lost).toBe(50);
    expect(JSON.parse(health.unwritten[0])).toMatchObject({ n: 50 });

    fs.rmSync(blocker);
    vi.advanceTimersByTime(MINUTE);
    const lines = read(logPath);
    expect(lines.at(-1)).toMatchObject({
      event: 'diagnostics.log-recovered',
      held: 100,
      lost: 50,
    });
    expect(lines).toHaveLength(101);
  });

  it('accounts for a partial drain and further overflow exactly once', () => {
    const blocker = path.join(directory, 'logs');
    fs.writeFileSync(blocker, '');
    const logPath = path.join(blocker, 'main.jsonl');
    const record = createDiagnosticsLog(logPath);
    for (let n = 0; n < 101; n++) record('x', { n });
    fs.rmSync(blocker);
    const append = fs.appendFileSync;
    vi.spyOn(fs, 'appendFileSync')
      .mockImplementationOnce(append)
      .mockImplementationOnce((file, data, options) => {
        append(file, String(data).slice(0, 10), options);
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      });
    vi.advanceTimersByTime(30 * SECOND);
    expect(read(logPath)).toEqual([expect.objectContaining({ n: 1 })]);
    expect(healthOf(logPath)).toMatchObject({ lost: 1, error: 'ENOSPC' });
    record('x', { n: 101 });
    record('x', { n: 102 });
    expect(healthOf(logPath).lost).toBe(2);

    vi.advanceTimersByTime(MINUTE);
    const lines = read(logPath);
    expect(lines.slice(0, -1).map(line => line.n)).toEqual([
      1,
      ...Array.from({ length: 100 }, (_, i) => i + 3),
    ]);
    expect(lines.at(-1)).toMatchObject({
      event: 'diagnostics.log-recovered',
      held: 101,
      lost: 2,
    });
    expect(diagnosticsLogHealth(logPath)).toBeNull();
  });

  it.each(['readSync', 'ftruncateSync'] as const)(
    'repairs a partial append before replay after %s failed',
    failedOperation => {
      const logPath = path.join(directory, 'main.jsonl');
      const record = createDiagnosticsLog(logPath);
      record('before');
      const append = fs.appendFileSync;
      vi.spyOn(fs, 'appendFileSync').mockImplementationOnce(
        (file, data, options) => {
          const line = Buffer.from(String(data));
          append(file, line.subarray(0, line.indexOf('é') + 1), options);
          throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        }
      );
      vi.spyOn(fs, failedOperation).mockImplementationOnce(() => {
        throw Object.assign(new Error('temporarily unavailable'), {
          code: 'EIO',
        });
      });

      record('partial', { text: 'é' });
      record('next');
      expect(healthOf(logPath).unwritten).toHaveLength(2);
      vi.advanceTimersByTime(30 * SECOND);

      expect(read(logPath)).toMatchObject([
        { event: 'before' },
        { event: 'partial', text: 'é' },
        { event: 'next' },
        { event: 'diagnostics.log-recovered', held: 2, lost: 0 },
      ]);
      expect(diagnosticsLogHealth(logPath)).toBeNull();
    }
  );

  it('does not lose or duplicate identical records when an uncertain complete line leaves the buffer', () => {
    const logPath = path.join(directory, 'main.jsonl');
    const record = createDiagnosticsLog(logPath);
    const append = fs.appendFileSync;
    vi.spyOn(fs, 'appendFileSync').mockImplementationOnce((...args) => {
      append(...args);
      throw new Error('close failed');
    });
    vi.spyOn(fs, 'readSync').mockImplementationOnce(() => {
      throw new Error('inspection failed');
    });
    for (let n = 0; n < 101; n++) record('same');
    expect(healthOf(logPath).lost).toBe(1);
    flushDiagnostics();

    const lines = read(logPath);
    expect(lines.filter(line => line.event === 'same')).toHaveLength(101);
    expect(lines.at(-1)).toMatchObject({
      event: 'diagnostics.log-recovered',
      held: 101,
      lost: 0,
    });
  });

  it('recognizes a complete recovery summary after its first inspection failed', () => {
    const blocker = path.join(directory, 'logs');
    fs.writeFileSync(blocker, '');
    const logPath = path.join(blocker, 'main.jsonl');
    const record = createDiagnosticsLog(logPath);
    record('x');
    fs.rmSync(blocker);
    const append = fs.appendFileSync;
    vi.spyOn(fs, 'appendFileSync')
      .mockImplementationOnce(append)
      .mockImplementationOnce((...args) => {
        append(...args);
        throw new Error('close failed');
      });
    vi.spyOn(fs, 'readSync').mockImplementationOnce(() => {
      throw new Error('inspection failed');
    });
    vi.advanceTimersByTime(30 * SECOND);
    expect(healthOf(logPath).unwritten).toHaveLength(0);
    flushDiagnostics();
    expect(read(logPath).map(line => line.event)).toEqual([
      'x',
      'diagnostics.log-recovered',
    ]);
    expect(diagnosticsLogHealth(logPath)).toBeNull();
  });

  it('retries a failed recovery summary even if every held line made it', () => {
    const blocker = path.join(directory, 'logs');
    fs.writeFileSync(blocker, '');
    const logPath = path.join(blocker, 'main.jsonl');
    const record = createDiagnosticsLog(logPath);
    record('x');
    fs.rmSync(blocker);
    const append = fs.appendFileSync;
    vi.spyOn(fs, 'appendFileSync')
      .mockImplementationOnce(append)
      .mockImplementationOnce(() => {
        throw new Error('cannot write');
      });
    vi.advanceTimersByTime(30 * SECOND);
    expect(healthOf(logPath).unwritten).toEqual([]);
    vi.advanceTimersByTime(30 * SECOND);
    expect(read(logPath).map(l => l.event)).toEqual([
      'x',
      'diagnostics.log-recovered',
    ]);
    expect(diagnosticsLogHealth(logPath)).toBeNull();
  });

  it('does not duplicate a complete line when append throws after writing it', () => {
    const logPath = path.join(directory, 'main.jsonl');
    const record = createDiagnosticsLog(logPath);
    const append = fs.appendFileSync;
    vi.spyOn(fs, 'appendFileSync').mockImplementationOnce((...args) => {
      append(...args);
      throw new Error('close failed');
    });
    record('x', { text: 'é' });
    vi.advanceTimersByTime(MINUTE);
    expect(read(logPath).map(l => l.event)).toEqual(['x']);
  });

  it('does not retry the disk for every record while the log is shut', () => {
    const blocker = path.join(directory, 'logs');
    fs.writeFileSync(blocker, '');
    const logPath = path.join(blocker, 'main.jsonl');
    const record = createDiagnosticsLog(logPath);
    record('x', { n: 0 });

    // The obstacle is gone, but the next attempt is not due yet.
    fs.rmSync(blocker);
    record('x', { n: 1 });
    expect(fs.existsSync(logPath)).toBe(false);

    vi.advanceTimersByTime(MINUTE);
    expect(read(logPath).map(line => line.n ?? line.event)).toEqual([
      0,
      1,
      'diagnostics.log-recovered',
    ]);
  });

  it('makes its directory again when it is removed under a running app', () => {
    const logs = path.join(directory, 'logs');
    const logPath = path.join(logs, 'main.jsonl');
    const record = createDiagnosticsLog(logPath);
    record('before');
    fs.rmSync(logs, { recursive: true });

    record('while-gone');
    expect(diagnosticsLogHealth(logPath)?.failingSince).not.toBeNull();
    vi.advanceTimersByTime(MINUTE);
    record('after');

    expect(read(logPath).map(line => line.event)).toEqual([
      'while-gone',
      'diagnostics.log-recovered',
      'after',
    ]);
  });

  it('never throws, whatever it is handed', () => {
    const record = createDiagnosticsLog(path.join(directory, 'main.jsonl'));
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => record('x', circular)).not.toThrow();
    expect(() => record('x', { big: BigInt(1) })).not.toThrow();
    expect(() =>
      record('x', {
        get trap(): never {
          throw new Error('a getter that throws');
        },
      })
    ).not.toThrow();
  });

  it('answers null for a log this process did not open', () => {
    expect(
      diagnosticsLogHealth(path.join(directory, 'other.jsonl'))
    ).toBeNull();
  });
});
