// No 'use client' directive: only imported by the client workspace surface.

/**
 * One xterm.js pane bound to one PTY session (decision 0005).
 *
 * Lifecycle: mounts once per session and STAYS mounted while the session
 * lives — inactive tabs are hidden with CSS, not unmounted, so no output is
 * lost between tab switches. On (re)mount the main-process scrollback buffer
 * is replayed first, so renderer reloads restore what you saw.
 */
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import type { ITheme } from '@xterm/xterm';
import { ChevronDown, ChevronUp, X } from 'lucide-react';
import '@xterm/xterm/css/xterm.css';
import { useAppearance } from '@/components/appearance/appearance-provider';
import { callBridge } from '@/lib/bridge';
import { PaneRetry, reportPaneFailure } from './workspace-pane-boundary';
import { replayTerminal } from './terminal-replay';
import { CommandMenu } from './command-menu';
import { registerTerminalCommandHandle } from './terminal-command-handles';
import { FOCUS_ACTIVE_TERMINAL_EVENT } from './session-jump';
import { TERMINAL_FONT } from './terminal-font';
import type { EffectiveTerminalFont } from './terminal-font';
import { createTerminalLinkProvider } from './terminal-link-provider';
import {
  createTerminalSizeSync,
  observeTerminalGeometry,
  publishTerminalGeometry,
  terminalInsetVariables,
} from './terminal-geometry';
import {
  terminalTargetCopyText,
  terminalTargetFromUri,
  terminalTargetLabel,
  type TerminalTarget,
} from './terminal-targets';
import { matchTerminalChord } from './terminal-chords';
import {
  createTerminalInputOrder,
  terminalPasteText,
} from './terminal-input-order';
import {
  XTERM_MINIMUM_CONTRAST_RATIO,
  xtermThemeForAppearance,
} from './terminal-theme';
import { WORKSPACE_HUD } from './workspace-theme';
import { useBackOut } from '@/lib/shortcuts/back-out';
import { LAYOUT_CLASS, type PaneLayout } from './pane-layout';
import { paneLiveness, type PaneLiveness } from './pane-paint-reporter';

export { TERMINAL_FONT, resolveTerminalFont } from './terminal-font';
export type { EffectiveTerminalFont } from './terminal-font';

export function TerminalPane({
  sessionId,
  cwd,
  active,
  layout = 'full',
  font,
  onActivate,
}: {
  sessionId: string;
  cwd: string;
  active: boolean;
  layout?: PaneLayout;
  /** effective font (defaults + settings); panes render only after the
   *  workspace has resolved it, then accept live settings refreshes */
  font?: EffectiveTerminalFont;
  /** clicking into a visible-but-inactive pane makes its tab active */
  onActivate?: () => void;
}) {
  const { resolved } = useAppearance();
  const terminalTheme = useMemo(
    () => xtermThemeForAppearance(resolved),
    [resolved]
  );
  const pane = useRef<HTMLDivElement>(null);
  const container = useRef<HTMLDivElement>(null);
  // A Session runs in main even when no terminal renderer is attached.
  // Returning from Fleet must attach the visible panes, not construct a
  // WebGL terminal for every hidden tab in one task. Once shown, retain the
  // renderer across tab switches so selection, search and scrollback survive.
  const [hasBeenVisible, setHasBeenVisible] = useState(layout !== 'hidden');
  useEffect(() => {
    if (layout !== 'hidden') setHasBeenVisible(true);
  }, [layout]);
  const [attempt, setAttempt] = useState(0);
  const [failedSession, setFailedSession] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResult, setSearchResult] = useState('0/0');
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    target: TerminalTarget | null;
  } | null>(null);
  // A target that could not be opened must SAY so. Silence is what made the
  // original report read as "clicking does nothing" (BUG-004).
  const [notice, setNotice] = useState<string | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const searchRef = useRef<{
    findNext(term: string, options?: object): boolean;
    findPrevious(term: string, options?: object): boolean;
    clearDecorations(): void;
  } | null>(null);
  // latest xterm handle for activation and live font refresh
  const termRef = useRef<{
    ensureRenderer(): void;
    focus(): void;
    fit(): void;
    copySelection(): void;
    paste(): void;
    selectAll(): void;
    applyFont(font: EffectiveTerminalFont): void;
    applyTheme(theme: Readonly<ITheme>): void;
  } | null>(null);
  // the term is created ASYNC (dynamic import) — it must read the CURRENT
  // active state when it finally exists, or the first focus is lost
  const activeRef = useRef(active);
  // the initial font resolves before mounting; later settings refreshes
  // update this ref and the live xterm through applyFont below
  const fontRef = useRef(font);
  // Theme refresh is orthogonal to xterm/PTY lifecycle. An async constructor
  // reads the latest snapshot; an existing terminal receives it in place.
  const themeRef = useRef(terminalTheme);
  // hidden panes must NOT resize their PTY: an invisible element keeps
  // full-container geometry, so during a split every hidden session would
  // get SIGWINCHed to the WRONG width on each layout change (TUIs then
  // redraw scrollback at that width). Freeze while hidden; the layout
  // effect refits on reveal.
  const layoutRef = useRef(layout);
  // xterm, its observers and the async constructor run outside React; they
  // read the props of the last commit, synced before any later effect runs.
  useLayoutEffect(() => {
    activeRef.current = active;
    fontRef.current = font;
    themeRef.current = terminalTheme;
    layoutRef.current = layout;
  });
  // What this pane has painted, for Session liveness (BUG-330): main compares
  // it with what it delivered to tell a stalled pane from a stalled harness.
  const livenessRef = useRef<PaneLiveness | null>(null);

  // ONE act of opening, whatever recognised the target: hovered plain text,
  // an OSC 8 hyperlink an Agent emitted, or the context menu.
  const openTarget = useCallback(
    (target: TerminalTarget) => {
      const api = window.electron?.pty;
      if (!api) return;
      void callBridge('pty.openTarget', () =>
        target.kind === 'url'
          ? api.openExternal(target.url)
          : api.openPath(target.path, cwd)
      ).then(outcome => {
        if (outcome.status === 'answered') return;
        if (outcome.status === 'unanswered') {
          setNotice('Check whether the link opened before trying again.');
          return;
        }
        setNotice(
          `Could not open ${terminalTargetLabel(target)}: ${describeOpenFailure(outcome.error)}`
        );
      });
    },
    [cwd]
  );
  // What xterm's link provider and the command handle call: the opener of
  // the commit the click lands in, not the one the terminal was built with.
  const openTargetFromTerminal = useEffectEvent((target: TerminalTarget) =>
    openTarget(target)
  );
  // The target under the pointer, kept current by the SAME link vocabulary
  // that decides what is clickable — this is what lets right-click copy a
  // link instead of offering verbs that know nothing about one.
  const hoveredTarget = useRef<TerminalTarget | null>(null);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 6_000);
    return () => clearTimeout(timer);
  }, [notice]);

  // What the menu and ⌘K run against this terminal: one handle per mounted
  // pane, addressed by Session (`terminal-command-handles.ts`). The rows
  // themselves are the target command registry's, so the right-click menu and
  // ⌘K list the same verbs with the same chords.
  useEffect(
    () =>
      registerTerminalCommandHandle(sessionId, {
        copySelection: () => termRef.current?.copySelection(),
        paste: () => {
          termRef.current?.paste();
        },
        selectAll: () => termRef.current?.selectAll(),
        openLink: link => openTargetFromTerminal(link),
        copyLink: link => {
          void callBridge('pty.copyText', () =>
            window.electron!.pty.copyText(terminalTargetCopyText(link))
          );
        },
      }),
    [sessionId]
  );
  const menuTarget = useMemo(
    () =>
      contextMenu
        ? { kind: 'terminal' as const, sessionId, link: contextMenu.target }
        : null,
    [contextMenu, sessionId]
  );

  useEffect(() => {
    const el = container.current;
    const paneEl = pane.current;
    const api = window.electron?.pty;
    if (!hasBeenVisible || !el || !paneEl || !api) return;
    let disposed = false;
    const controller = new AbortController();
    // resources register the moment they exist (NOT in a batch at the end):
    // the destructor can run between any two awaits, and anything created
    // before it must still be released — splice makes disposal idempotent
    const cleanup: Array<() => void> = [];
    const dispose = () => {
      controller.abort();
      for (const fn of cleanup.splice(0).reverse()) {
        try {
          fn();
        } catch {
          reportPaneFailure('Terminal cleanup failed');
        }
      }
    };

    void (async () => {
      const [{ Terminal }, { FitAddon }, { SearchAddon }, { WebglAddon }] =
        await Promise.all([
          import('@xterm/xterm'),
          import('@xterm/addon-fit'),
          import('@xterm/addon-search'),
          import('@xterm/addon-webgl'),
        ]);
      if (disposed) return;

      const f = fontRef.current;
      const term = new Terminal({
        fontFamily: f?.family ?? TERMINAL_FONT.family,
        fontSize: f?.size ?? TERMINAL_FONT.size,
        lineHeight: f?.lineHeight ?? TERMINAL_FONT.lineHeight,
        letterSpacing: f?.letterSpacing ?? TERMINAL_FONT.letterSpacing,
        cursorBlink: true,
        scrollback: 50_000,
        theme: themeRef.current,
        minimumContrastRatio: XTERM_MINIMUM_CONTRAST_RATIO,
        // OSC 8 hyperlinks — the form Codex and Claude Code emit — are
        // resolved by xterm's OWN built-in provider, which outranks every
        // registered one. Left unconfigured it falls back to
        // `confirm('Do you want to navigate to …')` + `window.open()`, and
        // Electron's window-open handler denies that window, so the operator
        // approved a navigation that could never happen. Claiming the handler
        // is what deletes that dialog and routes the hyperlink through the
        // same open path as recognised text. `allowNonHttpProtocols` admits
        // `file://` citations, which the built-in filter dropped outright.
        linkHandler: {
          allowNonHttpProtocols: true,
          activate: (_event, uri) => {
            const target = terminalTargetFromUri(uri);
            if (!target) {
              setNotice(`Exawatt does not open ${describeScheme(uri)} links.`);
              return;
            }
            openTargetFromTerminal(target);
          },
          hover: (_event, uri) => {
            hoveredTarget.current = terminalTargetFromUri(uri);
          },
          leave: () => {
            hoveredTarget.current = null;
          },
        },
      });
      cleanup.push(() => term.dispose());
      const fit = new FitAddon();
      term.loadAddon(fit);
      const search = new SearchAddon({ highlightLimit: 2_000 });
      term.loadAddon(search);
      searchRef.current = search;
      cleanup.push(() => {
        searchRef.current = null;
      });
      term.open(el);
      // Hidden terminals may be evicted when the browser exhausts its
      // context pool. Reclaim on reveal, never by evicting another visible
      // terminal from a hidden one. xterm restores its DOM renderer on disposal.
      let accelerated = false;
      let retryFrame: number | undefined;
      const ensureRenderer = () => {
        if (disposed || accelerated || layoutRef.current === 'hidden') return;
        try {
          const webgl = new WebglAddon();
          term.loadAddon(webgl);
          accelerated = true;
          webgl.onContextLoss(() => {
            if (disposed) return;
            reportPaneFailure('Terminal WebGL context lost');
            accelerated = false;
            webgl.dispose();
            retryFrame = requestAnimationFrame(ensureRenderer);
          });
        } catch {
          reportPaneFailure('Terminal WebGL unavailable');
        }
      };
      ensureRenderer();
      cleanup.push(() => {
        if (retryFrame !== undefined) cancelAnimationFrame(retryFrame);
      });
      // ONE provider for recognised text: URLs and local paths come out of
      // the same vocabulary, so priority ordering between competing
      // providers can no longer decide that a line's paths do not exist.
      const links = term.registerLinkProvider(
        createTerminalLinkProvider(term, {
          activate: target => openTargetFromTerminal(target),
          hover: target => {
            hoveredTarget.current = target;
          },
          leave: () => {
            hoveredTarget.current = null;
          },
        })
      );
      cleanup.push(() => links.dispose());
      // handled shortcuts must CONSUME their key event (D28): on macOS an
      // unconsumed key equivalent is re-dispatched to the application menu
      // after the renderer declines it, so ⌘V here PLUS the Edit ▸ Paste
      // role (registered ⌘V accelerator) once wrote the clipboard to the
      // PTY twice
      let operatorInputPending = false;
      let operatorInputTimer: ReturnType<typeof setTimeout> | null = null;
      const markOperatorInput = () => {
        operatorInputPending = true;
        if (operatorInputTimer) clearTimeout(operatorInputTimer);
        // A dead/non-producing key or pointer event must not label unrelated
        // terminal protocol data forever. xterm emits interactive data well
        // inside this bound.
        operatorInputTimer = setTimeout(() => {
          operatorInputPending = false;
          operatorInputTimer = null;
        }, 250);
      };
      // Capture the browser event before xterm translates it into onData.
      // attachCustomKeyEventHandler is a shortcut filter, not a dependable
      // provenance hook: xterm may emit data before invoking that filter.
      const onTerminalKeyDown = (event: KeyboardEvent) => {
        if (event.metaKey) return;
        if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(event.key))
          return;
        markOperatorInput();
      };
      const onTerminalPointerDown = () => markOperatorInput();
      // Everything xterm sends to the PTY goes through one line, so keys
      // pressed while a paste reads the clipboard follow the paste.
      // Focus and Paste are available during snapshot retries. Listen now
      // and let the bounded replay release their input in its original order.
      let releaseInput!: () => void;
      const attached = new Promise<void>(resolve => {
        releaseInput = resolve;
      });
      cleanup.push(releaseInput);
      const input = createTerminalInputOrder((data, operatorEngaged) => {
        if (controller.signal.aborted) return;
        void callBridge('pty.write', () =>
          api.write(sessionId, data, operatorEngaged)
        ).then(result => {
          if (!disposed && result.status !== 'answered')
            setNotice('Check the terminal before sending that input again.');
        });
      }, attached);
      const typed = term.onData(data => {
        const operatorEngaged = operatorInputPending;
        operatorInputPending = false;
        if (operatorInputTimer) clearTimeout(operatorInputTimer);
        operatorInputTimer = null;
        input.send(data, operatorEngaged);
      });
      cleanup.push(() => typed.dispose());
      cleanup.push(() => {
        if (operatorInputTimer) clearTimeout(operatorInputTimer);
      });
      // paste is ONE verb with ONE implementation (D28): ⌘V, Edit ▸ Paste and
      // the menu's Paste all read the clipboard in main, which turns copied
      // files and image data into paths (BUG-353), then hand the text to
      // xterm's own paste. xterm brackets it when the program has bracketed
      // paste on and sends newlines as Return, as a real terminal does. Its
      // data event fires synchronously, so the mark labels it operator input.
      const paste = () =>
        input.paste(
          async () => {
            // The preload deadline bounds this queue turn, including the
            // clipboard read. No late answer can overtake a released key.
            const clip = await callBridge('pty.clipboardRead', () =>
              api.clipboardRead()
            );
            if (clip.status === 'answered') return clip.value.text;
            if (!disposed)
              setNotice('Couldn’t read the clipboard. Try pasting again.');
            return '';
          },
          text => {
            if (controller.signal.aborted) return;
            markOperatorInput();
            term.paste(terminalPasteText(text));
          }
        );
      el.addEventListener('keydown', onTerminalKeyDown, true);
      el.addEventListener('pointerdown', onTerminalPointerDown, true);
      cleanup.push(() => {
        el.removeEventListener('keydown', onTerminalKeyDown, true);
        el.removeEventListener('pointerdown', onTerminalPointerDown, true);
      });
      // The pane claims exactly the chords it implements; a declined chord
      // (for example ⌘⇧F quick feedback) bubbles on to the workspace layers.
      term.attachCustomKeyEventHandler(event => {
        // ⇧F10 and the Menu key open the context menu at the cursor. Claimed
        // here, before xterm translates them, for every phase: xterm would
        // otherwise write F10's escape sequence to the PTY on keydown and
        // pull focus back from the menu on keyup.
        if (isContextMenuKey(event)) {
          if (event.type === 'keydown') {
            const cursor = term.textarea?.getBoundingClientRect();
            setContextMenu({
              x: cursor?.left ?? 0,
              y: cursor?.bottom ?? 0,
              target: null,
            });
          }
          return false;
        }
        const verb = matchTerminalChord(event);
        if (!verb) return true;
        event.preventDefault();
        switch (verb) {
          case 'find':
            setSearchOpen(true);
            requestAnimationFrame(() => searchInput.current?.focus());
            break;
          case 'copy': {
            const selection = term.getSelection();
            if (selection)
              void callBridge('pty.copyText', () => api.copyText(selection));
            break;
          }
          case 'paste':
            paste();
            break;
          case 'select-all':
            term.selectAll();
            break;
        }
        return false;
      });
      // a menu-driven Edit ▸ Paste lands as a DOM paste event on xterm's
      // textarea: capture it before xterm's text-only default
      const onDomPaste = (event: Event) => {
        event.preventDefault();
        event.stopPropagation();
        paste();
      };
      el.addEventListener('paste', onDomPaste, true);
      cleanup.push(() => el.removeEventListener('paste', onDomPaste, true));
      fit.fit();
      publishTerminalGeometry(paneEl, term.cols, term.rows);
      // the ONE fit-then-propagate path (pane resize, activation, resync):
      // inset → fit → published geometry → PTY window size, in that order,
      // from one place. Nothing else may resize the PTY (BUG-019).
      const syncSize = createTerminalSizeSync({
        pane: paneEl,
        measure: el,
        term,
        fit: () => fit.fit(),
        resize: (cols, rows) =>
          void callBridge('pty.resize', () =>
            api.resize(sessionId, cols, rows)
          ),
        frozen: () => layoutRef.current === 'hidden', // frozen while hidden
      });
      termRef.current = {
        ensureRenderer,
        focus: () => term.focus(),
        fit: syncSize,
        copySelection: () => {
          const selection = term.getSelection();
          if (selection)
            void callBridge('pty.copyText', () => api.copyText(selection));
        },
        paste,
        selectAll: () => term.selectAll(),
        applyFont: next => {
          term.options.fontFamily = next.family;
          term.options.fontSize = next.size;
          term.options.lineHeight = next.lineHeight;
          term.options.letterSpacing = next.letterSpacing;
          syncSize();
        },
        applyTheme: next => {
          term.options.theme = next;
        },
      };
      cleanup.push(() => {
        termRef.current = null;
      });

      // Painted, not parsed: a cursor counts once xterm has RENDERED the
      // frame after parsing it. A render paints the whole buffer as it stands,
      // so everything parsed by then is on screen. A viewport scrolled back
      // into history is not expected to show new output, so there parsing is
      // all that is owed.
      const liveness = paneLiveness().register(sessionId);
      livenessRef.current = liveness;
      cleanup.push(() => {
        liveness.dispose();
        if (livenessRef.current === liveness) livenessRef.current = null;
      });
      liveness.shown(layoutRef.current !== 'hidden');
      let parsedCursor = 0;
      const writeAt = (data: string, cursor: number) => {
        term.write(data, () => {
          parsedCursor = Math.max(parsedCursor, cursor);
          const viewport = term.buffer.active;
          if (viewport.viewportY < viewport.baseY) liveness.painted(cursor);
        });
      };
      const rendered = term.onRender(() => {
        // a render before the replay has parsed paints nothing of main's
        if (parsedCursor > 0) liveness.painted(parsedCursor);
      });
      cleanup.push(() => rendered.dispose());

      const replayed = await replayTerminal({
        api,
        sessionId,
        signal: controller.signal,
        onDispose: off => cleanup.push(off),
        writeAt,
        painted: cursor => liveness.painted(cursor),
      });
      if (disposed) return;
      if (!replayed) {
        dispose();
        setFailedSession(sessionId);
        return;
      }
      releaseInput();
      syncSize();
      if (activeRef.current) term.focus();
      // Late re-sync for TUIs that were mid-init when a resize landed
      // (before their WINCH handler existed). A same-size TIOCSWINSZ emits
      // NO SIGWINCH, so a plain re-resize is a kernel-level no-op — wiggle
      // one row and back to force two real signals. The TRUE size still
      // comes from the one owner; only the extra signal is added here.
      const resync = setTimeout(() => {
        syncSize();
        if (layoutRef.current === 'hidden') return;
        const { cols, rows } = term;
        void callBridge('pty.resize', () =>
          api.resize(sessionId, cols, rows > 1 ? rows - 1 : rows + 1)
        ).then(() => {
          if (!disposed)
            void callBridge('pty.resize', () =>
              api.resize(sessionId, term.cols, term.rows)
            );
        });
      }, 1500);
      cleanup.push(() => clearTimeout(resync));

      cleanup.push(
        observeTerminalGeometry({
          measure: el,
          screen: term.element?.querySelector('.xterm-screen') ?? null,
          sync: syncSize,
        })
      );

      // harness introspection (Playwright asserts on buffer contents)
      if (process.env.NODE_ENV !== 'production') {
        const w = window as unknown as {
          __XTERMS__?: Record<string, unknown>;
        };
        w.__XTERMS__ = { ...w.__XTERMS__, [sessionId]: term };
        cleanup.push(() => {
          if (w.__XTERMS__?.[sessionId] === term)
            delete w.__XTERMS__[sessionId];
        });
      }
    })().catch(() => {
      if (disposed) return;
      reportPaneFailure('Terminal attachment failed');
      dispose();
      setFailedSession(sessionId);
    });

    return () => {
      disposed = true;
      dispose();
    };
  }, [attempt, hasBeenVisible, sessionId]);

  useEffect(() => {
    if (!searchOpen || !searchQuery) {
      searchRef.current?.clearDecorations();
      setSearchResult('0/0');
      return;
    }
    const found = searchRef.current?.findNext(searchQuery, {
      incremental: true,
    });
    setSearchResult(found ? 'match' : '0/0');
  }, [searchOpen, searchQuery]);

  const stepSearch = (direction: 'next' | 'previous') => {
    if (!searchQuery) return;
    const search = searchRef.current;
    const found =
      direction === 'next'
        ? search?.findNext(searchQuery)
        : search?.findPrevious(searchQuery);
    setSearchResult(found ? 'match' : '0/0');
  };

  const closeSearch = () => {
    setSearchOpen(false);
    setSearchQuery('');
    searchRef.current?.clearDecorations();
    termRef.current?.focus();
  };
  // Open search is a field rung of the back-out ladder: Escape anywhere in
  // the bar closes it and hands the keyboard back to the terminal.
  const searchBar = useRef<HTMLDivElement>(null);
  useBackOut({
    rung: 'field',
    element: searchBar,
    enabled: searchOpen,
    back: () => {
      closeSearch();
      return true;
    },
  });

  useEffect(() => {
    if (font) termRef.current?.applyFont(font);
  }, [font]);

  // Deliberately no fit/resize here: appearance never changes cell metrics.
  useEffect(() => {
    termRef.current?.applyTheme(terminalTheme);
  }, [terminalTheme]);

  // refit when the pane's geometry changes (activation, split/unsplit —
  // it may have been hidden during a container resize); focus follows the
  // ACTIVE tab only, so in a split the driven pane keeps the keyboard
  useEffect(() => {
    livenessRef.current?.shown(layout !== 'hidden');
    if (!termRef.current) return;
    if (layout !== 'hidden') {
      termRef.current.ensureRenderer();
      termRef.current.fit();
    }
    if (active) termRef.current.focus();
  }, [active, layout]);

  // rename editors (⌘E, double-click) steal DOM focus; on commit/cancel the
  // keyboard must land back in the active terminal, not on <body>
  useEffect(() => {
    const refocus = () => {
      if (activeRef.current) termRef.current?.focus();
    };
    window.addEventListener(FOCUS_ACTIVE_TERMINAL_EVENT, refocus);
    return () =>
      window.removeEventListener(FOCUS_ACTIVE_TERMINAL_EVENT, refocus);
  }, []);

  return (
    <div
      ref={pane}
      data-pane={layout}
      className={`terminal-pane ${LAYOUT_CLASS[layout]}`}
      style={
        {
          '--terminal-font-stroke': `${font?.fontStrokeWidth ?? TERMINAL_FONT.fontStrokeWidth}px`,
          ...terminalInsetVariables(),
          // the inset gutter is terminal ground, not app chrome — it carries
          // the same background the cells paint on
          background: terminalTheme.background,
          ...(layout === 'right'
            ? { borderLeft: `1px solid ${WORKSPACE_HUD.strokeSoft}` }
            : {}),
        } as CSSProperties
      }
      onMouseDown={
        onActivate && !active && layout !== 'hidden' ? onActivate : undefined
      }
      onContextMenu={event => {
        event.preventDefault();
        setContextMenu({
          x: event.clientX,
          y: event.clientY,
          // snapshot what the pointer is on, so later mouse movement cannot
          // change what the open menu is about
          target: hoveredTarget.current,
        });
      }}
    >
      <div ref={container} className="absolute inset-0" />
      {failedSession === sessionId && (
        <PaneRetry
          message="Couldn’t connect to this terminal."
          retry={() => {
            setFailedSession(null);
            setAttempt(previous => previous + 1);
          }}
        />
      )}
      {searchOpen && (
        <div
          ref={searchBar}
          data-terminal-search
          className="absolute right-3 top-3 z-20 flex h-9 items-center border px-2 shadow-lg"
          style={{
            color: WORKSPACE_HUD.text,
            background: WORKSPACE_HUD.bg.panel,
            borderColor: WORKSPACE_HUD.strokeSoft,
          }}
        >
          <input
            ref={searchInput}
            value={searchQuery}
            onChange={event => setSearchQuery(event.target.value)}
            onKeyDown={event => {
              // typing stays in the field; Escape goes to the ladder
              if (event.key !== 'Escape') event.stopPropagation();
              if (event.key === 'Enter') {
                stepSearch(event.shiftKey ? 'previous' : 'next');
              }
            }}
            aria-label="Search terminal scrollback"
            className="h-full w-56 bg-transparent text-sm outline-none"
            placeholder="Search"
          />
          <span
            className="w-12 text-center font-mono text-chrome-micro"
            style={{ color: WORKSPACE_HUD.textDim }}
          >
            {searchResult}
          </span>
          <button
            type="button"
            className="grid h-7 w-7 place-items-center text-hud-text-dim hover:text-hud-text"
            aria-label="Previous terminal match"
            title="Previous match"
            onClick={() => stepSearch('previous')}
          >
            <ChevronUp className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            className="grid h-7 w-7 place-items-center text-hud-text-dim hover:text-hud-text"
            aria-label="Next terminal match"
            title="Next match"
            onClick={() => stepSearch('next')}
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            className="grid h-7 w-7 place-items-center text-hud-text-dim hover:text-hud-text"
            aria-label="Close terminal search"
            data-terminal-search-close
            title="Close search"
            onClick={closeSearch}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      <CommandMenu
        target={menuTarget}
        scope={null}
        anchor={contextMenu ? { x: contextMenu.x, y: contextMenu.y } : null}
        label="Terminal actions"
        onClose={reason => {
          setContextMenu(null);
          // Focus returns to the terminal on every keyboard close and every
          // selection: `term.focus()` restores xterm's own focus state (the
          // `focus` class, the solid cursor, a focus-in report if the TUI
          // asked for one) and touches neither the viewport nor the buffer.
          // The Escape that closed the menu was consumed by the menu, so no
          // ESC byte reaches the PTY. A pointer-down elsewhere is delivered
          // to what was clicked, and that click decides where focus goes.
          if (reason !== 'outside') termRef.current?.focus();
        }}
      />
      {notice && (
        <div
          data-terminal-notice
          role="status"
          className="absolute bottom-3 left-3 z-20 max-w-md border px-3 py-2 font-sans text-xs"
          style={{
            color: WORKSPACE_HUD.text,
            background: WORKSPACE_HUD.bg.panel,
            borderColor: WORKSPACE_HUD.strokeSoft,
          }}
        >
          {notice}
        </div>
      )}
    </div>
  );
}

/** ⇧F10 and the dedicated Menu key: the keyboard's right-click. */
function isContextMenuKey(event: KeyboardEvent): boolean {
  return event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey);
}

/** IPC rejections arrive wrapped in the invoke channel's own prose. */
function describeOpenFailure(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const message = raw.split('Error: ').pop()?.trim() || raw;
  return message.startsWith('ENOENT')
    ? 'it no longer exists at that location'
    : message;
}

function describeScheme(uri: string): string {
  const scheme = uri.match(/^([A-Za-z][A-Za-z0-9+.-]*):/);
  return scheme ? `${scheme[1]}:` : 'these';
}
