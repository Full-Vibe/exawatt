/**
 * Live consumption store (ENG-008 E5) — the ONE renderer-side consumer of the
 * `window.electron.consumption` bridge.
 *
 * Every live consumer — `useTenantConsumption` (the meter + `/usage`), the
 * Team-tile burn readouts, the Fleet burn lens — reads through this module,
 * so the whole renderer holds exactly one IPC subscription, one snapshot
 * cache, and one built view per revision. A second subscriber is how the
 * title bar and the page start disagreeing; this store makes that
 * structurally impossible, extending the tenant-seam invariant to Live.
 *
 * Update discipline (contract: `consumption/live-snapshot.ts`):
 * - `consumption:updated` is notification-only; the store pulls a bounded
 *   snapshot (`sinceMs` = the view window) when the revision advances.
 * - Identity meta (Session titles, worktree-aware project roots) joins from
 *   the fleet's own records — live PTYs, the closed-session ledger, and the
 *   workspace layout — over main's durable↔provider identity index. The
 *   store never re-derives identity from log contents.
 * - A 60s re-pin rebuilds the view from cached data with a fresh `nowMs`
 *   so resets and pace stay current between scans; a 5-minute polite
 *   `rescan()` keeps the data itself fresh (debounced and cheap in main by
 *   contract — watermarked incremental passes).
 *
 * A failed read is not an empty one (BUG-362). A pull needs four reads: the
 * snapshot and the three fleet records identity joins from. When any of them
 * fails or goes unanswered the pull fails as a pull: the last view read stays
 * on screen marked `stale`, and the store tries again with backoff. It never
 * builds a `ready` view from a list it could not read, which is what used to
 * strip every Session's name and Project off the page.
 *
 * SSR/web-safe: without the bridge the store is permanently `unavailable`
 * and the tenant seam falls back to the demo corpus (explicitly bannered).
 *
 * THREE states, not two (BUG-016). `unavailable` is the honest answer only
 * where no local filesystem exists. On the desktop the bridge is always
 * present, so a command engine that died at boot used to sit in `pending`
 * forever and every surface rendered a complete, zeroed local read — a
 * stronger and less honest claim than the demo corpus. `paused` names that
 * state: the bridge is here, nothing was read, and nothing will be until the
 * engine starts.
 */
import { isDefaultHarnessTitle } from '@/components/workspace/harnesses';
import { sessionDisplayCopy } from '@/components/workspace/session-display-copy';
import {
  consumptionSourceForHarness,
  isPtyHarness,
  emptyLiveConsumptionSnapshot,
  type ConsumptionUpdatedEvent,
  type LiveConsumptionSnapshot,
} from '@exawatt/core';
import { extractLocalWorkspaceProjects } from '@/lib/fleet/local-workspace-sessions';
import { readBridge, type BridgeOutcome } from '@/lib/bridge';
import type { DemoConsumption } from './demo-source';
import {
  LIVE_WINDOW_DAYS,
  buildLiveConsumption,
  liveScanView,
  type LiveProjectRecord,
  type LiveScanView,
  type LiveSessionIdentity,
} from './live-source';
import type {
  PlanAccountSourceId,
  PlanResetOutcome,
  PtyHarness,
} from '@exawatt/core';
import type {
  ClosedSessionEntry,
  PtySessionInfo,
} from '@exawatt/core/desktop-bridge';

const DAY_MS = 24 * 3_600_000;
const REPIN_MS = 60_000;
const RESCAN_MS = 5 * 60_000;
const REFETCH_DEBOUNCE_MS = 250;
/** A failed pull tries again after this long, doubling up to the cap. */
const RETRY_FIRST_MS = 5_000;
const RETRY_CAP_MS = 60_000;

export type LiveConsumptionStatus =
  /** No desktop bridge at all — the hosted web app. */
  | 'unavailable'
  /** The bridge is here and the first pull is in flight. */
  | 'pending'
  /** The bridge is here and its engine is not running; nothing was read. */
  | 'paused'
  /** First read failed without evidence that the engine stopped. */
  | 'retrying'
  /** A snapshot has been applied. */
  | 'ready';

export interface LiveSessionBurn {
  rawTokens: number;
  normalizedTokens: number;
}

export interface LiveConsumptionState {
  status: LiveConsumptionStatus;
  /**
   * The built live view. Present from the first tick whenever the bridge
   * exists — an honest EMPTY view while the first pull is in flight (the
   * meter renders unknown, the page renders absent states), never the demo
   * corpus flashing real-looking numbers.
   */
  view: DemoConsumption | null;
  scan: LiveScanView | null;
  /** Per provider-session burn for the entity carriers (tiles, lens). */
  burnByProviderId: ReadonlyMap<string, LiveSessionBurn>;
  /**
   * The snapshot revision this state was built from (-1 when none). Emits
   * also happen on 60s now-re-pins; consumers doing real work per DATA
   * change (the fleet re-list) gate on this instead of on every emit.
   */
  revision: number;
  /**
   * The newest pull failed or went unanswered, so `view` is the last one
   * that was read, not the present. False while nothing was ever read: that
   * is `pending`, `retrying` or `paused`, which already say so.
   */
  stale: boolean;
}

const UNAVAILABLE: LiveConsumptionState = Object.freeze({
  status: 'unavailable' as const,
  view: null,
  scan: null,
  burnByProviderId: new Map<string, LiveSessionBurn>(),
  revision: -1,
  stale: false,
});

function bridge() {
  if (typeof window === 'undefined') return undefined;
  return window.electron?.consumption;
}

function engineBridge() {
  if (typeof window === 'undefined') return undefined;
  return window.electron?.commandEngine;
}

/* ------------------------------------------------------------------ */
/* identity assembly — fleet records over main's identity index        */
/* ------------------------------------------------------------------ */

/**
 * Everything `sessionDisplayCopy` needs, carried from whichever fleet record
 * knows this Session. The raw `title` is NOT display copy: for an unrenamed
 * Session it is the harness's own default ("Claude Code"), which is why the
 * grid rendered fourteen identically-named rows while the Team altitude —
 * the one surface that called the resolver — showed real names.
 */
interface DurableMeta {
  title: string;
  titleKind: 'default' | 'operator';
  harness: PtyHarness | null;
  lifecycle: string;
  summary: string | null;
  projectDir: string | null;
}

const asHarness = (value: unknown): PtyHarness | null =>
  isPtyHarness(value) ? value : null;

/** A record that predates explicit title ownership states it by shape. */
function titleKindOf(
  declared: unknown,
  harness: PtyHarness | null,
  title: string
): 'default' | 'operator' {
  if (declared === 'default' || declared === 'operator') return declared;
  return harness && isDefaultHarnessTitle(harness, title)
    ? 'default'
    : 'operator';
}

function layoutMeta(layout: unknown): Map<string, DurableMeta> {
  const out = new Map<string, DurableMeta>();
  if (!layout || typeof layout !== 'object') return out;
  const root = layout as { projects?: unknown; initiatives?: unknown };
  const groups = Array.isArray(root.projects)
    ? root.projects
    : root.initiatives;
  if (!Array.isArray(groups)) return out;
  for (const candidate of groups) {
    if (!candidate || typeof candidate !== 'object') continue;
    const group = candidate as { dir?: unknown; tabs?: unknown };
    const dir = typeof group.dir === 'string' ? group.dir : null;
    if (!Array.isArray(group.tabs)) continue;
    for (const row of group.tabs) {
      if (!row || typeof row !== 'object') continue;
      const tab = row as {
        durableSessionId?: unknown;
        id?: unknown;
        title?: unknown;
        titleKind?: unknown;
        harness?: unknown;
        lifecycle?: unknown;
        contextSummary?: unknown;
      };
      const durableId =
        typeof tab.durableSessionId === 'string'
          ? tab.durableSessionId
          : typeof tab.id === 'string'
            ? tab.id
            : null;
      if (!durableId) continue;
      const harness = asHarness(tab.harness);
      const title =
        typeof tab.title === 'string' && tab.title.trim()
          ? tab.title
          : 'Session';
      out.set(durableId, {
        title,
        titleKind: titleKindOf(tab.titleKind, harness, title),
        harness,
        lifecycle:
          typeof tab.lifecycle === 'string' ? tab.lifecycle : 'stopped',
        summary:
          typeof tab.contextSummary === 'string' && tab.contextSummary.trim()
            ? tab.contextSummary
            : null,
        projectDir: dir,
      });
    }
  }
  return out;
}

function assembleIdentities(
  snapshot: LiveConsumptionSnapshot,
  ptys: PtySessionInfo[],
  closed: ClosedSessionEntry[],
  layout: unknown
): LiveSessionIdentity[] {
  const meta = new Map<string, DurableMeta>();
  // Oldest truth first so fresher records override: ledger → layout → live.
  for (const entry of closed) {
    const harness = asHarness(entry.harness);
    meta.set(entry.durableSessionId, {
      title: entry.title,
      titleKind: titleKindOf(entry.titleKind, harness, entry.title),
      harness,
      lifecycle: 'stopped-clean',
      // The ledger's `goal` IS the durable context label the workspace
      // restores as this Session's summary.
      summary: entry.goal,
      projectDir: entry.projectDir || null,
    });
  }
  for (const [id, m] of layoutMeta(layout)) meta.set(id, m);
  for (const p of ptys) {
    meta.set(p.durableSessionId, {
      title: p.title,
      // A live PTY carries no title ownership on the wire; its shape states it.
      titleKind: titleKindOf(undefined, p.harness, p.title),
      harness: p.harness,
      lifecycle: p.exited ? 'stopped' : 'running',
      summary: p.contextSummary ?? null,
      projectDir: p.projectDir || null,
    });
  }

  const identities = new Map<string, LiveSessionIdentity>();
  for (const link of snapshot.sessionIdentities) {
    const m = meta.get(link.durableSessionId);
    // An index row whose durable Session no longer exists anywhere in the
    // fleet record has no honest title to show — the provider session then
    // renders as the outside-fleet-record row it truthfully is.
    if (!m) continue;
    identities.set(`${link.source}:${link.providerSessionId}`, {
      providerSessionId: link.providerSessionId,
      source: link.source,
      // THE one display-identity projection, shared with the tab strip and
      // the Team tiles — a Session is named identically on every surface.
      title: displayTitle(m),
      projectDir: m.projectDir ?? (link.cwd || null),
      // Owed to the contract (recorded in the project doc): live
      // intervention counts — UserPromptSubmit via the ENG-023 channel for
      // Claude Code, user turns in Codex rollouts. Until the snapshot
      // carries them: null — unrecorded, never zero.
      interventions: null,
    });
  }
  // A live PTY can capture its provider identity moments before main's
  // persisted index catches up — union it in so a running Session is never
  // nameless on its own machine.
  for (const p of ptys) {
    const source = consumptionSourceForHarness(p.harness);
    if (!source || !p.harnessSessionId) continue;
    const key = `${source}:${p.harnessSessionId}`;
    if (identities.has(key)) continue;
    identities.set(key, {
      providerSessionId: p.harnessSessionId,
      source,
      title: displayTitle({
        title: p.title,
        titleKind: titleKindOf(undefined, p.harness, p.title),
        harness: p.harness,
        lifecycle: p.exited ? 'stopped' : 'running',
        summary: p.contextSummary ?? null,
        projectDir: p.projectDir || null,
      }),
      projectDir: p.projectDir || null,
      interventions: null,
    });
  }
  return [...identities.values()];
}

/** The visible identity every Session surface must render (ENG-016 D18). */
function displayTitle(m: DurableMeta): string {
  // Unknown sources still have a durable identity. Preserve their authored
  // copy without attributing them to another source or indexing its metadata.
  if (!m.harness) {
    return (m.titleKind === 'operator' ? m.title : m.summary) || m.title;
  }
  return sessionDisplayCopy({
    harness: m.harness,
    title: m.title,
    titleKind: m.titleKind,
    lifecycle: m.lifecycle,
    summary: m.summary,
  }).primary;
}

function sessionBurn(view: DemoConsumption): Map<string, LiveSessionBurn> {
  const out = new Map<string, LiveSessionBurn>();
  for (const [providerSessionId, rollup] of view.sessionsById) {
    out.set(providerSessionId, {
      rawTokens:
        rollup.totals.inputTokens +
        rollup.totals.cacheReadTokens +
        rollup.totals.cacheWriteTokens +
        rollup.totals.outputTokens,
      normalizedTokens: rollup.weightedTokens,
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* the store                                                           */
/* ------------------------------------------------------------------ */

interface CachedInputs {
  snapshot: LiveConsumptionSnapshot;
  identities: LiveSessionIdentity[];
  projects: LiveProjectRecord[];
}

let state: LiveConsumptionState | null = null;
let cached: CachedInputs | null = null;
let listeners = new Set<() => void>();
let started = false;
let lastRevision = -1;
let refetchTimer: ReturnType<typeof setTimeout> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelayMs = RETRY_FIRST_MS;
let repinTimer: ReturnType<typeof setInterval> | null = null;
let rescanTimer: ReturnType<typeof setInterval> | null = null;
let disposers: Array<() => void> = [];

function emit(): void {
  for (const l of [...listeners]) l();
}

function setState(next: LiveConsumptionState): void {
  state = next;
  emit();
}

function buildState(
  inputs: CachedInputs,
  status: LiveConsumptionStatus
): LiveConsumptionState {
  const view = buildLiveConsumption({
    nowMs: Date.now(),
    samples: inputs.snapshot.samples,
    planWindows: inputs.snapshot.planWindows,
    windowRates: inputs.snapshot.windowRates,
    identities: inputs.identities,
    projects: inputs.projects,
    // ENG-038 account state — the plan-credit spend and, load-bearing, the
    // read's own health. Dropping it here is what made a failed vendor read
    // present as "this source keeps no plan record".
    ...(inputs.snapshot.providerPlanAccounts
      ? { providerPlanAccounts: inputs.snapshot.providerPlanAccounts }
      : {}),
  });
  return {
    status,
    view,
    scan: liveScanView(inputs.snapshot.scanState),
    burnByProviderId: sessionBurn(view),
    revision: inputs.snapshot.scanState.revision,
    stale: false,
  };
}

let pulling = false;
let pullAgain = false;
let engineStopped = false;

/** A namespace this build does not carry reads as the empty record it is;
 *  a namespace that is here and does not answer is a failed read. */
const answered = <T>(value: T): Promise<BridgeOutcome<T>> =>
  Promise.resolve({ status: 'answered', value });

/** The four reads one pull is made of, or null when any of them failed. */
async function pullInputs(
  api: NonNullable<ReturnType<typeof bridge>>
): Promise<{
  snapshot: LiveConsumptionSnapshot;
  ptys: PtySessionInfo[];
  closed: ClosedSessionEntry[];
  layout: unknown;
} | null> {
  const pty = window.electron?.pty;
  const workspace = window.electron?.workspace;
  const [snapshot, ptys, closed, layout] = await Promise.all([
    readBridge('usage.snapshot', () =>
      api.snapshot({ sinceMs: Date.now() - LIVE_WINDOW_DAYS * DAY_MS })
    ),
    pty
      ? readBridge('usage.sessions', () => pty.list())
      : answered<PtySessionInfo[]>([]),
    pty
      ? readBridge('usage.closedSessions', () => pty.closedSessions())
      : answered<ClosedSessionEntry[]>([]),
    workspace
      ? readBridge('usage.layout', () => workspace.load())
      : answered<unknown>(null),
  ]);
  if (
    snapshot.status !== 'answered' ||
    ptys.status !== 'answered' ||
    closed.status !== 'answered' ||
    layout.status !== 'answered'
  ) {
    return null;
  }
  return {
    snapshot: snapshot.value,
    ptys: ptys.value,
    closed: closed.value,
    layout: layout.value,
  };
}

/** Freeze the last reading, including its clock. A cold failure is not
 * evidence that the command engine stopped. Both recover without a push. */
function pullFailed(): void {
  if (state?.status === 'ready') {
    if (!state.stale) setState({ ...state, stale: true });
  } else if (!engineStopped && state?.status !== 'retrying') {
    setState(emptyState('retrying'));
  }
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void refetch();
  }, retryDelayMs);
  retryDelayMs = Math.min(retryDelayMs * 2, RETRY_CAP_MS);
}

/**
 * Single-flight, monotonic pulls. Two guards close a real race observed on
 * the first scan: the boot pull can resolve AFTER an updated-triggered pull
 * (the scanner streams progressive revisions), and applying it late would
 * overwrite real samples with the earlier, emptier snapshot.
 * - only one pull runs at a time; a request during flight queues one rerun;
 * - a resolved snapshot older than the applied one is dropped, never applied.
 *
 * `pulling` always clears: every read ends at its bridge deadline at the
 * latest, and `readBridge` never rejects.
 */
async function refetch(): Promise<void> {
  const api = bridge();
  if (!api) return;
  if (pulling) {
    pullAgain = true;
    return;
  }
  pulling = true;
  try {
    do {
      pullAgain = false;
      const pulled = await pullInputs(api);
      if (!pulled) {
        pullFailed();
        continue;
      }
      const { snapshot, ptys, closed, layout } = pulled;
      if (
        cached &&
        snapshot.scanState.revision < cached.snapshot.scanState.revision
      ) {
        if (state?.stale) pullFailed();
        continue; // an older pull: keep the newer applied state
      }
      const identities = assembleIdentities(snapshot, ptys, closed, layout);
      const projects: LiveProjectRecord[] = extractLocalWorkspaceProjects(
        layout
      ).map(p => ({
        dir: p.id,
        name: p.label,
        ...(p.color ? { color: p.color } : {}),
      }));
      const next = { snapshot, identities, projects };
      const applied = buildState(next, 'ready');
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      retryDelayMs = RETRY_FIRST_MS;
      lastRevision = Math.max(lastRevision, snapshot.scanState.revision);
      cached = next;
      setState(applied);
    } while (pullAgain);
  } catch {
    // Building the view threw. Nothing new was applied.
    pullFailed();
  } finally {
    pulling = false;
  }
}

function scheduleRefetch(): void {
  if (refetchTimer) clearTimeout(refetchTimer);
  refetchTimer = setTimeout(() => {
    refetchTimer = null;
    void refetch();
  }, REFETCH_DEBOUNCE_MS);
}

/**
 * The engine is not running and nothing was read. Real data already applied
 * keeps its own state: the page's footer carries the read's own age, which is
 * the honest thing to say about numbers that were genuinely read once.
 */
function noteEngineStopped(): void {
  if (engineStopped) return;
  engineStopped = true;
  if (!cached) setState(stopped());
}

function start(): void {
  if (started) return;
  const api = bridge();
  if (!api) return;
  started = true;

  // Only main can confirm the engine is paused.
  const engine = engineBridge();
  if (engine) {
    void readBridge('usage.enginePhase', () => engine.phase()).then(phase => {
      if (phase.status === 'answered' && phase.value === 'paused') {
        noteEngineStopped();
      }
    });
    disposers.push(
      engine.onChanged(phase => {
        if (phase === 'paused') noteEngineStopped();
      })
    );
  }

  disposers.push(
    api.onUpdated((event: ConsumptionUpdatedEvent) => {
      if (event.revision <= lastRevision) return;
      scheduleRefetch();
    })
  );
  const offWorkspace = window.electron?.workspace?.onChanged?.(() =>
    scheduleRefetch()
  );
  if (offWorkspace) disposers.push(offWorkspace);

  // Fresh "now" between scans: resets tick down and pace stays current.
  repinTimer = setInterval(() => {
    if (!cached || state?.stale || document.visibilityState !== 'visible')
      return;
    setState(buildState(cached, 'ready'));
  }, REPIN_MS);
  // Polite freshness: an incremental watermarked pass is cheap by contract
  // and main debounces; a hidden window does not scan.
  rescanTimer = setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    void readBridge('usage.rescan', () => api.rescan());
  }, RESCAN_MS);

  void refetch();
}

/** For tests only: tear the singleton down so a fresh bridge can be faked. */
export function resetLiveConsumptionForTests(): void {
  for (const off of disposers) off();
  disposers = [];
  if (refetchTimer) clearTimeout(refetchTimer);
  refetchTimer = null;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  retryDelayMs = RETRY_FIRST_MS;
  if (repinTimer) clearInterval(repinTimer);
  repinTimer = null;
  if (rescanTimer) clearInterval(rescanTimer);
  rescanTimer = null;
  listeners = new Set();
  state = null;
  cached = null;
  started = false;
  lastRevision = -1;
  pendingState = null;
  stoppedState = null;
  pulling = false;
  pullAgain = false;
  engineStopped = false;
}

let pendingState: LiveConsumptionState | null = null;
let stoppedState: LiveConsumptionState | null = null;

function emptyState(status: LiveConsumptionStatus): LiveConsumptionState {
  return buildState(
    {
      snapshot: emptyLiveConsumptionSnapshot(Date.now()),
      identities: [],
      projects: [],
    },
    status
  );
}

/** The pre-first-pull state: an honest empty live view, built once. */
function pending(): LiveConsumptionState {
  pendingState ??= emptyState('pending');
  return pendingState;
}

/** The same empty view, named for the reason it will stay empty. */
function stopped(): LiveConsumptionState {
  stoppedState ??= emptyState('paused');
  return stoppedState;
}

/**
 * Spend one banked reset for an account (ENG-008 E17), only ever from the
 * confirm on its card. Main reads the account again before it answers, and
 * the revision bump it causes pulls the restored figures into this store.
 *
 * The bridge's own promise, for the caller to run through the bridge owner:
 * a refusal and a request main never answered are different facts.
 */
export function spendAccountReset(
  source: PlanAccountSourceId
): Promise<PlanResetOutcome> {
  const api = bridge();
  if (!api?.useReset) return Promise.resolve('failed');
  return api.useReset(source);
}

export function subscribeLiveConsumption(listener: () => void): () => void {
  start();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getLiveConsumption(): LiveConsumptionState {
  if (!bridge()) return UNAVAILABLE;
  if (state) return state;
  return engineStopped ? stopped() : pending();
}

/** SSR snapshot: the bridge never exists on the server. */
export function getServerLiveConsumption(): LiveConsumptionState {
  return UNAVAILABLE;
}
