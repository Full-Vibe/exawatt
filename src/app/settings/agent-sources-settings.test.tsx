import {
  act as reactAct,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import type { AgentSourceActionResult, ConnectedSourceView } from '@exawatt/core';
import { fallbackAgentSourceRegistry } from '@/components/workspace/agent-sources';
import {
  LAUNCH_EVENT,
  consumePendingLaunch,
} from '@/components/workspace/session-jump';
import {
  AGENT_SOURCE_DECLARATIONS,
  localAgentSourceDeclaration,
} from '@/generated/agent-source-declarations';
import { EXAWATT_HOSTED_ORIGIN } from '@/lib/analytics/config';
import { AgentSourcesSettings } from './agent-sources-settings';
import {
  useConnectedSources,
  type ConnectedSourceObservation,
} from './connected-sources-section';
import type {
  ConnectedSourceChange,
  DesktopAgentSourcesApi,
  DesktopConnectedSourcesApi,
} from '@exawatt/core/desktop-bridge';
import {
  installBridgeDouble,
  removeBridgeDouble,
} from '@/test-support/desktop-bridge-double';

const routerPush = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: routerPush }) }));

describe('Agent Source Settings', () => {
  it('replaces declared delegation with observed coverage and clears it on source exit', async () => {
    const registry = fallbackAgentSourceRegistry('all');
    const source = registry.sources[0];
    let update!: Parameters<
      NonNullable<DesktopAgentSourcesApi['onDelegation']>
    >[0];
    const unsubscribe = vi.fn();
    installBridgeDouble({
      platform: 'darwin',
      agentSources: {
        list: vi.fn(async () => registry),
        onDelegation: (callback: typeof update) => {
          update = callback;
          return unsubscribe;
        },
      },
    });
    const view = render(<AgentSourcesSettings />);
    await screen.findByText(source.capabilities.delegationObservation);
    const fact = {
      ...source.facts.installation,
      basis: 'observed' as const,
      state: 'unavailable' as const,
      value: 'fixture coverage refusal',
    };
    reactAct(() => update({ adapterId: source.adapterId, fact }));
    expect(screen.getByText(fact.value)).toBeInTheDocument();
    expect(
      screen.queryByText(source.capabilities.delegationObservation)
    ).not.toBeInTheDocument();
    reactAct(() => update({ adapterId: source.adapterId, fact: null }));
    expect(
      screen.getByText(source.capabilities.delegationObservation)
    ).toBeInTheDocument();
    view.unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  afterEach(() => {
    cleanup();
    removeBridgeDouble();
    vi.useRealTimers();
  });

  it('renders normalized source truth and separates current adapters from future ones', async () => {
    const registry = fallbackAgentSourceRegistry('all');
    const claude = registry.sources.find(
      source => source.adapterId === 'claude'
    )!;
    const liveRegistry = {
      ...registry,
      observedAt: 10,
      sources: registry.sources.map(source =>
        source.adapterId === 'claude'
          ? {
              ...source,
              state: 'action-required' as const,
              stateLabel: 'Action required',
              launchable: false,
              observedAt: 10,
              actions: {
                recheck: true,
                authenticate: true,
                installGuide: true,
              },
              facts: {
                ...source.facts,
                authentication: {
                  ...source.facts.authentication,
                  state: 'action-required' as const,
                  value: 'Sign-in required',
                  detail: 'Credential remains with Claude Code.',
                },
                identity: {
                  ...source.facts.identity,
                  state: 'action-required' as const,
                  value: 'Not signed in',
                },
              },
            }
          : source
      ),
    };
    const list = vi.fn(async () => liveRegistry);
    const act = vi.fn(async () => ({
      ok: true,
      message: 'Claude Code sign-in opened in Terminal.',
    }));
    installBridgeDouble({
      platform: 'darwin',
      agentSources: { list, act },
    });

    render(<AgentSourcesSettings />);
    await waitFor(() => expect(list).toHaveBeenCalledWith('all', false));
    expect(
      (await screen.findAllByText('Action required')).length
    ).toBeGreaterThan(0);
    expect(screen.getByText('Not signed in')).toBeInTheDocument();
    expect(
      screen.getByText('Credential remains with Claude Code.')
    ).toBeInTheDocument();

    // BUG-275: the sign-in is the in-app Shell running the declared
    // command; nothing is sent to main to drive Terminal.
    const launches: unknown[] = [];
    const onLaunch = (event: Event) =>
      launches.push((event as CustomEvent).detail);
    window.addEventListener(LAUNCH_EVENT, onLaunch);
    fireEvent.click(
      screen.getByRole('button', {
        name: localAgentSourceDeclaration('claude').signIn.label,
      })
    );
    window.removeEventListener(LAUNCH_EVENT, onLaunch);
    consumePendingLaunch();
    expect(launches).toEqual([
      {
        harness: 'shell',
        shellCommand: localAgentSourceDeclaration('claude').signIn.command,
      },
    ]);
    expect(act).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole('button', { name: 'Browse Agent Sources' })
    );
    expect(screen.getByText('Available now')).toBeInTheDocument();
    expect(screen.getByText('Future sources')).toBeInTheDocument();
    // Placement is a fact on a configured source (decision 0037), so there is
    // no separate hosted OpenClaw adapter to advertise. Custom harness is.
    expect(screen.queryByText('Hosted OpenClaw')).not.toBeInTheDocument();
    expect(screen.getByText('Custom harness')).toBeInTheDocument();
    // Unconfigurable adapters carry the shared readiness marker (ENG-026
    // grammar): sentence-case "Coming soon", never a bespoke "Soon" pill.
    expect(screen.getAllByText('Coming soon').length).toBeGreaterThan(0);
    expect(claude.label).toBe('Claude Code');
  });

  it('shows a source-owned installation path for a missing CLI', async () => {
    const base = fallbackAgentSourceRegistry('all');
    const missing = {
      ...base,
      sources: base.sources.map(source =>
        source.adapterId === 'claude'
          ? {
              ...source,
              state: 'not-installed' as const,
              stateLabel: 'Not installed',
              actions: { ...source.actions, recheck: true, installGuide: true },
            }
          : source
      ),
    };
    const reply = Promise.withResolvers<AgentSourceActionResult>();
    const act = vi.fn(() => reply.promise);
    installBridgeDouble({
      platform: 'darwin',
      agentSources: { list: vi.fn(async () => missing), act },
    });

    render(<AgentSourcesSettings />);
    const card = await waitFor(() => {
      const source = document.querySelector<HTMLElement>(
        '[data-source-card="claude"][data-source-state="not-installed"]'
      );
      expect(source).toBeInTheDocument();
      return source!;
    });
    const button = card.querySelector('[data-source-step="install-guide"]')!;
    fireEvent.click(button);
    expect(act).toHaveBeenCalledWith('claude', 'install-guide');
    expect(button).toBeDisabled();
    expect(within(card).queryByRole('status')).toBeNull();

    const result = { ok: true, message: 'Reply from the selected source' };
    await reactAct(async () => reply.resolve(result));
    expect(within(card).getByRole('status')).toHaveTextContent(result.message);
    expect(button).toBeEnabled();
  });

  it.each(
    AGENT_SOURCE_DECLARATIONS.filter(
      source => source.harness !== null && 'disclosure' in source
    )
  )(
    'opens the $adapterId sign-in in a Shell and resolves its disclosure',
    async declaration => {
      const base = fallbackAgentSourceRegistry('all');
      const registry = {
        ...base,
        sources: base.sources.map(source =>
          source.adapterId === declaration.adapterId
            ? {
                ...source,
                state: 'unknown' as const,
                observation: { origin: 'live' as const },
                unobservedProbes: [],
                actions: {
                  ...source.actions,
                  recheck: true,
                  authenticate: true,
                },
              }
            : source
        ),
      };
      const act = vi.fn();
      installBridgeDouble({
        platform: 'darwin',
        agentSources: { list: vi.fn(async () => registry), act },
      });
      const launches: unknown[] = [];
      const onLaunch = (event: Event) =>
        launches.push((event as CustomEvent).detail);
      window.addEventListener(LAUNCH_EVENT, onLaunch);
      render(<AgentSourcesSettings />);
      const source = registry.sources.find(
        candidate => candidate.adapterId === declaration.adapterId
      )!;
      fireEvent.click(
        await screen.findByRole('button', {
          name: `${source.label}, ${source.connectionName}, ${source.stateLabel}`,
        })
      );
      const steps = document.querySelectorAll('[data-source-step]');
      expect(steps).toHaveLength(1);
      fireEvent.click(steps[0]);
      window.removeEventListener(LAUNCH_EVENT, onLaunch);
      consumePendingLaunch();
      expect(launches).toEqual([
        { harness: 'shell', shellCommand: declaration.signIn.command },
      ]);
      expect(routerPush).toHaveBeenCalledWith('/workspace');
      expect(act).not.toHaveBeenCalled();
      expect(
        document
          .querySelector('[data-source-disclosure] a')
          ?.getAttribute('href')
      ).toBe(new URL(declaration.disclosure.href, EXAWATT_HOSTED_ORIGIN).href);
    }
  );

  it('ignores a late install-guide response after changing sources', async () => {
    const base = fallbackAgentSourceRegistry('all');
    const registry = {
      ...base,
      sources: base.sources.map(source => ({
        ...source,
        state:
          source.adapterId === 'claude'
            ? ('not-installed' as const)
            : source.state,
        actions: {
          ...source.actions,
          authenticate: source.adapterId !== 'claude',
          installGuide: true,
        },
      })),
    };
    let finish!: (result: { ok: boolean; message: string }) => void;
    const pending = new Promise<{ ok: boolean; message: string }>(resolve => {
      finish = resolve;
    });
    const act = vi.fn(() => pending);
    installBridgeDouble({
      agentSources: { list: vi.fn(async () => registry), act },
    });
    render(<AgentSourcesSettings />);
    const claude = registry.sources.find(
      source => source.adapterId === 'claude'
    )!;
    const codex = registry.sources.find(
      source => source.adapterId === 'codex'
    )!;
    fireEvent.click(
      await screen.findByRole('button', { name: 'Open installation guide' })
    );
    fireEvent.click(
      screen.getByRole('button', {
        name: `${codex.label}, ${codex.connectionName}, ${codex.stateLabel}`,
      })
    );
    await reactAct(async () =>
      finish({ ok: true, message: 'Response from previous source' })
    );
    expect(
      screen.queryByText(/Response from previous source/)
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', {
        name: `${claude.label}, ${claude.connectionName}, ${claude.stateLabel}`,
      })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', {
        name: localAgentSourceDeclaration('codex').signIn.label,
      })
    ).toBeEnabled();
  });

  it('marks the registry, each source and each fact state by id', async () => {
    const registry = fallbackAgentSourceRegistry('all');
    installBridgeDouble({
      agentSources: { list: vi.fn(async () => registry) },
    });
    render(<AgentSourcesSettings />);
    const rail = document.querySelector('[data-agent-source-registry]')!;
    await waitFor(() =>
      expect(
        [...rail.querySelectorAll('[data-agent-source]')].map(row =>
          row.getAttribute('data-agent-source')
        )
      ).toEqual(registry.sources.map(source => source.adapterId))
    );
    const selected = registry.sources[0];
    const card = document.querySelector(
      `[data-source-card="${selected.adapterId}"]`
    )!;
    expect(
      [...card.querySelectorAll('[data-source-fact-state]')]
        .map(row => row.getAttribute('data-source-fact-state'))
        .sort()
    ).toEqual(
      Object.values(selected.facts)
        .map(fact => fact.state)
        .sort()
    );
    expect(rail.querySelectorAll('[data-agent-source-browse]')).toHaveLength(1);
  });
});

/**
 * Connected sources (ENG-010 C2).
 *
 * The assertions here are the product contract, not the implementation:
 * every fact stays separately legible, connection copy comes from the one
 * vocabulary that owns it, and detach reads as detach rather than deletion.
 */
describe('Connected sources in Agent Source Settings', () => {
  afterEach(() => {
    cleanup();
    changeTick = null;
    removeBridgeDouble();
    vi.useRealTimers();
  });

  /** The most recent handler the bridge's `onChanged` was given, if any. */
  let changeTick: ((change: ConnectedSourceChange) => void) | null = null;

  /** One tick as main broadcasts it: which source moved, never a payload. */
  function tick(sourceId: string): ConnectedSourceChange {
    const status = observation({ id: sourceId });
    return {
      sourceId,
      phase: status.phase,
      connection: status.connection,
      snapshotRevision: status.snapshotRevision,
    };
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    return { promise, resolve, reject };
  }

  it('keeps the newest connection observation when refreshes finish out of order', async () => {
    const initial = observation({ id: 'a' });
    const latest = observation({
      id: 'a',
      connection: { state: 'unavailable' },
    });
    const bridge = mountBridge({
      sources: [connection({ id: 'a' })],
      statuses: [initial],
    });
    const { result } = renderHook(useConnectedSources);
    await waitFor(() =>
      expect(result.current.observations.get('a')).toBe(initial)
    );
    const older = deferred<ConnectedSourceObservation[]>();
    bridge.status
      .mockImplementationOnce(() => older.promise)
      .mockResolvedValueOnce([latest]);

    await reactAct(async () => {
      changeTick?.(tick('a'));
      changeTick?.(tick('a'));
    });
    expect(result.current.observations.get('a')).toBe(latest);
    await reactAct(async () => older.resolve([initial]));
    expect(result.current.observations.get('a')).toBe(latest);
  });

  it.each(['success', 'failure'] as const)(
    'ignores an obsolete connection-list %s after a newer list arrives',
    async outcome => {
      const initial = [connection({ id: 'a' })];
      const latest = [
        ...initial,
        connection({ id: 'b', displayName: 'New gateway' }),
      ];
      const bridge = mountBridge({ sources: initial });
      const { result } = renderHook(useConnectedSources);
      await waitFor(() => expect(result.current.sources).toEqual(initial));
      const older = deferred<ConnectedSourceView[]>();
      bridge.list
        .mockImplementationOnce(() => older.promise)
        .mockResolvedValueOnce(latest);
      await reactAct(async () => {
        changeTick?.(tick('b'));
        changeTick?.(tick('b'));
      });
      expect(result.current.sources).toEqual(latest);
      await reactAct(async () => {
        if (outcome === 'success') older.resolve(initial);
        else older.reject(new Error('Obsolete read failed'));
      });
      expect(result.current.sources).toEqual(latest);
      expect(result.current.message).toBeNull();
    }
  );

  function connection(
    overrides: Partial<ConnectedSourceView> & { id: string }
  ): ConnectedSourceView {
    return {
      adapterId: 'openclaw',
      placement: 'customer-hosted',
      displayName: 'Work gateway',
      transportKind: 'ssh-alias',
      alias: 'work-gateway',
      credentialOwner: 'source-owned-ssh',
      hasDeviceCredential: true,
      ...overrides,
    };
  }

  function observation({
    id,
    connection,
    ...overrides
  }: Partial<Omit<ConnectedSourceObservation, 'connection'>> & {
    id: string;
    connection?: Partial<ConnectedSourceObservation['connection']>;
  }): ConnectedSourceObservation {
    const state = connection?.state ?? 'live';
    return {
      sourceId: id,
      displayName: 'Work gateway',
      adapterId: 'openclaw',
      placement: 'customer-hosted',
      placementLabel: 'Remote',
      observing: state === 'live',
      phase: state === 'live' ? 'connected' : 'reconnecting',
      // Null and empty are what a source Exawatt has not read yet reports.
      // Tests that care about observed values pass their own.
      version: null,
      capabilities: [],
      identityDrift: false,
      snapshotRevision: 1,
      ...overrides,
      connection: {
        state: 'live',
        label: 'Live',
        // Left empty on purpose: the surface owns the sentence until the
        // bridge produces one, and this fixture proves that fallback.
        detail: '',
        observationAgeMs: 4_000,
        stalePresentation: false,
        failure: null,
        ...connection,
      },
    };
  }

  function mountBridge(options: {
    sources: ConnectedSourceView[];
    statuses?: ConnectedSourceObservation[];
    rename?: Mock<DesktopConnectedSourcesApi['rename']>;
    detach?: Mock<DesktopConnectedSourcesApi['detach']>;
    connect?: Mock<DesktopConnectedSourcesApi['connect']>;
  }) {
    let current = options.sources;
    const rename =
      options.rename ??
      vi.fn(async (id: string, displayName: string) => {
        current = current.map(source =>
          source.id === id ? { ...source, displayName } : source
        );
        return { ok: true };
      });
    const detach =
      options.detach ??
      vi.fn(async (id: string) => {
        current = current.filter(source => source.id !== id);
        return { ok: true };
      });
    const connectedSources = {
      list: vi.fn(async () => current),
      sshAliases: vi.fn(async () => ({
        aliases: [],
        configPresent: false,
        incompleteIncludes: false,
      })),
      add: vi.fn(async () => ({
        ok: true as const,
        source: null,
        created: true,
      })),
      rename,
      detach,
      status: vi.fn(async () => options.statuses ?? []),
      connect:
        options.connect ??
        vi.fn(async (id: string) => ({
          ok: true as const,
          sourceId: id,
          agents: [],
          status: observation({ id }),
          observed: null,
        })),
      // The bridge's change tick. Every connected test therefore exercises
      // the subscribe/unsubscribe path, not only the interval fallback.
      onChanged: vi.fn((handler: (change: ConnectedSourceChange) => void) => {
        changeTick = handler;
        return () => {
          changeTick = null;
        };
      }),
    };
    installBridgeDouble({
      platform: 'darwin',
      agentSources: {
        list: vi.fn(async () => fallbackAgentSourceRegistry('all')),
        act: vi.fn(async () => ({ ok: true, message: 'Done.' })),
      },
      connectedSources,
    });
    return connectedSources;
  }

  async function openConnection(name: string) {
    const row = await screen.findByRole('button', {
      name: new RegExp(`^${name},`),
    });
    fireEvent.click(row);
    return await screen.findByText(name, { selector: 'h2' });
  }

  it('hydrates the server shell before discovering desktop connections', async () => {
    // Server rendering has no preload bridge; desktop hydration does. Keep
    // the original registry DOM rather than recovering by rebuilding it.
    const container = document.createElement('div');
    container.innerHTML = renderToString(<AgentSourcesSettings />);
    document.body.append(container);
    const registry = container.querySelector(
      '[aria-label="Agent Source registry"]'
    );
    const bridge = mountBridge({ sources: [] });
    const onRecoverableError = vi.fn();
    const root = hydrateRoot(container, <AgentSourcesSettings />, {
      onRecoverableError,
    });
    try {
      await waitFor(() =>
        expect(
          container.querySelector('[data-connected-sources-rail]')
        ).not.toBeNull()
      );
      expect(bridge.list).toHaveBeenCalled();
      expect(onRecoverableError).not.toHaveBeenCalled();
      expect(
        container.querySelector('[aria-label="Agent Source registry"]')
      ).toBe(registry);
    } finally {
      await reactAct(async () => root.unmount());
      container.remove();
    }
  });

  it('gives each connection state its own treatment and vocabulary', async () => {
    mountBridge({
      sources: [
        connection({ id: 'a', displayName: 'Alpha gateway' }),
        connection({ id: 'b', displayName: 'Bravo gateway' }),
        connection({ id: 'c', displayName: 'Charlie gateway' }),
        connection({ id: 'd', displayName: 'Delta gateway' }),
      ],
      statuses: [
        observation({ id: 'a' }),
        observation({
          id: 'b',
          connection: {
            state: 'reconnecting',
            observationAgeMs: 90_000,
            stalePresentation: true,
            failure: 'gateway-down',
          },
        }),
        observation({
          id: 'c',
          connection: {
            state: 'stale',
            observationAgeMs: 240_000,
            stalePresentation: true,
          },
        }),
        observation({
          id: 'd',
          connection: {
            state: 'unavailable',
            observationAgeMs: 7_200_000,
            stalePresentation: true,
            failure: 'host-unreachable',
          },
        }),
      ],
    });
    render(<AgentSourcesSettings />);

    const expected: Array<[string, string, string]> = [
      ['Alpha gateway', 'live', 'Live'],
      ['Bravo gateway', 'reconnecting', 'Reconnecting'],
      ['Charlie gateway', 'stale', 'Last seen 4 minutes ago'],
      ['Delta gateway', 'unavailable', 'Server unreachable'],
    ];
    for (const [name, state, label] of expected) {
      await openConnection(name);
      const detail = document.querySelector('[data-connected-source]')!;
      const pill = detail.querySelector(`[data-connection-pill="${state}"]`);
      expect(pill).not.toBeNull();
      expect(pill).toHaveTextContent(label);
      expect(
        detail.querySelector(
          `[data-connected-fact="Connection"][data-connected-fact-state="${state}"]`
        )
      ).not.toBeNull();
    }
  });

  /*
   * One fact, one colour, on both surfaces that show it.
   *
   * `--settings-red` resolves to the D40 fault role, which claims this Agent's
   * own work failed or needs a person. A server Exawatt cannot see is not
   * that: the coworker on it may be working perfectly. The remote coworker
   * surface already paints this state with the chrome attention role
   * (`--exa-hud-amber`, through `HUD.amber`), and `--settings-amber` resolves
   * to the same role, so the two surfaces now say the same thing.
   */
  it('paints an unavailable connection with attention, never fault colour', async () => {
    mountBridge({
      sources: [connection({ id: 'd', displayName: 'Delta gateway' })],
      statuses: [
        observation({
          id: 'd',
          connection: {
            state: 'unavailable',
            observationAgeMs: 7_200_000,
            stalePresentation: true,
            failure: 'host-unreachable',
          },
        }),
      ],
    });
    render(<AgentSourcesSettings />);
    await openConnection('Delta gateway');

    const detail = document.querySelector('[data-connected-source]')!;
    const pill = detail.querySelector<HTMLElement>(
      '[data-connection-pill="unavailable"]'
    )!;
    expect(pill.style.color).toBe('var(--settings-amber)');
    expect(pill.style.background).toBe('var(--settings-amber-wash)');

    const fact = detail.querySelector<HTMLElement>(
      '[data-connected-fact="Connection"][data-connected-fact-state="unavailable"]'
    )!;
    expect(fact.innerHTML).not.toContain('--settings-red');
    // Hue is never the only channel: the state word is on the pill and the
    // row keeps its own glyph.
    expect(pill).toHaveTextContent('Server unreachable');
  });

  it('keeps the observation age legible on its own when the view is stale', async () => {
    mountBridge({
      sources: [connection({ id: 'c', displayName: 'Charlie gateway' })],
      statuses: [
        observation({
          id: 'c',
          connection: {
            state: 'stale',
            observationAgeMs: 3 * 3_600_000,
            stalePresentation: true,
          },
        }),
      ],
    });
    render(<AgentSourcesSettings />);
    await openConnection('Charlie gateway');

    const age = document.querySelector(
      '[data-connected-fact="Last snapshot"]'
    )!;
    expect(age).toHaveTextContent('Last seen 3 hours ago');
    // Freshness is Exawatt's, never a claim about the server's work.
    expect(
      screen.getByText(/Last-known content, not a current report\./)
    ).toBeInTheDocument();
    expect(
      screen.getByText(/The Gateway keeps working whether or not Exawatt/)
    ).toBeInTheDocument();
  });

  it('names exactly what detach removes and what it leaves alone', async () => {
    const bridge = mountBridge({
      sources: [connection({ id: 'a', displayName: 'Work gateway' })],
      statuses: [observation({ id: 'a' })],
    });
    render(<AgentSourcesSettings />);
    await openConnection('Work gateway');

    fireEvent.click(screen.getByRole('button', { name: 'Detach' }));
    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByText('Detach Work gateway?')
    ).toBeInTheDocument();
    expect(within(dialog).getByText('Exawatt gives up')).toBeInTheDocument();
    expect(within(dialog).getByText('The Gateway keeps')).toBeInTheDocument();
    expect(
      within(dialog).getByText('Its record of this connection')
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        'The read-only device credential it stored for it'
      )
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(/OpenClaw installation and its configuration/)
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        /Its Agents, workspaces, conversation history, and results/
      )
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(/Its automations and their schedules/)
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(/Gateway secret Exawatt never/)
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        /Work already running there continues, and you can/
      )
    ).toBeInTheDocument();

    // macOS semantics: Cancel to the left, the declared action last/rightmost.
    const footer = dialog.querySelector('[data-slot="dialog-footer"]')!;
    const buttons = within(footer as HTMLElement).getAllByRole('button');
    expect(buttons.map(button => button.textContent?.trim())).toEqual([
      'Cancel',
      expect.stringContaining('Detach'),
    ]);
    expect(buttons[1]).toHaveAttribute('data-slot', 'dialog-primary-action');

    fireEvent.click(buttons[1]);
    await waitFor(() => expect(bridge.detach).toHaveBeenCalledWith('a'));
    // The record is Exawatt's alone, so its detail view leaves with it.
    await waitFor(() =>
      expect(document.querySelector('[data-connected-source]')).toBeNull()
    );
  });

  it('repairs observation with Reconnect and reports a failure as observation', async () => {
    const connect = vi.fn(async () => ({
      ok: false as const,
      sourceId: 'a',
      outcome: 'failed' as const,
      failure: 'host-unreachable' as const,
      message: 'Exawatt could not reach this server. Its work is unaffected.',
    }));
    const bridge = mountBridge({
      sources: [connection({ id: 'a', displayName: 'Work gateway' })],
      statuses: [
        observation({
          id: 'a',
          connection: {
            state: 'unavailable',
            observationAgeMs: 600_000,
            stalePresentation: true,
            failure: 'host-unreachable',
          },
        }),
      ],
      connect,
    });
    render(<AgentSourcesSettings />);
    await openConnection('Work gateway');

    expect(
      screen.getByText(
        /Reconnect repairs Exawatt's observation\. It does not start, resume, or change anything on the Gateway\./
      )
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    await waitFor(() => expect(bridge.connect).toHaveBeenCalledWith('a'));
    expect(
      await screen.findByText(
        'Exawatt could not reach this server. Its work is unaffected.'
      )
    ).toBeInTheDocument();
    // A reconnect attempt re-reads freshness; it never edits the roster.
    await waitFor(() => expect(bridge.status).toHaveBeenCalledTimes(2));

    // So does the bridge's own change tick, so freshness follows the source
    // rather than waiting for the drift interval.
    expect(changeTick).not.toBeNull();
    await reactAct(async () => {
      changeTick?.(tick('a'));
    });
    await waitFor(() => expect(bridge.status).toHaveBeenCalledTimes(3));
    // A source already in the rail moved, so freshness is the only re-read:
    // the record list is unchanged and nothing asks for it again.
    expect(bridge.list).toHaveBeenCalledTimes(1);
  });

  it('opens the server someone asked for, once it is in the list', async () => {
    mountBridge({
      sources: [
        connection({ id: 'a', displayName: 'Work gateway' }),
        connection({ id: 'b', displayName: 'Lab gateway' }),
      ],
      statuses: [observation({ id: 'a' }), observation({ id: 'b' })],
    });
    render(<AgentSourcesSettings openConnection={{ id: 'b' }} />);

    expect(
      await screen.findByText('Lab gateway', { selector: 'h2' })
    ).toBeInTheDocument();
  });

  it('renames a connection in place and shows the new name', async () => {
    const bridge = mountBridge({
      sources: [connection({ id: 'a', displayName: 'Work gateway' })],
      statuses: [observation({ id: 'a' })],
    });
    render(<AgentSourcesSettings />);
    await openConnection('Work gateway');

    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    const input = screen.getByLabelText('Connection name');
    fireEvent.change(input, { target: { value: 'Ops gateway' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(bridge.rename).toHaveBeenCalledWith('a', 'Ops gateway')
    );
    expect(
      await screen.findByText('Ops gateway', { selector: 'h2' })
    ).toBeInTheDocument();
  });

  it('Escape cancels a rename and returns focus to Rename', async () => {
    const bridge = mountBridge({
      sources: [connection({ id: 'a', displayName: 'Work gateway' })],
      statuses: [observation({ id: 'a' })],
    });
    render(<AgentSourcesSettings />);
    await openConnection('Work gateway');

    const rename = screen.getByRole('button', { name: 'Rename' });
    rename.focus();
    fireEvent.click(rename);
    const input = screen.getByLabelText('Connection name');
    fireEvent.change(input, { target: { value: 'Ops gateway' } });
    await reactAct(async () => {
      expect(fireEvent.keyDown(input, { key: 'Escape' })).toBe(false);
    });

    expect(screen.queryByLabelText('Connection name')).toBeNull();
    expect(bridge.rename).not.toHaveBeenCalled();
    expect(
      screen.getByText('Work gateway', { selector: 'h2' })
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Rename' })).toHaveFocus();
  });

  it('offers one route to Connect a server and no invented roster', async () => {
    const onConnect = vi.fn();
    mountBridge({ sources: [], statuses: [] });
    render(<AgentSourcesSettings onConnectExistingAgent={onConnect} />);

    const empty = await waitFor(() => {
      const node = document.querySelector('[data-connected-sources-empty]');
      expect(node).not.toBeNull();
      return node!;
    });
    expect(empty).not.toBeEmptyDOMElement();
    expect(document.querySelector('[data-connected-source]')).toBeNull();

    fireEvent.click(
      await screen.findByRole('button', { name: 'Connect a server' })
    );
    expect(onConnect).toHaveBeenCalledTimes(1);
  });

  /*
   * A chord printed in prose is not navigation. This empty state is exactly
   * where an operator with nothing connected lands, and what it owes them is
   * a control, not the name of a keystroke to go and find.
   */
  it('never names a chord in place of the control', async () => {
    mountBridge({ sources: [], statuses: [] });
    render(<AgentSourcesSettings onConnectExistingAgent={vi.fn()} />);

    const empty = await waitFor(() => {
      const node = document.querySelector('[data-connected-sources-empty]');
      expect(node).not.toBeNull();
      return node!;
    });
    expect(empty.textContent ?? '').not.toMatch(/⌘/);
    expect(
      within(empty as HTMLElement).getByRole('button', {
        name: 'Connect a server',
      })
    ).toBeInTheDocument();
  });

  it('picks up a source connected while Settings is open', async () => {
    const bridge = mountBridge({ sources: [], statuses: [] });
    render(<AgentSourcesSettings onConnectExistingAgent={vi.fn()} />);
    await waitFor(() => expect(bridge.list).toHaveBeenCalledTimes(1));

    bridge.list.mockImplementation(async () => [
      connection({ id: 'new', displayName: 'Studio gateway' }),
    ]);
    bridge.status.mockImplementation(async () => [observation({ id: 'new' })]);
    await reactAct(async () => {
      changeTick?.(tick('new'));
    });

    expect(
      await screen.findByRole('button', { name: /^Studio gateway,/ })
    ).toBeInTheDocument();
  });

  it('says who holds the credential, for an SSH configuration and for the keychain', async () => {
    mountBridge({
      sources: [
        connection({
          id: 'ssh',
          displayName: 'Alias gateway',
          credentialOwner: 'source-owned-ssh',
          alias: 'alias-gateway',
        }),
        connection({
          id: 'keychain',
          displayName: 'Manual gateway',
          transportKind: 'ssh-manual',
          alias: null,
          credentialOwner: 'exawatt-keychain',
          hasDeviceCredential: false,
        }),
      ],
      statuses: [observation({ id: 'ssh' }), observation({ id: 'keychain' })],
    });
    render(<AgentSourcesSettings />);

    await openConnection('Alias gateway');
    expect(
      screen.getByText(/The Gateway's own secret is never stored\./, {})
    ).toBeInTheDocument();
    expect(screen.getByText('Your own SSH configuration')).toBeInTheDocument();
    expect(
      screen.getByText(/SSH host alias "alias-gateway"/)
    ).toBeInTheDocument();
    expect(
      screen.getByText('Read-only device credential in the OS keychain')
    ).toBeInTheDocument();
    expect(screen.getByText(/revoke it there/)).toBeInTheDocument();

    await openConnection('Manual gateway');
    expect(
      screen.getByText('Held by Exawatt in the OS keychain')
    ).toBeInTheDocument();
    expect(
      screen.getByText(/rather than in its own files/)
    ).toBeInTheDocument();
    expect(screen.getByText('Not paired yet')).toBeInTheDocument();
  });

  it('marks observed version and capabilities with their evidence basis', async () => {
    mountBridge({
      sources: [connection({ id: 'a', displayName: 'Work gateway' })],
      statuses: [
        observation({
          id: 'a',
          version: {
            value: 'OpenClaw 4.2.0',
            basis: 'observed',
            provenance: 'Gateway status',
          },
          capabilities: [
            {
              label: 'Conversation',
              value: 'Read only',
              basis: 'observed',
              provenance: 'Gateway scope map',
            },
            {
              label: 'Automations',
              value: 'Listed, not editable',
              basis: 'declared',
              provenance: 'Adapter contract',
            },
          ],
        }),
      ],
    });
    render(<AgentSourcesSettings />);
    await openConnection('Work gateway');

    expect(screen.getByText('OpenClaw 4.2.0')).toBeInTheDocument();
    expect(screen.getByText('Observed · Gateway status')).toBeInTheDocument();
    expect(
      screen.getByText('Observed · Gateway scope map')
    ).toBeInTheDocument();
    expect(screen.getByText('Declared · Adapter contract')).toBeInTheDocument();
  });

  it('reports an unobserved version honestly rather than inventing one', async () => {
    mountBridge({
      sources: [connection({ id: 'a', displayName: 'Work gateway' })],
      statuses: [observation({ id: 'a' })],
    });
    render(<AgentSourcesSettings />);
    await openConnection('Work gateway');

    expect(
      document.querySelector('[data-connected-fact="Version"]')
    ).toHaveTextContent('Not observed yet');
    // Operator voice: what happens next, not what the check is called.
    expect(
      screen.getAllByText('Exawatt reads this the next time it connects.')
        .length
    ).toBeGreaterThan(0);
    expect(document.body.textContent ?? '').not.toContain('bounded check');
  });

  it('keeps placement as quiet metadata beside a redundant glyph', async () => {
    mountBridge({
      sources: [
        connection({
          id: 'local',
          displayName: 'This machine',
          placement: 'local',
          transportKind: 'local-loopback',
          alias: null,
        }),
      ],
      statuses: [observation({ id: 'local' })],
    });
    render(<AgentSourcesSettings />);
    await openConnection('This machine');

    const placement = document.querySelector(
      '[data-connected-fact="Placement"]'
    )!;
    expect(placement).toHaveAttribute('data-connected-fact-state', 'local');
    expect(placement).toHaveTextContent('Local');
    expect(placement).toHaveTextContent('The Gateway runs on this machine.');
    // Placement never borrows a status colour; only the connection fact has one.
    expect(placement.querySelector('svg')).not.toBeNull();
    expect(placement.innerHTML).not.toContain('--settings-teal');
    expect(placement.innerHTML).not.toContain('--settings-red');
  });

  it('never writes an em dash, or a word that claims the server stopped', async () => {
    mountBridge({
      sources: [
        connection({ id: 'a', displayName: 'Work gateway' }),
        connection({
          id: 'b',
          displayName: 'Second gateway',
          credentialOwner: 'exawatt-keychain',
          hasDeviceCredential: false,
        }),
      ],
      statuses: [
        observation({ id: 'a' }),
        observation({
          id: 'b',
          connection: {
            state: 'unavailable',
            observationAgeMs: 900_000,
            stalePresentation: true,
            failure: 'auth-rejected',
          },
        }),
      ],
    });
    render(<AgentSourcesSettings />);

    const banned = ['—', 'stopped', 'paused', 'lost', 'delete'];
    const sweep = (label: string, node: Element | null) => {
      expect(node, label).not.toBeNull();
      const text = (node!.textContent ?? '').toLowerCase();
      for (const word of banned) {
        expect(text, `${label} contains "${word}"`).not.toContain(word);
      }
    };

    for (const name of ['Work gateway', 'Second gateway']) {
      await openConnection(name);
      sweep(
        `${name} rail`,
        document.querySelector('[data-connected-sources-rail]')
      );
      sweep(
        `${name} detail`,
        document.querySelector('[data-connected-source]')
      );
      fireEvent.click(screen.getByRole('button', { name: 'Detach' }));
      const dialog = await screen.findByRole('dialog');
      sweep(`${name} detach confirm`, dialog);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      await waitFor(() =>
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      );
    }
  });
});
