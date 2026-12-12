import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ROADMAP_DISCOVERY_ORDER,
  discoverRoadmapPath,
  readRoadmap,
} from './roadmap-reader';

/** `chmod 000` does not stop root, so those cases cannot be set up as root. */
const asRoot = process.getuid?.() === 0;

describe('roadmap discovery and read', () => {
  let project: string;
  const locked: string[] = [];

  const write = (relative: string, text = '# Roadmap\n') => {
    const file = path.join(project, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const lock = (relative: string) => {
    const target = path.join(project, relative);
    fs.chmodSync(target, 0o000);
    locked.push(target);
  };

  beforeEach(() => {
    project = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'exa-roadmap-read-'))
    );
  });

  afterEach(() => {
    for (const target of locked.splice(0)) fs.chmodSync(target, 0o700);
    fs.rmSync(project, { recursive: true, force: true });
  });

  it('answers none only when no candidate is there', async () => {
    expect(await readRoadmap(project)).toEqual({
      status: 'none',
      checked: [...ROADMAP_DISCOVERY_ORDER],
    });
    expect(await discoverRoadmapPath(project)).toEqual({ status: 'none' });
  });

  it('reads the first candidate that is a file', async () => {
    const file = write('docs/engineering/roadmap.md', '# Plan\n');
    write('docs/ROADMAP.md', '# Later candidate\n');

    expect(await readRoadmap(project)).toMatchObject({
      status: 'ok',
      file: 'docs/engineering/roadmap.md',
      text: '# Plan\n',
    });
    expect(await discoverRoadmapPath(project)).toMatchObject({
      status: 'found',
      path: file,
    });
  });

  it.skipIf(asRoot)(
    'reports a candidate it cannot look at as a failed read, never as no roadmap (BUG-364)',
    async () => {
      const file = write('docs/engineering/roadmap.md');
      lock('docs');

      const read = await readRoadmap(project);
      expect(read.status).toBe('error');
      expect(read).toMatchObject({
        error: expect.stringContaining('docs/engineering/roadmap.md'),
      });
      expect(await discoverRoadmapPath(project)).toEqual({
        status: 'unreadable',
        path: file,
        candidate: 'docs/engineering/roadmap.md',
        code: 'EACCES',
      });
    }
  );
});
