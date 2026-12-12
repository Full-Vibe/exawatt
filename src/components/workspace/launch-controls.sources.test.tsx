import { readySettings } from '@/test-support/settings-read';
import { act, fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import {
  AgentComposer,
  chooseLauncherAxis,
  CLAUDE_MODEL_CATALOG,
  CODEX_MODEL_CATALOG,
  expectSelectedSetup,
  FOCUS_AGENT_COMPOSER_EVENT,
  GROK_MODEL_CATALOG,
  installComposerTestHarness,
  launcherAxis,
  OPENCODE_MODEL_CATALOG,
  openSetupDrawer,
  readyAgentSourceRegistry,
  renderComposer,
  settled,
} from './launch-controls.test-support';
import type { AgentModelCatalog } from '@exawatt/core/desktop-bridge';
import { localAgentSourceDeclaration } from '@/generated/agent-source-declarations';

describe('Agent composer · sources and policy', () => {
  installComposerTestHarness();

  it('renders one harness brand in the source trigger and each option', async () => {
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        onLaunch={vi.fn(async () => true)}
      />
    );

    await openSetupDrawer();
    const engine = launcherAxis('Engine');
    await expectSelectedSetup(/Claude Fable 5/);
    expect(engine.querySelectorAll('[data-agent-source-mark]')).toHaveLength(1);

    fireEvent.click(engine);
    const claudeOption = screen.getByRole('option', { name: /^Claude Code/ });
    const codexOption = screen.getByRole('option', { name: /^Codex/ });
    const opencodeOption = screen.getByRole('option', { name: /^OpenCode/ });
    for (const option of [claudeOption, codexOption, opencodeOption]) {
      expect(option.querySelectorAll('[data-agent-source-mark]')).toHaveLength(
        1
      );
    }
    // The option names its engine through the one mark component; the
    // brand-or-ink decision is the mark's own (agent-source-mark.test.tsx).
    expect(
      codexOption.querySelector('[data-agent-source-mark="codex"]')
    ).not.toBeNull();
    expect(codexOption).not.toHaveStyle({ color: '#ECECEC' });
    fireEvent.click(codexOption);

    await settled(() =>
      expect(launcherAxis('Engine')).toHaveTextContent('Codex')
    );
    await expectSelectedSetup(/GPT-5\.6-Sol/);
    expect(
      launcherAxis('Engine').querySelectorAll('[data-agent-source-mark]')
    ).toHaveLength(1);
    expect(launcherAxis('Engine')).not.toHaveStyle({ color: '#ECECEC' });
  });

  it('keeps the source-reported name when the catalog re-picks the selected engine (BUG-214)', async () => {
    const onLaunch = vi.fn(async () => true);
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        initialSource="grok"
        onLaunch={onLaunch}
      />
    );
    await expectSelectedSetup(/Grok 4\.5/);

    const catalog = screen.getByRole('button', {
      name: 'All engines and models',
    });
    await settled(() => expect(catalog).not.toBeDisabled());
    fireEvent.click(catalog);
    fireEvent.click(
      await settled(() =>
        screen.getByRole('button', { name: /^Grok Build, Grok 4\.5,/ })
      )
    );

    await expectSelectedSetup(/Grok 4\.5/);
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await settled(() =>
      expect(onLaunch).toHaveBeenCalledWith(
        expect.objectContaining({ harness: 'grok', model: 'grok-4.5' })
      )
    );
  });

  it('shows model and effort together and scopes both overrides to this Agent', async () => {
    const onLaunch = vi.fn(async () => true);
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        initialSource="codex"
        onLaunch={onLaunch}
      />
    );

    const drawer = screen.getByRole('button', {
      name: 'Adjust engine, model, thinking, permission',
    });
    await settled(() => expect(drawer).not.toBeDisabled());
    fireEvent.click(drawer);
    const modelTrigger = await settled(() =>
      screen.getByRole('button', {
        name: 'Model: GPT-5.6-Sol',
      })
    );
    const effortTrigger = screen.getByRole('button', {
      name: 'Thinking: Extra high',
    });
    expect(
      screen.getByText('Changes apply to this Agent until you start it.')
    ).toBeInTheDocument();

    fireEvent.click(modelTrigger);
    fireEvent.click(
      screen.getByRole('option', {
        name: /GPT-5\.6-Terra.*Balanced coding model/i,
      })
    );
    await settled(() =>
      expect(modelTrigger).toHaveAccessibleName('Model: GPT-5.6-Terra')
    );
    expect(modelTrigger).toHaveTextContent('GPT-5.6-Terra');
    // Extra high was Sol's default, not a choice, so Terra's own default
    // replaces it (BUG-334 carries only a chosen effort).
    await settled(() =>
      expect(effortTrigger).toHaveAccessibleName('Thinking: Medium')
    );

    fireEvent.click(effortTrigger);
    fireEvent.click(
      screen.getByRole('option', {
        name: /Max.*Maximum reasoning/i,
      })
    );
    await settled(() =>
      expect(effortTrigger).toHaveAccessibleName('Thinking: Max')
    );

    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await settled(() =>
      expect(onLaunch).toHaveBeenCalledWith(
        expect.objectContaining({
          harness: 'codex',
          model: 'gpt-5.6-terra',
          effort: 'max',
        })
      )
    );
  });

  it('carries an effort the operator chose across a model change (BUG-334)', async () => {
    const onLaunch = vi.fn(async () => true);
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        initialSource="codex"
        onLaunch={onLaunch}
      />
    );
    const drawer = screen.getByRole('button', {
      name: 'Adjust engine, model, thinking, permission',
    });
    await settled(() => expect(drawer).not.toBeDisabled());
    fireEvent.click(drawer);
    const modelTrigger = await settled(() =>
      screen.getByRole('button', { name: 'Model: GPT-5.6-Sol' })
    );
    const effortTrigger = screen.getByRole('button', {
      name: 'Thinking: Extra high',
    });
    fireEvent.click(effortTrigger);
    fireEvent.click(screen.getByRole('option', { name: /Low.*Fast/i }));
    await settled(() =>
      expect(effortTrigger).toHaveAccessibleName('Thinking: Low')
    );

    fireEvent.click(modelTrigger);
    fireEvent.click(
      screen.getByRole('option', {
        name: /GPT-5\.6-Terra.*Balanced coding model/i,
      })
    );
    await settled(() =>
      expect(modelTrigger).toHaveAccessibleName('Model: GPT-5.6-Terra')
    );
    expect(effortTrigger).toHaveAccessibleName('Thinking: Low');
  });

  it('checks for new models on request without moving the current setup or focus', async () => {
    const refreshedCatalog: AgentModelCatalog = {
      ...CODEX_MODEL_CATALOG,
      effectiveModel: 'gpt-6-astra',
      effectiveModelLabel: 'GPT-6-Astra',
      effectiveModelSource: 'harness-recommended',
      effectiveEffort: 'medium',
      effectiveEffortLabel: 'Medium',
      effectiveEffortSource: 'model-default',
      models: [
        {
          id: 'gpt-6-astra',
          label: 'GPT-6-Astra',
          description: 'Most capable coding model.',
          defaultEffort: 'medium',
          efforts: CODEX_MODEL_CATALOG.models[0].efforts,
        },
        ...CODEX_MODEL_CATALOG.models,
      ],
      observedAt: 2,
    };
    let resolveRefresh!: (catalog: AgentModelCatalog) => void;
    const pendingRefresh = new Promise<AgentModelCatalog>(resolve => {
      resolveRefresh = resolve;
    });
    const listModels = vi.mocked(window.electron!.pty!.listAgentModels);
    listModels.mockImplementation(async (harness, _cwd, refresh) => {
      if (harness === 'codex' && refresh) return pendingRefresh;
      return harness === 'codex'
        ? CODEX_MODEL_CATALOG
        : harness === 'opencode'
          ? OPENCODE_MODEL_CATALOG
          : harness === 'grok'
            ? GROK_MODEL_CATALOG
            : CLAUDE_MODEL_CATALOG;
    });

    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        initialSource="codex"
        initialModel="gpt-5.6-terra"
        initialEffort="high"
        onLaunch={vi.fn(async () => true)}
      />
    );

    await openSetupDrawer();
    await settled(() =>
      expect(launcherAxis('Model')).toHaveAccessibleName('Model: GPT-5.6-Terra')
    );
    const setupOrder = () =>
      Array.from(
        document.querySelectorAll<HTMLElement>('[data-setup-chip]')
      ).map(setup => setup.dataset.setupId);
    const orderBefore = setupOrder();
    const refresh = screen.getByRole('button', {
      name: 'Check for new models',
    });
    refresh.focus();
    fireEvent.click(refresh);

    expect(listModels).toHaveBeenCalledWith('codex', '/project', true);
    expect(screen.getByRole('button', { name: 'Checking…' })).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Checking…' })).toHaveAttribute(
      'aria-busy',
      'true'
    );

    await act(async () => resolveRefresh(refreshedCatalog));
    await settled(() =>
      expect(screen.getByText('Models updated.')).toBeInTheDocument()
    );
    expect(
      screen.getByRole('button', { name: 'Check for new models' })
    ).toHaveFocus();
    expect(setupOrder()).toEqual(orderBefore);
    expect(launcherAxis('Model')).toHaveAccessibleName('Model: GPT-5.6-Terra');
    expect(launcherAxis('Thinking')).toHaveAccessibleName('Thinking: High');

    fireEvent.click(launcherAxis('Model'));
    expect(
      screen.getByRole('option', { name: /GPT-6-Astra/i })
    ).toBeInTheDocument();
  });

  it('keeps the last-known-good models when an explicit check fails', async () => {
    const listModels = vi.mocked(window.electron!.pty!.listAgentModels);
    listModels.mockImplementation(async (harness, _cwd, refresh) => {
      if (harness === 'codex' && refresh) {
        return {
          ...CODEX_MODEL_CATALOG,
          effectiveModel: null,
          effectiveModelLabel: 'Source default',
          effectiveModelSource: 'unavailable',
          effectiveEffort: null,
          effectiveEffortLabel: 'Unavailable',
          effectiveEffortSource: 'unavailable',
          models: [],
          catalogMode: 'unavailable',
        };
      }
      return harness === 'codex'
        ? CODEX_MODEL_CATALOG
        : harness === 'opencode'
          ? OPENCODE_MODEL_CATALOG
          : harness === 'grok'
            ? GROK_MODEL_CATALOG
            : CLAUDE_MODEL_CATALOG;
    });

    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        initialSource="codex"
        onLaunch={vi.fn(async () => true)}
      />
    );

    await openSetupDrawer();
    const refresh = screen.getByRole('button', {
      name: 'Check for new models',
    });
    refresh.focus();
    fireEvent.click(refresh);

    await settled(() =>
      expect(screen.getByText('Couldn’t check models.')).toBeInTheDocument()
    );
    expect(refresh).toHaveFocus();
    expect(launcherAxis('Model')).toHaveAccessibleName('Model: GPT-5.6-Sol');
    fireEvent.click(launcherAxis('Model'));
    expect(
      screen.getByRole('option', { name: /GPT-5\.6-Terra/i })
    ).toBeInTheDocument();
  });

  it('keeps an unknown Claude account default honest and routes selection to Claude Code', async () => {
    const sourceAction = vi.fn();
    window.electron!.agentSources.list = vi.fn(async () =>
      readyAgentSourceRegistry()
    );
    window.electron!.agentSources.act = sourceAction;
    const sourceOwnedClaude: AgentModelCatalog = {
      ...CLAUDE_MODEL_CATALOG,
      effectiveModel: null,
      effectiveModelLabel: 'Account default',
      effectiveModelSource: 'account-default',
      effectiveEffort: null,
      effectiveEffortLabel: 'Model default',
      effectiveEffortSource: 'unavailable',
      models: [],
      catalogMode: 'source-owned',
      selectionAction: 'choose-in-source',
    };
    window.electron!.pty!.listAgentModels = vi.fn(async harness =>
      harness === 'claude'
        ? sourceOwnedClaude
        : harness === 'codex'
          ? CODEX_MODEL_CATALOG
          : harness === 'grok'
            ? GROK_MODEL_CATALOG
            : OPENCODE_MODEL_CATALOG
    );
    const onLaunch = vi.fn(async () => true);
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        onLaunch={onLaunch}
      />
    );

    const drawer = screen.getByRole('button', {
      name: 'Adjust engine, model, thinking, permission',
    });
    await settled(() => expect(drawer).not.toBeDisabled());
    fireEvent.click(drawer);
    fireEvent.click(
      await settled(() =>
        screen.getByRole('button', { name: 'Model: Account default' })
      )
    );
    const chooser = localAgentSourceDeclaration('claude').chooseModel!;
    const modelAction = await settled(() =>
      screen.getByRole('button', { name: chooser.label })
    );
    fireEvent.click(modelAction);
    // BUG-275: Claude Code's own picker opens in a Shell here, never in
    // Terminal.
    await settled(() =>
      expect(onLaunch).toHaveBeenCalledWith({
        harness: 'shell',
        dir: '/project',
        shellCommand: chooser.command,
      })
    );
    expect(sourceAction).not.toHaveBeenCalled();
    await settled(() =>
      expect(document.querySelector('[data-agent-composer]')).toHaveAttribute(
        'aria-busy',
        'false'
      )
    );
    onLaunch.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await settled(() =>
      expect(onLaunch).toHaveBeenCalledWith(
        expect.objectContaining({ model: undefined, effort: undefined })
      )
    );
  });

  it('shows OpenCode without a default and blocks launch until a model is chosen', async () => {
    const openCodeWithoutDefault: AgentModelCatalog = {
      ...OPENCODE_MODEL_CATALOG,
      effectiveModel: null,
      effectiveModelLabel: 'Source default',
      effectiveModelSource: 'unavailable',
      effectiveEffort: null,
      effectiveEffortLabel: 'Model default',
      effectiveEffortSource: 'unavailable',
    };
    window.electron!.pty!.listAgentModels = vi.fn(async harness =>
      harness === 'claude'
        ? CLAUDE_MODEL_CATALOG
        : harness === 'codex'
          ? CODEX_MODEL_CATALOG
          : harness === 'grok'
            ? GROK_MODEL_CATALOG
            : openCodeWithoutDefault
    );
    const onLaunch = vi.fn(async () => true);
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        initialSource="opencode"
        onLaunch={onLaunch}
      />
    );

    const openCode = await settled(() =>
      screen.getByRole('radio', {
        name: /OpenCode/i,
      })
    );
    await settled(() =>
      expect(openCode).toHaveAttribute('aria-checked', 'true')
    );
    expect(openCode).toHaveTextContent('Choose a model');
    expect(screen.getByRole('button', { name: 'Start' })).toBeDisabled();
    expect(
      screen.getByText('Choose a model for OpenCode before starting.')
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole('button', {
        name: 'Adjust engine, model, thinking, permission',
      })
    );
    fireEvent.click(
      await settled(() =>
        screen.getByRole('button', { name: 'Model: Choose a model' })
      )
    );
    fireEvent.click(
      await settled(() =>
        screen.getByRole('option', { name: /Kimi K3.*OpenRouter/i })
      )
    );
    const start = screen.getByRole('button', { name: 'Start' });
    await settled(() => expect(start).not.toBeDisabled());
    fireEvent.click(start);

    await settled(() =>
      expect(onLaunch).toHaveBeenCalledWith(
        expect.objectContaining({
          harness: 'opencode',
          model: 'openrouter/moonshotai/kimi-k3',
        })
      )
    );
  });

  it('restores and reports a model choice with the durable draft', async () => {
    const onDraftChange = vi.fn();
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        initialSource="codex"
        initialModel="gpt-5.6-terra"
        initialEffort="high"
        onLaunch={vi.fn(async () => true)}
        onDraftChange={onDraftChange}
      />
    );

    await openSetupDrawer();
    await settled(() =>
      expect(launcherAxis('Model')).toHaveTextContent('GPT-5.6-Terra')
    );
    expect(onDraftChange).toHaveBeenCalledWith({
      draftModel: 'gpt-5.6-terra',
      draftEffort: 'high',
    });
    expect(launcherAxis('Thinking')).toHaveTextContent('High');
  });

  it('does not carry pending model or effort choices across Agent Sources', async () => {
    let resolveCodex!: (catalog: AgentModelCatalog) => void;
    const pendingCodex = new Promise<AgentModelCatalog>(resolve => {
      resolveCodex = resolve;
    });
    vi.mocked(window.electron!.pty!.listAgentModels).mockImplementation(
      async harness =>
        harness === 'codex' ? pendingCodex : CLAUDE_MODEL_CATALOG
    );
    const onDraftChange = vi.fn();
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        initialSource="codex"
        initialModel="gpt-5.6-terra"
        initialEffort="max"
        onLaunch={vi.fn(async () => true)}
        onDraftChange={onDraftChange}
      />
    );

    // Codex's catalog never arrives, so the launcher never settles: the whole
    // setup row stays placeholders and the drawer stays shut. ⌥arrows are the
    // engine control that survives that state, and the reported draft is what
    // the composer would hand back — which is the thing that must not be
    // overwritten by a catalog that lands late.
    await settled(() =>
      screen.getByText(/No Claude Code, Codex, or OpenCode conversations found/)
    );
    // The engine order only exists once the other sources have published their
    // catalogs, and nothing on screen announces that while the row is still
    // placeholders — so press the chord until the composer reports the move.
    await settled(() => {
      fireEvent.keyDown(
        screen.getByLabelText('Initial task for the new Agent'),
        { key: 'ArrowUp', altKey: true }
      );
      expect(
        onDraftChange.mock.calls.some(
          ([patch]) => patch?.draftSource && patch.draftSource !== 'codex'
        )
      ).toBe(true);
    });

    onDraftChange.mockClear();
    await act(async () => resolveCodex(CODEX_MODEL_CATALOG));
    expect(onDraftChange).not.toHaveBeenCalledWith(
      expect.objectContaining({ draftSource: 'codex' })
    );
    expect(onDraftChange).not.toHaveBeenCalledWith(
      expect.objectContaining({ draftModel: 'gpt-5.6-terra' })
    );
  });

  it('restores the selected harness policy when the palette focuses the composer', async () => {
    window.electron!.settings!.get = vi.fn().mockResolvedValue(
      readySettings({
        agentSources: {
          projectLastUsed: { '/project': 'claude' },
          sourceRecency: {},
          projectPermissionModes: {
            '/project': { claude: 'prompt', codex: 'auto' },
          },
        },
      })
    );
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        onLaunch={vi.fn(async () => true)}
      />
    );
    await openSetupDrawer();
    await settled(() =>
      expect(launcherAxis('Permission')).toHaveTextContent('Ask first')
    );

    act(() => {
      window.dispatchEvent(
        new CustomEvent(FOCUS_AGENT_COMPOSER_EVENT, { detail: 'codex' })
      );
    });

    await settled(() =>
      expect(launcherAxis('Engine')).toHaveTextContent('Codex')
    );
    expect(launcherAxis('Permission')).toHaveTextContent('Auto-review');
    await settled(() =>
      expect(
        screen.getByLabelText('Initial task for the new Agent')
      ).toHaveFocus()
    );
  });
});
