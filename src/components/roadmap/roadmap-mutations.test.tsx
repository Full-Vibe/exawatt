import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bridgeTimeoutMessage } from '@exawatt/core/desktop-bridge';
import {
  installBridgeDouble,
  removeBridgeDouble,
} from '@/test-support/desktop-bridge-double';
import { RoadmapPanel } from './roadmap-panel';
import { useProjectRoadmap } from './use-project-roadmap';

function Rail({ dir }: { dir: string }) {
  const { view, write, undo } = useProjectRoadmap(dir);
  return (
    <RoadmapPanel
      view={view}
      projectDir={dir}
      projectName={dir}
      projectColor={null}
      onSelectSession={vi.fn()}
      untriagedFeedback={null}
      onWrite={write}
      onUndo={undo}
    />
  );
}

const applied = {
  status: 'applied',
  permission: 'roadmap-state-write',
  contentHash: '01234567',
  undoToken: 'token',
} as const;
const undone = { status: 'applied', contentHash: '87654321' } as const;

function setup() {
  const read = vi.fn(async (dir: string) => ({
    status: 'ok' as const,
    file: 'ROADMAP.md',
    mtimeMs: 1,
    text: `---\nexawatt-roadmap: v2\n---\n\n## Now\n\n### ${dir === '/a' ? 'AA' : 'BB'}-001 Task\n`,
  }));
  const writeState = vi.fn().mockResolvedValue(applied);
  const undoState = vi.fn().mockResolvedValue(undone);
  installBridgeDouble({
    roadmap: {
      read,
      writeState,
      undoState,
      activity: vi.fn().mockResolvedValue({ changes: [], landings: null }),
    },
  });
  const { rerender } = render(<Rail dir="/a" />);
  return {
    read,
    writeState,
    undoState,
    switchProject: () => rerender(<Rail dir="/b" />),
  };
}

function notice(phase: string) {
  return document.querySelector(`[data-roadmap-write-state="${phase}"]`);
}

async function edit() {
  await waitFor(() =>
    expect(
      document.querySelector('[data-roadmap-row="AA-001"]')
    ).toBeInTheDocument()
  );
  fireEvent.click(document.querySelector('[data-roadmap-row="AA-001"]')!);
  const status = screen.getByRole('combobox');
  fireEvent.change(status, { target: { value: 'next' } });
  return status;
}

async function undo() {
  await waitFor(() => expect(notice('applied')).toBeInTheDocument());
  fireEvent.click(notice('applied')!.querySelector('button')!);
}

describe('roadmap mutation replies', () => {
  afterEach(removeBridgeDouble);

  it('releases the controls after a rejected request without exposing the rejection', async () => {
    const { writeState } = setup();
    writeState.mockRejectedValueOnce(new Error('sensitive path'));
    const status = await edit();
    await waitFor(() => expect(notice('failed')).toBeInTheDocument());
    expect(notice('failed')!.textContent).not.toContain('sensitive path');
    expect(status).toBeEnabled();
    fireEvent.change(status, { target: { value: 'later' } });
    await undo();
    await waitFor(() =>
      expect(notice('applied')?.querySelector('button')).toBeNull()
    );
    expect(writeState).toHaveBeenCalledTimes(2);
  });

  it.each(['write', 'undo'] as const)(
    'rechecks the file without replaying an unanswered %s',
    async action => {
      const { read, writeState, undoState } = setup();
      const isUndo = action === 'undo';
      (isUndo ? undoState : writeState).mockRejectedValueOnce(
        new Error(bridgeTimeoutMessage(`roadmap:${action}-state`, 30_000))
      );
      const status = await edit();
      if (isUndo) await undo();
      await waitFor(() => expect(notice('failed')).toBeInTheDocument());
      expect(status).toBeEnabled();
      expect(notice('failed')!.textContent).not.toContain('bridge-timeout');
      expect(read).toHaveBeenCalledTimes(isUndo ? 3 : 2);
      expect(writeState).toHaveBeenCalledOnce();
      expect(undoState).toHaveBeenCalledTimes(isUndo ? 1 : 0);
    }
  );

  it.each(['write', 'undo'] as const)(
    'ignores a late %s reply after switching Projects',
    async action => {
      const { read, writeState, undoState, switchProject } = setup();
      let finish!: () => void;
      const reply = new Promise<typeof applied | typeof undone>(resolve => {
        finish = () => resolve(action === 'undo' ? undone : applied);
      });
      (action === 'undo' ? undoState : writeState).mockReturnValueOnce(reply);
      const status = await edit();
      if (action === 'undo') await undo();
      expect(status).toBeDisabled();
      switchProject();
      await waitFor(() =>
        expect(
          document.querySelector('[data-roadmap-row="BB-001"]')
        ).toBeInTheDocument()
      );
      await act(async () => {
        finish();
        await reply;
      });
      expect(read).toHaveBeenLastCalledWith('/b');
      expect(
        document.querySelector('[data-roadmap-row="BB-001"]')
      ).toBeInTheDocument();
      expect(document.querySelector('[data-roadmap-write-state]')).toBeNull();
    }
  );
});
