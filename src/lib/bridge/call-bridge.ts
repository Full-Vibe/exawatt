import {
  readBridgeTimeout,
  type BridgeTimeout,
} from '@exawatt/core/desktop-bridge';

/**
 * The renderer's one way to call main and learn how it ended (BUG-362).
 *
 * Preload sets deadlines by channel class, except for operator prompts.
 * `callBridge` turns the promise into one of three outcomes, so a
 * call site neither hand-rolls a deadline nor decides what a rejection
 * meant:
 *
 *     const outcome = await callBridge('pty.closeSession', () =>
 *       window.electron!.pty.closeSession(id)
 *     );
 *     if (outcome.status === 'answered') removeTab(id);
 *     else if (outcome.status === 'unanswered') showStillClosing(id);
 *     else showError(outcome.message);
 *
 * - `answered`: main's answer, in `value`.
 * - `failed`: main refused or threw. `message` is main's sentence without
 *   Electron's prefix.
 *   Recorded in `logs/main.jsonl` as `bridge.failed` with the label.
 * - `unanswered`: the deadline passed (or, for a channel that waits on the
 *   person and has none, never). Main may still finish the work. A call that
 *   changes state must not show this as "failed" or as an empty result:
 *   keep what is on screen, say it is still going, and re-read when the
 *   answer matters. Preload has already told main (`bridge.unanswered`), so
 *   nothing more is recorded here.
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
 * One `bridge.failed` line per failure, on its own budget in main: never
 * through the render-error door, whose allowance real render errors need.
 * It carries only the label, as a rejection can include user input.
 */
export function reportFailure(label: string): void {
  if (typeof window === 'undefined') return;
  try {
    void window.electron?.app
      ?.reportBridgeFailure?.({ label })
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
  const outcome = await settle(call);
  if (outcome.status === 'failed') reportFailure(label);
  return outcome;
}

async function settle<T>(call: () => Promise<T>): Promise<BridgeOutcome<T>> {
  try {
    return { status: 'answered', value: await call() };
  } catch (error) {
    let message: string;
    try {
      const timeout = readBridgeTimeout(error);
      if (timeout) return { status: 'unanswered', timeout };
      message = failureMessage(error);
    } catch {
      // An arbitrary rejection may have a throwing accessor or no toString.
      message = 'The request failed. Try again.';
    }
    return { status: 'failed', error, message };
  }
}

/** Only fixed labels, never paths, Project or Session ids. */
const failedReads = new Set<string>();

/**
 * A repeating read has the same outcomes as callBridge. Report only its
 * first failure until an answer restores it. Preload owns timeouts. On a
 * bad outcome keep the last good view and retry instead of substituting
 * an empty answer.
 */
export async function readBridge<T>(
  label: string,
  call: () => Promise<T>,
  /** A typed failure can arrive as a successful IPC reply. Keep its value. */
  accepted: (value: T) => boolean = () => true
): Promise<BridgeOutcome<T>> {
  let healthy = false;
  const outcome = await settle(async () => {
    const value = await call();
    healthy = accepted(value);
    return value;
  });
  if (outcome.status !== 'unanswered') noteReadHealth(label, healthy);
  return outcome;
}

/** A projection of several reads has its own failure run, independent of
 * which inputs answered. End the run only once the full projection succeeds. */
export function noteReadHealth(label: string, healthy: boolean): void {
  if (healthy) failedReads.delete(label);
  else if (!failedReads.has(label)) {
    failedReads.add(label);
    reportFailure(label);
  }
}

export function resetBridgeReadsForTests(): void {
  failedReads.clear();
}
