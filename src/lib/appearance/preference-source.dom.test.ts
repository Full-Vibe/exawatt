// Named as a DOM suite because web preferences use storage and window events.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLASSIC_RECOVERY_APPEARANCE_PREFERENCES,
  DEFAULT_APPEARANCE_PREFERENCES,
} from './resolve-appearance';
import {
  APPEARANCE_MIRROR_STORAGE_KEY,
  createAppearancePreferenceSource,
  readAppearanceMirror,
} from './preference-source';
import {
  installBridgeDouble,
  removeBridgeDouble,
} from '@/test-support/desktop-bridge-double';
import { readySettings } from '@/test-support/settings-read';

const defaults = structuredClone(DEFAULT_APPEARANCE_PREFERENCES);
const classic = structuredClone(CLASSIC_RECOVERY_APPEARANCE_PREFERENCES);

afterEach(() => {
  window.localStorage.clear();
  removeBridgeDouble();
});

describe('appearance preference sources', () => {
  it('uses web storage, validates reads, and notifies the current window', async () => {
    const source = createAppearancePreferenceSource();
    expect(source.kind).toBe('web');
    const changed = vi.fn();
    const unsubscribe = source.subscribe(changed);

    await expect(source.load()).resolves.toEqual(defaults);
    await expect(source.save(classic)).resolves.toEqual(classic);
    expect(readAppearanceMirror()).toEqual(classic);
    expect(changed).toHaveBeenCalledWith(classic);
    unsubscribe();
  });

  it('replaces corrupt mirrors with the explicit Classic recovery', async () => {
    window.localStorage.setItem(
      APPEARANCE_MIRROR_STORAGE_KEY,
      JSON.stringify({
        ...classic,
        selection: { mode: 'manual', themeId: 'not-a-built-in' },
      })
    );
    const source = createAppearancePreferenceSource();
    await expect(source.load()).resolves.toEqual(classic);
    expect(readAppearanceMirror()).toEqual(classic);
  });

  it('keeps missing and corrupt Electron preferences distinct', async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce(readySettings({}))
      .mockResolvedValueOnce(
        readySettings({ appearance: { schemaVersion: 1 } as never })
      );
    installBridgeDouble({
      platform: 'darwin',
      settings: {
        get,
        setAppearance: vi.fn(),
        onChanged: vi.fn(() => vi.fn()),
      },
    });

    const source = createAppearancePreferenceSource();
    await expect(source.load()).resolves.toEqual(defaults);
    await expect(source.load()).resolves.toEqual(classic);
  });

  it('treats Electron settings as authoritative', async () => {
    const onChanged = vi.fn(() => vi.fn());
    const settings = {
      get: vi.fn().mockResolvedValue(readySettings({ appearance: classic })),
      setAppearance: vi.fn().mockResolvedValue({ appearance: classic }),
      onChanged,
    };
    installBridgeDouble({
      platform: 'darwin',
      settings,
    });

    const source = createAppearancePreferenceSource();
    expect(source.kind).toBe('electron');
    await expect(source.load()).resolves.toEqual(classic);
    await source.save(classic);
    expect(settings.setAppearance).toHaveBeenCalledWith(classic);
  });
});
