import path from 'path';
import {
  appCrashFromChildProcessGone,
  appCrashFromMainException,
  appCrashFromRenderProcessGone,
  queueMainAnalyticsEvent,
} from './analytics-bridge';
import { configureJsonStoreDiagnostics } from './atomic-json-file';
import {
  createDiagnosticsLog,
  type DiagnosticRecorder,
} from './diagnostics-log';
import { recordChildProcessGone } from './process-recovery';
import {
  MainThreadStallTrace,
  STALL_LOG_MAX_BYTES,
  installMainThreadStallTrace,
} from './main-thread-stall-trace';
import {
  configureLoginShellScratchDir,
  observedShellStartupArtifacts,
  prepareLoginShellScratchDir,
} from './pty/login-shell';
import {
  configureLoginEnvironmentDiagnostics,
  warmHarnessEnvironment,
} from './pty/harness-homes';
import {
  UnhandledRejectionTrace,
  installUnhandledRejectionTrace,
} from './unhandled-rejection-trace';

/**
 * Main-process diagnostics: `logs/main.jsonl`, bounded and rotated, alongside
 * `updater.jsonl` / `auth.jsonl` / `summarizer.jsonl`. Opening never throws:
 * instrumentation must never keep the app from booting. A log that cannot be
 * written keeps its newest lines in memory, tries again, and says so
 * (`createDiagnosticsLog`, `diagnosticsLogHealth`).
 *
 * ## What a worst day writes (BUG-360)
 *
 * Rotation bounds the disk whatever the sources do: at most two generations
 * of `STALL_LOG_MAX_BYTES`, 512 KB. The budgets decide something else: how
 * much of those 512 KB one looping source can take from the others. Every
 * budget refills, so the number that matters is a day at the ceiling, with
 * each line at its largest (strings are cut at 400 characters):
 *
 *   main.stall                     120 a day x 1.04 KB = 125 KB
 *   main.unhandled-rejection       120 a day x 1.0 KB  = 120 KB
 *   renderer.error-boundary        120 a day x 1.5 KB  = 180 KB
 *   renderer.error                 120 a day x 1.5 KB  = 180 KB
 *   renderer.unhandled-rejection   120 a day x 1.5 KB  = 180 KB
 *   child / renderer / renderer-server deaths
 *                              3 x 240 a day x 0.2 KB  = 145 KB
 *   delegation.turn-reclaimed      240 a day x 0.25 KB =  60 KB
 *
 * plus at most a few dozen `.suppressed` summary lines per source. One
 * source alone tops out at about a third of what rotation keeps, so it
 * cannot push a day of the others out. All of them at the ceiling at once
 * write about 1 MB, which turns the two generations over twice: the log
 * then holds the last half day, and every stretch that was dropped is named
 * in a summary line inside it. The run-long budgets these replace wrote less
 * on such a day and then nothing for the rest of the run.
 *
 * Sources that write straight to this log are one line per rare event and
 * have no budget. One that can repeat belongs behind
 * `boundDiagnosticRecorder`.
 *
 * For scale, the operator's 256 KB file on 2026-12-09 held seven weeks.
 */
export function openMainDiagnostics(userDataPath: string): DiagnosticRecorder {
  return createDiagnosticsLog(
    path.join(userDataPath, 'logs', 'main.jsonl'),
    STALL_LOG_MAX_BYTES
  );
}

/**
 * The operator's shell startup runs in an Exawatt-owned scratch directory, not
 * in his Projects (incident `0006`). Because Exawatt owns that directory it can
 * also SEE what the startup writes, which is the finding the incident wanted:
 * the files are named in the diagnostics log instead of being discovered as
 * mystery junk in a repository. One observation per run, well after launch.
 */
function watchShellStartupArtifacts(
  userDataPath: string,
  record: DiagnosticRecorder
): void {
  configureLoginShellScratchDir(path.join(userDataPath, 'shell-startup'));
  // A login shell that cannot say where the harnesses keep their state is
  // named here, once per run of failures.
  configureLoginEnvironmentDiagnostics(record);
  void prepareLoginShellScratchDir()
    .then(() => {
      // Learn the login environment now, in the prepared scratch directory,
      // so no launch or catalog read is the one that waits for it.
      void warmHarnessEnvironment().catch(() => {});
      const timer = setTimeout(() => {
        void observedShellStartupArtifacts()
          .then(names => {
            if (names.length === 0) return;
            record('shell.startup.writes-files', { names });
          })
          .catch(() => {});
      }, 90_000);
      timer.unref?.();
    })
    .catch(() => {});
}

/** The standing instrumentation, installed once Electron is ready. */
export function installMainInstrumentation(
  userDataPath: string,
  record: DiagnosticRecorder,
  power: { on(event: 'suspend' | 'resume', listener: () => void): unknown }
): void {
  configureJsonStoreDiagnostics(record);
  // Standing main-thread instrumentation: the next beachball records itself.
  // Started before the window so a stall during startup is captured too.
  const stallTrace = installMainThreadStallTrace(
    new MainThreadStallTrace({ record })
  );
  power.on('suspend', () => stallTrace.suspend());
  power.on('resume', () => stallTrace.resume());
  // A rejection nobody awaited used to end as a console line the packaged
  // app does not keep (BUG-129 main half, BUG-146). Bounded and rate-limited
  // like the stall trace; it records, it never recovers.
  installUnhandledRejectionTrace(new UnhandledRejectionTrace({ record }));
  watchShellStartupArtifacts(userDataPath, record);
}

/** Chromium's account of a helper that went away (`child-process-gone`). */
interface ChildProcessGone {
  type: string;
  reason: string;
  exitCode: number;
  serviceName?: string;
  name?: string;
}

interface ProcessDeathApp {
  getVersion(): string;
  on(
    event: 'render-process-gone',
    listener: (
      event: unknown,
      webContents: unknown,
      details: { reason: string }
    ) => void
  ): unknown;
  on(
    event: 'child-process-gone',
    listener: (event: unknown, details: ChildProcessGone) => void
  ): unknown;
}

/**
 * Every app-level process-death listener, in one place. Each death is
 * recorded to `logs/main.jsonl` (BUG-223) and counted as `app_crashed`
 * (ENG-030 OS1.5b). A renderer's own death is recorded by its window's
 * recovery, which knows what it did about it; the per-window listener lives
 * with the window.
 *
 * A helper one of our modules stopped on purpose is not a death. Its owner
 * says so (`endedOnRequest`) and records the stop itself: the packaged
 * renderer server exits 143 when stopped, which Chromium reports as an
 * `abnormal-exit` like any crash.
 *
 * Each analytics listener queues one typed event into the in-memory analytics
 * bridge; it reaches PostHog only if a renderer later drains it through the
 * allowlisted emission path (decision `0034`: main has no analytics
 * destination of its own). A crash at quit that never drains is an accepted
 * loss — no persistence, no extra work on the crash path.
 */
export function watchProcessDeaths(
  app: ProcessDeathApp,
  proc: {
    on(event: 'uncaughtExceptionMonitor', listener: () => void): unknown;
  },
  record: DiagnosticRecorder,
  endedOnRequest: (details: ChildProcessGone) => boolean
): void {
  app.on('render-process-gone', (_event, _webContents, details) => {
    const crash = appCrashFromRenderProcessGone(
      details.reason,
      app.getVersion()
    );
    if (crash) queueMainAnalyticsEvent(crash);
  });
  // Chromium restarts its own GPU, network and utility helpers; the record is
  // what says one died.
  app.on('child-process-gone', (_event, details) => {
    if (endedOnRequest(details)) return;
    recordChildProcessGone(record, details);
    const crash = appCrashFromChildProcessGone(
      details.type,
      details.reason,
      app.getVersion()
    );
    if (crash) queueMainAnalyticsEvent(crash);
  });
  // `uncaughtExceptionMonitor` observes without changing Node's default crash
  // behavior — the safe way to see main's own death. Queue-and-hope: if the
  // process dies before a drain, the event is lost, and that is fine.
  proc.on('uncaughtExceptionMonitor', () => {
    try {
      queueMainAnalyticsEvent(appCrashFromMainException(app.getVersion()));
    } catch {
      // Never add a second failure to the crash path.
    }
  });
}
