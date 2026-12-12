/**
 * One retry at a time for an idempotent read, with capped backoff.
 * An answer, a newer scope, or unmount cancels the wait. Never retry a
 * spend, send, or other operator action through this helper.
 */
export function readRetry() {
  const initial = 5_000;
  let delay = initial;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    schedule(read: () => void) {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        read();
      }, delay);
      delay = Math.min(delay * 2, 60_000);
    },
    reset() {
      clearTimeout(timer);
      timer = undefined;
      delay = initial;
    },
  };
}
