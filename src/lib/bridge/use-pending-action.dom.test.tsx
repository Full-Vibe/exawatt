import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  installBridgeDouble,
  removeBridgeDouble,
  unansweredBridgeCall,
} from '@/test-support/desktop-bridge-double';
import { usePendingAction } from './use-pending-action';

/** A bridge call the test settles by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  removeBridgeDouble();
  vi.useRealTimers();
});

/**
 * The hold behind a disabled button has to let go on every way its call can
 * end. Each test is one of those ways.
 */
describe('usePendingAction', () => {
  it('is pending from the call until the answer, then releases', async () => {
    const answer = deferred<boolean>();
    const { result } = renderHook(() => usePendingAction());
    expect(result.current.pending).toBe(false);

    let outcome: unknown;
    act(() => {
      void result.current
        .run('pty.closeSession', () => answer.promise)
        .then(value => {
          outcome = value;
        });
    });
    expect(result.current.pending).toBe(true);

    await act(async () => answer.resolve(true));
    expect(result.current.pending).toBe(false);
    expect(outcome).toEqual({ status: 'answered', value: true });
  });

  it('releases on a failure', async () => {
    const answer = deferred<boolean>();
    const { result } = renderHook(() => usePendingAction());
    let outcome: { status: string } | undefined;
    act(() => {
      void result.current
        .run('pty.closeSession', () => answer.promise)
        .then(value => {
          outcome = value;
        });
    });
    await act(async () => answer.reject(new Error('refused')));
    expect(result.current.pending).toBe(false);
    expect(outcome).toMatchObject({ status: 'failed', message: 'refused' });
  });

  it("releases on the bridge's deadline, as unanswered", async () => {
    vi.useFakeTimers();
    installBridgeDouble({
      pty: { closeSession: unansweredBridgeCall('pty:close-session', 5_000) },
    });
    const { result } = renderHook(() => usePendingAction());
    let outcome: { status: string } | undefined;
    act(() => {
      void result.current
        .run('pty.closeSession', () =>
          window.electron!.pty.closeSession('session-1')
        )
        .then(value => {
          outcome = value;
        });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_999);
    });
    expect(result.current.pending).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(result.current.pending).toBe(false);
    expect(outcome).toMatchObject({ status: 'unanswered' });
  });

  it('runs one action at a time and says so, without calling main again', async () => {
    const answer = deferred<boolean>();
    const call = vi.fn(() => answer.promise);
    const { result } = renderHook(() => usePendingAction());
    act(() => {
      void result.current.run('pty.closeSession', call);
    });
    await expect(result.current.run('pty.closeSession', call)).resolves.toEqual(
      { status: 'busy' }
    );
    expect(call).toHaveBeenCalledTimes(1);

    await act(async () => answer.resolve(true));
    await act(async () => {
      await expect(
        result.current.run('pty.closeSession', async () => false)
      ).resolves.toEqual({ status: 'answered', value: false });
    });
    expect(result.current.pending).toBe(false);
  });

  it('lets go on unmount, and still hands the caller the outcome', async () => {
    const answer = deferred<boolean>();
    const { result, unmount } = renderHook(() => usePendingAction());
    const { run } = result.current;
    let first!: Promise<unknown>;
    act(() => {
      first = run('pty.closeSession', () => answer.promise);
    });
    unmount();

    // The hold is gone with the component: a caller that kept `run` is not
    // refused because of a call the unmounted control started.
    await expect(run('pty.list', async () => 'second')).resolves.toEqual({
      status: 'answered',
      value: 'second',
    });

    answer.resolve(true);
    await expect(first).resolves.toEqual({ status: 'answered', value: true });
  });
});
