import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StorageHealth } from '@exawatt/core/desktop-bridge';
import {
  readJsonDocument,
  readJsonFile,
  writeJsonFileAtomic,
} from './atomic-json-file';
import { createStorageHealth, type RecoverableStore } from './storage-health';
import type { WorkspaceSaveFailure } from './workspace-store';

let dir: string;
let settings: string;
let ledger: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exawatt-storage-health-'));
  settings = path.join(dir, 'settings.json');
  ledger = path.join(dir, 'closed-sessions.json');
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function owner(extra: Partial<RecoverableStore> = {}) {
  let failure: WorkspaceSaveFailure | null = null;
  const changes: StorageHealth[] = [];
  const reveal = vi.fn();
  const record = vi.fn();
  const health = createStorageHealth({
    stores: [
      { id: 'settings', file: () => settings, ...extra },
      { id: 'closed-sessions', file: () => ledger },
    ],
    saveFailure: () => failure,
    reveal,
    record,
    onChange: next => changes.push(next),
  });
  return {
    health,
    changes,
    reveal,
    record,
    fail(next: WorkspaceSaveFailure | null) {
      failure = next;
    },
  };
}

/** Two saved generations, then damage that a read has set aside. */
function damage(file: string): string {
  writeJsonFileAtomic(file, { generation: 1 }, undefined, {
    keepLastGood: true,
  });
  writeJsonFileAtomic(file, { generation: 2 }, undefined, {
    keepLastGood: true,
  });
  fs.writeFileSync(file, '{torn');
  const read = readJsonFile(file);
  if (read.status !== 'corrupt') throw new Error('expected corruption');
  return read.recoveryFile;
}

describe('storage health', () => {
  it('reports nothing for healthy and for never-written stores', () => {
    writeJsonFileAtomic(settings, { terminal: {} });
    const { health } = owner();
    expect(health.snapshot()).toEqual({ recovery: [], saveFailure: null });
  });

  it('lists every store waiting on a choice, with whether a copy can be restored', () => {
    const preserved = damage(settings);
    fs.writeFileSync(ledger, '[]');
    const ledgerPreserved = readJsonFile(ledger);
    if (ledgerPreserved.status !== 'corrupt') throw new Error('expected');
    const { health } = owner();
    expect(health.snapshot().recovery).toEqual([
      {
        store: 'settings',
        canRestore: true,
        file: settings,
        preservedFile: preserved,
      },
      {
        store: 'closed-sessions',
        canRestore: false,
        file: ledger,
        preservedFile: ledgerPreserved.recoveryFile,
      },
    ]);
  });

  it('restores the saved copy, keeps the damaged file, and announces the change once', async () => {
    const preserved = damage(settings);
    const recovered = vi.fn();
    const { health, changes } = owner({ recovered });
    health.refresh();
    health.refresh();
    expect(changes).toHaveLength(1);
    const after = await health.recover('settings', 'restore');
    expect(after).toEqual({ recovery: [], saveFailure: null });
    expect(readJsonDocument(settings)).toEqual({ generation: 1 });
    expect(fs.readFileSync(preserved, 'utf8')).toBe('{torn');
    expect(recovered).toHaveBeenCalledOnce();
    expect(changes).toEqual([expect.anything(), after]);
  });

  it('starts fresh without removing a byte', async () => {
    const preserved = damage(settings);
    const { health } = owner();
    await health.recover('settings', 'fresh');
    expect(readJsonFile(settings)).toEqual({ status: 'absent' });
    expect(fs.readFileSync(preserved, 'utf8')).toBe('{torn');
    const kept = fs
      .readdirSync(dir)
      .filter(name => name.includes('.before-reset-'));
    expect(kept).toHaveLength(1);
    expect(
      JSON.parse(fs.readFileSync(path.join(dir, kept[0]), 'utf8'))
    ).toEqual({ generation: 1 });
  });

  it('records a refused recovery, changes nothing, and still reports the store', async () => {
    fs.writeFileSync(ledger, '{torn');
    readJsonFile(ledger);
    const { health, record } = owner();
    await expect(health.recover('closed-sessions', 'restore')).rejects.toThrow(
      /needs recovery/
    );
    expect(record).toHaveBeenCalledWith('store.recovery-failed', {
      store: 'closed-sessions.json',
      action: 'restore',
    });
    expect(health.snapshot().recovery.map(state => state.store)).toEqual([
      'closed-sessions',
    ]);
  });

  it('refuses a store or an action the contract does not name', async () => {
    damage(settings);
    const { health, reveal } = owner();
    await expect(health.recover('workspace', 'restore')).rejects.toThrow();
    await expect(health.recover('../settings', 'fresh')).rejects.toThrow();
    await expect(health.recover('settings', 'delete')).rejects.toThrow();
    await expect(health.recover('settings', undefined)).rejects.toThrow();
    expect(() => health.reveal({ path: '/etc/passwd' })).toThrow();
    expect(reveal).not.toHaveBeenCalled();
    expect(health.snapshot().recovery).toHaveLength(1);
  });

  it('runs a store\'s own recovery in place of the default', async () => {
    damage(settings);
    const recover = vi.fn();
    const { health } = owner({ recover });
    await health.recover('settings', 'fresh');
    expect(recover).toHaveBeenCalledWith('fresh');
    // The store's own recovery did nothing, so the store is still waiting.
    expect(health.snapshot().recovery).toHaveLength(1);
  });

  it('reveals the set-aside file, or the store itself when nothing is set aside', () => {
    const preserved = damage(settings);
    const { health, reveal } = owner();
    health.reveal('settings');
    health.reveal('closed-sessions');
    expect(reveal.mock.calls).toEqual([[preserved], [ledger]]);
  });

  it('carries the workspace save failure for as long as it lasts', () => {
    const { health, changes, fail } = owner();
    health.refresh();
    fail({ since: 10, attempts: 1 });
    health.refresh();
    fail(null);
    health.refresh();
    expect(changes.map(change => change.saveFailure)).toEqual([
      null,
      { since: 10, attempts: 1 },
      null,
    ]);
  });
});
