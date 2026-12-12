import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  MessageBoxOptions,
  MessageBoxReturnValue,
  OpenDialogReturnValue,
} from 'electron';
import {
  createNativeDialogBroker,
  SHEET_PRESENTATION_DEADLINE_MS,
  UNSETTLED_CALL_HOLD_MS,
  type DialogParent,
} from './native-dialogs';

type WindowEvent = 'sheet-begin' | 'sheet-end' | 'closed';

/**
 * A window as the broker sees it. Only the test announces sheets, the way
 * only AppKit does: `beginSheet` / `endSheet` stand for `sheet-begin` /
 * `sheet-end`, whoever showed the sheet (the broker's own panel, or one
 * Chromium shows itself).
 */
function window(id: number) {
  const listeners = new Map<WindowEvent, Array<() => void>>();
  let destroyed = false;
  const emit = (event: WindowEvent) => {
    for (const listener of listeners.get(event) ?? []) listener();
  };
  const state = { visible: true, minimized: false };
  return {
    id,
    state,
    focus: vi.fn(),
    isDestroyed: () => destroyed,
    // Electron: a minimized window is not visible.
    isVisible: () => state.visible && !state.minimized,
    isMinimized: () => state.minimized,
    isFocused: () => true,
    isFullScreen: () => false,
    on(event: WindowEvent, listener: () => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      return this;
    },
    beginSheet: () => emit('sheet-begin'),
    endSheet: () => emit('sheet-end'),
    close() {
      destroyed = true;
      emit('closed');
    },
  } satisfies DialogParent & Record<string, unknown>;
}
type TestWindow = ReturnType<typeof window>;

/**
 * Native panels and boxes the test answers, no more capable than Electron's
 * (v43.8.3): an open dialog cannot be closed; a box that is a sheet answers
 * its cancel button when its signal aborts; a box with no parent is
 * `runModal`, which no signal closes.
 */
function natives() {
  const panels: Array<{
    parent: TestWindow | null;
    title: string | undefined;
    answer: (value: OpenDialogReturnValue) => void;
    fail: (error: Error) => void;
  }> = [];
  const boxes: Array<{
    parent: TestWindow | null;
    options: MessageBoxOptions;
    answer: (value: MessageBoxReturnValue) => void;
  }> = [];
  const showOpenDialog = vi.fn(
    (parent: TestWindow | null, options: Electron.OpenDialogOptions) =>
      new Promise<OpenDialogReturnValue>((answer, fail) => {
        panels.push({ parent, title: options.title, answer, fail });
      })
  );
  const showMessageBox = vi.fn(
    (parent: TestWindow | null, options: MessageBoxOptions) =>
      new Promise<MessageBoxReturnValue>(answer => {
        boxes.push({ parent, options, answer });
        if (!parent) return;
        options.signal?.addEventListener('abort', () =>
          answer({ response: options.cancelId ?? 0, checkboxChecked: false })
        );
      })
  );
  return { panels, boxes, showOpenDialog, showMessageBox };
}

function broker(
  overrides: Partial<
    Parameters<typeof createNativeDialogBroker<TestWindow>>[0]
  > = {}
) {
  const record = vi.fn();
  const native = natives();
  const dialogs = createNativeDialogBroker<TestWindow>({
    platform: 'darwin',
    showOpenDialog: native.showOpenDialog,
    showMessageBox: native.showMessageBox,
    record,
    ...overrides,
  });
  return { dialogs, record, native };
}

const picked = (path: string): OpenDialogReturnValue => ({
  canceled: false,
  filePaths: [path],
});
const cancelled: OpenDialogReturnValue = { canceled: true, filePaths: [] };
const pressed = (response: number): MessageBoxReturnValue => ({
  response,
  checkboxChecked: false,
});
const answered = (response: number) => ({
  status: 'answered',
  response,
  checkboxChecked: false,
});
const QUIT: MessageBoxOptions = {
  message: 'Quit?',
  buttons: ['Cancel', 'Quit'],
  cancelId: 0,
};

afterEach(() => {
  vi.useRealTimers();
});

describe('native dialog broker: folder requests', () => {
  it('attaches the folder picker to the window that asked', async () => {
    const { dialogs, native } = broker();
    const parent = window(1);
    const request = dialogs.openDirectory(parent, 'Open Project');
    await vi.waitFor(() => expect(native.panels).toHaveLength(1));
    parent.beginSheet();
    native.panels[0].answer(picked('/project'));

    await expect(request).resolves.toEqual({
      status: 'picked',
      path: '/project',
    });
    expect(parent.focus).toHaveBeenCalledOnce();
    expect(native.showOpenDialog).toHaveBeenCalledWith(parent, {
      title: 'Open Project',
      properties: ['openDirectory', 'createDirectory'],
    });
  });

  it('answers a request AppKit never begins a sheet for, and records the window it happened on', async () => {
    vi.useFakeTimers();
    const { dialogs, native, record } = broker();
    const parent = window(1);
    const request = dialogs.openDirectory(parent, 'Open Project');
    await vi.waitFor(() => expect(native.panels).toHaveLength(1));

    await vi.advanceTimersByTimeAsync(SHEET_PRESENTATION_DEADLINE_MS);

    await expect(request).resolves.toEqual({
      status: 'failed',
      reason: 'not-presented',
    });
    expect(record).toHaveBeenCalledWith(
      'native-dialog.failed',
      expect.objectContaining({
        kind: 'open-directory',
        reason: 'not-presented',
        asked: true,
        sheets: 0,
        activeKind: 'open-directory',
        activeBegun: false,
        activeForMs: SHEET_PRESENTATION_DEADLINE_MS,
        windowVisible: true,
        windowMinimized: false,
        windowFocused: true,
        windowFullScreen: false,
      })
    );
  });

  it('holds the window for a late panel instead of stacking a retry beside it', async () => {
    vi.useFakeTimers();
    const { dialogs, native, record } = broker();
    const parent = window(1);
    const first = dialogs.openDirectory(parent, 'Open Project');
    expect(native.panels).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(SHEET_PRESENTATION_DEADLINE_MS);
    await expect(first).resolves.toMatchObject({ reason: 'not-presented' });

    // The operator retries; the first panel is still outstanding natively.
    const retry = dialogs.openDirectory(parent, 'Open Project');
    await vi.advanceTimersByTimeAsync(SHEET_PRESENTATION_DEADLINE_MS / 2);
    expect(native.panels).toHaveLength(1);

    // AppKit shows the first panel after all, and the operator picks in it.
    // The pick does nothing, and only then is the retry asked.
    parent.beginSheet();
    expect(native.panels).toHaveLength(1);
    parent.endSheet();
    native.panels[0].answer(picked('/late'));
    await vi.advanceTimersByTimeAsync(0);
    expect(native.panels).toHaveLength(2);
    expect(record).toHaveBeenCalledWith(
      'native-dialog.late-answer',
      expect.objectContaining({
        kind: 'open-directory',
        status: 'picked',
        lateMs: SHEET_PRESENTATION_DEADLINE_MS / 2,
        begun: true,
      })
    );

    parent.beginSheet();
    native.panels[1].answer(picked('/retry'));
    parent.endSheet();
    await expect(retry).resolves.toEqual({ status: 'picked', path: '/retry' });
  });

  it('refuses a retry behind a late panel the operator leaves open, without a second panel', async () => {
    vi.useFakeTimers();
    const { dialogs, native } = broker();
    const parent = window(1);
    void dialogs.openDirectory(parent, 'Open Project');
    await vi.waitFor(() => expect(native.panels).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(SHEET_PRESENTATION_DEADLINE_MS);

    const retry = dialogs.openDirectory(parent, 'Open Project');
    parent.beginSheet();
    await vi.advanceTimersByTimeAsync(SHEET_PRESENTATION_DEADLINE_MS);

    await expect(retry).resolves.toEqual({ status: 'failed', reason: 'busy' });
    expect(native.panels).toHaveLength(1);
  });

  it('answers a retry behind a panel that never appears within its own deadline', async () => {
    vi.useFakeTimers();
    const { dialogs, native } = broker();
    const parent = window(1);
    void dialogs.openDirectory(parent, 'Open Project');
    await vi.waitFor(() => expect(native.panels).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(SHEET_PRESENTATION_DEADLINE_MS);

    const retry = dialogs.openDirectory(parent, 'Open Project');
    await vi.advanceTimersByTimeAsync(SHEET_PRESENTATION_DEADLINE_MS);

    await expect(retry).resolves.toEqual({
      status: 'failed',
      reason: 'not-presented',
    });
    expect(native.panels).toHaveLength(1);
  });

  // BUG-355: this call held its window's turn for four days.
  it('gives a window back from a panel that never begins and never settles', async () => {
    vi.useFakeTimers();
    const { dialogs, native, record } = broker();
    const parent = window(1);
    void dialogs.openDirectory(parent, 'Open Project');
    await vi.waitFor(() => expect(native.panels).toHaveLength(1));

    await vi.advanceTimersByTimeAsync(UNSETTLED_CALL_HOLD_MS);

    expect(record).toHaveBeenCalledWith(
      'native-dialog.turn-released',
      expect.objectContaining({
        kind: 'open-directory',
        heldMs: UNSETTLED_CALL_HOLD_MS,
        begun: false,
        windowVisible: true,
      })
    );
    const retry = dialogs.openDirectory(parent, 'Open Project');
    await vi.waitFor(() => expect(native.panels).toHaveLength(2));
    parent.beginSheet();
    native.panels[1].answer(picked('/retry'));
    parent.endSheet();
    await expect(retry).resolves.toEqual({ status: 'picked', path: '/retry' });
  });

  it('ends a request whose sheet closed without an answer, and gives the window back', async () => {
    vi.useFakeTimers();
    const { dialogs, native, record } = broker();
    const parent = window(1);
    const request = dialogs.openDirectory(parent, 'Open Project');
    await vi.waitFor(() => expect(native.panels).toHaveLength(1));
    parent.beginSheet();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    parent.endSheet();

    await vi.advanceTimersByTimeAsync(UNSETTLED_CALL_HOLD_MS);

    await expect(request).resolves.toMatchObject({
      status: 'failed',
      reason: 'error',
    });
    expect(record).toHaveBeenCalledWith(
      'native-dialog.turn-released',
      expect.objectContaining({ kind: 'open-directory', begun: true })
    );
    void dialogs.openDirectory(parent, 'Open Project');
    await vi.waitFor(() => expect(native.panels).toHaveLength(2));
  });

  it('waits as long as the operator needs once the sheet has begun', async () => {
    vi.useFakeTimers();
    const { dialogs, native, record } = broker();
    const parent = window(1);
    const request = dialogs.openDirectory(parent, 'Open Project');
    await vi.waitFor(() => expect(native.panels).toHaveLength(1));
    parent.beginSheet();

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    native.panels[0].answer(picked('/slow'));

    await expect(request).resolves.toEqual({ status: 'picked', path: '/slow' });
    expect(record).not.toHaveBeenCalled();
  });

  it('waits behind a sheet Chromium shows itself, and asks when it closes', async () => {
    vi.useFakeTimers();
    const { dialogs, native } = broker();
    const parent = window(1);
    dialogs.watch(parent);
    // An <input type="file"> chooser, which never goes through the broker.
    parent.beginSheet();

    const request = dialogs.openDirectory(parent, 'Open Project');
    await vi.advanceTimersByTimeAsync(SHEET_PRESENTATION_DEADLINE_MS / 2);
    expect(native.panels).toHaveLength(0);

    parent.endSheet();
    await vi.waitFor(() => expect(native.panels).toHaveLength(1));
    parent.beginSheet();
    native.panels[0].answer(picked('/after'));
    await expect(request).resolves.toEqual({
      status: 'picked',
      path: '/after',
    });
  });

  // A sheet count that is ever wrong must not hold a request for good.
  it('refuses a request still behind a sheet at the deadline, and says what was up', async () => {
    vi.useFakeTimers();
    const { dialogs, native, record } = broker();
    const parent = window(1);
    dialogs.watch(parent);
    parent.beginSheet();
    await vi.advanceTimersByTimeAsync(60_000);

    const request = dialogs.openDirectory(parent, 'Open Project');
    await vi.advanceTimersByTimeAsync(SHEET_PRESENTATION_DEADLINE_MS);

    await expect(request).resolves.toEqual({
      status: 'failed',
      reason: 'busy',
    });
    expect(native.panels).toHaveLength(0);
    expect(record).toHaveBeenCalledWith(
      'native-dialog.failed',
      expect.objectContaining({
        reason: 'busy',
        asked: false,
        sheets: 1,
        sheetForMs: 60_000 + SHEET_PRESENTATION_DEADLINE_MS,
        activeKind: null,
      })
    );
  });

  it('refuses a second picker on the same window instead of answering it with the first folder', async () => {
    const { dialogs, native } = broker();
    const parent = window(1);
    const first = dialogs.openDirectory(parent, 'Open Project');
    const second = dialogs.openDirectory(parent, 'Locate Moved Project');

    await expect(second).resolves.toEqual({ status: 'failed', reason: 'busy' });
    await vi.waitFor(() => expect(native.panels).toHaveLength(1));
    parent.beginSheet();
    native.panels[0].answer(picked('/first'));
    await expect(first).resolves.toEqual({ status: 'picked', path: '/first' });
  });

  it('never answers one window with the folder another window picked', async () => {
    const { dialogs, native } = broker();
    const a = window(1);
    const b = window(2);
    const fromA = dialogs.openDirectory(a, 'Open Project');
    const fromB = dialogs.openDirectory(b, 'Locate Moved Project');
    await vi.waitFor(() => expect(native.panels).toHaveLength(2));
    a.beginSheet();
    b.beginSheet();
    native.panels[0].answer(picked('/a'));
    native.panels[1].answer(cancelled);

    await expect(fromA).resolves.toEqual({ status: 'picked', path: '/a' });
    await expect(fromB).resolves.toEqual({ status: 'cancelled' });
  });

  it('turns a thrown native call into a failure with its reason', async () => {
    const { dialogs, native, record } = broker();
    const parent = window(1);
    const request = dialogs.openDirectory(parent, 'Open Project');
    await vi.waitFor(() => expect(native.panels).toHaveLength(1));
    native.panels[0].fail(new Error('NSOpenPanel unavailable'));

    await expect(request).resolves.toEqual({
      status: 'failed',
      reason: 'error',
      detail: 'NSOpenPanel unavailable',
    });
    expect(record).toHaveBeenCalledWith(
      'native-dialog.failed',
      expect.objectContaining({ reason: 'error' })
    );
  });

  it('cancels a folder request whose window is gone, without a panel', async () => {
    const { dialogs, native, record } = broker();
    const parent = window(1);
    parent.close();

    await expect(
      dialogs.openDirectory(parent, 'Open Project')
    ).resolves.toEqual({ status: 'cancelled' });
    await expect(dialogs.openDirectory(null, 'Open Project')).resolves.toEqual({
      status: 'cancelled',
    });
    expect(native.showOpenDialog).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledWith('native-dialog.window-gone', {
      kind: 'open-directory',
    });
  });

  it('cancels a folder request, waiting or asked, when its window closes', async () => {
    const { dialogs, native } = broker();
    const waitingOn = window(1);
    void dialogs.messageBoxOnWindow(waitingOn, { message: 'Reload?' });
    const waiting = dialogs.openDirectory(waitingOn, 'Open Project');
    await vi.waitFor(() => expect(native.boxes).toHaveLength(1));
    waitingOn.beginSheet();
    waitingOn.close();
    await expect(waiting).resolves.toEqual({ status: 'cancelled' });
    expect(native.showOpenDialog).not.toHaveBeenCalled();

    const askedOn = window(2);
    const asked = dialogs.openDirectory(askedOn, 'Open Project');
    await vi.waitFor(() => expect(native.panels).toHaveLength(1));
    askedOn.beginSheet();
    askedOn.close();
    await expect(asked).resolves.toEqual({ status: 'cancelled' });
  });

  it('does not wait for a sheet on platforms without one', async () => {
    vi.useFakeTimers();
    const { dialogs, native } = broker({ platform: 'linux' });
    const request = dialogs.openDirectory(window(1), 'Open Project');
    await vi.waitFor(() => expect(native.panels).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(UNSETTLED_CALL_HOLD_MS * 5);
    native.panels[0].answer(picked('/p'));
    await expect(request).resolves.toEqual({ status: 'picked', path: '/p' });
  });

  it('recovers a lost folder panel on platforms without sheet events and discards its late answer', async () => {
    vi.useFakeTimers();
    const { dialogs, native, record } = broker({ platform: 'linux' });
    const parent = window(1);
    const first = dialogs.openDirectory(parent);
    await vi.runOnlyPendingTimersAsync();
    expect(record).toHaveBeenCalledWith(
      'native-dialog.turn-released',
      expect.objectContaining({ kind: 'open-directory' })
    );
    await expect(first).resolves.toMatchObject({ status: 'failed' });
    const second = dialogs.openDirectory(parent);
    expect(native.panels).toHaveLength(2);
    native.panels[0].answer(picked('/lost'));
    native.panels[1].answer(picked('/new'));
    await expect(second).resolves.toEqual({ status: 'picked', path: '/new' });
    expect(record).toHaveBeenCalledWith(
      'native-dialog.late-answer',
      expect.objectContaining({ kind: 'open-directory' })
    );
  });

  it('falls back to the default title for an unusable one', async () => {
    const { dialogs, native } = broker();
    const parent = window(1);
    void dialogs.openDirectory(parent, 'x'.repeat(200));
    await vi.waitFor(() => expect(native.panels).toHaveLength(1));
    expect(native.panels[0].title).toBe('Open project directory');
  });
});

describe('native dialog broker: a question the operator is waiting on', () => {
  it("takes its window's turn after the picker, as a sheet", async () => {
    const { dialogs, native, record } = broker();
    const parent = window(1);
    const picker = dialogs.openDirectory(parent, 'Open Project');
    const confirm = dialogs.messageBox(parent, QUIT);
    await vi.waitFor(() => expect(native.panels).toHaveLength(1));
    expect(native.showMessageBox).not.toHaveBeenCalled();
    parent.beginSheet();
    native.panels[0].answer(cancelled);
    parent.endSheet();
    await expect(picker).resolves.toEqual({ status: 'cancelled' });

    await vi.waitFor(() => expect(native.boxes).toHaveLength(1));
    expect(native.boxes[0].parent).toBe(parent);
    expect(native.boxes[0].options).toMatchObject({
      message: 'Quit?',
      buttons: ['Cancel', 'Quit'],
    });
    parent.beginSheet();
    native.boxes[0].answer(pressed(1));
    await expect(confirm).resolves.toEqual(answered(1));
    expect(record).not.toHaveBeenCalled();
  });

  // BUG-355, as it happened: a folder panel is asked, never begins and never
  // settles; a retry fails behind it; then the operator quits.
  it('asks the quit confirmation while a lost folder panel still holds the window', async () => {
    vi.useFakeTimers();
    const { dialogs, native, record } = broker();
    const parent = window(1);
    const browse = dialogs.openDirectory(parent, 'Open Project');
    await vi.waitFor(() => expect(native.panels).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(SHEET_PRESENTATION_DEADLINE_MS);
    await expect(browse).resolves.toMatchObject({ reason: 'not-presented' });
    const retry = dialogs.openDirectory(parent, 'Open Project');
    await vi.advanceTimersByTimeAsync(SHEET_PRESENTATION_DEADLINE_MS);
    await expect(retry).resolves.toMatchObject({ reason: 'not-presented' });

    const confirm = dialogs.messageBox(parent, QUIT);

    // Asked at once, with no window to depend on, and not answered for him.
    await vi.waitFor(() => expect(native.boxes).toHaveLength(1));
    expect(native.boxes[0].parent).toBeNull();
    let settled = false;
    void confirm.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(settled).toBe(false);
    native.boxes[0].answer(pressed(1));
    await expect(confirm).resolves.toEqual(answered(1));
    expect(record).toHaveBeenCalledWith(
      'native-dialog.asked-app-modal',
      expect.objectContaining({
        kind: 'message-box',
        why: 'window-busy',
        activeKind: 'open-directory',
        activeBegun: false,
      })
    );
  });

  it('asks app-modal when its own sheet never begins, and closes the sheet it asked for', async () => {
    vi.useFakeTimers();
    const { dialogs, native, record } = broker();
    // A sheet AppKit never begins and never settles, even when closed.
    native.showMessageBox.mockImplementationOnce((parent, options) => {
      native.boxes.push({ parent, options, answer: () => undefined });
      return new Promise(() => {});
    });
    const parent = window(1);
    const confirm = dialogs.messageBox(parent, QUIT);
    await vi.waitFor(() => expect(native.boxes).toHaveLength(1));
    expect(native.boxes[0].parent).toBe(parent);

    await vi.advanceTimersByTimeAsync(SHEET_PRESENTATION_DEADLINE_MS);

    expect(native.boxes[0].options.signal?.aborted).toBe(true);
    expect(native.boxes).toHaveLength(2);
    expect(native.boxes[1].parent).toBeNull();
    native.boxes[1].answer(pressed(0));
    await expect(confirm).resolves.toEqual(answered(0));
    expect(record).toHaveBeenCalledWith(
      'native-dialog.asked-app-modal',
      expect.objectContaining({ why: 'not-presented', asked: true })
    );
  });

  it('does not take the closed sheet for an answer when it is asked app-modal', async () => {
    vi.useFakeTimers();
    const { dialogs, native, record } = broker();
    const parent = window(1);
    const confirm = dialogs.messageBox(parent, QUIT);
    await vi.waitFor(() => expect(native.boxes).toHaveLength(1));

    // Electron answers the sheet the broker closes with its cancel button.
    await vi.advanceTimersByTimeAsync(SHEET_PRESENTATION_DEADLINE_MS);

    expect(native.boxes).toHaveLength(2);
    native.boxes[1].answer(pressed(1));
    await expect(confirm).resolves.toEqual(answered(1));
    expect(record).toHaveBeenCalledWith(
      'native-dialog.late-answer',
      expect.objectContaining({ kind: 'message-box', lateMs: 0, begun: false })
    );
  });

  it.each([
    ['hidden', (parent: TestWindow) => (parent.state.visible = false)],
    ['minimized', (parent: TestWindow) => (parent.state.minimized = true)],
  ])('asks app-modal at once when its window is %s', async (_state, hide) => {
    const { dialogs, native, record } = broker();
    const parent = window(1);
    hide(parent);
    const confirm = dialogs.messageBox(parent, QUIT);

    await vi.waitFor(() => expect(native.boxes).toHaveLength(1));
    expect(native.boxes[0].parent).toBeNull();
    native.boxes[0].answer(pressed(1));
    await expect(confirm).resolves.toEqual(answered(1));
    expect(record).toHaveBeenCalledWith(
      'native-dialog.asked-app-modal',
      expect.objectContaining({ why: 'window-hidden', windowVisible: false })
    );
  });

  it('asks app-modal with no window at all, and does not queue behind another box', async () => {
    const { dialogs, native } = broker();
    const one = dialogs.messageBox(null, { message: 'one' });
    const two = dialogs.messageBox(null, { message: 'two' });
    await vi.waitFor(() => expect(native.boxes).toHaveLength(2));
    native.boxes[1].answer(pressed(0));
    await expect(two).resolves.toEqual(answered(0));
    native.boxes[0].answer(pressed(0));
    await expect(one).resolves.toEqual(answered(0));
  });

  it.each(['waiting', 'asked'] as const)(
    'asks again app-modal when its window closes while it is %s',
    async position => {
      const { dialogs, native } = broker();
      const parent = window(1);
      if (position === 'waiting') {
        void dialogs.openDirectory(parent, 'Open Project');
        await vi.waitFor(() => expect(native.panels).toHaveLength(1));
      }
      const confirm = dialogs.messageBox(parent, QUIT);
      if (position === 'asked') {
        await vi.waitFor(() => expect(native.boxes).toHaveLength(1));
      }
      parent.beginSheet();

      parent.close();

      await vi.waitFor(() => expect(native.boxes.at(-1)?.parent).toBeNull());
      native.boxes.at(-1)?.answer(pressed(1));
      await expect(confirm).resolves.toEqual(answered(1));
    }
  );

  it('waits for a sheet that is on its way out instead of going app-modal', async () => {
    vi.useFakeTimers();
    const { dialogs, native } = broker();
    const parent = window(1);
    const first = dialogs.messageBox(parent, { message: 'Restart?' });
    await vi.waitFor(() => expect(native.boxes).toHaveLength(1));
    parent.beginSheet();
    await vi.advanceTimersByTimeAsync(60_000);
    // The answer arrives before AppKit says the sheet has gone.
    native.boxes[0].answer(pressed(1));
    await expect(first).resolves.toEqual(answered(1));

    const second = dialogs.messageBox(parent, QUIT);
    await vi.advanceTimersByTimeAsync(SHEET_PRESENTATION_DEADLINE_MS / 2);
    expect(native.boxes).toHaveLength(1);
    parent.endSheet();

    await vi.waitFor(() => expect(native.boxes).toHaveLength(2));
    expect(native.boxes[1].parent).toBe(parent);
    parent.beginSheet();
    native.boxes[1].answer(pressed(1));
    await expect(second).resolves.toEqual(answered(1));
  });

  it('reports a box its caller took back as withdrawn, never as the cancel button', async () => {
    const { dialogs, native } = broker();
    const parent = window(1);

    // While it waited: it never shows.
    const picker = dialogs.openDirectory(parent, 'Open Project');
    const waiting = new AbortController();
    const inLine = dialogs.messageBox(parent, {
      ...QUIT,
      signal: waiting.signal,
    });
    waiting.abort();
    await expect(inLine).resolves.toEqual({ status: 'withdrawn' });
    await vi.waitFor(() => expect(native.panels).toHaveLength(1));
    parent.beginSheet();
    native.panels[0].answer(cancelled);
    parent.endSheet();
    await picker;
    expect(native.showMessageBox).not.toHaveBeenCalled();

    // While its sheet was up: Electron answers the cancel button.
    const showing = new AbortController();
    const onScreen = dialogs.messageBox(parent, {
      ...QUIT,
      signal: showing.signal,
    });
    await vi.waitFor(() => expect(native.boxes).toHaveLength(1));
    parent.beginSheet();
    showing.abort();
    await expect(onScreen).resolves.toEqual({ status: 'withdrawn' });

    // Before it was asked at all.
    await expect(
      dialogs.messageBox(parent, { ...QUIT, signal: showing.signal })
    ).resolves.toEqual({ status: 'withdrawn' });
    expect(native.boxes).toHaveLength(1);
  });

  it('handles a synchronous throw after the sheet deadline as a typed failure', async () => {
    vi.useFakeTimers();
    const { dialogs, native, record } = broker();
    const prompt = dialogs.messageBox(window(1), QUIT);
    native.showMessageBox.mockImplementationOnce(() => {
      throw new Error('modal unavailable');
    });
    await vi.advanceTimersByTimeAsync(SHEET_PRESENTATION_DEADLINE_MS);
    await expect(prompt).resolves.toEqual({
      status: 'failed',
      detail: 'modal unavailable',
    });
    expect(record).toHaveBeenCalledWith(
      'native-dialog.failed',
      expect.objectContaining({ reason: 'error' })
    );
  });

  it('releases a withdrawn window turn even if the native call ignores abort', async () => {
    const { dialogs, native } = broker({ platform: 'linux' });
    const parent = window(1);
    const controller = new AbortController();
    native.showMessageBox.mockImplementationOnce(
      () => new Promise(() => undefined)
    );
    const prompt = dialogs.messageBox(parent, {
      ...QUIT,
      signal: controller.signal,
    });
    controller.abort();
    await expect(prompt).resolves.toEqual({ status: 'withdrawn' });
    const retry = dialogs.messageBox(parent, QUIT);
    expect(native.showMessageBox).toHaveBeenCalledTimes(2);
    native.boxes[0].answer(pressed(1));
    await expect(retry).resolves.toEqual(answered(1));
  });

  it('turns a thrown native call into a failure, and keeps the window moving', async () => {
    const { dialogs, native, record } = broker();
    const parent = window(1);
    native.showMessageBox.mockRejectedValueOnce(new Error('boom'));
    await expect(
      dialogs.messageBox(parent, { message: 'one' })
    ).resolves.toEqual({ status: 'failed', detail: 'boom' });
    expect(record).toHaveBeenCalledWith(
      'native-dialog.failed',
      expect.objectContaining({ kind: 'message-box', reason: 'error' })
    );

    const two = dialogs.messageBox(parent, { message: 'two' });
    await vi.waitFor(() => expect(native.boxes).toHaveLength(1));
    parent.beginSheet();
    native.boxes[0].answer(pressed(0));
    await expect(two).resolves.toEqual(answered(0));
  });

  it('treats a native return without a button as a failure', async () => {
    const { dialogs, native } = broker();
    // What Electron resolves for a signal that was already aborted.
    native.showMessageBox.mockResolvedValueOnce({
      cancelId: 0,
      checkboxChecked: false,
    } as unknown as MessageBoxReturnValue);

    await expect(dialogs.messageBox(null, QUIT)).resolves.toMatchObject({
      status: 'failed',
    });
  });

  it('asks app-wide on a platform without sheets when its window never gets free', async () => {
    vi.useFakeTimers();
    const { dialogs, native } = broker({ platform: 'linux' });
    const parent = window(1);
    void dialogs.openDirectory(parent, 'Open Project');
    await vi.waitFor(() => expect(native.panels).toHaveLength(1));

    const confirm = dialogs.messageBox(parent, QUIT);
    await vi.advanceTimersByTimeAsync(SHEET_PRESENTATION_DEADLINE_MS);

    expect(native.boxes).toHaveLength(1);
    expect(native.boxes[0].parent).toBeNull();
    native.boxes[0].answer(pressed(1));
    await expect(confirm).resolves.toEqual(answered(1));
  });
});

describe('native dialog broker: a question main raises on its own', () => {
  it('is a sheet on its window, answered by the operator', async () => {
    const { dialogs, native } = broker();
    const parent = window(1);
    const prompt = dialogs.messageBoxOnWindow(parent, { message: 'Reload?' });
    await vi.waitFor(() => expect(native.boxes).toHaveLength(1));
    expect(native.boxes[0].parent).toBe(parent);
    parent.beginSheet();
    native.boxes[0].answer(pressed(1));
    await expect(prompt).resolves.toEqual(answered(1));
  });

  it.each(['hidden', 'minimized'] as const)(
    'defers an unattended prompt on a %s parent without asking or focusing',
    async state => {
      const { dialogs, native } = broker();
      const parent = window(1);
      parent.state.visible = state !== 'hidden';
      parent.state.minimized = state === 'minimized';
      const prompt = dialogs.messageBoxOnWindow(parent, {
        message: 'Recover?',
      });
      expect(native.showMessageBox).not.toHaveBeenCalled();
      expect(parent.focus).not.toHaveBeenCalled();
      await expect(prompt).resolves.toMatchObject({ status: 'not-shown' });
    }
  );

  it('is not shown, and never app-modal, when its sheet does not begin', async () => {
    vi.useFakeTimers();
    const { dialogs, native, record } = broker();
    // A box AppKit never begins and never settles, even when closed.
    native.showMessageBox.mockImplementationOnce((parent, options) => {
      native.boxes.push({ parent, options, answer: () => undefined });
      return new Promise(() => {});
    });
    const parent = window(1);
    const prompt = dialogs.messageBoxOnWindow(parent, {
      message: 'Reload?',
      buttons: ['Reload', 'Quit'],
      cancelId: 0,
    });
    const browse = dialogs.openDirectory(parent, 'Open Project');
    await vi.waitFor(() => expect(native.boxes).toHaveLength(1));

    await vi.advanceTimersByTimeAsync(SHEET_PRESENTATION_DEADLINE_MS);

    await expect(prompt).resolves.toEqual({
      status: 'not-shown',
      reason: 'not-presented',
    });
    expect(native.boxes).toHaveLength(1);
    expect(native.boxes[0].options.signal?.aborted).toBe(true);
    expect(record).toHaveBeenCalledWith(
      'native-dialog.failed',
      expect.objectContaining({
        kind: 'message-box',
        reason: 'not-presented',
        asked: true,
        windowMinimized: false,
      })
    );
    // Nothing holds the control that asked for a folder either, and no
    // panel was stacked behind the stuck box.
    await expect(browse).resolves.toEqual({
      status: 'failed',
      reason: 'not-presented',
    });
    expect(native.showOpenDialog).not.toHaveBeenCalled();
  });

  it('frees the window once the box that never appeared is closed', async () => {
    vi.useFakeTimers();
    const { dialogs, native } = broker();
    const parent = window(1);
    const prompt = dialogs.messageBoxOnWindow(parent, { message: 'Reload?' });
    await vi.waitFor(() => expect(native.boxes).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(SHEET_PRESENTATION_DEADLINE_MS);
    await expect(prompt).resolves.toMatchObject({ status: 'not-shown' });

    const next = dialogs.openDirectory(parent, 'Open Project');
    await vi.waitFor(() => expect(native.panels).toHaveLength(1));
    parent.beginSheet();
    native.panels[0].answer(cancelled);
    await expect(next).resolves.toEqual({ status: 'cancelled' });
  });

  it('is not shown when there is no window, or its window closes first', async () => {
    const { dialogs, native } = broker();
    await expect(
      dialogs.messageBoxOnWindow(null, { message: 'Reload?' })
    ).resolves.toEqual({ status: 'not-shown', reason: 'no-window' });

    const parent = window(1);
    const prompt = dialogs.messageBoxOnWindow(parent, { message: 'Reload?' });
    await vi.waitFor(() => expect(native.boxes).toHaveLength(1));
    parent.beginSheet();
    parent.close();
    await expect(prompt).resolves.toEqual({
      status: 'not-shown',
      reason: 'no-window',
    });
    expect(native.boxes.every(box => box.parent !== null)).toBe(true);
  });

  it('closes with its caller and reports withdrawn', async () => {
    const { dialogs, native } = broker();
    const parent = window(1);
    const recovered = new AbortController();
    const prompt = dialogs.messageBoxOnWindow(parent, {
      message: 'Not responding',
      buttons: ['Wait', 'Reload'],
      cancelId: 0,
      signal: recovered.signal,
    });
    await vi.waitFor(() => expect(native.boxes).toHaveLength(1));
    parent.beginSheet();

    recovered.abort();

    await expect(prompt).resolves.toEqual({ status: 'withdrawn' });
    expect(native.boxes[0].options.signal?.aborted).toBe(true);
  });
});
