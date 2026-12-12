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
  let active = true;
  let pushed = false;
  const off = api.onChanged?.(read => {
    pushed = true;
    if (active) accept(read);
  });
  const initial = (read: SettingsRead) => {
    if (active && !pushed) accept(read);
  };
  void api.get().then(initial, () => initial({ status: 'unreadable' }));
  return () => {
    active = false;
    off?.();
  };
}
