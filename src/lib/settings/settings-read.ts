import type {
  ExawattSettings,
  SettingsRead,
} from '@exawatt/core/desktop-bridge';

/**
 * Main could not read the settings file (BUG-359). This is not "no settings
 * stored" and not "the defaults": a caller that reaches for a value through
 * `settingsOrThrow` gets a failed read, which it already has to handle
 * because the bridge call itself can fail.
 */
export class SettingsUnreadableError extends Error {
  constructor() {
    super('Settings could not be read.');
    this.name = 'SettingsUnreadableError';
  }
}

export function settingsOrThrow(read: SettingsRead): ExawattSettings {
  if (read.status !== 'ready') throw new SettingsUnreadableError();
  return read.settings;
}
