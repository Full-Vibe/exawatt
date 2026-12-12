import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  configureJsonStoreDiagnostics,
  isAtomicTemporaryName,
  jsonStoreRecoveryState,
  onJsonStoreQuarantine,
  readJsonDocument,
  readJsonFile,
  recoverJsonFile,
  replaceFileAtomic,
  replaceFileAtomicAsync,
  updateJsonFileAtomic,
  writeJsonFileAtomic,
  writeJsonFileAtomicAsync,
  type JsonValidator,
} from './atomic-json-file';

// The real module, with the calls that make a write durable observable and
// one link/sync failure injectable. Nothing here answers for the filesystem.
const disk = vi.hoisted(() => ({
  fsync: [] as number[],
  failLink: false,
  failRename: false,
  failRead: '',
}));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const errno = (code: string) =>
    Object.assign(new Error(code), { code }) as NodeJS.ErrnoException;
  const mocked = {
    ...actual,
    readFileSync: (file: fs.PathOrFileDescriptor, ...args: []) => {
      if (disk.failRead === file) throw errno('EIO');
      return actual.readFileSync(file, ...args);
    },
    fsyncSync: (handle: number) => {
      disk.fsync.push(handle);
      return actual.fsyncSync(handle);
    },
    linkSync: (from: fs.PathLike, to: fs.PathLike) => {
      if (disk.failLink) throw errno('EPERM');
      return actual.linkSync(from, to);
    },
    renameSync: (from: fs.PathLike, to: fs.PathLike) => {
      if (disk.failRename && !String(to).includes('.last-good'))
        throw errno('EIO');
      return actual.renameSync(from, to);
    },
  };
  return { ...mocked, default: mocked };
});

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exawatt-json-integrity-'));
  file = path.join(dir, 'store.json');
});
afterEach(() => {
  disk.fsync.length = 0;
  disk.failRead = '';
  disk.failLink = false;
  disk.failRename = false;
  onJsonStoreQuarantine(() => {});
  configureJsonStoreDiagnostics(() => {});
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('durable JSON integrity boundary', () => {
  it('distinguishes first use from saved state', () => {
    expect(readJsonFile(file)).toEqual({ status: 'absent' });
    writeJsonFileAtomic(file, { retained: true });
    expect(readJsonFile(file)).toEqual({
      status: 'ok',
      value: { retained: true },
    });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it.each(['{bad secret-token', 'null', '[]'])(
    'preserves invalid bytes and blocks subsequent writes: %s',
    async bytes => {
      const record = vi.fn();
      configureJsonStoreDiagnostics(record);
      fs.writeFileSync(file, bytes);
      const result = readJsonFile(file);
      expect(result.status).toBe('corrupt');
      if (result.status !== 'corrupt') throw new Error('expected corruption');
      expect(fs.readFileSync(result.recoveryFile, 'utf8')).toBe(bytes);
      expect(fs.statSync(result.recoveryFile).mode & 0o777).toBe(0o600);
      expect(JSON.stringify(record.mock.calls)).not.toContain(bytes);
      expect(record).toHaveBeenCalledOnce();
      expect(() => writeJsonFileAtomic(file, {})).toThrow(/needs recovery/);
      await expect(writeJsonFileAtomicAsync(file, {})).rejects.toThrow(
        /needs recovery/
      );
      expect(readJsonFile(file).status).toBe('corrupt');
      expect(fs.existsSync(file)).toBe(false);
      // A document put back by hand is not trusted until recovery is chosen.
      fs.writeFileSync(file, '{"recovered":true}');
      expect(() => writeJsonFileAtomic(file, {})).toThrow(/needs recovery/);
      recoverJsonFile(file, 'restore');
      expect(readJsonFile(file)).toEqual({
        status: 'ok',
        value: { recovered: true },
      });
    }
  );

  it('a write without an earlier read cannot erase existing damage', () => {
    fs.writeFileSync(file, '{broken');
    expect(() => writeJsonFileAtomic(file, {})).toThrow(/needs recovery/);
    expect(
      fs.readdirSync(dir).filter(name => name.includes('.corrupt-'))
    ).toHaveLength(1);
  });

  it('does not call unreadable storage missing or corrupt', () => {
    fs.mkdirSync(file);
    expect(() => readJsonFile(file)).toThrow();
    expect(fs.existsSync(`${file}.recovery-required`)).toBe(false);
  });
});

const leftovers = () =>
  fs.readdirSync(dir).filter(name => isAtomicTemporaryName(name));
const named = (part: string) =>
  fs.readdirSync(dir).filter(name => name.includes(part));

describe('the one atomic writer', () => {
  it('syncs the new bytes and the directory entry before returning', () => {
    // The suite runs with the device flush off; this is the test that it
    // happens, so it runs as the app does.
    vi.stubEnv('EXAWATT_STORE_SYNC', '');
    replaceFileAtomic(file, 'first');
    vi.unstubAllEnvs();
    // The file's own handle, then the directory's: a rename is durable only
    // once its directory entry is.
    expect(disk.fsync).toHaveLength(process.platform === 'win32' ? 1 : 2);
    expect(fs.readFileSync(file, 'utf8')).toBe('first');
    expect(leftovers()).toEqual([]);
  });

  it('leaves the old bytes and no temporary when the replace fails', async () => {
    replaceFileAtomic(file, 'kept');
    disk.failRename = true;
    expect(() => replaceFileAtomic(file, 'lost')).toThrow();
    disk.failRename = false;
    expect(fs.readFileSync(file, 'utf8')).toBe('kept');
    expect(leftovers()).toEqual([]);
    await expect(
      replaceFileAtomicAsync(file, 'lost', {
        beforeRename: () => {
          throw new Error('abandoned');
        },
      })
    ).rejects.toThrow('abandoned');
    expect(fs.readFileSync(file, 'utf8')).toBe('kept');
    expect(leftovers()).toEqual([]);
  });

  it('creates the directory with the mode its store asks for', async () => {
    const nested = path.join(dir, 'private', 'store.json');
    await replaceFileAtomicAsync(nested, '{}', { directoryMode: 0o700 });
    expect(fs.statSync(path.dirname(nested)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(nested).mode & 0o777).toBe(0o600);
  });

  it('names its temporaries so the sweep can recognise them, and nothing else', () => {
    expect(
      isAtomicTemporaryName(
        '.workspace.json.0b0e7b8e-3c1f-4d2a-9a51-2f6f0c9d7e11.tmp'
      )
    ).toBe(true);
    expect(isAtomicTemporaryName('workspace.json')).toBe(false);
    expect(isAtomicTemporaryName('notes.tmp')).toBe(false);
    expect(isAtomicTemporaryName('.editor.swp.tmp')).toBe(false);
  });
});

describe('one read per update', () => {
  it('hands the update exactly the document it read, and null for none', () => {
    const seen: unknown[] = [];
    updateJsonFileAtomic(file, current => {
      seen.push(current);
      return { step: 1 };
    });
    updateJsonFileAtomic(file, current => {
      seen.push(current);
      return { ...(current as object), next: true };
    });
    expect(seen).toEqual([null, { step: 1 }]);
    expect(readJsonDocument(file)).toEqual({ step: 1, next: true });
  });

  it('never runs the update for a store it could not read', () => {
    fs.writeFileSync(file, '{broken');
    const update = vi.fn(() => ({}));
    expect(() => updateJsonFileAtomic(file, update)).toThrow(/needs recovery/);
    fs.rmSync(`${file}.recovery-required`);
    fs.mkdirSync(file);
    expect(() => updateJsonFileAtomic(file, update)).toThrow();
    expect(update).not.toHaveBeenCalled();
  });
});

describe('a document from a newer build', () => {
  const versioned: JsonValidator = value => {
    const version = (value as { v?: unknown } | null)?.v;
    if (typeof version !== 'number') return false;
    return version > 1 ? 'unsupported' : true;
  };

  it('is left exactly where it is: not quarantined, not written, not read as empty', () => {
    const record = vi.fn();
    configureJsonStoreDiagnostics(record);
    const bytes = '{"v":2,"future":"data"}';
    fs.writeFileSync(file, bytes);
    expect(readJsonFile(file, versioned)).toEqual({ status: 'unsupported' });
    expect(() => readJsonDocument(file, versioned)).toThrow(/newer version/);
    expect(() => writeJsonFileAtomic(file, { v: 1 }, versioned)).toThrow(
      /newer version/
    );
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    expect(fs.readdirSync(dir)).toEqual(['store.json']);
    expect(jsonStoreRecoveryState(file, versioned).required).toBe(false);
    expect(record.mock.calls.map(([event]) => event)).toContain(
      'store.unsupported-version'
    );
    expect(JSON.stringify(record.mock.calls)).not.toContain('future');
  });
});

describe('the last good generation', () => {
  const keep = { keepLastGood: true };

  it('keeps the document each save replaces, and only for stores that ask', () => {
    writeJsonFileAtomic(file, { generation: 1 }, undefined, keep);
    expect(fs.existsSync(`${file}.last-good`)).toBe(false);
    writeJsonFileAtomic(file, { generation: 2 }, undefined, keep);
    expect(JSON.parse(fs.readFileSync(`${file}.last-good`, 'utf8'))).toEqual({
      generation: 1,
    });
    const other = path.join(dir, 'secrets.json');
    writeJsonFileAtomic(other, { generation: 1 });
    writeJsonFileAtomic(other, { generation: 2 });
    expect(fs.existsSync(`${other}.last-good`)).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it('copies when the filesystem has no hard links', async () => {
    disk.failLink = true;
    writeJsonFileAtomic(file, { generation: 1 }, undefined, keep);
    writeJsonFileAtomic(file, { generation: 2 }, undefined, keep);
    expect(JSON.parse(fs.readFileSync(`${file}.last-good`, 'utf8'))).toEqual({
      generation: 1,
    });
    disk.failLink = false;
    await writeJsonFileAtomicAsync(file, { generation: 3 }, keep);
    expect(JSON.parse(fs.readFileSync(`${file}.last-good`, 'utf8'))).toEqual({
      generation: 2,
    });
  });

  it('restores it after damage, and keeps the damaged bytes', () => {
    const record = vi.fn();
    const quarantined = vi.fn();
    configureJsonStoreDiagnostics(record);
    onJsonStoreQuarantine(quarantined);
    writeJsonFileAtomic(file, { generation: 1 }, undefined, keep);
    writeJsonFileAtomic(file, { generation: 2 }, undefined, keep);
    fs.writeFileSync(file, '{torn');
    expect(jsonStoreRecoveryState(file)).toEqual({
      required: false,
      canRestore: false,
    });
    const read = readJsonFile(file);
    if (read.status !== 'corrupt') throw new Error('expected corruption');
    expect(quarantined).toHaveBeenCalledWith(file);
    expect(jsonStoreRecoveryState(file)).toEqual({
      required: true,
      canRestore: true,
      preservedFile: read.recoveryFile,
    });
    recoverJsonFile(file, 'restore');
    expect(readJsonFile(file)).toEqual({
      status: 'ok',
      value: { generation: 1 },
    });
    expect(fs.readFileSync(read.recoveryFile, 'utf8')).toBe('{torn');
    expect(jsonStoreRecoveryState(file).required).toBe(false);
    expect(record).toHaveBeenCalledWith('store.recovered', {
      store: 'store.json',
      action: 'restore',
      source: 'last-good',
    });
    // The store is whole again: the next save goes through.
    writeJsonFileAtomic(file, { generation: 3 }, undefined, keep);
  });

  it('preserves damaged active bytes left by an interrupted quarantine', () => {
    writeJsonFileAtomic(file, { generation: 1 }, undefined, keep);
    writeJsonFileAtomic(file, { generation: 2 }, undefined, keep);
    fs.writeFileSync(file, '{torn');
    disk.failRename = true;
    expect(() => readJsonFile(file)).toThrow('EIO');
    disk.failRename = false;
    recoverJsonFile(file, 'restore');
    expect(readJsonDocument(file)).toEqual({ generation: 1 });
    expect(
      named('.corrupt-').map(name =>
        fs.readFileSync(path.join(dir, name), 'utf8')
      )
    ).toEqual(['{torn']);
  });

  it.each(['unreadable', 'unsupported'])(
    'protects an %s repair even with a valid backup',
    failure => {
      writeJsonFileAtomic(file, { generation: 1 }, undefined, keep);
      writeJsonFileAtomic(file, { generation: 2 }, undefined, keep);
      fs.writeFileSync(file, '{torn');
      readJsonFile(file);
      fs.writeFileSync(file, '{"generation":3}');
      const valid: JsonValidator = value =>
        failure === 'unsupported' &&
        (value as { generation: number }).generation === 3
          ? 'unsupported'
          : true;
      if (failure === 'unreadable') disk.failRead = file;
      expect(jsonStoreRecoveryState(file, valid).canRestore).toBe(false);
      for (const action of ['restore', 'fresh'] as const)
        expect(() => recoverJsonFile(file, action, valid)).toThrow(
          /needs recovery/
        );
      disk.failRead = '';
      expect(fs.readFileSync(file, 'utf8')).toBe('{"generation":3}');
      expect(jsonStoreRecoveryState(file).required).toBe(true);
    }
  );

  it('prefers a document the operator put back by hand', () => {
    writeJsonFileAtomic(file, { generation: 1 }, undefined, keep);
    writeJsonFileAtomic(file, { generation: 2 }, undefined, keep);
    fs.writeFileSync(file, '{torn');
    readJsonFile(file);
    fs.writeFileSync(file, '{"repairedByHand":true}');
    recoverJsonFile(file, 'restore');
    expect(readJsonDocument(file)).toEqual({ repairedByHand: true });
  });

  it("is not offered when it would not pass the store's own validation", () => {
    const strict: JsonValidator = value =>
      (value as { generation?: unknown } | null)?.generation === 2;
    writeJsonFileAtomic(file, { generation: 1 }, undefined, keep);
    writeJsonFileAtomic(file, { generation: 2 }, undefined, keep);
    fs.writeFileSync(file, '{torn');
    readJsonFile(file, strict);
    expect(jsonStoreRecoveryState(file, strict).canRestore).toBe(false);
    expect(() => recoverJsonFile(file, 'restore', strict)).toThrow(
      /needs recovery/
    );
    // Refusing changed nothing: the store is still blocked, every copy kept.
    expect(jsonStoreRecoveryState(file, strict).required).toBe(true);
    expect(fs.existsSync(`${file}.last-good`)).toBe(true);
  });

  it('asking about recovery never quarantines anything', () => {
    fs.writeFileSync(file, '{torn');
    expect(jsonStoreRecoveryState(file).required).toBe(false);
    expect(fs.readdirSync(dir)).toEqual(['store.json']);
  });
});

it('a restore with nothing to restore is refused; a fresh start keeps every copy', () => {
  writeJsonFileAtomic(file, { generation: 1 }, undefined, {
    keepLastGood: true,
  });
  writeJsonFileAtomic(file, { generation: 2 }, undefined, {
    keepLastGood: true,
  });
  fs.rmSync(`${file}.last-good`);
  fs.writeFileSync(file, '{original broken');
  const original = readJsonFile(file);
  if (original.status !== 'corrupt') throw new Error('expected corruption');
  expect(() => recoverJsonFile(file, 'restore')).toThrow(/needs recovery/);
  fs.writeFileSync(file, '{repair still broken');
  expect(() => recoverJsonFile(file, 'restore')).toThrow(/needs recovery/);
  fs.writeFileSync(`${file}.last-good`, '{"generation":1}');
  recoverJsonFile(file, 'fresh');
  expect(readJsonFile(file)).toEqual({ status: 'absent' });
  expect(fs.readFileSync(original.recoveryFile, 'utf8')).toBe(
    '{original broken'
  );
  const kept = named('.before-reset-')
    .map(name => fs.readFileSync(path.join(dir, name), 'utf8'))
    .sort();
  expect(kept).toEqual(['{"generation":1}', '{repair still broken']);
  expect(fs.existsSync(`${file}.last-good`)).toBe(false);
  writeJsonFileAtomic(file, { explicitlyStartedFresh: true });
  expect(() => recoverJsonFile(file, 'fresh')).toThrow(
    /does not require recovery/
  );
});
