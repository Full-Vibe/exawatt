import { createLatestRequest } from '@/hooks/use-latest-request';
import type {
  ExawattSettings,
  DesktopSettingsApi,
  SettingsRead,
} from '@exawatt/core/desktop-bridge';

/**
 * Main could not read the settings file (BUG-359). This is not "no settings
 * stored" and not "the defaults": a caller that reaches for a value through
 * `settingsOrThrow` gets a failed read, which it already has to handle
 * because the bridge call itself can fail.
 */
class SettingsUnreadableError extends Error {
  constructor() {
    super('Settings could not be read.');
    this.name = 'SettingsUnreadableError';
  }
}

export function settingsOrThrow(read: SettingsRead): ExawattSettings {
  if (read.status !== 'ready') throw new SettingsUnreadableError();
  return read.settings;
}

/** Initial reads must never undo a newer settings change or recovery push. */
export function observeSettings(
  api: DesktopSettingsApi,
  accept: (read: SettingsRead) => void
): () => void {
  const lifetime = new AbortController();
  const reads = createLatestRequest();
  const ticket = reads.begin();
  const off = api.onChanged?.(read => {
    reads.invalidate();
    if (!lifetime.signal.aborted) accept(read);
  });
  const initial = (read: SettingsRead) => {
    if (ticket.current) accept(read);
  };
  void api.get().then(initial, () => initial({ status: 'unreadable' }));
  return () => {
    lifetime.abort();
    reads.invalidate();
    off?.();
  };
}
