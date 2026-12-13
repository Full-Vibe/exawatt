import { act, fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import {
  AgentComposer,
  chooseLauncherAxis,
  CLAUDE_MODEL_CATALOG,
  composerReady,
  expectSelectedSetup,
  installComposerTestHarness,
  launcherAxis,
  openSetupDrawer,
  renderComposer,
  settled,
  setupDrawerHandle,
} from './launch-controls.test-support';
import type { AgentModelCatalog } from '@exawatt/core/desktop-bridge';

describe('Agent composer · interactions and drafts', () => {
  installComposerTestHarness();

  it('preserves typing while a clipboard image is being saved', async () => {
    let resolveClipboard!: (clip: { kind: 'image'; text: string }) => void;
    window.electron!.pty!.clipboardRead = vi.fn(
      () =>
        new Promise<{ kind: 'image'; text: string }>(resolve => {
          resolveClipboard = resolve;
        })
    );
    const onDraftChange = vi.fn();
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        initialTask="Review "
        onLaunch={vi.fn(async () => true)}
        onDraftChange={onDraftChange}
      />
    );
    const task = screen.getByLabelText('Initial task for the new Agent');
    fireEvent.keyDown(task, { key: 'v', ctrlKey: true });
    fireEvent.change(task, { target: { value: 'Review this diagram ' } });
    await act(async () =>
      resolveClipboard({ kind: 'image', text: '/tmp/diagram.png' })
    );
    expect(task).toHaveValue('Review this diagram /tmp/diagram.png ');
    expect(
      onDraftChange.mock.calls
        .filter(([patch]) => patch.draftTask !== undefined)
        .at(-1)?.[0]
    ).toEqual({
      draftTask: 'Review this diagram /tmp/diagram.png ',
    });
  });

  it('discards a clipboard completion belonging to a previous Project', async () => {
    let resolveClipboard!: (clip: { kind: 'image'; text: string }) => void;
    window.electron!.pty!.clipboardRead = vi.fn(
      () =>
        new Promise<{ kind: 'image'; text: string }>(resolve => {
          resolveClipboard = resolve;
        })
    );
    const onDraftChange = vi.fn();
    const view = renderComposer(
      <AgentComposer
        projectDir="/first"
        projectName="First"
        initialTask="First draft "
        onLaunch={vi.fn(async () => true)}
      />
    );
    fireEvent.keyDown(screen.getByLabelText('Initial task for the new Agent'), {
      key: 'v',
      ctrlKey: true,
    });
    view.rerender(
      <AgentComposer
        projectDir="/second"
        projectName="Second"
        initialTask="Second draft"
        onLaunch={vi.fn(async () => true)}
        onDraftChange={onDraftChange}
      />
    );
    await act(async () =>
      resolveClipboard({ kind: 'image', text: '/tmp/first.png' })
    );
    expect(screen.getByLabelText('Initial task for the new Agent')).toHaveValue(
      'Second draft'
    );
    expect(
      onDraftChange.mock.calls.some(([patch]) =>
        patch.draftTask?.includes('/tmp/first.png')
      )
    ).toBe(false);
  });

  it('retains both attachments when clipboard reads complete in one React batch', async () => {
    const reads: Array<(clip: { kind: 'image'; text: string }) => void> = [];
    window.electron!.pty!.clipboardRead = vi.fn(
      () =>
        new Promise<{ kind: 'image'; text: string }>(resolve =>
          reads.push(resolve)
        )
    );
    const onDraftChange = vi.fn();
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        onLaunch={vi.fn(async () => true)}
        onDraftChange={onDraftChange}
      />
    );
    const task = screen.getByLabelText('Initial task for the new Agent');
    fireEvent.keyDown(task, { key: 'v', ctrlKey: true });
    fireEvent.keyDown(task, { key: 'v', ctrlKey: true });
    await act(async () => {
      reads[0]({ kind: 'image', text: '/tmp/first.png' });
      reads[1]({ kind: 'image', text: '/tmp/second.png' });
    });
    expect(task).toHaveValue('/tmp/first.png /tmp/second.png ');
    expect(
      onDraftChange.mock.calls
        .filter(([patch]) => patch.draftTask !== undefined)
        .at(-1)?.[0]
    ).toEqual({ draftTask: '/tmp/first.png /tmp/second.png ' });
  });

  it('waits for requested attachments before launching without preventing typing', async () => {
    let resolveClipboard!: (clip: { kind: 'image'; text: string }) => void;
    window.electron!.pty!.clipboardRead = vi.fn(
      () =>
        new Promise<{ kind: 'image'; text: string }>(resolve => {
          resolveClipboard = resolve;
        })
    );
    const onLaunch = vi.fn(async () => true);
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        onLaunch={onLaunch}
      />
    );
    await composerReady();
    const task = screen.getByLabelText('Initial task for the new Agent');
    fireEvent.keyDown(task, { key: 'v', ctrlKey: true });
    expect(screen.getByRole('button', { name: 'Start' })).toBeDisabled();
    fireEvent.change(task, { target: { value: 'Inspect ' } });
    fireEvent.keyDown(task, { key: 'Enter' });
    expect(onLaunch).not.toHaveBeenCalled();
    await act(async () =>
      resolveClipboard({ kind: 'image', text: '/tmp/diagram.png' })
    );
    fireEvent.keyDown(task, { key: 'Enter' });
    await settled(() =>
      expect(onLaunch).toHaveBeenCalledWith(
        expect.objectContaining({ initialPrompt: 'Inspect /tmp/diagram.png' })
      )
    );
  });

  it('recovers from clipboard failure without losing the draft', async () => {
    window.electron!.pty!.clipboardRead = vi
      .fn()
      .mockRejectedValue(new Error('Clipboard unavailable'));
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        initialTask="Keep this draft"
        onLaunch={vi.fn(async () => true)}
      />
    );
    await composerReady();
    const task = screen.getByLabelText('Initial task for the new Agent');
    fireEvent.keyDown(task, { key: 'v', ctrlKey: true });
    await settled(() =>
      expect(screen.getByRole('button', { name: 'Start' })).not.toBeDisabled()
    );
    expect(task).toHaveValue('Keep this draft');
    expect(
      screen.getByText(/Could not read the clipboard/)
    ).toBeInTheDocument();
    window.electron!.pty!.clipboardRead = vi
      .fn()
      .mockResolvedValue({ kind: 'image', text: '/tmp/retry.png' });
    (task as HTMLTextAreaElement).setSelectionRange(
      'Keep this draft'.length,
      'Keep this draft'.length
    );
    fireEvent.keyDown(task, { key: 'v', ctrlKey: true });
    await settled(() =>
      expect(task).toHaveValue('Keep this draft/tmp/retry.png ')
    );
    expect(
      screen.queryByText(/Could not read the clipboard/)
    ).not.toBeInTheDocument();
  });

  it('does not restore focus after the operator moves away during a paste', async () => {
    let resolveClipboard!: (clip: { kind: 'image'; text: string }) => void;
    window.electron!.pty!.clipboardRead = vi.fn(
      () =>
        new Promise<{ kind: 'image'; text: string }>(resolve => {
          resolveClipboard = resolve;
        })
    );
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        onLaunch={vi.fn(async () => true)}
      />
    );
    await composerReady();
    const task = screen.getByLabelText('Initial task for the new Agent');
    task.focus();
    fireEvent.keyDown(task, { key: 'v', ctrlKey: true });
    const handle = setupDrawerHandle();
    handle.focus();
    await act(async () =>
      resolveClipboard({ kind: 'image', text: '/tmp/diagram.png' })
    );
    await act(async () => {
      await new Promise(resolve => requestAnimationFrame(resolve));
    });
    expect(handle).toHaveFocus();
  });

  it('pastes files copied in Finder as their paths, whatever their type', async () => {
    // What the page sees for a Finder copy: file items with names, no paths
    window.electron!.pty!.clipboardRead = vi.fn(async () => ({
      kind: 'files' as const,
      text: "'/Users/user/Q3 report.pdf' /Users/user/notes.txt",
    }));
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        initialTask="Summarize "
        onLaunch={vi.fn(async () => true)}
      />
    );
    await composerReady();
    const task = screen.getByLabelText('Initial task for the new Agent');
    (task as HTMLTextAreaElement).setSelectionRange(10, 10);
    const pasted = fireEvent.paste(task, {
      clipboardData: {
        items: [
          { kind: 'file', type: 'application/pdf' },
          { kind: 'file', type: 'text/plain' },
        ],
      },
    });
    expect(pasted).toBe(false);
    await settled(() =>
      expect(task).toHaveValue(
        "Summarize '/Users/user/Q3 report.pdf' /Users/user/notes.txt "
      )
    );
  });

  it('leaves a plain text paste to the textarea', async () => {
    const clipboardRead = vi.fn();
    window.electron!.pty!.clipboardRead = clipboardRead;
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        onLaunch={vi.fn(async () => true)}
      />
    );
    await composerReady();
    const pasted = fireEvent.paste(
      screen.getByLabelText('Initial task for the new Agent'),
      { clipboardData: { items: [{ kind: 'string', type: 'text/plain' }] } }
    );
    expect(pasted).toBe(true);
    expect(clipboardRead).not.toHaveBeenCalled();
  });

  it('recovers the controls when a launch request rejects', async () => {
    let rejectLaunch: ((error: Error) => void) | undefined;
    const onLaunch = vi.fn(
      () =>
        new Promise<boolean>((_resolve, reject) => {
          rejectLaunch = reject;
        })
    );
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        onLaunch={onLaunch}
      />
    );
    await composerReady();
    await expectSelectedSetup(/Claude Fable 5/);

    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    const startingButton = screen.getByRole('button', { name: 'Starting…' });
    expect(startingButton).toBeDisabled();
    expect(startingButton).toHaveAttribute('aria-busy', 'true');
    // Starting includes the final permission read. Reject only after
    // the request reaches the launch owner.
    await settled(() => expect(onLaunch).toHaveBeenCalled());
    rejectLaunch?.(new Error('IPC unavailable'));

    await settled(() =>
      expect(screen.getByRole('button', { name: 'Start' })).not.toBeDisabled()
    );
  });

  /**
   * BUG-041, the composer half. The workspace answers the first draft intent
   * by materialising the draft tab, which hands this composer the draft's
   * seeds IN PLACE — one element, reconciled, never remounted. The drawer the
   * operator is standing in has to survive that, seeds and all; it used to
   * close because the hand-off was a remount, and it must not start closing
   * again because some later effect resets on `initialSource` arriving.
   */
  it('keeps the open drawer and the chosen axis when the draft tab takes over the composer', async () => {
    const onDraftIntent = vi.fn();
    const view = renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        onLaunch={vi.fn(async () => true)}
        onDraftIntent={onDraftIntent}
      />
    );
    await composerReady();
    await openSetupDrawer();
    await chooseLauncherAxis('Engine', /^Codex/);
    await settled(() =>
      expect(launcherAxis('Model')).toHaveTextContent('GPT-5.6-Sol')
    );
    expect(onDraftIntent).toHaveBeenCalledWith(
      expect.objectContaining({ draftSource: 'codex', draftTouched: true })
    );
    expect(setupDrawerHandle()).toHaveAttribute('aria-expanded', 'true');

    view.rerender(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        initialSource="codex"
        initialModel="gpt-5.6-sol"
        initialEffort="low"
        onLaunch={vi.fn(async () => true)}
        onDraftChange={vi.fn()}
        onDraftIntent={vi.fn()}
      />
    );

    await settled(() =>
      expect(launcherAxis('Engine')).toHaveTextContent('Codex')
    );
    expect(setupDrawerHandle()).toHaveAttribute('aria-expanded', 'true');
    expect(launcherAxis('Model')).toHaveTextContent('GPT-5.6-Sol');
    expect(screen.getByLabelText('Initial task for the new Agent')).toHaveValue(
      ''
    );
  });

  it('focuses the goal field on mount (D21/D24)', async () => {
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        onLaunch={vi.fn(async () => true)}
      />
    );
    await settled(() =>
      expect(
        screen.getByLabelText('Initial task for the new Agent')
      ).toHaveFocus()
    );
  });

  it('launches the recommended source on a bare Enter (⌘T → ⏎)', async () => {
    let resolveModels: ((catalog: AgentModelCatalog) => void) | undefined;
    window.electron!.pty!.listAgentModels = vi.fn(
      () =>
        new Promise<AgentModelCatalog>(resolve => {
          resolveModels = resolve;
        })
    );
    const onLaunch = vi.fn(async () => true);
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        onLaunch={onLaunch}
      />
    );
    // Models are still detecting on purpose: the launcher has NOT settled, so
    // the setup drawer stays shut while Start already accepts a bare Enter on
    // the recommended source.
    await settled(() =>
      expect(screen.getByRole('button', { name: 'Start' })).not.toBeDisabled()
    );
    fireEvent.keyDown(screen.getByLabelText('Initial task for the new Agent'), {
      key: 'Enter',
    });
    await settled(() =>
      expect(onLaunch).toHaveBeenCalledWith(
        expect.objectContaining({
          harness: 'claude',
          dir: '/project',
          initialPrompt: undefined,
          model: undefined,
          effort: undefined,
        })
      )
    );
    await act(async () => {
      resolveModels?.(CLAUDE_MODEL_CATALOG);
      await Promise.resolve();
    });
  });

  it('cycles the Agent Source with Option+arrows while the goal field is empty', async () => {
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        onLaunch={vi.fn(async () => true)}
      />
    );
    await composerReady();
    await expectSelectedSetup(/Claude Fable 5/);
    await settled(() =>
      screen.getByText(
        'No Claude Code, Codex, or OpenCode conversations found for this Project.'
      )
    );
    const task = screen.getByLabelText('Initial task for the new Agent');
    const selected = (name: RegExp) =>
      expect(screen.getByRole('radio', { name })).toHaveAttribute(
        'aria-checked',
        'true'
      );

    fireEvent.keyDown(task, { key: 'ArrowDown', altKey: true });
    selected(/Codex/);
    fireEvent.keyDown(task, { key: 'ArrowDown', altKey: true });
    selected(/OpenCode/);
    fireEvent.keyDown(task, { key: 'ArrowDown', altKey: true });
    selected(/Claude Code/);
    fireEvent.keyDown(task, { key: 'ArrowUp', altKey: true });
    selected(/OpenCode/);
    fireEvent.keyDown(task, { key: 'ArrowUp', altKey: true });
    selected(/Codex/);
    await expectSelectedSetup(/GPT-5\.6-Sol/);

    // with text present, arrows are caret keys — the source stays put
    fireEvent.change(task, { target: { value: 'Fix the intake flow' } });
    fireEvent.keyDown(task, { key: 'ArrowDown' });
    selected(/Codex/);
  });

  it('does not launch when Enter is confirming IME composition', async () => {
    const onLaunch = vi.fn(async () => true);
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        onLaunch={onLaunch}
      />
    );
    await composerReady();
    await expectSelectedSetup(/Claude Fable 5/);
    const task = screen.getByLabelText('Initial task for the new Agent');

    fireEvent.keyDown(task, { key: 'Enter', isComposing: true });
    expect(onLaunch).not.toHaveBeenCalled();
    fireEvent.keyDown(task, { key: 'Enter' });
    await settled(() => expect(onLaunch).toHaveBeenCalledTimes(1));
  });

  it('restores a saved draft task on mount and survives the preferences load (D28)', async () => {
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        initialTask="Half-written task brief"
        onLaunch={vi.fn(async () => true)}
      />
    );
    const task = screen.getByLabelText('Initial task for the new Agent');
    expect(task).toHaveValue('Half-written task brief');
    // the preferences-load reset must restore the draft, not blank it
    await composerReady();
    expect(task).toHaveValue('Half-written task brief');
  });

  it('reports task and source edits to the draft tab (D28)', async () => {
    const onDraftChange = vi.fn();
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        onLaunch={vi.fn(async () => true)}
        onDraftChange={onDraftChange}
      />
    );
    await composerReady();
    await expectSelectedSetup(/Claude Fable 5/);
    await settled(() =>
      screen.getByText(
        'No Claude Code, Codex, or OpenCode conversations found for this Project.'
      )
    );
    const task = screen.getByLabelText('Initial task for the new Agent');
    fireEvent.change(task, { target: { value: 'Refactor the intake flow' } });
    expect(onDraftChange).toHaveBeenCalledWith({
      draftTask: 'Refactor the intake flow',
    });

    fireEvent.change(task, { target: { value: '' } });
    fireEvent.keyDown(task, { key: 'ArrowUp', altKey: true });
    fireEvent.keyDown(task, { key: 'ArrowUp', altKey: true });
    await settled(() =>
      expect(onDraftChange).toHaveBeenCalledWith(
        expect.objectContaining({
          draftSource: 'codex',
          draftModel: 'gpt-5.6-sol',
        })
      )
    );
    await settled(() =>
      screen.getByText(
        'No Claude Code, Codex, or OpenCode conversations found for this Project.'
      )
    );
  });

  it('separates operator intent from background composer hydration', async () => {
    const onDraftIntent = vi.fn();
    const onUserInteraction = vi.fn();
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        onLaunch={vi.fn(async () => true)}
        onDraftIntent={onDraftIntent}
        onUserInteraction={onUserInteraction}
      />
    );
    await expectSelectedSetup(/Claude Fable 5/);
    expect(onDraftIntent).not.toHaveBeenCalled();

    const task = screen.getByLabelText('Initial task for the new Agent');
    fireEvent.pointerDown(task);
    expect(onUserInteraction).toHaveBeenCalledTimes(1);
    fireEvent.change(task, { target: { value: 'Preserve this intent' } });
    expect(onDraftIntent).toHaveBeenCalledWith({
      draftTask: 'Preserve this intent',
      draftTouched: true,
    });
  });

  it('restores the complete draft launch configuration', async () => {
    const onLaunch = vi.fn(async () => true);
    const onDraftIntent = vi.fn();
    renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        initialWorktree
        initialBranch="agent/preserved-branch"
        initialRoadmapItemId="ENG-017"
        roadmapItems={[{ id: 'ENG-017', label: 'ENG-017 · UX hardening' }]}
        onLaunch={onLaunch}
        onDraftIntent={onDraftIntent}
      />
    );

    await composerReady();

    // The launch options have their own home, outside the catalog, and say
    // what is set while folded.
    const optionsTrigger = await settled(() => {
      const trigger = document.querySelector<HTMLButtonElement>(
        '[data-launch-options-trigger]'
      );
      expect(trigger).not.toBeNull();
      return trigger!;
    });
    expect(
      optionsTrigger.querySelector('[data-launch-options-summary]')
    ).toHaveTextContent('Worktree agent/preserved-branch · ENG-017');
    fireEvent.click(optionsTrigger);
    expect(
      await settled(() =>
        screen.getByRole('checkbox', { name: 'New git worktree' })
      )
    ).toBeChecked();
    expect(
      document.querySelector('[data-all-launch-configurations]')
    ).toBeNull();
    expect(
      screen.getByLabelText('Branch name for the new worktree')
    ).toHaveValue('agent/preserved-branch');
    expect(
      document.querySelector('[data-launch-options] [data-launch-roadmap-item]')
    ).toHaveValue('ENG-017');
    const branchField = screen.getByLabelText(
      'Branch name for the new worktree'
    );
    fireEvent.change(branchField, {
      target: { value: 'agent/revised-branch' },
    });
    expect(onDraftIntent).toHaveBeenCalledWith({
      draftBranch: 'agent/revised-branch',
      draftTouched: true,
    });
    // Enter in the branch field is Enter in a text field: the options sit
    // outside the form Start submits, so nothing starts (review finding 3).
    expect(branchField.closest('form')).toBeNull();
    fireEvent.keyDown(branchField, { key: 'Enter' });
    expect(onLaunch).not.toHaveBeenCalled();
    fireEvent.click(optionsTrigger);

    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await settled(() =>
      expect(onLaunch).toHaveBeenCalledWith(
        expect.objectContaining({
          worktreeBranch: 'agent/revised-branch',
          roadmapItemId: 'ENG-017',
        })
      )
    );
  });

  // BUG-017: the composer carried two hint lines — the launcher's and an older
  // copy in launch-controls, same chords under drifted words. Counted over the
  // whole rendered surface, so hiding one would not satisfy it either.
  it('states each composer chord exactly once', async () => {
    const { container } = renderComposer(
      <AgentComposer
        projectDir="/project"
        projectName="Project"
        onLaunch={vi.fn(async () => true)}
      />
    );
    await settled(() =>
      expect(screen.getByRole('button', { name: 'Start' })).toBeInTheDocument()
    );
    const hintOwners = container.querySelectorAll('[data-launcher-hints]');
    expect(hintOwners).toHaveLength(1);
    // Count the current owner's chords across the whole composer. Labels and
    // label/key order can change; a second hint line must still fail this.
    // Match modifier+key sequences together so ⇧⏎ is distinct from bare ⏎.
    const chordsIn = (text: string) =>
      text.match(/[⌘⌥⇧⌃]+(?:[↑↓⏎⇥]+|[A-Z0-9])|[↑↓⏎⇥]+/g) ?? [];
    const advertised = chordsIn(hintOwners[0].textContent ?? '');
    expect(advertised.length).toBeGreaterThan(0);
    const surfaceChords = chordsIn(container.textContent ?? '');
    for (const chord of new Set(advertised)) {
      expect(
        surfaceChords.filter(value => value === chord),
        chord
      ).toHaveLength(1);
    }
  });
});
