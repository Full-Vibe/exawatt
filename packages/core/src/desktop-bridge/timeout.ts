import type { DesktopBridgeRequestChannel } from './channels';

/**
 * The bridge's deadline (BUG-362). Every request goes through preload's
 * `invoke`, so the deadline applies to every caller. Preload runs sandboxed
 * and may import nothing but `electron`,
 * so it holds the channel table and the numbers itself, checked against the
 * types below; this module is what both sides share at run time: how a
 * timeout is spelled and how it is recognised.
 *
 * Only calls that wait for the operator have no deadline. A delayed timer
 * after suspension can restart the wait a bounded number of times. Main
 * never has to respond for the renderer to stop waiting.
 *
 * What a channel's class says about its handler in main:
 *
 * - `read`: answered from memory or one small local file.
 * - `write`: one local state change (a settings write, a ledger append).
 * - `probe`: main runs a bounded child command, scans a directory, reads a
 *   large file or captures a window.
 * - `process`: main starts, stops or drives a Session's process and waits
 *   for it to confirm.
 * - `long`: a network or Gateway call main itself does not bound, or
 *   several process steps in a row.
 * - `operator`: waits on the person (a native dialog, a system
 *   authorization prompt, the quit confirmation). No deadline: a folder
 *   picker can stay open for minutes, and giving up on it would answer for
 *   the operator.
 */
type BridgeChannelClass =
  | 'read'
  | 'write'
  | 'probe'
  | 'process'
  | 'long'
  | 'operator';

/** Every request channel's class. A channel without one fails `tsc`. */
export type BridgeChannelClasses = Readonly<
  Record<DesktopBridgeRequestChannel, BridgeChannelClass>
>;

/** Milliseconds per class; `operator` alone has none. */
export type BridgeClassDeadlines = Readonly<
  Record<Exclude<BridgeChannelClass, 'operator'>, number> & { operator: null }
>;

/** A request main did not answer before its channel's deadline. */
export interface BridgeTimeout {
  channel: DesktopBridgeRequestChannel;
  deadlineMs: number;
}

/**
 * A deadline reached in preload. Main compares the report's wall clock
 * with its own channel activity when it receives it.
 */
export interface BridgeUnansweredReport extends BridgeTimeout {
  at: number;
  suppressed: number;
}

/** A failed bridge call, without arguments or an untrusted error message. */
export interface BridgeFailureReport {
  label: string;
}

/**
 * Electron 43 copies Error across contextBridge, losing custom properties.
 * Its tests verify that a rejected Promise retains the message. Look for
 * the carrier within it because a copied error may also gain a prefix.
 * https://github.com/electron/electron/blob/v43.8.3/docs/api/context-bridge.md#parameter--error--return-type-support
 * https://github.com/electron/electron/blob/v43.8.3/spec/api-context-bridge.spec.ts#L329-L360
 */
export type BridgeTimeoutMessage =
  `No answer in time (bridge-timeout ${string} ${number})`;

export function bridgeTimeoutMessage(
  channel: DesktopBridgeRequestChannel,
  deadlineMs: number
): BridgeTimeoutMessage {
  return `No answer in time (bridge-timeout ${channel} ${deadlineMs})`;
}

const BRIDGE_TIMEOUT =
  /No answer in time \(bridge-timeout ([a-z][a-z-]*:[A-Za-z][A-Za-z-]*) (\d{1,9})\)$/;

/**
 * The timeout a rejected bridge call carries, or null when it was rejected
 * for any other reason. Unanswered is not failed: main may still finish the
 * work, so a caller that changed state must not report it as undone.
 */
export function readBridgeTimeout(error: unknown): BridgeTimeout | null {
  const message =
    typeof error === 'string'
      ? error
      : error && typeof error === 'object' && 'message' in error
        ? (error as { message: unknown }).message
        : null;
  if (typeof message !== 'string') return null;
  const match = BRIDGE_TIMEOUT.exec(message);
  if (!match) return null;
  return {
    channel: match[1] as DesktopBridgeRequestChannel,
    deadlineMs: Number(match[2]),
  };
}

/** True when a bridge call was rejected by its deadline, not by main. */
export function isBridgeTimeout(error: unknown): boolean {
  return readBridgeTimeout(error) !== null;
}
