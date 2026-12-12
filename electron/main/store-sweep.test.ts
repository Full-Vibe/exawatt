import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SQLITE_SNAPSHOT_PREFIX } from './pty/sqlite-snapshot';
import {
  ORPHAN_TEMPORARY_AGE_MS,
  SET_ASIDES_KEPT,
  UNOWNED_SQLITE_COPY_AGE_MS,
  sweepStoreLeftovers,
} from './store-sweep';

const UUID = (n: number) =>
  `0b0e7b8e-3c1f-4d2a-9a51-${String(n).padStart(12, '0')}`;
const NOW = Date.parse('2026-12-09T12:00:00.000Z');

let root: string;
let data: string;
let temp: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'exawatt-sweep-'));
  data = path.join(root, 'data');
  temp = path.join(root, 'tmp');
  fs.mkdirSync(data);
  fs.mkdirSync(temp);
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** A file last written `ageMs` before the sweep's clock. */
function aged(directory: string, name: string, ageMs: number): string {
  const file = path.join(directory, name);
  fs.writeFileSync(file, name);
  const at = new Date(NOW - ageMs);
  fs.utimesSync(file, at, at);
  return file;
}

function sweep(processAlive: (pid: number) => boolean = () => false) {
  const record = vi.fn();
  return sweepStoreLeftovers({
    directories: [data],
    temporaryDirectory: temp,
    record,
    now: () => NOW,
    processAlive,
  }).then(result => ({ result, record }));
}

const remaining = (directory: string) => fs.readdirSync(directory).sort();

describe('launch sweep', () => {
  it('removes orphaned temporaries of every shape this app has written, once no write could own them', async () => {
    const old = ORPHAN_TEMPORARY_AGE_MS + 1;
    aged(data, `.workspace.json.${UUID(1)}.tmp`, old);
    aged(data, 'history.json.tmp-4242-7', old);
    aged(data, 'records.json.99.tmp', old);
    // A write that may still be running.
    aged(data, `.settings.json.${UUID(2)}.tmp`, 1_000);
    const { result, record } = await sweep();
    expect(remaining(data)).toEqual([`.settings.json.${UUID(2)}.tmp`]);
    expect(result).toEqual({
      temporaries: 3,
      setAsides: 0,
      sqliteCopies: 0,
      failed: 0,
    });
    expect(record).toHaveBeenCalledWith('store.sweep', result);
  });

  it('never touches a store, its saved copy, or a file it does not recognise', async () => {
    const old = ORPHAN_TEMPORARY_AGE_MS * 100;
    for (const name of [
      'workspace.json',
      'workspace.json.last-good',
      'settings.json',
      'notes.tmp',
      'export.tmp-draft',
      '.DS_Store',
    ]) {
      aged(data, name, old);
    }
    const before = remaining(data);
    const { result, record } = await sweep();
    expect(remaining(data)).toEqual(before);
    expect(result.temporaries + result.setAsides).toBe(0);
    // Nothing happened, so nothing is written to the log.
    expect(record).not.toHaveBeenCalled();
  });

  it('keeps the newest set-asides of each store and kind', async () => {
    const corrupt = Array.from({ length: SET_ASIDES_KEPT + 2 }, (_, index) =>
      aged(data, `workspace.json.corrupt-${1000 + index}-${UUID(index)}`, 0)
    );
    const reset = aged(
      data,
      `workspace.json.before-reset-5-${UUID(50)}`,
      ORPHAN_TEMPORARY_AGE_MS * 1000
    );
    const other = aged(data, `settings.json.corrupt-1-${UUID(60)}`, 0);
    const { result } = await sweep();
    expect(result.setAsides).toBe(2);
    // Oldest first out; the newest of every group survives whatever its age.
    expect(corrupt.map(file => fs.existsSync(file))).toEqual([
      false,
      false,
      true,
      true,
      true,
    ]);
    expect(fs.existsSync(reset)).toBe(true);
    expect(fs.existsSync(other)).toBe(true);
  });

  it('removes nothing from a store still waiting on recovery', async () => {
    for (let index = 0; index < SET_ASIDES_KEPT + 4; index += 1) {
      aged(data, `workspace.json.corrupt-${1000 + index}-${UUID(index)}`, 0);
    }
    fs.writeFileSync(path.join(data, 'workspace.json.recovery-required'), '{}');
    const before = remaining(data);
    const { result } = await sweep();
    expect(remaining(data)).toEqual(before);
    expect(result.setAsides).toBe(0);
  });

  it('removes a SQLite read copy only when the process that made it is gone', async () => {
    const dead = `${SQLITE_SNAPSHOT_PREFIX}4242-abc123`;
    const live = `${SQLITE_SNAPSHOT_PREFIX}5151-abc123`;
    const mine = `${SQLITE_SNAPSHOT_PREFIX}${process.pid}-abc123`;
    for (const name of [dead, live, mine]) {
      fs.mkdirSync(path.join(temp, name));
      fs.writeFileSync(path.join(temp, name, 'copy.sqlite'), 'rows');
    }
    const unrelated = SQLITE_SNAPSHOT_PREFIX + 'notes';
    aged(temp, unrelated, UNOWNED_SQLITE_COPY_AGE_MS * 10);
    aged(temp, 'someone-elses-file', UNOWNED_SQLITE_COPY_AGE_MS * 10);
    const { result } = await sweep(pid => pid === 5151);
    expect(remaining(temp)).toEqual(
      [live, mine, unrelated, 'someone-elses-file'].sort()
    );
    expect(result.sqliteCopies).toBe(1);
  });

  it("removes an older build's unowned read copy only once it is a day old", async () => {
    const fresh = path.join(temp, `${SQLITE_SNAPSHOT_PREFIX}AbC123`);
    const stale = path.join(temp, `${SQLITE_SNAPSHOT_PREFIX}XyZ789`);
    for (const [directory, age] of [
      [fresh, 60_000],
      [stale, UNOWNED_SQLITE_COPY_AGE_MS + 1],
    ] as const) {
      fs.mkdirSync(directory);
      const at = new Date(NOW - age);
      fs.utimesSync(directory, at, at);
    }
    await sweep(() => true);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(stale)).toBe(false);
  });

  it('treats a directory that does not exist as empty and one it cannot list as a failure', async () => {
    const record = vi.fn();
    const blocked = path.join(root, 'not-a-directory');
    fs.writeFileSync(blocked, '');
    const result = await sweepStoreLeftovers({
      directories: [path.join(root, 'never-created'), blocked],
      temporaryDirectory: temp,
      record,
      now: () => NOW,
    });
    expect(result.failed).toBe(1);
    expect(record).toHaveBeenCalledWith('store.sweep', result);
  });
});
