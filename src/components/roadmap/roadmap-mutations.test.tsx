import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bridgeTimeoutMessage,
  type RoadmapReadResult,
} from '@exawatt/core/desktop-bridge';
import {
  installBridgeDouble,
  removeBridgeDouble,
} from '@/test-support/desktop-bridge-double';
import { RoadmapPanel } from './roadmap-panel';
import { useProjectRoadmap } from './use-project-roadmap';

function Rail({ dir }: { dir: string | null }) {
  const { view, write, undo } = useProjectRoadmap(dir);
  return (
    <div data-read-state={view.status}>
      <RoadmapPanel
        view={view}
        projectDir={dir ?? 'folderless'}
        projectName={dir}
        projectColor={null}
        onSelectSession={vi.fn()}
        untriagedFeedback={null}
        onWrite={write}
        onUndo={undo}
      />
    </div>
  );
}

const applied = {
  status: 'applied',
  permission: 'roadmap-state-write',
  contentHash: '01234567',
  undoToken: 'token',
} as const;
const undone = { status: 'applied', contentHash: '87654321' } as const;

function documentFor(dir: string, milestones = 'M1 First\n- [ ] M2 Second') {
  return {
    status: 'ok' as const,
    file: 'ROADMAP.md',
    mtimeMs: 1,
    text: `---\nexawatt-roadmap: v2\n---\n\n## Now\n\n### ${dir === '/a' ? 'AA' : 'BB'}-001 Task\n\nMilestones:\n\n- [ ] ${milestones}\n`,
  };
}

function setup() {
  const read = vi.fn(
    async (dir: string): Promise<RoadmapReadResult> => documentFor(dir)
  );
  const onFileChanged = vi.fn().mockReturnValue(() => {});
  const writeState = vi.fn().mockResolvedValue(applied);
  const undoState = vi.fn().mockResolvedValue(undone);
  installBridgeDouble({
    roadmap: {
      read,
      onFileChanged,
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
    switchProject: (dir: string | null = '/b') => rerender(<Rail dir={dir} />),
    fileChanged: () => onFileChanged.mock.calls[0][0]({ projectDir: '/a' }),
  };
}

function notice(phase: string) {
  return document.querySelector(`[data-roadmap-write-state="${phase}"]`);
}

async function openItem() {
  await waitFor(() =>
    expect(
      document.querySelector('[data-roadmap-row="AA-001"]')
    ).toBeInTheDocument()
  );
  fireEvent.click(document.querySelector('[data-roadmap-row="AA-001"]')!);
}

async function edit() {
  await openItem();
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

  it('drops an outstanding file recheck when the next Project lacks a folder', async () => {
    const { read, writeState, switchProject } = setup();
    let finish!: () => void;
    const delayed = new Promise<RoadmapReadResult>(resolve => {
      finish = () => resolve(documentFor('/a'));
    });
    read.mockReturnValueOnce(delayed);
    writeState.mockRejectedValueOnce(
      new Error(bridgeTimeoutMessage('roadmap:write-state', 30_000))
    );
    await edit();
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    switchProject(null);
    await act(async () => {
      finish();
      await delayed;
    });
    expect(
      document.querySelector('[data-roadmap-project="folderless"]')
    ).toBeInTheDocument();
    expect(document.querySelector('[data-roadmap-row]')).toBeNull();
    expect(document.querySelector('[data-roadmap-file]')).toBeNull();
  });

  it.each(['timeout', 'rejection', 'read-error'])(
    'keeps an unanswered edit and a failed recheck safe (%s)',
    async kind => {
      const { read, writeState } = setup();
      const detail =
        kind === 'timeout'
          ? bridgeTimeoutMessage('roadmap:read', 30_000)
          : '/private/fixture/ROADMAP.md';
      if (kind === 'read-error')
        read.mockResolvedValueOnce({ status: 'error', error: detail });
      else read.mockRejectedValueOnce(new Error(detail));
      writeState.mockRejectedValueOnce(
        new Error(bridgeTimeoutMessage('roadmap:write-state', 30_000))
      );
      await edit();
      await waitFor(() =>
        expect(
          document.querySelector('[data-read-state="error"]')
        ).toBeInTheDocument()
      );
      expect(document.body.textContent).not.toContain(detail);
      expect(notice('failed')).toBeInTheDocument();
      expect(writeState).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledTimes(2);
    }
  );

  it('withdraws one-time permission if a different milestone takes the selected line', async () => {
    const { read, writeState, fileChanged } = setup();
    writeState.mockResolvedValueOnce({
      status: 'permission-required',
      permission: 'roadmap-state-write',
      message: 'Confirm',
    });
    await openItem();
    fireEvent.click(
      document.querySelector('[data-roadmap-milestone="0"] button')!
    );
    await waitFor(() => expect(notice('permission')).toBeInTheDocument());
    read.mockResolvedValueOnce(documentFor('/a', 'M2 Second\n- [ ] M1 First'));
    await act(async () => {
      fileChanged();
    });
    expect(notice('permission')).toBeNull();
    expect(notice('failed')).toBeInTheDocument();
    expect(writeState).toHaveBeenCalledOnce();
    expect(
      document.querySelector('[data-roadmap-milestone="0"] button')
    ).toBeEnabled();
  });

  it('refreshes the file on a stale refusal without repeating a confirmed edit', async () => {
    const { read, writeState } = setup();
    writeState
      .mockResolvedValueOnce({
        status: 'permission-required',
        permission: 'roadmap-state-write',
        message: 'Confirm',
      })
      .mockResolvedValueOnce({
        status: 'refused',
        permission: 'roadmap-state-write',
        message: 'Changed',
      });
    await edit();
    await waitFor(() => expect(notice('permission')).toBeInTheDocument());
    fireEvent.click(notice('permission')!.querySelector('button')!);
    await waitFor(() => expect(notice('failed')).toBeInTheDocument());
    expect(writeState).toHaveBeenCalledTimes(2);
    expect(writeState.mock.calls[1][0]).toEqual({
      ...writeState.mock.calls[0][0],
      confirmed: true,
    });
    expect(read).toHaveBeenCalledTimes(2);
  });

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
