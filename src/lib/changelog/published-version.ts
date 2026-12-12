import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  readDesktopBuild,
  DESKTOP_FEED_REVALIDATE_SECONDS,
} from '@/lib/desktop-release/desktop-build';
import { resolvedDistribution } from '@/lib/distribution/resolved';

type PublishedVersionRead =
  | { status: 'known'; version: string }
  | { status: 'unknown'; reason: string };

// Next Proxy has no fetch data cache. Reuse a bounded read within a warm
// worker, only for this exact feed. A cold worker always reads for itself.
// No result is trusted past expiry, including an unfinished read.
let recent:
  | { feed: string; started: number; read: ReturnType<typeof readDesktopBuild> }
  | undefined;
function readFeed(init?: RequestInit) {
  const distribution = resolvedDistribution();
  const feed = distribution.updates?.feedUrl;
  if (!feed || init) return readDesktopBuild(distribution, undefined, init);
  const now = Date.now();
  if (
    recent &&
    recent.feed === feed &&
    now >= recent.started &&
    now - recent.started < DESKTOP_FEED_REVALIDATE_SECONDS * 1000
  )
    return recent.read;
  const read = readDesktopBuild(distribution);
  recent = { feed, started: now, read };
  void read.then(result => {
    if (result.status !== 'published' && recent?.read === read)
      recent = undefined;
  });
  return read;
}

/**
 * The newest published version: the one `/download` offers, read from the
 * same update feed (decision 0009). A distribution without a feed publishes
 * the tree it is built from. An unreadable feed is `unknown`, never a version:
 * a guess would either hide shipped releases or announce an unshipped one.
 */
export async function readPublishedVersion(
  init?: RequestInit
): Promise<PublishedVersionRead> {
  // The request itself is desktop-build's, the declared outbound call site.
  const read = await readFeed(init);
  if (read.status === 'published') {
    return { status: 'known', version: read.build.version };
  }
  if (read.status === 'unreadable') {
    return { status: 'unknown', reason: read.reason };
  }
  const { version } = JSON.parse(
    readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')
  ) as { version: string };
  return { status: 'known', version };
}
