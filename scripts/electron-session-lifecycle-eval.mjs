#!/usr/bin/env node

import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  openShellFromLauncher,
  startAgentFromLauncher,
  waitForPageCondition,
  waitForWorkspaceReady,
  withElectronApp,
} from './lib/electron-eval.mjs';
import { writeFakeHarness } from './lib/harness-probe-fixture.mjs';
import { ensurePackagedApp } from './lib/packaged-app.mjs';

// This tree's package, built when absent or stale (BUG-217).
const packaged = await ensurePackagedApp({ label: 'eng-018' });
const root = mkdtempSync(join(tmpdir(), 'exawatt-lifecycle-'));
const userData = join(root, 'userData');
const fakeHome = join(root, 'home');
const fakeBin = join(root, 'bin');
const pidDir = join(root, 'pids');
const projectDir = join(root, 'project');
const screenshots = resolve('.artifacts', 'eng-018');
for (const directory of [
  userData,
  fakeHome,
  fakeBin,
  pidDir,
  projectDir,
  screenshots,
]) {
  mkdirSync(directory, { recursive: true });
}

writeFakeHarness(fakeBin, 'claude', {
  launch: `id="unknown"
prev=""
for arg in "$@"; do
  if [ "$prev" = "--session-id" ] || [ "$prev" = "--resume" ]; then id="$arg"; fi
  prev="$arg"
done
printf '%s\\n' "$$" > "$EXAWATT_TEST_PID_DIR/claude-$id-$$.pid"
printf 'FAKE_CLAUDE:%s\\n' "$*"
while IFS= read -r line; do printf '%s\\n' "$line"; done`,
});

writeFakeHarness(fakeBin, 'codex', {
  launch: `id="$(/usr/bin/uuidgen | /usr/bin/tr '[:upper:]' '[:lower:]')"
fresh=1
previous=""
for arg in "$@"; do
  if [ "$previous" = "resume" ]; then id="$arg"; fresh=0; break; fi
  previous="$arg"
done
printf '%s\\n' "$$" > "$EXAWATT_TEST_PID_DIR/codex-$id-$$.pid"
printf 'FAKE_CODEX:%s\\n' "$*"
if [ "$fresh" = "1" ]; then
  dir="$HOME/.codex/sessions/fixture"
  /bin/mkdir -p "$dir"
  printf '{"type":"session_meta","payload":{"id":"%s","cwd":"%s"}}\\n' "$id" "$PWD" > "$dir/rollout-$id.jsonl"
  fresh=0
fi
while IFS= read -r line; do
  printf '%s\\n' "$line"
done`,
});

function launch(responses = 'confirm') {
  return {
    packaged,
    env: {
      ...process.env,
      HOME: fakeHome,
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      EXAWATT_TEST: '1',
      EXAWATT_USER_DATA: userData,
      EXAWATT_TEST_PID_DIR: pidDir,
      EXAWATT_TEST_HARNESS_BIN: fakeBin,
      EXAWATT_TEST_QUIT_RESPONSES: responses,
    },
  };
}

/** Every launch here ends the app itself (a quit, or a SIGKILL), so the
 *  harness's teardown only has to reap what is already gone. */
const launchLimits = { maxMs: 180_000, firstWindowMs: 45_000 };

async function prepare(page) {
  page.setDefaultTimeout(25_000);
  await page.locator('[data-command-altitude]').waitFor();
  await page.waitForFunction(
    () => !document.querySelector('[data-route-loading]')
  );
  if (!new URL(page.url()).pathname.startsWith('/workspace')) {
    await page.locator('[data-command-altitude-level="terminal"]').click();
    await page.waitForURL('**/workspace*');
    await page.waitForFunction(
      () => !document.querySelector('[data-route-loading]')
    );
  }
  // Hydrated: the open-project event is ignored before this, and a relaunch
  // that "spawned nothing" means nothing until the layout has restored
  // (BUG-221).
  await waitForWorkspaceReady(page);
}

async function sessions(page) {
  return await page.evaluate(
    async () => (await window.electron?.pty?.list()) ?? []
  );
}

async function waitForSessions(page, count) {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const current = await sessions(page);
    if (current.length === count) return current;
    await page.waitForTimeout(100);
  }
  throw new Error(`Timed out waiting for ${count} sessions`);
}

async function openProject(page, dir) {
  await page.evaluate(projectDir => {
    window.dispatchEvent(
      new CustomEvent('exawatt:open-project', { detail: projectDir })
    );
  }, dir);
  // empty projects render the inline composer; projects with restored tabs
  // render the collapsed summon button (D18)
  await page
    .locator('[data-agent-composer], [data-composer-toggle]')
    .first()
    .waitFor();
}

async function startAgent(page, engine) {
  await startAgentFromLauncher(page, { engine });
}

async function openShell(page) {
  await openShellFromLauncher(page);
}

async function waitForAgentIdentities(page, count) {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const currentAgents = (await sessions(page)).filter(
      session => session.harness !== 'shell'
    );
    if (
      currentAgents.length === count &&
      currentAgents.every(session => Boolean(session.harnessSessionId))
    ) {
      return;
    }
    await page.waitForTimeout(100);
  }
  throw new Error(`Timed out waiting for ${count} provider identities`);
}

async function waitForBuffer(page, id, text) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const buffer = await page.evaluate(
      async sessionId => window.electron?.pty?.buffer(sessionId),
      id
    );
    if (buffer?.includes(text)) return;
    await page.waitForTimeout(100);
  }
  throw new Error(`Timed out waiting for retained output in ${id}`);
}

function pids() {
  return readdirSync(pidDir)
    .filter(name => name.endsWith('.pid'))
    .map(name => Number(readFileSync(join(pidDir, name), 'utf8').trim()))
    .filter(Number.isFinite);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function requestQuit(app) {
  await app.evaluate(({ app: electronApp }) => electronApp.quit());
}

const logs = join(userData, 'logs');

// Only complete records. A watcher can wake during an append.
function shutdownPrompts(since) {
  return ['main.jsonl', 'main.jsonl.1'].flatMap(name => {
    const file = join(logs, name);
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8')
      .split('\n')
      .slice(0, -1)
      .map(line => JSON.parse(line))
      .filter(
        entry =>
          Date.parse(entry.timestamp) >= since &&
          (entry.event === 'shutdown.native-dialog' ||
            entry.event === 'shutdown.scripted-confirmation')
      );
  });
}

function waitForClose(app) {
  return new Promise(resolve => app.once('close', resolve));
}

let exactIds = [];
let previouslyPausedId;
let previouslyPausedCheckpoint;
let retainedRequestId;
try {
  console.log('[eng-018] launch fixture');
  await withElectronApp(
    launch('cancel,confirm'),
    async (app, page) => {
      await prepare(page);
      console.log('[eng-018] workspace ready');
      await openProject(page, projectDir);
      for (let i = 0; i < 2; i++) {
        await startAgent(page, 'Claude Code');
        await waitForSessions(page, i + 1);
      }
      for (let i = 0; i < 2; i++) {
        await startAgent(page, 'Codex');
        await waitForSessions(page, i + 3);
      }
      await openShell(page);
      await waitForSessions(page, 5);
      await waitForAgentIdentities(page, 4);
      let original = await sessions(page);
      console.log('[eng-018] five sessions launched');

      for (const [index, session] of original.entries()) {
        const marker = `ENG018_HISTORY_${index + 1}`;
        await page.evaluate(
          async ({ id, text }) =>
            window.electron?.pty?.write(id, `printf '${text}\\n'\n`),
          { id: session.id, text: marker }
        );
        await waitForBuffer(page, session.id, marker);
      }
      original = await sessions(page);
      const agents = original.filter(session => session.harness !== 'shell');
      if (agents.some(session => !session.harnessSessionId)) {
        throw new Error(`Provider identity missing: ${JSON.stringify(agents)}`);
      }
      const shell = original.find(session => session.harness === 'shell');
      await page.evaluate(
        async ({ id, file }) =>
          window.electron?.pty?.write(id, `printf '%s' $$ > '${file}'\n`),
        { id: shell.id, file: join(pidDir, 'shell.pid') }
      );
      await page.waitForTimeout(500);

      const cancelRequestedAt = Date.now();
      await requestQuit(app);
      if (
        !shutdownPrompts(cancelRequestedAt).some(
          entry =>
            entry.event === 'shutdown.scripted-confirmation' &&
            entry.status === 'declined'
        )
      ) {
        throw new Error(
          'The quit cancellation was missing from main diagnostics'
        );
      }
      console.log('[eng-018] cancel verified');
      if (
        (await sessions(page)).length !== 5 ||
        pids().some(pid => !alive(pid))
      ) {
        throw new Error('Cancel did not leave all five processes running');
      }

      // A mixed workspace must preserve the distinction between already paused
      // and paused by this restart, as well as a read but unresolved request.
      previouslyPausedId = agents[0].durableSessionId;
      retainedRequestId = agents[1].durableSessionId;
      await page.evaluate(async paused => {
        await window.electron.pty.pauseSessions([paused], true);
      }, previouslyPausedId);
      previouslyPausedCheckpoint = await waitForPageCondition(
        page,
        async paused => {
          const layout = await window.electron.workspace.load();
          return layout?.projects
            ?.flatMap(project => project.tabs)
            .find(
              tab => tab.durableSessionId === paused && tab.sessionId === null
            );
        },
        previouslyPausedId
      );
      const closed = waitForClose(app);
      await requestQuit(app);
      await closed;
    },
    launchLimits
  );
  console.log('[eng-018] confirmed quit completed');

  const persisted = JSON.parse(
    readFileSync(join(userData, 'workspace.json'), 'utf8')
  );
  const tabs = persisted.projects.flatMap(project => project.tabs);
  // v7 (ENG-033 H2) is the layout that distinguishes a local Session tab from a
  // connected coworker. Every tab this eval starts is a Session, so the shape
  // it checks below is unchanged; only the version it must see moved.
  if (persisted.v !== 7 || tabs.length !== 5)
    throw new Error('Workspace v7 checkpoint missing');
  if (tabs.some(tab => tab.kind !== 'session'))
    throw new Error(
      `Every tab this eval starts is a local Session: ${JSON.stringify(tabs.map(t => t.kind))}`
    );
  // Quit owns only the still-running processes. The already-paused Session
  // must retain its observed stopped lifecycle, not be relabeled by shutdown.
  if (
    tabs.some(
      tab =>
        tab.sessionId !== null ||
        tab.lifecycle !==
          (tab.durableSessionId === previouslyPausedId
            ? previouslyPausedCheckpoint.lifecycle
            : 'stopped-clean')
    )
  ) {
    throw new Error(
      `Clean lifecycle checkpoint mismatch: ${JSON.stringify(tabs)}`
    );
  }
  exactIds = tabs
    .filter(tab => tab.harness !== 'shell')
    .map(tab => tab.harnessSessionId);
  if (
    exactIds.length !== 4 ||
    exactIds.some(id => !id) ||
    new Set(exactIds).size !== 4
  ) {
    throw new Error(`Expected four exact provider IDs: ${exactIds.join(',')}`);
  }
  if (
    tabs.find(tab => tab.durableSessionId === previouslyPausedId)
      ?.resumeAfterRestart === true
  )
    throw new Error('Already-paused Agent entered the restart recovery set');
  // Seed a durable read request as an older checkpoint would carry it. The
  // subsequent real restore/resume/quit must retain it without a replay alert.
  tabs.find(tab => tab.durableSessionId === retainedRequestId).attention = {
    kind: 'blocked',
    since: 42,
    unread: false,
    request: 'blocking',
    requestId: 'restart-request',
  };
  writeFileSync(join(userData, 'workspace.json'), JSON.stringify(persisted));
  if (pids().some(alive))
    throw new Error('Confirmed quit left an agent or shell alive');
  const histories = readdirSync(join(userData, 'sessions')).filter(name =>
    name.endsWith('.json')
  );
  if (histories.length !== 5)
    throw new Error(`Expected five histories; got ${histories.length}`);
  const durableHistoryFiles = readdirSync(join(userData, 'sessions')).filter(
    name => name.endsWith('.json') || name.endsWith('.journal')
  );
  for (let i = 1; i <= 5; i++) {
    if (
      !durableHistoryFiles.some(name =>
        readFileSync(join(userData, 'sessions', name), 'utf8').includes(
          `ENG018_HISTORY_${i}`
        )
      )
    ) {
      throw new Error(`Retained history ${i} missing`);
    }
  }
  const savedShell = tabs.find(tab => tab.harness === 'shell');
  if (!savedShell) throw new Error('Saved shell Session missing');
  writeFileSync(
    join(userData, 'sessions', `${savedShell.durableSessionId}.json`),
    '{corrupt'
  );

  await withElectronApp(
    launch(),
    async (app, page) => {
      await prepare(page);
      console.log('[eng-018] clean restore ready');
      if ((await sessions(page)).length !== 0)
        throw new Error('Relaunch spawned work silently');
      const ready = page.locator('[data-resume-recovery]');
      await ready.waitFor();
      await page
        .locator(
          `[data-tab-id][data-durable-session-id="${savedShell.durableSessionId}"] [data-tab-chrome]`
        )
        .first()
        .click();
      // A paused Session shows a RECORD, not a replayed terminal (BUG-013,
      // incident 0008), and an unreadable transcript SAYS so rather than swapping
      // in an empty pane. The pre-record pane's 'Retained history unavailable'
      // line has not existed in the product since; this eval was still waiting
      // 25s for it.
      const transcriptButton = page.locator('[data-show-transcript]');
      await transcriptButton.waitFor();
      await transcriptButton.click();
      // The contract is the notice, not its wording (ENG-015 S6.4).
      await page.locator('[data-paused-history-unreadable]').waitFor();
      await page.screenshot({
        path: join(screenshots, 'restored-1400x900.png'),
      });
      await page.setViewportSize({ width: 800, height: 600 });
      await page.screenshot({
        path: join(screenshots, 'restored-800x600.png'),
      });
      await page
        .locator(
          `[data-session-durable="${savedShell.durableSessionId}"] [data-session-lifecycle-verb="new-shell"]`
        )
        .click();
      await waitForSessions(page, 1);
      await ready.locator('[data-resume-scope="previously-running"]').click();
      await waitForSessions(page, 4);
      if (
        (await sessions(page)).some(
          session => session.durableSessionId === previouslyPausedId
        )
      )
        throw new Error('Restart recovery resumed an already-paused Agent');
      const afterResume = await page.evaluate(async () =>
        window.electron.workspace.load()
      );
      const request = afterResume.projects
        .flatMap(project => project.tabs)
        .find(tab => tab.durableSessionId === retainedRequestId);
      // The resumed provider may establish new source truth. The saved receipt
      // must exist before source evidence, not become a running indicator.
      if (!request)
        throw new Error('Restart dropped the retained request Session');
      // The remaining paused Agent is still explicitly resumable by Project scope.
      await ready.locator('[data-resume-scope="project"]').click();
      await waitForSessions(page, 5);
      console.log('[eng-018] workspace Agent recovery completed');
      const resumed = await sessions(page);
      const resumedAgents = resumed.filter(
        session => session.harness !== 'shell'
      );
      if (resumed.filter(session => session.harness === 'shell').length !== 1) {
        throw new Error(
          'The explicit shell action did not start exactly one shell'
        );
      }
      if (
        JSON.stringify(
          resumedAgents.map(item => item.harnessSessionId).sort()
        ) !== JSON.stringify([...exactIds].sort())
      ) {
        throw new Error(
          `Workspace recovery identity mismatch: expected ${JSON.stringify(exactIds)}, got ${JSON.stringify(resumedAgents.map(item => item.harnessSessionId))}`
        );
      }
      const cleanClose = waitForClose(app);
      await requestQuit(app);
      await cleanClose;
    },
    launchLimits
  );
  console.log('[eng-018] resumed sessions stopped cleanly');
  const restoredCheckpoint = JSON.parse(
    readFileSync(join(userData, 'workspace.json'), 'utf8')
  );
  const retained = restoredCheckpoint.projects
    .flatMap(project => project.tabs)
    .find(tab => tab.durableSessionId === retainedRequestId)?.attention;
  if (retained?.requestId !== 'restart-request' || retained.unread !== false)
    throw new Error(
      'Restart/resume/shutdown lost a read but unresolved request'
    );

  await withElectronApp(
    launch('confirm'),
    async (app, page) => {
      await prepare(page);
      console.log('[eng-018] crash fixture ready');
      await openProject(page, projectDir);
      await openShell(page);
      const withCrashShell = await waitForSessions(page, 1);
      await page.evaluate(
        async id =>
          window.electron?.pty?.write(id, "printf 'ENG018_CRASH_HISTORY\\n'\n"),
        withCrashShell[0].id
      );
      // A SIGKILL runs no checkpoint, so the interrupted relaunch restores what
      // the debounced save wrote: wait for that save to carry the shell's tab
      // rather than for a number of milliseconds (BUG-221).
      const crashShellId = withCrashShell[0].durableSessionId;
      const layoutDeadline = Date.now() + 20_000;
      const savedCrashShell = () => {
        try {
          return JSON.parse(
            readFileSync(join(userData, 'workspace.json'), 'utf8')
          ).projects.some(project =>
            project.tabs.some(tab => tab.durableSessionId === crashShellId)
          );
        } catch {
          return false;
        }
      };
      while (!savedCrashShell()) {
        if (Date.now() > layoutDeadline) {
          throw new Error('The crash shell tab never reached the saved layout');
        }
        await page.waitForTimeout(100);
      }
      const crashed = waitForClose(app);
      app.process().kill('SIGKILL');
      await crashed;
    },
    launchLimits
  );

  await withElectronApp(
    launch(),
    async (app, page) => {
      await prepare(page);
      console.log('[eng-018] interrupted restore ready');
      await page
        .locator('[data-tab-id][data-tab-lifecycle="interrupted"]')
        .first()
        .waitFor();
      await page.screenshot({
        path: join(screenshots, 'interrupted-1400x900.png'),
      });
      await page.locator('[data-command-altitude-level="spatial"]').click();
      await page.waitForURL(/\/fleet\/spatial/);
      // BUG-050: fail on a named prompt, never infer one from a slow quit.
      // Inspect again at close so a fast close cannot outrun the watcher.
      const quitRequestedAt = Date.now();
      const checkDialogs = () => {
        const [prompt] = shutdownPrompts(quitRequestedAt);
        if (prompt) {
          throw new Error(
            `Non-workspace quit prompted: ${prompt.dialog ?? prompt.event}`
          );
        }
      };
      const finalClose = waitForClose(app);
      let timer;
      const watcher = watch(logs);
      try {
        const failed = new Promise((_, reject) => {
          watcher.on('error', reject);
          watcher.on('change', () => {
            try {
              checkDialogs();
            } catch (error) {
              reject(error);
            }
          });
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  'Non-workspace quit did not close (TIMED OUT after 25s)'
                )
              ),
            25_000
          );
        });
        await Promise.race([requestQuit(app).then(() => finalClose), failed]);
        checkDialogs();
      } finally {
        clearTimeout(timer);
        watcher.close();
      }
      console.log(
        `[eng-018] non-workspace quit closed in ${Date.now() - quitRequestedAt}ms without a native modal`
      );
    },
    launchLimits
  );

  console.log(
    'PASS session lifecycle: 2 Claude + 2 Codex + shell, cancel/quit/corrupt-history/restore/resume/crash/non-workspace-quit'
  );
  console.log(`[eng-018] screenshots: ${screenshots}`);
} finally {
  if (!process.env.EXAWATT_KEEP_EVAL) {
    // A throw from `finally` replaces the step's own error, and a SIGKILLed
    // app's helpers can still be writing `userData` here (ENOTEMPTY). The
    // removal reports its own failure instead of hiding why the run failed.
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    } catch (error) {
      console.error(`[eng-018] could not remove fixture ${root}: ${error}`);
    }
  } else if (existsSync(root)) {
    console.log(`[eng-018] retained fixture: ${root}`);
  }
}
