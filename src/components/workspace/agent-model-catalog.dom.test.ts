import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  installBridgeDouble,
  removeBridgeDouble,
  unansweredBridgeCall,
} from '@/test-support/desktop-bridge-double';
import {
  loadAgentModelCatalog,
  refreshAgentModelCatalog,
} from './agent-sources';

afterEach(() => {
  removeBridgeDouble();
  vi.useRealTimers();
});

/**
 * The composer's catalog read has no deadline of its own (BUG-362): the
 * bridge ends a call main never answers, and the composer only decides what
 * an unknown catalog means.
 */
describe('the model catalog when main does not answer', () => {
  it("resolves the composer's read to an unknown catalog at the bridge's deadline, not before", async () => {
    vi.useFakeTimers();
    installBridgeDouble({
      pty: {
        listAgentModels: unansweredBridgeCall('pty:list-agent-models', 3_000),
      },
    });
    const settled = vi.fn();
    const read = loadAgentModelCatalog('codex', '/work/repo');
    void read.then(settled);

    await vi.advanceTimersByTimeAsync(2_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    const catalog = await read;
    expect(catalog.harness).toBe('codex');
    expect(catalog.catalogMode).toBe('unavailable');
    expect(catalog.models).toEqual([]);
  });

  it('never keeps an unanswered refresh as a fresh catalog', async () => {
    vi.useFakeTimers();
    installBridgeDouble({
      pty: {
        listAgentModels: unansweredBridgeCall('pty:list-agent-models', 3_000),
      },
    });
    const refresh = refreshAgentModelCatalog('codex', '/work/repo').then(
      () => 'kept',
      () => 'refused'
    );
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(refresh).resolves.toBe('refused');
  });

  it("still rejects a refresh with main's own failure", async () => {
    const failure = new Error('probe failed');
    installBridgeDouble({
      pty: { listAgentModels: () => Promise.reject(failure) },
    });
    await expect(refreshAgentModelCatalog('codex', '/work/repo')).rejects.toBe(
      failure
    );
  });
});
