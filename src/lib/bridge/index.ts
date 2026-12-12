/**
 * The renderer's owner for calls to Electron main (BUG-362): `callBridge`
 * for the outcome of one call, `readBridge` for a read that repeats (a
 * poll, a background refresh), `usePendingAction` for a control that is
 * disabled while its call is pending. Each is documented where it is
 * defined, with one example.
 */
export {
  callBridge,
  readBridge,
  reportFailure,
  noteReadHealth,
  type BridgeOutcome,
} from './call-bridge';
export {
  usePendingAction,
  type PendingActionOutcome,
} from './use-pending-action';
export { readRetry } from './read-retry';
