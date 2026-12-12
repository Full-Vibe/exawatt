import { promises, type Dirent } from 'fs';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resolveProjectDirectory,
  scanProjectDirectory,
} from './project-library';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true })));
});

describe('Project directory discovery', () => {
  it('returns immediate children and suggests directories with project markers', async () => {
    const root = await mkdtemp(join(tmpdir(), 'exawatt-projects-'));
    roots.push(root);
    await mkdir(join(root, 'marked'));
    await mkdir(join(root, 'plain'));
    await mkdir(join(root, '.hidden'));
    await writeFile(join(root, 'marked', 'package.json'), '{}');

    expect(await scanProjectDirectory(root)).toEqual([
      {
        projectDir: join(root, 'marked'),
        projectName: 'marked',
        suggested: true,
      },
      {
        projectDir: join(root, 'plain'),
        projectName: 'plain',
        suggested: false,
      },
    ]);
  });

  it('keeps an unreadable child distinct from a readable unmarked folder', async () => {
    const root = await mkdtemp(join(tmpdir(), 'exawatt-projects-'));
    roots.push(root);
    await mkdir(join(root, 'blocked'));
    await mkdir(join(root, 'plain'));
    const entries = await promises.readdir(root, { withFileTypes: true });
    const listing: {
      readdir(
        directory: string,
        options: { withFileTypes: true }
      ): Promise<Dirent[]>;
    } = promises;
    const read = vi
      .spyOn(listing, 'readdir')
      .mockResolvedValueOnce(entries)
      .mockRejectedValueOnce(Object.assign(new Error(), { code: 'EACCES' }));
    try {
      const [blocked, plain] = await scanProjectDirectory(root);
      expect(blocked).toMatchObject({ suggested: false, unreadable: true });
      expect(plain.unreadable).toBeUndefined();
    } finally {
      read.mockRestore();
    }
  });

  it('does not report an inaccessible directory as missing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'exawatt-projects-'));
    roots.push(root);
    const loop = join(root, 'loop');
    await symlink(loop, loop);
    await expect(resolveProjectDirectory(loop)).rejects.toMatchObject({
      code: 'ELOOP',
    });
  });

  it('rejects missing and relative directories before discovery', async () => {
    await expect(resolveProjectDirectory('relative')).rejects.toThrow(
      'valid absolute directory'
    );
    await expect(
      resolveProjectDirectory('/definitely/missing/exawatt')
    ).rejects.toThrow('Directory does not exist');
  });
});
