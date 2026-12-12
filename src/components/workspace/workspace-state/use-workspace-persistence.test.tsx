// @vitest-environment jsdom
import { useCallback, useRef, useState } from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  CheckpointRequest,
  ShutdownStatus,
} from '@exawatt/core/desktop-bridge';
import {
  installBridgeDouble,
  removeBridgeDouble,
} from '@/test-support/desktop-bridge-double';
import type { PersistedSessionTab } from './persisted-layout';
import { patchSessionTab } from './project-list';
import { RecentProjects } from './recent-projects';
import { useWorkspacePersistence } from './use-workspace-persistence';
import type { Project, SessionTab, WorkspaceLayout } from './workspace-model';

const REPO = '/repo/exawatt';

function tab(id: string): SessionTab {
  return {
    kind: 'session',
    id: `tab-${id}`,
    durableSessionId: `durable-${id}`,
    harness: 'claude',
    title: 'Claude Code',
    titleKind: 'default',
    cwd: REPO,
    sessionId: `pty-${id}`,
    harnessSessionId: `conversation-${id}`,
    roadmapItemId: null,
    resumeState: 'live',
    lifecycle: 'running',
    exitCode: null,
    exitSignal: null,
    initialTask: null,
  };
}

const idle: ShutdownStatus = {
  phase: 'idle',
  agents: 0,
  shells: 0,
  intent: null,
  waitingOn: null,
  cancellable: false,
  stopped: null,
};

/** Main, as this hook sees it: what it saved and what it can push. */
function main(list: () => Promise<never[]> = async () => []) {
  const reportRenderError = vi.fn(async () => undefined);
  const saved: unknown[] = [];
  const completed: Array<[string, boolean]> = [];
  let checkpoint: ((request: CheckpointRequest) => void) | undefined;
  let status: ((status: ShutdownStatus) => void) | undefined;
  installBridgeDouble({
    app: {
      reportRenderError,
      setWorkspaceCheckpointOwner: async () => {},
      onCheckpointRequest: handler => {
        checkpoint = handler;
        return () => {
          checkpoint = undefined;
        };
      },
      completeCheckpoint: async (requestId, ok) => {
        completed.push([requestId, ok]);
      },
      onShutdownStatus: handler => {
        status = handler;
        return () => {
          status = undefined;
        };
      },
    },
    workspace: {
      save: async state => {
        saved.push(state);
      },
    },
    pty: { list },
  });
  return {
    saved,
    reportRenderError,
    completed,
    checkpoint: (request: CheckpointRequest) => checkpoint?.(request),
    status: (next: ShutdownStatus) => status?.(next),
    lastTabs: () => {
      const last = saved.at(-1) as { projects: Array<{ tabs: unknown[] }> };
      return last.projects[0].tabs as PersistedSessionTab[];
    },
  };
}

function mount() {
  return renderHook(() => {
    const [projects, setProjects] = useState<Project[]>([
      {
        dir: REPO,
        name: 'exawatt',
        color: '#111111',
        tabs: [tab('a'), tab('b')],
        activeTabId: 'tab-a',
      },
    ]);
    const layout: WorkspaceLayout = {
      projects,
      activeDir: REPO,
      lastUsedDir: REPO,
      pinnedTabId: null,
    };
    const stateRef = useRef(layout);
    stateRef.current = layout;
    const shutdownTargetsRef = useRef(new Set<string>());
    const [recents] = useState(() => new RecentProjects());
    const patch = useCallback(
      (tabId: string, change: Partial<SessionTab>) =>
        setProjects(prev => patchSessionTab(prev, tabId, change)),
      []
    );
    const keepResumable = useCallback(
      (tabIds: readonly string[]) =>
        tabIds.forEach(id => patch(id, { resumeAfterRestart: true })),
      [patch]
    );
    useWorkspacePersistence({
      projects,
      activeDir: REPO,
      lastUsedDir: REPO,
      pinnedTabId: null,
      summaries: {},
      goalVisuals: {},
      attention: {},
      attentionRef: useRef({}),
      ready: true,
      readyRef: useRef(true),
      stateRef,
      recents,
      summariesRef: useRef({}),
      goalVisualsRef: useRef({}),
      shutdownTargetsRef,
      keepResumable,
    });
    return { patch };
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  removeBridgeDouble();
});

const resumeMarks = (tabs: PersistedSessionTab[]) =>
  Object.fromEntries(tabs.map(t => [t.id, t.resumeAfterRestart]));

// BUG-355 finding 1.9: the Sessions a quit parked stayed parked for the rest
// of the run when the quit left the app open.
it('stops parking Sessions once the shutdown that parked them left the app open', async () => {
  const world = main();
  const { result } = mount();

  await act(async () => {
    world.checkpoint({ requestId: 'r1', reason: 'quit', stage: 'pre-stop' });
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(world.completed).toEqual([['r1', true]]);

  // The shutdown stopped B, then gave up and left the app open.
  act(() =>
    result.current.patch('tab-b', {
      lifecycle: 'stopped-clean',
      resumeState: 'ended-resumable',
      sessionId: null,
    })
  );
  act(() => world.status({ ...idle, agents: 1 }));

  // Later the operator pauses A himself.
  act(() =>
    result.current.patch('tab-a', {
      lifecycle: 'stopped-clean',
      resumeState: 'ended-resumable',
      sessionId: null,
      resumeAfterRestart: false,
    })
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(400);
  });

  expect(resumeMarks(world.lastTabs())).toEqual({
    'tab-a': false,
    'tab-b': true,
  });
});

it('keeps Sessions parked while the shutdown that parked them is still running', async () => {
  const world = main();
  const { result } = mount();

  await act(async () => {
    world.checkpoint({ requestId: 'r1', reason: 'quit', stage: 'pre-stop' });
    await vi.advanceTimersByTimeAsync(0);
  });
  act(() => world.status({ ...idle, phase: 'stopping', intent: 'quit' }));
  act(() =>
    result.current.patch('tab-a', {
      lifecycle: 'stopped-clean',
      resumeState: 'ended-resumable',
      sessionId: null,
    })
  );
  await act(async () => {
    world.checkpoint({ requestId: 'r2', reason: 'quit', stage: 'stopped' });
    await vi.advanceTimersByTimeAsync(0);
  });

  expect(world.completed.at(-1)).toEqual(['r2', true]);
  expect(resumeMarks(world.lastTabs())).toEqual({
    'tab-a': true,
    'tab-b': true,
  });
});

it('saves on unmount again after a shutdown that left the app open', async () => {
  const world = main();
  const { unmount } = mount();

  await act(async () => {
    world.checkpoint({ requestId: 'r1', reason: 'quit', stage: 'pre-stop' });
    await vi.advanceTimersByTimeAsync(0);
  });
  act(() => world.status(idle));
  const before = world.saved.length;

  unmount();

  expect(world.saved.length).toBe(before + 1);
});

it.each(['idle', 'unmount', 'supersession'] as const)(
  'cannot save an older layout after %s while waiting for live Session facts',
  async ending => {
    let finish!: () => void;
    const late = new Promise<never[]>(resolve => {
      finish = () => resolve([]);
    });
    const world = main(
      vi
        .fn<() => Promise<never[]>>()
        .mockReturnValueOnce(late)
        .mockResolvedValue([])
    );
    const { result, unmount } = mount();
    act(() =>
      world.checkpoint({ requestId: 'old', reason: 'quit', stage: 'pre-stop' })
    );
    if (ending === 'idle') act(() => world.status(idle));
    act(() => result.current.patch('tab-a', { title: 'after' }));
    if (ending === 'supersession') {
      act(() =>
        world.checkpoint({ requestId: 'new', reason: 'quit', stage: 'stopped' })
      );
    }
    if (ending === 'unmount') {
      // Leave before the debounce: this unmount owns the only current save.
      unmount();
      expect(world.saved).toHaveLength(1);
    } else {
      await act(async () => vi.runOnlyPendingTimersAsync());
    }
    expect(world.lastTabs()[0].title).toBe('after');
    const before = world.saved.length;
    await act(async () => {
      finish();
      await late;
    });
    expect(world.saved).toHaveLength(before);
    expect(world.completed).not.toContainEqual(['old', true]);
  }
);

it('reports a serialization exception and answers the checkpoint as failed', async () => {
  const world = main();
  mount();
  const merge = vi
    .spyOn(RecentProjects.prototype, 'mergeOpen')
    .mockImplementationOnce(() => {
      throw new Error('bad recents');
    });
  try {
    await act(async () => {
      world.checkpoint({
        requestId: 'failed',
        reason: 'quit',
        stage: 'pre-stop',
      });
    });
    expect(world.completed).toEqual([['failed', false]]);
    expect(world.reportRenderError).toHaveBeenCalledOnce();
    expect(world.saved).toHaveLength(0);
  } finally {
    merge.mockRestore();
  }
});
