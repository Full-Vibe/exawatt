import type { DiagnosticRecorder } from './diagnostics-log';
import { createRecoveryBudget, RECOVERY_BUDGET } from './process-recovery';
import type { RendererServerHealth } from './renderer-server';

/**
 * Supervision of the renderer by what the window can load, not only by
 * which processes are alive (BUG-365).
 *
 * `process-recovery.ts` brings back a renderer or a renderer server that
 * died. Neither covers a server that is alive and no longer answers, a
 * reload that fails, or a load that never finishes: no process exits, so
 * nothing fired, and the operator was left with a blank window, no prompt
 * and no record.
 *
 * This watch hears three things from the composition root: a main-frame
 * load that failed, a window still loading past its deadline, and the host
 * waking. On each it asks the server whether it is serving
 * (`RendererServer.health`) and acts on the answer:
 *
 * - **serving**: a failed load is reloaded; a slow one is left to finish.
 * - **not answering**: the server is replaced on its port and the window
 *   reloaded.
 * - **down or starting**: the exit supervisor already owns it, and reloads
 *   the window when the server is back. Nothing is done twice.
 * - **not started** (development): the failure is shown.
 *
 * Automatic attempts share one budget. When it is spent, or a replacement
 * fails, the window shows the launch screen's failure state with the
 * reason and its Try Again, which comes back here as `retry`. Nothing runs
 * during shutdown. If the app stays open, resume any recovery the same
 * document still needs. Every step is recorded.
 */

/** What the failure screen says. */
interface RendererFailureNotice {
  /** Chromium's error, the server's state or the restart's failure. */
  reason: string;
}

interface RendererHealthDependencies {
  record: DiagnosticRecorder;
  /** True once shutdown is past confirmation: nothing restarts from then on. */
  isQuitting: () => boolean;
  health: () => Promise<RendererServerHealth>;
  /** Ends the server that does not answer and starts another on its port. */
  replace: () => Promise<unknown>;
  /** Loads the workspace in the window, whatever it shows now. */
  openWorkspace: () => void;
  /** Shows the launch screen's failure state. */
  showFailure: (failure: RendererFailureNotice) => void;
  now?: () => number;
}

type Cause = 'load-failed' | 'load-stalled' | 'wake' | 'retry';

interface RendererHealthWatch {
  /** A workspace load failed. */
  loadFailed(details: { errorCode: number; errorDescription: string }): void;
  /** The window has been loading past its deadline. */
  loadStalled(details: { waitedMs: number }): void;
  /** The host woke. */
  woke(): void;
  /** The operator asked to try again from the failure screen or the menu. */
  retry(): void;
  /** A new main-frame navigation, renderer death or window close. */
  navigationReset(): void;
  /** Shutdown returned to idle without exiting. */
  shutdownCancelled(): void;
}

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export function createRendererHealthWatch(
  deps: RendererHealthDependencies
): RendererHealthWatch {
  const budget = createRecoveryBudget(RECOVERY_BUDGET, deps.now ?? Date.now);
  // A wake or a stall can end with no action. A failure or operator retry
  // arriving behind one still needs a response. Keep just the most urgent
  // request and discharge it when we open the workspace.
  let examining = false;
  let navigation = 0;
  let queued: { cause: Cause; run: () => void } | null = null;
  function queue(cause: Cause, run: () => void) {
    if (
      !queued ||
      cause === 'retry' ||
      (cause === 'load-failed' && queued.cause !== 'retry')
    ) {
      queued = { cause, run };
    }
  }
  function resume() {
    if (examining || !queued || deps.isQuitting()) return;
    const next = queued;
    queued = null;
    next.run();
  }
  function openWorkspace() {
    queued = null;
    deps.openWorkspace();
  }

  async function examine(
    cause: Cause,
    fields: Record<string, unknown>,
    reason: string
  ): Promise<void> {
    const probe = () => void examine(cause, fields, reason);
    if (examining) {
      if (cause === 'retry' || cause === 'load-failed') queue(cause, probe);
      return;
    }
    if (deps.isQuitting()) {
      queue(cause, probe);
      return;
    }
    const startedOn = navigation;
    // A probe's answer may be stale when shutdown returns to idle. Ask
    // again then. A replacement already completed only owes its result.
    function interrupted(again: () => void = probe) {
      if (navigation !== startedOn) return true;
      if (!deps.isQuitting()) return false;
      queue(cause, again);
      return true;
    }
    examining = true;
    try {
      const server = await deps.health();
      if (interrupted()) return;
      const report = (action: string) => {
        // A wake that finds the server serving is not news.
        if (cause === 'wake' && action === 'none') return;
        deps.record(`renderer.${cause}`, { ...fields, server, action });
      };
      // The operator asked: that is a new budget, as it is for recovery.
      if (cause === 'retry') budget.reset();

      const exitOwned = server === 'down' || server === 'starting';
      // An operator's retry is not left waiting on a supervisor that may
      // have stopped trying: a replacement joins any start in flight.
      if (exitOwned && cause !== 'retry') {
        report('none');
        return;
      }
      if (server === 'not-answering' || exitOwned) {
        if (!budget.spend()) {
          report('show');
          deps.showFailure({ reason: 'The local server stopped answering' });
          return;
        }
        report('replace');
        try {
          await deps.replace();
        } catch (error) {
          deps.record('renderer-server.replace-failed', {
            message: messageOf(error),
          });
          const show = () => deps.showFailure({ reason: messageOf(error) });
          if (!interrupted(show)) show();
          return;
        }
        deps.record('renderer-server.replaced', { after: cause });
        if (!interrupted(openWorkspace)) openWorkspace();
        return;
      }
      // Serving, or nothing of ours to ask (development).
      if (cause === 'retry') {
        report('open');
        openWorkspace();
      } else if (cause === 'load-failed') {
        if (server === 'serving' && budget.spend()) {
          report('reload');
          openWorkspace();
        } else {
          report('show');
          deps.showFailure({ reason });
        }
      } else {
        report('none');
      }
    } catch (error) {
      deps.record('renderer.health-check-failed', {
        cause,
        message: messageOf(error),
      });
      if (!interrupted() && (cause === 'retry' || cause === 'load-failed')) {
        deps.showFailure({ reason: 'The local server could not be checked.' });
      }
    } finally {
      examining = false;
      resume();
    }
  }

  return {
    loadFailed: details =>
      void examine(
        'load-failed',
        details,
        `The workspace did not load (${details.errorDescription || details.errorCode})`
      ),
    loadStalled: details => void examine('load-stalled', details, ''),
    woke: () => void examine('wake', {}, ''),
    retry: () => void examine('retry', {}, ''),
    navigationReset() {
      navigation += 1;
      queued = null;
    },
    shutdownCancelled: resume,
  };
}
