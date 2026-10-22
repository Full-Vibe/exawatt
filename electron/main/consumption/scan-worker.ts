/**
 * The consumption pass's own thread (ENG-008).
 *
 * `launchPassThread` starts one of these per pass with the pass's request as
 * `workerData`, and every read and every parse of the harness corpora happens
 * here. Main's thread only merges the bounded messages this posts, so a first
 * pass over gigabytes of history cannot hold main's event loop, whatever the
 * corpus size.
 *
 * Written as CommonJS that Node can run straight from this source (only
 * erasable type syntax, `require` rather than `import`), so the tests start
 * the same file the app ships, compiled or not. It loads `@exawatt/core`
 * through the package's CommonJS build, exactly as Electron main does.
 */
(function runPassThread() {
  const { parentPort, workerData } =
    require('node:worker_threads') as typeof import('node:worker_threads');
  const { runConsumptionPass } =
    require('@exawatt/core') as typeof import('@exawatt/core');
  const { NodeConsumptionFileSystem } =
    require('@exawatt/core/server') as typeof import('@exawatt/core/server');

  const port = parentPort!;
  const signal = { aborted: false };
  port.on('message', (message: unknown) => {
    if (message === 'cancel') signal.aborted = true;
  });
  void runConsumptionPass(
    new NodeConsumptionFileSystem({ maxFiles: 50_000 }),
    workerData as import('@exawatt/core').ConsumptionPassRequest,
    message => port.postMessage(message),
    signal
    // Closing the port ends the thread by itself; the launcher's `close` is
    // for a pass that is still running.
  ).finally(() => port.close());
})();
