/**
 * Run a source's own CLI the way its Session's launch resolved it (ENG-029
 * C4): through the operator's login shell, in the Session's directory, so
 * PATH and a `CODEX_HOME` set in a shell startup file are the launch's own.
 * `codex queue` written to the wrong home would be accepted and never read.
 *
 * Literal arguments are shell-quoted; free text travels in the environment
 * and is referenced as `"$NAME"`, so no shell's quoting rules can alter it.
 */
import path from 'path';
import { loginModelEnvironment } from '../pty/harness-homes';
import { defaultShell, runLoginShell, shellQuote } from '../pty/login-shell';
import type { SourceCommandArg, SourceCommandResult } from './transports/types';

/** Share only the login resolver's in-flight probe. A fallback after a
 * timeout must not become the answer for every later send in a Session. */
export async function sourceEnvironment(
  cwd: string
): Promise<NodeJS.ProcessEnv> {
  return loginModelEnvironment(await defaultShell(), cwd);
}

const SOURCE_COMMAND_TIMEOUT_MS = 20_000;
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;

/** The fixture binary directory the Electron evals launch harnesses from. */
function testExecutable(executable: string): string {
  const bin = process.env.EXAWATT_TEST_HARNESS_BIN;
  return process.env.EXAWATT_TEST === '1' && bin && path.isAbsolute(bin)
    ? path.join(bin, executable)
    : executable;
}

export function sourceCommandLine(
  executable: string,
  args: readonly SourceCommandArg[]
): { command: string; env: Record<string, string> } {
  const env: Record<string, string> = {};
  const words = [shellQuote(testExecutable(executable))];
  for (const arg of args) {
    if (typeof arg === 'string') {
      words.push(shellQuote(arg));
      continue;
    }
    if (!ENV_NAME.test(arg.env)) throw new Error(`Invalid variable ${arg.env}`);
    env[arg.env] = arg.value;
    words.push(`"$${arg.env}"`);
  }
  return { command: words.join(' '), env };
}

/**
 * Answers by `SOURCE_COMMAND_TIMEOUT_MS`, whatever the CLI or anything it
 * started does. A run that did not reach its own exit status is its own
 * outcome, so a door cannot read a hung `codex queue` as a refusal.
 */
export async function runSourceCommand(
  cwd: string,
  launchEnvironment: Record<string, string | undefined>,
  executable: string,
  args: readonly SourceCommandArg[]
): Promise<SourceCommandResult> {
  const shell = await defaultShell();
  const { command, env } = sourceCommandLine(executable, args);
  return runLoginShell(shell, command, {
    label: 'bus.source-command',
    cwd,
    env: { ...launchEnvironment, ...env },
    timeoutMs: SOURCE_COMMAND_TIMEOUT_MS,
    maxBuffer: 256 * 1024,
  });
}
