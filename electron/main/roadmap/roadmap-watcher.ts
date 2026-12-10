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
 * When no roadmap exists yet, the project root is watched so adopting the
 * convention lights the lens up without a restart.
 *
 * An event about the watched directory ITSELF (deleted, replaced, a child
 * added or removed) is not dropped: the roadmap may have gone with it or
 * moved to another candidate, so discovery runs again and the watch moves
 * if the answer changed (BUG-364). Before, a watch whose directory was
 * deleted stayed on the dead path and never saw the roadmap come back
 * anywhere else.
 */
const DEBOUNCE_MS = 250;
const MAX_WATCHERS = 32;

interface WatchEntry {
  /** Null while the roadmap is still being discovered. */
  watcher: fs.FSWatcher | null;
  timer: NodeJS.Timeout | null;
}

const watchers = new Map<string, WatchEntry>();

const ROOT_BASENAMES = new Set(
  ROADMAP_DISCOVERY_ORDER.map(candidate =>
    path.basename(candidate).toLowerCase()
  )
);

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
  const entry: WatchEntry = { watcher: null, timer: null };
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
  const dir = file ? path.dirname(file) : key;
  const relevant = file
    ? new Set([path.basename(file).toLowerCase()])
    : ROOT_BASENAMES;
  const own = path.basename(dir).toLowerCase();
  let watcher: fs.FSWatcher;
  try {
    watcher = fs.watch(dir, { persistent: false });
  } catch {
    watchers.delete(key);
    return; // directory vanished; focus-refresh remains the fallback
  }
  entry.watcher = watcher;
  /** A roadmap file changed since the timer was armed, not only the
   *  directory around it. */
  let roadmapTouched = false;
  const reanchor = () => {
    unwatchRoadmap(key);
    void watchRoadmap(key);
  };
  watcher.on('change', (_event, filename) => {
    const name = filename?.toString().toLowerCase();
    const aboutRoadmap = !name || relevant.has(name);
    if (!aboutRoadmap && name !== own) return;
    if (aboutRoadmap) roadmapTouched = true;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (roadmapTouched) {
        roadmapTouched = false;
        broadcast(key);
        // the discovered file may have appeared/disappeared — re-anchor
        if (!file || !fs.existsSync(file)) reanchor();
        return;
      }
      // Only the directory itself changed. That says something about the
      // roadmap only if discovery now answers differently.
      void anchorOf(key).then(
        now => {
          if (!current() || now === file) return;
          broadcast(key);
          reanchor();
        },
        () => undefined
      );
    }, DEBOUNCE_MS);
  });
  watcher.on('error', () => {
    if (current()) unwatchRoadmap(key);
  });
}

export function unwatchRoadmap(projectDir: string): void {
  const key = path.resolve(projectDir);
  const entry = watchers.get(key);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  entry.watcher?.close();
  watchers.delete(key);
}

export function disposeRoadmapWatchers(): void {
  for (const key of [...watchers.keys()]) unwatchRoadmap(key);
}
