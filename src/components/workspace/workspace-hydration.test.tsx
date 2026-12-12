/**
 * BUG-361 (6.1): hydration is a state, and only `ready` is a loaded
 * workspace. An essential read main does not answer is asked again, then
 * leaves the load unanswered; it is never an empty workspace. A cosmetic
 * restore that fails or goes unanswered never fails the load.
 */
import { act, render, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GoalVisual, PtySessionInfo } from '@exawatt/core/desktop-bridge';
import {
  installBridgeDouble,
  removeBridgeDouble,
  unansweredBridgeCall,
} from '@/test-support/desktop-bridge-double';
import { useWorkspaceState } from './use-workspace-state';
import { WorkspaceLoading, workspaceStageSurface } from './workspace-stage';

vi.mock('@/lib/projects/registry', () => ({
  listProjects: vi.fn(async () => []),
}));

const DEADLINE_MS = 1_000;
const PROJECT = '/workspace/project';

/** A saved layout with one stopped Agent that has a label and a visual. */
function savedLayout(overrides: Record<string, unknown> = {}) {
  return {
    v: 7,
    activeDir: PROJECT,
    lastUsedDir: PROJECT,
    projects: [
      {
        dir: PROJECT,
        name: 'project',
        color: '#19E6FF',
        activeTabId: 'tab-1',
        tabs: [
          {
            kind: 'session',
            id: 'tab-1',
            durableSessionId: 'durable-1',
            harness: 'claude',
            title: 'Claude Code',
            titleKind: 'default',
            cwd: PROJECT,
            sessionId: null,
            harnessSessionId: 'conversation-1',
            roadmapItemId: null,
            lifecycle: 'stopped-clean',
            exitCode: null,
            contextSummary: 'Saved label',
            goalVisual: {
              identityKey: 'visual-1',
              revision: 3,
              state: 'ready',
            },
            ...overrides,
          },
        ],
      },
    ],
  };
}

function bridge(
  spec: {
    list?: () => Promise<PtySessionInfo[]>;
    load?: () => Promise<unknown>;
    pty?: Record<string, unknown>;
  } = {}
) {
  const workspace = {
    load: vi.fn(spec.load ?? (async (): Promise<unknown> => savedLayout())),
    recovery: vi.fn(async () => ({ previousRunInterrupted: false })),
    save: vi.fn(async (_layout: unknown) => {}),
  };
  const list = vi.fn(spec.list ?? (async () => []));
  installBridgeDouble({
    workspace,
    storage: {
      health: vi.fn(async () => ({ recovery: [], saveFailure: null })),
    },
    pty: {
      list,
      closedSessions: vi.fn(async () => []),
      onExit: vi.fn(() => () => {}),
      focus: vi.fn(async () => {}),
      ...spec.pty,
    },
  });
  return { workspace, list };
}

/** Lets every settled promise run, and advances fake time by `ms`. */
const pass = (ms = 0) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

afterEach(() => {
  removeBridgeDouble();
  vi.useRealTimers();
});

describe('workspace hydration', () => {
  it('is loading until the essential reads answer, then ready', async () => {
    vi.useFakeTimers();
    bridge();
    const { result } = renderHook(() => useWorkspaceState());
    expect(result.current.hydration.status).toBe('loading');
    expect(result.current.ready).toBe(false);
    await pass();
    expect(result.current.hydration.status).toBe('ready');
    expect(result.current.activeProject?.dir).toBe(PROJECT);
  });

  it('asks an unanswered session list again before giving up', async () => {
    vi.useFakeTimers();
    const unanswered = unansweredBridgeCall('pty:list', DEADLINE_MS);
    let asks = 0;
    const { list } = bridge({
      list: () => {
        asks += 1;
        return asks === 1 ? unanswered() : Promise.resolve([]);
      },
    });
    const { result } = renderHook(() => useWorkspaceState());
    await pass(DEADLINE_MS);
    expect(list).toHaveBeenCalledTimes(2);
    expect(result.current.hydration.status).toBe('ready');
    expect(result.current.workspaceLoadFailure).toBeNull();
  });

  it('declares the load unanswered, not empty, when main never answers', async () => {
    vi.useFakeTimers();
    const { workspace, list } = bridge({
      list: unansweredBridgeCall('pty:list', DEADLINE_MS),
    });
    const { result } = renderHook(() => useWorkspaceState());
    // Every ask waits out the deadline; the load stays loading meanwhile.
    await pass(DEADLINE_MS);
    expect(result.current.hydration.status).toBe('loading');
    await pass(DEADLINE_MS * list.mock.calls.length * 4);
    expect(result.current.hydration.status).toBe('unanswered');
    expect(result.current.workspaceLoadFailure).toEqual({ required: false });
    expect(result.current.ready).toBe(false);
    expect(result.current.projects).toEqual([]);
    // Saves stay gated: an unanswered load must never be written back.
    await pass(5_000);
    expect(workspace.save).not.toHaveBeenCalled();

    list.mockImplementation(async () => []);
    await act(async () => {
      await result.current.retryWorkspaceLoad();
    });
    await pass();
    expect(result.current.hydration.status).toBe('ready');
    expect(result.current.activeProject?.dir).toBe(PROJECT);
  });

  it('fails the load without asking again when main refuses a read', async () => {
    vi.useFakeTimers();
    const { workspace } = bridge({
      load: async () => {
        throw new Error('read failed');
      },
    });
    const { result } = renderHook(() => useWorkspaceState());
    await pass();
    expect(result.current.hydration.status).toBe('failed');
    expect(workspace.load).toHaveBeenCalledTimes(1);
  });

  it('reports workspace damage from storage health and keeps saves gated', async () => {
    vi.useFakeTimers();
    const { workspace } = bridge({
      load: async () => {
        throw new Error('damaged layout');
      },
    });
    vi.mocked(window.electron!.storage!.health).mockResolvedValue({
      recovery: [{ store: 'workspace', canRestore: true, file: 'layout.json' }],
      saveFailure: null,
    });
    const { result } = renderHook(() => useWorkspaceState());
    await pass();
    expect(result.current.workspaceLoadFailure).toMatchObject({
      required: true,
      canRestore: true,
      originalFile: 'layout.json',
    });
    expect(result.current.ready).toBe(false);
    expect(workspace.save).not.toHaveBeenCalled();
  });

  it('stays ready when the cosmetic restores go unanswered or fail', async () => {
    vi.useFakeTimers();
    const { workspace } = bridge({
      pty: {
        restoreContext: unansweredBridgeCall(
          'pty:restore-context',
          DEADLINE_MS
        ),
        restoreGoalVisual: vi.fn(async () => {
          throw new Error('content store unreadable');
        }),
      },
    });
    const { result } = renderHook(() => useWorkspaceState());
    await pass();
    expect(result.current.hydration.status).toBe('ready');
    await pass(DEADLINE_MS);
    expect(result.current.hydration.status).toBe('ready');
    // The saved label stays in place, and the next save still carries the
    // label and the visual's reference.
    expect(result.current.summaries['durable-1']).toBe('Saved label');
    await pass(5_000);
    const written = workspace.save.mock.calls.at(-1)?.[0] as ReturnType<
      typeof savedLayout
    >;
    expect(written.projects[0].tabs[0]).toMatchObject({
      contextSummary: 'Saved label',
      goalVisual: { identityKey: 'visual-1', revision: 3 },
    });
  });

  it("replaces the saved label and visual with main's answers", async () => {
    vi.useFakeTimers();
    const restored: GoalVisual = {
      identityKey: 'visual-1',
      revision: 3,
      state: 'ready',
      dataUrl: 'data:image/png;base64,AAAA',
    };
    bridge({
      pty: {
        restoreContext: vi.fn(async () => 'Label main holds'),
        restoreGoalVisual: vi.fn(async () => restored),
      },
    });
    const { result } = renderHook(() => useWorkspaceState());
    await pass();
    expect(result.current.summaries['durable-1']).toBe('Label main holds');
    expect(result.current.goalVisuals['durable-1']).toEqual(restored);
  });

  it('sheds a saved label main answers it no longer keeps', async () => {
    vi.useFakeTimers();
    bridge({ pty: { restoreContext: vi.fn(async () => null) } });
    const { result } = renderHook(() => useWorkspaceState());
    await pass();
    expect(result.current.hydration.status).toBe('ready');
    expect(result.current.summaries['durable-1']).toBeUndefined();
  });

  it('restores without recovered identities, then adopts them when main answers', async () => {
    vi.useFakeTimers();
    const unanswered = unansweredBridgeCall(
      'pty:reconcile-resume-identities',
      DEADLINE_MS
    );
    let asks = 0;
    bridge({
      load: async () => savedLayout({ harnessSessionId: null }),
      pty: {
        reconcileResumeIdentities: () => {
          asks += 1;
          return asks === 1
            ? unanswered()
            : Promise.resolve([
                {
                  durableSessionId: 'durable-1',
                  harness: 'claude' as const,
                  cwd: PROJECT,
                  harnessSessionId: 'recovered-1',
                  source: 'durable-index' as const,
                },
              ]);
        },
      },
    });
    const { result } = renderHook(() => useWorkspaceState());
    await pass(DEADLINE_MS);
    expect(result.current.hydration.status).toBe('ready');
    await pass();
    expect(result.current.activeProject?.tabs[0]).toMatchObject({
      harnessSessionId: 'recovered-1',
      resumeState: 'ended-resumable',
    });
  });
});

describe('workspace stage', () => {
  it('shows the Start screen only for a loaded workspace with nothing open', () => {
    const failure = { required: false };
    expect(workspaceStageSurface({ status: 'ready' }, false)).toBe('start');
    expect(workspaceStageSurface({ status: 'loading' }, false)).toBe('loading');
    expect(
      workspaceStageSurface({ status: 'unanswered', failure }, false)
    ).toBe('loading');
    expect(workspaceStageSurface({ status: 'failed', failure }, false)).toBe(
      'loading'
    );
    expect(workspaceStageSurface({ status: 'ready' }, true)).toBe('panes');
  });

  it('says it is loading once the load has taken long enough to read', async () => {
    vi.useFakeTimers();
    const { container } = render(<WorkspaceLoading />);
    const status = container.querySelector('[data-workspace-loading]');
    expect(status).not.toBeNull();
    expect(status?.textContent).toBe('');
    await pass(1_000);
    expect(status?.textContent).not.toBe('');
  });
});
