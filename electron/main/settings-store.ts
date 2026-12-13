import { app } from 'electron';
import {
  parseAnalyticsDeviceRecord,
  parsePresentationPreferences,
  applyPresentationUpdate,
} from '@exawatt/core/desktop-bridge';
import {
  keepSupersededCopy,
  recoverJsonFile,
  type JsonStoreRecoveryAction,
  readJsonFile,
  updateJsonFileAtomic,
  reportJsonStoreReadFailure,
  recordStoreDiagnostic,
} from './atomic-json-file';
import * as path from 'path';
import { isDeepStrictEqual } from 'node:util';
import {
  THEME_BOOTSTRAP_REGISTRY,
  type ThemeBootstrapId,
} from './generated-theme-bootstrap';
import {
  USAGE_ALERT_POLICY,
  deleteLaunchConfiguration as deleteConfiguration,
  emptyLaunchConfigurationPool,
  parseLaunchConfigurationPool,
  recordLaunchConfigurationSuccess as recordConfigurationSuccess,
  renameLaunchConfiguration as renameConfiguration,
  saveNamedLaunchConfiguration as saveNamedConfiguration,
  setLaunchConfigurationPinned as setConfigurationPinned,
  parseKeyboardShortcutOverrides,
  isCalendarDate,
  parseOperatorStatsSyncFailureRecord,
  SAFETY_CONTROLS,
  isAgentPermissionMode,
  type AgentLaunchConfigurationInput,
  type AgentPermissionMode,
  type LaunchConfigurationPoolV1,
  type OperatorStatsSyncEvent,
  type SafetyControlId,
  type SafetyControlSettings,
  type SafetyControlsRead,
} from '@exawatt/core';
import type {
  DeviceKeepAwakePolicy,
  AppearanceAutoPairV1,
  AppearancePreferencesV1,
  AppearanceSelectionV1,
  ExawattSettings as WireSettings,
  SettingsRead as WireSettingsRead,
  TerminalFontSettings,
  UnreadablePermissions,
} from '@exawatt/core/desktop-bridge';

/**
 * User settings (ENG-015 S3): a plain JSON file in userData, the escape
 * hatch for personal taste the DEFAULTS deliberately don't encode (the
 * genericize rule: defaults are platform-native; YOUR terminal font goes
 * here).
 *
 *   <userData>/settings.json
 *   { "terminal": { "fontFamily": "\"MesloLGS For Powerline\", Menlo, monospace",
 *                   "fontSize": 14, "lineHeight": 1.0,
 *                   "letterSpacing": -1, "fontStrokeWidth": 0.15 } }
 *
 * The terminal font is edited in the file; everything else is written
 * through validated IPC.
 *
 * How the file is read (BUG-359). Only a file that is not a JSON object is
 * damaged: it is set aside and writes wait on the operator's recovery
 * choice. Inside a readable file every field stands alone. A value this
 * build cannot use (out of range, or written by a newer build) falls back
 * for this run and stays in the file: a write changes the record it sets and
 * carries every other key, known or not, exactly as stored, so an older and
 * a newer build can share one profile. A file that cannot be read at all is
 * `unreadable`, never "no settings".
 */

/** What the store holds: the wire document, with theme ids narrowed to the
 *  ones this build's generated registry knows. */
export type StoredSettings = WireSettings<ThemeBootstrapId>;
export type ElectronAppearanceSelectionV1 =
  AppearanceSelectionV1<ThemeBootstrapId>;
export type ElectronAppearanceAutoPairV1 =
  AppearanceAutoPairV1<ThemeBootstrapId>;
export type ElectronAppearancePreferencesV1 =
  AppearancePreferencesV1<ThemeBootstrapId>;

const DEFAULT_ELECTRON_AUTO_PAIR: ElectronAppearanceAutoPairV1 = {
  lightThemeId: 'exawatt-air-light',
  darkThemeId: 'exawatt-night-dark',
};

export const DEFAULT_ELECTRON_APPEARANCE_PREFERENCES: ElectronAppearancePreferencesV1 =
  {
    schemaVersion: 1,
    selection: { mode: 'auto', ...DEFAULT_ELECTRON_AUTO_PAIR },
    autoPair: DEFAULT_ELECTRON_AUTO_PAIR,
    accentSource: 'theme',
    interfaceFont: 'theme',
    interfaceScale: 100,
    contrast: 'system',
    transparency: 'system',
  };

export const CLASSIC_RECOVERY_ELECTRON_APPEARANCE_PREFERENCES: ElectronAppearancePreferencesV1 =
  {
    schemaVersion: 1,
    selection: { mode: 'manual', themeId: 'exawatt-classic-dark' },
    autoPair: DEFAULT_ELECTRON_AUTO_PAIR,
    accentSource: 'theme',
    interfaceFont: 'theme',
    interfaceScale: 100,
    contrast: 'system',
    transparency: 'system',
  };

function isSafeSourceId(value: string): boolean {
  return /^[a-z0-9-]{1,64}$/.test(value);
}

function isThemeId(value: unknown): value is ThemeBootstrapId {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(THEME_BOOTSTRAP_REGISTRY, value)
  );
}

function hasExactKeys(
  value: Record<string, unknown>,
  expected: readonly string[]
): boolean {
  const keys = Object.keys(value).sort();
  return (
    keys.length === expected.length &&
    keys.every((key, index) => key === [...expected].sort()[index])
  );
}

export function parseAppearancePreferences(
  raw: unknown
): ElectronAppearancePreferencesV1 | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  if (
    candidate.schemaVersion !== 1 ||
    (!hasExactKeys(candidate, [
      'schemaVersion',
      'selection',
      'accentSource',
      'interfaceFont',
      'interfaceScale',
      'contrast',
      'transparency',
    ]) &&
      !hasExactKeys(candidate, [
        'schemaVersion',
        'selection',
        'autoPair',
        'accentSource',
        'interfaceFont',
        'interfaceScale',
        'contrast',
        'transparency',
      ]))
  )
    return null;

  const rawSelection = candidate.selection;
  if (!rawSelection || typeof rawSelection !== 'object') return null;
  const selectionCandidate = rawSelection as Record<string, unknown>;
  let selection: ElectronAppearanceSelectionV1;
  if (
    selectionCandidate.mode === 'manual' &&
    isThemeId(selectionCandidate.themeId) &&
    hasExactKeys(selectionCandidate, ['mode', 'themeId'])
  ) {
    selection = {
      mode: 'manual',
      themeId: selectionCandidate.themeId,
    };
  } else if (
    selectionCandidate.mode === 'auto' &&
    isThemeId(selectionCandidate.lightThemeId) &&
    isThemeId(selectionCandidate.darkThemeId) &&
    hasExactKeys(selectionCandidate, ['mode', 'lightThemeId', 'darkThemeId']) &&
    THEME_BOOTSTRAP_REGISTRY[selectionCandidate.lightThemeId].appearance ===
      'light' &&
    THEME_BOOTSTRAP_REGISTRY[selectionCandidate.darkThemeId].appearance ===
      'dark'
  ) {
    selection = {
      mode: 'auto',
      lightThemeId: selectionCandidate.lightThemeId,
      darkThemeId: selectionCandidate.darkThemeId,
    };
  } else {
    return null;
  }

  let autoPair: ElectronAppearanceAutoPairV1;
  const rawAutoPair = candidate.autoPair;
  if (rawAutoPair === undefined) {
    autoPair =
      selection.mode === 'auto'
        ? {
            lightThemeId: selection.lightThemeId,
            darkThemeId: selection.darkThemeId,
          }
        : { ...DEFAULT_ELECTRON_AUTO_PAIR };
  } else if (rawAutoPair && typeof rawAutoPair === 'object') {
    const pair = rawAutoPair as Record<string, unknown>;
    if (
      !hasExactKeys(pair, ['lightThemeId', 'darkThemeId']) ||
      !isThemeId(pair.lightThemeId) ||
      !isThemeId(pair.darkThemeId) ||
      THEME_BOOTSTRAP_REGISTRY[pair.lightThemeId].appearance !== 'light' ||
      THEME_BOOTSTRAP_REGISTRY[pair.darkThemeId].appearance !== 'dark' ||
      (selection.mode === 'auto' &&
        (pair.lightThemeId !== selection.lightThemeId ||
          pair.darkThemeId !== selection.darkThemeId))
    )
      return null;
    autoPair = {
      lightThemeId: pair.lightThemeId,
      darkThemeId: pair.darkThemeId,
    };
  } else {
    return null;
  }

  const accentSource = candidate.accentSource;
  const interfaceFont = candidate.interfaceFont;
  const interfaceScale = candidate.interfaceScale;
  const contrast = candidate.contrast;
  const transparency = candidate.transparency;
  if (
    (accentSource !== 'theme' && accentSource !== 'system') ||
    (interfaceFont !== 'theme' &&
      interfaceFont !== 'system' &&
      interfaceFont !== 'geist') ||
    (interfaceScale !== 90 &&
      interfaceScale !== 100 &&
      interfaceScale !== 110 &&
      interfaceScale !== 120) ||
    (contrast !== 'system' && contrast !== 'enhanced') ||
    (transparency !== 'system' && transparency !== 'reduced')
  ) {
    return null;
  }

  return {
    schemaVersion: 1,
    selection,
    autoPair,
    accentSource,
    interfaceFont,
    interfaceScale,
    // The manual accessibility toggles were retired after the first rollout.
    // Accept their V1 values for backward compatibility, then persist only
    // OS-managed behavior so an operator cannot remain stuck on a hidden flag.
    contrast: 'system',
    transparency: 'system',
  };
}

export function isPersistableAppearancePreferences(
  preferences: ElectronAppearancePreferencesV1
): boolean {
  const ids =
    preferences.selection.mode === 'manual'
      ? [preferences.selection.themeId]
      : [preferences.selection.lightThemeId, preferences.selection.darkThemeId];
  const autoPairIds = preferences.autoPair
    ? [preferences.autoPair.lightThemeId, preferences.autoPair.darkThemeId]
    : [];
  return [...ids, ...autoPairIds].every(
    id => THEME_BOOTSTRAP_REGISTRY[id].availability === 'production'
  );
}

/**
 * One parser per persisted field, and nothing else decides what the file
 * holds (BUG-142). `parseSettings` and `updateSettings` both derive from this
 * table, and the mapped type requires an entry for EVERY key of
 * `StoredSettings`: a field added to the interface without a parser here is
 * a compile error, not a silently write-only setting. That is the class
 * BUG-044 shipped into — `keyboardShortcuts` was written by its IPC channel
 * and never assigned back by the parser, so a rebind vanished on relaunch and
 * any other settings write erased it from disk within the session, and no
 * test crossed the channel to notice.
 *
 * Each parser is total over `unknown` and returns `undefined` for "absent or
 * unusable", which keeps the file's silence: nothing here invents a default.
 */
type SettingsFieldParser<T> = (raw: unknown) => T | undefined;

const SETTINGS_SCHEMA: {
  readonly [K in keyof StoredSettings]-?: SettingsFieldParser<
    NonNullable<StoredSettings[K]>
  >;
} = {
  terminal: raw => {
    if (!raw || typeof raw !== 'object') return undefined;
    const { fontFamily, fontSize, lineHeight, letterSpacing, fontStrokeWidth } =
      raw as Record<string, unknown>;
    const terminal: TerminalFontSettings = {};
    if (typeof fontFamily === 'string' && fontFamily.trim()) {
      terminal.fontFamily = fontFamily.trim();
    }
    if (
      typeof fontSize === 'number' &&
      Number.isFinite(fontSize) &&
      fontSize >= 8 &&
      fontSize <= 32
    )
      terminal.fontSize = fontSize;
    if (
      typeof lineHeight === 'number' &&
      Number.isFinite(lineHeight) &&
      lineHeight >= 0.8 &&
      lineHeight <= 2
    )
      terminal.lineHeight = lineHeight;
    if (
      typeof letterSpacing === 'number' &&
      Number.isFinite(letterSpacing) &&
      letterSpacing >= -5 &&
      letterSpacing <= 20
    )
      terminal.letterSpacing = letterSpacing;
    if (
      typeof fontStrokeWidth === 'number' &&
      Number.isFinite(fontStrokeWidth) &&
      fontStrokeWidth >= 0 &&
      fontStrokeWidth <= 1
    )
      terminal.fontStrokeWidth = fontStrokeWidth;
    return Object.keys(terminal).length > 0 ? terminal : undefined;
  },
  notifications: raw => {
    if (!raw || typeof raw !== 'object') return undefined;
    const candidate = raw as {
      attention?: unknown;
      dockBadge?: unknown;
      usageAlerts?: unknown;
      usageAlertLeadMinutes?: unknown;
    };
    const lead = candidate.usageAlertLeadMinutes;
    const leadIsChoice =
      lead === null ||
      (typeof lead === 'number' &&
        (
          USAGE_ALERT_POLICY.leadMinuteChoices as readonly (number | null)[]
        ).includes(lead));
    if (
      typeof candidate.attention !== 'boolean' &&
      typeof candidate.dockBadge !== 'boolean' &&
      typeof candidate.usageAlerts !== 'boolean' &&
      !leadIsChoice
    ) {
      return undefined;
    }
    const parsed: NonNullable<StoredSettings['notifications']> = {
      attention:
        typeof candidate.attention === 'boolean' ? candidate.attention : false,
    };
    if (typeof candidate.dockBadge === 'boolean')
      parsed.dockBadge = candidate.dockBadge;
    if (typeof candidate.usageAlerts === 'boolean')
      parsed.usageAlerts = candidate.usageAlerts;
    if (leadIsChoice) parsed.usageAlertLeadMinutes = lead as number | null;
    return parsed;
  },
  // Only an explicit boolean is a choice. A missing hosted-feature key stays
  // absent so `?.hosted !== false` resolves it to the disclosed default
  // instead of silently opting the operator out. A key that is present and
  // not a boolean is a choice this build cannot read: `settingsFrom` turns
  // that switch off for the run.
  power: raw => {
    const policy =
      raw && typeof raw === 'object'
        ? (raw as { keepAwake?: unknown }).keepAwake
        : undefined;
    return policy === 'never' ||
      policy === 'ac-only' ||
      policy === 'ac-and-battery'
      ? { keepAwake: policy }
      : undefined;
  },
  contextLabels: raw => {
    const hosted = explicitBoolean(raw, 'hosted');
    return hosted === undefined ? undefined : { hosted };
  },
  conversationSummaries: raw => {
    const hosted = explicitBoolean(raw, 'hosted');
    return hosted === undefined ? undefined : { hosted };
  },
  goalVisuals: raw => {
    const enabled = explicitBoolean(raw, 'enabled');
    return enabled === undefined ? undefined : { enabled };
  },
  reentryRecap: raw => {
    const enabled = explicitBoolean(raw, 'enabled');
    return enabled === undefined ? undefined : { enabled };
  },
  claudePlanWindows: raw => {
    const enabled = explicitBoolean(raw, 'enabled');
    return enabled === undefined ? undefined : { enabled };
  },
  codexPlanWindows: raw => {
    const enabled = explicitBoolean(raw, 'enabled');
    return enabled === undefined ? undefined : { enabled };
  },
  googlePlanWindows: raw => {
    const enabled = explicitBoolean(raw, 'enabled');
    return enabled === undefined ? undefined : { enabled };
  },
  // Opposite polarity from every switch above: absent means OFF (decision
  // `0029` — publishing is opt-in), so a malformed key falls back to not
  // publishing rather than silently opting the operator in.
  operatorProfile: raw => {
    if (!raw || typeof raw !== 'object') return undefined;
    const candidate = raw as {
      autoPublish?: unknown;
      startedAt?: unknown;
      lastSyncedAt?: unknown;
      profileEnabled?: unknown;
      publishedThrough?: unknown;
      publishedDerivation?: unknown;
      lastFailure?: unknown;
    };
    if (typeof candidate.autoPublish !== 'boolean') return undefined;
    const parsed: NonNullable<StoredSettings['operatorProfile']> = {
      autoPublish: candidate.autoPublish,
    };
    const startedAt = normalizedTimestamp(candidate.startedAt);
    const lastSyncedAt = normalizedTimestamp(candidate.lastSyncedAt);
    if (startedAt) parsed.startedAt = startedAt;
    if (lastSyncedAt) parsed.lastSyncedAt = lastSyncedAt;
    if (typeof candidate.profileEnabled === 'boolean') {
      parsed.profileEnabled = candidate.profileEnabled;
    }
    if (isCalendarDate(candidate.publishedThrough)) {
      parsed.publishedThrough = candidate.publishedThrough;
    }
    if (
      Number.isInteger(candidate.publishedDerivation) &&
      Number(candidate.publishedDerivation) > 0
    ) {
      parsed.publishedDerivation = Number(candidate.publishedDerivation);
    }
    const lastFailure = parseOperatorStatsSyncFailureRecord(
      candidate.lastFailure
    );
    if (lastFailure) parsed.lastFailure = lastFailure;
    return parsed;
  },
  agentSources: raw => {
    if (!raw || typeof raw !== 'object') return undefined;
    const candidate = raw as {
      projectLastUsed?: unknown;
      sourceRecency?: unknown;
      projectPermissionModes?: unknown;
    };
    const projectLastUsed: Record<string, string> = {};
    const sourceRecency: Record<string, number> = {};
    const projectPermissionModes: Record<
      string,
      Record<string, AgentPermissionMode>
    > = {};
    if (
      candidate.projectLastUsed &&
      typeof candidate.projectLastUsed === 'object'
    ) {
      for (const [projectDir, source] of Object.entries(
        candidate.projectLastUsed
      )) {
        if (
          projectDir &&
          projectDir.length <= 4096 &&
          typeof source === 'string' &&
          isSafeSourceId(source)
        ) {
          projectLastUsed[projectDir] = source;
        }
      }
    }
    if (
      candidate.sourceRecency &&
      typeof candidate.sourceRecency === 'object'
    ) {
      for (const [source, timestamp] of Object.entries(
        candidate.sourceRecency
      )) {
        if (
          isSafeSourceId(source) &&
          typeof timestamp === 'number' &&
          Number.isFinite(timestamp) &&
          timestamp >= 0
        ) {
          sourceRecency[source] = timestamp;
        }
      }
    }
    if (
      candidate.projectPermissionModes &&
      typeof candidate.projectPermissionModes === 'object'
    ) {
      for (const [projectDir, sourceModes] of Object.entries(
        candidate.projectPermissionModes
      )) {
        if (
          !projectDir ||
          projectDir.length > 4096 ||
          !sourceModes ||
          typeof sourceModes !== 'object'
        ) {
          continue;
        }
        const parsed: Record<string, AgentPermissionMode> = {};
        for (const [source, permissionMode] of Object.entries(sourceModes)) {
          if (isSafeSourceId(source) && isAgentPermissionMode(permissionMode)) {
            parsed[source] = permissionMode;
          }
        }
        if (Object.keys(parsed).length > 0) {
          projectPermissionModes[projectDir] = parsed;
        }
      }
    }
    return { projectLastUsed, sourceRecency, projectPermissionModes };
  },
  // A present key is a stored pool, however malformed: the pool parser
  // degrades entries rather than the whole record.
  launchConfigurations: raw =>
    raw === undefined ? undefined : parseLaunchConfigurationPool(raw),
  appearance: raw => parseAppearancePreferences(raw) ?? undefined,
  presentation: parsePresentationPreferences,
  // Absent means "this device has never stored a choice", which is what lets
  // a signed-in operator adopt an account copy exactly once; a present key,
  // however malformed, is a choice, parsed by the same total parser the
  // renderer reads back with (BUG-044).
  keyboardShortcuts: raw =>
    raw === undefined ? undefined : parseKeyboardShortcutOverrides(raw),
  // ENG-044: a safety control is on only when explicitly true. Only declared
  // controls survive the parse, so a build never enforces an id it does not
  // know.
  safety: raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const parsed: SafetyControlSettings = {};
    for (const control of SAFETY_CONTROLS) {
      const value = explicitBoolean(raw, control.id);
      if (value !== undefined) parsed[control.id] = value;
    }
    return parsed;
  },
  // BUG-171: the analytics opt-out and installation id. A record without an
  // explicit opt-out is absent, so a damaged one starts over rather than
  // reading as a choice nobody made.
  analytics: parseAnalyticsDeviceRecord,
};

/** Every field the settings file may carry, in schema order. */
export const SETTINGS_KEYS = Object.keys(SETTINGS_SCHEMA) as ReadonlyArray<
  keyof StoredSettings
>;

function explicitBoolean(raw: unknown, key: string): boolean | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = (raw as Record<string, unknown>)[key];
  return typeof value === 'boolean' ? value : undefined;
}

export function parseSettings(raw: unknown): StoredSettings {
  if (!raw || typeof raw !== 'object') return {};
  const record = raw as Record<string, unknown>;
  const settings: StoredSettings = {};
  for (const key of SETTINGS_KEYS) {
    const value = SETTINGS_SCHEMA[key](record[key]);
    if (value !== undefined) {
      (settings as Record<string, unknown>)[key] = value;
    }
  }
  return settings;
}

export function settingsFile(): string {
  return path.join(app.getPath('userData'), 'settings.json');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function recoverySettings(): StoredSettings {
  return {
    appearance: structuredClone(
      CLASSIC_RECOVERY_ELECTRON_APPEARANCE_PREFERENCES
    ),
    power: { keepAwake: 'never' },
    contextLabels: { hosted: false },
    conversationSummaries: { hosted: false },
    goalVisuals: { enabled: false },
    reentryRecap: { enabled: false },
    claudePlanWindows: { enabled: false },
    codexPlanWindows: { enabled: false },
    googlePlanWindows: { enabled: false },
    operatorProfile: { autoPublish: false },
  };
}

/**
 * The switches that default ON and start outbound or background work, with
 * the one field each carries. A stored value this build cannot read is still
 * a choice somebody made, and it may have been "off": for this run it reads
 * as off, never as the disclosed default.
 */
const DEFAULT_ON_SWITCHES = {
  contextLabels: 'hosted',
  conversationSummaries: 'hosted',
  goalVisuals: 'enabled',
  reentryRecap: 'enabled',
  claudePlanWindows: 'enabled',
  codexPlanWindows: 'enabled',
  googlePlanWindows: 'enabled',
} as const satisfies Partial<Record<keyof StoredSettings, string>>;

/** Present, and not a value this build can read as on or off. */
function unreadableChoice(
  raw: Record<string, unknown>,
  key: string,
  field: string
): boolean {
  if (!(key in raw)) return false;
  const record = raw[key];
  if (!isRecord(record)) return true;
  return field in record && typeof record[field] !== 'boolean';
}

/** What this build acts on, from the document as stored. */
function settingsFrom(raw: Record<string, unknown>): StoredSettings {
  const settings = parseSettings(raw);
  for (const [key, field] of Object.entries(DEFAULT_ON_SWITCHES)) {
    if (unreadableChoice(raw, key, field)) {
      (settings as Record<string, unknown>)[key] = { [field]: false };
    }
  }
  return settings;
}

export type SettingsRead = WireSettingsRead<ThemeBootstrapId>;

type StoredDocumentRead =
  | { status: 'ready'; raw: Record<string, unknown> }
  | { status: 'unreadable' };

function readStoredDocument(): StoredDocumentRead {
  let result;
  try {
    result = readJsonFile(settingsFile());
  } catch {
    reportJsonStoreReadFailure(settingsFile());
    return { status: 'unreadable' };
  }
  if (result.status === 'absent') return { status: 'ready', raw: {} };
  if (result.status !== 'ok') return { status: 'unreadable' };
  return { status: 'ready', raw: result.value as Record<string, unknown> };
}

/**
 * Keep unreadable choices distinct from absent ones. The launch default is
 * unrestricted. An unrecognized choice cannot authorize it (BUG-359/364).
 * Compare with the parser's actual output so a rejected value never silently
 * becomes a first launch.
 */
function unreadablePermissionsFor(
  raw: unknown,
  settings: StoredSettings
): UnreadablePermissions | undefined {
  if (raw === undefined) return;
  if (!isRecord(raw)) return 'all';
  const modes = raw.projectPermissionModes;
  if (modes === undefined) return;
  if (!isRecord(modes)) return 'all';
  const parsed = settings.agentSources?.projectPermissionModes;
  const issues: Array<[string, 'all' | string[]]> = [];
  for (const [dir, choices] of Object.entries(modes)) {
    if (!isRecord(choices)) {
      issues.push([dir, 'all']);
      continue;
    }
    const missing = Object.keys(choices).filter(
      source =>
        isSafeSourceId(source) &&
        !Object.prototype.hasOwnProperty.call(parsed?.[dir] ?? {}, source)
    );
    if (missing.length) issues.push([dir, missing]);
  }
  return issues.length ? Object.fromEntries(issues) : undefined;
}

/**
 * The settings as stored, or `unreadable`. An absent file is an empty answer;
 * an inaccessible or damaged one is no answer at all, and a caller holding a
 * choice that must not silently revert (a safety control, the analytics
 * opt-out, the renderer's own copy) reads through this rather than
 * `loadSettings`.
 */
export function readSettings(): SettingsRead {
  const read = readStoredDocument();
  if (read.status !== 'ready') return read;
  const settings = settingsFrom(read.raw);
  const unreadablePermissions = unreadablePermissionsFor(
    read.raw.agentSources,
    settings
  );
  return {
    status: 'ready',
    settings,
    ...(unreadablePermissions ? { unreadablePermissions } : {}),
  };
}

/**
 * The settings, or the recovery set when the file cannot be read. Native
 * appearance is read before the first window: an inaccessible file must not
 * prevent the recovery UI from opening or enable outbound work. For reading
 * only: nothing derived from this may be written back (`updateSettings`).
 */
export function loadSettings(): StoredSettings {
  const read = readSettings();
  return read.status === 'ready' ? read.settings : recoverySettings();
}

/**
 * An absent choice inherits the launch default. A damaged document or
 * unfamiliar value cannot confer that default's unrestricted access.
 * Inspect the stored keys before the general parser discards unknown modes.
 */
export function readProjectPermissionMode(
  projectDir: string
): AgentPermissionMode | 'unreadable' | undefined {
  const read = readStoredDocument();
  if (read.status === 'unreadable') return 'unreadable';
  const sources = read.raw.agentSources;
  if (sources === undefined) return undefined;
  const invalid = () => {
    recordStoreDiagnostic('settings.project-permission-unreadable', {});
    return 'unreadable' as const;
  };
  if (!isRecord(sources)) return invalid();
  const last = sources.projectLastUsed;
  const modes = sources.projectPermissionModes;
  if (last !== undefined && !isRecord(last)) return invalid();
  if (modes === undefined) return undefined;
  if (!isRecord(modes)) return invalid();
  const project = modes[projectDir];
  if (project === undefined) return undefined;
  if (!isRecord(project)) return invalid();
  const source = last?.[projectDir];
  if (source === undefined && Object.keys(project).length === 0)
    return undefined;
  if (typeof source !== 'string' || !isSafeSourceId(source)) return invalid();
  const mode = project[source];
  return mode === undefined || isAgentPermissionMode(mode) ? mode : invalid();
}

/**
 * The safety controls as stored, or `unreadable` (ENG-044). `loadSettings`
 * answers an unreadable file with the recovery set, which carries no safety
 * choices; read through it, a control the operator turned on would look off.
 * A stored control that is not plainly on or off is unreadable too: a
 * guard somebody may have switched on is never reported as off.
 */
export function readSafetyControls(): SafetyControlsRead {
  const read = readStoredDocument();
  if (read.status !== 'ready') return read;
  if (
    SAFETY_CONTROLS.some(control =>
      unreadableChoice(read.raw, 'safety', control.id)
    )
  ) {
    return { status: 'unreadable' };
  }
  return {
    status: 'ready',
    controls: settingsFrom(read.raw).safety ?? {},
  };
}

/**
 * Records whose fields are independent switches and values. A write to one
 * of them keeps the stored fields this build did not understand; every
 * other record is owned by a parser that normalizes legacy shapes, and a
 * write replaces it whole.
 */
const FLAT_RECORDS: ReadonlySet<keyof StoredSettings> = new Set([
  'terminal',
  'notifications',
  'power',
  'contextLabels',
  'conversationSummaries',
  'goalVisuals',
  'reentryRecap',
  'claudePlanWindows',
  'codexPlanWindows',
  'googlePlanWindows',
  'safety',
  'operatorProfile',
]);

/** A value as it would be stored: what JSON keeps of it. */
function asStored(value: unknown): unknown {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/**
 * Agent Source choices are keyed by project and source. A launch or a
 * permission change edits a leaf. Replacing the parsed maps would silently
 * discard an unfamiliar permission for a different project or source.
 */
function mergeSourceChoices(
  current: unknown,
  before: unknown,
  next: unknown,
  onReplaceUnknown: () => void
): unknown {
  if (current === undefined) return next;
  if (!isRecord(next)) {
    if (!isDeepStrictEqual(current, before)) onReplaceUnknown();
    return next;
  }
  if (!isRecord(current))
    throw new Error('Agent Source preferences need recovery');
  const prior = isRecord(before) ? before : {};
  const changed = Object.entries(next).filter(
    ([key, value]) => !isDeepStrictEqual(prior[key], value)
  );
  return {
    ...current,
    ...Object.fromEntries(
      changed.map(([key, value]) => [
        key,
        mergeSourceChoices(current[key], prior[key], value, onReplaceUnknown),
      ])
    ),
  };
}

/**
 * The document to store: the one that was read, with only the records the
 * update changed replaced. Unknown keys and values this build could not use
 * ride through untouched.
 *
 * `superseded` names each record or source choice replaced although its
 * stored form is not the one this build writes (a damaged record, an older
 * shape, a newer build's): the caller keeps a copy of the document first.
 */
function mergeStored(
  raw: Record<string, unknown>,
  before: StoredSettings,
  next: StoredSettings
): { stored: Record<string, unknown>; superseded: string[] } {
  const stored: Record<string, unknown> = { ...raw };
  const superseded: string[] = [];
  for (const key of SETTINGS_KEYS) {
    const value: unknown = next[key];
    const understood: unknown = before[key];
    if (isDeepStrictEqual(value, understood)) continue;
    const current = raw[key];
    if (key === 'agentSources' && value !== undefined) {
      stored[key] = mergeSourceChoices(current, understood, value, () => {
        if (!superseded.includes(key)) superseded.push(key);
      });
      continue;
    }
    const whole =
      value === undefined ||
      !FLAT_RECORDS.has(key) ||
      !isRecord(current) ||
      !isRecord(value);
    if (whole) {
      if (key in raw && !isDeepStrictEqual(current, asStored(understood)))
        superseded.push(key);
      if (value === undefined) delete stored[key];
      else stored[key] = value;
      continue;
    }
    const record: Record<string, unknown> = { ...value };
    for (const [field, kept] of Object.entries(current)) {
      // A field this build read and the update dropped was removed on
      // purpose; one it never understood is not this build's to remove.
      if (field in record || (isRecord(understood) && field in understood))
        continue;
      record[field] = kept;
    }
    stored[key] = record;
  }
  return { stored, superseded };
}

/**
 * Restoring a previous generation cannot renew publishing consent (0029).
 * Pause it before the recovery marker lifts, even on a hand repair. Preserve
 * the publication history and every other field, including unknown ones.
 */
export function recoverSettings(action: JsonStoreRecoveryAction): void {
  recoverJsonFile(settingsFile(), action, undefined, value => {
    const profile = (value as { operatorProfile?: { autoPublish?: unknown } })
      .operatorProfile;
    if (profile?.autoPublish !== true) return false;
    profile.autoPublish = false;
    return true;
  });
}

/**
 * The one way settings are written: read the document, apply one change to
 * what it holds, replace it. The change sees only settings parsed from the
 * very document this call read; a file that cannot be read, is waiting on
 * recovery, or errors on this read throws before the change runs. There is
 * no path from the recovery set to disk (BUG-359).
 */
export function updateSettings(
  change: (settings: StoredSettings) => void
): StoredSettings {
  let updated: StoredSettings | undefined;
  let read = false;
  try {
    updateJsonFileAtomic(
      settingsFile(),
      current => {
        read = true;
        const raw = (current ?? {}) as Record<string, unknown>;
        const before = settingsFrom(raw);
        const next = structuredClone(before);
        change(next);
        const { stored, superseded } = mergeStored(raw, before, next);
        if (superseded.length > 0) {
          // Bytes this build could not fully read are about to be replaced:
          // the document as it stands is kept first, or the write is off.
          keepSupersededCopy(settingsFile());
          recordStoreDiagnostic('settings.record-superseded', {
            store: path.basename(settingsFile()),
            fields: superseded,
          });
        }
        updated = next;
        return stored;
      },
      undefined,
      { keepLastGood: true }
    );
  } catch (error) {
    // A setter's own refusal carries no errno and a quarantine was recorded
    // when it happened; what is left is the disk failing this read or write.
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (typeof code === 'string') {
      if (!read) reportJsonStoreReadFailure(settingsFile());
      else {
        recordStoreDiagnostic('store.write-failed', {
          store: path.basename(settingsFile()),
          code,
        });
      }
    }
    throw error;
  }
  return updated as StoredSettings;
}

function launchConfigurationPool(
  settings: StoredSettings
): LaunchConfigurationPoolV1 {
  return settings.launchConfigurations ?? emptyLaunchConfigurationPool();
}

export function recordLaunchConfigurationSuccess(
  projectDir: string,
  rawTarget: unknown,
  launchedAt = Date.now()
): StoredSettings {
  return updateSettings(settings => {
    settings.launchConfigurations = recordConfigurationSuccess(
      launchConfigurationPool(settings),
      projectDir,
      rawTarget as AgentLaunchConfigurationInput | { kind: 'shell' },
      launchedAt
    );
  });
}

export function saveNamedLaunchConfiguration(
  rawConfiguration: unknown,
  name: unknown,
  savedAt = Date.now()
): StoredSettings {
  return updateSettings(settings => {
    settings.launchConfigurations = saveNamedConfiguration(
      launchConfigurationPool(settings),
      rawConfiguration as AgentLaunchConfigurationInput,
      name as string,
      savedAt
    );
  });
}

export function renameLaunchConfiguration(
  id: unknown,
  name: unknown
): StoredSettings {
  if (typeof id !== 'string')
    throw new Error('Invalid Launch Configuration id');
  return updateSettings(settings => {
    settings.launchConfigurations = renameConfiguration(
      launchConfigurationPool(settings),
      id,
      name as string
    );
  });
}

export function deleteLaunchConfiguration(id: unknown): StoredSettings {
  if (typeof id !== 'string')
    throw new Error('Invalid Launch Configuration id');
  return updateSettings(settings => {
    settings.launchConfigurations = deleteConfiguration(
      launchConfigurationPool(settings),
      id
    );
  });
}

export function setLaunchConfigurationPinned(
  projectDir: string,
  id: unknown,
  pinned: unknown
): StoredSettings {
  if (typeof id !== 'string' || typeof pinned !== 'boolean') {
    throw new Error('Invalid Launch Configuration pin');
  }
  return updateSettings(settings => {
    settings.launchConfigurations = setConfigurationPinned(
      launchConfigurationPool(settings),
      projectDir,
      id,
      pinned
    );
  });
}

export function setAttentionNotifications(enabled: boolean): StoredSettings {
  return updateSettings(settings => {
    settings.notifications = { ...settings.notifications, attention: enabled };
  });
}

export function setDockBadge(enabled: boolean): StoredSettings {
  return updateSettings(settings => {
    settings.notifications = {
      ...settings.notifications,
      attention: settings.notifications?.attention ?? false,
      dockBadge: enabled,
    };
  });
}

export function setUsageAlerts(enabled: boolean): StoredSettings {
  return updateSettings(settings => {
    settings.notifications = {
      ...settings.notifications,
      attention: settings.notifications?.attention ?? false,
      usageAlerts: enabled,
    };
  });
}

export function setUsageAlertLeadMinutes(
  minutes: number | null
): StoredSettings {
  return updateSettings(settings => {
    settings.notifications = {
      ...settings.notifications,
      attention: settings.notifications?.attention ?? false,
      usageAlertLeadMinutes: minutes,
    };
  });
}

/** ENG-008 E17: the operator's usage-alert choices, defaults applied. */
export function usageAlertPreferences(settings: StoredSettings): {
  enabled: boolean;
  leadMinutes: number | null;
} {
  const notifications = settings.notifications;
  return {
    enabled: notifications?.usageAlerts !== false,
    leadMinutes:
      notifications?.usageAlertLeadMinutes === undefined
        ? USAGE_ALERT_POLICY.defaultLeadMinutes
        : notifications.usageAlertLeadMinutes,
  };
}

export function setHostedContextLabels(enabled: boolean): StoredSettings {
  return updateSettings(settings => {
    settings.contextLabels = { hosted: enabled };
  });
}

export function setHostedConversationSummaries(
  enabled: boolean
): StoredSettings {
  return updateSettings(settings => {
    settings.conversationSummaries = { hosted: enabled };
  });
}

export function setGoalVisualsEnabled(enabled: boolean): StoredSettings {
  return updateSettings(settings => {
    settings.goalVisuals = { enabled };
  });
}

/**
 * The renderer's payload is validated here, not trusted: the parser is the
 * same one the renderer reads back with, so a rejected entry can never differ
 * between writing and reading (BUG-044).
 */
export function setKeyboardShortcutOverrides(
  overrides: unknown
): StoredSettings {
  return updateSettings(settings => {
    settings.keyboardShortcuts = parseKeyboardShortcutOverrides(overrides);
  });
}

export function setReentryRecapEnabled(enabled: boolean): StoredSettings {
  return updateSettings(settings => {
    settings.reentryRecap = { enabled };
  });
}

export function setClaudePlanWindowsEnabled(enabled: boolean): StoredSettings {
  return updateSettings(settings => {
    settings.claudePlanWindows = { enabled };
  });
}

export function setCodexPlanWindowsEnabled(enabled: boolean): StoredSettings {
  return updateSettings(settings => {
    settings.codexPlanWindows = { enabled };
  });
}

export function setGooglePlanWindowsEnabled(enabled: boolean): StoredSettings {
  return updateSettings(settings => {
    settings.googlePlanWindows = { enabled };
  });
}

export function setSafetyControl(
  control: SafetyControlId,
  enabled: boolean
): StoredSettings {
  return updateSettings(settings => {
    settings.safety = { ...settings.safety, [control]: enabled };
  });
}

/** Default ON; only an explicit false is off (the `!== false` convention). */
export function isClaudePlanWindowsEnabled(settings: StoredSettings): boolean {
  return settings.claudePlanWindows?.enabled !== false;
}

/** Default ON, same convention (ENG-038 slice 2). */
export function isCodexPlanWindowsEnabled(settings: StoredSettings): boolean {
  return settings.codexPlanWindows?.enabled !== false;
}

/** Default ON, same convention (ENG-038 slice 4). */
export function isGooglePlanWindowsEnabled(settings: StoredSettings): boolean {
  return settings.googlePlanWindows?.enabled !== false;
}

function normalizedTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function setOperatorAutoPublish(
  enabled: boolean,
  now: () => number = Date.now
): StoredSettings {
  return updateSettings(settings => {
    const current = settings.operatorProfile;
    settings.operatorProfile = { ...current, autoPublish: enabled };
    // The flip is the consent act (decision 0029), so its time belongs beside
    // the durable preference. Existing published profiles are migrated from
    // hosted `joined_at` by the sync executor before their next scan.
    if (enabled && !settings.operatorProfile.startedAt) {
      settings.operatorProfile.startedAt = new Date(now()).toISOString();
    }
  });
}

export interface OperatorProfilePublicationState {
  startedAt?: string;
  lastSyncedAt?: string;
  profileEnabled?: boolean;
}

/** Persist hosted publication truth without moving the consent boundary. */
export function recordOperatorProfilePublicationState(
  raw: OperatorProfilePublicationState
): StoredSettings {
  return updateSettings(settings => {
    const current = settings.operatorProfile;
    if (!current) throw new Error('Publishing preference is unavailable');
    const startedAt = normalizedTimestamp(raw.startedAt);
    const lastSyncedAt = normalizedTimestamp(raw.lastSyncedAt);
    if (raw.startedAt !== undefined && !startedAt) {
      throw new Error('Invalid publication start');
    }
    if (raw.lastSyncedAt !== undefined && !lastSyncedAt) {
      throw new Error('Invalid publication sync time');
    }
    settings.operatorProfile = {
      ...current,
      // First consent is immutable. A hosted profile's joined_at only fills the
      // legacy hole left by the former port-scoped localStorage anchor.
      ...(current.startedAt || !startedAt ? {} : { startedAt }),
      ...(lastSyncedAt ? { lastSyncedAt } : {}),
      ...(typeof raw.profileEnabled === 'boolean'
        ? { profileEnabled: raw.profileEnabled }
        : {}),
    };
  });
}

/**
 * Folds one sync step into the local publication record. A publication moves
 * the cursor and clears any failure; the derivation is recorded only by the
 * last publication of a plan, so an interrupted republish starts over rather
 * than claiming history it never replaced. A failure is remembered until the
 * next success, and never moves the cursor.
 */
export function recordOperatorStatsSync(
  event: OperatorStatsSyncEvent
): StoredSettings {
  return updateSettings(settings => {
    const current = settings.operatorProfile;
    if (!current) throw new Error('Publishing preference is unavailable');
    if (event.kind === 'published') {
      const next = {
        ...current,
        lastSyncedAt: event.at,
        profileEnabled: true,
        publishedThrough: event.coverage.through,
        ...(event.derivation === undefined
          ? {}
          : { publishedDerivation: event.derivation }),
      };
      delete next.lastFailure;
      settings.operatorProfile = next;
    } else {
      settings.operatorProfile = {
        ...current,
        lastFailure: {
          at: event.at,
          failure: event.failure,
          retryable: event.retryable,
          code: event.code,
        },
      };
    }
  });
}

export function setAppearancePreferences(raw: unknown): StoredSettings {
  const appearance = parseAppearancePreferences(raw);
  if (!appearance || !isPersistableAppearancePreferences(appearance)) {
    throw new Error('Invalid or unavailable appearance preference');
  }
  return updateSettings(settings => {
    settings.appearance = appearance;
  });
}

export function recordAgentSourceUse(
  projectDir: string,
  source: string,
  usedAt: number
): StoredSettings {
  if (
    typeof projectDir !== 'string' ||
    !projectDir ||
    projectDir.includes('\0') ||
    projectDir.length > 4096 ||
    typeof source !== 'string' ||
    !/^[a-z0-9-]{1,64}$/.test(source) ||
    !Number.isFinite(usedAt) ||
    usedAt < 0
  ) {
    throw new Error('Invalid Agent Source preference');
  }
  return updateSettings(settings => {
    const current = settings.agentSources ?? {
      projectLastUsed: {},
      sourceRecency: {},
      projectPermissionModes: {},
    };
    settings.agentSources = {
      projectLastUsed: { ...current.projectLastUsed, [projectDir]: source },
      sourceRecency: { ...current.sourceRecency, [source]: usedAt },
      projectPermissionModes: current.projectPermissionModes,
    };
  });
}

export function setAgentPermissionMode(
  projectDir: string,
  source: string,
  permissionMode: AgentPermissionMode
): StoredSettings {
  if (
    typeof projectDir !== 'string' ||
    !projectDir ||
    projectDir.includes('\0') ||
    projectDir.length > 4096 ||
    typeof source !== 'string' ||
    !isSafeSourceId(source) ||
    !isAgentPermissionMode(permissionMode)
  ) {
    throw new Error('Invalid Agent permission preference');
  }
  return updateSettings(settings => {
    const current = settings.agentSources ?? {
      projectLastUsed: {},
      sourceRecency: {},
      projectPermissionModes: {},
    };
    settings.agentSources = {
      projectLastUsed: current.projectLastUsed,
      sourceRecency: current.sourceRecency,
      projectPermissionModes: {
        ...current.projectPermissionModes,
        [projectDir]: {
          ...current.projectPermissionModes[projectDir],
          [source]: permissionMode,
        },
      },
    };
  });
}

/** Validate here too: direct callers have the same persistence boundary as IPC. */
export function setKeepAwakePolicy(
  policy: DeviceKeepAwakePolicy
): StoredSettings {
  if (
    policy !== 'never' &&
    policy !== 'ac-only' &&
    policy !== 'ac-and-battery'
  ) {
    throw new Error('Invalid keep-awake policy');
  }
  return updateSettings(settings => {
    settings.power = { keepAwake: policy };
  });
}

/** Apply one explicit choice to current persisted truth; unrelated choices survive. */
export function updatePresentationPreferences(update: unknown): StoredSettings {
  return updateSettings(settings => {
    const presentation = applyPresentationUpdate(settings.presentation, update);
    if (presentation) settings.presentation = presentation;
    else delete settings.presentation;
  });
}
