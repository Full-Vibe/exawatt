import * as fs from 'fs';
import * as path from 'path';
import { resolveProject } from '../pty/project-resolve';
import type { ProjectImportCandidate } from '@exawatt/core/desktop-bridge';

const PROJECT_MARKERS = [
  '.git',
  'package.json',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
  'Gemfile',
  'pom.xml',
  'build.gradle',
  'Makefile',
];

async function validateDirectory(raw: string): Promise<string> {
  if (
    typeof raw !== 'string' ||
    !raw ||
    raw.includes('\0') ||
    raw.length > 4096 ||
    !path.isAbsolute(raw)
  ) {
    throw new Error('Choose a valid absolute directory');
  }
  const resolved = path.resolve(raw);
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR')
      throw new Error(`Directory does not exist: ${raw}`);
    throw Object.assign(
      new Error(
        'Could not check the selected directory. Check access and try again.'
      ),
      { code }
    );
  }
  if (!stat.isDirectory()) throw new Error('Choose a directory.');
  return resolved;
}

export async function resolveProjectDirectory(raw: string) {
  const directory = await validateDirectory(raw);
  return resolveProject(directory);
}

export async function scanProjectDirectory(
  raw: string
): Promise<ProjectImportCandidate[]> {
  const root = await validateDirectory(raw);
  const children = (await fs.promises.readdir(root, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .slice(0, 200)
    .sort((a, b) => a.name.localeCompare(b.name));
  const candidates: ProjectImportCandidate[] = [];
  for (let index = 0; index < children.length; index += 8) {
    const batch = children.slice(index, index + 8);
    const discovered = await Promise.all(
      batch.map(async (entry): Promise<ProjectImportCandidate> => {
        const child = path.join(root, entry.name);
        let childNames: Set<string>;
        try {
          childNames = new Set(await fs.promises.readdir(child));
        } catch {
          return {
            projectDir: child,
            projectName: entry.name,
            suggested: false,
            unreadable: true,
          };
        }
        const project = await resolveProject(child);
        return {
          projectDir: project.projectDir,
          projectName: project.projectName,
          suggested:
            project.projectDir !== child ||
            PROJECT_MARKERS.some(marker => childNames.has(marker)),
        };
      })
    );
    candidates.push(...discovered);
  }
  const deduped = new Map<string, ProjectImportCandidate>();
  for (const candidate of candidates) {
    const previous = deduped.get(candidate.projectDir);
    if (!previous || previous.unreadable || candidate.suggested) {
      deduped.set(candidate.projectDir, candidate);
    }
  }
  return [...deduped.values()];
}
