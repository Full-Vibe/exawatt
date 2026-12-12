import * as fs from 'fs';
import * as path from 'path';
import { BrowserWindow } from 'electron';
import { discoverRoadmapPath, ROADMAP_DISCOVERY_ORDER } from './roadmap-reader';
import { broadcastToWindows } from '../window-broadcast';

/**
 * Live roadmap watching (ENG-017 S5). Watches the PARENT DIRECTORY of the
 * discovered roadmap file — editors save via atomic rename and git rewrites
 * files on checkout/commit, both of which kill a file-level watch — and
 * broadcasts a debounced `roadmap:file-changed` so the renderer reparses.
 * With no roadmap, watch existing ancestors of each candidate so a delayed
 * recreation is seen even if several directories must come back first.
 *
 * An event about the watched directory ITSELF (deleted, replaced, a child
 * added or removed) is not dropped: the roadmap may have gone with it or
 * moved to another candidate, so discovery runs again and the watch moves
 * even if the replacement has the same path (BUG-364). Before, a watch
 * whose directory was
 * deleted stayed on the dead path and never saw the roadmap come back
 * anywhere else.
 */
const DEBOUNCE_MS = 250;
const MAX_WATCHERS = 32;

interface WatchEntry {
  handles: fs.FSWatcher[];
  timer: NodeJS.Timeout | null;
}

const watchers = new Map<string, WatchEntry>();

/** Watch only relevant names, at most once per candidate directory. */
function candidateDirectories(
  key: string,
  file: string | null
): Map<string, Set<string>> {
  const directories = new Map<string, Set<string>>();
  const candidates = file
    ? [path.relative(key, file)]
    : ROADMAP_DISCOVERY_ORDER;
  for (const candidate of candidates) {
    let parent = key;
    for (const name of candidate.split('/')) {
      const relevant = directories.get(parent) ?? new Set<string>();
      relevant.add(name.toLowerCase());
      directories.set(parent, relevant);
      parent = path.join(parent, name);
    }
  }
  return directories;
}

function broadcast(projectDir: string): void {
  broadcastToWindows(BrowserWindow.getAllWindows(), 'roadmap:file-changed', {
    projectDir,
  });
}

/**
 * The path a Project's watch hangs on: its roadmap, or a candidate that
 * exists and could not be looked at (it may be the roadmap). Null when the
 * Project has none.
 */
async function anchorOf(key: string): Promise<string | null> {
  const discovery = await discoverRoadmapPath(key);
  return discovery.status === 'none' ? null : discovery.path;
}

export async function watchRoadmap(projectDir: string): Promise<void> {
  const key = path.resolve(projectDir);
  if (watchers.has(key)) return;
  if (watchers.size >= MAX_WATCHERS) return; // focus-refresh still covers it
  // The key is claimed BEFORE discovery awaits. Claimed after, two watches of
  // one Project (or watch, unwatch, watch) each opened an `fs.watch` and the
  // map kept only the last, so the others leaked open for the app's life.
  const entry: WatchEntry = { handles: [], timer: null };
  watchers.set(key, entry);
  const current = () => watchers.get(key) === entry;
  let file: string | null;
  try {
    file = await anchorOf(key);
  } catch {
    if (current()) watchers.delete(key);
    return;
  }
  // Unwatched (and perhaps watched again) while discovering: not ours now.
  if (!current()) return;
  const changed = () => {
    if (!current()) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (!current()) return;
      entry.timer = null;
      broadcast(key);
      // Reopening also follows a replacement inode at the very same path.
      unwatchRoadmap(key);
      void watchRoadmap(key);
    }, DEBOUNCE_MS);
  };
  for (const [dir, relevant] of candidateDirectories(key, file)) {
    try {
      const watcher = fs.watch(dir, { persistent: false });
      entry.handles.push(watcher);
      const own = path.basename(dir).toLowerCase();
      watcher.on('change', (_event, filename) => {
        const name = filename?.toString().toLowerCase();
        if (!name || name === own || relevant.has(name)) changed();
      });
      watcher.on('error', changed);
    } catch {
      // A missing directory is covered by its nearest existing ancestor.
    }
  }
  if (!entry.handles.length) watchers.delete(key);
}

export function unwatchRoadmap(projectDir: string): void {
  const key = path.resolve(projectDir);
  const entry = watchers.get(key);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  for (const handle of entry.handles) handle.close();
  watchers.delete(key);
}

export function disposeRoadmapWatchers(): void {
  for (const key of [...watchers.keys()]) unwatchRoadmap(key);
}
