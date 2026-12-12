import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readJsonFile } from './atomic-json-file';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { launchConfigurationId, SHELL_LAUNCH_TARGET_ID } from '@exawatt/core';

const electronState = vi.hoisted(() => ({ userData: '' }));

vi.mock('electron', () => ({
  app: { getPath: () => electronState.userData },
}));

import {
  deleteLaunchConfiguration,
  loadSettings,
  recordLaunchConfigurationSuccess,
  renameLaunchConfiguration,
  saveNamedLaunchConfiguration,
  setLaunchConfigurationPinned,
  setReentryRecapEnabled,
} from './settings-store';

const opus = {
  sourceId: 'claude-local',
  modelId: 'claude-opus-5',
  effort: 'high',
  labels: { source: 'Claude Code', model: 'Opus 5', effort: 'High' },
};

beforeEach(() => {
  electronState.userData = fs.mkdtempSync(
    path.join(os.tmpdir(), 'exawatt-launch-config-settings-')
  );
});

afterEach(() => {
  fs.rmSync(electronState.userData, { recursive: true, force: true });
});

describe('Launch Configuration settings persistence', () => {
  it('records only explicit successful launches and preserves unrelated settings', () => {
    const file = path.join(electronState.userData, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ terminal: { fontSize: 15 } }));

    saveNamedLaunchConfiguration(opus, 'Reviewer', 10);
    let settings = loadSettings();
    expect(settings.terminal).toEqual({ fontSize: 15 });
    expect(settings.launchConfigurations?.configurations[0].name).toBe(
      'Reviewer'
    );
    expect(settings.launchConfigurations?.projects).toEqual({});

    recordLaunchConfigurationSuccess('/alpha', opus, 20);
    recordLaunchConfigurationSuccess('/alpha', opus, 30);
    recordLaunchConfigurationSuccess('/alpha', { kind: 'shell' }, 40);
    settings = loadSettings();
    expect(
      settings.launchConfigurations?.projects['/alpha'].usage[
        launchConfigurationId(opus)
      ]
    ).toEqual({ launchCount: 2, lastLaunchedAt: 30 });
    expect(
      settings.launchConfigurations?.projects['/alpha'].usage[
        SHELL_LAUNCH_TARGET_ID
      ]
    ).toEqual({ launchCount: 1, lastLaunchedAt: 40 });
    // An unnamed launch is the model's own configuration, never the setup
    // named "Reviewer" on it.
    expect(
      settings.launchConfigurations?.configurations.map(({ name }) => name)
    ).toEqual(['Reviewer', null]);
  });

  it('persists Project-local pins and explicit rename/delete operations', () => {
    recordLaunchConfigurationSuccess('/alpha', opus, 20);
    const id = launchConfigurationId(opus);
    setLaunchConfigurationPinned('/alpha', id, true);
    setLaunchConfigurationPinned('/beta', SHELL_LAUNCH_TARGET_ID, true);
    renameLaunchConfiguration(id, 'Primary reviewer');
    // A name is identity: the pin moves to the named setup's id.
    const namedId = launchConfigurationId({
      ...opus,
      name: 'Primary reviewer',
    });
    let settings = loadSettings();
    expect(settings.launchConfigurations?.configurations[0].name).toBe(
      'Primary reviewer'
    );
    expect(settings.launchConfigurations?.projects['/alpha'].pins).toEqual([
      namedId,
    ]);
    expect(settings.launchConfigurations?.projects['/beta'].pins).toEqual([
      SHELL_LAUNCH_TARGET_ID,
    ]);

    deleteLaunchConfiguration(namedId);
    settings = loadSettings();
    expect(settings.launchConfigurations?.configurations).toEqual([]);
    expect(settings.launchConfigurations?.projects['/alpha']).toBeUndefined();
    expect(settings.launchConfigurations?.projects['/beta'].pins).toEqual([
      SHELL_LAUNCH_TARGET_ID,
    ]);
  });

  it('rejects invalid mutations without touching the durable file', () => {
    recordLaunchConfigurationSuccess('/alpha', opus, 20);
    const file = path.join(electronState.userData, 'settings.json');
    const before = fs.readFileSync(file, 'utf8');

    expect(() => saveNamedLaunchConfiguration(opus, '   ', 30)).toThrow(
      'Invalid Launch Configuration name'
    );
    expect(() =>
      setLaunchConfigurationPinned('/alpha', 'missing', true)
    ).toThrow('Launch target not found');
    expect(() =>
      recordLaunchConfigurationSuccess('/alpha', null, 40)
    ).toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('keeps a copy of settings holding a damaged pool before a launch rewrites that pool', () => {
    const file = path.join(electronState.userData, 'settings.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        terminal: { fontSize: 15 },
        launchConfigurations: {
          schemaVersion: 1,
          configurations: [
            { sourceId: '', modelId: 'broken' },
            { sourceId: 'codex', modelId: 'gpt', effort: '' },
          ],
          projects: { '/alpha': { usage: { forged: -1 }, pins: ['forged'] } },
        },
      })
    );
    const original = fs.readFileSync(file, 'utf8');
    // A damaged pool is that field's problem: the rest of the file reads.
    expect(loadSettings().terminal).toEqual({ fontSize: 15 });
    const settings = recordLaunchConfigurationSuccess('/alpha', opus, 40);
    expect(
      settings.launchConfigurations?.configurations.map(row => row.modelId)
    ).toContain(opus.modelId);
    expect(readJsonFile(file).status).toBe('ok');
    const copies = fs
      .readdirSync(electronState.userData)
      .filter(name => name.includes('.superseded-'));
    expect(copies).toHaveLength(1);
    expect(
      fs.readFileSync(path.join(electronState.userData, copies[0]), 'utf8')
    ).toBe(original);
    // The pool is now in the form this build stores: no second copy.
    recordLaunchConfigurationSuccess('/alpha', opus, 50);
    expect(
      fs
        .readdirSync(electronState.userData)
        .filter(name => name.includes('.superseded-'))
    ).toHaveLength(1);
  });

  it('leaves a newer build\'s pool on disk through an unrelated save, and keeps a copy before replacing it', () => {
    const file = path.join(electronState.userData, 'settings.json');
    const newer = {
      schemaVersion: 99,
      configurations: [{ id: 'from-a-newer-build', shape: 'unknown' }],
    };
    fs.writeFileSync(file, JSON.stringify({ launchConfigurations: newer }));
    setReentryRecapEnabled(false);
    expect(
      JSON.parse(fs.readFileSync(file, 'utf8')).launchConfigurations
    ).toEqual(newer);
    const before = fs.readFileSync(file, 'utf8');
    recordLaunchConfigurationSuccess('/alpha', opus, 40);
    const [copy] = fs
      .readdirSync(electronState.userData)
      .filter(name => name.includes('.superseded-'));
    expect(
      fs.readFileSync(path.join(electronState.userData, copy), 'utf8')
    ).toBe(before);
  });
});
