import * as fs from 'node:fs';
import * as path from 'node:path';
import { isAtomicTemporaryName, storeErrorCode } from './atomic-json-file';
import type { DiagnosticRecorder } from './diagnostics-log';
import {
  SQLITE_SNAPSHOT_PREFIX,
  sqliteSnapshotOwner,
} from './pty/sqlite-snapshot';

/**
 * The launch sweep (BUG-359): the one owner of what this app leaves behind
 * in its own directories when a run ends without its cleanup.
 *
 * - **Orphaned temporaries.** A SIGKILL between "write the sibling" and
 *   "rename it over the file" leaves the sibling. Only names this app's
 *   writers produce are touched, and only once they are older than any write
 *   could still be running.
 * - **SQLite read copies** (`sqlite-snapshot.ts`), removed at exit by a hook
 *   that never runs on a force quit. A copy is removed when the process that
 *   made it is gone.
 * - **Set-asides.** Each damaged file is kept beside its store
 *   (`.corrupt-*`, `.before-reset-*`, `.superseded-*`). The newest few per
 *   store and kind are kept
 *   forever; the newest one is the operator's only copy of that damage and
 *   is never removed, and nothing is removed from a store still waiting on
 *   recovery.
 *
 * Nothing here ever touches a store's own file.
 */

/** No write takes an hour; a temporary this old has no writer. */
export const ORPHAN_TEMPORARY_AGE_MS = 60 * 60_000;
/** A read copy with no recorded owner is from an older build's run. */
export const UNOWNED_SQLITE_COPY_AGE_MS = 24 * 60 * 60_000;
/** Set-asides kept per store and kind, newest first. */
export const SET_ASIDES_KEPT = 3;

/** Every temporary name a writer in this app has produced, old shapes included. */
const LEGACY_TEMPORARY = [/\.tmp-\d+(?:-\d+)?$/, /\.\d+\.tmp$/];

function isTemporaryName(name: string): boolean {
  return (
    isAtomicTemporaryName(name) ||
    LEGACY_TEMPORARY.some(pattern => pattern.test(name))
  );
}

const SET_ASIDE =
  /^(.+)\.(corrupt|before-reset|superseded)-(\d+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface SweepOptions {
  /** Directories this app owns outright. Never searched recursively. */
  directories: readonly string[];
  /** Where `sqlite-snapshot.ts` keeps its read copies. */
  temporaryDirectory: string;
  record: DiagnosticRecorder;
  now?: () => number;
  processAlive?: (pid: number) => boolean;
}

interface SweepResult {
  temporaries: number;
  setAsides: number;
  sqliteCopies: number;
  failed: number;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM is a live process this user may not signal.
    return storeErrorCode(error) === 'EPERM';
  }
}

async function names(directory: string): Promise<string[] | null> {
  try {
    return await fs.promises.readdir(directory);
  } catch (error) {
    return storeErrorCode(error) === 'ENOENT' ? [] : null;
  }
}

export async function sweepStoreLeftovers({
  directories,
  temporaryDirectory,
  record,
  now = Date.now,
  processAlive = alive,
}: SweepOptions): Promise<SweepResult> {
  const result: SweepResult = {
    temporaries: 0,
    setAsides: 0,
    sqliteCopies: 0,
    failed: 0,
  };
  const remove = async (
    target: string,
    kind: Exclude<keyof SweepResult, 'failed'>
  ) => {
    try {
      const entry = await fs.promises.lstat(target);
      if (kind === 'sqliteCopies') {
        if (!entry.isDirectory()) return;
        await fs.promises.rm(target, { recursive: true, force: true });
      } else {
        if (!entry.isFile()) return;
        await fs.promises.unlink(target);
      }
      result[kind] += 1;
    } catch {
      result.failed += 1;
    }
  };
  const olderThan = async (target: string, ageMs: number) => {
    try {
      return now() - (await fs.promises.stat(target)).mtimeMs > ageMs;
    } catch (error) {
      if (storeErrorCode(error) !== 'ENOENT') result.failed += 1;
      return false;
    }
  };

  for (const directory of directories) {
    const entries = await names(directory);
    if (entries === null) {
      result.failed += 1;
      continue;
    }
    const setAsides = new Map<string, { name: string; at: number }[]>();
    for (const name of entries) {
      const target = path.join(directory, name);
      if (isTemporaryName(name)) {
        if (await olderThan(target, ORPHAN_TEMPORARY_AGE_MS))
          await remove(target, 'temporaries');
        continue;
      }
      const setAside = SET_ASIDE.exec(name);
      if (!setAside) continue;
      const group = `${setAside[1]}\0${setAside[2]}`;
      const list = setAsides.get(group) ?? [];
      list.push({ name, at: Number(setAside[3]) });
      setAsides.set(group, list);
    }
    for (const [group, list] of setAsides) {
      const store = path.join(directory, group.split('\0')[0]);
      // A store waiting on recovery keeps everything: the operator has not
      // chosen yet, and every copy is still a candidate.
      if (fs.existsSync(`${store}.recovery-required`)) continue;
      const newestFirst = list.sort((left, right) => right.at - left.at);
      for (const entry of newestFirst.slice(SET_ASIDES_KEPT)) {
        await remove(path.join(directory, entry.name), 'setAsides');
      }
    }
  }

  const copies = await names(temporaryDirectory);
  if (copies === null) result.failed += 1;
  for (const name of copies ?? []) {
    if (
      !name.startsWith(SQLITE_SNAPSHOT_PREFIX) ||
      !/^(?:[1-9]\d*-)?[A-Za-z0-9]{6}$/.test(
        name.slice(SQLITE_SNAPSHOT_PREFIX.length)
      )
    )
      continue;
    const target = path.join(temporaryDirectory, name);
    const owner = sqliteSnapshotOwner(name);
    const abandoned =
      owner === null
        ? await olderThan(target, UNOWNED_SQLITE_COPY_AGE_MS)
        : owner !== process.pid && !processAlive(owner);
    if (abandoned) await remove(target, 'sqliteCopies');
  }

  if (
    result.temporaries +
      result.setAsides +
      result.sqliteCopies +
      result.failed >
    0
  ) {
    record('store.sweep', { ...result });
  }
  return result;
}
