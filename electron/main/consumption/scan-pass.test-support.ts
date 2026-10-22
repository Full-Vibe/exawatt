import { MessageChannel } from 'worker_threads';
import {
  runConsumptionPass,
  type ConsumptionFileSystem,
  type ConsumptionPassMessage,
} from '@exawatt/core';
import { NodeConsumptionFileSystem } from '@exawatt/core/server';
import type { ConsumptionPassLauncher } from './scan-thread';

/**
 * A pass on the test's own thread, for tests that need a filesystem double:
 * a double's functions cannot cross into a worker. Everything else is the
 * worker's boundary as it is: the request and every message are
 * structured-cloned across real `MessageChannel`s, arrive asynchronously and
 * in order, and a cancel is a message the pass sees on a later turn. Only
 * the thread differs, so the production launcher's own test is the one that
 * proves where the pass runs.
 */
export function inThreadPassLauncher(
  fileSystem: ConsumptionFileSystem = new NodeConsumptionFileSystem({
    maxFiles: 50_000,
  })
): ConsumptionPassLauncher {
  return request => {
    const messages = new MessageChannel();
    const control = new MessageChannel();
    const signal = { aborted: false };
    control.port2.on('message', () => {
      signal.aborted = true;
    });
    void runConsumptionPass(
      fileSystem,
      structuredClone(request),
      message => messages.port2.postMessage(message),
      signal
    );
    return {
      onMessage: listener => {
        messages.port1.on('message', (message: ConsumptionPassMessage) =>
          listener(message)
        );
      },
      cancel: () => control.port1.postMessage('cancel'),
      close: () => {
        messages.port1.close();
        control.port1.close();
      },
    };
  };
}
