import { afterEach, describe, expect, it, vi } from 'vitest';
import { readEvidence } from './evidence';

afterEach(() => {
  vi.useRealTimers();
});

// BUG-356 (8.3): a screenshot or details read that never answered held the
// composer. "Did not answer" is its own outcome, never the null an empty
// answer gives.
describe('readEvidence', () => {
  it('answers with the value and releases its timer', async () => {
    vi.useFakeTimers();
    await expect(readEvidence(async () => 'shot', 4_000)).resolves.toEqual({
      status: 'answered',
      value: 'shot',
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps an empty answer apart from no answer', async () => {
    vi.useFakeTimers();
    await expect(readEvidence(async () => null, 4_000)).resolves.toEqual({
      status: 'answered',
      value: null,
    });
  });

  it.each([
    ['rejects', () => Promise.reject(new Error('capture refused'))],
    [
      'throws',
      () => {
        throw new Error('no bridge');
      },
    ],
  ] as const)('reports a read that %s as failed', async (_how, read) => {
    vi.useFakeTimers();
    await expect(readEvidence<string>(read, 4_000)).resolves.toEqual({
      status: 'failed',
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives up on a read that never answers, at its deadline and not before', async () => {
    vi.useFakeTimers();
    const settled = vi.fn();
    void readEvidence(() => new Promise<string>(() => undefined), 4_000).then(
      settled
    );

    await vi.advanceTimersByTimeAsync(3_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(settled).toHaveBeenCalledExactlyOnceWith({ status: 'unanswered' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts the read in the caller’s turn', () => {
    const read = vi.fn(() => new Promise<string>(() => undefined));
    vi.useFakeTimers();
    void readEvidence(read, 4_000);
    expect(read).toHaveBeenCalledOnce();
  });
});
