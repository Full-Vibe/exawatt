import { createClient } from '@supabase/supabase-js';
import { unstable_cache } from 'next/cache';
import { cache } from 'react';
import { resolvedDistribution } from '@/lib/distribution/resolved';
import { recordServerFailure } from '@/lib/server/server-log';
import {
  HOMEPAGE_COPY_BASELINE,
  parseHomepageCopyDocument,
  type HomepageCopyDocument,
} from './contract';

interface PublishedHomepageCopy {
  document: HomepageCopyDocument;
  publicationId: string | null;
  /**
   * Set only when the publication could not be read and no earlier read was
   * there to serve: `document` is then the checked-in copy standing in for a
   * publication nobody could see, not a statement that nothing is published.
   */
  unavailable?: true;
}

const baseline: PublishedHomepageCopy = {
  document: HOMEPAGE_COPY_BASELINE,
  publicationId: null,
};

/**
 * How long a read of the publication is served before it is read again. The
 * editor's publish and restore actions expire `HOMEPAGE_COPY_TAG` themselves,
 * so a publish still shows on the next request; this bounds how stale a
 * change made any other way can be.
 */
const HOMEPAGE_COPY_REVALIDATE_SECONDS = 60;
export const HOMEPAGE_COPY_TAG = 'homepage-copy';

/**
 * One read of the published singleton. Throws when the database did not
 * answer or answered with a document that does not parse. It must throw, not
 * return the baseline: Next stores what this returns, and a stored baseline
 * would replace the real publication for every visitor (BUG-363).
 */
async function readPublication(
  supabaseUrl: string,
  supabaseAnonKey: string
): Promise<PublishedHomepageCopy> {
  try {
    const client = createClient(supabaseUrl, supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: (input, init) =>
          fetch(input, {
            ...init,
            cache: 'no-store',
            signal: init?.signal
              ? AbortSignal.any([init.signal, AbortSignal.timeout(5_000)])
              : AbortSignal.timeout(5_000),
          }),
      },
    });
    const { data, error } = await client
      .from('homepage_copy_current')
      .select('publication_id,document')
      .eq('singleton', true)
      .maybeSingle();
    if (error) throw error;
    // the singleton row always exists; until a first publish it holds no
    // document, which is the baseline, not a broken snapshot
    if (!data) throw new Error('Missing publication singleton');
    if (data.publication_id === null && data.document === null) return baseline;
    return {
      publicationId: data.publication_id,
      document: parseHomepageCopyDocument(data.document),
    };
  } catch (cause) {
    recordServerFailure('homepage-copy.read-failed', cause);
    throw cause;
  }
}

/**
 * The last good read, kept in Next's data cache. A read that throws while a
 * stored one exists leaves the stored one in place and serves it, the same
 * way `src/lib/changelog/published.ts` keeps its last good page: a database
 * outage no longer swaps the published homepage for the checked-in copy.
 */
const lastGoodPublication = unstable_cache(
  readPublication,
  ['homepage-copy-publication'],
  { revalidate: HOMEPAGE_COPY_REVALIDATE_SECONDS, tags: [HOMEPAGE_COPY_TAG] }
);

/** One request-scoped read for page HTML and metadata. Public RLS reveals
 * only this complete publication; alternatives and history remain private. */
export const readPublishedHomepageCopy = cache(
  async (): Promise<PublishedHomepageCopy> => {
    const account = resolvedDistribution().account;
    if (!account) return baseline;

    try {
      return await lastGoodPublication(
        account.supabaseUrl,
        account.supabaseAnonKey
      );
    } catch (cause) {
      // Nothing was ever read on this deployment and the database is not
      // answering. The homepage still renders, on the checked-in copy, and
      // says so here and in its result rather than passing it off as the
      // publication.
      recordServerFailure('homepage-copy.checked-in-copy-served', cause);
      return { ...baseline, unavailable: true };
    }
  }
);
