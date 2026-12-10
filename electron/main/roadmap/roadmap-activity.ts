import * as path from 'path';
import type { RoadmapProjectChange } from '@exawatt/core/desktop-bridge';
import { commandOutput } from '../unattended-command';

export async function readRoadmapActivity(
  projectDir: string
): Promise<RoadmapProjectChange[]> {
  if (!path.isAbsolute(projectDir) || projectDir.includes('\0')) {
    throw new Error('Invalid Project directory');
  }
  try {
    const stdout = await commandOutput(
      'git',
      ['-C', projectDir, 'log', '-30', '--pretty=%H%x00%ct%x00%s'],
      { label: 'git.log', timeoutMs: 5000, maxBuffer: 512 * 1024 }
    );
    return stdout
      .split('\n')
      .filter(Boolean)
      .flatMap(line => {
        const [hash, seconds, ...subject] = line.split('\0');
        const committedAt = Number(seconds) * 1000;
        return hash && Number.isFinite(committedAt) && subject.length > 0
          ? [{ hash, committedAt, subject: subject.join('\0') }]
          : [];
      });
  } catch {
    return [];
  }
}
