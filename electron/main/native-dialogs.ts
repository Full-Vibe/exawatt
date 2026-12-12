import type {
  MessageBoxOptions,
  MessageBoxReturnValue,
  OpenDialogOptions,
  OpenDialogReturnValue,
} from 'electron';
import type {
  DirectoryPickOutcome,
  NativeDialogFailure,
} from '@exawatt/core/desktop-bridge';
import type { DiagnosticFields, DiagnosticRecorder } from './diagnostics-log';

/**
 * The window a native dialog attaches to, as narrow as the broker uses it.
 * Electron's `BrowserWindow` satisfies it.
 *
 * `sheet-begin` and `sheet-end` are AppKit's own announcements, not the
 * broker's. Electron's window delegate forwards NSWindowDelegate's
 * `windowWillBeginSheet:` / `windowDidEndSheet:` for EVERY sheet on the
 * window (shell/browser/ui/cocoa/electron_ns_window_delegate.mm, v43.8.3
 * lines 426-432, emitted by BaseWindow::OnWindowSheetBegin/End in
 * shell/browser/api/electron_api_base_window.cc:307-313), and
 * `dialog.showOpenDialog(win, …)` / `dialog.showMessageBox(win, …)` present
 * through `beginSheetModalForWindow:` (shell/browser/ui/file_dialog_mac.mm
 * ShowOpenDialog, shell/browser/ui/message_box_mac.mm). So the events fire
 * for the broker's own sheets and for the ones Chromium shows itself (an
 * `<input type="file">` chooser, a JS `confirm`), which is how the broker
 * accounts for dialogs it never asked for.
 *
 * The four state reads are for one decision and for the record. `isVisible`
 * is false for a hidden or minimized window (NativeWindowMac::IsVisible):
 * Electron's own synchronous message box refuses to attach a sheet to such a
 * window ("it would be impossible to dismiss the alert", message_box_mac.mm,
 * electron#22671), and the asynchronous one this broker calls has no such
 * guard, so the broker applies it. All four go on the failure record,
 * because the one thing BUG-355's log could not say was what state the
 * window was in when its sheet never began.
 */
export interface DialogParent {
  readonly id: number;
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  isFocused(): boolean;
  isFullScreen(): boolean;
  focus(): void;
  on(event: 'sheet-begin', listener: () => void): unknown;
  on(event: 'sheet-end', listener: () => void): unknown;
  on(event: 'closed', listener: () => void): unknown;
}

/**
 * How a message box ended. Only `answered` carries a button, and only the
 * operator pressing one produces it: a box that was not shown, was taken
 * back, or failed is never a response index (BUG-355).
 */
export type MessageBoxOutcome =
  | { status: 'answered'; response: number; checkboxChecked: boolean }
  /** The caller's own `signal` aborted before the operator answered. */
  | { status: 'withdrawn' }
  /** The native call threw, or ended with no answer. */
  | { status: 'failed'; detail: string };

/** A box that is only ever a sheet on its window can also not be shown. */
export type WindowMessageBoxOutcome =
  | MessageBoxOutcome
  | { status: 'not-shown'; reason: 'no-window' | 'not-presented' };

export interface NativeDialogBroker<W extends DialogParent> {
  /**
   * Follow a window's sheets from its creation, so a dialog Chromium shows
   * on it occupies its line too. Idempotent; a request from a window not
   * yet watched starts watching it.
   */
  watch(window: W): void;
  /**
   * The native folder picker, attached to the window that asked. Always
   * settles, never rejects: picked, cancelled, or failed with a reason. A
   * request whose window is gone is cancelled without showing anything.
   */
  openDirectory(
    parent: W | null,
    requestedTitle?: unknown
  ): Promise<DirectoryPickOutcome>;
  /**
   * A question the operator is waiting on (he chose Quit, Restart, a menu
   * item). It is always asked: as a sheet on `parent` when that window can
   * take one within the deadline, app-modal otherwise. Never rejects.
   */
  messageBox(
    parent: W | null,
    options: MessageBoxOptions
  ): Promise<MessageBoxOutcome>;
  /**
   * A question main raises on its own (recovery, a hung window), when the
   * operator may not be there. It is only ever a sheet on `parent`, because
   * an app-modal box stops the whole app until someone answers it (see rule
   * 5 below). When the window cannot show it, the caller is told so and
   * decides what to do. Never rejects.
   */
  messageBoxOnWindow(
    parent: W | null,
    options: MessageBoxOptions
  ): Promise<WindowMessageBoxOutcome>;
}

/**
 * How long a request waits for its window's turn, and then how long its
 * sheet has to begin once asked. Electron calls `beginSheetModalForWindow`
 * inside the native call and AppKit announces the sheet as it starts, so a
 * healthy request begins within milliseconds of its turn. A request still
 * without a sheet after this long has nothing on screen for the operator to
 * answer.
 */
export const SHEET_PRESENTATION_DEADLINE_MS = 2_000;

/**
 * How long a window's turn stays with a native call that has nothing on
 * screen: asked and never begun, or begun, closed and never answered. A
 * sheet AppKit begins late is late by a transition (a Space switch, another
 * sheet closing), which is seconds. Past this the call is treated as lost.
 */
export const UNSETTLED_CALL_HOLD_MS = 10_000;

// Without sheet events a lost picker and a person browsing folders look
// identical. Allow a long browse, then release the caller and ignore any
// late selection. Electron gives openDirectory no signal for withdrawal.
const UNOBSERVABLE_PICKER_HOLD_MS = 10 * 60_000;

const DEFAULT_DIRECTORY_TITLE = 'Open project directory';

type DialogKind = 'open-directory' | 'message-box';

/** One request, from the moment it is made until its caller is answered. */
interface DialogRequest<W extends DialogParent> {
  readonly kind: DialogKind;
  /** No longer wants its window: answered, or being asked app-modal. */
  offWindow: boolean;
  /** When it stopped wanting its window, for a late native answer's record. */
  offWindowAt: number | null;
  /** The deadline it is under: for its turn, then for its sheet. */
  clock: ReturnType<typeof setTimeout> | null;
  /** Ask the native dialog on its window; resolves when the call settles. */
  ask(window: W, call: NativeCall<W>): Promise<void>;
  /** A deadline passed: no turn, or (`asked`) no sheet of its own. */
  expire(asked: boolean, line: Line<W>): void;
  /** Its window closed before it was answered. */
  windowGone(): void;
  /** Its turn was taken back from a call with no observable dialog. */
  abandoned(): void;
}

/** One native call on a window, from asked until it settles. */
interface NativeCall<W extends DialogParent> {
  readonly request: DialogRequest<W>;
  readonly askedAt: number;
  /** Its own sheet began. */
  begun: boolean;
  /** Runs while the call has no observable dialog on screen. */
  hold: ReturnType<typeof setTimeout> | null;
}

/** One window's dialogs. */
interface Line<W extends DialogParent> {
  readonly parent: W;
  readonly waiting: DialogRequest<W>[];
  /** Asked, and its native call has not settled or been given up on. */
  active: NativeCall<W> | null;
  /** Sheets on screen on this window, whoever showed them. */
  sheets: number;
  sheetSince: number | null;
  /** Since when the window has not been free to take a sheet. */
  busySince: number | null;
}

/**
 * The one owner of native dialogs in main (ENG-016, BUG-327, BUG-355).
 *
 * Every `dialog.*` call goes through here, so these hold for all of them:
 *
 * 1. Sheets on one window take turns. A window is free when no call asked on
 *    it is outstanding and no sheet is up on it, the ones Chromium shows
 *    itself included. A window never has two sheets racing for its slot.
 *
 * 2. No request waits without a bound. It has the presentation deadline to
 *    get its window's turn, and once asked its sheet has the deadline to
 *    begin. Neither clock pauses. (Until 2026-12-09 time behind a sheet did
 *    not count, which made the wait as long as the sheet count was wrong.)
 *    What happens at the deadline depends on who is waiting:
 *    - a folder request ends as `busy` (a sheet is up) or `not-presented`;
 *    - `messageBox` is asked app-modal instead (rule 4);
 *    - `messageBoxOnWindow` ends as `not-shown`.
 *
 * 3. No turn is held without a bound. A call's turn lasts while its sheet is
 *    on screen, plus at most `UNSETTLED_CALL_HOLD_MS` with nothing on
 *    screen. Electron cannot close an open dialog (`OpenDialogOptions` has
 *    no `signal`), so a folder panel that was asked and never began cannot
 *    be ended from here; BUG-355 was that one call holding its window's
 *    turn for four days, every later request expiring behind it. The turn is
 *    still held for a while on purpose (BUG-327, 2026-11-05): a panel AppKit
 *    begins late must not find a retry's panel stacked beside it. The hold
 *    is that guard with an end. Past it the call is recorded as given up on
 *    (`native-dialog.turn-released`) and the window is free again. If the
 *    lost panel does turn up after that, it counts as a sheet like any
 *    other, its answer goes nowhere and is recorded; the worst case is one
 *    panel the operator closes, ten seconds after nothing happened.
 *
 * 4. The broker never answers for the operator. An outcome carries a button
 *    only when a native call returned one. A box the operator is waiting on
 *    that cannot get a sheet (the deadline passed, the window is hidden,
 *    minimized or closed, or it has not been free for longer than the
 *    deadline already) is asked app-modal: `showMessageBox` with no parent
 *    is `[NSAlert runModal]`, which needs no window. A box's own sheet that
 *    was asked and never began is closed through its abort signal first.
 *
 * 5. App-modal is only for a question the operator is waiting on. `runModal`
 *    runs inside the native call, so nothing else in main runs until it is
 *    answered, and Electron cannot close it (`_closeMessageBox` only knows
 *    sheets). That is right for "Quit and stop 20 agents?" and wrong for a
 *    prompt raised overnight, so `messageBoxOnWindow` never goes there.
 *    App-modal boxes do not queue: each is on screen from the moment it is
 *    asked, so there is no turn to hold.
 *
 * 6. A second folder request while one is up on the same window is refused
 *    (`busy`), never coalesced: a "Locate" request must not be answered with
 *    the folder another request picked, and never from another window.
 *
 * 7. A folder request whose window is gone is cancelled without a panel:
 *    nobody is left to answer it, and its answer would go nowhere.
 *
 * Anything other than an answer is recorded with the window's line (sheets
 * up, what is asked and for how long) and the window's state, and so is a
 * native call that settles after its request stopped waiting for it, with
 * how late. Why the first sheet of BUG-355 never began is not known; these
 * records are how the next one will say.
 *
 * Other platforms announce no sheets, so a dialog there counts as on screen
 * from the moment it is asked. A caller may withdraw a message box.
 * A picker has no withdrawal signal so it has a generous separate bound.
 */
export function createNativeDialogBroker<W extends DialogParent>(deps: {
  platform: NodeJS.Platform;
  showOpenDialog: (
    parent: W | null,
    options: OpenDialogOptions
  ) => Promise<OpenDialogReturnValue>;
  showMessageBox: (
    parent: W | null,
    options: MessageBoxOptions
  ) => Promise<MessageBoxReturnValue>;
  record: DiagnosticRecorder;
  presentationDeadlineMs?: number;
  unsettledCallHoldMs?: number;
}): NativeDialogBroker<W> {
  const deadline =
    deps.presentationDeadlineMs ?? SHEET_PRESENTATION_DEADLINE_MS;
  const holdMs = deps.unsettledCallHoldMs ?? UNSETTLED_CALL_HOLD_MS;
  const announcesSheets = deps.platform === 'darwin';
  const lines = new Map<number, Line<W>>();
  /** Windows whose renderer has a folder request it has not been answered. */
  const picking = new Set<number>();

  const live = (parent: W | null): W | null =>
    parent && !parent.isDestroyed() ? parent : null;
  const messageOf = (error: unknown) =>
    error instanceof Error ? error.message : String(error);

  // --- what a record says about the window --------------------------------

  function stateOf(line: Line<W> | null, window: W | null): DiagnosticFields {
    const now = Date.now();
    const fields: DiagnosticFields = {};
    if (line) {
      fields.sheets = line.sheets;
      fields.sheetForMs =
        line.sheetSince === null ? null : now - line.sheetSince;
      fields.activeKind = line.active?.request.kind ?? null;
      fields.activeForMs = line.active ? now - line.active.askedAt : null;
      fields.activeBegun = line.active?.begun ?? null;
      fields.waiting = line.waiting.length;
    }
    if (window && !window.isDestroyed()) {
      fields.windowVisible = window.isVisible();
      fields.windowMinimized = window.isMinimized();
      fields.windowFocused = window.isFocused();
      fields.windowFullScreen = window.isFullScreen();
    }
    return fields;
  }

  // --- the deadline -------------------------------------------------------

  function stopClock(request: DialogRequest<W>) {
    if (request.clock) clearTimeout(request.clock);
    request.clock = null;
  }

  function startClock(line: Line<W>, request: DialogRequest<W>, ms: number) {
    stopClock(request);
    request.clock = setTimeout(() => {
      request.clock = null;
      if (request.offWindow) return;
      const asked = line.active?.request === request;
      if (!asked) {
        const index = line.waiting.indexOf(request);
        if (index !== -1) line.waiting.splice(index, 1);
      }
      request.expire(asked, line);
    }, ms);
  }

  // --- the hold on a turn -------------------------------------------------

  function stopHold(call: NativeCall<W>) {
    if (call.hold) clearTimeout(call.hold);
    call.hold = null;
  }

  function startHold(line: Line<W>, call: NativeCall<W>, duration = holdMs) {
    stopHold(call);
    call.hold = setTimeout(() => {
      call.hold = null;
      if (line.active !== call) return;
      deps.record('native-dialog.turn-released', {
        kind: call.request.kind,
        heldMs: Date.now() - call.askedAt,
        begun: call.begun,
        ...stateOf(line, line.parent),
      });
      line.active = null;
      if (!call.request.offWindow) {
        stopClock(call.request);
        call.request.abandoned();
      }
      pump(line);
    }, duration);
  }

  // --- lines --------------------------------------------------------------

  const isFree = (line: Line<W>) => !line.active && line.sheets === 0;

  function lineFor(window: W): Line<W> {
    const known = lines.get(window.id);
    if (known) return known;
    const created: Line<W> = {
      parent: window,
      waiting: [],
      active: null,
      sheets: 0,
      sheetSince: null,
      busySince: null,
    };
    lines.set(window.id, created);
    window.on('sheet-begin', () => {
      created.sheets += 1;
      if (created.sheets === 1) created.sheetSince = Date.now();
      created.busySince ??= Date.now();
      const call = created.active;
      if (call && !call.begun) {
        // Asked only while no sheet was up, so this one is its own.
        call.begun = true;
        stopHold(call);
        if (!call.request.offWindow) stopClock(call.request);
      }
    });
    window.on('sheet-end', () => {
      created.sheets = Math.max(0, created.sheets - 1);
      if (created.sheets === 0) {
        created.sheetSince = null;
        // Its sheet closed, so its answer is due.
        if (created.active?.begun) startHold(created, created.active);
      }
      pump(created);
    });
    window.on('closed', () => {
      lines.delete(window.id);
      picking.delete(window.id);
      const leaving = created.waiting.splice(0);
      const call = created.active;
      created.active = null;
      if (call) {
        stopHold(call);
        leaving.unshift(call.request);
      }
      for (const request of leaving) {
        stopClock(request);
        if (!request.offWindow) request.windowGone();
      }
    });
    return created;
  }

  function enqueue(line: Line<W>, request: DialogRequest<W>, waitMs: number) {
    startClock(line, request, waitMs);
    line.waiting.push(request);
    pump(line);
  }

  /** Ask the next request once the window is free. */
  function pump(line: Line<W>) {
    while (isFree(line) && line.waiting.length > 0) {
      const request = line.waiting.shift()!;
      if (request.offWindow) continue;
      if (!live(line.parent)) {
        stopClock(request);
        request.windowGone();
        continue;
      }
      // Check at the turn, too. The window may have been hidden while
      // the question was waiting behind another sheet.
      if (
        request.kind === 'message-box' &&
        (!line.parent.isVisible() || line.parent.isMinimized())
      ) {
        stopClock(request);
        request.expire(false, line);
        continue;
      }
      const call: NativeCall<W> = {
        request,
        askedAt: Date.now(),
        begun: !announcesSheets,
        hold: null,
      };
      line.active = call;
      line.busySince ??= call.askedAt;
      if (announcesSheets) {
        // Its turn came: now its sheet has the deadline to begin.
        startClock(line, request, deadline);
        startHold(line, call);
      } else {
        stopClock(request);
        if (request.kind === 'open-directory') {
          startHold(line, call, UNOBSERVABLE_PICKER_HOLD_MS);
        }
      }
      line.parent.focus();
      void request.ask(line.parent, call).finally(() => {
        stopHold(call);
        if (line.active !== call) return;
        line.active = null;
        // Its sheet is on its way out: a request made now waits for that
        // from here, not from when the sheet went up.
        if (line.sheets > 0) line.busySince = Date.now();
        pump(line);
      });
    }
    if (isFree(line)) line.busySince = null;
  }

  /** A native call settled after its request stopped waiting for it. */
  function recordLate(
    request: DialogRequest<W>,
    call: NativeCall<W>,
    fields: DiagnosticFields = {}
  ) {
    deps.record('native-dialog.late-answer', {
      kind: request.kind,
      lateMs:
        request.offWindowAt === null ? null : Date.now() - request.offWindowAt,
      begun: call.begun,
      ...fields,
    });
  }

  // --- folder requests ----------------------------------------------------

  function failed(
    reason: NativeDialogFailure,
    fields: DiagnosticFields = {}
  ): DirectoryPickOutcome {
    deps.record('native-dialog.failed', {
      kind: 'open-directory',
      reason,
      ...fields,
    });
    const detail = typeof fields.detail === 'string' ? fields.detail : null;
    return detail
      ? { status: 'failed', reason, detail }
      : { status: 'failed', reason };
  }

  function cancelledWithoutWindow(): DirectoryPickOutcome {
    deps.record('native-dialog.window-gone', { kind: 'open-directory' });
    return { status: 'cancelled' };
  }

  // --- message boxes ------------------------------------------------------

  function box(
    requested: W | null,
    options: MessageBoxOptions,
    /** The operator is waiting on it, so it is asked app-modal if need be. */
    attended: boolean
  ): Promise<WindowMessageBoxOutcome> {
    return new Promise<WindowMessageBoxOutcome>(resolve => {
      /** Closes the box's own sheet once the request has left its window. */
      const presentation = new AbortController();
      let settled = false;
      const leaveWindow = () => {
        if (request.offWindow) return;
        request.offWindow = true;
        request.offWindowAt = Date.now();
        stopClock(request);
      };
      const settle = (outcome: WindowMessageBoxOutcome) => {
        if (settled) return;
        settled = true;
        leaveWindow();
        options.signal?.removeEventListener('abort', withdraw);
        resolve(outcome);
      };
      /** Its sheet, if it has one, closes with the caller's signal. */
      const withdraw = () => {
        const line = requested && lines.get(requested.id);
        settle({ status: 'withdrawn' });
        if (!line) return;
        const queued = line.waiting.indexOf(request);
        if (queued !== -1) line.waiting.splice(queued, 1);
        if (line.active?.request !== request) return;
        // Electron may never report a result, even after abort. A visible
        // Mac sheet still owns its slot until sheet-end; other platforms
        // have no such event to wait for.
        const call = line.active;
        stopHold(call);
        line.active = null;
        deps.record('native-dialog.turn-released', {
          kind: request.kind,
          reason: 'withdrawn',
          heldMs: Date.now() - call.askedAt,
        });
        pump(line);
      };
      /** What a native call's return means. Electron answers an aborted
       *  sheet with the cancel button, so the signal is read first. */
      const outcomeOf = (
        result: MessageBoxReturnValue | undefined
      ): MessageBoxOutcome =>
        options.signal?.aborted
          ? { status: 'withdrawn' }
          : typeof result?.response === 'number'
            ? {
                status: 'answered',
                response: result.response,
                checkboxChecked: result.checkboxChecked === true,
              }
            : failure('The message box returned no answer.');
      const failure = (detail: string): MessageBoxOutcome => {
        deps.record('native-dialog.failed', {
          kind: 'message-box',
          reason: 'error',
          detail,
        });
        return { status: 'failed', detail };
      };

      /** Rule 4: with no window to depend on. */
      const askAppModal = async (
        why: string,
        asked: boolean,
        line: Line<W> | null
      ) => {
        if (why !== 'no-window') {
          deps.record('native-dialog.asked-app-modal', {
            kind: 'message-box',
            why,
            asked,
            deadlineMs: deadline,
            ...stateOf(line, live(requested)),
          });
        }
        leaveWindow();
        if (asked) presentation.abort();
        try {
          const result = await deps.showMessageBox(null, options);
          if (!settled) settle(outcomeOf(result));
          else
            deps.record('native-dialog.late-answer', {
              kind: request.kind,
              appModal: true,
            });
        } catch (error) {
          settle(failure(messageOf(error)));
        }
      };
      const notShown = (
        reason: 'no-window' | 'not-presented',
        asked: boolean,
        line: Line<W> | null
      ) => {
        deps.record('native-dialog.failed', {
          kind: 'message-box',
          reason,
          asked,
          deadlineMs: deadline,
          ...stateOf(line, live(requested)),
        });
        leaveWindow();
        if (asked) presentation.abort();
        settle({ status: 'not-shown', reason });
      };

      const request: DialogRequest<W> = {
        kind: 'message-box',
        offWindow: false,
        offWindowAt: null,
        clock: null,
        async ask(window, call) {
          const signal = options.signal
            ? AbortSignal.any([options.signal, presentation.signal])
            : presentation.signal;
          try {
            const result = await deps.showMessageBox(window, {
              ...options,
              signal,
            });
            if (!request.offWindow) settle(outcomeOf(result));
            else if (!options.signal?.aborted) recordLate(request, call);
          } catch (error) {
            if (!request.offWindow) settle(failure(messageOf(error)));
            else recordLate(request, call, { threw: true });
          }
        },
        expire(asked, line) {
          if (attended) void askAppModal('not-presented', asked, line);
          else notShown('not-presented', asked, line);
        },
        windowGone() {
          if (attended) void askAppModal('window-closed', false, null);
          else notShown('no-window', false, null);
        },
        abandoned() {
          if (attended) void askAppModal('no-answer', false, null);
          else settle(failure('The message box closed without an answer.'));
        },
      };

      if (options.signal?.aborted) {
        settle({ status: 'withdrawn' });
        return;
      }
      options.signal?.addEventListener('abort', withdraw, { once: true });

      const parent = live(requested);
      if (!parent) {
        if (attended) void askAppModal('no-window', false, null);
        else notShown('no-window', false, null);
        return;
      }
      const line = lineFor(parent);
      if (!parent.isVisible() || parent.isMinimized()) {
        if (attended) void askAppModal('window-hidden', false, line);
        else notShown('not-presented', false, line);
        return;
      }
      if (!attended) {
        enqueue(line, request, deadline);
        return;
      }
      // A window that has not been free for the deadline already is not
      // about to be, and the operator is waiting.
      const busyForMs =
        line.busySince === null ? 0 : Date.now() - line.busySince;
      if (busyForMs >= deadline) void askAppModal('window-busy', false, line);
      else enqueue(line, request, deadline - busyForMs);
    });
  }

  // --- the broker ---------------------------------------------------------

  return {
    watch(window) {
      if (!window.isDestroyed()) lineFor(window);
    },

    openDirectory(requested, requestedTitle) {
      const parent = live(requested);
      if (!parent) return Promise.resolve(cancelledWithoutWindow());
      if (picking.has(parent.id)) return Promise.resolve(failed('busy'));
      const line = lineFor(parent);
      picking.add(parent.id);
      const options: OpenDialogOptions = {
        title:
          typeof requestedTitle === 'string' &&
          requestedTitle.length > 0 &&
          requestedTitle.length <= 80
            ? requestedTitle
            : DEFAULT_DIRECTORY_TITLE,
        properties: ['openDirectory', 'createDirectory'],
      };

      return new Promise<DirectoryPickOutcome>(resolve => {
        const answer = (outcome: () => DirectoryPickOutcome) => {
          if (request.offWindow) return;
          request.offWindow = true;
          request.offWindowAt = Date.now();
          stopClock(request);
          picking.delete(parent.id);
          resolve(outcome());
        };
        const request: DialogRequest<W> = {
          kind: 'open-directory',
          offWindow: false,
          offWindowAt: null,
          clock: null,
          async ask(window, call) {
            try {
              const result = await deps.showOpenDialog(window, options);
              const outcome: DirectoryPickOutcome =
                result.canceled || result.filePaths.length === 0
                  ? { status: 'cancelled' }
                  : { status: 'picked', path: result.filePaths[0] };
              // The panel turned up after its caller was told it did not;
              // its answer has nowhere to go, and a Project must not open
              // unasked. Record that it happened.
              if (request.offWindow) {
                recordLate(request, call, { status: outcome.status });
              } else {
                answer(() => outcome);
              }
            } catch (error) {
              const detail = messageOf(error);
              if (request.offWindow) {
                recordLate(request, call, { status: 'failed', detail });
              } else {
                answer(() => failed('error', { detail }));
              }
            }
          },
          expire(asked, expiredOn) {
            answer(() =>
              failed(
                !asked && expiredOn.sheets > 0 ? 'busy' : 'not-presented',
                {
                  deadlineMs: deadline,
                  asked,
                  ...stateOf(expiredOn, parent),
                }
              )
            );
          },
          windowGone() {
            answer(cancelledWithoutWindow);
          },
          abandoned() {
            answer(() =>
              failed('error', {
                detail: 'The folder dialog returned no answer.',
              })
            );
          },
        };
        enqueue(line, request, deadline);
      });
    },

    async messageBox(requested, options) {
      const outcome = await box(requested, options, true);
      // An attended box is asked app-modal instead of ending `not-shown`. If
      // that ever stops holding, it is a failure, never an answer.
      return outcome.status === 'not-shown'
        ? { status: 'failed', detail: `not shown: ${outcome.reason}` }
        : outcome;
    },

    messageBoxOnWindow(requested, options) {
      return box(requested, options, false);
    },
  };
}
