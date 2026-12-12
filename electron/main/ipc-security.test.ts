import { beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = vi.hoisted(
  () => new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
);
vi.mock('electron', () => ({
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: unknown, ...args: unknown[]) => unknown
    ) => handlers.set(channel, handler),
  },
}));

import {
  handleTrusted,
  setTrustedRendererOrigin,
  trustedChannelActivity,
} from './ipc-security';

const ORIGIN = 'http://127.0.0.1:3000';
const trusted = { senderFrame: { url: `${ORIGIN}/workspace` } };

/**
 * `bridge.unanswered` (BUG-362) says where a hold is by asking how many of a
 * channel's handlers main is still running. The count has to come back down
 * on every way a handler can end, or one failure would read as a hold for
 * the rest of the run.
 */
describe('trustedChannelActivity', () => {
  beforeEach(() => {
    handlers.clear();
    setTrustedRendererOrigin(ORIGIN);
  });

  it('answers null for a name main handles nothing under', () => {
    expect(trustedChannelActivity('text the page made up')).toBeNull();
  });

  it('records the latest start and latest settlement independently of the outstanding count', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100);
      let finish!: () => void;
      handleTrusted(
        'pty:list',
        () =>
          new Promise(resolve => {
            finish = () => resolve([]);
          })
      );
      const call = handlers.get('pty:list')!(trusted);
      expect(trustedChannelActivity('pty:list')).toEqual({
        inFlight: 1,
        lastStartedAt: 100,
        lastSettledAt: null,
      });
      vi.setSystemTime(200);
      finish();
      await call;
      expect(trustedChannelActivity('pty:list')).toEqual({
        inFlight: 0,
        lastStartedAt: 100,
        lastSettledAt: 200,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts a handler until its promise settles, however it settles', async () => {
    const pending: Array<{
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
    }> = [];
    handleTrusted(
      'workspace:load',
      () =>
        new Promise((resolve, reject) => {
          pending.push({ resolve, reject });
        })
    );
    expect(trustedChannelActivity('workspace:load')?.inFlight).toBe(0);

    const invoke = handlers.get('workspace:load')!;
    const first = invoke(trusted) as Promise<unknown>;
    const second = invoke(trusted) as Promise<unknown>;
    expect(trustedChannelActivity('workspace:load')?.inFlight).toBe(2);

    pending[0].resolve({});
    await first;
    expect(trustedChannelActivity('workspace:load')?.inFlight).toBe(1);

    pending[1].reject(new Error('disk'));
    await expect(second).rejects.toThrow('disk');
    expect(trustedChannelActivity('workspace:load')?.inFlight).toBe(0);
  });

  it('counts nothing for a handler that answered or threw at once', () => {
    handleTrusted('pty:list', () => []);
    handleTrusted('pty:kill', () => {
      throw new Error('gone');
    });
    handlers.get('pty:list')!(trusted);
    expect(() => handlers.get('pty:kill')!(trusted, 'pty-1')).toThrow('gone');
    expect(trustedChannelActivity('pty:list')?.inFlight).toBe(0);
    expect(trustedChannelActivity('pty:kill')?.inFlight).toBe(0);
  });

  it('counts nothing for a sender it refused', () => {
    handleTrusted('pty:list', () => []);
    expect(() =>
      handlers.get('pty:list')!({ senderFrame: { url: 'https://evil.test/' } })
    ).toThrow('untrusted origin');
    expect(trustedChannelActivity('pty:list')?.inFlight).toBe(0);
  });
});
