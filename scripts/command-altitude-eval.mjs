#!/usr/bin/env node

import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  primeEvalBrowserPage,
  resolveQaBrowserLaunchOptions,
} from './lib/qa-browser.mjs';

const BASE = process.env.EXA_BASE || 'http://localhost:7000';
const SCREENSHOT_DIR =
  process.env.NAV_SCREENSHOT_DIR || '/tmp/exawatt-command-altitude';

function requireState(condition, message) {
  if (!condition) throw new Error(message);
}

const browser = await chromium.launch({
  headless: true,
  ...(await resolveQaBrowserLaunchOptions(chromium)),
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', error => errors.push(String(error.message || error)));
// Chrome probes `/favicon.ico` on its own even when the document declares an
// icon (this app serves `app/icon.png`), so that 404 is the browser talking to
// itself, not a product failure. It made this gate nondeterministic: the probe
// depends on profile state, so the evaluator passed or failed at random with
// the single most unactionable message a browser produces.
const IGNORED_RESOURCE_ERRORS = [/\/favicon\.ico$/];
page.on('console', message => {
  if (message.type() !== 'error') return;
  if (message.text().includes('eval() is not supported')) return;
  // Chrome puts a failed subresource's URL in the message LOCATION, not in its
  // text, which is why "Failed to load resource" alone was undiagnosable.
  const where = message.location()?.url ?? '';
  if (IGNORED_RESOURCE_ERRORS.some(pattern => pattern.test(where))) return;
  errors.push(where ? `${message.text()} — ${where}` : message.text());
});

// Returning-operator state. Without this the account first-run invitation
// floats over the chrome and silently intercepts whatever it covers — a
// suppressed bug in the eval, not a product signal. The helper existed and
// nothing called it (D51). It runs AFTER the listeners above: a resource that
// 404s during this first navigation reports its console error late, so
// priming first meant the failure was recorded with no way to name it.
await primeEvalBrowserPage(page);

await page.addInitScript(() => {
  const session = {
    id: 'nav-eval-session',
    durableSessionId: 'nav-eval-session',
    harness: 'shell',
    title: 'Navigation evaluation',
    cwd: '/tmp/exawatt-navigation-eval',
    projectDir: '/tmp/exawatt-navigation-eval',
    projectName: 'Navigation evaluation',
    cols: 120,
    rows: 40,
    startedAt: Date.now(),
    exited: false,
    exitCode: null,
    lastDataAt: Date.now(),
    contextSummary: 'Verify the command altitude continuum',
    harnessSessionId: null,
    attention: null,
  };
  const secondSession = {
    ...session,
    id: 'nav-eval-session-2',
    durableSessionId: 'nav-eval-session-2',
    title: 'Secondary navigation evaluation',
    contextSummary: 'Keep the overview keyboard model deterministic',
  };
  const off = () => () => undefined;
  window.electron = {
    isElectron: true,
    platform: 'darwin',
    settings: {
      get: async () => ({ status: 'ready', settings: {} }),
      onChanged: off,
    },
    workspace: {
      load: async () => null,
      save: async () => undefined,
      recovery: async () => ({ previousRunInterrupted: false }),
    },
    pty: {
      create: async () => ({ ok: true, session }),
      write: async () => undefined,
      engage: async () => undefined,
      resize: async () => undefined,
      reportPaint: async () => undefined,
      kill: async () => undefined,
      rename: async () => undefined,
      focus: async () => undefined,
      list: async () => [session, secondSession],
      buffer: async () => '$ exawatt\nNavigation continuum ready.\n',
      bufferSnapshot: async () => ({
        text: 'Navigation continuum ready.',
        cursor: 0,
      }),
      bufferSince: async () => ({ data: '', cursor: 0 }),
      clipboardRead: async () => ({ kind: 'empty', text: '' }),
      copyText: async () => undefined,
      openExternal: async () => undefined,
      openPath: async () => undefined,
      listResumeCandidates: async () => [],
      createWorktree: async () => ({ ok: true, path: session.cwd }),
      onData: off,
      onExit: off,
      onContext: off,
      onRecap: off,
      onAttention: off,
      onNotificationClick: off,
    },
  };
});

mkdirSync(SCREENSHOT_DIR, { recursive: true });

try {
  await page.goto(`${BASE}/workspace`, { waitUntil: 'networkidle' });
  const altitude = page.locator('[data-command-altitude]');
  await altitude.waitFor();
  requireState(
    (await altitude.locator('button').count()) === 3,
    'Expected three command altitude controls'
  );
  requireState(
    (await page
      .locator('[data-command-altitude-level="terminal"][aria-current="page"]')
      .count()) === 1,
    'Terminal altitude was not active'
  );
  requireState(
    (await page
      .locator('[data-command-altitude-level="terminal"]')
      .getAttribute('aria-keyshortcuts')) === 'Control+Meta+1',
    'Terminal altitude did not advertise its absolute shortcut'
  );
  requireState(
    (await page
      .locator('[data-command-altitude-level="sessions"]')
      .getAttribute('aria-keyshortcuts')) === 'Control+Meta+2',
    'Sessions altitude did not advertise its absolute shortcut'
  );
  requireState(
    (await page
      .locator('[data-command-altitude-level="spatial"]')
      .getAttribute('aria-keyshortcuts')) === 'Control+Meta+3',
    'Spatial altitude did not advertise its absolute shortcut'
  );
  const initialTabText = await page
    .locator('[data-tab-id][data-active="true"]')
    .textContent();
  await page.keyboard.press('Meta+Shift+BracketLeft');
  await page.waitForFunction(
    previous =>
      document.querySelector('[data-tab-id][data-active="true"]')
        ?.textContent !== previous,
    initialTabText
  );
  await page.keyboard.press('Meta+Shift+BracketRight');
  await page.waitForFunction(
    initial =>
      document.querySelector('[data-tab-id][data-active="true"]')
        ?.textContent === initial,
    initialTabText
  );
  await page.screenshot({
    path: join(SCREENSHOT_DIR, 'terminal.png'),
    fullPage: true,
  });

  await page.locator('[data-command-altitude-level="sessions"]').click();
  await page.waitForURL('**/workspace?view=sessions');
  await page.locator('[data-expose]').waitFor();
  await page.waitForTimeout(400);
  requireState(
    (await page.locator('[data-expose]').getAttribute('role')) === 'region',
    'Sessions overview still exposed modal semantics'
  );
  requireState(
    (await page.locator('[data-workspace-underlay]').getAttribute('inert')) !==
      null,
    'Obscured workspace controls were not inert'
  );
  const originTile = page.locator('[data-expose-tile][data-selected="true"]');
  requireState(
    await originTile.evaluate(element => element === document.activeElement),
    'Sessions overview did not focus the originating Session'
  );
  const originText = await originTile.textContent();
  const originTabId = await originTile.getAttribute('data-expose-tab');
  await page.keyboard.press(
    originText?.includes('Secondary navigation evaluation')
      ? 'ArrowLeft'
      : 'ArrowRight'
  );
  requireState(
    (await page
      .locator('[data-expose-tile][data-selected="true"]')
      .textContent()) !== originText,
    'Sessions arrow navigation did not move the roving selection'
  );
  const rovingTabId = await page
    .locator('[data-expose-tile][data-selected="true"]')
    .getAttribute('data-expose-tab');
  // BUG-021: Team's roving tile is the operator's ring anchor. The hidden
  // Agent underlay remains on `originText`; advancing from that stale anchor
  // would re-select the tile we just arrowed to and appear to do nothing.
  await page.keyboard.press('Meta+Shift+BracketRight');
  let ringTabId = null;
  const ringDeadline = Date.now() + 2000;
  while (Date.now() < ringDeadline) {
    ringTabId = await page
      .locator('[data-expose-tile][data-selected="true"]')
      .getAttribute('data-expose-tab');
    if (ringTabId === originTabId) break;
    await page.waitForTimeout(25);
  }
  requireState(
    ringTabId === originTabId,
    `Team tab-ring navigation chose the wrong target (${JSON.stringify({ originTabId, rovingTabId, ringTabId })})`
  );
  requireState(
    await page
      .locator('[data-expose-tile][data-selected="true"]')
      .evaluate(element => element === document.activeElement),
    'Team tab-ring navigation did not focus its deterministic target'
  );
  await page.keyboard.press('Tab');
  requireState(
    !(await page.evaluate(() =>
      document.activeElement?.closest('[data-workspace-underlay]')
    )),
    'Tab reached obscured workspace controls'
  );
  // BUG-302: Tab from the grid lands on the dock's tab, and Escape climbs
  // the back-out ladder one rung at a time: the dock hands focus back to the
  // tile (Team stays open), and only the next Escape leaves Team.
  requireState(
    await page.evaluate(
      () => !!document.activeElement?.matches('[data-team-dock-tab]')
    ),
    'Tab from the Team grid did not reach the dock tabs'
  );
  await page.keyboard.press('Escape');
  await page.locator('[data-expose-tile][data-selected="true"]').evaluate(
    element =>
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 2000;
        const check = () => {
          if (element === document.activeElement) resolve(true);
          else if (Date.now() > deadline)
            reject(
              new Error('Escape on a dock tab did not return to the tile')
            );
          else requestAnimationFrame(check);
        };
        check();
      })
  );
  requireState(
    new URL(page.url()).searchParams.get('view') === 'sessions',
    'Escape on a dock tab left Team instead of returning to the tiles'
  );
  await page.keyboard.press('Escape');
  await page.waitForURL(url => !url.searchParams.has('view'));
  await page.keyboard.press('Control+Meta+2');
  await page.waitForURL('**/workspace?view=sessions');
  await page.locator('[data-expose]').waitFor();
  await page.keyboard.press('Control+Meta+2');
  requireState(
    await page
      .locator('[data-expose-tile][data-selected="true"]')
      .evaluate(element => element === document.activeElement),
    'Active Sessions click did not restore overview focus'
  );
  // The stage recedes via a 300ms CSS transition; a single instantaneous
  // read races it (D19: the read landed mid-flight and flaked). Poll until
  // the SETTLED state proves both scale and opacity de-emphasis.
  let stageStyle = { scale: 'none', opacity: 1 };
  const stageDeadline = Date.now() + 2000;
  while (Date.now() < stageDeadline) {
    stageStyle = await page
      .locator('[data-workspace-stage]')
      .evaluate(element => ({
        scale: getComputedStyle(element).scale,
        opacity: Number(getComputedStyle(element).opacity),
      }));
    if (
      stageStyle.scale !== 'none' &&
      stageStyle.scale !== '1' &&
      stageStyle.opacity < 0.7
    ) {
      break;
    }
    await page.waitForTimeout(50);
  }
  requireState(
    stageStyle.scale !== 'none' && stageStyle.scale !== '1',
    'Terminal did not visually recede'
  );
  requireState(
    stageStyle.opacity < 0.7,
    'Terminal did not de-emphasize under overview'
  );
  requireState(
    (await page
      .locator('[data-command-altitude-level="sessions"][aria-current="page"]')
      .count()) === 1,
    'Sessions altitude was not active'
  );
  await page.screenshot({
    path: join(SCREENSHOT_DIR, 'sessions.png'),
    fullPage: true,
  });

  await page.keyboard.press('Escape');
  await page.waitForURL(url => !url.searchParams.has('view'));
  requireState(
    (
      await page.locator('[data-tab-id][data-active="true"]').textContent()
    )?.includes(
      originText?.includes('Secondary navigation evaluation')
        ? 'Secondary navigation evaluation'
        : 'Navigation evaluation'
    ),
    'Escape from Sessions changed the originating Session'
  );
  await page.locator('[data-command-altitude-level="terminal"]').click();
  requireState(
    await page.evaluate(() =>
      document.activeElement?.classList.contains('xterm-helper-textarea')
    ),
    'Active Terminal click did not restore xterm focus'
  );

  await page.locator('[data-command-altitude-level="spatial"]').click();
  const commandTransition = page.locator('[data-command-transition]');
  await commandTransition.waitFor();
  requireState(
    (await commandTransition.getAttribute('data-command-transition-target')) ===
      'spatial',
    'Shared transition did not identify the Spatial destination'
  );
  await page.locator('[data-command-transition="traversing"]').waitFor();
  await page.screenshot({
    path: join(SCREENSHOT_DIR, 'transition-to-spatial.png'),
    fullPage: true,
  });
  await page.waitForURL('**/fleet/spatial');
  requireState(
    (await page
      .locator('[data-command-altitude-level="spatial"][aria-current="page"]')
      .count()) === 1,
    'Spatial altitude was not active'
  );
  await page.locator('[data-spatial-board]').waitFor();
  await commandTransition.waitFor({ state: 'detached' });
  await page.waitForTimeout(800);
  await page.screenshot({
    path: join(SCREENSHOT_DIR, 'spatial.png'),
    fullPage: true,
  });

  await page.locator('[data-board-zoom="in"]').click();
  await page.waitForTimeout(500);
  const zoomedViewport = await page.evaluate(() => {
    const value = window.sessionStorage.getItem(
      'exawatt:spatial-viewport:v2:fleet:~:~:top-down'
    );
    return value ? JSON.parse(value) : null;
  });
  requireState(
    zoomedViewport?.width > 0,
    'Spatial camera viewport was not stored for the renderer session'
  );
  await page.locator('[data-command-altitude-level="spatial"]').click();
  await page.waitForFunction(zoomedWidth => {
    const value = window.sessionStorage.getItem(
      'exawatt:spatial-viewport:v2:fleet:~:~:top-down'
    );
    if (!value) return false;
    return JSON.parse(value).width > zoomedWidth;
  }, zoomedViewport.width);
  const recenteredViewport = await page.evaluate(() => {
    const value = window.sessionStorage.getItem(
      'exawatt:spatial-viewport:v2:fleet:~:~:top-down'
    );
    return value ? JSON.parse(value) : null;
  });
  requireState(
    recenteredViewport?.width > zoomedViewport.width,
    `Active Spatial click did not recenter the board (${JSON.stringify({ zoomedViewport, recenteredViewport })})`
  );

  await page.setViewportSize({ width: 1000, height: 800 });
  const shortcutHelpButton = page.locator('[data-spatial-shortcut-help]');
  requireState(
    await shortcutHelpButton.isVisible(),
    'Narrow Spatial layout did not expose shortcut help'
  );
  await shortcutHelpButton.click();
  await page.locator('[data-shortcut-filter]').waitFor();
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1440, height: 900 });

  const spatialSearch = page.locator('[data-spatial-search]');
  await spatialSearch.fill('navigation');
  await page.waitForURL(url => url.searchParams.get('q') === 'navigation');
  // The chip is found by the status signal it filters, not its sentence: a
  // label lookup hung forever once the protocol renamed the state (BUG-011).
  // The URL is read for the status the chip selects rather than the whole
  // parameter: the `active` signal selects working AND reviewing, so an
  // equality check would encode a narrower contract than the product has.
  await page.locator('button[data-fleet-status="active"]').click();
  await page.waitForURL(url =>
    (url.searchParams.get('status') ?? '').split(',').includes('working')
  );
  const filteredAddress =
    new URL(page.url()).pathname + new URL(page.url()).search;
  await page.locator('[data-command-altitude-level="terminal"]').click();
  await page.waitForURL('**/workspace');
  await page.locator('[data-command-altitude-level="spatial"]').click();
  await page.waitForURL(
    url => `${url.pathname}${url.search}` === filteredAddress
  );
  await page.locator('[data-spatial-filter-clear]').click();
  await page.waitForURL(
    url => !url.searchParams.has('q') && !url.searchParams.has('status')
  );
  const fleetAddress =
    new URL(page.url()).pathname + new URL(page.url()).search;

  await spatialSearch.focus();
  await page.keyboard.press('Control+Meta+1');
  await page.waitForURL('**/workspace');
  await page
    .locator('[data-command-altitude-level="terminal"][aria-current="page"]')
    .waitFor();
  await page
    .locator('.xterm-helper-textarea')
    .first()
    .waitFor({ state: 'attached' });
  await page.keyboard.press('Control+Meta+1');
  await page.waitForFunction(() =>
    document.activeElement?.classList.contains('xterm-helper-textarea')
  );
  requireState(
    await page.evaluate(() =>
      document.activeElement?.classList.contains('xterm-helper-textarea')
    ),
    'Repeated Terminal shortcut did not restore xterm focus'
  );

  await page.keyboard.press('Control+Meta+2');
  await page.waitForURL('**/workspace?view=sessions');
  await page.locator('[data-expose]').waitFor();
  await page.keyboard.press('Control+Meta+2');
  requireState(
    await page
      .locator('[data-expose-tile][data-selected="true"]')
      .evaluate(element => element === document.activeElement),
    'Repeated Sessions shortcut did not restore overview focus'
  );

  await page.keyboard.press('Control+Meta+3');
  await page.waitForURL(url => `${url.pathname}${url.search}` === fleetAddress);
  await page
    .locator('[data-command-altitude-level="spatial"][aria-current="page"]')
    .waitFor();
  await page.keyboard.press('Control+Meta+3');
  requireState(
    page.url().includes('/fleet/spatial'),
    'Repeated Spatial shortcut left Spatial instead of recentering it'
  );

  await page.locator('[data-board-projection-option="fixed-angle"]').click();
  await page.waitForURL(
    url => url.searchParams.get('projection') === 'fixed-angle'
  );
  await page.locator('[data-board-zone]').first().click();
  await page.waitForURL(url => url.searchParams.get('altitude') === 'project');
  await page.locator('[data-board-agent="nav-eval-session"]').click();
  await page.waitForURL(url => url.searchParams.get('altitude') === 'agent');
  const returnAddress =
    new URL(page.url()).pathname + new URL(page.url()).search;
  requireState(
    returnAddress.includes('altitude=agent') &&
      returnAddress.includes('projection=fixed-angle'),
    'Agent board address did not preserve altitude and projection'
  );
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.locator('[data-open-agent-session="nav-eval-session"]').click();
  await page.waitForURL('**/workspace');
  await page.locator('[data-tab-id][data-active="true"]').waitFor();
  requireState(
    (
      await page.locator('[data-tab-id][data-active="true"]').textContent()
    )?.includes('Navigation evaluation'),
    'Session handoff did not activate the selected PTY'
  );
  await page.locator('[data-command-altitude-level="spatial"]').click();
  await page.waitForURL(
    url => `${url.pathname}${url.search}` === returnAddress
  );
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  await page.keyboard.press('Control+Meta+1');
  await page.waitForURL('**/workspace');
  await page.keyboard.press('Control+Meta+3');
  await page.waitForURL(
    url => `${url.pathname}${url.search}` === returnAddress
  );
  await page
    .locator('[data-command-altitude-level="spatial"][aria-current="page"]')
    .waitFor();
  await page.locator('[data-command-altitude-level="terminal"]').click();
  await page.waitForURL('**/workspace');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.locator('[data-command-altitude-level="sessions"]').click();
  await page.waitForURL('**/workspace?view=sessions');
  await page.locator('[data-expose]').waitFor();
  await page.waitForTimeout(400);
  const reducedStageStyle = await page
    .locator('[data-workspace-stage]')
    .evaluate(element => ({
      scale: getComputedStyle(element).scale,
      opacity: Number(getComputedStyle(element).opacity),
    }));
  requireState(
    reducedStageStyle.scale === 'none' || reducedStageStyle.scale === '1',
    'Reduced-motion overview still used spatial scaling'
  );
  requireState(
    reducedStageStyle.opacity < 0.7,
    'Reduced-motion overview lost visual de-emphasis'
  );

  await page.evaluate(() => {
    window.localStorage.setItem(
      'exawatt:last-command-surface:v1',
      '/fleet/spatial?projection=fixed-angle'
    );
  });
  await page.goto(`${BASE}/workspace`, { waitUntil: 'networkidle' });
  await page.waitForURL(
    url =>
      url.pathname === '/fleet/spatial' &&
      url.searchParams.get('projection') === 'fixed-angle'
  );

  requireState(errors.length === 0, `Browser errors: ${errors.join(' | ')}`);
  console.log(
    'PASS command altitude: Terminal → Sessions → Spatial → shortcut round trip'
  );
  console.log(`Screenshots: ${SCREENSHOT_DIR}`);
} finally {
  await browser.close();
}
