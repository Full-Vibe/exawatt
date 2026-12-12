import type {
  ExawattSettings,
  SettingsRead,
} from '@exawatt/core/desktop-bridge';

/** What `settings:get` and `settings:changed` carry when the file was read. */
export function readySettings(settings: ExawattSettings = {}): SettingsRead {
  return { status: 'ready', settings };
}
