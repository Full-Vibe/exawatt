/**
 * The renderer's owner for calls to Electron main (BUG-362): `callBridge`
 * for the outcome of one call, `usePendingAction` for a control that is
 * disabled while its call is pending. Both are documented where they are
 * defined, with one example each.
 */
export { callBridge, type BridgeOutcome } from './call-bridge';
export {
  usePendingAction,
  type PendingActionOutcome,
} from './use-pending-action';
