import * as fs from 'fs';
import * as path from 'path';
import type { RoadmapReadResult } from '@exawatt/core/desktop-bridge';
import { statPath } from '@exawatt/core/server';

/**
 * Roadmap file discovery + read for the roadmap lens (ENG-017).
 *
 * Main stays a dumb, validated file reader: discovery order and byte
 * limits live here; the convention grammar is parsed renderer-side in
 * `@exawatt/core` (decision 0011). Order matches the published spec in
 * `docs/product/reference/roadmap-convention.md`.
 */
export const ROADMAP_DISCOVERY_ORDER = [
  'ROADMAP.md',
  'docs/engineering/roadmap.md',
  'docs/ROADMAP.md',
  'roadmap.md',
] as const;

/**
 * Roadmaps are documents, not databases, and this bound exists so a runaway
 * file can never freeze the renderer's parse. It was 1 MiB; the operator's own
 * roadmap reached 871 KB on 2026-09-16, growing about 470 KB a month, and a
 * limit a real document reaches is a cliff, not a bound. 8 MiB is beyond any
 * honest roadmap for a year and a parse the renderer can still afford.
 * Crossing it is an `error` result that every consumer surfaces as a failed
 * read (unknown, never quiet: BUG-162), so the cliff is visible if it ever
 * arrives.
 */
const MAX_ROADMAP_BYTES = 8 * 1024 * 1024;

function assertValidProjectDir(projectDir: string): void {
  if (
    !projectDir ||
    projectDir.includes('\0') ||
    projectDir.length > 4096 ||
    !path.isAbsolute(projectDir)
  ) {
    throw new Error('Invalid project directory');
  }
}

/**
 * Where a Project's roadmap is. A candidate that exists and cannot be looked
 * at is its own answer (BUG-364): it may be the roadmap, so it is never
 * skipped in favour of a later candidate, and never "this Project has none".
 */
export type RoadmapDiscovery =
  | { status: 'found'; path: string }
  | { status: 'none' }
  | { status: 'unreadable'; path: string; candidate: string; code: string };

/** The first discovery candidate that is a file, or that cannot be read. */
export async function discoverRoadmapPath(
  projectDir: string
): Promise<RoadmapDiscovery> {
  assertValidProjectDir(projectDir);
  const root = path.resolve(projectDir);
  for (const candidate of ROADMAP_DISCOVERY_ORDER) {
    const resolved = path.resolve(root, candidate);
    if (!resolved.startsWith(root + path.sep)) continue;
    const stat = await statPath(resolved);
    if (stat.status === 'missing') continue;
    if (stat.status === 'unreadable') {
      return {
        status: 'unreadable',
        path: resolved,
        candidate,
        code: stat.code,
      };
    }
    if (stat.value.isFile) return { status: 'found', path: resolved };
  }
  return { status: 'none' };
}

export async function readRoadmap(
  projectDir: string
): Promise<RoadmapReadResult> {
  assertValidProjectDir(projectDir);
  const root = path.resolve(projectDir);
  for (const candidate of ROADMAP_DISCOVERY_ORDER) {
    const resolved = path.resolve(root, candidate);
    if (!resolved.startsWith(root + path.sep)) continue;
    const stat = await statPath(resolved);
    if (stat.status === 'missing') continue;
    if (stat.status === 'unreadable') {
      // A failed read, never "no roadmap": the lens must not go quiet over a
      // file that is there.
      return {
        status: 'error',
        error: `${candidate} could not be read (${stat.code})`,
      };
    }
    if (!stat.value.isFile) continue;
    if (stat.value.size > MAX_ROADMAP_BYTES) {
      return {
        status: 'error',
        error: `${candidate} exceeds the ${MAX_ROADMAP_BYTES / (1024 * 1024)} MiB roadmap limit`,
      };
    }
    try {
      const text = await fs.promises.readFile(resolved, 'utf8');
      return {
        status: 'ok',
        file: candidate,
        text,
        mtimeMs: stat.value.mtimeMs,
      };
    } catch (err) {
      return {
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
  return { status: 'none', checked: [...ROADMAP_DISCOVERY_ORDER] };
}
