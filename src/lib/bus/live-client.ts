/**
 * The Live `BusClient`: this machine's bus, through the `bus` namespace the
 * preload exposes (ENG-029 B1, packet P3). When the namespace is absent (a
 * web browser, or a desktop build from before the bus) every read reports
 * `unavailable`, never an empty list.
 */
import { callBridge, readBridge } from '@/lib/bridge';
import { refusedSend, type BusClient, type BusReadResult } from './client';
import type { DesktopBridge } from '@exawatt/core/desktop-bridge';
import type { BusLedgerRead } from '@exawatt/core';

/** The preload's `bus` namespace (`DesktopBusApi`). */
export type BusBridge = NonNullable<DesktopBridge['bus']>;

/** Why there is no bus here, in one line the operator can act on. */
function missingBusReason(): string {
  return typeof window !== 'undefined' && window.electron
    ? 'This version of Exawatt does not carry agent messages yet.'
    : 'Agent messages are in the Exawatt desktop app.';
}

function bridgeOf(): BusBridge | null {
  if (typeof window === 'undefined') return null;
  return window.electron?.bus ?? null;
}

async function read(
  label: string,
  load: () => Promise<BusLedgerRead>
): Promise<BusReadResult> {
  const outcome = await readBridge(label, load, result => result.ok);
  if (outcome.status === 'answered') return outcome.value;
  return {
    ok: false,
    reason:
      outcome.status === 'unanswered'
        ? 'The message log took too long to respond.'
        : outcome.message,
  };
}

/**
 * `resolve` is read on every call rather than once, so a client created before
 * preload finished (or a test that installs a bridge later) sees the bridge
 * that exists at the moment of the call.
 */
export function createLiveBusClient(
  resolve: () => BusBridge | null = bridgeOf
): BusClient {
  return {
    kind: 'live',
    unavailableReason() {
      return resolve() ? null : missingBusReason();
    },
    async list(projectId) {
      const bridge = resolve();
      if (!bridge)
        return { ok: false, unavailable: true, reason: missingBusReason() };
      return read('bus.list', () => bridge.list(projectId));
    },
    async thread(projectId, a, b) {
      const bridge = resolve();
      if (!bridge)
        return { ok: false, unavailable: true, reason: missingBusReason() };
      return read('bus.thread', () => bridge.thread(projectId, a, b));
    },
    async send(request) {
      const bridge = resolve();
      if (!bridge) return refusedSend(missingBusReason());
      const outcome = await callBridge('bus.send', () => bridge.send(request));
      if (outcome.status === 'answered') return outcome.value;
      return refusedSend(
        outcome.status === 'unanswered'
          ? 'Check the conversation before sending again. Delivery is unconfirmed.'
          : outcome.message
      );
    },
    subscribe(listener) {
      const bridge = resolve();
      if (!bridge) return () => {};
      return bridge.onMessage(listener);
    },
  };
}
