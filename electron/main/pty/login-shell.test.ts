import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { once } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { stopChildProcess } from '../child-process-lifecycle';
import {
  configureLoginShellScratchDir,
  createDefaultShellResolver,
  loginShellFamily,
  loginShellScratchDir,
  observedShellStartupArtifacts,
  planLoginShell,
  prepareLoginShellScratchDir,
  shellQuote,
} from './login-shell';

const SCRATCH = '/tmp/exawatt-login-shell-scratch';
const created: string[] = [];
const ownedChildren = new Map<ChildProcess, string>();

/**
 * A test that launches a real process owns that process until `close`, not
 * merely until its command produces output or emits `exit`. `execFile` hid the
 * handle from this suite and left a writable stdin pipe open, so once the Linux
 * child failed to close the suite could neither name nor clean up what it owned.
 *
 * The fixture has no input protocol, so stdin is EOF from spawn. Completion is
 * the child's own `close` event, after both output pipes close. No duration is
 * part of the contract.
 */
async function runOwnedChild(
  file: string,
  args: string[],
  options: { cwd: string; label: string }
): Promise<{ stdout: string; stderr: string }> {
  const child = spawn(file, args, {
    cwd: options.cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  ownedChildren.set(child, options.label);

  let stdout = '';
  let stderr = '';
  let spawnError: Error | null = null;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    stdout += chunk;
  });
  child.stderr.on('data', chunk => {
    stderr += chunk;
  });
  child.once('error', error => {
    spawnError = error;
  });

  const [code, signal] = (await once(child, 'close')) as [
    number | null,
    NodeJS.Signals | null,
  ];
  ownedChildren.delete(child);

  if (spawnError) throw spawnError;
  if (code !== 0) {
    throw new Error(
      `${options.label} closed with code ${String(code)} signal ${String(signal)}: ${stderr.trim()}`
    );
  }
  return { stdout, stderr };
}

afterEach(async () => {
  configureLoginShellScratchDir(
    path.join(os.tmpdir(), 'exawatt-shell-startup')
  );

  const leaked = Array.from(ownedChildren.entries());
  for (const [child] of leaked) {
    await stopChildProcess(child, {
      forceAfterMs: 250,
      failAfterMs: 2_000,
      failureMessage: 'Leaked login-shell test child did not stop',
    });
    child.stdout?.destroy();
    child.stderr?.destroy();
    ownedChildren.delete(child);
  }
  for (const dir of created.splice(0)) {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
  if (leaked.length > 0) {
    throw new Error(
      `Test required forced teardown for child process ownership before close: ${leaked
        .map(([child, label]) => `${label} (pid ${String(child.pid)})`)
        .join(', ')}`
    );
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
  created.push(dir);
  return dir;
}

describe('login shell families', () => {
  it('classifies the shells Exawatt can be handed as a login shell', () => {
    expect(loginShellFamily('/opt/homebrew/bin/fish')).toBe('fish');
    expect(loginShellFamily('/bin/zsh')).toBe('posix');
    expect(loginShellFamily('/bin/bash')).toBe('posix');
    expect(loginShellFamily('/bin/sh')).toBe('posix');
    expect(loginShellFamily('/opt/homebrew/bin/nu')).toBe('posix');
    expect(loginShellFamily('/bin/tcsh')).toBe('csh');
    expect(loginShellFamily('/bin/csh')).toBe('csh');
    expect(loginShellFamily('/usr/local/bin/pwsh')).toBe('powershell');
  });

  it('never combines -l with -c for csh, which rejects the pair', () => {
    // tcsh documents -l as usable "only alone". A hand-built ['-l','-c',cmd]
    // fails outright there; this is the per-shell difference the single owner
    // exists to hold.
    expect(planLoginShell('/bin/tcsh', { command: 'true' }).args).toEqual([
      '-c',
      'true',
    ]);
    expect(planLoginShell('/bin/tcsh').args).toEqual(['-l']);
  });

  it('uses the PowerShell spelling of the same two ideas', () => {
    const plan = planLoginShell('/usr/local/bin/pwsh', {
      command: 'Get-Command',
      directory: '/tmp/project',
      scratchDir: SCRATCH,
    });
    expect(plan.args[0]).toBe('-Login');
    expect(plan.args[1]).toBe('-Command');
    expect(plan.args[2]).toContain('Set-Location -LiteralPath');
  });
});

describe('startup files never execute inside a Project', () => {
  it('spawns a commanded shell in scratch and enters the Project after', () => {
    const plan = planLoginShell('/opt/homebrew/bin/fish', {
      command: 'claude --resume x',
      directory: '/Users/tester/Code/exawatt',
      scratchDir: SCRATCH,
    });
    expect(plan.cwd).toBe(SCRATCH);
    expect(plan.startupIsolated).toBe(true);
    expect(plan.args).toEqual([
      '-l',
      '-c',
      "cd -- '/Users/tester/Code/exawatt' || exit 1\nclaude --resume x",
    ]);
  });

  it('uses fish -C for an interactive shell, which runs after config', () => {
    // `-C` is documented to evaluate "after reading the configuration", so it
    // is the only post-startup entry point an interactive shell offers.
    const plan = planLoginShell('/opt/homebrew/bin/fish', {
      directory: '/Users/tester/Code/exawatt',
      scratchDir: SCRATCH,
    });
    expect(plan.cwd).toBe(SCRATCH);
    expect(plan.startupIsolated).toBe(true);
    expect(plan.args).toEqual([
      '-l',
      '-C',
      "cd -- '/Users/tester/Code/exawatt'",
    ]);
  });

  it('says so honestly when a family offers no post-startup entry', () => {
    // zsh/bash have no init-command that runs after their startup files, so an
    // interactive login shell still starts in the Project. The plan reports it
    // rather than pretending otherwise.
    const plan = planLoginShell('/bin/zsh', {
      directory: '/Users/tester/Code/exawatt',
      scratchDir: SCRATCH,
    });
    expect(plan.cwd).toBe('/Users/tester/Code/exawatt');
    expect(plan.startupIsolated).toBe(false);
  });

  it('quotes a Project path that would otherwise break out of the cd', () => {
    const plan = planLoginShell('/bin/zsh', {
      command: 'echo hi',
      directory: "/tmp/it's a; rm -rf /",
      scratchDir: SCRATCH,
    });
    expect(plan.args[2]).toBe(
      `cd -- ${shellQuote("/tmp/it's a; rm -rf /")} || exit 1\necho hi`
    );
  });

  it('runs commands with no Project in scratch, not the home directory', () => {
    const plan = planLoginShell('/bin/zsh', {
      command: 'echo hi',
      scratchDir: SCRATCH,
    });
    expect(plan.cwd).toBe(SCRATCH);
    expect(plan.args).toEqual(['-l', '-c', 'echo hi']);
  });
});

describe('the scratch directory', () => {
  it('always exists by the time a plan names it as cwd', async () => {
    // A spawn into a missing cwd fails with a bare ENOENT that reads as a
    // broken harness, so the plan may never hand out a directory that is not
    // there yet.
    const root = await tempDir('exawatt-scratch-missing-');
    const scratch = path.join(root, 'never-created', 'shell-startup');
    configureLoginShellScratchDir(scratch);
    const plan = planLoginShell('/bin/zsh', { command: 'true' });
    expect(plan.cwd).toBe(scratch);
    expect(fs.existsSync(plan.cwd)).toBe(true);
  });

  it('falls back to a directory that certainly exists when it cannot be made', async () => {
    const root = await tempDir('exawatt-scratch-blocked-');
    const file = path.join(root, 'regular-file');
    await fs.promises.writeFile(file, 'not a directory');
    // A regular-file parent yields ENOTDIR regardless of permissions. /proc
    // instead yields ENOENT on Linux, which Node's recursive mkdir can retry
    // forever under an existing parent, blocking the worker itself (BUG-110).
    configureLoginShellScratchDir(path.join(file, 'shell-startup'));
    const plan = planLoginShell('/bin/zsh', { command: 'true' });
    expect(plan.cwd).toBe(os.tmpdir());
    expect(fs.statSync(plan.cwd).isDirectory()).toBe(true);
  });

  it('is created empty and reports what a shell startup wrote there', async () => {
    const root = await tempDir('exawatt-scratch-');
    const scratch = path.join(root, 'shell-startup');
    configureLoginShellScratchDir(scratch);
    expect(loginShellScratchDir()).toBe(scratch);

    await fs.promises.mkdir(scratch, { recursive: true });
    await fs.promises.writeFile(path.join(scratch, 'stale'), '');
    await prepareLoginShellScratchDir();
    expect(await observedShellStartupArtifacts()).toEqual([]);

    await fs.promises.writeFile(path.join(scratch, '-l'), '');
    expect(await observedShellStartupArtifacts()).toEqual(['-l']);
  });
});

/**
 * The end-to-end proof, with a fake shell standing in for the operator's fish:
 * a startup file that redirects to `./-l`, exactly like the malformed OpenClaw
 * completion `openclaw.fish` sources. Run through the owner, the Project stays
 * clean and the command still runs in the Project.
 */
describe('a shell whose startup writes into its working directory', () => {
  it('leaves the Project clean and still runs the command there', async () => {
    const root = await tempDir('exawatt-dirty-shell-');
    const scratch = path.join(root, 'scratch');
    const project = path.join(root, 'project');
    await fs.promises.mkdir(scratch, { recursive: true });
    await fs.promises.mkdir(project, { recursive: true });

    // Startup runs before anything the caller asked for, and writes to cwd.
    const fakeShell = path.join(root, 'dirty-shell');
    await fs.promises.writeFile(
      fakeShell,
      [
        '#!/bin/sh',
        // A shell startup may probe stdin. This fixture has no input protocol,
        // so it must observe EOF instead of inheriting an open pipe forever.
        'IFS= read -r _ignored || :',
        ': > ./-l',
        'shift 2',
        'exec /bin/sh -c "$1"',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );

    const plan = planLoginShell(fakeShell, {
      command: 'pwd',
      directory: project,
      scratchDir: scratch,
    });
    const { stdout, stderr } = await runOwnedChild(fakeShell, plan.args, {
      cwd: plan.cwd,
      label: 'dirty login-shell fixture',
    });

    expect(stderr).toBe('');
    expect(stdout.trim()).toBe(project);
    expect(await fs.promises.readdir(project)).toEqual([]);
    expect(await fs.promises.readdir(scratch)).toEqual(['-l']);
  });
});

describe('the default shell (BUG-357)', () => {
  /** Directory services under the test's control: each read stays open
   *  until the test answers it. */
  function resolver(environmentShell = '/bin/bash') {
    const reads: Array<(shell: string | null) => void> = [];
    let now = 0;
    const defaultShell = createDefaultShellResolver({
      directoryShell: () =>
        new Promise(resolve => {
          reads.push(resolve);
        }),
      environmentShell: () => environmentShell,
      isExecutable: async file => file !== '/gone/fish',
      now: () => now,
      retryMs: 30_000,
    });
    return {
      defaultShell,
      reads,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  it('asks directory services once for every caller waiting on it', async () => {
    const { defaultShell, reads } = resolver();
    const callers = [defaultShell(), defaultShell(), defaultShell()];
    expect(reads).toHaveLength(1);
    reads[0]('/opt/homebrew/bin/fish');
    expect(await Promise.all(callers)).toEqual([
      '/opt/homebrew/bin/fish',
      '/opt/homebrew/bin/fish',
      '/opt/homebrew/bin/fish',
    ]);
    // The answer is kept: no later call asks again.
    expect(await defaultShell()).toBe('/opt/homebrew/bin/fish');
    expect(reads).toHaveLength(1);
  });

  it('falls through to $SHELL when directory services gives no answer, without keeping that as the answer', async () => {
    const { defaultShell, reads, advance } = resolver('/bin/bash');
    const first = defaultShell();
    // A read that timed out or failed: no answer.
    reads[0](null);
    expect(await first).toBe('/bin/bash');

    // While the failure is fresh, callers get the fallback at once and no
    // new read is started for each of them.
    expect(await defaultShell()).toBe('/bin/bash');
    expect(reads).toHaveLength(1);

    // Later it is asked again, and its answer replaces the fallback.
    advance(30_000);
    const later = defaultShell();
    expect(reads).toHaveLength(2);
    reads[1]('/opt/homebrew/bin/fish');
    expect(await later).toBe('/opt/homebrew/bin/fish');
    expect(await defaultShell()).toBe('/opt/homebrew/bin/fish');
  });

  it('retries a failed read after a backwards clock change', async () => {
    const { defaultShell, reads, advance } = resolver();
    const first = defaultShell();
    reads[0](null);
    await first;
    advance(-1);
    const retry = defaultShell();
    expect(reads).toHaveLength(2);
    reads[1]('/bin/fish');
    expect(await retry).toBe('/bin/fish');
  });

  it('degrades past a shell that directory services names but that cannot run', async () => {
    const { defaultShell, reads } = resolver('');
    const asked = defaultShell();
    reads[0]('/gone/fish');
    expect(await asked).toBe('/bin/zsh');
  });

  it('answers with the fallback when the read itself fails', async () => {
    const defaultShell = createDefaultShellResolver({
      directoryShell: async () => {
        throw new Error('directory services unavailable');
      },
      environmentShell: () => '/bin/bash',
      isExecutable: async () => true,
      now: () => 0,
      retryMs: 30_000,
    });
    expect(await defaultShell()).toBe('/bin/bash');
  });
});
