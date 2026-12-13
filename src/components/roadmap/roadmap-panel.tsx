// No 'use client': only imported by the client workspace surface.

/**
 * The roadmap panel (ENG-017 S2, S12): the workspace expression of the
 * roadmap lens, the Roadmap tab of Team's dock. A feed line — the Project's
 * queue as stations on a spine in the Project's identity color, the now
 * station dominant, resolution falling off with distance (the altitude
 * principle inside one panel). The dock owns the frame (width, docking,
 * focus ring); this panel owns only its content.
 *
 * Keyboard-first: ⌘B summons the dock, the panel owns plain keys while
 * focused (roving selection, Enter/→ drill, Esc/← back out, `o` opens the
 * file, `g` jumps to the now station).
 * Manipulation appears only for explicitly conformant roadmap files. Every
 * operation is shown inline and still delegates the actual compare/write to
 * the main-process boundary from decision 0035.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { takeTeamDockSummon } from '@/components/team/team-dock-summon';
import { useBackOut } from '@/lib/shortcuts/back-out';
import {
  WORKSPACE_HUD as HUD,
  withThemeAlpha as withAlpha,
} from '@/components/workspace/workspace-theme';
import { useUntriagedFeedbackCount } from '../feedback/use-untriaged-feedback';
import type {
  RoadmapItemView,
  RoadmapLensSessionInput,
  RoadmapLensView,
  RoadmapSessionChip,
} from '@exawatt/ui-model';
import { Button } from '@/components/ui/button';
import { buildRoadmapStrip } from '@exawatt/ui-model';
import { RoadmapItemCard } from './roadmap-item-card';
import { landingsHeaderLine } from './roadmap-landing-mark';
import { RoadmapSessionChipButton } from './roadmap-session-chip';
import { RoadmapItemDetail } from './roadmap-item-detail';
import {
  RoadmapEmptyQueue,
  RoadmapNoRoadmap,
  RoadmapReadError,
} from './roadmap-empty-queue';
import type { RoadmapWriteAction } from '@exawatt/core/desktop-bridge';
import type { ProjectRoadmap } from './use-project-roadmap';

type PanelRow =
  | { kind: 'group'; group: 'shipped' | 'parked'; label: string }
  | {
      kind: 'item';
      item: RoadmapItemView;
      variant: 'hero' | 'row' | 'compact';
      /** plain-language group label rendered above the first row of a run */
      heading?: string;
    }
  | { kind: 'chip'; chip: RoadmapSessionChip; itemId: string }
  | { kind: 'unmapped'; session: RoadmapLensSessionInput };

function itemViewKey(item: RoadmapItemView): string {
  return `${item.id}:${item.sourceLine}`;
}

function rowKey(row: PanelRow): string {
  return row.kind === 'item'
    ? itemViewKey(row.item)
    : row.kind === 'chip'
      ? `c-${row.chip.sessionId}`
      : row.kind === 'unmapped'
        ? `u-${row.session.sessionId}`
        : row.group;
}

function formatUpdated(mtimeMs: number): string {
  const age = Date.now() - mtimeMs;
  if (age < 60_000) return 'updated just now';
  if (age < 3_600_000) return `updated ${Math.floor(age / 60_000)}m ago`;
  if (age < 86_400_000) return `updated ${Math.floor(age / 3_600_000)}h ago`;
  const d = new Date(mtimeMs);
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `updated ${d.getFullYear()}-${mo}-${dd}`;
}

/**
 * Header sequence bar (S7): the whole queue as one glanceable line —
 * shipped ▰, active ●, queued ○ — so "where are we" survives scrolling.
 */
function RoadmapSequenceBar({
  view,
  color,
}: {
  view: RoadmapLensView;
  color: string;
}) {
  const nodes = useMemo(() => buildRoadmapStrip(view, 24), [view]);
  if (view.status !== 'ok' || nodes.length === 0) return null;
  const summary = `${view.shipped.length} shipped · ${view.now.length} active · ${
    view.next.length + view.later.length
  } queued`;
  return (
    <div
      data-roadmap-sequence
      title={summary}
      aria-label={summary}
      className="flex items-center gap-1 overflow-hidden font-mono text-chrome-nano leading-none"
    >
      {nodes.map((node, i) => {
        if (node.kind === 'unmapped') return null; // header stays queue-only
        if (node.kind === 'starving') {
          return (
            <span key="starving" style={{ color: HUD.amber }}>
              !
            </span>
          );
        }
        if (node.kind === 'aggregate') {
          return (
            <span
              key={`agg-${node.group}-${i}`}
              style={{
                color:
                  node.group === 'shipped'
                    ? withAlpha(HUD.green, 0.6)
                    : HUD.textDim,
              }}
            >
              {node.group === 'shipped' ? `✓${node.count}` : `+${node.count}`}
            </span>
          );
        }
        const loud = node.blocked || node.needsAttention;
        return (
          <span
            key={`${node.id}-${i}`}
            style={{
              color: loud
                ? HUD.amber
                : node.role === 'shipped'
                  ? withAlpha(HUD.green, 0.6)
                  : node.role === 'current' || node.role === 'now'
                    ? color
                    : HUD.idle,
              opacity: node.role === 'later' ? 0.55 : 1,
            }}
          >
            {node.role === 'shipped'
              ? '✓'
              : node.role === 'current'
                ? '●'
                : '○'}
          </span>
        );
      })}
    </div>
  );
}

function trustLine(view: RoadmapLensView): string {
  const t = view.trust;
  if (!t) return '';
  const parts = [`${t.itemCount} item${t.itemCount === 1 ? '' : 's'}`];
  if (t.warningCount > 0)
    parts.push(`${t.warningCount} warning${t.warningCount === 1 ? '' : 's'}`);
  if (t.unparsedLineCount > 0)
    parts.push(`${t.unparsedLineCount} lines unrecognized`);
  return parts.join(' · ');
}

export function RoadmapPanel({
  view,
  projectDir,
  projectName,
  projectColor,
  onSelectSession,
  untriagedFeedback,
  onStartAgent = async () => false,
  onStartRemediation = async () => false,
  onAttachSession = () => false,
  onWrite = async () => ({
    status: 'failed',
    message: 'Roadmap writes are unavailable',
    permission: 'roadmap-state-write',
  }),
  onUndo = async () => ({
    status: 'failed',
    message: 'Roadmap undo is unavailable',
  }),
}: {
  view: RoadmapLensView;
  projectDir: string | null;
  projectName: string | null;
  projectColor: string | null;
  /** focus the terminal tab a chip points at */
  onSelectSession: (tabId: string) => void;
  /** ENG-025 F2.1: operator inbox pressure. Omit to sample live Supabase
   *  state, which returns a count for operator accounts only (F3.1); the lab
   *  passes a fixture value. null hides the line. */
  untriagedFeedback?: number | null;
  onStartAgent?: (item: RoadmapItemView) => Promise<boolean>;
  onStartRemediation?: () => Promise<boolean>;
  onAttachSession?: (tabId: string, itemId: string) => boolean;
  onWrite?: ProjectRoadmap['write'];
  onUndo?: ProjectRoadmap['undo'];
}) {
  const color = projectColor ?? HUD.cyan;
  const liveUntriaged = useUntriagedFeedbackCount(
    untriagedFeedback === undefined
  );
  const untriagedCount =
    untriagedFeedback === undefined ? liveUntriaged : untriagedFeedback;
  const rootRef = useRef<HTMLDivElement>(null);
  const [entered, setEntered] = useState(false);
  const [shippedOpen, setShippedOpen] = useState(false);
  const [parkedOpen, setParkedOpen] = useState(false);
  const [drillId, setDrillId] = useState<string | null>(null);
  // Escape is the panel's rung of the back-out ladder: an open item folds
  // back to the queue (operator, 2026-07-12: drill, queue, out); at the queue
  // there is nothing left here, and the dock takes the operator back to
  // Team's tiles. Focus returns to the panel, never to a button the fold
  // just removed.
  useBackOut({
    rung: 'panel',
    element: rootRef,
    back: () => {
      if (!drillId) return false;
      setDrillId(null);
      rootRef.current?.focus({ preventScroll: true });
      return true;
    },
  });
  const [sel, setSel] = useState(0);
  // milestone roving inside the drill (S7, the deferred R2 level)
  const [msel, setMsel] = useState(0);
  // one clock for every relative time on the panel (landing marks, header)
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const [writeState, setWriteState] = useState<
    | { phase: 'idle' }
    | { phase: 'pending' }
    | {
        phase: 'permission';
        action: RoadmapWriteAction;
        message: string;
        contentHash: string | undefined;
        file: string | null;
      }
    | { phase: 'applied'; undoToken: string; message: string }
    | { phase: 'failed'; message: string }
  >({ phase: 'idle' });
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mutationInFlight = useRef(false);
  const writeScope = useRef(0);
  useEffect(() => setMsel(0), [drillId]);

  // entrance stagger (exposé recipe): flag flips post-mount
  useEffect(() => {
    const raf = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  // project switch re-scopes the panel: drill resets, selection returns home
  useEffect(() => {
    mutationInFlight.current = false;
    setWriteState({ phase: 'idle' });
    setDrillId(null);
    setSel(0);
    setShippedOpen(false);
    setParkedOpen(false);
    return () => {
      writeScope.current += 1;
      if (undoTimer.current) clearTimeout(undoTimer.current);
    };
  }, [projectDir]);

  // the context chip's summon (S12) opens the panel drilled into its item;
  // it is parked before Team mounts, so it is read on mount (the dock moves
  // focus here and shows this tab)
  useEffect(() => {
    const drill = takeTeamDockSummon()?.drillId;
    if (drill) setDrillId(drill);
  }, []);

  const rows = useMemo<PanelRow[]>(() => {
    if (view.status !== 'ok' || view.queueEmpty) return [];
    const list: PanelRow[] = [];
    for (const session of view.unmappedSessions) {
      list.push({ kind: 'unmapped', session });
    }
    if (view.shipped.length > 0) {
      list.push({
        kind: 'group',
        group: 'shipped',
        label: `${view.shipped.length} shipped`,
      });
      if (shippedOpen) {
        for (const item of view.shipped)
          list.push({ kind: 'item', item, variant: 'compact' });
      }
    }
    // every attached session is an individually focusable station (S7) —
    // agents are visible wherever they are in the queue, not only on the hero
    view.now.forEach((item, i) => {
      list.push({
        kind: 'item',
        item,
        variant: i === 0 ? 'hero' : 'row',
        heading: i === 0 ? 'Now' : undefined,
      });
      for (const chip of item.chips)
        list.push({ kind: 'chip', chip, itemId: item.id });
    });
    view.next.forEach((item, i) => {
      list.push({
        kind: 'item',
        item,
        variant: 'row',
        heading: i === 0 ? 'Up next' : undefined,
      });
      for (const chip of item.chips)
        list.push({ kind: 'chip', chip, itemId: item.id });
    });
    view.later.forEach((item, i) => {
      list.push({
        kind: 'item',
        item,
        variant: 'compact',
        heading: i === 0 ? 'Later' : undefined,
      });
    });
    view.backlog.forEach((item, i) => {
      list.push({
        kind: 'item',
        item,
        variant: 'compact',
        heading: i === 0 ? 'Backlog' : undefined,
      });
      for (const chip of item.chips)
        list.push({ kind: 'chip', chip, itemId: item.id });
    });
    if (view.parked.length > 0) {
      list.push({
        kind: 'group',
        group: 'parked',
        label: `${view.parked.length} parked`,
      });
      if (parkedOpen) {
        for (const item of view.parked)
          list.push({ kind: 'item', item, variant: 'compact' });
      }
    }
    return list;
  }, [view, shippedOpen, parkedOpen]);

  useEffect(() => {
    setSel(s => Math.min(s, Math.max(0, rows.length - 1)));
  }, [rows.length]);

  // update motion (S5): a file change on disk announces itself — one cyan
  // sweep across the header, and moved rows FLIP to their new slots so a
  // repo-side reprioritization reads as motion, not a mystery reshuffle
  const [sweep, setSweep] = useState(0);
  const lastMtime = useRef<number | null>(null);
  useEffect(() => {
    if (view.mtimeMs === null) return;
    if (lastMtime.current !== null && lastMtime.current !== view.mtimeMs) {
      setSweep(s => s + 1);
    }
    lastMtime.current = view.mtimeMs;
  }, [view.mtimeMs]);

  const rowRefs = useRef(new Map<string, HTMLDivElement | null>());
  const prevTops = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const reduced =
      typeof window.matchMedia !== 'function' || // jsdom
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const next = new Map<string, number>();
    for (const [key, el] of rowRefs.current) {
      if (!el || !el.isConnected) continue;
      const top = el.getBoundingClientRect().top;
      next.set(key, top);
      const prev = prevTops.current.get(key);
      if (!reduced && prev !== undefined && Math.abs(prev - top) > 4) {
        el.animate(
          [
            { transform: `translateY(${prev - top}px)` },
            { transform: 'translateY(0)' },
          ],
          { duration: 300, easing: 'cubic-bezier(0.16,1,0.3,1)' }
        );
      }
    }
    prevTops.current = next;
  }, [rows]);

  const drilled = useMemo<RoadmapItemView | null>(() => {
    if (!drillId || view.status !== 'ok') return null;
    return (
      [
        ...view.now,
        ...view.next,
        ...view.later,
        ...view.backlog,
        ...view.shipped,
        ...view.parked,
      ].find(item => itemViewKey(item) === drillId || item.id === drillId) ??
      null
    );
  }, [drillId, view]);

  const openPath = useCallback(
    (path: string | null) => {
      if (!path || !projectDir) return;
      // roadmap file + `Project doc:` bullets are repo content — contain to
      // the project so a malicious roadmap can't open paths outside it
      void window.electron?.pty
        ?.openPath(path, projectDir, { contain: true })
        .catch(() => {});
    },
    [projectDir]
  );

  // A milestone edit names a line. A new document could put a different
  // milestone on that line, so the old permission cannot follow a refresh.
  const contentHash = view.trust?.contentHash;
  useLayoutEffect(() => {
    if (
      writeState.phase === 'permission' &&
      (writeState.contentHash !== contentHash || writeState.file !== view.file)
    )
      setWriteState({
        phase: 'failed',
        message: 'The roadmap changed. Review the item before editing again.',
      });
  }, [writeState, contentHash, view.file]);

  // Apply and Undo share the same pending control and the same Project
  // scope. A previous success timer cannot release a later operation.
  const mutate = useCallback(
    async (action: RoadmapWriteAction | string, confirmed = false) => {
      if (mutationInFlight.current) return;
      mutationInFlight.current = true;
      const scope = writeScope.current;
      if (undoTimer.current) clearTimeout(undoTimer.current);
      setWriteState({ phase: 'pending' });
      try {
        const result =
          typeof action === 'string'
            ? await onUndo(action)
            : await onWrite(action, confirmed);
        if (scope !== writeScope.current) return;
        if (
          result.status === 'permission-required' &&
          typeof action !== 'string'
        ) {
          setWriteState({
            phase: 'permission',
            contentHash,
            file: view.file,
            action,
            message: result.message,
          });
        } else if (result.status === 'applied') {
          const undoToken =
            'undoToken' in result && typeof result.undoToken === 'string'
              ? result.undoToken
              : '';
          setWriteState({
            phase: 'applied',
            undoToken,
            message: undoToken ? 'Roadmap updated' : 'Change undone',
          });
          undoTimer.current = setTimeout(
            () => setWriteState({ phase: 'idle' }),
            undoToken ? 10_000 : 2500
          );
        } else {
          setWriteState({ phase: 'failed', message: result.message });
        }
      } finally {
        if (scope === writeScope.current) mutationInFlight.current = false;
      }
    },
    [onWrite, onUndo, contentHash, view.file]
  );

  const activateRow = (row: PanelRow) => {
    if (row.kind === 'group') {
      if (row.group === 'shipped') setShippedOpen(open => !open);
      else setParkedOpen(open => !open);
    } else if (row.kind === 'chip') {
      if (row.chip.tabId) onSelectSession(row.chip.tabId);
    } else if (row.kind === 'unmapped') {
      if (row.session.tabId) onSelectSession(row.session.tabId);
    } else {
      setDrillId(itemViewKey(row.item));
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return; // workspace verbs pass through
    const target = e.target as HTMLElement;
    if (
      target !== e.currentTarget &&
      target.closest(
        'button, input, select, textarea, a, [contenteditable="true"], [role="button"], [role="menuitem"]'
      )
    ) {
      return;
    }
    const key = e.key;
    const handled = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (key === 'ArrowLeft') {
      handled();
      if (drillId) setDrillId(null);
      return;
    }
    if (drillId) {
      if (key === 'a' && drilled) {
        handled();
        void onStartAgent(drilled);
        return;
      }
      if (key === 'o') {
        handled();
        openPath(view.file);
        return;
      }
      // milestone roving (R2): ↑↓/jk walk the milestone spine when the
      // drilled item has one; items without milestones keep native scroll
      const count = drilled?.milestones.length ?? 0;
      if (count > 0 && (key === 'ArrowDown' || key === 'j')) {
        handled();
        setMsel(s => Math.min(count - 1, s + 1));
      } else if (count > 0 && (key === 'ArrowUp' || key === 'k')) {
        handled();
        setMsel(s => Math.max(0, s - 1));
      }
      return;
    }
    if (key === 'ArrowDown' || key === 'j') {
      handled();
      setSel(s => Math.min(rows.length - 1, s + 1));
    } else if (key === 'ArrowUp' || key === 'k') {
      handled();
      setSel(s => Math.max(0, s - 1));
    } else if (key === 'Enter' || key === 'ArrowRight') {
      const row = rows[sel];
      if (row) {
        handled();
        activateRow(row);
      }
    } else if (key === 'g') {
      const i = rows.findIndex(r => r.kind === 'item' && r.item.isNowStation);
      if (i >= 0) {
        handled();
        setSel(i);
      }
    } else if (key === 'o') {
      handled();
      openPath(view.file);
    }
  };

  // keep the selected row in view as selection roves — but only while the
  // panel owns focus; otherwise a re-render (project switch, lab state flip)
  // scrolls every scrollable ancestor, including the page
  useEffect(() => {
    const row = rows[sel];
    if (!row) return;
    if (!rootRef.current?.contains(document.activeElement)) return;
    const selector =
      row.kind === 'item'
        ? `[data-roadmap-row="${CSS.escape(row.item.id)}"][data-roadmap-source-line="${row.item.sourceLine}"]`
        : row.kind === 'chip'
          ? `[data-roadmap-chip="${CSS.escape(row.chip.sessionId)}"]`
          : row.kind === 'unmapped'
            ? `[data-roadmap-unmapped="${CSS.escape(row.session.sessionId)}"]`
            : null;
    if (!selector) return;
    rootRef.current
      ?.querySelector(selector)
      ?.scrollIntoView({ block: 'nearest' });
  }, [sel, rows]);

  const stagger = (i: number): React.CSSProperties => ({
    opacity: entered ? 1 : 0,
    transform: entered ? 'none' : 'translateY(10px)',
    transition:
      'opacity 200ms cubic-bezier(0.16,1,0.3,1), transform 200ms cubic-bezier(0.16,1,0.3,1)',
    transitionDelay: entered ? `${Math.min(i * 18, 300)}ms` : '0ms',
  });

  return (
    <div
      ref={rootRef}
      data-roadmap-panel
      data-dock-focus
      // WHICH Project's plan this is, machine-readably. The header renders the
      // Project NAME, which is enough for a human and useless to anything that
      // has to be sure — and the panel follows the SELECTED tile, which the
      // fleet-wide ⌘J queue can move to another Project at any time. An
      // evaluator that read the panel bare therefore read whatever Project
      // happened to be in front and could not tell; that is how three checks
      // reported the empty state as regressed when the empty state was
      // healthy and the panel was simply scoped elsewhere (BUG-040).
      data-roadmap-project={projectDir ?? undefined}
      data-roadmap-mode={drillId ? 'item' : 'queue'}
      aria-label="Project roadmap"
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="flex min-h-0 flex-1 flex-col outline-none motion-reduce:[&_*]:!transition-none"
    >
      {/* header: whose roadmap this is, from which file */}
      <div
        className="relative flex shrink-0 flex-col gap-1 overflow-hidden border-b px-3 py-2"
        style={{ borderColor: HUD.strokeFaint }}
      >
        {sweep > 0 && (
          <span
            key={sweep}
            aria-hidden
            className="pointer-events-none absolute inset-y-0 w-1/3 motion-reduce:hidden"
            style={{
              background: `linear-gradient(90deg, transparent, ${withAlpha(HUD.cyan, 0.16)}, transparent)`,
              animation:
                'roadmap-sweep 700ms cubic-bezier(0.16,1,0.3,1) forwards',
            }}
          />
        )}
        <div className="flex items-center gap-1.5">
          <span
            aria-hidden
            className="inline-block h-3.5 w-[3px] shrink-0 rounded-full"
            style={{ background: color, boxShadow: `0 0 4px ${color}88` }}
          />
          <span
            className="min-w-0 truncate font-display text-sm font-semibold"
            style={{ color: HUD.text }}
          >
            {projectName ?? 'No project'}
          </span>
        </div>
        {view.status === 'ok' && view.file && (
          <div
            className="flex items-center gap-2 font-mono text-chrome-micro"
            style={{ color: HUD.textDim }}
          >
            <button
              type="button"
              tabIndex={-1}
              onClick={() => openPath(view.file)}
              className="min-w-0 truncate rounded border px-1 py-px outline-none hover:bg-hud-fill-hi"
              style={{ color: HUD.textMono, borderColor: HUD.strokeSoft }}
              title={`open ${view.file}`}
            >
              {view.file}
            </button>
            {view.mtimeMs !== null && (
              <span className="shrink-0">{formatUpdated(view.mtimeMs)}</span>
            )}
          </div>
        )}
        {/* S16: the delivery queue in one line; absent when it is not readable */}
        {view.status === 'ok' && view.landings && (
          <div
            data-roadmap-landings
            className="flex items-center gap-1.5 font-mono text-chrome-micro"
            style={{ color: HUD.textDim }}
            title={
              view.landings.unmatched > 0
                ? `${view.landings.unmatched} in flight without a roadmap item`
                : undefined
            }
          >
            <span
              aria-hidden
              className="inline-block h-1.5 w-1.5 shrink-0 rounded-full"
              style={{
                background:
                  view.landings.inQueue + view.landings.checking > 0
                    ? HUD.cyan2
                    : HUD.idle,
              }}
            />
            <span className="min-w-0 truncate">
              {landingsHeaderLine(view.landings, now)}
            </span>
          </div>
        )}
        {view.status === 'ok' && view.trust && (
          <div className="flex items-center gap-1.5">
            <span
              data-roadmap-readiness
              data-roadmap-conformance={view.trust.conformance}
              data-roadmap-convention={view.trust.convention}
              className="rounded border px-1.5 py-0.5 font-ui text-chrome-meta"
              style={{
                color:
                  view.trust.conformance === 'declared' ? HUD.green : HUD.amber,
                borderColor:
                  view.trust.conformance === 'declared'
                    ? withAlpha(HUD.green, 0.4)
                    : withAlpha(HUD.amber, 0.45),
              }}
              title={
                view.trust.conformance === 'declared'
                  ? `${view.trust.convention === 'exawatt-v2' ? 'Roadmap convention v2' : 'Roadmap convention v1'} · state and sequence controls ready`
                  : [
                      'Roadmap detected but not declared conformant; Exawatt will not write it.',
                      ...view.trust.diagnostics.slice(0, 3),
                    ].join('\n')
              }
            >
              {view.trust.conformance === 'declared'
                ? view.trust.convention === 'exawatt-v2'
                  ? 'Ready · v2'
                  : 'Ready · v1'
                : 'View only · adaptation needed'}
            </span>
            {view.trust.conformance !== 'declared' && (
              <button
                type="button"
                data-roadmap-remediation
                onClick={() => void onStartRemediation()}
                className="rounded px-1.5 py-0.5 font-ui text-chrome-meta outline-none hover:bg-hud-fill-hi focus-visible:ring-1 focus-visible:ring-hud-cyan"
                style={{ color: HUD.cyan }}
              >
                Adapt with agent
              </button>
            )}
          </div>
        )}
        <RoadmapSequenceBar view={view} color={color} />
      </div>

      {writeState.phase !== 'idle' && (
        <div
          data-roadmap-write-state={writeState.phase}
          className="flex min-h-9 shrink-0 items-center gap-2 border-b px-3 py-1.5 font-ui text-chrome-label"
          style={{
            borderColor: HUD.strokeFaint,
            color:
              writeState.phase === 'failed' || writeState.phase === 'permission'
                ? HUD.amber
                : HUD.text,
            background: HUD.fill,
          }}
        >
          <span className="min-w-0 flex-1">
            {writeState.phase === 'pending'
              ? 'Applying roadmap change…'
              : writeState.message}
          </span>
          {writeState.phase === 'permission' && (
            <>
              <Button
                size="sm"
                onClick={() => void mutate(writeState.action, true)}
              >
                Apply once
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setWriteState({ phase: 'idle' })}
              >
                Cancel
              </Button>
            </>
          )}
          {writeState.phase === 'applied' && writeState.undoToken && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void mutate(writeState.undoToken)}
            >
              Undo
            </Button>
          )}
          {writeState.phase === 'failed' && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setWriteState({ phase: 'idle' })}
            >
              Dismiss
            </Button>
          )}
        </div>
      )}

      {/* body */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {!projectDir ? (
          <p
            className="px-3 py-4 text-xs leading-5"
            style={{ color: HUD.textDim }}
          >
            Open a project to see its roadmap.
          </p>
        ) : view.status === 'loading' ? (
          <div className="flex flex-col gap-2 p-3" aria-label="Loading roadmap">
            {[0, 1, 2].map(i => (
              <div
                key={i}
                className="h-8 animate-pulse rounded"
                style={{ background: HUD.fill }}
              />
            ))}
          </div>
        ) : view.status === 'none' ? (
          <RoadmapNoRoadmap checkedPaths={view.checkedPaths} />
        ) : view.status === 'error' ? (
          <RoadmapReadError error={view.error ?? 'unknown error'} />
        ) : drilled ? (
          <div data-roadmap-detail={drilled.id}>
            <div className="flex items-center gap-1.5 px-3 py-2">
              <button
                type="button"
                tabIndex={-1}
                onClick={() => setDrillId(null)}
                data-roadmap-back
                aria-label="Back to queue"
                className="rounded px-1 font-mono text-xs outline-none hover:bg-hud-fill-hi"
                style={{ color: HUD.textDim }}
              >
                ←
              </button>
              <span
                className="min-w-0 truncate font-ui text-chrome-meta"
                style={{ color: HUD.textDim }}
              >
                Roadmap · {drilled.declaredId ?? drilled.title}
              </span>
            </div>
            <RoadmapItemDetail
              key={itemViewKey(drilled)}
              item={drilled}
              color={color}
              selectedMilestone={drilled.milestones.length > 0 ? msel : null}
              onOpenPath={openPath}
              onSelectSession={onSelectSession}
              unmappedSessions={view.unmappedSessions}
              manipulable={view.trust?.conformance === 'declared'}
              writeBusy={
                writeState.phase === 'pending' ||
                writeState.phase === 'permission'
              }
              onStartAgent={onStartAgent}
              onAttachSession={onAttachSession}
              onMutate={action => void mutate(action)}
            />
          </div>
        ) : view.queueEmpty ? (
          <div className="relative">
            <span
              aria-hidden
              className="absolute bottom-0 left-[11px] top-0 w-0.5"
              style={{ background: withAlpha(color, 0.3) }}
            />
            <RoadmapEmptyQueue
              shippedCount={view.shipped.length}
              onOpenFile={view.file ? () => openPath(view.file) : null}
            />
          </div>
        ) : (
          <div className="relative py-1.5">
            {/* the feed line itself */}
            <span
              aria-hidden
              className="absolute bottom-2 left-[11px] top-2 w-0.5"
              style={{ background: withAlpha(color, 0.3) }}
            />
            {rows.map((row, i) => (
              <div
                key={rowKey(row)}
                ref={el => {
                  if (el) rowRefs.current.set(rowKey(row), el);
                  else rowRefs.current.delete(rowKey(row));
                }}
                style={stagger(i)}
              >
                {row.kind === 'unmapped' ? (
                  <div className="pl-6 pr-2">
                    {(i === 0 || rows[i - 1].kind !== 'unmapped') && (
                      <p
                        className="pb-1 pt-1.5 font-ui text-chrome-meta font-medium"
                        style={{ color: HUD.amber }}
                      >
                        {view.unmappedSessions.length === 1
                          ? '1 session not linked to an item'
                          : `${view.unmappedSessions.length} sessions not linked to an item`}
                      </p>
                    )}
                    <div className="pb-1" onMouseEnter={() => setSel(i)}>
                      <button
                        type="button"
                        tabIndex={-1}
                        data-roadmap-unmapped={row.session.sessionId}
                        data-selected={i === sel || undefined}
                        title="no roadmap item matched this session"
                        onClick={() =>
                          row.session.tabId &&
                          onSelectSession(row.session.tabId)
                        }
                        className="flex min-w-0 max-w-full items-center gap-1.5 rounded border border-dashed px-1.5 py-0.5 font-mono text-chrome-micro outline-none hover:bg-hud-fill-hi"
                        style={{
                          borderColor: withAlpha(
                            HUD.amber,
                            i === sel ? 0.9 : 0.45
                          ),
                          color: HUD.text,
                          background:
                            i === sel
                              ? withAlpha(HUD.amber, 0.1)
                              : 'transparent',
                        }}
                      >
                        <span
                          aria-hidden
                          className="inline-block h-1.5 w-1.5 shrink-0 rotate-45"
                          style={{ background: HUD.amber }}
                        />
                        <span className="min-w-0 truncate">
                          {row.session.title}
                        </span>
                      </button>
                    </div>
                  </div>
                ) : row.kind === 'chip' ? (
                  <div
                    className="flex pb-1 pl-10 pr-3"
                    onMouseEnter={() => setSel(i)}
                  >
                    <RoadmapSessionChipButton
                      chip={row.chip}
                      color={color}
                      selected={i === sel}
                      onJump={() =>
                        row.chip.tabId && onSelectSession(row.chip.tabId)
                      }
                    />
                  </div>
                ) : row.kind === 'group' ? (
                  <button
                    type="button"
                    tabIndex={-1}
                    data-roadmap-group={row.group}
                    aria-expanded={
                      row.group === 'shipped' ? shippedOpen : parkedOpen
                    }
                    data-selected={i === sel || undefined}
                    onClick={() => activateRow(row)}
                    onMouseEnter={() => setSel(i)}
                    className="flex w-full cursor-default items-center gap-2 py-1 pl-6 pr-2 text-left font-ui text-chrome-meta outline-none"
                    style={{
                      color: row.group === 'shipped' ? HUD.green : HUD.textDim,
                      background: i === sel ? HUD.fillHi : 'transparent',
                      minHeight: 26,
                    }}
                  >
                    <span aria-hidden className="font-mono text-chrome-nano">
                      {(row.group === 'shipped' ? shippedOpen : parkedOpen)
                        ? '▾'
                        : '▸'}
                    </span>
                    {row.label}
                  </button>
                ) : (
                  <>
                    {row.heading && (
                      <p
                        className="pb-1 pl-6 pr-2 pt-2.5 font-ui text-chrome-meta font-medium"
                        style={{ color: HUD.textDim }}
                      >
                        {row.heading}
                      </p>
                    )}
                    <RoadmapItemCard
                      item={row.item}
                      variant={row.variant}
                      selected={i === sel}
                      now={now}
                      onDrill={() => setDrillId(itemViewKey(row.item))}
                      onHover={() => setSel(i)}
                    />
                  </>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* trust strip + panel keys: file provenance and manipulation posture */}
      <div
        className="flex shrink-0 flex-col gap-0.5 border-t px-3 py-1.5 font-mono text-chrome-micro"
        style={{ borderColor: HUD.strokeFaint, color: HUD.textDim }}
      >
        {view.status === 'ok' && view.trust && (
          <span
            data-roadmap-item-count={view.trust.itemCount}
            className="font-ui text-chrome-meta"
            style={{
              color:
                view.trust.warningCount > 0 || view.trust.unparsedLineCount > 0
                  ? HUD.amber
                  : HUD.textDim,
            }}
          >
            {trustLine(view)}
          </span>
        )}
        {untriagedCount !== null &&
          untriagedCount !== undefined &&
          untriagedCount > 0 && (
            <span
              data-untriaged-feedback
              className="font-ui text-chrome-meta"
              style={{ color: HUD.amber }}
              title="Filed feedback not yet folded into the roadmap. Ask an agent to drain the inbox."
            >
              {untriagedCount === 1
                ? '1 filed thought awaiting triage'
                : `${untriagedCount} filed thoughts awaiting triage`}
            </span>
          )}
        {view.file && (
          <span
            data-roadmap-file={view.file}
            className="font-mono text-chrome-meta"
            title={view.file}
          >
            {view.file.split('/').pop()}
          </span>
        )}
        <span>move ↑↓ · open ⏎ · start agent a · to Team esc</span>
      </div>
    </div>
  );
}
