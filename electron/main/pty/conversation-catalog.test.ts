import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  ClaudeConversationAdapter,
  CodexConversationAdapter,
  GrokConversationAdapter,
  OpenCodeConversationAdapter,
  parseGrokSessionSummary,
  parseOpencodeSessionList,
  ProjectSessionConversationAdapter,
  RecentConversationCatalog,
  redactHostedSummaryText,
  type ConversationCatalogAdapter,
  type ConversationDraft,
  nativeHistoryAdapter,
} from './conversation-catalog';
import {
  __resetMainAnalyticsForTests,
  drainMainAnalyticsEvents,
} from '../analytics-bridge';
import { AGENT_HARNESSES, encodeGrokCwdDirname } from '@exawatt/core';
import {
  COMMUNITY_DISTRIBUTION,
  type DistributionContractV2,
} from '@exawatt/core/distribution';
import type { ClosedSessionEntry } from '@exawatt/core/desktop-bridge';

const OFFICIAL_SUMMARY_DISTRIBUTION = {
  ...COMMUNITY_DISTRIBUTION,
  account: {
    supabaseUrl: 'https://account.example.test',
    supabaseAnonKey: 'public-test-key',
    recoveryOrigin: 'https://app.example.test',
  },
  enrichment: {
    ...COMMUNITY_DISTRIBUTION.enrichment,
    conversationSummaries: {
      url: 'https://example.test/summarize',
      protocolVersion: 1,
    },
  },
} satisfies DistributionContractV2;

function serviceResponse(body: unknown, status = 200): Response {
  if (status >= 400) {
    return Response.json(
      {
        schemaVersion: 1,
        type: 'https://exawatt.ai/problems/test-refusal',
        title: 'Test service refusal',
        status,
        code: 'test_refusal',
        retryable: status >= 500,
      },
      {
        status,
        headers: {
          'content-type': 'application/problem+json',
          'Exawatt-Service-Version': '1',
        },
      }
    );
  }
  return Response.json(body, {
    status,
    headers: { 'Exawatt-Service-Version': '1' },
  });
}

const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    roots
      .splice(0)
      .map(root => fs.promises.rm(root, { recursive: true, force: true }))
  );
});

async function temporaryRoot(name: string) {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), name));
  roots.push(root);
  return root;
}

describe('native history readers (ENG-003 S5.1)', () => {
  it('give every declared harness a reader that serves exactly that harness', () => {
    for (const harness of AGENT_HARNESSES) {
      expect(nativeHistoryAdapter(harness).harnesses).toEqual([harness]);
    }
  });
});

describe('RecentConversationCatalog', () => {
  it('filters Codex envelopes and keeps exact IDs with useful short text', async () => {
    const root = await temporaryRoot('exawatt-conversation-codex-');
    const cwd = await temporaryRoot('exawatt-cortex-ehr-');
    await fs.promises.writeFile(
      path.join(root, 'rollout.jsonl'),
      [
        JSON.stringify({
          type: 'session_meta',
          payload: {
            session_id: '11111111-1111-4111-8111-111111111111',
            cwd,
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            role: 'user',
            content: [{ text: '# AGENTS.md instructions for /projects' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            role: 'user',
            content: [{ text: 'Build client-side de-identification' }],
          },
        }),
      ].join('\n')
    );

    const rows = await new RecentConversationCatalog({
      adapters: [new CodexConversationAdapter(root)],
    }).list(cwd);

    expect(rows).toMatchObject([
      {
        id: '11111111-1111-4111-8111-111111111111',
        harness: 'codex',
        title: 'Build client-side de-identification',
        titleSource: 'fallback',
        needsSummary: true,
      },
    ]);
  });

  it('includes nested Project work and excludes a neighboring directory', async () => {
    const sessionsRoot = await temporaryRoot(
      'exawatt-conversation-project-scope-'
    );
    const projectRoot = await temporaryRoot('exawatt-project-root-');
    const nested = path.join(projectRoot, 'packages', 'app');
    const neighbor = `${projectRoot}-other`;
    await fs.promises.mkdir(nested, { recursive: true });
    await fs.promises.mkdir(neighbor, { recursive: true });
    const writeRollout = async (name: string, cwd: string) =>
      fs.promises.writeFile(
        path.join(sessionsRoot, name),
        [
          JSON.stringify({
            type: 'session_meta',
            payload: { session_id: name, cwd },
          }),
          JSON.stringify({
            type: 'response_item',
            payload: { role: 'user', content: 'Scoped task' },
          }),
        ].join('\n')
      );
    await writeRollout('nested.jsonl', nested);
    await writeRollout('neighbor.jsonl', neighbor);

    const rows = await new CodexConversationAdapter(sessionsRoot).list(
      projectRoot
    );

    expect(rows.map(row => row.id)).toEqual(['nested.jsonl']);
    expect(rows[0].cwd).toBe(await fs.promises.realpath(nested));
  });

  it('uses Claude native titles and preserves the full provider ID', async () => {
    const root = await temporaryRoot('exawatt-conversation-claude-');
    const cwd = await temporaryRoot('exawatt-claude-project-');
    const worktree = path.join(cwd, '.worktrees', 'privacy-pass');
    await fs.promises.mkdir(worktree, { recursive: true });
    const project = path.join(root, cwd.replace(/[^a-zA-Z0-9_-]/g, '-'));
    const worktreeProject = path.join(
      root,
      worktree.replace(/[^a-zA-Z0-9_-]/g, '-')
    );
    await fs.promises.mkdir(project);
    await fs.promises.mkdir(worktreeProject);
    await fs.promises.writeFile(
      path.join(project, 'sessions-index.json'),
      JSON.stringify({
        entries: [
          {
            sessionId: '6e3a2161-9d9c-445e-85a4-cca87896b071',
            projectPath: cwd,
            summary: 'client-side-deidentification-mmhc',
            firstPrompt: 'Move protected health information out of the client',
            created: '2026-07-20T10:00:00Z',
            modified: '2026-07-21T10:00:00Z',
          },
        ],
      })
    );
    await fs.promises.writeFile(
      path.join(worktreeProject, 'sessions-index.json'),
      JSON.stringify({
        entries: [
          {
            sessionId: 'worktree-session-id',
            projectPath: worktree,
            summary: 'privacy-worktree-follow-up',
            firstPrompt: 'Continue the privacy worktree pass',
            created: '2026-07-21T11:00:00Z',
            modified: '2026-07-21T12:00:00Z',
          },
        ],
      })
    );

    const rows = await new ClaudeConversationAdapter(root, async () => [
      cwd,
      worktree,
    ]).list(cwd);
    expect(rows.find(row => row.id.startsWith('6e3a'))).toMatchObject({
      id: '6e3a2161-9d9c-445e-85a4-cca87896b071',
      title: 'client-side-deidentification-mmhc',
      titleSource: 'native',
      needsSummary: false,
    });
    expect(rows.find(row => row.id === 'worktree-session-id')).toMatchObject({
      id: 'worktree-session-id',
      title: 'privacy-worktree-follow-up',
    });
  });

  it('caches generated labels by harness identity and file fingerprint', async () => {
    const cacheRoot = await temporaryRoot('exawatt-conversation-cache-');
    const cacheFile = path.join(cacheRoot, 'summaries.json');
    const draft: ConversationDraft = {
      id: 'provider-id',
      harness: 'codex',
      cwd: '/project',
      startedAt: 1,
      updatedAt: 2,
      title: 'Long raw operator prompt',
      description: 'Long raw operator prompt',
      titleSource: 'fallback',
      needsSummary: true,
      providerSessionId: 'provider-id',
      continuation: { kind: 'provider' },
      fingerprint: '2:100',
      summaryInput: ['Long raw operator prompt'],
      providerIdentity: 'provider-id',
      correlationKey: 'codex:long raw operator prompt',
    };
    const adapter: ConversationCatalogAdapter = {
      harnesses: ['codex'],
      list: vi.fn(async () => [draft]),
    };
    const fetchMock = vi.fn<typeof fetch>(async () =>
      serviceResponse({
        schemaVersion: 1,
        conversations: [
          {
            key: 'codex:provider-id',
            title: 'Cortex Intake Refactor',
            summary:
              'Refactor the patient intake flow and verify consent boundaries.',
          },
        ],
      })
    );
    const catalog = new RecentConversationCatalog({
      distribution: OFFICIAL_SUMMARY_DISTRIBUTION,
      adapters: [adapter],
      cacheFile,
      fetch: fetchMock,
    });

    const rows = await catalog.enrich('/project', 'signed-in-token');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.test/summarize',
      expect.objectContaining({ method: 'POST' })
    );
    const [, requestInit] = fetchMock.mock.calls[0];
    expect(
      new Headers(requestInit?.headers).get('Exawatt-Service-Version')
    ).toBe('1');
    expect(JSON.parse(String(requestInit?.body))).toMatchObject({
      schemaVersion: 1,
    });
    expect(rows[0]).toMatchObject({
      title: 'Cortex Intake Refactor',
      titleSource: 'generated',
      needsSummary: false,
    });
    expect((await fs.promises.stat(cacheFile)).mode & 0o777).toBe(0o600);
    await expect(catalog.list('/project')).resolves.toMatchObject([
      { title: 'Cortex Intake Refactor' },
    ]);
  });

  it('returns the local catalog before auth when summaries are not configured', async () => {
    const draft: ConversationDraft = {
      id: 'community-provider-id',
      harness: 'codex',
      cwd: '/project',
      startedAt: 1,
      updatedAt: 2,
      title: 'Local provider title',
      description: 'Local provider title',
      titleSource: 'fallback',
      needsSummary: true,
      providerSessionId: 'community-provider-id',
      continuation: { kind: 'provider' },
      fingerprint: '2:100',
      summaryInput: ['Private local prompt'],
      providerIdentity: 'community-provider-id',
      correlationKey: 'codex:private local prompt',
    };
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new Error('community summaries attempted network I/O');
    });
    const catalog = new RecentConversationCatalog({
      distribution: COMMUNITY_DISTRIBUTION,
      adapters: [{ harnesses: ['codex'], list: async () => [draft] }],
      fetch: fetchMock,
    });

    await expect(catalog.enrich('/project', '')).resolves.toMatchObject([
      {
        title: 'Local provider title',
        needsSummary: true,
      },
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // ENG-030 OS1.5 / decision `0031`: the Settings switch must PREVENT the
  // hosted call, and must do so on the next call, not the next launch.
  it('never reaches the summary endpoint once the operator switches summaries off', async () => {
    const cacheRoot = await temporaryRoot('exawatt-conversation-off-');
    const draft: ConversationDraft = {
      id: 'provider-id',
      harness: 'codex',
      cwd: '/project',
      startedAt: 1,
      updatedAt: 2,
      title: 'Long raw operator prompt',
      description: 'Long raw operator prompt',
      titleSource: 'fallback',
      needsSummary: true,
      providerSessionId: 'provider-id',
      continuation: { kind: 'provider' },
      fingerprint: '2:100',
      summaryInput: ['Long raw operator prompt'],
      providerIdentity: 'provider-id',
      correlationKey: 'codex:long raw operator prompt',
    };
    const fetchMock = vi.fn<typeof fetch>(async () =>
      serviceResponse({
        schemaVersion: 1,
        conversations: [
          {
            key: 'codex:provider-id',
            title: 'Cortex Intake Refactor',
            summary:
              'Refactor the patient intake flow and verify consent boundaries.',
          },
        ],
      })
    );
    let hosted = true;
    const catalog = new RecentConversationCatalog({
      adapters: [{ harnesses: ['codex'], list: vi.fn(async () => [draft]) }],
      cacheFile: path.join(cacheRoot, 'summaries.json'),
      fetch: fetchMock,
      summaryEndpoint: 'https://example.test/summarize',
      hostedSummariesEnabled: () => hosted,
    });

    await expect(
      catalog.enrich('/project', 'signed-in-token')
    ).resolves.toMatchObject([{ title: 'Cortex Intake Refactor' }]);
    expect(fetchMock).toHaveBeenCalledOnce();

    hosted = false;
    catalog.invalidate();
    await expect(catalog.enrich('/project', 'signed-in-token')).rejects.toThrow(
      /disabled in Settings/
    );
    expect(fetchMock).toHaveBeenCalledOnce();

    // The private cache written while it was on survives, and the local list
    // stays useful with the feature off.
    await expect(catalog.list('/project')).resolves.toMatchObject([
      { title: 'Cortex Intake Refactor', needsSummary: false },
    ]);
  });

  // ENG-030 OS1.5b: a genuine enrich attempt that fails is counted through
  // the main-process analytics bridge — and a refusal caused by the
  // operator's own switch is not a failure and never queues an event.
  it('counts a failed summary attempt, but never a disabled feature', async () => {
    __resetMainAnalyticsForTests();
    const cacheRoot = await temporaryRoot('exawatt-conversation-analytics-');
    const draft: ConversationDraft = {
      id: 'provider-id',
      harness: 'codex',
      cwd: '/project',
      startedAt: 1,
      updatedAt: 2,
      title: 'Long raw operator prompt',
      description: 'Long raw operator prompt',
      titleSource: 'fallback',
      needsSummary: true,
      providerSessionId: 'provider-id',
      continuation: { kind: 'provider' },
      fingerprint: '2:100',
      summaryInput: ['Long raw operator prompt'],
      providerIdentity: 'provider-id',
      correlationKey: 'codex:long raw operator prompt',
    };
    const fetchMock = vi.fn<typeof fetch>(async () =>
      serviceResponse({ error: 'overloaded' }, 503)
    );
    let hosted = true;
    const catalog = new RecentConversationCatalog({
      adapters: [{ harnesses: ['codex'], list: vi.fn(async () => [draft]) }],
      cacheFile: path.join(cacheRoot, 'summaries.json'),
      fetch: fetchMock,
      summaryEndpoint: 'https://example.test/summarize',
      hostedSummariesEnabled: () => hosted,
    });

    await expect(catalog.enrich('/project', 'signed-in-token')).rejects.toThrow(
      '503'
    );
    expect(drainMainAnalyticsEvents()).toEqual([
      {
        name: 'hosted_call_failed',
        service: 'conversation_summary',
        failure: null,
        statusCode: 503,
      },
    ]);

    hosted = false;
    catalog.invalidate();
    await expect(catalog.enrich('/project', 'signed-in-token')).rejects.toThrow(
      /disabled in Settings/
    );
    expect(drainMainAnalyticsEvents()).toEqual([]);

    hosted = true;
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    catalog.invalidate();
    await expect(
      catalog.enrich('/project', 'signed-in-token')
    ).rejects.toMatchObject({
      reason: 'transport',
      stage: 'sending',
      status: null,
    });
    expect(drainMainAnalyticsEvents()).toEqual([
      {
        name: 'hosted_call_failed',
        service: 'conversation_summary',
        failure: 'network',
        statusCode: null,
      },
    ]);
  });

  it('refuses generated narration and overlong cached labels at the desktop boundary', async () => {
    const cacheRoot = await temporaryRoot('exawatt-conversation-cache-');
    const cacheFile = path.join(cacheRoot, 'summaries.json');
    const draft: ConversationDraft = {
      id: 'provider-id',
      harness: 'codex',
      cwd: '/project',
      startedAt: 1,
      updatedAt: 2,
      title: "I'm going to give you a call transcript…",
      description: 'Verify E&M codes use AMA guidelines',
      titleSource: 'fallback',
      needsSummary: true,
      providerSessionId: 'provider-id',
      continuation: { kind: 'provider' },
      fingerprint: '2:100',
      summaryInput: ['Call transcript', 'Verify the E&M guidance'],
      providerIdentity: 'provider-id',
      correlationKey: 'codex:call transcript',
    };
    const catalog = new RecentConversationCatalog({
      adapters: [{ harnesses: ['codex'], list: vi.fn(async () => [draft]) }],
      cacheFile,
      fetch: vi.fn<typeof fetch>(async () =>
        serviceResponse({
          schemaVersion: 1,
          conversations: [
            {
              key: 'codex:provider-id',
              title: 'Verify E&M billing guidance',
              summary: "Based on my exploration, here's what I found",
            },
          ],
        })
      ),
      summaryEndpoint: 'https://example.test/summarize',
    });

    await expect(
      catalog.enrich('/project', 'signed-in-token')
    ).resolves.toEqual([
      expect.objectContaining({
        title: 'Verify E&M codes use AMA guidelines',
        description: 'Verify E&M codes use AMA guidelines',
        titleSource: 'fallback',
        needsSummary: true,
      }),
    ]);
    await expect(fs.promises.readFile(cacheFile, 'utf8')).resolves.toBe('{}');

    await fs.promises.writeFile(
      cacheFile,
      JSON.stringify({
        'codex:provider-id': {
          fingerprint: draft.fingerprint,
          title: 'Verify all E&M codes against the AMA guidelines',
          description: 'Verify E&M codes use AMA guidelines',
        },
      })
    );
    await expect(catalog.list('/project')).resolves.toEqual([
      expect.objectContaining({
        title: 'Verify E&M codes use AMA guidelines',
        description: 'Verify E&M codes use AMA guidelines',
        titleSource: 'fallback',
        needsSummary: true,
      }),
    ]);
  });

  it('replaces provider narration previews with the durable operator goal', async () => {
    const draft: ConversationDraft = {
      id: 'provider-id',
      harness: 'codex',
      cwd: '/project',
      startedAt: 1,
      updatedAt: 2,
      title: 'Voting shipped to production',
      description: "Based on my exploration, here's what I found:",
      titleSource: 'native',
      needsSummary: false,
      providerSessionId: 'provider-id',
      continuation: { kind: 'provider' },
      fingerprint: '2:100',
      summaryInput: [
        'Implement the voting project. Make it look subtle and tasteful.',
        "Based on my exploration, here's what I found:",
      ],
      providerIdentity: 'provider-id',
      correlationKey: 'codex:implement the voting project',
    };
    const catalog = new RecentConversationCatalog({
      adapters: [{ harnesses: ['codex'], list: vi.fn(async () => [draft]) }],
    });

    await expect(catalog.list('/project')).resolves.toEqual([
      expect.objectContaining({
        title: 'Voting shipped to production',
        description:
          'Implement the voting project. Make it look subtle and tasteful.',
      }),
    ]);
  });

  it('queries the Codex thread index without walking rollout files', async () => {
    const sessionsRoot = await temporaryRoot('exawatt-index-sessions-');
    const projectRoot = await temporaryRoot('exawatt-index-project-');
    const nested = path.join(projectRoot, 'packages', 'ehr');
    await fs.promises.mkdir(nested, { recursive: true });
    const launchDirectory = await fs.promises.realpath(nested);
    const databaseFile = path.join(
      await temporaryRoot('exawatt-index-database-'),
      'state.sqlite'
    );
    const { DatabaseSync } =
      require('node:sqlite') as typeof import('node:sqlite');
    const database = new DatabaseSync(databaseFile);
    database.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, cwd TEXT NOT NULL, rollout_path TEXT NOT NULL,
        title TEXT NOT NULL, first_user_message TEXT NOT NULL,
        preview TEXT NOT NULL, created_at_ms INTEGER, updated_at_ms INTEGER,
        recency_at_ms INTEGER, archived INTEGER NOT NULL DEFAULT 0
      )
    `);
    database
      .prepare(`INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        'indexed-session-id',
        launchDirectory,
        path.join(sessionsRoot, 'missing.jsonl'),
        'Cortex Privacy Boundary',
        'Implement client-side de-identification',
        'Verify the privacy boundary',
        100,
        200,
        300,
        0
      );
    database.close();
    const readdir = vi.spyOn(fs.promises, 'readdir');

    const rows = await new CodexConversationAdapter(
      sessionsRoot,
      databaseFile,
      async () => [projectRoot]
    ).list(projectRoot);

    expect(rows).toMatchObject([
      {
        id: 'indexed-session-id',
        cwd: launchDirectory,
        title: 'Cortex Privacy Boundary',
        providerSessionId: 'indexed-session-id',
      },
    ]);
    expect(readdir).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent Project loads and supports explicit invalidation', async () => {
    const projectDir = await temporaryRoot('exawatt-catalog-cache-');
    const draft: ConversationDraft = {
      id: 'cached-provider',
      harness: 'codex',
      cwd: projectDir,
      startedAt: 1,
      updatedAt: 2,
      title: 'Cached Project row',
      description: null,
      titleSource: 'native',
      needsSummary: false,
      providerSessionId: 'cached-provider',
      continuation: { kind: 'provider' },
      fingerprint: 'cache-fingerprint',
      summaryInput: [],
      providerIdentity: 'cached-provider',
      correlationKey: null,
    };
    const adapter: ConversationCatalogAdapter = {
      harnesses: ['codex'],
      list: vi.fn(async () => [draft]),
    };
    const catalog = new RecentConversationCatalog({ adapters: [adapter] });

    await Promise.all([catalog.list(projectDir), catalog.list(projectDir)]);
    expect(adapter.list).toHaveBeenCalledTimes(1);
    catalog.invalidate(projectDir);
    await catalog.list(projectDir);
    expect(adapter.list).toHaveBeenCalledTimes(2);
  });

  it('does not let an invalidated in-flight load repopulate stale rows', async () => {
    const projectDir = await temporaryRoot('exawatt-catalog-race-');
    const row = (title: string): ConversationDraft => ({
      id: 'race-provider',
      harness: 'codex',
      cwd: projectDir,
      startedAt: 1,
      updatedAt: 2,
      title,
      description: null,
      titleSource: 'native',
      needsSummary: false,
      providerSessionId: 'race-provider',
      continuation: { kind: 'provider' },
      fingerprint: title,
      summaryInput: [],
      providerIdentity: 'race-provider',
      correlationKey: null,
    });
    let resolveStale!: (rows: ConversationDraft[]) => void;
    const stale = new Promise<ConversationDraft[]>(resolve => {
      resolveStale = resolve;
    });
    const adapter: ConversationCatalogAdapter = {
      harnesses: ['codex'],
      list: vi
        .fn()
        .mockImplementationOnce(() => stale)
        .mockResolvedValue([row('Fresh row')]),
    };
    const catalog = new RecentConversationCatalog({ adapters: [adapter] });

    const first = catalog.list(projectDir);
    await vi.waitFor(() => expect(adapter.list).toHaveBeenCalledTimes(1));
    catalog.invalidate(projectDir);
    await expect(catalog.list(projectDir)).resolves.toMatchObject([
      { title: 'Fresh row' },
    ]);
    resolveStale([row('Stale row')]);
    await first;
    await expect(catalog.list(projectDir)).resolves.toMatchObject([
      { title: 'Fresh row' },
    ]);
  });

  it('never reconciles two retained Sessions onto one provider identity', async () => {
    const projectDir = await temporaryRoot('exawatt-one-to-one-');
    const provider: ConversationDraft = {
      id: 'one-provider',
      harness: 'claude',
      cwd: projectDir,
      startedAt: 1,
      updatedAt: 1,
      title: 'Repeat this task',
      description: null,
      titleSource: 'fallback',
      needsSummary: true,
      providerSessionId: 'one-provider',
      continuation: { kind: 'provider' },
      fingerprint: 'provider',
      summaryInput: ['Repeat this task'],
      providerIdentity: 'one-provider',
      correlationKey: 'claude:repeat this task',
    };
    const adapters: ConversationCatalogAdapter[] = [
      { harnesses: ['claude'], list: vi.fn(async () => [provider]) },
      new ProjectSessionConversationAdapter(() =>
        ['retained-a', 'retained-b'].map((durableSessionId, index) => ({
          durableSessionId,
          title: 'Claude Code',
          goal: null,
          harness: 'claude',
          cwd: projectDir,
          projectDir,
          projectName: 'Project',
          harnessSessionId: null,
          initialTask: 'Repeat this task',
          closedAt: 10 + index,
        }))
      ),
    ];

    const rows = await new RecentConversationCatalog({ adapters }).list(
      projectDir
    );
    expect(rows).toHaveLength(3);
    expect(rows.find(row => row.id === 'one-provider')?.continuation).toEqual({
      kind: 'provider',
    });
  });

  it("titles a row nothing was said in with its Agent's name (BUG-117)", async () => {
    const projectDir = await temporaryRoot('exawatt-named-recents-');
    const closed = (
      durableSessionId: string,
      extra: Partial<ClosedSessionEntry> = {}
    ): ClosedSessionEntry => ({
      durableSessionId,
      title: 'Claude Code',
      goal: null,
      harness: 'claude',
      cwd: projectDir,
      projectDir,
      projectName: 'Project',
      harnessSessionId: null,
      initialTask: null,
      closedAt: 10,
      ...extra,
    });
    const provider: ConversationDraft = {
      id: 'codex-thread-1',
      harness: 'codex',
      cwd: projectDir,
      startedAt: 1,
      updatedAt: 5,
      title: 'Codex conversation',
      description: null,
      titleSource: 'fallback',
      needsSummary: false,
      providerSessionId: 'codex-thread-1',
      continuation: { kind: 'provider' },
      fingerprint: '5',
      summaryInput: [],
      providerIdentity: 'codex-thread-1',
      correlationKey: null,
    };
    const names = new Map([
      ['untitled', 'claude-1'],
      ['tasked', 'claude-2'],
      ['renamed', 'claude-3'],
      ['ran-codex', 'reviewer'],
    ]);
    const rows = await new RecentConversationCatalog({
      adapters: [
        { harnesses: ['codex'], list: vi.fn(async () => [provider]) },
        new ProjectSessionConversationAdapter(() => [
          closed('untitled'),
          closed('tasked', { initialTask: 'Fix the flaky test' }),
          closed('renamed', { title: 'Release prep', titleKind: 'operator' }),
          closed('never-named'),
        ]),
      ],
      agentNames: () => conversation =>
        names.get(
          conversation.durableSessionId ??
            (conversation.providerSessionId === 'codex-thread-1'
              ? 'ran-codex'
              : '')
        ) ?? null,
    }).list(projectDir);
    const row = (id: string) =>
      rows.find(candidate => candidate.id === id) ?? null;

    expect(row('untitled')).toMatchObject({
      title: 'claude-1',
      agentName: 'claude-1',
      harness: 'claude',
    });
    expect(row('tasked')).toMatchObject({
      title: 'Fix the flaky test',
      agentName: 'claude-2',
    });
    expect(row('renamed')).toMatchObject({
      title: 'Release prep',
      agentName: 'claude-3',
    });
    expect(row('never-named')).toMatchObject({
      title: 'Claude Code',
      agentName: null,
    });
    expect(row('codex-thread-1')).toMatchObject({
      title: 'reviewer',
      agentName: 'reviewer',
      harness: 'codex',
    });
  });

  it('redacts common credentials before hosted summary transport', () => {
    const raw =
      'authorization: Bearer secret-token-value password=hunter2 sk-ant-api03-longsecrettoken';
    const redacted = redactHostedSummaryText(raw);
    expect(redacted).not.toContain('secret-token-value');
    expect(redacted).not.toContain('hunter2');
    expect(redacted).not.toContain('longsecrettoken');
    expect(redacted).toContain('[REDACTED]');
  });

  it('merges Project Session history with provider history by exact identity', async () => {
    const projectDir = await temporaryRoot('exawatt-merged-project-');
    const otherProjectDir = await temporaryRoot('exawatt-other-project-');
    const providerDraft: ConversationDraft = {
      id: 'provider-id',
      harness: 'codex',
      cwd: projectDir,
      startedAt: 1,
      updatedAt: 10,
      title: 'Take a look at this project',
      description: 'Okay done',
      titleSource: 'fallback',
      needsSummary: true,
      providerSessionId: 'provider-id',
      continuation: { kind: 'provider' },
      fingerprint: '10:100',
      summaryInput: ['Take a look at this project', 'Okay done'],
      providerIdentity: 'provider-id',
      correlationKey: 'codex:take a look at this project',
    };
    const identitylessMatch: ConversationDraft = {
      id: 'provider-recovered-by-task',
      harness: 'claude',
      cwd: projectDir,
      startedAt: 2,
      updatedAt: 11,
      title: 'Restore the retained terminal history.',
      description: null,
      titleSource: 'fallback',
      needsSummary: true,
      providerSessionId: 'provider-recovered-by-task',
      continuation: { kind: 'provider' },
      fingerprint: '11:100',
      summaryInput: ['Restore the retained terminal history.'],
      providerIdentity: 'provider-recovered-by-task',
      correlationKey: 'claude:restore the retained terminal history.',
    };
    const provider: ConversationCatalogAdapter = {
      harnesses: ['claude', 'codex'],
      list: vi.fn(async () => [providerDraft, identitylessMatch]),
    };
    const sessions = new ProjectSessionConversationAdapter(() => [
      {
        durableSessionId: 'durable-with-provider',
        title: 'Codex',
        goal: 'Finalize website migration and App resubmit',
        harness: 'codex',
        cwd: projectDir,
        projectDir,
        projectName: 'Project',
        harnessSessionId: 'provider-id',
        initialTask: null,
        closedAt: 20,
      },
      {
        durableSessionId: 'durable-without-provider',
        title: 'Claude Code',
        goal: 'Recover the Project handoff',
        harness: 'claude',
        cwd: projectDir,
        projectDir,
        projectName: 'Project',
        harnessSessionId: null,
        initialTask: 'Restore the retained terminal history.',
        closedAt: 19,
      },
      {
        durableSessionId: 'different-project',
        title: 'Codex',
        goal: 'Do not include this',
        harness: 'codex',
        cwd: otherProjectDir,
        projectDir: otherProjectDir,
        projectName: 'Elsewhere',
        harnessSessionId: 'other-id',
        initialTask: null,
        closedAt: 30,
      },
    ]);

    const rows = await new RecentConversationCatalog({
      adapters: [provider, sessions],
    }).list(projectDir);

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      id: 'provider-id',
      title: 'Finalize website migration and App resubmit',
      continuation: {
        kind: 'exawatt-session',
        durableSessionId: 'durable-with-provider',
      },
    });
    expect(rows[1]).toMatchObject({
      id: 'provider-recovered-by-task',
      title: 'Recover the Project handoff',
      continuation: {
        kind: 'exawatt-session',
        durableSessionId: 'durable-without-provider',
      },
    });
  });

  it('keeps retained OpenCode Sessions in the source-agnostic Project history', async () => {
    const projectDir = await temporaryRoot('exawatt-opencode-project-');
    const sessions = new ProjectSessionConversationAdapter(() => [
      {
        durableSessionId: 'durable-opencode',
        title: 'OpenCode',
        goal: 'Verify provider routing',
        harness: 'opencode',
        cwd: projectDir,
        projectDir,
        projectName: 'Project',
        harnessSessionId: 'ses_opencode_exact',
        initialTask: 'Route this through the selected provider.',
        closedAt: 20,
      },
    ]);

    const rows = await new RecentConversationCatalog({
      adapters: [sessions],
    }).listForHarness('opencode', projectDir);

    expect(rows).toEqual([
      expect.objectContaining({
        id: 'ses_opencode_exact',
        harness: 'opencode',
        continuation: {
          kind: 'exawatt-session',
          durableSessionId: 'durable-opencode',
        },
      }),
    ]);
  });

  it('accepts only bounded, non-narrative native OpenCode titles', async () => {
    const projectDir = await temporaryRoot('exawatt-opencode-native-project-');
    const binDir = await temporaryRoot('exawatt-opencode-native-bin-');
    const fakeShell = path.join(binDir, 'fake-shell');
    const sessionRows = [
      {
        id: 'ses_valid_title',
        title: '  Verify\tprovider   routing  ',
        directory: projectDir,
        created: 10,
        updated: 20,
      },
      {
        id: 'ses_long_title',
        title: 'x'.repeat(73),
        directory: projectDir,
        created: 11,
        updated: 21,
      },
      {
        id: 'ses_narrative_title',
        title: 'I am reviewing the provider routing implementation',
        directory: projectDir,
        created: 12,
        updated: 22,
      },
    ];
    await fs.promises.writeFile(
      fakeShell,
      `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(sessionRows)}'\n`,
      'utf8'
    );
    await fs.promises.chmod(fakeShell, 0o755);

    const rows = await new OpenCodeConversationAdapter(
      async () => fakeShell
    ).list(projectDir);

    // Row order is the catalog's job (newest first), not the adapter's.
    expect(rows).toHaveLength(3);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'ses_valid_title',
          title: 'Verify provider routing',
          titleSource: 'native',
        }),
        expect.objectContaining({
          id: 'ses_long_title',
          title: 'OpenCode session',
          titleSource: 'fallback',
        }),
        expect.objectContaining({
          id: 'ses_narrative_title',
          title: 'OpenCode session',
          titleSource: 'fallback',
        }),
      ])
    );
  });

  it('bounds the OpenCode session list to its newest rows, whatever order the CLI printed', () => {
    const rows = Array.from({ length: 201 }, (_, index) => ({
      id: `ses_bounded_${String(index).padStart(4, '0')}`,
      title: 'Session',
      directory: '/work',
      created: index,
      updated: index,
    }));
    const kept = parseOpencodeSessionList(JSON.stringify(rows));
    expect(kept).toHaveLength(200);
    expect(kept.map(row => row.updated)).toContain(200);
    expect(kept.map(row => row.updated)).not.toContain(0);
  });
});

describe('GrokConversationAdapter (ENG-003 S4)', () => {
  async function seedSession(
    sessionsRoot: string,
    cwd: string,
    id: string,
    summary: Record<string, unknown>,
    dirname = encodeGrokCwdDirname(cwd)
  ) {
    const directory = path.join(sessionsRoot, dirname!, id);
    await fs.promises.mkdir(directory, { recursive: true });
    await fs.promises.writeFile(
      path.join(directory, 'summary.json'),
      JSON.stringify({
        info: { id, cwd },
        created_at: '2026-08-13T10:00:00Z',
        updated_at: '2026-08-13T10:05:00Z',
        num_messages: 4,
        current_model_id: 'grok-4.5',
        ...summary,
      })
    );
    return directory;
  }

  it('reads the source summary without spawning the CLI', async () => {
    const sessionsRoot = await temporaryRoot('exawatt-grok-sessions-');
    const cwd = await temporaryRoot('exawatt-grok-project-');
    await seedSession(
      sessionsRoot,
      cwd,
      '018f1111-2222-4333-8444-555566667777',
      {
        generated_title: 'Wire the launcher ribbon',
        last_active_at: '2026-08-13T10:30:00Z',
      }
    );
    const rows = await new GrokConversationAdapter(sessionsRoot).list(cwd);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      harness: 'grok',
      id: '018f1111-2222-4333-8444-555566667777',
      providerSessionId: '018f1111-2222-4333-8444-555566667777',
      title: 'Wire the launcher ribbon',
      titleSource: 'native',
      continuation: { kind: 'provider' },
    });
    expect(rows[0].updatedAt).toBe(Date.parse('2026-08-13T10:30:00Z'));
  });

  it('hides the source own children and its hidden rows', async () => {
    const sessionsRoot = await temporaryRoot('exawatt-grok-sessions-');
    const cwd = await temporaryRoot('exawatt-grok-project-');
    await seedSession(
      sessionsRoot,
      cwd,
      '018f0000-0000-4000-8000-000000000001',
      {
        generated_title: 'Operator session',
      }
    );
    // A subagent is the source's own child, not a conversation the operator
    // started; offering it as a resume target would put another Agent's
    // transcript in a tab.
    await seedSession(
      sessionsRoot,
      cwd,
      '018f0000-0000-4000-8000-000000000002',
      {
        generated_title: 'Subagent run',
        session_kind: 'subagent',
      }
    );
    await seedSession(
      sessionsRoot,
      cwd,
      '018f0000-0000-4000-8000-000000000003',
      {
        generated_title: 'Hidden by the source',
        hidden: true,
      }
    );
    const rows = await new GrokConversationAdapter(sessionsRoot).list(cwd);
    expect(rows.map(row => row.title)).toEqual(['Operator session']);
  });

  it('finds a long-cwd directory through the harness .cwd metadata', async () => {
    const sessionsRoot = await temporaryRoot('exawatt-grok-sessions-');
    const cwd = await temporaryRoot('exawatt-grok-project-');
    const directory = path.join(sessionsRoot, 'project-1a2b3c4d5e6f7a8b');
    await fs.promises.mkdir(directory, { recursive: true });
    await fs.promises.writeFile(path.join(directory, '.cwd'), cwd);
    await seedSession(
      sessionsRoot,
      cwd,
      '018f9999-9999-4999-8999-999999999999',
      { generated_title: 'Deeply nested worktree' },
      'project-1a2b3c4d5e6f7a8b'
    );
    const rows = await new GrokConversationAdapter(sessionsRoot).list(cwd);
    expect(rows.map(row => row.title)).toEqual(['Deeply nested worktree']);
  });

  it('keeps the newest sessions when the history is longer than the bound', async () => {
    const sessionsRoot = await temporaryRoot('exawatt-grok-sessions-');
    const cwd = await temporaryRoot('exawatt-grok-project-');
    // Ids sort oldest-first, so directory order is the worst case.
    const ids = [
      '018f0000-0000-4000-8000-000000000001',
      '018f0000-0000-4000-8000-000000000002',
      '018f0000-0000-4000-8000-000000000003',
    ];
    for (const [index, id] of ids.entries()) {
      const at = new Date(Date.UTC(2026, 7, 20 + index));
      const directory = await seedSession(sessionsRoot, cwd, id, {
        generated_title: `Session ${index + 1}`,
        last_active_at: at.toISOString(),
      });
      await fs.promises.utimes(path.join(directory, 'summary.json'), at, at);
    }
    const rows = await new GrokConversationAdapter(sessionsRoot, 2).list(cwd);
    expect(rows.map(row => row.id)).toEqual([ids[2], ids[1]]);
  });

  it('is empty, not broken, when Grok Build has never run here', async () => {
    const sessionsRoot = await temporaryRoot('exawatt-grok-sessions-');
    const cwd = await temporaryRoot('exawatt-grok-project-');
    await expect(
      new GrokConversationAdapter(sessionsRoot).list(cwd)
    ).resolves.toEqual([]);
  });
});

describe('parseGrokSessionSummary', () => {
  it('prefers the generated title and falls back to the rolling summary', () => {
    const base = {
      info: { id: '018f1111-2222-4333-8444-555566667777', cwd: '/work' },
      created_at: '2026-08-13T10:00:00Z',
      updated_at: '2026-08-13T10:05:00Z',
      session_summary: 'Rolling summary text',
    };
    expect(
      parseGrokSessionSummary(JSON.stringify(base), 'fallback', null)?.title
    ).toBe('Rolling summary text');
    expect(
      parseGrokSessionSummary(
        JSON.stringify({ ...base, generated_title: 'Named by the model' }),
        'fallback',
        null
      )?.title
    ).toBe('Named by the model');
  });

  it('refuses a row it cannot place, rather than guessing a directory', () => {
    expect(parseGrokSessionSummary('{ not json', 'id', '/work')).toBeNull();
    expect(
      parseGrokSessionSummary(
        JSON.stringify({
          info: { id: '018f1111-2222-4333-8444-555566667777' },
        }),
        '018f1111-2222-4333-8444-555566667777',
        null
      )
    ).toBeNull();
    expect(
      parseGrokSessionSummary(JSON.stringify({}), 'short', '/work')
    ).toBeNull();
  });
});

describe('operator conversation discovery (BUG-117)', () => {
  const encode = (directory: string) =>
    directory.replace(/[^a-zA-Z0-9_-]/g, '-');
  async function claudeFixture() {
    const root = await temporaryRoot('exawatt-claude-discovery-');
    const cwd = await fs.promises.realpath(
      await temporaryRoot('exawatt-claude-cwd-')
    );
    const write = async (directory: string, id: string, overrides = {}) => {
      const history = path.join(root, encode(directory));
      await fs.promises.mkdir(history, { recursive: true });
      await fs.promises.writeFile(
        path.join(history, `${id}.jsonl`),
        JSON.stringify({
          type: 'user',
          sessionId: id,
          cwd: directory,
          message: { role: 'user', content: `Task for ${id}` },
          ...overrides,
        })
      );
      return history;
    };
    return {
      root,
      cwd,
      write,
      adapter: new ClaudeConversationAdapter(root, async () => [cwd]),
    };
  }

  it('merges unindexed Claude sessions without replacing indexed native titles', async () => {
    const { cwd, write, adapter } = await claudeFixture();
    const history = await write(cwd, 'known');
    await fs.promises.writeFile(
      path.join(history, 'sessions-index.json'),
      JSON.stringify({
        entries: [
          {
            sessionId: 'known',
            projectPath: cwd,
            summary: 'Native title',
            firstPrompt: 'Original task',
          },
        ],
      })
    );
    await write(cwd, 'new');
    await write(cwd, 'indexed-child');
    const indexFile = path.join(history, 'sessions-index.json');
    const index = JSON.parse(await fs.promises.readFile(indexFile, 'utf8'));
    index.entries.push({
      sessionId: 'indexed-child',
      projectPath: cwd,
      isSidechain: true,
    });
    await fs.promises.writeFile(indexFile, JSON.stringify(index));
    const rows = await adapter.list(cwd);
    expect(new Set(rows.map(row => row.id))).toEqual(new Set(['known', 'new']));
    expect(rows.find(row => row.id === 'known')).toMatchObject({
      titleSource: 'native',
      providerSessionId: 'known',
    });
  });

  it('discovers nested and canonical Claude paths while rejecting encoded neighboring paths', async () => {
    const { root, cwd, write } = await claudeFixture();
    const nested = path.join(cwd, 'package');
    const neighbor = `${cwd}-package`;
    await fs.promises.mkdir(nested);
    await fs.promises.mkdir(neighbor);
    roots.push(neighbor);
    // These two distinct directories have the SAME lossy Claude encoding.
    await write(nested, 'inside');
    await write(neighbor, 'outside');
    const alias = path.join(
      await temporaryRoot('exawatt-claude-alias-'),
      'project'
    );
    await fs.promises.symlink(cwd, alias);
    const rows = await new ClaudeConversationAdapter(root, async () => [
      alias,
    ]).list(alias);
    expect(rows.map(row => row.id)).toEqual(['inside']);
    expect(rows[0].cwd).toBe(nested);
  });

  it('does not cache an unreadable history as an empty list', async () => {
    const { root, cwd, adapter } = await claudeFixture();
    const history = path.join(root, encode(cwd));
    const catalog = new RecentConversationCatalog({ adapters: [adapter] });
    await fs.promises.symlink(history, history);
    await expect(catalog.list(cwd)).rejects.toMatchObject({ code: 'ELOOP' });
    await fs.promises.unlink(history);
    await expect(catalog.list(cwd)).resolves.toEqual([]);
  });

  it('shows readable history but requires complete evidence to repair an identity', async () => {
    const { cwd, write, adapter } = await claudeFixture();
    await write(cwd, 'healthy');
    await write(cwd, 'blocked', {
      message: { role: 'user', content: 'Task for healthy' },
    });
    const catalog = new RecentConversationCatalog({ adapters: [adapter] });
    const lookup = () =>
      catalog.providerIdentityCandidates('claude', cwd, 'Task for healthy');
    const stat = fs.promises.stat.bind(fs.promises);
    const probe = vi.spyOn(fs.promises, 'stat').mockImplementation(
      (...args: Parameters<typeof fs.promises.stat>) => {
        if (String(args[0]).endsWith('/blocked.jsonl')) {
          return Promise.reject(Object.assign(new Error(), { code: 'EIO' }));
        }
        return stat(...args);
      }
    );
    try {
      await expect(catalog.listForHarness('claude', cwd)).resolves.toMatchObject([
        { id: 'healthy' },
      ]);
      await expect(lookup()).rejects.toMatchObject({ code: 'EIO' });
    } finally {
      probe.mockRestore();
    }
    expect((await lookup()).sort()).toEqual(['blocked', 'healthy']);
  });

  it('reports a failed file open after enumerating a readable Claude history', async () => {
    const { cwd, write, adapter } = await claudeFixture();
    await write(cwd, 'session');
    const open = vi.spyOn(fs.promises, 'open').mockRejectedValueOnce(
      Object.assign(new Error(), { code: 'EIO' })
    );
    try {
      await expect(adapter.list(cwd)).rejects.toMatchObject({ code: 'EIO' });
    } finally {
      open.mockRestore();
    }
  });

  it('does not let another Project mask a failed Codex rollout probe', async () => {
    const cwd = await temporaryRoot('exawatt-codex-target-');
    const other = await temporaryRoot('exawatt-codex-other-');
    const sessions = await temporaryRoot('exawatt-codex-history-');
    const loop = path.join(sessions, 'blocked.jsonl');
    await fs.promises.symlink(loop, loop);
    await fs.promises.writeFile(
      path.join(sessions, 'other.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { id: 'other', cwd: other } })
    );
    const catalog = new RecentConversationCatalog({
      adapters: [new CodexConversationAdapter(sessions, null, async () => [])],
    });
    await expect(catalog.list(cwd)).rejects.toMatchObject({ code: 'ELOOP' });
    await expect(catalog.list(other)).resolves.toMatchObject([{ id: 'other' }]);
    await fs.promises.unlink(loop);
    await expect(catalog.list(cwd)).resolves.toEqual([]);
  });

  it('isolates rotating files and excludes malformed files and sidechain sessions', async () => {
    const { cwd, write, adapter } = await claudeFixture();
    const history = await write(cwd, 'healthy');
    await write(cwd, 'child', { isSidechain: true });
    await write(cwd, 'rotated');
    await fs.promises.writeFile(path.join(history, 'partial.jsonl'), '{');
    const stat = fs.promises.stat.bind(fs.promises);
    vi.spyOn(fs.promises, 'stat').mockImplementation(
      (...args: Parameters<typeof fs.promises.stat>) => {
        if (String(args[0]).endsWith('/rotated.jsonl'))
          return Promise.reject(new Error('ENOENT'));
        return stat(...args);
      }
    );
    expect((await adapter.list(cwd)).map(row => row.id)).toEqual(['healthy']);
  });

  it('uses the configured Claude source home', async () => {
    const config = await temporaryRoot('exawatt-claude-config-');
    const { cwd, write, root } = await claudeFixture();
    await write(cwd, 'configured-source');
    await fs.promises.symlink(root, path.join(config, 'projects'));
    const rows = await new ClaudeConversationAdapter(
      undefined,
      async () => [cwd],
      async () => ({ CLAUDE_CONFIG_DIR: config })
    ).list(cwd);
    expect(rows.map(row => row.id)).toEqual(['configured-source']);
  });

  it('filters Codex children before spending the operator result limit', async () => {
    const cwd = await fs.promises.realpath(
      await temporaryRoot('exawatt-codex-children-')
    );
    const databaseFile = path.join(cwd, 'state.sqlite');
    const { DatabaseSync } =
      require('node:sqlite') as typeof import('node:sqlite');
    const database = new DatabaseSync(databaseFile);
    database.exec(`CREATE TABLE threads (
      id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT, title TEXT, first_user_message TEXT,
      preview TEXT, created_at_ms INTEGER, updated_at_ms INTEGER, recency_at_ms INTEGER,
      archived INTEGER, source TEXT, thread_source TEXT
    )`);
    const insert = database.prepare(
      'INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    const sources = [
      'subagent',
      JSON.stringify('subagent'),
      JSON.stringify({
        subagent: { thread_spawn: { parent_thread_id: 'parent' } },
      }),
    ];
    for (let index = 0; index < 105; index++) {
      insert.run(
        `child-${index}`,
        cwd,
        'missing',
        '',
        '',
        '',
        1,
        100,
        100,
        0,
        index % 2 ? 'cli' : sources[index % sources.length],
        index % 2 ? sources[index % sources.length] : null
      );
    }
    const id = '11111111-1111-4111-8111-111111111111';
    insert.run(id, cwd, 'missing', '', '', '', 1, 2, 2, 0, 'cli', 'user');
    database.close();
    const rows = await new RecentConversationCatalog({
      adapters: [
        new CodexConversationAdapter(cwd, databaseFile, async () => [cwd]),
      ],
    }).list(cwd);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id,
      providerSessionId: id,
      continuation: { kind: 'provider' },
      titleSource: 'fallback',
      needsSummary: false,
    });
    expect(rows[0].title.trim()).not.toBe('');
    expect(rows[0].title).not.toBe(id);
  });

  it('does not offer legacy Codex child transcripts as independent resume targets', async () => {
    const cwd = await temporaryRoot('exawatt-codex-legacy-children-');
    const sessions = await temporaryRoot('exawatt-codex-legacy-');
    for (const [id, source] of [
      ['operator', 'cli'],
      ['child', { subagent: 'review' }],
    ] as const) {
      await fs.promises.writeFile(
        path.join(sessions, `${id}.jsonl`),
        JSON.stringify({ type: 'session_meta', payload: { id, cwd, source } })
      );
    }
    expect(
      (await new CodexConversationAdapter(sessions, null).list(cwd)).map(
        row => row.id
      )
    ).toEqual(['operator']);
  });
});
