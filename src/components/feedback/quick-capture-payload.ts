import { MAX_FEEDBACK_CONTEXT_BYTES } from '@/lib/feedback/contract';
import type { QuickFeedbackKind } from './quick-feedback-events';
import type { DiagnosticsReport } from '@exawatt/core/desktop-bridge';

/**
 * What actually rides along with a quick-capture submission (ENG-025 F5).
 *
 * This is policy, not rendering, so it lives outside the provider: both rules
 * below are invariants a reviewer should be able to check in one place, and
 * neither is testable while it is inlined in a React callback.
 */

/**
 * Diagnostics attach only when the chip that announces them is on screen.
 *
 * The bar renders that chip on `kind === 'bug'` alone, while the toggle is
 * separate state that survives a kind change. Reading the toggle by itself
 * therefore sent the bundle on a General report with no affordance visible.
 * Nothing leaves the machine while its indicator is hidden, so this predicate
 * has to match the bar's render condition exactly.
 */
export function resolveQuickDiagnostics(
  kind: QuickFeedbackKind,
  attach: boolean,
  report: DiagnosticsReport | null
): DiagnosticsReport | null {
  if (kind !== 'bug' || !attach) return null;
  return report;
}

/** What became of the app details the user chose to include. */
export type DiagnosticsFit =
  /** None were chosen, so the context is the base alone. */
  | 'none'
  | 'included'
  /** Older log lines were dropped to fit, and the report's `notes` say so. */
  | 'trimmed'
  /** They cannot fit at any size. The caller must not send as if they had. */
  | 'omitted';

function byteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

/**
 * Fit the chosen app details into the intake's context cap.
 *
 * The report's own ceiling lives in the main process and this cap lives in
 * `@/lib/feedback/contract`; nothing structurally ties them together, and the
 * base context shares the cap. The intake rejects a WHOLE submission whose
 * context is over the cap, so an over-size report cannot simply ride along.
 *
 * The user chose "Include app details", so the answer is to trim, not to drop
 * them silently (BUG-356): older log lines go first, from the longest log,
 * exactly as main trims its own report, and the report's `notes` say what was
 * dropped. The newest lines are the ones a bug report is about. Only when the
 * details cannot fit with no log lines at all are they left out, and that is
 * reported as `omitted` so the caller can tell the user instead of sending a
 * report that looks like it carries them.
 */
export function withDiagnostics(
  base: Record<string, unknown>,
  diagnostics: DiagnosticsReport | null
): { context: Record<string, unknown>; details: DiagnosticsFit } {
  if (!diagnostics) return { context: base, details: 'none' };
  const whole = { ...base, diagnostics };
  if (byteLength(whole) <= MAX_FEEDBACK_CONTEXT_BYTES) {
    return { context: whole, details: 'included' };
  }
  const logs = diagnostics.logs.map(log => ({ ...log, lines: [...log.lines] }));
  const fitted = (dropped: number) => ({
    ...base,
    diagnostics: {
      ...diagnostics,
      logs,
      notes: [
        ...(diagnostics.notes ?? []),
        `Dropped ${dropped} older log line(s) to fit the feedback report.`,
      ],
    } satisfies DiagnosticsReport,
  });
  let dropped = 0;
  for (;;) {
    const widest = logs.reduce<(typeof logs)[number] | null>(
      (worst, log) =>
        log.lines.length > (worst?.lines.length ?? 0) ? log : worst,
      null
    );
    if (!widest) return { context: base, details: 'omitted' };
    widest.lines.shift();
    widest.truncated = true;
    dropped += 1;
    const candidate = fitted(dropped);
    if (byteLength(candidate) <= MAX_FEEDBACK_CONTEXT_BYTES) {
      return { context: candidate, details: 'trimmed' };
    }
  }
}
