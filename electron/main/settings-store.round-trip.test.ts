/**
 * BUG-142 — every persisted settings field survives write → parse.
 *
 * BUG-044 shipped a fix that never worked: `settings:set-keyboard-shortcuts`
 * wrote `keyboardShortcuts` to `settings.json`, `parseSettings` never assigned
 * it back, and no test crossed the channel. A rebind vanished on relaunch,
 * and any other settings write (a whole-file rewrite at the time) erased it
 * from disk within the same session. This suite is the missing crossing, for
 * every field rather than the one that failed: the fixture map below is typed
 * over `keyof StoredSettings`, so adding a field to the interface without a
 * fixture here is a compile error, and `SETTINGS_KEYS` is asserted to be
 * exactly that key set.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  emptyKeyboardShortcutOverrides,
  emptyLaunchConfigurationPool,
  saveNamedLaunchConfiguration,
  type KeyboardShortcutOverridesV1,
} from '@exawatt/core';

const electronState = vi.hoisted(() => ({ userData: '' }));

vi.mock('electron', () => ({
  app: { getPath: () => electronState.userData },
}));

import {
  DEFAULT_ELECTRON_APPEARANCE_PREFERENCES,
  SETTINGS_KEYS,
  loadSettings,
  setKeyboardShortcutOverrides,
  setKeepAwakePolicy,
  setReentryRecapEnabled,
  updatePresentationPreferences,
  updateSettings,
  type StoredSettings,
} from './settings-store';

const REBIND: KeyboardShortcutOverridesV1 = {
  ...emptyKeyboardShortcutOverrides(),
  overrides: [
    { shortcutId: 'tab.close', keys: { key: 'w', modifiers: ['meta'] } },
    {
      shortcutId: 'palette.open',
      keys: [
        { key: 'k', modifiers: ['meta'] },
        { key: 'p', modifiers: ['ctrl', 'shift'] },
      ],
    },
  ],
};

/**
 * One representative value per persisted field. `-?` makes every key of the
 * interface mandatory here, so a new field cannot be added without also being
 * proven to round-trip.
 */
const FIXTURES: {
  [K in keyof StoredSettings]-?: NonNullable<StoredSettings[K]>;
} = {
  terminal: {
    fontFamily: '"MesloLGS For Powerline", Menlo, monospace',
    fontSize: 14,
    lineHeight: 1,
    letterSpacing: -1,
    fontStrokeWidth: 0.15,
  },
  notifications: { attention: true, dockBadge: true },
  power: { keepAwake: 'ac-and-battery' },
  contextLabels: { hosted: false },
  conversationSummaries: { hosted: false },
  goalVisuals: { enabled: false },
  reentryRecap: { enabled: false },
  claudePlanWindows: { enabled: false },
  codexPlanWindows: { enabled: false },
  googlePlanWindows: { enabled: false },
  safety: { processKillGuard: true },
  operatorProfile: {
    autoPublish: true,
    startedAt: '2026-08-03T18:00:00.000Z',
    lastSyncedAt: '2026-09-16T12:00:00.000Z',
    profileEnabled: true,
  },
  agentSources: {
    projectLastUsed: { '/w/acme': 'claude-local' },
    sourceRecency: { 'claude-local': 1_700_000_000_000 },
    projectPermissionModes: { '/w/acme': { 'claude-local': 'auto' } },
  },
  launchConfigurations: saveNamedLaunchConfiguration(
    emptyLaunchConfigurationPool(),
    {
      sourceId: 'claude-local',
      modelId: 'claude-opus-5',
      effort: 'high',
      labels: { source: 'Claude Code', model: 'Opus 5', effort: 'High' },
    },
    'Reviewer',
    10
  ),
  appearance: DEFAULT_ELECTRON_APPEARANCE_PREFERENCES,
  presentation: { schemaVersion: 1, fleetView: 'v2', fleetMaterial: 'glazed' },
  keyboardShortcuts: REBIND,
  analytics: {
    optedOut: false,
    installationId: '0b8e4f5e-3c1d-4a2b-9f6e-7d8c9b0a1e2f',
  },
};

const settingsFile = () => path.join(electronState.userData, 'settings.json');

/** Stores `values` through the one settings writer. */
function store(values: StoredSettings): void {
  updateSettings(settings => {
    Object.assign(settings, values);
  });
}

const stored = () =>
  JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) as Record<
    string,
    unknown
  >;
const setAsides = () =>
  fs
    .readdirSync(electronState.userData)
    .filter(name => name.includes('.superseded-'));

beforeEach(() => {
  electronState.userData = fs.mkdtempSync(
    path.join(os.tmpdir(), 'exawatt-settings-round-trip-')
  );
});

afterEach(() => {
  fs.rmSync(electronState.userData, { recursive: true, force: true });
});

describe('the settings schema', () => {
  it('declares exactly the fields the interface has', () => {
    expect([...SETTINGS_KEYS].sort()).toEqual(Object.keys(FIXTURES).sort());
  });

  it.each(Object.keys(FIXTURES) as (keyof StoredSettings)[])(
    '%s survives write → parse unchanged',
    key => {
      store({ [key]: FIXTURES[key] });
      expect(loadSettings()).toEqual({ [key]: FIXTURES[key] });
    }
  );

  it('the whole file survives write → parse unchanged', () => {
    store(FIXTURES);
    expect(loadSettings()).toEqual(FIXTURES);
  });

  it('a change cannot add a key the schema does not declare', () => {
    store({
      ...FIXTURES,
      ...({ notASetting: { leaked: true } } as object),
    });
    expect(stored()).toEqual(FIXTURES);
  });

  it.each(Object.keys(FIXTURES) as (keyof StoredSettings)[])(
    'rewriting %s in the form this build stores needs no copy kept',
    key => {
      // Every stored record is in its canonical form, so replacing one is
      // never mistaken for replacing something this build could not read.
      store(FIXTURES);
      updateSettings(settings => {
        delete settings[key];
      });
      store({ [key]: FIXTURES[key] });
      expect(loadSettings()).toEqual(FIXTURES);
      expect(setAsides()).toEqual([]);
    }
  );
});

describe('keyboard overrides (BUG-044, read side)', () => {
  it('a rebind survives a relaunch', () => {
    setKeyboardShortcutOverrides(REBIND);
    expect(loadSettings().keyboardShortcuts).toEqual(REBIND);
  });

  it('another settings write in the same session leaves the rebind on disk', () => {
    setKeyboardShortcutOverrides(REBIND);
    setReentryRecapEnabled(false);
    expect(loadSettings()).toEqual({
      keyboardShortcuts: REBIND,
      reentryRecap: { enabled: false },
    });
  });

  it('a deliberate reset is stored as a choice, not as never having chosen', () => {
    setKeyboardShortcutOverrides(REBIND);
    setKeyboardShortcutOverrides(emptyKeyboardShortcutOverrides());
    expect(loadSettings().keyboardShortcuts).toEqual(
      emptyKeyboardShortcutOverrides()
    );
    expect(loadSettings().keyboardShortcuts).toBeDefined();
  });

  it('a device that never stored a choice reads as absent', () => {
    store({ terminal: { fontSize: 15 } });
    expect(loadSettings().keyboardShortcuts).toBeUndefined();
  });
});

describe('safety controls (ENG-044)', () => {
  it('keeps only explicit choices for declared controls', () => {
    fs.mkdirSync(electronState.userData, { recursive: true });
    fs.writeFileSync(
      settingsFile(),
      JSON.stringify({
        safety: { processKillGuard: false, controlFromANewerBuild: true },
      })
    );
    expect(loadSettings().safety).toEqual({ processKillGuard: false });
  });

  it('reads a malformed choice as no choice, which is off', () => {
    fs.mkdirSync(electronState.userData, { recursive: true });
    fs.writeFileSync(
      settingsFile(),
      JSON.stringify({ safety: { processKillGuard: 'yes' } })
    );
    expect(loadSettings().safety?.processKillGuard).toBeUndefined();
  });
});

describe('device-local power preference', () => {
  it('changes only power policy and survives an unrelated settings write', () => {
    store(FIXTURES);
    setKeepAwakePolicy('never');
    expect(loadSettings()).toEqual({
      ...FIXTURES,
      power: { keepAwake: 'never' },
    });
    setReentryRecapEnabled(false);
    expect(loadSettings().power).toEqual({ keepAwake: 'never' });
  });

  it('rejects invalid direct writes without changing the persisted preference', () => {
    setKeepAwakePolicy('never');
    expect(() => setKeepAwakePolicy('always' as 'never')).toThrow();
    expect(loadSettings().power).toEqual({ keepAwake: 'never' });
  });
});

describe('presentation choices', () => {
  it('keeps an explicit material without requiring a view choice', () => {
    updatePresentationPreferences({ field: 'fleetMaterial', value: 'acrylic' });
    expect(loadSettings().presentation).toEqual({
      schemaVersion: 1,
      fleetMaterial: 'acrylic',
    });
  });

  it('does not persist a default, preserves an explicit v1, and can clear a choice', () => {
    expect(loadSettings().presentation).toBeUndefined();
    updatePresentationPreferences({ field: 'fleetView', value: 'v1' });
    setReentryRecapEnabled(false);
    expect(loadSettings().presentation?.fleetView).toBe('v1');
    updatePresentationPreferences({ field: 'fleetView', value: null });
    expect(loadSettings().presentation).toBeUndefined();
    expect(loadSettings().reentryRecap).toEqual({ enabled: false });
  });
  it.each([
    { schemaVersion: 2, fleetView: 'v3' },
    { schemaVersion: 1, fleetView: 4 },
    null,
  ])(
    'reads unsupported presentation as absent without quarantining other settings: %j',
    presentation => {
      fs.writeFileSync(
        settingsFile(),
        JSON.stringify({ terminal: { fontSize: 15 }, presentation })
      );
      expect(loadSettings()).toEqual({ terminal: { fontSize: 15 } });
      expect(fs.existsSync(settingsFile())).toBe(true);
      setReentryRecapEnabled(false);
      expect(loadSettings().terminal?.fontSize).toBe(15);
    }
  );
  it('applies independent renderer intents to persisted truth, including resets', () => {
    fs.writeFileSync(settingsFile(), JSON.stringify(FIXTURES));
    updatePresentationPreferences({ field: 'fleetView', value: 'v2' });
    updatePresentationPreferences({
      field: 'fleetMaterial',
      value: 'anodized',
    });
    expect(loadSettings().presentation).toEqual({
      schemaVersion: 1,
      fleetView: 'v2',
      fleetMaterial: 'anodized',
    });
    updatePresentationPreferences({ field: 'fleetView', value: null });
    expect(loadSettings().presentation).toEqual({
      schemaVersion: 1,
      fleetMaterial: 'anodized',
    });
    updatePresentationPreferences({ field: 'fleetMaterial', value: null });
    expect(loadSettings().presentation).toBeUndefined();
    expect(loadSettings().terminal).toEqual(FIXTURES.terminal);
  });
  it.each([
    null,
    [],
    {},
    { field: 'theme', value: 'v2' },
    { field: 'fleetView' },
    { field: 'fleetView', value: 'v3' },
    { field: 'fleetMaterial', value: 'unknown' },
    { field: 'fleetView', value: 'v2', fleetMaterial: 'matte' },
  ])('rejects malformed intents without changing settings: %j', update => {
    const before = loadSettings();
    expect(() => updatePresentationPreferences(update)).toThrow();
    expect(loadSettings()).toEqual(before);
  });
  it('rejects invalid writes without deleting the saved choice', () => {
    updatePresentationPreferences({ field: 'fleetView', value: 'v2' });
    expect(() => updatePresentationPreferences({ schemaVersion: 2 })).toThrow();
    expect(loadSettings().presentation?.fleetView).toBe('v2');
  });
});
