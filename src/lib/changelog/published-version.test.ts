import { it, vi, expect } from 'vitest';
import { readPublishedVersion } from './published-version';
import { DESKTOP_FEED_REVALIDATE_SECONDS } from '@/lib/desktop-release/desktop-build';
vi.mock('@/lib/distribution/resolved', () => ({
  resolvedDistribution: () => ({
    updates: { feedUrl: 'https://updates.example.test' },
  }),
}));
it('shares proxy reads until expiration and releases failed reads', async () => {
  vi.useFakeTimers();
  const fetchFeed = vi.fn(
    async () => new Response('version: 1.0.0\nfiles:\n  - url: app.dmg')
  );
  vi.stubGlobal('fetch', fetchFeed);
  try {
    await Promise.all([readPublishedVersion(), readPublishedVersion()]);
    expect(fetchFeed).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(DESKTOP_FEED_REVALIDATE_SECONDS * 1000);
    fetchFeed.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await readPublishedVersion()).status).toBe('unknown');
    expect((await readPublishedVersion()).status).toBe('known');
    expect(fetchFeed).toHaveBeenCalledTimes(3);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
