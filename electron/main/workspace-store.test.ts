import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import {
  JsonStoreRecoveryError,
  jsonStoreRecoveryState,
} from './atomic-json-file';
import * as os from 'os';
import * as path from 'path';
import {
  mergeHarnessIdentities,
  validWorkspaceLayout,
  mergeSessionRoadmapAssignments,
  WorkspaceStore,
  WorkspaceStoreTimeoutError,
  WorkspaceSaveHealth,
  workspaceSaveRetryDelayMs,
} from './workspace-store';

// This suite runs in Node, so importing the real `electron` package would run
// its installer shim: it reads `node_modules/electron/path.txt`, and when that
// file is briefly absent — which it is every time a sibling agent worktree
// re-links Electron — it tries to DOWNLOAD Electron and then throws "Electron
// failed to install correctly". Nothing here wants the binary's path, only the
// pure logic under test, so the module is stood down rather than resolved
// (BUG-057). The four suites that need `app` already mock it with a body.
vi.mock('electron', () => ({}));

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map(root => fs.promises.rm(root, { recursive: true, force: true }))
  );
});

describe('WorkspaceStore', () => {
  it('quarantines malformed layouts, preserving a failed repair before restoring the previous generation', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exawatt-workspace-'));
    roots.push(root);
    const file = path.join(root, 'workspace.json');
    const store = new WorkspaceStore(file);
    const good = { v: 1, initiatives: [{ dir: '/a', tabs: [] }] };
    await store.save(good);
    await store.save({ v: 7, projects: [] });
    const damaged = JSON.stringify({ v: 7, projects: [{}] });
    fs.writeFileSync(file, damaged);
    await expect(store.load()).rejects.toThrow(/needs recovery/);
    const repair = JSON.stringify({
      v: 7,
      projects: [{ dir: '/a', tabs: [null] }],
    });
    fs.writeFileSync(file, repair);
    expect(jsonStoreRecoveryState(file, validWorkspaceLayout).canRestore).toBe(
      true
    );
    await store.recover('restore');
    expect(await store.load()).toEqual(good);
    const evidence = fs
      .readdirSync(root)
      .filter(name => name.includes('.corrupt-'));
    expect(
      evidence
        .map(name => fs.readFileSync(path.join(root, name), 'utf8'))
        .sort()
    ).toEqual([damaged, repair].sort());
  });

  it('leaves a future layout in place on load and refuses to checkpoint over it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exawatt-workspace-'));
    roots.push(root);
    const file = path.join(root, 'workspace.json');
    const store = new WorkspaceStore(file);
    const future = JSON.stringify({ v: 99, newShape: true });
    fs.writeFileSync(file, future);
    await expect(store.load()).rejects.toThrow(/newer version/);
    await expect(store.save({ v: 7, projects: [] })).rejects.toThrow(
      /newer version/
    );
    expect(fs.readFileSync(file, 'utf8')).toBe(future);
    expect(fs.readdirSync(root)).toEqual(['workspace.json']);
  });

  it('persists overlapping saves in invocation order with private permissions', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'exawatt-workspace-')
    );
    roots.push(root);
    const file = path.join(root, 'workspace.json');
    const store = new WorkspaceStore(file);

    const older = store.save({
      v: 7,
      projects: [],
      revision: 1,
      payload: 'x'.repeat(2_000_000),
    });
    const newer = store.save({ v: 7, projects: [], revision: 2 });
    const loaded = store.load();
    await Promise.all([older, newer]);

    await expect(loaded).resolves.toEqual({ v: 7, projects: [], revision: 2 });
    expect((await fs.promises.stat(file)).mode & 0o777).toBe(0o600);
    expect(
      (await fs.promises.readdir(root)).some(name => name.includes('.tmp-'))
    ).toBe(false);
  });
});

/**
 * ENG-027 W1 review fixes (finding 4): when no renderer owns workspace state
 * at quit (scope-gated tenant, /settings, Fleet altitude), main merges the
 * settled harness identities into the persisted store itself. The merge must
 * touch only `projects[].tabs[].harnessSessionId`, defensively.
 */
describe('mergeHarnessIdentities', () => {
  const live = new Map([
    ['durable-a', 'harness-a-new'],
    ['durable-b', 'harness-b'],
  ]);

  it('updates stale harness ids and reports change', () => {
    const state = {
      version: 3,
      projects: [
        {
          tabs: [
            {
              durableSessionId: 'durable-a',
              harnessSessionId: 'harness-a-old',
            },
            { durableSessionId: 'durable-b', harnessSessionId: 'harness-b' },
          ],
        },
      ],
    };
    expect(mergeHarnessIdentities(state, live)).toBe(true);
    expect(state.projects[0].tabs[0].harnessSessionId).toBe('harness-a-new');
    expect(state.projects[0].tabs[1].harnessSessionId).toBe('harness-b');
  });

  it('fills a missing harness id for a live durable session', () => {
    const state = {
      projects: [{ tabs: [{ durableSessionId: 'durable-b' }] }],
    };
    expect(mergeHarnessIdentities(state, live)).toBe(true);
    expect(
      (state.projects[0].tabs[0] as { harnessSessionId?: string })
        .harnessSessionId
    ).toBe('harness-b');
  });

  it('reports no change when identities already match or nothing maps', () => {
    const state = {
      projects: [
        {
          tabs: [
            { durableSessionId: 'durable-b', harnessSessionId: 'harness-b' },
            { durableSessionId: 'durable-unknown', harnessSessionId: 'x' },
          ],
        },
      ],
    };
    expect(mergeHarnessIdentities(state, live)).toBe(false);
    expect(state.projects[0].tabs[1].harnessSessionId).toBe('x');
  });

  it('tolerates every malformed shape without throwing', () => {
    expect(mergeHarnessIdentities(null, live)).toBe(false);
    expect(mergeHarnessIdentities('junk', live)).toBe(false);
    expect(mergeHarnessIdentities({}, live)).toBe(false);
    expect(mergeHarnessIdentities({ projects: 'junk' }, live)).toBe(false);
    expect(
      mergeHarnessIdentities({ projects: [null, { tabs: 'junk' }] }, live)
    ).toBe(false);
    expect(
      mergeHarnessIdentities(
        { projects: [{ tabs: [null, { durableSessionId: 7 }] }] },
        live
      )
    ).toBe(false);
  });

  it('preserves everything else of the renderer-owned shape', () => {
    const state = {
      version: 3,
      activeProjectId: 'p1',
      projects: [
        {
          id: 'p1',
          layout: { split: 0.4 },
          tabs: [
            {
              durableSessionId: 'durable-a',
              harnessSessionId: 'stale',
              title: 'keep me',
            },
          ],
        },
      ],
    };
    mergeHarnessIdentities(state, live);
    expect(state.version).toBe(3);
    expect(state.activeProjectId).toBe('p1');
    expect(state.projects[0].layout).toEqual({ split: 0.4 });
    expect(state.projects[0].tabs[0].title).toBe('keep me');
  });
});

describe('main-owned roadmap assignment checkpoint', () => {
  it('corrects stale window metadata by durable Session identity without inventing unknown assignments', () => {
    const state = {
      projects: [
        {
          tabs: [
            { durableSessionId: 'known', roadmapItemId: 'old' },
            {
              durableSessionId: 'paused-no-runtime',
              roadmapItemId: 'preserved',
            },
          ],
        },
      ],
    };
    const source = [{ durableSessionId: 'known', roadmapItemId: 'chosen' }];
    expect(mergeSessionRoadmapAssignments(state, source)).toBe(true);
    expect(state.projects[0].tabs.map(tab => tab.roadmapItemId)).toEqual([
      'chosen',
      'preserved',
    ]);
    expect(mergeSessionRoadmapAssignments(state, source)).toBe(false);
    expect(
      mergeSessionRoadmapAssignments(state, [
        { ...source[0], roadmapItemId: null },
      ])
    ).toBe(true);
    expect(state.projects[0].tabs[0].roadmapItemId).toBeNull();
  });
});

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>(accept => {
    resolve = accept;
  });
  return { promise, resolve };
}

describe('workspace queue and save health', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('releases the queue and fences a timed-out migration before it can replace a newer save', async () => {
    vi.useFakeTimers();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exawatt-queue-'));
    roots.push(root);
    const file = path.join(root, 'workspace.json');
    fs.writeFileSync(file, '{"v":7,"projects":[],"revision":0}');
    const held = deferred<boolean>();
    const started = deferred<void>();
    const settled = deferred<void>();
    const record = vi.fn((event: string) => {
      if (event === 'workspace.queue-late-settle') settled.resolve();
    });
    const store = new WorkspaceStore(file, { linkTimeoutMs: 25, record });
    const answer = expect(
      store.load(() => {
        started.resolve();
        return held.promise;
      })
    ).rejects.toBeInstanceOf(WorkspaceStoreTimeoutError);
    await started.promise;
    const newer = store.save({ v: 7, projects: [], revision: 1 });
    await vi.advanceTimersByTimeAsync(25);
    await answer;
    await newer;
    held.resolve(true);
    await settled.promise;
    expect(record).toHaveBeenCalledWith('workspace.queue-timeout', {
      operation: 'load',
      timeoutMs: 25,
    });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      v: 7,
      projects: [],
      revision: 1,
    });
    expect(JSON.parse(fs.readFileSync(file + '.last-good', 'utf8'))).toEqual({
      v: 7,
      projects: [],
      revision: 0,
    });
  });

  function saves(save: (state: unknown) => Promise<void>) {
    const options = {
      save,
      record: vi.fn(),
      onSaved: vi.fn(),
      onChange: vi.fn(),
      now: () => 100,
    };
    return { health: new WorkspaceSaveHealth(options), ...options };
  }

  it('reports and retries the most recent failed save until it reaches disk', async () => {
    vi.useFakeTimers();
    const failure = Object.assign(new Error(), { code: 'ENOSPC' });
    const save = vi
      .fn(async () => {})
      .mockRejectedValueOnce(failure)
      .mockRejectedValueOnce(failure);
    const { health, record, onSaved, onChange } = saves(save);
    await expect(health.save('old')).rejects.toBe(failure);
    expect(health.failure()).toEqual({ since: 100, attempts: 1 });
    expect(record).toHaveBeenCalledWith('workspace.save-failed', {
      code: 'ENOSPC',
      attempt: 1,
    });
    await expect(health.save('new')).rejects.toBe(failure);
    expect(health.failure()?.attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(workspaceSaveRetryDelayMs(2));
    expect(save.mock.calls).toEqual([['old'], ['new'], ['new']]);
    expect(onSaved).toHaveBeenCalledWith('new');
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(health.failure()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not retry over an explicit recovery or a newer successful save', async () => {
    vi.useFakeTimers();
    const save = vi
      .fn(async () => {})
      .mockRejectedValueOnce(new Error())
      .mockRejectedValueOnce(new JsonStoreRecoveryError('workspace.json'));
    const { health } = saves(save);
    await expect(health.save('old')).rejects.toThrow();
    await expect(health.save('damaged')).rejects.toThrow();
    expect(health.failure()?.attempts).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
    health.reset();
    expect(health.failure()).toBeNull();
    await health.save('new');
    expect(vi.getTimerCount()).toBe(0);
  });
});
