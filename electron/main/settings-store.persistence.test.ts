import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { recordOperatorStatsSyncEvent } from './operator-stats-ipc';
import { readJsonFile } from './atomic-json-file';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electronState = vi.hoisted(() => ({ userData: '' }));

vi.mock('electron', () => ({
  app: { getPath: () => electronState.userData },
}));

import {
  CLASSIC_RECOVERY_ELECTRON_APPEARANCE_PREFERENCES,
  loadSettings,
  readSettings,
  recoverSettings,
  recordOperatorProfilePublicationState,
  recordOperatorStatsSync,
  setAppearancePreferences,
  setHostedContextLabels,
  setOperatorAutoPublish,
  setReentryRecapEnabled,
} from './settings-store';

const classic = {
  schemaVersion: 1,
  selection: { mode: 'manual', themeId: 'exawatt-classic-dark' },
  accentSource: 'theme',
  interfaceFont: 'theme',
  interfaceScale: 100,
  contrast: 'system',
  transparency: 'system',
} as const;
const normalizedClassic = CLASSIC_RECOVERY_ELECTRON_APPEARANCE_PREFERENCES;

beforeEach(() => {
  electronState.userData = fs.mkdtempSync(
    path.join(os.tmpdir(), 'exawatt-appearance-settings-')
  );
});

afterEach(() => {
  fs.rmSync(electronState.userData, { recursive: true, force: true });
});

describe('appearance settings persistence', () => {
  it('round-trips atomically while preserving unrelated settings', () => {
    const file = path.join(electronState.userData, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ terminal: { fontSize: 15 } }));

    expect(setAppearancePreferences(classic)).toEqual({
      terminal: { fontSize: 15 },
      appearance: normalizedClassic,
    });
    expect(loadSettings()).toEqual({
      terminal: { fontSize: 15 },
      appearance: normalizedClassic,
    });
    expect(
      fs
        .readdirSync(electronState.userData)
        .filter(name => name.includes('.tmp-'))
    ).toEqual([]);
  });

  it('rejects unknown themes without touching the settings file', () => {
    const file = path.join(electronState.userData, 'settings.json');
    fs.writeFileSync(
      file,
      JSON.stringify({ notifications: { attention: true } })
    );
    const before = fs.readFileSync(file, 'utf8');

    expect(() =>
      setAppearancePreferences({
        ...classic,
        selection: { mode: 'manual', themeId: 'exawatt-remote-dark' },
      })
    ).toThrow('Invalid or unavailable');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('records a hosted-feature choice without ever writing a default', () => {
    const file = path.join(electronState.userData, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ terminal: { fontSize: 15 } }));
    const before = fs.readFileSync(file, 'utf8');

    // Reading resolves the default in memory; the file keeps its silence, so
    // an operator who never chose is never recorded as having chosen.
    expect(loadSettings().contextLabels?.hosted !== false).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);

    expect(setHostedContextLabels(false)).toEqual({
      terminal: { fontSize: 15 },
      contextLabels: { hosted: false },
    });
    expect(loadSettings().contextLabels).toEqual({ hosted: false });
    expect(setHostedContextLabels(true).contextLabels).toEqual({
      hosted: true,
    });
    expect(loadSettings()).toEqual({
      terminal: { fontSize: 15 },
      contextLabels: { hosted: true },
    });
  });

  it('records a recap choice without ever writing a default', () => {
    const file = path.join(electronState.userData, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ terminal: { fontSize: 15 } }));
    const before = fs.readFileSync(file, 'utf8');

    // Reading resolves the default in memory; the file keeps its silence.
    expect(loadSettings().reentryRecap?.enabled !== false).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);

    expect(setReentryRecapEnabled(false)).toEqual({
      terminal: { fontSize: 15 },
      reentryRecap: { enabled: false },
    });
    expect(loadSettings().reentryRecap).toEqual({ enabled: false });
    expect(setReentryRecapEnabled(true).reentryRecap).toEqual({
      enabled: true,
    });
    expect(loadSettings()).toEqual({
      terminal: { fontSize: 15 },
      reentryRecap: { enabled: true },
    });
  });

  it('records a publishing choice without ever writing a default — absent is OFF', () => {
    const file = path.join(electronState.userData, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ terminal: { fontSize: 15 } }));
    const before = fs.readFileSync(file, 'utf8');

    // ENG-035 / decision `0029`: absent means OFF — opt-in, the opposite
    // default from every other switch here — and reading never writes.
    expect(loadSettings().operatorProfile?.autoPublish === true).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);

    const consentAt = Date.parse('2026-08-16T18:00:00.000Z');
    expect(setOperatorAutoPublish(true, () => consentAt)).toEqual({
      terminal: { fontSize: 15 },
      operatorProfile: {
        autoPublish: true,
        startedAt: '2026-08-16T18:00:00.000Z',
      },
    });
    expect(loadSettings().operatorProfile).toEqual({
      autoPublish: true,
      startedAt: '2026-08-16T18:00:00.000Z',
    });
    expect(setOperatorAutoPublish(false).operatorProfile).toEqual({
      autoPublish: false,
      startedAt: '2026-08-16T18:00:00.000Z',
    });
    expect(loadSettings()).toEqual({
      terminal: { fontSize: 15 },
      operatorProfile: {
        autoPublish: false,
        startedAt: '2026-08-16T18:00:00.000Z',
      },
    });
  });

  it('records hosted profile truth without moving first consent', () => {
    setOperatorAutoPublish(true, () => Date.parse('2026-08-03T18:00:00.000Z'));

    expect(
      recordOperatorProfilePublicationState({
        startedAt: '2026-08-04T18:00:00.000Z',
        lastSyncedAt: '2026-08-16T19:00:00.000Z',
        profileEnabled: true,
      }).operatorProfile
    ).toEqual({
      autoPublish: true,
      startedAt: '2026-08-03T18:00:00.000Z',
      lastSyncedAt: '2026-08-16T19:00:00.000Z',
      profileEnabled: true,
    });
  });

  // BUG-164: the cursor lets a sync resume where it stopped; the failure
  // record lets a relaunch say publishing stopped instead of looking idle.
  it.each(['session', 'identity'])(
    'persists %s network errors through the real IPC parser',
    detail => {
      const record = vi.fn();
      setOperatorAutoPublish(true);
      recordOperatorStatsSyncEvent(
        {
          kind: 'failed',
          at: new Date().toISOString(),
          failure: 'account',
          retryable: true,
          status: 0,
          code: null,
          detail,
        },
        record
      );
      const event = expect.objectContaining({
        failure: 'account',
        status: null,
        detail,
      });
      expect(loadSettings().operatorProfile?.lastFailure).toMatchObject({
        failure: 'account',
        retryable: true,
      });
      expect(record).toHaveBeenCalledExactlyOnceWith(
        'operator-stats.sync-failed',
        event
      );
    }
  );


  it('moves the publication cursor on success and remembers failure until then', () => {
    setOperatorAutoPublish(true, () => Date.parse('2026-08-03T18:00:00.000Z'));
    recordOperatorStatsSync({
      kind: 'published',
      at: '2026-09-14T01:08:53.000Z',
      coverage: { from: '2026-08-03', through: '2026-09-13' },
      derivation: 2,
    });
    recordOperatorStatsSync({
      kind: 'failed',
      at: '2026-09-14T07:54:27.000Z',
      failure: 'rejected',
      retryable: false,
      status: 400,
      code: 'invalid_request',
      detail: 'problem reading',
    });

    const failing = loadSettings().operatorProfile;
    expect(failing).toMatchObject({
      lastSyncedAt: '2026-09-14T01:08:53.000Z',
      publishedThrough: '2026-09-13',
      publishedDerivation: 2,
      lastFailure: {
        at: '2026-09-14T07:54:27.000Z',
        failure: 'rejected',
        retryable: false,
        code: 'invalid_request',
      },
    });
    // The reason is logged, never stored.
    expect(failing?.lastFailure).not.toHaveProperty('detail');

    recordOperatorStatsSync({
      kind: 'published',
      at: '2026-09-24T02:00:00.000Z',
      coverage: { from: '2026-09-17', through: '2026-09-23' },
    });
    const recovered = loadSettings().operatorProfile;
    expect(recovered?.lastFailure).toBeUndefined();
    expect(recovered).toMatchObject({
      publishedThrough: '2026-09-23',
      publishedDerivation: 2,
      startedAt: '2026-08-03T18:00:00.000Z',
    });
  });

  it('keeps unparseable settings read-only until recovery is chosen, and restores the saved copy', () => {
    const file = path.join(electronState.userData, 'settings.json');
    expect(loadSettings()).toEqual({});
    setHostedContextLabels(false);
    setReentryRecapEnabled(false);
    fs.writeFileSync(file, '{');
    const recovery = loadSettings();
    expect(readSettings()).toEqual({ status: 'unreadable' });
    expect(recovery.appearance).toEqual(normalizedClassic);
    expect(recovery.contextLabels?.hosted).toBe(false);
    expect(recovery.conversationSummaries?.hosted).toBe(false);
    expect(recovery.reentryRecap?.enabled).toBe(false);
    expect(recovery.claudePlanWindows?.enabled).toBe(false);
    expect(recovery.operatorProfile?.autoPublish).toBe(false);
    expect(() => setHostedContextLabels(true)).toThrow(/needs recovery/);
    const preserved = readJsonFile(file);
    if (preserved.status !== 'corrupt')
      throw new Error('Expected preserved corruption');
    expect(fs.readFileSync(preserved.recoveryFile, 'utf8')).toBe('{');

    // The copy saved before the damage comes back; the damaged bytes stay.
    recoverSettings('restore');
    expect(loadSettings()).toEqual({ contextLabels: { hosted: false } });
    expect(setHostedContextLabels(true).contextLabels).toEqual({
      hosted: true,
    });
    expect(fs.readFileSync(preserved.recoveryFile, 'utf8')).toBe('{');
  });

  it('does not trust a document put back by hand until recovery is chosen', () => {
    const file = path.join(electronState.userData, 'settings.json');
    fs.writeFileSync(file, '{');
    loadSettings();
    fs.writeFileSync(
      file,
      JSON.stringify({ terminal: { fontSize: 15 }, appearance: classic })
    );
    expect(() => setHostedContextLabels(true)).toThrow(/needs recovery/);
    recoverSettings('restore');
    expect(loadSettings()).toEqual({
      terminal: { fontSize: 15 },
      appearance: normalizedClassic,
    });
  });
});
