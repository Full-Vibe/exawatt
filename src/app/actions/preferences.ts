'use server';

import type { User } from '@supabase/supabase-js';
import { failureCause } from '@/lib/server/failure-cause';
import { lookUpUser } from '@/lib/server/authenticated-supabase';
import { accountServerClient } from '@/lib/supabase/server';
import type { ShortcutOverride } from '@/types/shortcuts';

/**
 * The ACCOUNT arm of keyboard overrides (BUG-044).
 *
 * Overrides live on the device — `src/lib/shortcuts/override-store.ts` owns
 * that, and it is what makes a rebind stick. These actions only sync the
 * device copy to an account, so every one of them has to be able to answer
 * "this distribution has no account service" without failing.
 *
 * `unavailable` is deliberately distinct from an empty array. Returning `[]`
 * for "there is no account here" is what silently discarded saved overrides:
 * the caller could not tell "you have no overrides" from "I could not read
 * them", and adopted the empty answer over the operator's real bindings.
 */
export type RemoteShortcutOverrides =
  | { status: 'unavailable' }
  | { status: 'signed-out' }
  | { status: 'error' }
  | { status: 'loaded'; overrides: ShortcutOverride[] };

export type ShortcutSyncOutcome =
  | { status: 'unavailable' }
  | { status: 'signed-out' }
  | { status: 'error'; message: string }
  | { status: 'synced' };

const SYNC_UNAVAILABLE = 'The account service did not answer';

/**
 * Who holds the session, as the three answers the account service can give.
 * `unavailable` is not `signed-out`: reading a slow or failing lookup as
 * "nobody is signed in" stopped a signed-in person's shortcuts syncing with
 * nothing to say why (BUG-363).
 */
async function sessionUser(
  supabase: Parameters<typeof lookUpUser>[0]
): Promise<
  { status: 'ok'; user: User } | { status: 'signed-out' } | { status: 'error' }
> {
  const lookup = await lookUpUser(supabase);
  if (lookup.status === 'ok') return lookup;
  if (lookup.status === 'rejected') return { status: 'signed-out' };
  console.error(
    JSON.stringify({
      event: 'preferences.account-unavailable',
      cause: failureCause(lookup.cause),
    })
  );
  return { status: 'error' };
}

export async function getKeyboardShortcuts(): Promise<RemoteShortcutOverrides> {
  const supabase = await accountServerClient();
  if (!supabase) return { status: 'unavailable' };

  const session = await sessionUser(supabase);
  if (session.status !== 'ok') return session;
  const { user } = session;

  const { data, error } = await supabase
    .from('user_preferences')
    .select('keyboard_shortcuts')
    .eq('user_id', user.id)
    .single();

  if (error) {
    // No row yet is the ordinary first-sync state, not a failure.
    if (error.code === 'PGRST116') return { status: 'loaded', overrides: [] };
    console.error('Error fetching keyboard shortcuts:', error);
    return { status: 'error' };
  }

  return {
    status: 'loaded',
    overrides: (data?.keyboard_shortcuts as ShortcutOverride[]) || [],
  };
}

export async function updateKeyboardShortcuts(
  overrides: ShortcutOverride[]
): Promise<ShortcutSyncOutcome> {
  const supabase = await accountServerClient();
  if (!supabase) return { status: 'unavailable' };

  const session = await sessionUser(supabase);
  if (session.status === 'error') {
    return { status: 'error', message: SYNC_UNAVAILABLE };
  }
  if (session.status !== 'ok') return session;
  const { user } = session;

  const { error } = await supabase.from('user_preferences').upsert(
    {
      user_id: user.id,
      keyboard_shortcuts: overrides,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'user_id' }
  );

  if (error) {
    console.error('Error updating keyboard shortcuts:', error);
    return { status: 'error', message: error.message };
  }

  return { status: 'synced' };
}

export async function resetKeyboardShortcuts(): Promise<ShortcutSyncOutcome> {
  const supabase = await accountServerClient();
  if (!supabase) return { status: 'unavailable' };

  const session = await sessionUser(supabase);
  if (session.status === 'error') {
    return { status: 'error', message: SYNC_UNAVAILABLE };
  }
  if (session.status !== 'ok') return session;
  const { user } = session;

  const { error } = await supabase
    .from('user_preferences')
    .update({
      keyboard_shortcuts: [],
      updated_at: new Date().toISOString(),
    })
    .eq('user_id', user.id);

  if (error) {
    console.error('Error resetting keyboard shortcuts:', error);
    return { status: 'error', message: error.message };
  }

  return { status: 'synced' };
}
