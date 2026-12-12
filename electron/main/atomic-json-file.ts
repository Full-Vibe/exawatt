import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { DiagnosticRecorder } from './diagnostics-log';

/**
 * A validator's answer. `unsupported` is a document this build must leave
 * exactly where it is: written by a newer build in a shape this one does not
 * know. It is neither damage to set aside nor a store to write over.
 */
export type JsonValidity = boolean | 'unsupported';
export type JsonValidator = (value: unknown) => JsonValidity;

type JsonFileRead =
  | { status: 'absent' }
  | { status: 'ok'; value: unknown }
  | { status: 'corrupt'; recoveryFile: string }
  | { status: 'unsupported' };

let recordDiagnostic: DiagnosticRecorder = () => {};
export function configureJsonStoreDiagnostics(
  record: DiagnosticRecorder
): void {
  recordDiagnostic = record;
}

/** Diagnose unreadability without recording parser text, paths, or store contents. */
export function reportJsonStoreReadFailure(file: string): void {
  recordDiagnostic('store.read-unavailable', { store: path.basename(file) });
}

/** A write refused because the store's damaged bytes are waiting on the operator. */
export class JsonStoreRecoveryError extends Error {
  constructor(readonly file: string) {
    super(
      `${path.basename(file)} needs recovery. Its saved data has been preserved.`
    );
    this.name = 'JsonStoreRecoveryError';
  }
}

/** A read or write refused because a newer build wrote the store. */
class JsonStoreUnsupportedError extends Error {
  constructor(readonly file: string) {
    super(
      `${path.basename(file)} was saved by a newer version. It has been left as it is.`
    );
    this.name = 'JsonStoreUnsupportedError';
  }
}

function missing(error: unknown): boolean {
  return (
    !!error &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

/** The errno of a failed file operation, the only part of it safe to record. */
export function storeErrorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code === 'string') return code;
  return error instanceof Error ? error.name : 'unknown';
}

/** Store-owned diagnostics: basenames and causes only, never contents. */
export const recordStoreDiagnostic: DiagnosticRecorder = (event, fields) => {
  recordDiagnostic(event, fields);
};

const jsonObject: JsonValidator = value =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const markerFor = (file: string) => `${file}.recovery-required`;
const lastGoodFor = (file: string) => `${file}.last-good`;

function recoveryFileFor(file: string): string {
  return `${file}.corrupt-${Date.now()}-${randomUUID()}`;
}

/**
 * Damaged bytes moved beside the store, owner-only, where no later write can
 * reach them. Returns where they went. Throws when the move fails, and the
 * file is then exactly where it was.
 */
export function setAsideDamagedFile(
  file: string,
  recoveryFile = recoveryFileFor(file)
): string {
  fs.renameSync(file, recoveryFile);
  fs.chmodSync(recoveryFile, 0o600);
  return recoveryFile;
}

let quarantined: (file: string) => void = () => {};
/** The recovery owner hears of a quarantine the moment a read causes one. */
export function onJsonStoreQuarantine(listener: (file: string) => void): void {
  quarantined = listener;
}

/** A durable interlock: moving bad bytes aside must never look like a fresh install. */
function quarantine(file: string): JsonFileRead {
  const recoveryFile = recoveryFileFor(file);
  // Marker first: a crash or failed rename still leaves writes blocked. Never
  // put parser errors or file contents into diagnostics (this includes secrets).
  fs.writeFileSync(
    markerFor(file),
    JSON.stringify({ recoveryFile: path.basename(recoveryFile) }),
    { mode: 0o600, flag: 'wx', flush: flushes() }
  );
  syncDirectory(file);
  try {
    setAsideDamagedFile(file, recoveryFile);
    syncDirectory(file);
  } finally {
    // Even if the move fails, the marker is live and needs an exit.
    quarantined(file);
  }
  recordDiagnostic('store.recovery-required', {
    store: path.basename(file),
    recoveryFile: path.basename(recoveryFile),
  });
  return { status: 'corrupt', recoveryFile };
}

function settle(
  file: string,
  text: string,
  valid: JsonValidator
): JsonFileRead {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return quarantine(file);
  }
  const validity = valid(value);
  if (validity === 'unsupported') {
    recordDiagnostic('store.unsupported-version', {
      store: path.basename(file),
    });
    return { status: 'unsupported' };
  }
  return validity ? { status: 'ok', value } : quarantine(file);
}

/** Absence alone is a new store. I/O errors propagate; bad JSON is preserved. */
export function readJsonFile(
  file: string,
  valid: JsonValidator = jsonObject
): JsonFileRead {
  try {
    fs.statSync(markerFor(file));
    return { status: 'corrupt', recoveryFile: recoveryEvidence(file) };
  } catch (error) {
    if (!missing(error)) throw error;
  }
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (missing(error)) return { status: 'absent' };
    throw error;
  }
  return settle(file, text, valid);
}

function documentOf(file: string, result: JsonFileRead): unknown | null {
  if (result.status === 'corrupt') throw new JsonStoreRecoveryError(file);
  if (result.status === 'unsupported')
    throw new JsonStoreUnsupportedError(file);
  return result.status === 'ok' ? result.value : null;
}

/** Callers must not turn an unreadable document into a credible empty answer. */
export function readJsonDocument(
  file: string,
  valid?: JsonValidator
): unknown | null {
  return documentOf(file, readJsonFile(file, valid));
}

/**
 * Every temporary this module creates: a hidden sibling of its target named
 * `.<target>.<uuid>.tmp`. The launch sweep recognises its own leftovers by
 * this shape (`isAtomicTemporaryName`).
 */
const temporaryFor = (file: string) =>
  path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);

const ATOMIC_TEMPORARY =
  /^\..+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

export function isAtomicTemporaryName(name: string): boolean {
  return ATOMIC_TEMPORARY.test(name);
}

interface AtomicReplaceOptions {
  /** Mode of the replaced file. Owner-only unless a caller says otherwise. */
  mode?: number;
  /** Mode for a directory this write has to create. */
  directoryMode?: number;
  /** Runs once the new bytes are durable, before they replace the file. */
  beforeRename?: () => void;
}

interface ReplaceOptions extends AtomicReplaceOptions {
  /** Keep the bytes being replaced as `<file>.last-good`. */
  keepLastGood?: boolean;
}

/**
 * Every replace flushes to the device unless `EXAWATT_STORE_SYNC=off`. The
 * flush is a full device sync on macOS, about 15 ms a write, and it queues
 * behind every other process doing the same: the test suite turns it off
 * (`vitest.setup.app-node.ts`) so a store test's cost is not the host's disk
 * load, and `atomic-json-file.test.ts` turns it back on to prove the order.
 */
const flushes = () => process.env.EXAWATT_STORE_SYNC !== 'off';

const reportedOnce = new Set<string>();

function reportOnce(event: string, file: string, error: unknown): void {
  const key = `${event}:${path.dirname(file)}`;
  if (reportedOnce.has(key)) return;
  reportedOnce.add(key);
  recordDiagnostic(event, {
    store: path.basename(file),
    code: storeErrorCode(error),
  });
}

/**
 * A rename is durable only once its directory entry is. Windows has no
 * directory handle to sync, and its rename is journalled.
 */
function syncDirectory(file: string): void {
  if (process.platform === 'win32' || !flushes()) return;
  try {
    const handle = fs.openSync(path.dirname(file), 'r');
    try {
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
  } catch (error) {
    // The new bytes are in place and synced; a filesystem that cannot sync a
    // directory must not turn a completed save into a failed one.
    reportOnce('store.directory-sync-failed', file, error);
  }
}

async function syncDirectoryAsync(file: string): Promise<void> {
  if (process.platform === 'win32' || !flushes()) return;
  try {
    const handle = await fs.promises.open(path.dirname(file), 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    reportOnce('store.directory-sync-failed', file, error);
  }
}

/**
 * The previous generation, kept by hard link: the file is only ever replaced
 * by rename, so the old bytes stay under the second name at no copy cost. A
 * filesystem without hard links gets a copy. Failing to keep it never fails
 * the save it rides on.
 */
function keepLastGood(file: string): void {
  const staged = temporaryFor(lastGoodFor(file));
  try {
    try {
      fs.linkSync(file, staged);
    } catch (error) {
      if (missing(error)) return;
      fs.copyFileSync(file, staged);
    }
    fs.renameSync(staged, lastGoodFor(file));
  } catch (error) {
    if (!missing(error)) reportOnce('store.last-good-failed', file, error);
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

function replace(file: string, text: string, options: ReplaceOptions): void {
  fs.mkdirSync(path.dirname(file), {
    recursive: true,
    ...(options.directoryMode === undefined
      ? {}
      : { mode: options.directoryMode }),
  });
  const temp = temporaryFor(file);
  try {
    const handle = fs.openSync(temp, 'wx', options.mode ?? 0o600);
    try {
      fs.writeFileSync(handle, text, 'utf8');
      if (flushes()) fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
    options.beforeRename?.();
    if (options.keepLastGood) keepLastGood(file);
    fs.renameSync(temp, file);
    syncDirectory(file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

async function replaceAsync(
  file: string,
  text: string,
  options: ReplaceOptions
): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), {
    recursive: true,
    ...(options.directoryMode === undefined
      ? {}
      : { mode: options.directoryMode }),
  });
  const temp = temporaryFor(file);
  try {
    const handle = await fs.promises.open(temp, 'wx', options.mode ?? 0o600);
    try {
      await handle.writeFile(text, 'utf8');
      if (flushes()) await handle.sync();
    } finally {
      await handle.close();
    }
    if (options.beforeRename) {
      // The interlock, generation switch and rename form one commit point.
      // Do not yield here: an abandoned operation could otherwise finish a
      // late rename over a newer save, or even over an operator's recovery.
      options.beforeRename();
      if (options.keepLastGood) keepLastGood(file);
      fs.renameSync(temp, file);
    } else {
      await fs.promises.rename(temp, file);
    }
    await syncDirectoryAsync(file);
  } finally {
    await fs.promises.rm(temp, { force: true });
  }
}

/**
 * The one way main replaces a file it owns: a uniquely named owner-only
 * sibling, created exclusively, written and synced, renamed over the file,
 * the directory synced, and the sibling removed if anything fails. A reader
 * sees the old bytes or the new ones, never a torn write, and a power loss
 * after this returns cannot leave an empty file under the name. It reads
 * nothing first; `writeJsonFileAtomic` adds the recovery interlock, and a
 * store without one (`persisted-state-file.ts`) calls this directly.
 */
export function replaceFileAtomic(
  file: string,
  text: string,
  options: AtomicReplaceOptions = {}
): void {
  replace(file, text, options);
}

/** `replaceFileAtomic` for callers that must not block main. */
export function replaceFileAtomicAsync(
  file: string,
  text: string,
  options: AtomicReplaceOptions = {}
): Promise<void> {
  return replaceAsync(file, text, options);
}

const pretty = (value: unknown) => JSON.stringify(value, null, 2);

/** `replaceFileAtomic` of a document, indented for a human reader. */
export function replaceJsonFileAtomic(file: string, value: unknown): void {
  replace(file, pretty(value), {});
}

export function replaceJsonFileAtomicAsync(
  file: string,
  value: unknown
): Promise<void> {
  return replaceAsync(file, pretty(value), {});
}

interface InterlockedWriteOptions {
  /**
   * Keep the document this write replaces as `<file>.last-good`, the copy
   * recovery restores. The document was read and accepted a moment earlier,
   * which is what makes it good. Not for a file holding credentials: a
   * removed credential must not live on in a second file.
   */
  keepLastGood?: boolean;
}

/** Every writer checks disk, including writers whose in-memory cache predates damage. */
export function writeJsonFileAtomic(
  file: string,
  value: unknown,
  valid?: JsonValidator,
  options: InterlockedWriteOptions = {}
): void {
  readJsonDocument(file, valid);
  replace(file, pretty(value), options);
}

/**
 * Read, change and replace a document under one read. The update sees
 * exactly the document this call read from disk, or `null` when there is
 * none; a store that is unreadable, quarantined or unsupported throws before
 * the update runs, so nothing computed from a stand-in can ever be written.
 */
export function updateJsonFileAtomic(
  file: string,
  update: (current: unknown | null) => unknown,
  valid?: JsonValidator,
  options: InterlockedWriteOptions = {}
): void {
  const next = update(readJsonDocument(file, valid));
  replace(file, pretty(next), options);
}

/** Workspace checkpoints retain asynchronous I/O and invocation-order serialization. */
export async function readJsonDocumentAsync(
  file: string,
  beforeSettle?: () => void,
  valid: JsonValidator = jsonObject
): Promise<unknown | null> {
  try {
    await fs.promises.stat(markerFor(file));
    throw new JsonStoreRecoveryError(file);
  } catch (error) {
    if (!missing(error)) throw error;
  }
  let text: string;
  try {
    text = await fs.promises.readFile(file, 'utf8');
  } catch (error) {
    if (missing(error)) {
      if (fs.existsSync(markerFor(file)))
        throw new JsonStoreRecoveryError(file);
      return null;
    }
    throw error;
  }
  // A stale read must not quarantine a newer file under the same name.
  beforeSettle?.();
  return documentOf(file, settle(file, text, valid));
}

export async function writeJsonFileAtomicAsync(
  file: string,
  value: unknown,
  options: InterlockedWriteOptions &
    Pick<AtomicReplaceOptions, 'beforeRename'> & { valid?: JsonValidator } = {}
): Promise<void> {
  await readJsonDocumentAsync(file, options.beforeRename, options.valid);
  if (options.valid && options.valid(value) !== true)
    throw new Error('Invalid document for this store.');
  await replaceAsync(file, pretty(value), {
    keepLastGood: options.keepLastGood,
    beforeRename: () => {
      if (fs.existsSync(markerFor(file)))
        throw new JsonStoreRecoveryError(file);
      options.beforeRename?.();
    },
  });
}

function recoveryEvidence(file: string): string {
  const marker = markerFor(file);
  try {
    const value = JSON.parse(fs.readFileSync(marker, 'utf8')) as {
      recoveryFile?: unknown;
    };
    if (
      typeof value.recoveryFile === 'string' &&
      path.basename(value.recoveryFile) === value.recoveryFile
    ) {
      const evidence = path.join(path.dirname(file), value.recoveryFile);
      if (fs.existsSync(evidence)) return evidence;
      if (fs.existsSync(file)) return file;
    }
  } catch {
    /* A damaged marker still blocks writes and can itself be revealed. */
  }
  return marker;
}

type RestoreSource = 'repaired' | 'last-good';

type Candidate =
  | { status: 'ok'; text: string; value: unknown }
  | { status: 'absent' | 'damaged' | 'unreadable' | 'unsupported' };

/** Inspection is read-only. Only absence or known damage permits fallback. */
function inspectCandidate(candidate: string, valid: JsonValidator): Candidate {
  let text: string;
  try {
    text = fs.readFileSync(candidate, 'utf8');
  } catch (error) {
    return { status: missing(error) ? 'absent' : 'unreadable' };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { status: 'damaged' };
  }
  const validity = valid(value);
  return validity === true
    ? { status: 'ok', text, value }
    : { status: validity === 'unsupported' ? 'unsupported' : 'damaged' };
}

function restoreCandidate(
  file: string,
  valid: JsonValidator
): { source: RestoreSource; text: string; value: unknown } | null {
  const active = inspectCandidate(file, valid);
  if (active.status === 'ok') return { source: 'repaired', ...active };
  if (active.status !== 'absent' && active.status !== 'damaged') return null;
  const saved = inspectCandidate(lastGoodFor(file), valid);
  return saved.status === 'ok' ? { source: 'last-good', ...saved } : null;
}

interface JsonStoreRecoveryState {
  /** Writes are blocked until the operator chooses. */
  required: boolean;
  /** A saved copy exists that "restore" would bring back. */
  canRestore: boolean;
  /** The set-aside bytes (or what stands in for them), for revealing. */
  preservedFile?: string;
}

/** A read with no side effects: asking never quarantines anything. */
export function jsonStoreRecoveryState(
  file: string,
  valid: JsonValidator = jsonObject
): JsonStoreRecoveryState {
  if (!fs.existsSync(markerFor(file)))
    return { required: false, canRestore: false };
  return {
    required: true,
    canRestore: restoreCandidate(file, valid) !== null,
    preservedFile: recoveryEvidence(file),
  };
}

function setAside(file: string, suffix: string): void {
  const saved = `${file}.${suffix}-${Date.now()}-${randomUUID()}`;
  try {
    fs.renameSync(file, saved);
    fs.chmodSync(saved, 0o600);
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

/**
 * A copy of a readable document, kept beside it before a write replaces
 * something in it that this build could not fully read. Throws when the copy
 * cannot be made, so the write it guards does not happen.
 */
export function keepSupersededCopy(file: string): string {
  const copy = `${file}.superseded-${Date.now()}-${randomUUID()}`;
  fs.copyFileSync(file, copy, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(copy, 0o600);
  return copy;
}

export type JsonStoreRecoveryAction = 'restore' | 'fresh';

/**
 * Explicit operator recovery only, and the only way a quarantine ends. No
 * preserved bytes are ever removed: `restore` copies the saved document back
 * and keeps the damaged set-aside; `fresh` moves every remaining copy aside
 * under `.before-reset-*` so an empty store is what the next read finds.
 */
export function recoverJsonFile(
  file: string,
  action: JsonStoreRecoveryAction,
  valid: JsonValidator = jsonObject,
  /** Mutate the candidate before the marker lifts. Return true to rewrite. */
  prepareRestore?: (value: unknown) => boolean
): void {
  const marker = markerFor(file);
  if (!fs.existsSync(marker))
    throw new Error('This store does not require recovery.');
  let source: RestoreSource | undefined;
  if (action === 'restore') {
    const candidate = restoreCandidate(file, valid);
    if (!candidate) throw new JsonStoreRecoveryError(file);
    source = candidate.source;
    // The marker outlives this write: a crash in between leaves the store
    // blocked with a valid document in place, and restore can run again.
    const changed = prepareRestore?.(candidate.value);
    if (source === 'last-good') {
      // A crash between marker creation and quarantine, or a repair that
      // still fails validation, leaves bytes at the active path.
      setAside(file, 'corrupt');
      replace(file, changed ? pretty(candidate.value) : candidate.text, {});
    } else if (changed) {
      keepSupersededCopy(file);
      replace(file, pretty(candidate.value), {});
    }
  } else if (action === 'fresh') {
    // A repair attempted since quarantine and the last saved generation are
    // the operator's copies too. Later saves would replace both, so they
    // move aside before the store is allowed to look absent.
    const active = inspectCandidate(file, valid);
    if (active.status === 'unreadable' || active.status === 'unsupported')
      throw new JsonStoreRecoveryError(file);
    setAside(file, 'before-reset');
    setAside(lastGoodFor(file), 'before-reset');
  } else {
    throw new Error('Invalid store recovery action.');
  }
  fs.unlinkSync(marker);
  syncDirectory(file);
  recordDiagnostic('store.recovered', {
    store: path.basename(file),
    action,
    ...(source ? { source } : {}),
  });
}
