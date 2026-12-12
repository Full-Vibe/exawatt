import type * as fs from 'fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
}));

/** Every `fs.watch` the module opens: where, whether closed, its handler. */
interface OpenedWatch {
  dir: string;
  closed: boolean;
  change: ((event: string, filename: string | null) => void) | null;
}
const watches = vi.hoisted(() => ({
  opened: [] as OpenedWatch[],
  existing: new Set<string>(),
}));
vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof fs>();
  const watch = (dir: string) => {
    if (watches.existing.size > 0 && !watches.existing.has(dir))
      throw new Error('missing');
    const handle: OpenedWatch = { dir, closed: false, change: null };
    watches.opened.push(handle);
    return {
      on: (event: string, listener: OpenedWatch['change']) => {
        if (event === 'change') handle.change = listener;
      },
      close: () => {
        handle.closed = true;
      },
    };
  };
  return { ...actual, default: { ...actual, watch }, watch };
});

const broadcasts = vi.hoisted(() => ({ sent: [] as unknown[] }));
vi.mock('../window-broadcast', () => ({
  broadcastToWindows: (_windows: unknown, _channel: string, payload: unknown) =>
    broadcasts.sent.push(payload),
}));

type Discovery =
  | { status: 'found'; path: string }
  | { status: 'none' }
  | { status: 'unreadable'; path: string; candidate: string; code: string };

/** Discovery the test releases by hand, so calls can interleave with it. */
const discovery = vi.hoisted(() => ({
  pending: [] as Array<(answer: Discovery) => void>,
}));
vi.mock('./roadmap-reader', () => ({
  ROADMAP_DISCOVERY_ORDER: [
    'ROADMAP.md',
    'docs/engineering/roadmap.md',
    'docs/ROADMAP.md',
  ],
  discoverRoadmapPath: () =>
    new Promise<Discovery>(resolve => discovery.pending.push(resolve)),
}));

const { disposeRoadmapWatchers, unwatchRoadmap, watchRoadmap } =
  await import('./roadmap-watcher');

function recordWatchers() {
  watches.opened.length = 0;
  watches.existing = new Set(['/project']);
  return watches.opened;
}

function releaseDiscovery(answer: Discovery = { status: 'none' }) {
  for (const resolve of discovery.pending.splice(0)) resolve(answer);
}

describe('roadmap watching', () => {
  afterEach(() => {
    disposeRoadmapWatchers();
    discovery.pending.length = 0;
    broadcasts.sent.length = 0;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('leaves exactly one open watcher after watch, unwatch, watch', async () => {
    const opened = recordWatchers();

    const first = watchRoadmap('/project');
    unwatchRoadmap('/project');
    const second = watchRoadmap('/project');
    releaseDiscovery();
    await Promise.all([first, second]);

    expect(opened.filter(handle => !handle.closed)).toHaveLength(1);
    disposeRoadmapWatchers();
    expect(opened.filter(handle => !handle.closed)).toHaveLength(0);
  });

  it('opens nothing for a watch that was unwatched while it discovered', async () => {
    const opened = recordWatchers();

    const watching = watchRoadmap('/project');
    unwatchRoadmap('/project');
    releaseDiscovery();
    await watching;

    expect(opened.filter(handle => !handle.closed)).toHaveLength(0);
  });

  it('opens one watcher for two overlapping watches of the same Project', async () => {
    const opened = recordWatchers();

    const both = Promise.all([
      watchRoadmap('/project'),
      watchRoadmap('/project'),
    ]);
    releaseDiscovery();
    await both;

    expect(opened).toHaveLength(1);
  });

  describe('the watched directory itself changing (BUG-364)', () => {
    const roadmap = '/project/docs/engineering/roadmap.md';

    async function watching() {
      const opened = recordWatchers();
      watches.existing.add('/project/docs');
      watches.existing.add('/project/docs/engineering');
      const started = watchRoadmap('/project');
      releaseDiscovery({ status: 'found', path: roadmap });
      await started;
      expect(opened.map(handle => handle.dir)).toEqual([
        '/project',
        '/project/docs',
        '/project/docs/engineering',
      ]);
      return opened;
    }

    it('moves the watch when the roadmap went with its directory', async () => {
      vi.useFakeTimers();
      const opened = await watching();

      // The directory was deleted: the event names it, not the file.
      watches.existing = new Set(['/project']);
      opened[2]!.change!('rename', 'engineering');
      await vi.advanceTimersByTimeAsync(250);
      releaseDiscovery({ status: 'none' });
      await vi.advanceTimersByTimeAsync(0);
      releaseDiscovery({ status: 'none' });
      await vi.advanceTimersByTimeAsync(0);

      expect(broadcasts.sent).toEqual([{ projectDir: '/project' }]);
      expect(opened[0]!.closed).toBe(true);
      // Back on the Project root, where a roadmap can next appear.
      expect(
        opened.filter(handle => !handle.closed).map(handle => handle.dir)
      ).toEqual(['/project']);
    });

    it('reopens a replaced parent even when discovery finds the same pathname', async () => {
      vi.useFakeTimers();
      const opened = await watching();

      opened[2]!.change!('change', 'engineering');
      await vi.advanceTimersByTimeAsync(250);
      releaseDiscovery({ status: 'found', path: roadmap });
      await vi.advanceTimersByTimeAsync(0);

      expect(broadcasts.sent).toHaveLength(1);
      expect(opened.filter(w => !w.closed)).toHaveLength(3);
      expect(opened[0]!.closed).toBe(true);
      expect(opened[5]!.closed).toBe(false);
      opened[5]!.change!('change', 'roadmap.md');
      await vi.advanceTimersByTimeAsync(250);
      expect(broadcasts.sent).toHaveLength(2);
    });

    it.each<Discovery>([
      { status: 'none' },
      { status: 'found', path: '/project/docs/ROADMAP.md' },
    ])('follows a nested roadmap restored after discovery returned $status', async fallback => {
      vi.useFakeTimers();
      const opened = await watching();
      const engineering = '/project/docs/engineering';
      const active = (dir: string) =>
        opened.find(w => w.dir === dir && !w.closed)!;
      watches.existing.delete(engineering);
      active(engineering).change!('rename', 'engineering');
      await vi.advanceTimersByTimeAsync(250);
      releaseDiscovery(fallback);
      await vi.advanceTimersByTimeAsync(0);
      watches.existing.add(engineering);
      active('/project/docs').change!('rename', 'engineering');
      await vi.advanceTimersByTimeAsync(250);
      releaseDiscovery(fallback);
      await vi.advanceTimersByTimeAsync(0);
      active(engineering).change!('rename', 'roadmap.md');
      await vi.advanceTimersByTimeAsync(250);
      releaseDiscovery({ status: 'found', path: roadmap });
      await vi.advanceTimersByTimeAsync(0);
      expect(active(engineering)).toBeDefined();
      expect(broadcasts.sent).toHaveLength(3);
    });

    it('still ignores a file that is neither the roadmap nor the directory', async () => {
      vi.useFakeTimers();
      const opened = await watching();

      opened[0]!.change!('change', 'notes.md');
      await vi.advanceTimersByTimeAsync(250);

      expect(discovery.pending).toHaveLength(0);
      expect(broadcasts.sent).toEqual([]);
    });

    it('hangs the watch on a candidate it could not look at', async () => {
      const opened = recordWatchers();
      watches.existing.add('/project/docs');
      watches.existing.add('/project/docs/engineering');
      const started = watchRoadmap('/project');
      releaseDiscovery({
        status: 'unreadable',
        path: roadmap,
        candidate: 'docs/engineering/roadmap.md',
        code: 'EACCES',
      });
      await started;

      expect(opened.map(handle => handle.dir)).toEqual([
        '/project',
        '/project/docs',
        '/project/docs/engineering',
      ]);
    });
  });
});
