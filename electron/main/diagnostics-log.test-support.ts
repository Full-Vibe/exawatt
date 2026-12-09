import type { DiagnosticFields, DiagnosticRecorder } from './diagnostics-log';

export interface RecordedDiagnostic {
  event: string;
  fields: DiagnosticFields;
}

/**
 * The test double for a `DiagnosticRecorder`. It can do what the real one
 * does and no more: take a line. It returns nothing and never throws, so a
 * test cannot pass on behaviour the log does not have.
 */
export function recordingDiagnostics(): {
  record: DiagnosticRecorder;
  lines: RecordedDiagnostic[];
  /** The event names, in the order they were recorded. */
  events: () => string[];
} {
  const lines: RecordedDiagnostic[] = [];
  return {
    lines,
    record: (event, fields = {}) => {
      lines.push({ event, fields });
    },
    events: () => lines.map(line => line.event),
  };
}

/**
 * A `schedule` the test fires by hand, for `boundDiagnosticRecorder` and
 * `createDiagnosticsLog`: nothing waits on the host's clock.
 */
export function manualSchedule(): {
  schedule: (run: () => void, ms: number) => () => void;
  /** Delays of the timers still waiting, in the order they were set. */
  pending: () => number[];
  /** Run every waiting timer once. */
  fire: () => void;
} {
  const waiting: Array<{ run: () => void; ms: number }> = [];
  return {
    schedule: (run, ms) => {
      const entry = { run, ms };
      waiting.push(entry);
      return () => {
        const index = waiting.indexOf(entry);
        if (index >= 0) waiting.splice(index, 1);
      };
    },
    pending: () => waiting.map(entry => entry.ms),
    fire: () => waiting.splice(0).forEach(entry => entry.run()),
  };
}
