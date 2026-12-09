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
  trustedHandlersInFlight,
} from './ipc-security';

const ORIGIN = 'http://127.0.0.1:3000';
const trusted = { senderFrame: { url: `${ORIGIN}/workspace` } };

/**
 * `bridge.unanswered` (BUG-362) says where a hold is by asking how many of a
 * channel's handlers main is still running. The count has to come back down
 * on every way a handler can end, or one failure would read as a hold for
 * the rest of the run.
 */
describe('trustedHandlersInFlight', () => {
  beforeEach(() => {
    handlers.clear();
    setTrustedRendererOrigin(ORIGIN);
  });

  it('answers null for a name main handles nothing under', () => {
    expect(trustedHandlersInFlight('text the page made up')).toBeNull();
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
    expect(trustedHandlersInFlight('workspace:load')).toBe(0);

    const invoke = handlers.get('workspace:load')!;
    const first = invoke(trusted) as Promise<unknown>;
    const second = invoke(trusted) as Promise<unknown>;
    expect(trustedHandlersInFlight('workspace:load')).toBe(2);

    pending[0].resolve({});
    await first;
    expect(trustedHandlersInFlight('workspace:load')).toBe(1);

    pending[1].reject(new Error('disk'));
    await expect(second).rejects.toThrow('disk');
    expect(trustedHandlersInFlight('workspace:load')).toBe(0);
  });

  it('counts nothing for a handler that answered or threw at once', () => {
    handleTrusted('pty:list', () => []);
    handleTrusted('pty:kill', () => {
      throw new Error('gone');
    });
    handlers.get('pty:list')!(trusted);
    expect(() => handlers.get('pty:kill')!(trusted, 'pty-1')).toThrow('gone');
    expect(trustedHandlersInFlight('pty:list')).toBe(0);
    expect(trustedHandlersInFlight('pty:kill')).toBe(0);
  });

  it('counts nothing for a sender it refused', () => {
    handleTrusted('pty:list', () => []);
    expect(() =>
      handlers.get('pty:list')!({ senderFrame: { url: 'https://evil.test/' } })
    ).toThrow('untrusted origin');
    expect(trustedHandlersInFlight('pty:list')).toBe(0);
  });
});
