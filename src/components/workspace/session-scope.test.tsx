/**
 * BUG-037 — the renderer half of main's BUG-025.
 *
 * Two guards, both by reflection rather than by an enumerated list of stores,
 * so a fifth Session-keyed map added tomorrow fails the build:
 *
 *  1. RESIDUE. Drive a realistic Session through every renderer store, close
 *     its tab, then walk EVERY value the hook returns and fail if any of them
 *     still names the forgotten Session. A new store added to the return value
 *     is swept without touching this file.
 *  2. DECLARATION. Reflect over the module source and fail if the hook body
 *     declares a keyed collection outside the owner. This is what covers the
 *     stores that never reach the return value — the observed-identity map
 *     leaked for exactly that reason.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useWorkspaceState } from './use-workspace-state';
import type {
  ClosedSessionEntry,
  GoalVisual,
  PtyExitEvent,
  PtyReentryRecap,
  PtyAttention,
  PtySessionInfo,
  SessionDelegation,
} from '@exawatt/core/desktop-bridge';
import {
  installBridgeDouble,
  unansweredBridgeCall,
} from '@/test-support/desktop-bridge-double';

// @scans src/components/workspace/use-workspace-state.ts src/components/workspace/workspace-state/**

vi.mock('@/lib/projects/registry', () => ({
  openRepositoryProject: vi.fn(() => Promise.reject(new Error('offline'))),
  listProjects: vi.fn(() => Promise.resolve([])),
  renameProject: vi.fn(() => Promise.resolve()),
  reorderProjects: vi.fn(() => Promise.resolve()),
  setProjectColor: vi.fn(() => Promise.resolve()),
}));

const REPO = '/repo/exawatt';
const DURABLE = 'durable-forgotten';
const PTY = 'pty-forgotten';
/** The operator's real goal visual is a ~265 KB JPEG carried as a data URL. */
const GOAL_VISUAL: GoalVisual = {
  identityKey: 'identity-forgotten',
  revision: 3,
  state: 'ready',
  dataUrl: `data:image/jpeg;base64,${'YWJj'.repeat(16)}`,
};
const ATTENTION: PtyAttention = { kind: 'turn-end', since: 1 };
const DELEGATION: SessionDelegation = {
  children: [
    { id: 'child-1', agentType: 'claude', description: null, startedAt: 1 },
  ],
  ownTurn: 'generating',
  blockedOn: null,
};

function liveSession(
  durableSessionId: string,
  id: string,
  overrides: Partial<PtySessionInfo> = {}
): PtySessionInfo {
  return {
    id,
    durableSessionId,
    harness: 'claude',
    title: 'Claude Code',
    cwd: REPO,
    projectDir: REPO,
    projectName: 'exawatt',
    cols: 120,
    rows: 40,
    startedAt: 1,
    exited: false,
    exitCode: null,
    lastDataAt: 1,
    harnessSessionId: null,
    exitSignal: null,
    contextSummary: null,
    goalVisual: null,
    attention: null,
    engaged: false,
    working: false,
    delegation: null,
    ...overrides,
  };
}

type Handler<T> = (payload: T) => void;

/** Main's broadcast side, captured so a test can play the real event stream. */
function electronStub(sessions: PtySessionInfo[]) {
  const handlers: Record<string, Handler<never>[]> = {};
  const channel =
    <T,>(name: string) =>
    (handler: Handler<T>) => {
      (handlers[name] ??= []).push(handler as Handler<never>);
      return () => {};
    };
  const emit = <T,>(name: string, payload: T) => {
    for (const handler of handlers[name] ?? [])
      (handler as unknown as Handler<T>)(payload);
  };
  const pty = {
    list: vi.fn(() => Promise.resolve(sessions)),
    create: vi.fn(),
    changeModel: vi.fn(),
    pauseSessions: vi.fn(),
    closeSession: vi.fn(() => Promise.resolve(true)),
    archiveSession: vi.fn(
      (
        entry: Omit<ClosedSessionEntry, 'closedAt'>
      ): Promise<ClosedSessionEntry> =>
        Promise.resolve({ ...entry, closedAt: 1 })
    ),
    closedSessions: vi.fn(async (): Promise<ClosedSessionEntry[]> => []),
    write: vi.fn(async () => undefined),
    reopenSession: vi.fn(async (): Promise<ClosedSessionEntry | null> => null),
    focus: vi.fn(() => Promise.resolve()),
    onStart: channel<PtySessionInfo>('start'),
    onExit: channel<PtyExitEvent>('exit'),
    onIdentity: channel<{
      id: string;
      durableSessionId: string;
      harnessSessionId: string;
    }>('identity'),
    onContext: channel<{ durableSessionId: string; summary: string }>(
      'context'
    ),
    onGoalVisual: channel<{ durableSessionId: string; visual: GoalVisual }>(
      'goal-visual'
    ),
    onRecap: channel<PtyReentryRecap>('recap'),
    onAttention: channel<{ id: string; attention: PtyAttention | null }>(
      'attention'
    ),
    onActivity: channel<{ id: string; working: boolean }>('activity'),
    onEngaged: channel<{ id: string }>('engaged'),
    onDelegation: channel<{
      id: string;
      delegation: SessionDelegation | null;
    }>('delegation'),
  };
  const workspace = {
    load: vi.fn(() => Promise.resolve(null)),
    recovery: vi.fn(() => Promise.resolve({ previousRunInterrupted: false })),
    save: vi.fn(() => Promise.resolve()),
  };
  installBridgeDouble({ pty, workspace });
  return { pty, workspace, emit };
}

/**
 * Every Session identity still named by anything the hook hands out.
 *
 * Reflection, not a list: the walk covers each own enumerable value of the
 * returned object, so it also covers stores that do not exist yet.
 */
function sessionIdentityResidue(
  surface: Record<string, unknown>,
  identities: string[]
): string[] {
  const found: string[] = [];
  for (const [name, value] of Object.entries(surface)) {
    if (value instanceof Map || value instanceof Set) {
      for (const id of identities)
        if (value.has(id)) found.push(`${name}.${id}`);
      continue;
    }
    if (
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value) ||
      typeof value === 'function'
    ) {
      continue;
    }
    for (const id of identities) {
      if (id in (value as Record<string, unknown>)) found.push(`${name}.${id}`);
    }
  }
  return found.sort();
}

async function mountedWorkspace(sessions: PtySessionInfo[]) {
  const stub = electronStub(sessions);
  const view = renderHook(() => useWorkspaceState());
  await waitFor(() => expect(view.result.current.ready).toBe(true));
  return { ...stub, view };
}

/** Play every Session-scoped broadcast main sends for a live Session. */
function describeSession(
  emit: ReturnType<typeof electronStub>['emit'],
  durableSessionId: string,
  id: string
) {
  act(() => {
    emit('context', { durableSessionId, summary: 'Ship the renderer mirror' });
    emit('goal-visual', { durableSessionId, visual: GOAL_VISUAL });
    emit('identity', {
      id,
      durableSessionId,
      harnessSessionId: `harness-${durableSessionId}`,
    });
    emit('engaged', { id });
    emit('activity', { id, working: true });
    emit('attention', { id, attention: ATTENTION });
    emit('delegation', { id, delegation: DELEGATION });
  });
}

describe('a forgotten Session leaves nothing behind in the renderer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('releases every Session-keyed store, including ones added later', async () => {
    const { view, emit } = await mountedWorkspace([liveSession(DURABLE, PTY)]);
    describeSession(emit, DURABLE, PTY);

    // The stores must actually be populated, or the sweep below proves nothing.
    expect(view.result.current.summaries[DURABLE]).toBe(
      'Ship the renderer mirror'
    );
    expect(view.result.current.goalVisuals[DURABLE]?.dataUrl).toBeTruthy();
    expect(
      sessionIdentityResidue(view.result.current, [DURABLE, PTY]).length
    ).toBeGreaterThan(3);

    const tabId = view.result.current.projects[0].tabs[0].id;
    await act(async () => {
      await view.result.current.closeTab(tabId, { force: true });
    });

    expect(sessionIdentityResidue(view.result.current, [DURABLE, PTY])).toEqual(
      []
    );
  });

  it('releases a superseded PTY incarnation while the Session lives on', async () => {
    const { view, emit } = await mountedWorkspace([liveSession(DURABLE, PTY)]);
    describeSession(emit, DURABLE, PTY);

    // A PTY exit is not a Session ending: the tab stays, its PTY id does not.
    await act(async () => {
      emit('exit', {
        id: PTY,
        durableSessionId: DURABLE,
        exitCode: 0,
        exitSignal: null,
      });
    });

    expect(sessionIdentityResidue(view.result.current, [PTY])).toEqual([]);
    // …and the Session's own durable truth is untouched, so the operator can
    // still read the goal of the tab in front of him.
    expect(view.result.current.summaries[DURABLE]).toBe(
      'Ship the renderer mirror'
    );
    expect(view.result.current.goalVisuals[DURABLE]?.dataUrl).toBeTruthy();
  });

  it('does not let a late broadcast resurrect a forgotten Session', async () => {
    const other = 'durable-other';
    const { view, emit } = await mountedWorkspace([
      liveSession(DURABLE, PTY),
      liveSession(other, 'pty-other'),
    ]);
    describeSession(emit, DURABLE, PTY);
    const tabId = view.result.current.projects[0].tabs.find(
      tab => tab.kind === 'session' && tab.durableSessionId === DURABLE
    )!.id;
    await act(async () => {
      await view.result.current.closeTab(tabId, { force: true });
    });

    // A last burst of output races the optimistic strip removal.
    await act(async () => {
      emit('activity', { id: PTY, working: true });
      emit('context', { durableSessionId: DURABLE, summary: 'too late' });
    });
    // Any later layout commit sweeps it; here, an unrelated Session exits.
    await act(async () => {
      emit('exit', {
        id: 'pty-other',
        durableSessionId: other,
        exitCode: 0,
        exitSignal: null,
      });
    });

    expect(sessionIdentityResidue(view.result.current, [DURABLE, PTY])).toEqual(
      []
    );
  });

  it('reports a refused reopen without creating a tab or swallowing the source reason', async () => {
    const { view, pty } = await mountedWorkspace([liveSession(DURABLE, PTY)]);
    const before = view.result.current.projects;
    pty.closedSessions.mockResolvedValue([
      {
        durableSessionId: 'unsupported',
        title: 'unsupported',
        goal: null,
        harness: 'future-source',
        cwd: REPO,
        projectDir: REPO,
        projectName: 'repo',
        harnessSessionId: null,
        initialTask: null,
        closedAt: 1,
      },
    ]);
    pty.reopenSession.mockRejectedValue(
      new Error('Unsupported source: future-source')
    );
    await act(async () => {
      expect(await view.result.current.reopenClosedSession('unsupported')).toBe(
        false
      );
    });
    expect(view.result.current.projects).toBe(before);
    expect(view.result.current.error).toContain('future-source');
  });

  it('keeps the goal the operator can still see when a close is reopened', async () => {
    const { view, emit, pty } = await mountedWorkspace([
      liveSession(DURABLE, PTY),
    ]);
    describeSession(emit, DURABLE, PTY);
    const tabId = view.result.current.projects[0].tabs[0].id;

    let archived: ClosedSessionEntry | null = null;
    pty.archiveSession.mockImplementation(entry => {
      archived = { ...entry, closedAt: 1 };
      return Promise.resolve(archived);
    });
    await act(async () => {
      await view.result.current.closeTab(tabId, { force: true });
    });
    // The ledger entry carries the goal, which is what ⌘⇧T restores from.
    expect(archived!.goal).toBe('Ship the renderer mirror');

    pty.closedSessions.mockResolvedValue([archived!]);
    pty.reopenSession.mockResolvedValue(archived);
    await act(async () => {
      await view.result.current.reopenClosedSession(DURABLE);
    });
    expect(view.result.current.summaries[DURABLE]).toBe(
      'Ship the renderer mirror'
    );
  });
});

/**
 * The declaration guard. Runtime reflection can only see what the hook returns,
 * and the observed-identity map — the one that leaked hardest — is internal.
 * A Session-keyed collection must therefore come from the owner, so the hook
 * body declares none of its own.
 */
describe('retained Session operation ownership', () => {
  it('admits only one resume before preferences return', async () => {
    const { view, pty, emit } = await mountedWorkspace([
      liveSession(DURABLE, PTY, { harnessSessionId: 'exact-conversation' }),
    ]);
    await act(async () =>
      emit('exit', {
        id: PTY,
        durableSessionId: DURABLE,
        exitCode: 0,
        exitSignal: null,
      })
    );
    let release!: (settings: object) => void;
    Object.assign(window.electron!, {
      settings: {
        get: () =>
          new Promise(resolve => {
            release = resolve;
          }),
      },
    });
    pty.create.mockResolvedValue({
      ok: true,
      session: liveSession(DURABLE, 'replacement', {
        harnessSessionId: 'exact-conversation',
      }),
    });
    const tabId = view.result.current.projects[0].tabs[0].id;
    let first!: Promise<boolean>;
    await act(async () => {
      first = view.result.current.resumeTab(tabId);
      expect(await view.result.current.resumeTab(tabId)).toBe(false);
    });
    expect(pty.create).not.toHaveBeenCalled();
    await act(async () => {
      release({});
      await first;
    });
    expect(pty.create).toHaveBeenCalledTimes(1);
    expect(pty.create.mock.calls[0][0]).toMatchObject({
      durableSessionId: DURABLE,
      resumeSessionId: 'exact-conversation',
    });
    expect(pty.create.mock.calls[0][0]).not.toHaveProperty('initialPrompt');
  });

  it('ignores the old runtime exit after model replacement', async () => {
    const { view, pty, emit } = await mountedWorkspace([
      liveSession(DURABLE, PTY, { harnessSessionId: 'exact-conversation' }),
    ]);
    pty.changeModel.mockResolvedValue({
      ok: true,
      session: liveSession(DURABLE, 'replacement', {
        harnessSessionId: 'exact-conversation',
        launchModel: 'new-model',
      }),
    });
    await act(async () => {
      await view.result.current.changeSessionModel(
        view.result.current.projects[0].tabs[0].id,
        { model: 'new-model' }
      );
    });
    await act(async () =>
      emit('exit', {
        id: PTY,
        durableSessionId: DURABLE,
        exitCode: 0,
        exitSignal: null,
      })
    );
    expect(view.result.current.projects[0].tabs[0]).toMatchObject({
      sessionId: 'replacement',
      lifecycle: 'running',
    });
    await act(async () =>
      emit('exit', {
        id: 'replacement',
        durableSessionId: DURABLE,
        exitCode: 0,
        exitSignal: null,
      })
    );
    expect(view.result.current.projects[0].tabs[0]).toMatchObject({
      sessionId: null,
      resumeState: 'ended-resumable',
    });
  });

  it.each(['returned', 'broadcast'] as const)(
    'retains a replacement that exits before adoption (%s)',
    async mode => {
      const { view, pty, emit } = await mountedWorkspace([
        liveSession(DURABLE, PTY, { harnessSessionId: 'exact-conversation' }),
      ]);
      pty.changeModel.mockImplementation(async () => {
        const replacement = liveSession(DURABLE, 'replacement', {
          harnessSessionId: 'exact-conversation',
          exited: mode === 'returned',
          exitCode: mode === 'returned' ? 7 : null,
        });
        if (mode === 'broadcast')
          emit('exit', {
            id: 'replacement',
            durableSessionId: DURABLE,
            exitCode: 7,
            exitSignal: null,
          });
        return { ok: true, session: replacement };
      });
      await act(async () => {
        await view.result.current.changeSessionModel(
          view.result.current.projects[0].tabs[0].id,
          { model: 'new-model' }
        );
      });
      expect(view.result.current.projects[0].tabs[0]).toMatchObject({
        sessionId: null,
        lifecycle: 'exited',
        resumeState: 'ended-resumable',
        exitCode: 7,
      });
    }
  );

  it('retries confirmation for the original membership only', async () => {
    const { view, pty } = await mountedWorkspace([
      liveSession(DURABLE, PTY, { harnessSessionId: 'exact-conversation' }),
      liveSession('new-agent', 'new-runtime', {
        harnessSessionId: 'new-conversation',
      }),
    ]);
    pty.pauseSessions.mockResolvedValue({
      kind: 'completed',
      results: [{ durableSessionId: DURABLE, status: 'paused' }],
    });
    await act(async () => {
      await view.result.current.pauseProject(REPO, [DURABLE]);
    });
    expect(pty.pauseSessions).toHaveBeenCalledWith([DURABLE], true);
    expect(
      view.result.current.projects[0].tabs.find(
        tab => tab.kind === 'session' && tab.durableSessionId === 'new-agent'
      )
    ).toMatchObject({ sessionId: 'new-runtime' });
  });
});

describe('Session-keyed renderer state is declared through one owner', () => {
  // The hook composes focused modules under `workspace-state/`; a keyed store
  // declared in any of them is as much the workspace's as one declared in the
  // hook itself, so the reflection reads all of them.
  const source = readFileSync(
    path.join(__dirname, 'use-workspace-state.ts'),
    'utf8'
  );
  const modules = readdirSync(path.join(__dirname, 'workspace-state'))
    .filter(file => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .map(file =>
      readFileSync(path.join(__dirname, 'workspace-state', file), 'utf8')
    );
  const body = [
    source.slice(source.indexOf('export function useWorkspaceState')),
    ...modules,
  ].join('\n');

  it('declares no keyed record state outside the owner', () => {
    // Every `Record<string, …>` this hook has ever held is keyed by a Session
    // identity. Getting one from `useSessionScopedRecord` is the only path.
    expect(body.match(/useState<\s*Record<\s*string/g)).toBeNull();
    expect(body.match(/useState<\s*\n?\s*Record<\s*string/g)).toBeNull();
  });

  it('declares no keyed map outside the owner', () => {
    expect(body.match(/useRef<\s*Map</g)).toBeNull();
    expect(body.match(/useRef\(\s*new Map/g)).toBeNull();
  });

  it('binds the owner to the layout exactly once', () => {
    expect(body.match(/useSessionScopeRelease\(/g)).toHaveLength(1);
  });
});

describe('recovering workspace operations (BUG-361)', () => {
  it.each([false, true])(
    'put a still-running Session back after a refused close (engaged %s)',
    async engaged => {
      const { view, pty } = await mountedWorkspace([
        liveSession(DURABLE, PTY, { engaged }),
      ]);
      const tabId = view.result.current.activeTab!.id;
      let reject!: (cause: Error) => void;
      pty.closeSession.mockImplementationOnce(
        () =>
          new Promise((_, fail) => {
            reject = fail;
          })
      );
      let closing!: ReturnType<typeof view.result.current.closeTab>;
      act(() => {
        closing = view.result.current.closeTab(tabId, { force: true });
      });
      expect(view.result.current.activeTab).toBeNull();
      await act(async () => {
        reject(new Error('stop not confirmed'));
        expect(await closing).toMatchObject({
          kind: 'noop',
          reason: expect.any(String),
        });
      });
      expect(view.result.current.activeTab).toMatchObject({
        id: tabId,
        sessionId: PTY,
      });
      expect(pty.archiveSession).not.toHaveBeenCalled();
      if (engaged)
        expect((await view.result.current.closeTab(tabId)).kind).toBe(
          'needs-confirm'
        );
    }
  );

  it('keeps the tab recoverable if neither stop nor the follow-up list is confirmed', async () => {
    const { view, pty } = await mountedWorkspace([liveSession(DURABLE, PTY)]);
    const tabId = view.result.current.activeTab!.id;
    pty.closeSession.mockRejectedValueOnce(new Error('stop not confirmed'));
    pty.list.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      await view.result.current.closeTab(tabId);
    });
    expect(view.result.current.activeTab).toMatchObject({
      id: tabId,
      unconfirmedClose: true,
    });
    expect(view.result.current.closeBlocked(tabId)).toBeNull();
    expect(pty.archiveSession).not.toHaveBeenCalled();
  });

  it('keeps a refused discard retryable after the process has exited', async () => {
    const { view, pty } = await mountedWorkspace([liveSession(DURABLE, PTY)]);
    const tabId = view.result.current.activeTab!.id;
    pty.closeSession.mockRejectedValueOnce(new Error('still saving'));
    pty.list.mockResolvedValue([liveSession(DURABLE, PTY, { exited: true })]);
    await act(async () => {
      expect(await view.result.current.closeTab(tabId)).toMatchObject({
        kind: 'noop',
        reason: expect.any(String),
      });
    });
    expect(view.result.current.activeTab).toMatchObject({
      id: tabId,
      sessionId: null,
      unconfirmedClose: { discardExitedPtyId: PTY },
    });
    await act(async () => {
      expect(await view.result.current.closeTab(tabId)).toMatchObject({
        kind: 'discarded',
      });
    });
    expect(pty.closeSession).toHaveBeenNthCalledWith(2, DURABLE, {
      discardExitedPtyId: PTY,
    });
    expect(pty.archiveSession).not.toHaveBeenCalled();
    expect(view.result.current.activeTab).toBeNull();
  });

  it.each([false, true])(
    'does not carry a discard across a replacement (exited %s)',
    async exited => {
      const { view, pty } = await mountedWorkspace([liveSession(DURABLE, PTY)]);
      const tabId = view.result.current.activeTab!.id;
      pty.closeSession.mockRejectedValue(new Error('discard refused'));
      pty.list
        .mockResolvedValueOnce([liveSession(DURABLE, PTY, { exited: true })])
        .mockResolvedValue([
          liveSession(DURABLE, 'replacement', { exited, engaged: true }),
        ]);
      for (let attempt = 0; attempt < 2; attempt++) {
        await act(async () => {
          expect((await view.result.current.closeTab(tabId)).kind).toBe('noop');
        });
      }
      expect(view.result.current.activeTab).toMatchObject({
        sessionId: exited ? null : 'replacement',
        unconfirmedClose: undefined,
      });
      await act(async () => {
        expect((await view.result.current.closeTab(tabId)).kind).toBe(
          exited ? 'closed' : 'needs-confirm'
        );
      });
      expect(pty.closeSession).toHaveBeenCalledTimes(2);
    }
  );

  it('rolls an archive failure back to a stopped tab, never a running one', async () => {
    const { view, pty } = await mountedWorkspace([
      liveSession(DURABLE, PTY, { engaged: true }),
    ]);
    const tabId = view.result.current.activeTab!.id;
    pty.archiveSession.mockRejectedValueOnce(new Error('disk unavailable'));
    await act(async () => {
      await view.result.current.closeTab(tabId, { force: true });
    });
    expect(view.result.current.activeTab).toMatchObject({
      id: tabId,
      sessionId: null,
    });
    expect(view.result.current.closeBlocked(tabId)).toBeNull();
  });

  const closed: ClosedSessionEntry = {
    durableSessionId: 'recent',
    title: 'Parser',
    goal: 'Check the parser',
    harness: 'claude',
    cwd: REPO,
    projectDir: REPO,
    projectName: 'repo',
    harnessSessionId: 'conversation',
    initialTask: null,
    closedAt: 1,
  };

  it.each(['shortcut', 'direct'] as const)(
    'retains the selected entry when a successful %s reopen loses its reply',
    async path => {
      const { view, pty } = await mountedWorkspace([liveSession(DURABLE, PTY)]);
      let ledger = [closed];
      pty.closedSessions.mockImplementation(async () => ledger);
      pty.reopenSession.mockImplementationOnce(() => {
        ledger = [];
        return unansweredBridgeCall('pty:reopen-session', 50)();
      });
      vi.useFakeTimers();
      try {
        await act(async () => {
          const result =
            path === 'shortcut'
              ? view.result.current.reopenLastClosedSession()
              : view.result.current.reopenClosedSession(
                  closed.durableSessionId
                );
          await vi.advanceTimersByTimeAsync(50);
          expect(await result).toBe(true);
        });
        expect(ledger).toHaveLength(0);
        const recovered = view.result.current.projects
          .flatMap(group => group.tabs)
          .filter(
            tab =>
              tab.kind === 'session' &&
              tab.durableSessionId === closed.durableSessionId
          );
        expect(recovered).toHaveLength(1);
        expect(recovered[0]).toMatchObject({
          harnessSessionId: closed.harnessSessionId,
        });
        expect(view.result.current.summaries[closed.durableSessionId]).toBe(
          closed.goal
        );
        expect(pty.create).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('keeps an untaken entry in Recently closed after an unanswered reopen', async () => {
    const { view, pty } = await mountedWorkspace([liveSession(DURABLE, PTY)]);
    pty.closedSessions.mockResolvedValue([closed]);
    pty.reopenSession.mockImplementationOnce(
      unansweredBridgeCall('pty:reopen-session', 50)
    );
    vi.useFakeTimers();
    try {
      await act(async () => {
        const result = view.result.current.reopenClosedSession(
          closed.durableSessionId
        );
        await vi.advanceTimersByTimeAsync(50);
        expect(await result).toBe(false);
      });
      expect(view.result.current.projects[0].tabs).toHaveLength(1);
      expect(view.result.current.error).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['restore', false],
    ['restore', true],
    ['shell', false],
    ['shell', true],
  ] as const)(
    'completes a late %s start once (concurrent retry %s)',
    async (kind, retry) => {
      const { view, pty, emit } = await mountedWorkspace([
        liveSession(DURABLE, PTY),
      ]);
      const ask = () =>
        view.result.current.launch(
          kind === 'restore'
            ? {
                harness: 'claude',
                dir: REPO,
                restoreSessionId: closed.durableSessionId,
                resumeSessionId: 'conversation',
              }
            : { harness: 'shell', dir: REPO, shellCommand: 'sign-in' }
        );
      pty.closedSessions.mockResolvedValue([closed]);
      pty.reopenSession.mockResolvedValue(closed);
      pty.create.mockImplementationOnce(unansweredBridgeCall('pty:create', 50));
      pty.list.mockRejectedValueOnce(new Error('unavailable'));
      vi.useFakeTimers();
      try {
        await act(async () => {
          const result = ask();
          await vi.advanceTimersByTimeAsync(50);
          expect(await result).toBe(false);
        });
        const id = pty.create.mock.calls[0][0].durableSessionId;
        const started = liveSession(id, 'new', {
          harness: kind === 'restore' ? 'claude' : 'shell',
        });
        pty.create.mockImplementationOnce(async () => {
          emit('start', started);
          return { ok: true, session: started };
        });
        await act(async () => {
          if (retry) expect(await ask()).toBe(true);
          emit('start', started);
          emit('start', started);
        });
        expect(view.result.current.projects[0].tabs).toHaveLength(2);
        const tab = view.result.current.projects[0].tabs[1];
        expect(tab).toMatchObject({ sessionId: started.id });
        expect(tab.kind === 'session' && tab.unconfirmedStart).toBeUndefined();
        if (kind === 'restore') {
          expect(pty.reopenSession).toHaveBeenCalledExactlyOnceWith(id);
        } else {
          expect(pty.write).toHaveBeenCalledExactlyOnceWith(
            started.id,
            'sign-in\r'
          );
        }
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it.each([
    ['draft', 'push'],
    ['draft', 'retry'],
    ['pending', 'push'],
    ['pending', 'retry'],
    ['pending', 'list'],
  ] as const)(
    'revokes sign-in when closing the %s until explicit retry (%s)',
    async (phase, answer) => {
      const { view, pty, emit } = await mountedWorkspace([
        liveSession(DURABLE, PTY),
      ]);
      let tabId = '';
      act(() => {
        tabId = view.result.current.createDraftTab()!;
      });
      pty.create.mockImplementationOnce(unansweredBridgeCall('pty:create', 50));
      pty.closeSession.mockRejectedValueOnce(new Error('start in progress'));
      vi.useFakeTimers();
      try {
        let launched!: Promise<boolean>;
        act(() => {
          launched = view.result.current.launch({
            harness: 'shell',
            shellCommand: 'sign-in',
            dir: REPO,
            reuseTabId: tabId,
          });
        });
        const id = pty.create.mock.calls[0][0].durableSessionId;
        const started = liveSession(id, 'shell-pty', { harness: 'shell' });
        pty.list
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce(answer === 'list' ? [started] : []);
        const close = () =>
          act(async () => {
            await view.result.current.closeTab(tabId, { force: true });
          });
        if (phase === 'draft') await close();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(50);
          expect(await launched).toBe(false);
        });
        if (phase === 'pending') await close();
        expect(pty.write).not.toHaveBeenCalled();
        if (answer === 'retry') {
          const tab = view.result.current.projects[0].tabs.find(
            tab => tab.id === tabId
          );
          if (
            tab?.kind !== 'session' ||
            tab.unconfirmedStart?.kind !== 'launch'
          )
            throw new Error('missing retry');
          const { request } = tab.unconfirmedStart;
          pty.create.mockImplementationOnce(async () => {
            emit('start', started);
            return { ok: true, session: started };
          });
          await act(async () => {
            expect(await view.result.current.launch(request)).toBe(true);
          });
        }
        act(() => emit('start', started));
        expect(pty.write).toHaveBeenCalledTimes(answer === 'retry' ? 1 : 0);
        expect(view.result.current.projects[0].tabs).toHaveLength(2);
        expect(view.result.current.projects[0].tabs[1]).toMatchObject({
          sessionId: started.id,
        });
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('refuses close while a guided Shell retry owns the start', async () => {
    const { view, pty, emit } = await mountedWorkspace([
      liveSession(DURABLE, PTY),
    ]);
    const ask = () =>
      view.result.current.launch({
        harness: 'shell',
        shellCommand: 'sign-in',
        dir: REPO,
      });
    pty.create.mockImplementationOnce(unansweredBridgeCall('pty:create', 50));
    pty.list.mockResolvedValue([]);
    pty.closeSession.mockRejectedValueOnce(new Error('start in progress'));
    vi.useFakeTimers();
    try {
      await act(async () => {
        const first = ask();
        await vi.advanceTimersByTimeAsync(50);
        expect(await first).toBe(false);
      });
      const tabId = view.result.current.projects[0].tabs[1].id;
      const id = pty.create.mock.calls[0][0].durableSessionId;
      const started = liveSession(id, 'shell-pty', { harness: 'shell' });
      let release!: () => void;
      pty.create.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            release = () => resolve({ ok: true, session: started });
          })
      );
      const retry = ask();
      const refuseClose = () =>
        act(async () => {
          expect(view.result.current.closeBlocked(tabId)).toBeTruthy();
          expect(
            await view.result.current.closeTab(tabId, { force: true })
          ).toMatchObject({ kind: 'noop', reason: expect.any(String) });
        });
      await refuseClose();
      act(() => emit('start', started));
      expect(view.result.current.projects[0].tabs[1]).toMatchObject({
        sessionId: started.id,
      });
      pty.list.mockResolvedValue([started]);
      await refuseClose();
      expect(pty.closeSession).not.toHaveBeenCalled();
      expect(pty.write).not.toHaveBeenCalled();
      await act(async () => {
        release();
        expect(await retry).toBe(true);
      });
      expect(pty.write).toHaveBeenCalledExactlyOnceWith(
        started.id,
        'sign-in\r'
      );
      expect(view.result.current.closeBlocked(tabId)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores a recoverable tab when a draft closes during an unanswered start and stop is refused', async () => {
    const { view, pty } = await mountedWorkspace([liveSession(DURABLE, PTY)]);
    let tabId = '';
    act(() => {
      tabId = view.result.current.createDraftTab()!;
    });
    pty.create.mockImplementationOnce(unansweredBridgeCall('pty:create', 50));
    pty.list.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    pty.closeSession.mockRejectedValueOnce(new Error('start in progress'));
    vi.useFakeTimers();
    try {
      let launched!: Promise<boolean>;
      act(() => {
        launched = view.result.current.launch({
          harness: 'claude',
          dir: REPO,
          reuseTabId: tabId,
        });
      });
      const id = pty.create.mock.calls[0][0].durableSessionId;
      await act(async () => {
        await view.result.current.closeTab(tabId);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
        expect(await launched).toBe(false);
      });
      const tab = view.result.current.projects[0].tabs.find(
        tab => tab.id === tabId
      );
      expect(tab).toMatchObject({
        durableSessionId: id,
        unconfirmedStart: { kind: 'launch' },
      });
      if (tab?.kind !== 'session' || tab.unconfirmedStart?.kind !== 'launch')
        throw new Error('missing retry');
      const { request } = tab.unconfirmedStart;
      pty.create.mockResolvedValueOnce({
        ok: true,
        session: liveSession(id, 'recovered'),
      });
      await act(async () => {
        expect(await view.result.current.launch(request)).toBe(true);
      });
      expect(pty.create.mock.calls[1][0].durableSessionId).toBe(id);
      expect(view.result.current.projects[0].tabs).toHaveLength(2);
      expect(view.result.current.projects[0].tabs[1]).toMatchObject({
        sessionId: 'recovered',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('admits the next reopen after a ledger timeout', async () => {
    const { view, pty } = await mountedWorkspace([liveSession(DURABLE, PTY)]);
    vi.useFakeTimers();
    try {
      pty.closedSessions
        .mockClear()
        .mockImplementationOnce(
          unansweredBridgeCall('pty:closed-sessions', 50)
        );
      await act(async () => {
        expect(view.result.current.reopenLastClosedSession()).toBe(true);
        expect(view.result.current.reopenLastClosedSession()).toBe(true);
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(pty.closedSessions).toHaveBeenCalledTimes(2);
      expect(view.result.current.error).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reconciles a lost start reply without duplicating the Agent', async () => {
    const { view, pty } = await mountedWorkspace([liveSession(DURABLE, PTY)]);
    vi.useFakeTimers();
    try {
      pty.create.mockImplementationOnce(unansweredBridgeCall('pty:create', 50));
      pty.list.mockImplementationOnce(async () => [
        liveSession(pty.create.mock.calls[0][0].durableSessionId, 'new'),
      ]);
      await act(async () => {
        const result = view.result.current.launch({
          harness: 'claude',
          dir: REPO,
        });
        await vi.advanceTimersByTimeAsync(50);
        expect(await result).toBe(true);
      });
      expect(view.result.current.projects[0].tabs).toHaveLength(2);
      expect(pty.create).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['launch', 'resume'] as const)(
    'keeps a single durable identity across an unanswered %s and retry',
    async mode => {
      const { view, pty, emit } = await mountedWorkspace([
        liveSession(DURABLE, PTY, { harnessSessionId: 'conversation' }),
      ]);
      const tabId = view.result.current.activeTab!.id;
      if (mode === 'resume')
        act(() =>
          emit('exit', {
            id: PTY,
            durableSessionId: DURABLE,
            exitCode: 0,
            exitSignal: null,
          })
        );
      vi.useFakeTimers();
      try {
        pty.create
          .mockImplementationOnce(unansweredBridgeCall('pty:create', 50))
          .mockImplementationOnce(async options => ({
            ok: true,
            session: liveSession(options.durableSessionId, 'new'),
          }));
        pty.list.mockResolvedValueOnce([]);
        const ask = () =>
          mode === 'launch'
            ? view.result.current.launch({ harness: 'claude', dir: REPO })
            : view.result.current.resumeTab(tabId);
        await act(async () => {
          const result = ask();
          await vi.advanceTimersByTimeAsync(50);
          expect(await result).toBe(false);
        });
        expect(view.result.current.error).not.toContain('bridge-timeout');
        const id = pty.create.mock.calls[0][0].durableSessionId;
        expect(
          view.result.current.projects[0].tabs.find(
            tab => tab.kind === 'session' && tab.durableSessionId === id
          )
        ).toMatchObject({
          durableSessionId: id,
          unconfirmedStart: { kind: mode },
        });
        await act(async () => {
          expect(await ask()).toBe(true);
        });
        expect(pty.create.mock.calls[1][0].durableSessionId).toBe(id);
        expect(
          view.result.current.projects[0].tabs.find(
            tab => tab.kind === 'session' && tab.durableSessionId === id
          )
        ).toMatchObject({
          sessionId: 'new',
          durableSessionId: id,
        });
        expect(view.result.current.projects[0].tabs).toHaveLength(
          mode === 'launch' ? 2 : 1
        );
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('lets a late broadcast claim an unanswered start', async () => {
    const { view, pty, emit } = await mountedWorkspace([
      liveSession(DURABLE, PTY),
    ]);
    vi.useFakeTimers();
    try {
      pty.create.mockImplementationOnce(unansweredBridgeCall('pty:create', 50));
      await act(async () => {
        const result = view.result.current.launch({
          harness: 'shell',
          dir: REPO,
        });
        await vi.advanceTimersByTimeAsync(50);
        await result;
      });
      const id = pty.create.mock.calls[0][0].durableSessionId;
      act(() => emit('start', liveSession(id, 'new')));
      expect(view.result.current.projects[0].tabs).toHaveLength(2);
      expect(
        view.result.current.projects[0].tabs.find(
          tab => tab.kind === 'session' && tab.durableSessionId === id
        )
      ).toMatchObject({
        sessionId: 'new',
        unconfirmedStart: undefined,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['change', 'pause'])(
    'explains busy closes and releases the hold after an unanswered %s',
    async which => {
      const { view, pty } = await mountedWorkspace([
        liveSession(DURABLE, PTY, { harnessSessionId: 'conversation' }),
      ]);
      const tabId = view.result.current.activeTab!.id;
      vi.useFakeTimers();
      try {
        pty.changeModel.mockImplementationOnce(
          unansweredBridgeCall('pty:change-model', 50)
        );
        pty.pauseSessions.mockImplementationOnce(
          unansweredBridgeCall('pty:pause-sessions', 50)
        );
        await act(async () => {
          const result =
            which === 'change'
              ? view.result.current.changeSessionModel(tabId, {
                  model: 'other',
                })
              : view.result.current.pauseProject(REPO);
          const failure = expect(result).rejects.toThrow();
          expect(view.result.current.closeBlocked(tabId)).toBeTruthy();
          expect(await view.result.current.closeTab(tabId)).toMatchObject({
            kind: 'noop',
            reason: expect.any(String),
          });
          await vi.advanceTimersByTimeAsync(50);
          await failure;
        });
        expect(view.result.current.closeBlocked(tabId)).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    }
  );
});

it('reports a failed Project resolution without claiming an open', async () => {
  const { view } = await mountedWorkspace([liveSession(DURABLE, PTY)]);
  const before = view.result.current.projects;
  Object.assign(window.electron!, {
    projects: { resolve: vi.fn().mockRejectedValue(new Error('offline')) },
  });
  await act(async () => {
    expect(
      await view.result.current.openProject('/p', { source: 'recent' })
    ).toBe(false);
  });
  expect(view.result.current.projects).toBe(before);
  expect(view.result.current.error).toBeTruthy();
});
