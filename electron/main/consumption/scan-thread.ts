/**
 * Where a consumption pass runs (ENG-008): one worker thread per pass.
 *
 * A thread, not a child process, because its lifetime is then the app's own:
 * however Exawatt ends, SIGHUP and SIGKILL included, no scan outlives it and
 * there is no exit hook to miss. One per pass, because a pass keeps nothing
 * between runs, so the memory a cold scan needs goes back with its thread.
 */
import * as path from 'path';
import { Worker } from 'worker_threads';
import {
  consumptionPassFailure,
  type ConsumptionPassFailure,
  type ConsumptionPassMessage,
  type ConsumptionPassRequest,
} from '@exawatt/core';

/**
 * One running pass, wherever it runs: the ordered message stream of
 * `runConsumptionPass`, every result and then exactly one `end`.
 */
export interface ConsumptionPassChannel {
  onMessage(listener: (message: ConsumptionPassMessage) => void): void;
  /** Ask the pass to stop at its next chunk or file boundary. */
  cancel(): void;
  /** Release the pass's thread once its stream has ended. */
  close(): void;
}

export type ConsumptionPassLauncher = (
  request: ConsumptionPassRequest
) => ConsumptionPassChannel;

/** The pass's entry, beside this module in the form this module runs in. */
const PASS_THREAD_ENTRY = path.join(
  __dirname,
  `scan-worker${path.extname(__filename)}`
);

/**
 * The production launcher. A thread that ends without ending its stream (it
 * could not load, threw, ran out of memory, exited) ends it here with the
 * reason, so the service never waits on a pass that is gone. What it posted
 * before that is delivered first: Node drains the port before it reports the
 * exit, which is why the exit ends the stream and a throw does not.
 */
export function launchPassThread(
  request: ConsumptionPassRequest,
  entry: string = PASS_THREAD_ENTRY
): ConsumptionPassChannel {
  const worker = new Worker(entry, { workerData: request, name: 'usage-scan' });
  const listeners: ((message: ConsumptionPassMessage) => void)[] = [];
  let ended = false;
  const deliver = (message: ConsumptionPassMessage) => {
    if (ended) return;
    ended = message.kind === 'end';
    for (const listener of listeners) listener(message);
  };
  const died = (failure: ConsumptionPassFailure) =>
    deliver({ kind: 'end', sources: [], failure });
  worker.on('message', deliver);
  // A result that could not cross is a result lost, and the watermark behind
  // it would certify samples main never saw. Nothing after it may be merged.
  worker.on('messageerror', error => died(consumptionPassFailure(error)));
  // A throw arrives on another channel than the results and can overtake them,
  // so it only names the failure; the exit that follows it ends the stream.
  let thrown: ConsumptionPassFailure | null = null;
  worker.on('error', error => {
    thrown = consumptionPassFailure(error);
  });
  worker.on('exit', code =>
    died(thrown ?? { name: 'UsageScanThreadExit', code: String(code) })
  );
  return {
    onMessage: listener => {
      listeners.push(listener);
    },
    cancel: () => worker.postMessage('cancel'),
    close: () => void worker.terminate(),
  };
}
