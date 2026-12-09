import type { DesktopBridgeRequestChannel } from './channels';

/**
 * The bridge's deadline (BUG-362): no call from the renderer to main waits
 * for ever. Preload's `invoke` is the one door every request goes through, so
 * the deadline lives there and holds for every caller without its
 * cooperation. Preload runs sandboxed and may import nothing but `electron`,
 * so it holds the channel table and the numbers itself, checked against the
 * types below; this module is what both sides share at run time: how a
 * timeout is spelled and how it is recognised.
 *
 * What a channel's class says about its handler in main:
 *
 * - `read`: answered from memory or one small local file.
 * - `write`: one local state change (a settings write, a ledger append, a
 *   signal to a process).
 * - `probe`: main runs a bounded child command, scans a directory or captures
 *   a window; main's own command timeouts are 20 s or less.
 * - `process`: one start or one confirmed stop of Session processes.
 * - `long`: a documented long job: a network or Gateway call, or several
 *   process steps in a row.
 * - `operator`: waits on the person (a native dialog, a system prompt, the
 *   quit confirmation). No deadline: a folder picker can stay open for
 *   minutes, and giving up on it would answer for the operator.
 */
export type BridgeChannelClass =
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
 * How a timeout crosses into the page. Electron copies an Error over
 * `contextBridge` by its `message` alone: the docs promise that custom
 * properties are lost and that the message may gain a prefix, and promise
 * nothing for `name`. So the message is the whole carrier, and
 * `readBridgeTimeout` looks for the parenthesis anywhere in it.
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
  /\(bridge-timeout ([a-z][a-z-]*:[A-Za-z][A-Za-z-]*) (\d{1,9})\)/;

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
