/**
 * The Node listing over a real temp tree (BUG-364). A folder that cannot be
 * read and a folder that is not there are different answers, and the file
 * cap says when it cut a listing short.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  NodeConsumptionFileSystem,
  listDirectory,
  statPath,
} from '../consumption/node-fs';
import { ClaudeConsumptionAdapter } from '../consumption/adapters';
import { scanConsumption } from '../consumption/scan';

/** `chmod 000` does not stop root, so those cases cannot be set up as root. */
const asRoot = process.getuid?.() === 0;

describe('NodeConsumptionFileSystem.listFiles', () => {
  let root: string;
  const locked: string[] = [];

  const write = (relative: string, content = '{}\n') => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  const lock = (relative: string) => {
    const target = path.join(root, relative);
    fs.chmodSync(target, 0o000);
    locked.push(target);
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'exa-node-fs-'));
  });

  afterEach(() => {
    for (const target of locked.splice(0)) fs.chmodSync(target, 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('lists every transcript under a readable root as complete', async () => {
    const first = write('a/one.jsonl');
    const second = write('a/b/two.jsonl');
    write('a/notes.txt');

    const listing = await new NodeConsumptionFileSystem().listFiles(root);

    expect(listing.coverage).toEqual({ status: 'complete' });
    expect(listing.files.map(file => file.path).sort()).toEqual(
      [first, second].sort()
    );
  });

  it('answers missing for a root that is not there, and only then', async () => {
    const fileSystem = new NodeConsumptionFileSystem();
    expect(await fileSystem.listFiles(path.join(root, 'absent'))).toEqual({
      files: [],
      coverage: { status: 'missing' },
    });
    // An empty root that exists is a complete listing of nothing.
    expect(await fileSystem.listFiles(root)).toEqual({
      files: [],
      coverage: { status: 'complete' },
    });
  });

  it.skipIf(asRoot)(
    'reports a folder it cannot read, and still lists the rest',
    async () => {
      const readable = write('open/one.jsonl');
      write('closed/two.jsonl');
      lock('closed');

      const listing = await new NodeConsumptionFileSystem().listFiles(root);

      expect(listing.files.map(file => file.path)).toEqual([readable]);
      expect(listing.coverage).toEqual({
        status: 'incomplete',
        unreadable: 1,
        truncated: false,
      });
    }
  );

  it.skipIf(asRoot)(
    'never calls a root it cannot read missing or empty',
    async () => {
      write('one.jsonl');
      lock('.');

      const listing = await new NodeConsumptionFileSystem().listFiles(root);

      expect(listing).toEqual({
        files: [],
        coverage: { status: 'incomplete', unreadable: 1, truncated: false },
      });
    }
  );

  it('says when the file cap cut the listing short, and not when it just fit', async () => {
    write('one.jsonl');
    write('two.jsonl');
    write('three.jsonl');

    const cut = await new NodeConsumptionFileSystem({ maxFiles: 2 }).listFiles(
      root
    );
    expect(cut.files).toHaveLength(2);
    expect(cut.coverage).toEqual({
      status: 'incomplete',
      unreadable: 0,
      truncated: true,
    });

    const fits = await new NodeConsumptionFileSystem({
      maxFiles: 3,
    }).listFiles(root);
    expect(fits.files).toHaveLength(3);
    expect(fits.coverage).toEqual({ status: 'complete' });
  });

  it.skipIf(asRoot)(
    'keeps an unreadable source out of the empty sources of a scan',
    async () => {
      write('project/one.jsonl');
      lock('project');

      const scan = await scanConsumption(
        [new ClaudeConsumptionAdapter(root)],
        new NodeConsumptionFileSystem()
      );

      expect(scan.emptySources).toEqual([]);
      expect(scan.incompleteSources).toEqual([
        { source: 'claude-code', unreadable: 1, truncated: false },
      ]);
    }
  );
});

describe('the three-answer path reads', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'exa-path-read-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('separates a path that is not there from one that cannot be read', async () => {
    const file = path.join(root, 'plain.txt');
    fs.writeFileSync(file, 'x');

    expect(await listDirectory(path.join(root, 'absent'))).toEqual({
      status: 'missing',
    });
    expect(await statPath(path.join(root, 'absent'))).toEqual({
      status: 'missing',
    });
    // A path through a file cannot exist: missing, not unreadable.
    expect(await statPath(path.join(file, 'below'))).toEqual({
      status: 'missing',
    });
    expect(await listDirectory(root)).toMatchObject({ status: 'ok' });
    expect(await statPath(file)).toEqual({
      status: 'ok',
      value: expect.objectContaining({ size: 1, isFile: true }),
    });
  });

  it.skipIf(asRoot)('answers unreadable with the error code', async () => {
    const closed = path.join(root, 'closed');
    fs.mkdirSync(closed);
    fs.writeFileSync(path.join(closed, 'inside.txt'), 'x');
    fs.chmodSync(closed, 0o000);
    try {
      expect(await listDirectory(closed)).toEqual({
        status: 'unreadable',
        code: 'EACCES',
      });
      expect(await statPath(path.join(closed, 'inside.txt'))).toEqual({
        status: 'unreadable',
        code: 'EACCES',
      });
    } finally {
      fs.chmodSync(closed, 0o700);
    }
  });
});
