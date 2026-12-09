import {
  readBridgeTimeout,
  type BridgeTimeout,
} from '@exawatt/core/desktop-bridge';

/**
 * The renderer's one way to call main and learn how it ended (BUG-362).
 *
 * Every `window.electron` request has a deadline in preload, by channel
 * class. `callBridge` turns the promise into one of three outcomes and
 * reports the two bad ones to `logs/main.jsonl`, so a call site neither
 * hand-rolls a deadline nor decides what a rejection meant:
 *
 *     const outcome = await callBridge('pty.closeSession', () =>
 *       window.electron!.pty.closeSession(id)
 *     );
 *     if (outcome.status === 'answered') removeTab(id);
 *     else if (outcome.status === 'unanswered') showStillClosing(id);
 *     else showError(outcome.message);
 *
 * - `answered`: main's answer, in `value`.
 * - `failed`: main refused or threw. Nothing happened beyond what the
 *   message says; `message` is main's sentence without Electron's prefix.
 * - `unanswered`: the deadline passed (or, for a channel that waits on the
 *   person and has none, never). Main may still finish the work. A call that
 *   changes state must not show this as "failed" or as an empty result:
 *   keep what is on screen, say it is still going, and re-read when the
 *   answer matters.
 *
 * The promise `callBridge` returns never rejects, and a `call` that throws
 * before it returns a promise (a missing bridge member) is `failed`.
 */
export type BridgeOutcome<T> =
  | { status: 'answered'; value: T }
  | { status: 'failed'; error: unknown; message: string }
  | { status: 'unanswered'; timeout: BridgeTimeout };

const REMOTE_PREFIX = /^Error invoking remote method '[^']*': (?:\w*Error: )?/;

function failureMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(REMOTE_PREFIX, '');
}

/**
 * One line per bad outcome through the render-error door, which is bounded
 * in main. It names the call by `label` and the bridge's own words; no
 * argument and no answer is ever part of it.
 */
function report(label: string, outcome: BridgeOutcome<unknown>): void {
  if (typeof window === 'undefined' || outcome.status === 'answered') return;
  const detail =
    outcome.status === 'unanswered'
      ? `${outcome.timeout.channel} after ${outcome.timeout.deadlineMs} ms`
      : outcome.message.slice(0, 300);
  try {
    void window.electron?.app
      ?.reportRenderError?.({
        kind: 'error',
        message: `Bridge call ${outcome.status}: ${label}. ${detail}`,
        stack: null,
        source: 'bridge',
        pathname: window.location.pathname,
      })
      ?.catch(() => undefined);
  } catch {
    // The report is a courtesy; the caller's outcome is the contract.
  }
}

/**
 * Runs one bridge call. `label` names the call in the log: a short fixed
 * name such as `pty.closeSession`, never text the user typed.
 */
export async function callBridge<T>(
  label: string,
  call: () => Promise<T>
): Promise<BridgeOutcome<T>> {
  let outcome: BridgeOutcome<T>;
  try {
    outcome = { status: 'answered', value: await call() };
  } catch (error) {
    const timeout = readBridgeTimeout(error);
    outcome = timeout
      ? { status: 'unanswered', timeout }
      : { status: 'failed', error, message: failureMessage(error) };
  }
  report(label, outcome);
  return outcome;
}
