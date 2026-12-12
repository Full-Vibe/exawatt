import { app } from 'electron';
import path from 'path';
import { writeSync } from 'node:fs';
import {
  applyBuildIdentity,
  resolveBuildIdentity,
  TestLaunchRefused,
} from './build-identity';

// Before the profile lock, no process may open a profile log. The caller
// exits immediately, so report synchronously even when stderr is piped.
export function reportLaunchRefusal(line: string): void {
  try {
    writeSync(2, line + '\n');
  } catch {
    // A Finder launch may not have stderr. The refusal must still exit.
  }
}

let launched: ReturnType<typeof resolveBuildIdentity> | null = null;

/**
 * This process's build identity, resolved and applied once. `main.ts` calls
 * it first, because the profile it settles is what the instance lock is
 * keyed by; the composition root reads the same answer.
 */
export function launchBuildIdentity(): ReturnType<typeof resolveBuildIdentity> {
  if (launched) return launched;
  launched = resolveBuildIdentity({
    isDev: process.env.NODE_ENV === 'development',
    cwd: process.cwd(),
    mainRoot: path.join(__dirname, '..'),
    resourcesPath: process.resourcesPath,
  });
  try {
    applyBuildIdentity(app, launched, process.env);
  } catch (error) {
    // Said on stderr, where the launching eval reads it, and ended before
    // anything touches a profile. An uncaught throw would also stop the
    // launch, but behind a modal error dialog on the operator's screen.
    if (!(error instanceof TestLaunchRefused)) throw error;
    reportLaunchRefusal(error.message);
    process.exit(1);
  }
  return launched;
}
