import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  StorageHealth,
  StorageRecoveryAction,
  StorageStoreId,
} from '@exawatt/core/desktop-bridge';
import { NoticeLaneProvider } from '@/components/ui/notice-lane';
import {
  installBridgeDouble,
  removeBridgeDouble,
} from '@/test-support/desktop-bridge-double';
import { StorageHealthNotice } from './storage-health-notice';

const HEALTHY: StorageHealth = { recovery: [], saveFailure: null };
const SETTINGS_DAMAGED: StorageHealth = {
  recovery: [
    {
      store: 'settings',
      canRestore: true,
      file: '/data/settings.json',
      preservedFile: '/data/settings.json.corrupt-1',
    },
  ],
  saveFailure: null,
};

function bridge(first: StorageHealth) {
  let push: ((health: StorageHealth) => void) | undefined;
  const storage = {
    health: vi.fn(async (): Promise<StorageHealth> => first),
    recover: vi.fn(
      async (
        _store: StorageStoreId,
        _action: StorageRecoveryAction
      ): Promise<StorageHealth> => HEALTHY
    ),
    reveal: vi.fn(async (_store: StorageStoreId) => {}),
    onHealthChanged: vi.fn((handler: (health: StorageHealth) => void) => {
      push = handler;
      return () => {
        push = undefined;
      };
    }),
  };
  installBridgeDouble({ storage });
  return {
    storage,
    push: (health: StorageHealth) => act(() => push?.(health)),
  };
}

function show() {
  return render(
    <NoticeLaneProvider>
      <StorageHealthNotice />
    </NoticeLaneProvider>
  );
}

const saveFailure = () => document.querySelector('[data-storage-save-failure]');
const recovery = (store: StorageStoreId) =>
  document.querySelector(`[data-storage-recovery="${store}"]`);
const action = (name: string) =>
  document.querySelector<HTMLButtonElement>(
    `[data-storage-recovery-action="${name}"]`
  );

afterEach(() => {
  removeBridgeDouble();
});

describe('storage health notice', () => {
  it('shows nothing while every store is healthy', async () => {
    const { storage } = bridge(HEALTHY);
    show();
    await waitFor(() => expect(storage.health).toHaveBeenCalled());
    expect(saveFailure()).toBeNull();
    expect(document.querySelector('[data-storage-recovery]')).toBeNull();
  });

  it('shows a failing workspace save for exactly as long as main reports it', async () => {
    const { push } = bridge(HEALTHY);
    show();
    push({ recovery: [], saveFailure: { since: 1, attempts: 2 } });
    await waitFor(() => expect(saveFailure()).not.toBeNull());
    push(HEALTHY);
    await waitFor(() => expect(saveFailure()).toBeNull());
  });

  it('can check again after a failed read without hiding a pending recovery', async () => {
    const { storage } = bridge(SETTINGS_DAMAGED);
    storage.health.mockRejectedValueOnce(new Error('unavailable'));
    show();
    const retry = () =>
      document.querySelector<HTMLButtonElement>(
        '[data-storage-health-unavailable] button'
      );
    await waitFor(() => expect(retry()).not.toBeNull());
    fireEvent.click(retry()!);
    await waitFor(() => expect(recovery('settings')).not.toBeNull());
  });

  it('distinguishes a save blocked by new damage from one being retried', async () => {
    const { push } = bridge(HEALTHY);
    show();
    push({
      recovery: [
        { store: 'workspace', canRestore: false, file: 'workspace.json' },
      ],
      saveFailure: { since: 1, attempts: 1 },
    });
    await waitFor(() =>
      expect(saveFailure()).toHaveAttribute(
        'data-storage-save-failure',
        'blocked'
      )
    );
  });

  it('offers restore and fresh for a damaged settings file, and clears once main recovers it', async () => {
    const { storage } = bridge(SETTINGS_DAMAGED);
    show();
    await waitFor(() => expect(recovery('settings')).not.toBeNull());
    expect(action('fresh')).not.toBeNull();
    fireEvent.click(action('restore')!);
    await waitFor(() => expect(recovery('settings')).toBeNull());
    expect(storage.recover.mock.calls).toEqual([['settings', 'restore']]);
  });

  it('offers no restore when no saved copy exists', async () => {
    const { storage } = bridge({
      recovery: [
        { store: 'closed-sessions', canRestore: false, file: '/data/c.json' },
      ],
      saveFailure: null,
    });
    show();
    await waitFor(() => expect(recovery('closed-sessions')).not.toBeNull());
    expect(action('restore')).toBeNull();
    fireEvent.click(action('fresh')!);
    await waitFor(() =>
      expect(storage.recover.mock.calls).toEqual([['closed-sessions', 'fresh']])
    );
  });

  it('keeps the choice open when a recovery is refused', async () => {
    const { storage } = bridge(SETTINGS_DAMAGED);
    storage.recover.mockRejectedValueOnce(new Error('copy unreadable'));
    show();
    await waitFor(() => expect(recovery('settings')).not.toBeNull());
    fireEvent.click(action('restore')!);
    await waitFor(() => expect(action('restore')).toBeEnabled());
    expect(recovery('settings')).not.toBeNull();
    fireEvent.click(action('reveal')!);
    await waitFor(() =>
      expect(storage.reveal.mock.calls).toEqual([['settings']])
    );
  });

  it('leaves the workspace to its own recovery screen', async () => {
    const { storage } = bridge({
      recovery: [
        { store: 'workspace', canRestore: true, file: '/data/workspace.json' },
      ],
      saveFailure: null,
    });
    show();
    await waitFor(() => expect(storage.health).toHaveBeenCalled());
    await act(async () => {});
    expect(document.querySelector('[data-storage-recovery]')).toBeNull();
  });

  it('does not let a slow first read replace a newer push', async () => {
    let answer!: (health: StorageHealth) => void;
    const { storage, push } = bridge(HEALTHY);
    storage.health.mockImplementationOnce(
      () =>
        new Promise<StorageHealth>(resolve => {
          answer = resolve;
        })
    );
    show();
    push(SETTINGS_DAMAGED);
    await waitFor(() => expect(recovery('settings')).not.toBeNull());
    await act(async () => answer(HEALTHY));
    expect(recovery('settings')).not.toBeNull();
  });
});
