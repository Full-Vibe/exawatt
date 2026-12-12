import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useWorkspaceState } from './use-workspace-state';
import { WorkspaceStorageRecovery } from './workspace-storage-recovery';
import {
  installBridgeDouble,
  removeBridgeDouble,
} from '@/test-support/desktop-bridge-double';
import type {
  StorageHealth,
  StorageRecoveryAction,
  StorageStoreId,
} from '@exawatt/core/desktop-bridge';

vi.mock('@/lib/projects/registry', () => ({
  listProjects: vi.fn(async () => []),
}));

const DAMAGED: StorageHealth = {
  recovery: [
    {
      store: 'workspace',
      canRestore: true,
      file: '/saved/workspace.json',
      preservedFile: '/saved/workspace.corrupt',
    },
  ],
  saveFailure: null,
};
const HEALTHY: StorageHealth = { recovery: [], saveFailure: null };

function bridge() {
  const workspace = {
    load: vi.fn(async (): Promise<unknown> => {
      throw new Error('read failed');
    }),
    recovery: vi.fn(async () => ({ previousRunInterrupted: false })),
    save: vi.fn(async (_layout: unknown) => {}),
  };
  const storage = {
    health: vi.fn(async (): Promise<StorageHealth> => DAMAGED),
    recover: vi.fn(
      async (
        _store: StorageStoreId,
        _action: StorageRecoveryAction
      ): Promise<StorageHealth> => HEALTHY
    ),
    reveal: vi.fn(async (_store: StorageStoreId) => {}),
  };
  const offExit = vi.fn();
  const create = vi.fn();
  const changeModel = vi.fn();
  installBridgeDouble({
    workspace,
    storage,
    pty: {
      create,
      changeModel,
      list: vi.fn(async () => []),
      closedSessions: vi.fn(async () => []),
      onExit: vi.fn(() => offExit),
      focus: vi.fn(async () => {}),
    },
  });
  return { workspace, storage, offExit, create, changeModel };
}

const RESTORED = {
  v: 7,
  activeDir: '/restored',
  lastUsedDir: '/restored',
  projects: [
    {
      dir: '/restored',
      name: 'Restored',
      color: '#19E6FF',
      activeTabId: null,
      tabs: [],
    },
  ],
};

function action(name: string) {
  return document.querySelector<HTMLButtonElement>(
    `[data-workspace-recovery-action="${name}"]`
  );
}

afterEach(() => {
  removeBridgeDouble();
});

describe('workspace storage recovery', () => {
  it('blocks readiness and shutdown writes after failed hydration, and a retry only reads again', async () => {
    const { workspace, storage, offExit } = bridge();
    const { result } = renderHook(() => useWorkspaceState());
    await waitFor(() =>
      expect(result.current.workspaceLoadFailure).toEqual({
        required: true,
        canRestore: true,
        originalFile: '/saved/workspace.json',
        recoveryFile: '/saved/workspace.corrupt',
      })
    );
    expect(result.current.ready).toBe(false);
    act(() => window.dispatchEvent(new Event('beforeunload')));
    expect(workspace.save).not.toHaveBeenCalled();
    // Still damaged: the same failure comes back and nothing was recovered.
    await act(async () => {
      await result.current.retryWorkspaceLoad();
    });
    await waitFor(() =>
      expect(result.current.workspaceLoadFailure?.required).toBe(true)
    );
    expect(result.current.ready).toBe(false);
    workspace.load.mockResolvedValue(RESTORED);
    await act(async () => {
      await result.current.retryWorkspaceLoad();
    });
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.activeProject?.dir).toBe('/restored');
    expect(storage.recover).not.toHaveBeenCalled();
    expect(workspace.load).toHaveBeenCalledTimes(3);
    expect(offExit).toHaveBeenCalledTimes(2);
  });

  it('keeps a generic read failure visible when storage health cannot be read', async () => {
    const { workspace, storage } = bridge();
    storage.health.mockRejectedValue(new Error('IPC unavailable'));
    const { result } = renderHook(() => useWorkspaceState());
    await waitFor(() =>
      expect(result.current.workspaceLoadFailure).toEqual({ required: false })
    );
    expect(result.current.ready).toBe(false);
    workspace.load.mockResolvedValue(null);
    await act(async () => {
      await result.current.retryWorkspaceLoad();
    });
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(storage.recover).not.toHaveBeenCalled();
  });

  it('reads a failed load with no quarantine as unreadable, not damaged', async () => {
    const { storage } = bridge();
    storage.health.mockResolvedValue(HEALTHY);
    const { result } = renderHook(() => useWorkspaceState());
    await waitFor(() =>
      expect(result.current.workspaceLoadFailure).toEqual({ required: false })
    );
  });

  it('does not treat an unsupported saved document as a fresh workspace', async () => {
    const { workspace } = bridge();
    workspace.load.mockResolvedValue({ v: 999, projects: [] });
    const { result } = renderHook(() => useWorkspaceState());
    await waitFor(() =>
      expect(result.current.workspaceLoadFailure).not.toBeNull()
    );
    expect(result.current.ready).toBe(false);
    act(() => window.dispatchEvent(new Event('beforeunload')));
    expect(workspace.save).not.toHaveBeenCalled();
  });

  it('hydrates an unsupported source without admitting runtime commands or losing its record', async () => {
    const { workspace, create, changeModel } = bridge();
    const saved = {
      kind: 'session',
      id: 'unsupported',
      durableSessionId: 'durable-unsupported',
      harness: 'future-source',
      title: 'Keep the original purpose',
      titleKind: 'operator',
      cwd: '/saved',
      harnessSessionId: 'exact-provider-id',
      lifecycle: 'stopped-clean',
      vendorThread: { opaque: 'kept' },
    };
    workspace.load.mockResolvedValue({
      v: 7,
      activeDir: '/saved',
      lastUsedDir: '/saved',
      projects: [
        { dir: '/saved', name: 'Saved', activeTabId: saved.id, tabs: [saved] },
      ],
    });
    const { result } = renderHook(() => useWorkspaceState());
    await waitFor(() => expect(result.current.ready).toBe(true));
    await act(async () => {
      expect(await result.current.resumeTab(saved.id)).toBe(false);
      await expect(
        result.current.changeSessionModel(saved.id, { model: 'replacement' })
      ).rejects.toThrow();
    });
    expect(create).not.toHaveBeenCalled();
    expect(changeModel).not.toHaveBeenCalled();
    expect(result.current.activeProject?.tabs[0]).toMatchObject({
      harness: saved.harness,
      lifecycle: saved.lifecycle,
      harnessSessionId: saved.harnessSessionId,
    });
    act(() => window.dispatchEvent(new Event('beforeunload')));
    await waitFor(() => expect(workspace.save).toHaveBeenCalled());
    expect(workspace.save.mock.calls.at(-1)?.[0]).toMatchObject({
      projects: [
        {
          tabs: [{ harness: saved.harness, vendorThread: saved.vendorThread }],
        },
      ],
    });
  });

  it('restores the saved copy through main, then loads the workspace again', async () => {
    const { storage } = bridge();
    const onRetry = vi.fn(async () => {});
    render(
      <WorkspaceStorageRecovery
        failure={{ required: true, canRestore: true }}
        onRetry={onRetry}
      />
    );
    expect(action('retry')).toBeNull();
    fireEvent.click(action('restore')!);
    await waitFor(() => expect(onRetry).toHaveBeenCalledTimes(1));
    expect(storage.recover.mock.calls).toEqual([['workspace', 'restore']]);
  });

  it('offers only a fresh start when no saved copy exists', async () => {
    const { storage } = bridge();
    const onRetry = vi.fn(async () => {});
    render(
      <WorkspaceStorageRecovery
        failure={{ required: true, canRestore: false }}
        onRetry={onRetry}
      />
    );
    expect(action('restore')).toBeNull();
    fireEvent.click(action('fresh')!);
    await waitFor(() => expect(onRetry).toHaveBeenCalledTimes(1));
    expect(storage.recover.mock.calls).toEqual([['workspace', 'fresh']]);
  });

  it('offers a retry and no recovery for a read that simply failed', () => {
    bridge();
    render(
      <WorkspaceStorageRecovery
        failure={{ required: false }}
        onRetry={vi.fn(async () => {})}
      />
    );
    expect(action('retry')).not.toBeNull();
    expect(action('restore')).toBeNull();
    expect(action('fresh')).toBeNull();
  });

  it('serializes recovery actions and keeps the choice open when one fails', async () => {
    const { storage } = bridge();
    let reject!: (error: Error) => void;
    storage.recover.mockImplementationOnce(
      () =>
        new Promise<StorageHealth>((_, fail) => {
          reject = fail;
        })
    );
    const onRetry = vi.fn(async () => {});
    render(
      <WorkspaceStorageRecovery
        failure={{ required: true, canRestore: true }}
        onRetry={onRetry}
      />
    );
    fireEvent.click(action('restore')!);
    expect(action('fresh')).toBeDisabled();
    expect(action('reveal')).toBeDisabled();
    fireEvent.click(action('restore')!);
    fireEvent.click(action('fresh')!);
    expect(storage.recover).toHaveBeenCalledTimes(1);
    await act(async () => reject(new Error('copy unreadable')));
    // The failure is announced, nothing was loaded, every way out remains.
    expect(screen.getAllByRole('alert')).toHaveLength(2);
    expect(onRetry).not.toHaveBeenCalled();
    expect(action('restore')).toBeEnabled();
    fireEvent.click(action('reveal')!);
    await waitFor(() =>
      expect(storage.reveal.mock.calls).toEqual([['workspace']])
    );
  });
});
