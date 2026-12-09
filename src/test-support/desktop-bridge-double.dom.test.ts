import { afterEach, describe, expect, it, vi } from 'vitest';
import { readBridgeTimeout } from '@exawatt/core/desktop-bridge';
import {
  createBridgeDouble,
  installBridgeDouble,
  removeBridgeDouble,
  unansweredBridgeCall,
} from './desktop-bridge-double';

/**
 * The double cannot be more capable than the bridge. The `@ts-expect-error`
 * lines are the compile-time half: `pnpm type-check` fails if any of them
 * stops being an error, which is what would happen if the double learned to
 * accept a member, or a callback, that preload cannot carry.
 */
describe('the desktop bridge double', () => {
  afterEach(() => {
    removeBridgeDouble();
    vi.useRealTimers();
  });

  it('models a call main never answers the way preload ends it: a timeout that is only a message (BUG-362)', async () => {
    vi.useFakeTimers();
    installBridgeDouble({
      pty: { closeSession: unansweredBridgeCall('pty:close-session', 1_000) },
    });
    const settled = vi.fn();
    const call = window.electron!.pty.closeSession('session-1');
    call.then(settled, settled);

    await vi.advanceTimersByTimeAsync(999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    const error = await call.catch(e => e);
    expect(readBridgeTimeout(error)).toEqual({
      channel: 'pty:close-session',
      deadlineMs: 1_000,
    });
    // No more capable than the bridge: nothing but `message` (and the stack
    // every Error has) crosses contextBridge.
    expect(Object.keys(error)).toEqual([]);
    expect(error.constructor).toBe(Error);
  });

  it('leaves a call that waits on the person pending, as the bridge does', async () => {
    vi.useFakeTimers();
    installBridgeDouble({
      dialog: {
        openDirectory: unansweredBridgeCall('dialog:openDirectory', null),
      },
    });
    const settled = vi.fn();
    void window.electron!.dialog.openDirectory().then(settled, settled);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(settled).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('installs a partial bridge and removes it', () => {
    const list = vi.fn(async () => []);
    installBridgeDouble({ pty: { list } });
    expect(window.electron?.isElectron).toBe(true);
    expect(window.electron?.pty.list).toBe(list);
    expect(window.electron?.settings).toBeUndefined();
    removeBridgeDouble();
    expect(window.electron).toBeUndefined();
  });

  it('refuses a namespace the bridge does not have, even through a cast', () => {
    expect(() =>
      createBridgeDouble({ terminal: {} } as unknown as Parameters<
        typeof createBridgeDouble
      >[0])
    ).toThrow('Not part of the desktop bridge contract: terminal');
  });

  it('refuses, at compile time, members and callbacks preload cannot carry', () => {
    createBridgeDouble({
      pty: {
        // @ts-expect-error: `pty` has no `bogus` member.
        bogus: vi.fn(),
      },
    });

    // A spec built in a variable is not a fresh literal, so this is the
    // double's own check rather than TypeScript's excess-property rule.
    const built = { pty: { list: vi.fn(async () => []), bogus: vi.fn() } };
    // @ts-expect-error: `pty.bogus` is still not a bridge member.
    createBridgeDouble(built);

    createBridgeDouble({
      connectedSources: {
        // @ts-expect-error: `connect` takes an id; a progress callback cannot
        // cross `ipcRenderer.invoke`, so the bridge never offers one.
        connect: async (_id: string, _onProgress: (phase: string) => void) =>
          ({}) as never,
      },
    });

    expect(true).toBe(true);
  });
});
