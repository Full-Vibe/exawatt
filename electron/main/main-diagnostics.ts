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
import { configureCommandDiagnostics } from './unattended-command';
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
 * ## What a looping source writes (BUG-360)
 *
 * The two 256 KiB generations rotate by byte size. These independent
 * allowances count full records in FIXED 24-hour windows. An arbitrary
 * 24 hours can cross a refill and contain up to twice the allowance.
 *
 *   main.stall                         120
 *   main.unhandled-rejection           120
 *   all renderer errors together        48 (24 per kind)
 *   child / renderer / server deaths   240 each
 *   delegation.turn-reclaimed          240
 *
 * For example, at 1.5 KB per render error, a page looping across all
 * three kinds writes about 72 KB per window, or 144 KB spanning a refill,
 * plus notices and counts. A repeat starts one tally until the hour is up,
 * even when other records intervene. A spent budget starts a tally until
 * refill. Each tally adds a notice and a final count. These are estimates
 * of space used, never a guarantee of retention: encoded byte lengths,
 * other sources, restarts and clock resets can all change what survives.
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
  configureCommandDiagnostics(record);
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
