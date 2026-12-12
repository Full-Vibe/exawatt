import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentNameRecord } from '@exawatt/core';

import {
  installBridgeDouble,
  removeBridgeDouble,
} from '@/test-support/desktop-bridge-double';

function record(
  durableSessionId: string,
  name: string,
  projectKey = '/p'
): AgentNameRecord {
  return {
    durableSessionId,
    projectKey,
    harness: 'claude',
    name,
    origin: 'assigned',
    updatedAt: 1,
  };
}

async function freshStore() {
  vi.resetModules();
  return import('./agent-name-store');
}

afterEach(() => {
  removeBridgeDouble();
  vi.useRealTimers();
});

describe('the renderer mirror of Agent names', () => {
  it('reads main’s names and follows its pushes', async () => {
    let push: (records: AgentNameRecord[]) => void = () => {};
    installBridgeDouble({
      pty: {
        agentNames: async () => [record('a', 'claude-1')],
        onAgentNamesChanged: handler => {
          push = handler;
          return () => {};
        },
      },
    });
    const store = await freshStore();
    const { result } = renderHook(() => store.useAgentNames());
    await waitFor(() =>
      expect(store.agentNameOf(result.current, 'a')).toBe('claude-1')
    );
    act(() => push([record('a', 'lead')]));
    expect(store.agentNameOf(result.current, 'a')).toBe('lead');
    expect(store.agentNameOf(result.current, 'missing')).toBeNull();
  });

  it('merges what main deals and what a rename answers', async () => {
    const ensure = vi.fn(async () => ({
      records: [record('b', 'claude-2')],
      skipped: [],
    }));
    installBridgeDouble({
      pty: {
        agentNames: async () => [record('a', 'claude-1')],
        onAgentNamesChanged: () => () => {},
        ensureAgentNames: ensure,
        renameAgent: async (durableSessionId, name) =>
          name === 'claude-2'
            ? { ok: false, code: 'taken', reason: 'taken' }
            : {
                ok: true,
                record: {
                  ...record(durableSessionId, name),
                  origin: 'operator',
                },
              },
      },
    });
    const store = await freshStore();
    const { result } = renderHook(() => store.useAgentNames());
    await waitFor(() => expect(result.current.size).toBe(1));
    await act(() =>
      store.ensureAgentNames([
        { durableSessionId: 'b', projectKey: '/p', harness: 'claude' },
      ])
    );
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(store.agentNameOf(result.current, 'b')).toBe('claude-2');

    expect(await store.renameAgent('a', 'claude-2')).toMatchObject({
      ok: false,
    });
    expect(store.agentNameOf(result.current, 'a')).toBe('claude-1');
    await act(async () => {
      await store.renameAgent('a', 'lead');
    });
    expect(store.agentNameOf(result.current, 'a')).toBe('lead');
  });

  it('asks once while a request is in flight and never again for one main skipped', async () => {
    let answer: (value: {
      records: AgentNameRecord[];
      skipped: { durableSessionId: string; reason: string }[];
    }) => void = () => {};
    const ensure = vi.fn(
      () =>
        new Promise<{
          records: AgentNameRecord[];
          skipped: { durableSessionId: string; reason: string }[];
        }>(resolve => {
          answer = resolve;
        })
    );
    installBridgeDouble({
      pty: {
        agentNames: async () => [],
        onAgentNamesChanged: () => () => {},
        ensureAgentNames: ensure,
      },
    });
    const store = await freshStore();
    const odd = {
      durableSessionId: 'odd',
      projectKey: '/p',
      harness: 'claude',
    };
    const first = store.ensureAgentNames([odd]);
    // Every layout change re-asks; none of those may reach main meanwhile.
    void store.ensureAgentNames([odd]);
    void store.ensureAgentNames([odd]);
    expect(ensure).toHaveBeenCalledTimes(1);
    answer({
      records: [],
      skipped: [{ durableSessionId: 'odd', reason: 'Not a Session id' }],
    });
    await first;
    await store.ensureAgentNames([odd]);
    expect(ensure).toHaveBeenCalledTimes(1);
    // Its inputs changed (the tab moved Project): a new question.
    const moved = store.ensureAgentNames([{ ...odd, projectKey: '/q' }]);
    expect(ensure).toHaveBeenCalledTimes(2);
    answer({ records: [record('odd', 'claude-1', '/q')], skipped: [] });
    await moved;
  });

  it('retries only transient and missing answers for Sessions still in the layout', async () => {
    vi.useFakeTimers();
    const ensure = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ records: [], skipped: [] })
      .mockResolvedValueOnce({ records: [record('a', 'new')], skipped: [] });
    installBridgeDouble({ pty: { ensureAgentNames: ensure } });
    const store = await freshStore();
    const a = { durableSessionId: 'a', projectKey: '/p', harness: 'claude' };
    await store.ensureAgentNames([a, { ...a, durableSessionId: 'b' }]);
    await store.ensureAgentNames([a]);
    expect(ensure).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ensure).toHaveBeenCalledTimes(3);
    expect(ensure.mock.calls.slice(1)).toEqual([[[a]], [[a]]]);
    const { result } = renderHook(() => store.useAgentNames());
    expect(result.current.get('a')?.name).toBe('new');
  });

  it.each(['before', 'after'])(
    'withdraws a failed request when its layout unmounts %s the rejection',
    async when => {
      vi.useFakeTimers();
      let fail!: (error: Error) => void;
      const ensure = vi.fn(
        () =>
          new Promise<never>((_, reject) => {
            fail = reject;
          })
      );
      installBridgeDouble({ pty: { ensureAgentNames: ensure } });
      const store = await freshStore();
      const requests = [
        { durableSessionId: 'a', projectKey: '/p', harness: 'claude' },
      ];
      const view = renderHook(() => store.useRequestedAgentNames(requests));
      if (when === 'before') view.unmount();
      fail(new Error('offline'));
      await vi.advanceTimersByTimeAsync(0);
      if (when === 'after') view.unmount();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ensure).toHaveBeenCalledOnce();
    }
  );

  it('recovers the initial mirror without waiting for a push', async () => {
    vi.useFakeTimers();
    const list = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue([record('a', 'new')]);
    installBridgeDouble({
      pty: { agentNames: list, onAgentNamesChanged: () => () => {} },
    });
    const store = await freshStore();
    const { result } = renderHook(() => store.useAgentNames());
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(result.current.get('a')?.name).toBe('new');
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('answers a rename outside the desktop app with a reason', async () => {
    const store = await freshStore();
    expect(await store.renameAgent('a', 'lead')).toMatchObject({
      ok: false,
      code: 'unknown',
    });
  });
});
