import { describe, expect, it } from 'vitest';
import { MAX_FEEDBACK_CONTEXT_BYTES } from '@/lib/feedback/contract';
import {
  resolveQuickDiagnostics,
  withDiagnostics,
} from './quick-capture-payload';
import type { DiagnosticsReport } from '@exawatt/core/desktop-bridge';

const REPORT: DiagnosticsReport = {
  reportVersion: 1,
  generatedAt: '2026-08-14T12:00:00.000Z',
  app: {
    version: '0.1.10',
    sha: 'abc123',
    branch: 'master',
    delivery: 'signed',
    packaged: true,
    installPath: '/Applications/Exawatt.app',
  },
  system: {
    platform: 'darwin',
    arch: 'arm64',
    osRelease: '15.0',
    electron: '43.1.0',
    node: '24.18.0',
    locale: 'en-US',
  },
  update: { phase: 'error' },
  session: { signedIn: true, liveSessions: 1 },
  logs: [],
};

const BASE = { schemaVersion: 1, url: 'http://127.0.0.1:5000/workspace' };

describe('resolveQuickDiagnostics', () => {
  it('attaches on a Bug when the toggle is on', () => {
    expect(resolveQuickDiagnostics('bug', true, REPORT)).toBe(REPORT);
  });

  it('never attaches on a kind whose chip is not rendered', () => {
    // The regression: the toggle survives a kind change, so reading it alone
    // sent the bundle with no affordance on screen.
    for (const kind of ['general', 'idea'] as const) {
      expect(resolveQuickDiagnostics(kind, true, REPORT)).toBeNull();
    }
  });

  it('does not attach when the toggle is off', () => {
    expect(resolveQuickDiagnostics('bug', false, REPORT)).toBeNull();
  });

  it('does not attach when no report was collected', () => {
    expect(resolveQuickDiagnostics('bug', true, null)).toBeNull();
  });
});

describe('withDiagnostics', () => {
  const bytes = (value: unknown) =>
    new TextEncoder().encode(JSON.stringify(value)).byteLength;

  it('returns the base context untouched when there is nothing to attach', () => {
    expect(withDiagnostics(BASE, null)).toEqual({
      context: BASE,
      details: 'none',
    });
  });

  it('attaches a report that fits the intake cap', () => {
    const out = withDiagnostics(BASE, REPORT);
    expect(out.details).toBe('included');
    expect(out.context.diagnostics).toBe(REPORT);
  });

  // BUG-356 (8.3): the user chose to include app details. An over-size report
  // used to vanish from the submission with nothing said.
  it('trims older log lines to fit, keeps the newest, and says so in the report', () => {
    const line = (index: number) => ({ index, pad: 'p'.repeat(2_000) });
    const oversized: DiagnosticsReport = {
      ...REPORT,
      logs: [
        { name: 'updater.jsonl', present: true, lines: [{ only: 'line' }] },
        {
          name: 'main.jsonl',
          present: true,
          lines: Array.from({ length: 40 }, (_unused, index) => line(index)),
        },
      ],
    };
    const out = withDiagnostics(BASE, oversized);
    const sent = out.context.diagnostics as DiagnosticsReport;
    const noisy = sent.logs[1];

    expect(out.details).toBe('trimmed');
    expect(bytes(out.context)).toBeLessThanOrEqual(MAX_FEEDBACK_CONTEXT_BYTES);
    expect(noisy.lines.length).toBeGreaterThan(0);
    expect(noisy.lines.length).toBeLessThan(40);
    expect(noisy.lines.at(-1)).toEqual(line(39));
    expect(noisy.truncated).toBe(true);
    expect(sent.logs[0].lines).toEqual([{ only: 'line' }]);
    expect(sent.notes?.length).toBe(1);
    // The collected report the composer still shows is not rewritten.
    expect(oversized.logs[1].lines).toHaveLength(40);
    expect(oversized.notes).toBeUndefined();
  });

  it('reports details that cannot fit at any size as omitted, never as included', () => {
    const crowded = { ...BASE, url: 'u'.repeat(MAX_FEEDBACK_CONTEXT_BYTES) };
    const out = withDiagnostics(crowded, {
      ...REPORT,
      logs: [{ name: 'auth.jsonl', present: true, lines: [{ a: 1 }] }],
    });
    expect(out).toEqual({ context: crowded, details: 'omitted' });
  });

  it('keeps the surviving context under the cap in every case', () => {
    const oversized = {
      ...REPORT,
      logs: [
        {
          name: 'auth.jsonl',
          present: true,
          lines: [{ pad: 'p'.repeat(MAX_FEEDBACK_CONTEXT_BYTES * 2) }],
        },
      ],
    };
    const out = withDiagnostics(BASE, oversized);
    expect(out.details).toBe('trimmed');
    expect(bytes(out.context)).toBeLessThanOrEqual(MAX_FEEDBACK_CONTEXT_BYTES);
  });
});
