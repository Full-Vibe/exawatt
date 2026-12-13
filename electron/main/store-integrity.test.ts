import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WorkspaceStore } from './workspace-store';
import {
  loadSettings,
  readSafetyControls,
  readSettings,
  recordAgentSourceUse,
  setAgentPermissionMode,
  setAttentionNotifications,
  setKeepAwakePolicy,
} from './settings-store';
import { FileConnectedAgentProjectionPlanStore } from './connected-agent-projection-plan';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
beforeEach(() => {
  state.dir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'exawatt-store-integrity-')
  );
});
afterEach(() => {
  fs.rmSync(state.dir, { recursive: true, force: true });
});

it('workspace cannot save first-launch defaults over an unreadable layout, including after restart', async () => {
  const file = path.join(state.dir, 'workspace.json');
  fs.writeFileSync(file, '{broken');
  const store = new WorkspaceStore(file);
  await expect(store.load()).rejects.toThrow(/needs recovery/);
  await expect(store.save({ v: 7, projects: [] })).rejects.toThrow(
    /needs recovery/
  );
  await expect(
    new WorkspaceStore(file).save({ v: 7, projects: [] })
  ).rejects.toThrow(/needs recovery/);
});

const settingsPath = () => path.join(state.dir, 'settings.json');
const storedSettings = () =>
  JSON.parse(fs.readFileSync(settingsPath(), 'utf8')) as Record<
    string,
    unknown
  >;

it('settings recovery remains local and cannot overwrite existing choices', () => {
  fs.writeFileSync(settingsPath(), '{broken');
  expect(readSettings()).toEqual({ status: 'unreadable' });
  expect(loadSettings().contextLabels?.hosted).toBe(false);
  expect(loadSettings().operatorProfile?.autoPublish).toBe(false);
  expect(() => setAttentionNotifications(true)).toThrow(/needs recovery/);
});

it('unparseable JSON is the only thing that quarantines settings', () => {
  // Every one of these parses, so every one of them stays in place.
  for (const document of [
    { terminal: 'large' },
    { notifications: [] },
    { power: { keepAwake: 'forever' } },
    { safety: 7 },
    { appearance: { schemaVersion: 42 } },
    { keyboardShortcuts: 'none' },
    { fromANewerBuild: { anything: true } },
  ]) {
    fs.writeFileSync(settingsPath(), JSON.stringify(document));
    expect(readSettings().status).toBe('ready');
  }
  expect(fs.readdirSync(state.dir)).toEqual(['settings.json']);
});

it('projection cannot replace unreadable identities with an empty plan', () => {
  const store = new FileConnectedAgentProjectionPlanStore(state.dir);
  store.write({ projectionVersion: 1, mappings: [], boundIdentities: {} });
  const file = fs.readdirSync(state.dir).find(name => name.endsWith('.json'));
  if (!file) throw new Error('fixture plan not persisted');
  fs.writeFileSync(path.join(state.dir, file), '{broken');
  expect(() => store.read()).toThrow(/needs recovery/);
  expect(() =>
    new FileConnectedAgentProjectionPlanStore(state.dir).write({
      projectionVersion: 1,
      mappings: [],
      boundIdentities: {},
    })
  ).toThrow(/needs recovery/);
});

it('workspace retry serializes repair before later checkpoints', async () => {
  const file = path.join(state.dir, 'workspace.json');
  fs.writeFileSync(file, '{broken');
  const store = new WorkspaceStore(file);
  await expect(store.load()).rejects.toThrow(/needs recovery/);
  fs.writeFileSync(
    file,
    JSON.stringify({ v: 7, projects: [{ dir: '/recovered', tabs: [] }] })
  );
  await store.recover('restore');
  await expect(store.load()).resolves.toEqual({
    v: 7,
    projects: [{ dir: '/recovered', tabs: [] }],
  });
  await store.save({
    v: 7,
    projects: [{ dir: '/recovered', tabs: [], renamed: true }],
  });
  expect(
    fs.readdirSync(state.dir).some(name => name.includes('.corrupt-'))
  ).toBe(true);
});

it.each([
  { contextLabels: { hosted: 'false' } },
  { conversationSummaries: { hosted: 0 } },
  { goalVisuals: { enabled: null } },
  { reentryRecap: { enabled: 'false' } },
  { claudePlanWindows: { enabled: [] } },
  { codexPlanWindows: 'off' },
  { googlePlanWindows: { enabled: 'no' } },
])(
  'a stored switch this build cannot read is off for this run and still on disk after a save: %j',
  preferences => {
    fs.writeFileSync(settingsPath(), JSON.stringify(preferences));
    const [key] = Object.keys(preferences);
    const read = readSettings();
    if (read.status !== 'ready') throw new Error('expected readable settings');
    // Somebody chose something here, and it may have been "off": the
    // disclosed default (on) is not what this run acts on.
    const acted = (read.settings as Record<string, Record<string, unknown>>)[
      key
    ];
    expect(Object.values(acted)).toEqual([false]);
    // The other switches were never stored, so they keep their defaults.
    expect(Object.keys(read.settings)).toEqual([key]);
    setKeepAwakePolicy('never');
    expect(storedSettings()).toEqual({
      ...preferences,
      power: { keepAwake: 'never' },
    });
    expect(fs.existsSync(`${settingsPath()}.recovery-required`)).toBe(false);
  }
);

it.each([
  {
    stored: { notifications: { attention: 'true', dockBadge: false } },
    reads: { notifications: { attention: false, dockBadge: false } },
  },
  {
    stored: { terminal: { fontSize: 'huge', lineHeight: 1.2 } },
    reads: { terminal: { lineHeight: 1.2 } },
  },
  {
    stored: { power: { keepAwake: 'forever' }, terminal: { fontSize: 15 } },
    reads: { terminal: { fontSize: 15 } },
  },
])(
  'a value this build cannot use falls back for this run only: %j',
  ({ stored, reads }) => {
    fs.writeFileSync(settingsPath(), JSON.stringify(stored));
    expect(loadSettings()).toEqual(reads);
    setAttentionNotifications(false);
    const after = storedSettings();
    for (const [key, value] of Object.entries(stored)) {
      if (key === 'notifications') continue;
      expect(after[key]).toEqual(value);
    }
  }
);

it('a save to one field of a record keeps the fields beside it that this build did not understand', () => {
  fs.writeFileSync(
    settingsPath(),
    JSON.stringify({
      fromANewerBuild: { kept: true },
      notifications: {
        attention: 'true',
        dockBadge: false,
        fromANewerBuild: 'kept',
      },
      contextLabels: { hosted: false, futureField: true },
    })
  );
  const settings = setAttentionNotifications(true);
  expect(settings.notifications).toEqual({ attention: true, dockBadge: false });
  expect(storedSettings()).toEqual({
    fromANewerBuild: { kept: true },
    notifications: {
      attention: true,
      dockBadge: false,
      fromANewerBuild: 'kept',
    },
    contextLabels: { hosted: false, futureField: true },
  });
});

it('a safety control that is stored and not plainly on or off is unreadable, never off', () => {
  fs.writeFileSync(
    settingsPath(),
    JSON.stringify({ safety: { processKillGuard: 'yes' } })
  );
  expect(readSafetyControls()).toEqual({ status: 'unreadable' });
  fs.writeFileSync(settingsPath(), JSON.stringify({ safety: 'on' }));
  expect(readSafetyControls()).toEqual({ status: 'unreadable' });
  fs.writeFileSync(
    settingsPath(),
    JSON.stringify({ safety: { processKillGuard: true, fromANewerBuild: 1 } })
  );
  expect(readSafetyControls()).toEqual({
    status: 'ready',
    controls: { processKillGuard: true },
  });
  fs.writeFileSync(settingsPath(), JSON.stringify({ terminal: {} }));
  expect(readSafetyControls()).toEqual({ status: 'ready', controls: {} });
});

it.each([
  [null, 'all'],
  [{ projectPermissionModes: [] }, 'all'],
  [{ projectPermissionModes: { '/project': false } }, { '/project': 'all' }],
  [
    {
      projectPermissionModes: {
        '/project': { claude: 'future-mode', codex: 'auto' },
      },
    },
    { '/project': ['claude'] },
  ],
])(
  'reports the scope of an unreadable permission without changing saved choices (%j)',
  (agentSources, unreadablePermissions) => {
    fs.writeFileSync(settingsPath(), JSON.stringify({ agentSources }));
    expect(readSettings()).toMatchObject({
      status: 'ready',
      unreadablePermissions,
    });
    setAttentionNotifications(true);
    expect(storedSettings().agentSources).toEqual(agentSources);
  }
);

it('keeps an unfamiliar permission through launch until the operator replaces it', () => {
  const projectPermissionModes = {
    '/project': { claude: 'future-mode', codex: 'auto' },
  };
  fs.writeFileSync(
    settingsPath(),
    JSON.stringify({ agentSources: { projectPermissionModes } })
  );
  recordAgentSourceUse('/project', 'claude', 1);
  expect(storedSettings().agentSources).toMatchObject({
    projectPermissionModes,
  });
  expect(readSettings()).toMatchObject({
    unreadablePermissions: { '/project': ['claude'] },
    settings: {
      agentSources: {
        projectPermissionModes: { '/project': { codex: 'auto' } },
      },
    },
  });
  setAgentPermissionMode('/project', 'claude', 'prompt');
  expect(readSettings()).not.toHaveProperty('unreadablePermissions');
  expect(storedSettings().agentSources).toMatchObject({
    projectPermissionModes: { '/project': { claude: 'prompt', codex: 'auto' } },
  });
});

it('unreadable settings still permit the recovery window without enabling outbound work', () => {
  fs.mkdirSync(path.join(state.dir, 'settings.json'));
  expect(readSettings()).toEqual({ status: 'unreadable' });
  expect(readSafetyControls()).toEqual({ status: 'unreadable' });
  expect(loadSettings().contextLabels?.hosted).toBe(false);
  expect(loadSettings().appearance).toBeDefined();
  expect(() => setAttentionNotifications(true)).toThrow();
  expect(fs.statSync(path.join(state.dir, 'settings.json')).isDirectory()).toBe(
    true
  );
});

it.each([
  { mappings: 'damaged' },
  { mappings: [{ configuredSourceId: 'source' }] },
  { mappings: [], boundIdentities: [] },
  {
    mappings: [],
    boundIdentities: { source: { version: '1', nativeAgentIds: [123] } },
  },
])(
  'malformed projection schema remains recoverable instead of becoming an empty plan: %j',
  damage => {
    const file = path.join(state.dir, 'connected-agent-projection.json');
    fs.writeFileSync(
      file,
      JSON.stringify({ schemaVersion: 1, projectionVersion: 1, ...damage })
    );
    const plan = new FileConnectedAgentProjectionPlanStore(state.dir);
    expect(() =>
      plan.write({ projectionVersion: 1, mappings: [], boundIdentities: {} })
    ).toThrow(/needs recovery/);
  }
);

it('accepts legacy projection without identity bindings and unknown preference fields', () => {
  fs.writeFileSync(
    path.join(state.dir, 'connected-agent-projection.json'),
    JSON.stringify({ mappings: [], futureField: true })
  );
  expect(
    new FileConnectedAgentProjectionPlanStore(state.dir).read().boundIdentities
  ).toEqual({});
  fs.writeFileSync(
    path.join(state.dir, 'settings.json'),
    JSON.stringify({
      futureField: true,
      contextLabels: { hosted: false, futureField: true },
    })
  );
  expect(loadSettings().contextLabels?.hosted).toBe(false);
  expect(() => setAttentionNotifications(true)).not.toThrow();
});

it.each([
  { projects: { '/repo': { pins: 'damaged' } } },
  {
    projects: {
      '/repo': { usage: { shell: { launchCount: 'bad', lastLaunchedAt: 12 } } },
    },
  },
  { projectUsage: { '/repo': { shell: 'damaged' } } },
  { projectPins: { '/repo': [123] } },
])(
  'nested stored Launch Configuration choices cannot be dropped by an unrelated preference save: %j',
  launchConfigurations => {
    fs.writeFileSync(settingsPath(), JSON.stringify({ launchConfigurations }));
    setAttentionNotifications(true);
    expect(storedSettings().launchConfigurations).toEqual(launchConfigurations);
  }
);

it('retains pre-versioned numeric launch usage and pins through a preference save', () => {
  fs.writeFileSync(
    path.join(state.dir, 'settings.json'),
    JSON.stringify({
      launchConfigurations: {
        projectUsage: { '/repo': { shell: 42 } },
        projectPins: { '/repo': ['shell'] },
      },
    })
  );
  const settings = setAttentionNotifications(true);
  expect(settings.launchConfigurations?.projects['/repo']).toEqual({
    usage: { shell: { launchCount: 1, lastLaunchedAt: 42 } },
    pins: ['shell'],
  });
});
