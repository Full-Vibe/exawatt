import { EventEmitter } from 'events';
import {
  sessionHasBackgroundWork,
  attentionRecords,
  attentionNeedsOperator,
  attentionRecordKey,
  attentionVisibleRise,
  projectSessionAttention,
  markAttentionUnread,
  type SessionBackgroundTask,
  type TurnInitiator,
} from '@exawatt/core';
import { awakeClock } from './awake-clock';
import type { PtyDataOrigin, PtySessionManager } from './session-manager';
import type {
  PtyAttention,
  PtyAttentionKind,
  PtyAttentionRecord,
} from '@exawatt/core/desktop-bridge';

/**
 * Attention monitor (ENG-015 S1): detects "this session needs the operator"
 * from the raw PTY stream, so no stalled or asking agent goes unnoticed.
 *
 * Two signal classes:
 *   bell      — explicit: a REAL BEL (0x07) or a terminal notification
 *               sequence (OSC 9, OSC 777). BELs that merely terminate OSC
 *               sequences (window-title updates end in BEL) do NOT count, and
 *               neither does a bell from a Session whose harness reports live
 *               delegated children and no gate — that one is the harness
 *               nudging its own idle prompt while the team works
 *               (`teamWorkingWithoutGate`).
 *   turn-end  — inferred, harness sessions only: a work burst (≥ minBurst
 *               raw bytes) followed by output quiescence (≥ quietMs) is a
 *               turn boundary — the agent stopped and is likely waiting.
 *               Shells are exempt (quiet is their normal state).
 *
 * "Looked at" means the session's tab is active AND the app window has OS
 * focus — an active tab behind another app still flags (that's the single-
 * tab case this system exists for). Inspection marks attention read; only source evidence resolves requests.
 * Input while looking acknowledges inspection without proving resolution. Once a turn crosses a
 * finished boundary, passive provider output cannot silently reopen it; a
 * guaranteed-human engagement begins the next turn. That guarantee holds
 * unconditionally only for a source with its own reported-turn channel
 * (today: Claude) — for a source with none (Codex, OpenCode), byte
 * quiescence is the only evidence that exists, so real subsequent output can
 * still reopen a settle it produced (2026-08-04, decision `0018` amendment).
 * A spawn grace period keeps auto-revived tabs from all lighting up at app
 * start.
 *
 * The turn record (BUG-332, amended 2026-11-05). A turn opens in one place,
 * `openTurn`, at a real boundary: the source reporting a turn start, work
 * given (the operator's keystroke, a bus door's Enter) into a Session with no
 * turn open, or output resuming after the turn closed. Output pausing and
 * resuming inside a turn opens nothing. A turn closes at the source's
 * reported end or at the quiescence decision. Each turn carries who started
 * it: the operator, or an Agent whose bus message it runs (`expectTurn`). A
 * message delivered into a running turn either joins that turn (Claude's
 * socket, read between tool calls) or opens the NEXT one (a CLI queue, a
 * harness that queues pasted input); its expectation is withdrawn if the
 * delivery failed and is taken only by a turn opening after it is armed. A
 * turn nobody claimed is the operator's.
 *
 * A turn another Agent started is quiet however it ends: its result arrives
 * read, and the harness's own bell (BEL, OSC 9, OSC 777) in or after it
 * raises nothing (operator ruling, decision `0046`, 2026-11-05). A request
 * only the operator can answer (a reported permission or question) still
 * raises, whoever started the turn. A peer's turn never clears or replaces
 * what the operator is owed: his result and his bell stay as he left them.
 * A new operator turn's result supersedes the previous result record
 * whatever its read bit; a second raise inside the same turn is the same
 * result.
 *
 * Alerts are derived, never decided by a producer. Every source change to a
 * Session's records goes through `commit`, which emits `alert` exactly when
 * the visible projection rose (`attentionVisibleRise`: a gate appeared, or
 * something became unread). Operator edits (reading, Mark unread) and
 * restoration change records without alerting. So a sound always accompanies
 * a visible change, and every visible rise from source evidence sounds.
 *
 * Silence is measured on the awake clock (`awake-clock.ts`), so a Mac that
 * slept through a turn does not wake to a "silence" as long as the sleep.
 * Only process output counts as the Session speaking: Exawatt's own bytes
 * (the exit marker, a notice) reach panes but not this monitor.
 *
 * Pure Node (no Electron imports) so it unit-tests directly. Env knobs:
 *   EXAWATT_ATTENTION=0               disable entirely
 *   EXAWATT_ATTENTION_QUIET_MS=<ms>   quiescence window (default 4000)
 *   EXAWATT_ATTENTION_MIN_BURST=<n>   raw bytes that count as work (default
 *                                     600; 0 = every quiet turn flags)
 */

/** What the harness itself reported about a Session, when it reports at all.
 *  Structurally the delegation record; named for what it is used for here. */
export interface ReportedTurn {
  ownTurn: 'generating' | 'available' | 'unknown';
  blockedOn: string | null;
  request?: 'blocking' | 'working';
  children: readonly unknown[];
  backgroundTasks?: readonly SessionBackgroundTask[];
}

/**
 * Does this signal need a human, as opposed to merely offering a result?
 *
 * Mirrors `attentionNeedsOperator` in `session-status.ts`. The two are
 * deliberately the same predicate expressed on each side of the IPC boundary:
 * main decides which signal survives, the renderer decides which signal is
 * navigable, and they must never disagree about the class of a signal.
 */
export function attentionIsOperatorGate(kind: PtyAttentionKind): boolean {
  return attentionNeedsOperator({ kind });
}

/** Why inference reclaimed a reported record (ENG-023 D4/D7): the evidence
 *  `reported-turn-stale` carries so the reclaim can be logged with it. */
export interface StaleReportEvidence {
  /** real byte silence measured on the PTY, awake time only */
  quietMs: number;
  /** the bound that silence crossed */
  staleMs: number;
  ownTurn: 'generating' | 'available' | 'unknown';
  /** reported children outstanding at the moment of reclaim */
  children: number;
  /** `interrupt`: the operator's lone Escape stopped the turn and it went
   *  quiet (BUG-342), so ordinary quiescence closed it; not a harness that
   *  stopped writing. `silence`: nothing vouched for the turn past the
   *  stale bound. */
  cause: 'silence' | 'interrupt';
}

/** How a terminal bell was taken (`bell` event, `attention.bell` line). */
export type AttentionBell =
  | {
      signal: TerminalBellSignal;
      outcome: 'raised';
      /** whether it made attention visibly rise, so an alert went out */
      alerted: boolean;
    }
  | {
      signal: TerminalBellSignal;
      outcome: 'suppressed';
      /** `agent-turn`: rung in or after a turn another Agent started.
       *  `reported-turn-open`: the source reports its turn still open and no
       *  gate. `team-working`: its delegated team is still working. */
      reason: 'agent-turn' | 'reported-turn-open' | 'team-working';
    };

/** Which terminal sequence rang: a real BEL, or a notification OSC. */
type TerminalBellSignal = 'bel' | 'osc-9' | 'osc-777';

/** One Session's turn: whether one is open, and whose it is. */
interface TurnRecord {
  open: boolean;
  /** The source itself reported this turn's start. Until it does, its next
   *  reported start is the report of this same turn (a keystroke's or a
   *  door's Enter opened it here first). */
  reported: boolean;
  /** who started the open turn, or the last one */
  initiator: TurnInitiator;
  /** counts openings: a result belongs to the turn it was raised in */
  serial: number;
}

/** A bus message's claim on a turn it should open. */
interface TurnExpectation {
  initiator: TurnInitiator;
  /** Takeable by the next opening. Delivered into a running turn, it arms
   *  when that turn closes: the message runs as the next turn. */
  armed: boolean;
  /** What the door does with it if a turn is running (the door's own
   *  declaration): `joins` is read into that turn, `next-turn` runs after. */
  midTurn: 'joins' | 'next-turn';
}

export interface AttentionMonitorOptions {
  sweepMs?: number;
  quietMs?: number;
  minBurstBytes?: number;
  spawnGraceMs?: number;
  /** injectable wall clock for tests: record timestamps */
  now?: () => number;
  /** injectable awake clock for tests: silence. Defaults to `now` when
   *  that is injected, else the app's awake clock. */
  awake?: () => number;
}

/** honors an explicit 0 (Number(x) || fallback would silently discard it) */
function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const DEFAULTS = {
  sweepMs: 1000,
  quietMs: envInt('EXAWATT_ATTENTION_QUIET_MS', 4000),
  minBurstBytes: envInt('EXAWATT_ATTENTION_MIN_BURST', 600),
  spawnGraceMs: 20_000,
};

/** Every turn nobody else is known to have started. */
const OPERATOR_TURN: TurnInitiator = Object.freeze({ kind: 'operator' });

/** Output arriving this soon after WE resized the PTY is the TUI's WINCH
 *  redraw, not the agent working (D24: clicking an idle tab attaches the
 *  pane, resizes, and must not spin the glyph). Covers the pane's 1.5s
 *  wiggle resync, which renews the window itself. */
const RESIZE_GRACE_MS = 2000;

/** Output within this window means the session is visibly WORKING (D18:
 *  running vs waiting must read at a glance). Below quietMs so a session
 *  goes visually quiet before a turn-end flag can raise. */
const WORKING_WINDOW_MS = 3000;

/** carry cap for an OSC sequence split across chunks */
const OSC_CARRY_LIMIT = 4096;

/**
 * How much longer than ordinary quiescence a REPORTED-open turn is trusted
 * before inference reclaims it.
 *
 * A multiple, not a flat value, so tests and evals that shorten `quietMs`
 * shorten this with it. Deliberately generous: reported truth should lose to
 * inference only when the evidence is overwhelming, because declaring a
 * working Agent finished is the worse error by far.
 */
const REPORTED_TURN_STALE_FACTOR = 3;

/** Stale turn and quiet census probes stay in main. */
type AttentionMonitorEvents = {
  activity: [id: string, working: boolean];
  attention: [id: string, attention: PtyAttention | null];
  /** Attention visibly rose on source evidence (`attentionVisibleRise`):
   *  never a read/unread edit or restoration. Carries the record that rose. */
  alert: [id: string, attention: PtyAttentionRecord];
  engaged: [id: string];
  /** Input reached the Session as work: the operator's keystroke or paste,
   *  or a bus door's Enter. Liveness reads its input fact from here. */
  input: [id: string];
  /** A terminal bell, raised or suppressed, with why. */
  bell: [id: string, bell: AttentionBell];
  'reported-turn-stale': [id: string, evidence: StaleReportEvidence];
  'quiet-children': [id: string, stillQuiet: () => boolean];
};

export class AttentionMonitor extends EventEmitter<AttentionMonitorEvents> {
  private manager: PtySessionManager | null = null;
  private attention = new Map<string, PtyAttentionRecord[]>();
  private sourceObserved = new Set<string>();
  /** Exit retires observation, not the Session's unresolved work. An empty
   * record list is an authoritative resolved checkpoint, not missing data. */
  private retainedAttention = new Map<
    string,
    { durableSessionId: string; records: PtyAttentionRecord[] }
  >();
  private lastDataAt = new Map<string, number>();
  private lastResizeAt = new Map<string, number>();
  private burstBytes = new Map<string, number>();
  /** sessions currently emitting output — the renderer's "working" glyphs */
  private working = new Set<string>();
  /** Agent turns that have crossed a visible quiet/BEL boundary. This latch
   *  prevents an idle TUI repaint from reopening a finished turn; only the
   *  guaranteed-human engagement channel can begin the next one. Shells do
   *  not have turns and therefore never enter this set.
   *
   *  That guarantee holds only for a source with a reported-turn channel
   *  (today: Claude). There, `settled` is close to a formality — the real
   *  truth is hook-driven and bypasses `onData` entirely via
   *  `noteHarnessTurnStart`/`noteHarnessTurnEnd`, so blocking stray bytes
   *  costs nothing and stops repaint noise from lying. For a source with NO
   *  reported channel (Codex, OpenCode today), inference is the only signal
   *  that exists, and `onData` does not honor this latch: a settle it
   *  produced cannot be trusted more than the byte quiescence used to reach
   *  it, and freezing "done" against all future evidence turns one wrong
   *  inference into a stuck one for the rest of the turn — worse than the
   *  occasional noise flicker this latch exists to prevent (2026-08-04,
   *  BUG-001 / decision `0018` amendment).
   *
   *  Two rules bound what this may close over, both learned the same way
   *  (2026-08-07, BUG-008 / decision `0018`'s second amendment). It may only
   *  latch a turn NOTHING reports as open — a pause is not a boundary, and
   *  latching an ordinary mid-turn silence muted the Agent's own output for
   *  the rest of the turn. And it suppresses meaning only, never bookkeeping:
   *  `lastDataAt` records every chunk regardless, so `reclaimStaleReportedTurn`
   *  keeps measuring real silence rather than time-since-latch. */
  private settled = new Set<string>();
  /** Each Session's turn record. Absent: no turn yet, the operator's. */
  private turns = new Map<string, TurnRecord>();
  /** Bus messages' claims on the turns they open, oldest first. */
  private expected = new Map<string, TurnExpectation[]>();
  /** The turn serial the current result record was raised in. */
  private resultTurn = new Map<string, number>();
  /** An operator turn ended with its result withheld for its working team:
   *  the result that arrives later is his, whoever started a turn since. */
  private withheldForOperator = new Set<string>();
  /** A lone Escape stopped the open, generating turn (BUG-342). */
  private interrupted = new Set<string>();
  /** sessions ever given work (D22: composer task, exact resume, or a human
   *  keystroke via pty:engage) or that ever raised attention (a turn-end
   *  implies a turn happened) — the strip's started/unstarted truth */
  private engaged = new Set<string>();
  /** unterminated escape-sequence tail carried to the next chunk */
  private carry = new Map<string, string>();
  private focusedId: string | null = null;
  /** OS focus of the app window: an active tab behind another app is NOT
   *  being looked at — start false; the startup focus event corrects it */
  private windowFocused = false;
  /** What the harness REPORTED about this Session (ENG-023). Injected so the
   *  monitor stays pure Node and testable without the event channel. `null`
   *  means the source reports nothing and inference is on its own. */
  private reportedTurn: (id: string) => ReportedTurn | null = () => null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly opts: Required<
    Omit<AttentionMonitorOptions, 'now' | 'awake'>
  >;
  private readonly now: () => number;
  private readonly awake: () => number;
  private readonly disabled = process.env.EXAWATT_ATTENTION === '0';

  private get reportedTurnStaleMs(): number {
    return this.opts.quietMs * REPORTED_TURN_STALE_FACTOR;
  }

  constructor(options: AttentionMonitorOptions = {}) {
    super();
    this.opts = {
      sweepMs: options.sweepMs ?? DEFAULTS.sweepMs,
      quietMs: options.quietMs ?? DEFAULTS.quietMs,
      minBurstBytes: options.minBurstBytes ?? DEFAULTS.minBurstBytes,
      spawnGraceMs: options.spawnGraceMs ?? DEFAULTS.spawnGraceMs,
    };
    this.now = options.now ?? (() => Date.now());
    this.awake = options.awake ?? options.now ?? awakeClock.now;
  }

  attach(manager: PtySessionManager): void {
    this.manager = manager;
    manager.on(
      'data',
      (
        id: string,
        data: string,
        _cursor?: number,
        _durableSessionId?: string,
        origin?: PtyDataOrigin
      ) => {
        // Exawatt's own bytes are not the Session speaking.
        if (origin !== 'exawatt') this.onData(id, data);
      }
    );
    manager.on(
      'exit',
      (id: string, _code: number, durableSessionId?: string) => {
        this.retainedAttention.set(id, {
          durableSessionId: durableSessionId ?? id,
          records: (this.attention.get(id) ?? []).map(record => ({
            ...record,
          })),
        });
        this.drop(id);
      }
    );
    manager.on('session', session => {
      for (const [id, snapshot] of this.retainedAttention) {
        if (
          id !== session.id &&
          snapshot.durableSessionId === session.durableSessionId
        )
          this.retainedAttention.delete(id);
      }
    });
    manager.on('session-forgotten', (durableSessionId: string) => {
      for (const [id, snapshot] of this.retainedAttention) {
        if (snapshot.durableSessionId === durableSessionId)
          this.retainedAttention.delete(id);
      }
    });
  }

  start(): void {
    if (this.disabled || this.timer) return;
    this.timer = setInterval(() => this.sweepNow(), this.opts.sweepMs);
    // never keep the app alive just to watch for attention
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  get(id: string): PtyAttention | null {
    return projectSessionAttention(this.attention.get(id) ?? []);
  }

  /** Source-owned list truth survives process retirement. Never consult a
   * possibly older renderer checkpoint while the runtime owner still exists. */
  getForSession(id: string): PtyAttention | null {
    return projectSessionAttention(
      this.retainedAttention.get(id)?.records ?? this.attention.get(id) ?? []
    );
  }

  private storeRecords(id: string, records: PtyAttentionRecord[]): void {
    const retained = this.retainedAttention.get(id);
    if (retained) retained.records = records;
    else this.attention.set(id, records);
  }

  count(): number {
    return [...this.attention.values()].filter(records =>
      records.some(record => record.unread !== false)
    ).length;
  }

  /** Restore operator state only before any fresh source evidence. */
  restore(id: string, snapshot: PtyAttention): void {
    if (this.sourceObserved.has(id) || this.attention.has(id)) return;
    this.attention.set(
      id,
      attentionRecords(snapshot).map(record => ({ ...record }))
    );
    this.emit('attention', id, this.get(id));
  }

  /** A covered roadmap observation reconciles only that producer. Repeated
   * window/mount observations preserve request identities and read receipts;
   * newly observed live requests use the same alert transition as the harness. */
  updateRoadmapRequests(id: string, requestIds: readonly string[]): void {
    this.sourceObserved.add(id);
    const previous = this.attention.get(id) ?? [];
    const existing = new Map(
      previous
        .filter(record => record.source === 'roadmap')
        .map(record => [record.requestId, record])
    );
    const ids = [...new Set(requestIds)].sort();
    const added: PtyAttentionRecord[] = [];
    const roadmap = ids.map(requestId => {
      const held = existing.get(requestId);
      if (held) return held;
      const record: PtyAttentionRecord = {
        source: 'roadmap',
        kind: 'roadmap-blocked',
        request: 'blocking',
        requestId,
        since: this.now(),
        unread: !this.isWatched(id),
      };
      added.push(record);
      return record;
    });
    if (added.length === 0 && existing.size === ids.length) return;
    if (added.length) this.markEngaged(id);
    this.commit(id, [
      ...previous.filter(record => record.source !== 'roadmap'),
      ...roadmap,
    ]);
  }

  /** Inspection and operator intent never raise a second source alert. */
  markUnread(id: string): void {
    const snapshot = markAttentionUnread(this.getForSession(id), this.now());
    this.storeRecords(id, attentionRecords(snapshot));
    this.emit('attention', id, snapshot);
  }

  private setUnread(id: string, unread: boolean): void {
    const records =
      this.retainedAttention.get(id)?.records ?? this.attention.get(id);
    if (
      !records ||
      records.every(record => (record.unread !== false) === unread)
    )
      return;
    this.storeRecords(
      id,
      records.map(record => ({ ...record, unread }))
    );
    this.emit('attention', id, this.getForSession(id));
  }

  /** is this session actively producing output right now? */
  isWorking(id: string): boolean {
    return this.working.has(id);
  }

  /** Install the redraw guard BEFORE resize() can synchronously emit PTY
   *  output. Keeping the side effect inside this boundary makes that order
   *  impossible for callers to accidentally reverse (D24/D33). */
  runWithResizeGuard<T>(id: string, resize: () => T): T {
    this.lastResizeAt.set(id, this.awake());
    return resize();
  }

  /** The operator gave this session work (task, resume, or keystroke).
   *  Deliberately NOT gated on `disabled`: startedness is explicit fact,
   *  not stream inference. Emits 'engaged' once per session.
   *
   *  `input` is what he typed, when it came from the terminal: a lone Escape
   *  into a generating turn with no gate open stops that turn (BUG-342).
   *  Claude Code reports no boundary for an aborted turn, so without this the
   *  turn stayed open until the stale bound reclaimed it, twelve seconds of
   *  "working" and a harness stall that was the operator's own Escape. */
  noteEngaged(id: string, input?: string): void {
    if (input === '\x1b' && this.interruptible(id)) this.interrupted.add(id);
    // The operator's own work: a message that would have opened this turn
    // is part of his now. One queued for the turn after stays queued.
    const queue = this.expected.get(id);
    if (queue)
      this.setExpected(
        id,
        queue.filter(item => !item.armed)
      );
    const session = this.liveAgent(id);
    if (session) {
      const turn = this.turn(id);
      if (turn.open) turn.initiator = OPERATOR_TURN;
      else this.openTurn(id, 'operator');
    }
    this.giveWork(id);
    this.emit('input', id);
  }

  /**
   * A message the bus is about to hand to this Session's door will open a
   * turn started by `initiator` (an Agent, or the operator through Direct).
   * `midTurn` is what the door's message becomes if a turn is running:
   * `joins` (read into that turn: no turn of its own) or `next-turn` (run
   * after it ends). Returns the withdrawal the bus calls when the door did
   * not deliver: a message that never arrived opens no turn.
   */
  expectTurn(
    id: string,
    initiator: TurnInitiator,
    midTurn: 'joins' | 'next-turn'
  ): () => void {
    const open = this.turns.get(id)?.open ?? false;
    if (open && midTurn === 'joins') return () => {};
    const expectation: TurnExpectation = { initiator, armed: !open, midTurn };
    this.setExpected(id, [...(this.expected.get(id) ?? []), expectation]);
    return () => {
      const queue = this.expected.get(id);
      if (queue)
        this.setExpected(
          id,
          queue.filter(item => item !== expectation)
        );
    };
  }

  /** The bus's terminal door pressed Enter on a message. Into an idle
   *  Session that opens the turn the message expected; into a running turn
   *  the harness queues it, and the expectation waits for the next turn. */
  noteTurnOpened(id: string): void {
    this.emit('input', id);
    if (!this.liveAgent(id) || this.turns.get(id)?.open) return;
    this.openTurn(id, 'door');
    this.giveWork(id);
  }

  /** Who started this Session's current or last turn. */
  turnInitiator(id: string): TurnInitiator {
    return this.turns.get(id)?.initiator ?? OPERATOR_TURN;
  }

  private turn(id: string): TurnRecord {
    let turn = this.turns.get(id);
    if (!turn) {
      turn = {
        open: false,
        reported: false,
        initiator: OPERATOR_TURN,
        serial: 0,
      };
      this.turns.set(id, turn);
    }
    return turn;
  }

  private setExpected(id: string, queue: TurnExpectation[]): void {
    if (queue.length) this.expected.set(id, queue);
    else this.expected.delete(id);
  }

  /**
   * The one place a turn opens. `reported`: the source said a turn began;
   * `operator`: he gave work; `door`: a bus door pressed Enter; `output`:
   * the Session spoke with no turn open.
   *
   * A turn already open stays the same turn, with one exception: the source
   * reporting a start for a turn it has already vouched for is the next turn
   * (a CLI queue runs back-to-back turns with no idle gap between). Its first
   * report of a turn opened here by an Enter is that same turn.
   *
   * The new turn is the oldest armed expectation's, else the operator's: a
   * turn nobody claimed never "continues as the last turn's" (a parent
   * resuming on its child's result after a peer's turn is his work).
   *
   * No armed claim outlives the opening it was armed for. The other armed
   * claims of a door that reads messages into a running turn (`joins`) were
   * read into this one, so they end with it, and an operator message among
   * them makes the turn his: two messages reaching an idle Claude before its
   * turn-start report returns are one turn, and the second must not stay to
   * claim a later turn nobody sent (review front 2026-11-05). The other
   * armed claims of a queue (`next-turn`) wait again: a queue runs one
   * message per turn, and each arms when the turn before it closes.
   */
  private openTurn(
    id: string,
    cause: 'reported' | 'operator' | 'door' | 'output'
  ): void {
    const turn = this.turn(id);
    if (turn.open) {
      if (cause !== 'reported') return;
      if (!turn.reported) {
        turn.reported = true;
        return;
      }
      this.closeTurn(id);
    }
    turn.open = true;
    turn.reported = cause === 'reported';
    turn.serial += 1;
    const queue = this.expected.get(id) ?? [];
    const claim =
      cause === 'operator' ? undefined : queue.find(item => item.armed);
    const joined = claim
      ? queue.filter(
          item => item.armed && item !== claim && item.midTurn === 'joins'
        )
      : [];
    turn.initiator =
      !claim || joined.some(item => item.initiator.kind === 'operator')
        ? OPERATOR_TURN
        : claim.initiator;
    const waiting = queue.filter(
      item => item !== claim && !joined.includes(item)
    );
    for (const item of waiting) item.armed = false;
    this.setExpected(id, waiting);
  }

  /** The turn ended. A message queued for the next turn arms now. */
  private closeTurn(id: string): void {
    const turn = this.turns.get(id);
    if (!turn?.open) return;
    turn.open = false;
    turn.reported = false;
    this.interrupted.delete(id);
    for (const item of this.expected.get(id) ?? []) item.armed = true;
  }

  private agentTurn(id: string): boolean {
    return this.turnInitiator(id).kind === 'agent';
  }

  /** A live, non-shell Session: the only kind with turns. */
  private liveAgent(id: string) {
    const session = this.manager?.list().find(item => item.id === id);
    return session && !session.exited && session.harness !== 'shell'
      ? session
      : null;
  }

  /** A lone Escape stops this turn: it is open, the source reports it
   *  generating, and no gate is open for the Escape to answer. */
  private interruptible(id: string): boolean {
    const report = this.reportedTurn(id);
    return (
      !!this.turns.get(id)?.open &&
      report?.ownTurn === 'generating' &&
      !report.blockedOn &&
      !(this.attention.get(id) ?? []).some(
        record => record.kind === 'blocked' && record.request === 'blocking'
      )
    );
  }

  private giveWork(id: string): void {
    // A finished Agent turn is sticky across passive PTY output. Work given
    // explicitly (the operator's, or a bus door pressing Enter on a message)
    // is the sole boundary that opens the next turn.
    // Mark it working from that semantic fact instead of waiting for echo:
    // a guarded resize can overlap the first prompt bytes, and some TUIs do
    // not echo input at all.
    this.settled.delete(id);
    this.burstBytes.set(id, 0);
    this.markEngaged(id);
    if (!this.disabled && this.liveAgent(id)) {
      this.lastDataAt.set(id, this.awake());
      this.setWorking(id, true);
    }
  }

  /**
   * The harness REPORTED that this Session's turn ended (ENG-015 S1.1).
   *
   * Quiescence needs ~600 bytes plus 4 s of silence to conclude the same
   * thing, so the strip trailed the truth by 6–7 s on every measured turn —
   * long enough to read "working" for a Session that had provably finished.
   * A source that declares its own boundary settles it immediately.
   *
   * The inferred path is deliberately LEFT RUNNING as a backstop: `raise` is
   * idempotent, so it becomes a no-op when this already fired, and a turn that
   * ends without a report (an abort, a crashed harness) still settles the slow
   * way instead of hanging as permanently working.
   */
  noteHarnessTurnEnd(id: string): void {
    if (this.disabled) return;
    this.sourceObserved.add(id);
    const session = this.manager?.list().find(item => item.id === id);
    if (!session || session.exited || session.harness === 'shell') return;
    this.settled.add(id);
    this.setWorking(id, false);
    this.closeTurn(id);
    // Consume the burst: the boundary is accounted for, and leaving it would
    // let the next quiescence sweep re-raise the same finished turn.
    this.burstBytes.set(id, 0);
    // A completed blocking turn backstops a lost gate-release event. An
    // asynchronous question can outlive this turn and needs its own reply
    // correlation; completing work does not answer that question. Retired in
    // the same commit as the result raised below: one transition, one alert
    // decision. A peer's turn ending leaves the operator's bell as it was.
    const agentTurn = this.agentTurn(id);
    const retire = (record: PtyAttentionRecord) =>
      record.source === 'harness' &&
      record.kind !== 'turn-end' &&
      !(record.kind === 'bell' && agentTurn) &&
      record.request !== 'working';
    // NO spawn grace here, deliberately. That guard exists because a revived
    // tab printing its banner and going quiet LOOKS like a finished turn to
    // inference; a reported boundary carries no such ambiguity, and honoring
    // the grace would swallow the result of any turn finished within 20s of
    // launch — which is most first turns.
    // The Session's own turn ended, but its team has not (ENG-023). The
    // result that arrives when it has is the operator's if this turn was.
    if (this.delegatedBusy(id)) {
      if (!agentTurn) this.withheldForOperator.add(id);
      this.clear(id, retire);
      return;
    }
    this.raise(id, 'turn-end', { retire });
  }

  /** A previously observed completion settles execution without new news. */
  noteHarnessTurnSettled(id: string): void {
    this.sourceObserved.add(id);
    this.settled.add(id);
    this.setWorking(id, false);
    this.closeTurn(id);
    this.burstBytes.set(id, 0);
  }

  /** Lack of source visibility is not a finished turn or an operator gate. */
  noteHarnessTurnUnknown(id: string, preserveResult = false): void {
    this.sourceObserved.add(id);
    this.settled.delete(id);
    if (!preserveResult)
      this.clear(
        id,
        record =>
          record.source === 'harness' &&
          (record.kind === 'bell' || record.kind === 'turn-end')
      );
  }

  /** Source work corrects an inferred bell/result even if its census arrived
   * after the terminal nudge. Explicit operator gates remain independent. */
  noteReportedBackgroundWork(id: string): void {
    if (this.disabled || !this.teamWorkingWithoutGate(id)) return;
    this.clear(
      id,
      record =>
        record.source === 'harness' &&
        (record.kind === 'bell' || record.kind === 'turn-end')
    );
  }

  /**
   * Teach the monitor what the harness reported (ENG-023).
   *
   * ONE source, not one per fact. This began as a delegated-children peephole,
   * and the narrowness was the bug: quiescence could see neither the children
   * NOR the Session's own reported turn, so it went on concluding "turn
   * finished" for an Agent whose harness had said it was still generating.
   * Every guard below reads this same record.
   */
  setReportedTurnSource(read: (id: string) => ReportedTurn | null): void {
    this.reportedTurn = read;
  }

  /** The harness's own account says this turn is still open, for any reason:
   *  its own turn, an operator gate, or children it has not reported ending.
   *  Open until `reclaimStaleReportedTurn` says the account lapsed. */
  private reportedTurnOpen(id: string): boolean {
    const report = this.reportedTurn(id);
    if (!report) return false;
    return (
      report.ownTurn === 'generating' ||
      report.ownTurn === 'unknown' ||
      !!report.blockedOn ||
      sessionHasBackgroundWork(report)
    );
  }

  private delegatedBusy(id: string): boolean {
    return sessionHasBackgroundWork(this.reportedTurn(id));
  }

  /**
   * The team is still working and the harness reports no gate of its own, so
   * an ambient bell from this Session is not a human gate (ENG-015 S1).
   *
   * The BEL path was the last raise path that never consulted the reported
   * record — `noteHarnessTurnEnd` defers to `delegatedBusy`, the quiescence
   * sweep and the stale-report reclaim both defer to `reportedTurnOpen`, and
   * this one asked nothing. That gap is the whole operator-visible defect:
   * measured against Claude Code 2.1.231 in an Exawatt PTY, a parent that
   * delegates emits `Stop` at +4.5s with its child still live, and rings a
   * BARE BEL exactly 60s later while the child runs on to +135.8s. That bell
   * is the harness nudging its own idle prompt; the `idle_prompt` Notification
   * is deliberately unsubscribed (it would light the whole fleet), so the BEL
   * is the only channel the nudge has, and it lit "needs you" on Sessions whose
   * team was demonstrably busy. A parent whose children are still working has
   * produced nothing for the operator to answer: the honest light is `active`
   * (ENG-023, D40), and the delegation dots already distinguish it from a plain
   * working Agent.
   *
   * `blockedOn` is the seam, and the reason this is a suppression rather than a
   * blanket mute. A reported gate is the guaranteed-human channel (decision
   * `0018`), so a parent genuinely waiting on a person WHILE its children run
   * still rings through — that case is the one this must not cost.
   */
  private teamWorkingWithoutGate(id: string): boolean {
    const report = this.reportedTurn(id);
    if (!report) return false;
    return !report.blockedOn && sessionHasBackgroundWork(report);
  }

  /**
   * Hand a reported record back to inference once it has gone silent with
   * nothing left to vouch for it (ENG-023 D4, extended by D7).
   *
   * Reported truth outranks inference — but only while the report is still
   * being kept. Claude Code opens a turn with `UserPromptSubmit` and, if the
   * operator aborts it, never closes it: measured against every documented
   * hook on 2.1.220 and again on 2.1.270, an aborted turn emits NO boundary.
   * Without this the tab an operator interrupts spins "working" until their
   * next prompt.
   *
   * Reported CHILDREN are never reclaimed here. D7 (2026-09-16, BUG-081)
   * expired them on this same silence, on a measured premise: a Claude Code
   * parent with a live child redrew its task footer every second (2.1.270),
   * so silence meant nothing was running. On 2.1.289 that premise is false
   * for background subagents, which is what every delegating Session now
   * runs: all 154 census expiries in the operator's diagnostics log between
   * 2026-09-23 and 2026-10-05 withdrew a child whose own transcript shows it
   * still running, after silences of 12 s to 17 min. Each one painted a green
   * result over a team that was working, and the harness's next boundary
   * census brought the dots back — BUG-258's "finished tab that keeps
   * spinning" is that flicker. Silence is not evidence about a background
   * child. Only a source boundary, verified transcript completion or
   * process exit can retire it.
   *
   * An open operator gate stays exempt: its release is guaranteed, turn
   * boundaries backstop a lost one, and a question is silent for exactly as
   * long as the operator takes. Source-reported background work (a monitor,
   * a shell) is exempt the same way (BUG-145): it may be silent indefinitely.
   *
   * Emitting rather than mutating keeps the monitor pure Node and keeps the
   * delegation record owned by exactly one module: the correction lands as an
   * ordinary `turn-end`, so every surface sees one fact change once.
   */
  private reclaimStaleReportedTurn(id: string, quietFor: number): boolean {
    // An operator's Escape stopped the turn (BUG-342): it ends at ordinary
    // quiescence, and it is not a harness that stopped writing.
    const interrupted = this.interrupted.has(id);
    const staleMs = interrupted ? this.opts.quietMs : this.reportedTurnStaleMs;
    if (quietFor < staleMs) return false;
    const report = this.reportedTurn(id);
    if (
      !report ||
      report.ownTurn !== 'generating' ||
      report.blockedOn ||
      report.backgroundTasks?.length
    )
      return false;
    const evidence: StaleReportEvidence = {
      quietMs: quietFor,
      staleMs,
      ownTurn: report.ownTurn,
      children: report.children.length,
      cause: interrupted ? 'interrupt' : 'silence',
    };
    this.emit('reported-turn-stale', id, evidence);
    return true;
  }

  /**
   * The harness REPORTED that a new turn began (ENG-023).
   *
   * The `settled` latch exists because inferred signals are unreliable — an
   * idle TUI repaint must not reopen a finished turn. A turn boundary the
   * source itself declares is exactly the reliable evidence that latch was
   * waiting for, so it opens the next turn just as operator engagement does.
   * This is what keeps a parent from reading "quiet" while it works through a
   * child's returned result, which is a turn no keystroke ever opened.
   */
  noteHarnessTurnStart(id: string): void {
    if (this.disabled) return;
    this.sourceObserved.add(id);
    const session = this.manager?.list().find(item => item.id === id);
    if (!session || session.exited || session.harness === 'shell') return;
    this.settled.delete(id);
    this.markEngaged(id);
    this.openTurn(id, 'reported');
    // A source-confirmed new turn supersedes its old result and bell, and
    // proves a synchronous gate was released. Asynchronous requests can
    // outlive turns and are retired only by their own correlated source
    // reply. A turn another Agent started supersedes nothing the operator is
    // owed: his result and his bell stay as he left them (BUG-332).
    const agentTurn = this.agentTurn(id);
    this.clear(
      id,
      record =>
        record.source === 'harness' &&
        (record.kind === 'turn-end' || record.kind === 'bell'
          ? !agentTurn
          : record.request !== 'working')
    );
    this.lastDataAt.set(id, this.awake());
    this.setWorking(id, true);
  }

  /**
   * The harness REPORTED that it is waiting on the operator (ENG-023 D4) — a
   * question, a permission decision, or an MCP elicitation.
   *
   * This is the state Exawatt could not previously name. An Agent parked on
   * `AskUserQuestion` never fires `Stop`, so its reported turn stays
   * `generating` and nothing here contradicted it; quiescence filled the gap
   * with "turn finished" and the tab showed a green result for a question
   * nobody had answered. A gate is neither working nor finished, and now it
   * says so.
   *
   * A request remains present while WATCHED: inspection only changes its
   * read bit. A new request alerts once even while on screen; duplicate
   * source reports and operator read edits never raise another alert.
   */
  noteHarnessBlocked(
    id: string,
    request: 'blocking' | 'working' = 'blocking',
    requestId?: string
  ): void {
    if (this.disabled) return;
    const session = this.manager?.list().find(item => item.id === id);
    if (!session || session.exited || session.harness === 'shell') return;
    this.sourceObserved.add(id);
    if (request === 'blocking') {
      this.settled.add(id);
      this.setWorking(id, false);
    }
    // The gate accounts for the burst; leaving it would let the next
    // quiescence sweep re-raise the same pause as a finished turn.
    this.burstBytes.set(id, 0);
    this.markEngaged(id);
    // Raised whoever started the turn: only the operator can answer it, and
    // the Agent stalls until he does (the 2026-11-05 ruling's exception).
    this.raise(id, 'blocked', { request, requestId });
  }

  /** The gate closed — the operator answered, or the harness withdrew it. */
  noteHarnessUnblocked(id: string, requestId?: string): void {
    if (this.disabled) return;
    this.sourceObserved.add(id);
    this.clear(
      id,
      record =>
        record.source === 'harness' &&
        record.kind !== 'turn-end' &&
        (requestId === undefined || record.requestId === requestId)
    );
  }

  private markEngaged(id: string): void {
    if (this.engaged.has(id)) return;
    this.engaged.add(id);
    this.emit('engaged', id);
  }

  /** has this session ever been given work? (D22 started/unstarted truth) */
  isEngaged(id: string): boolean {
    return this.engaged.has(id);
  }

  /** which session's tab is active (null = none) */
  setFocus(id: string | null): void {
    this.focusedId = id;
    if (id && this.windowFocused) this.setUnread(id, false);
  }

  /** OS focus of the app window — regaining it means the operator is now
   *  looking at whatever tab is active */
  setWindowFocused(focused: boolean): void {
    this.windowFocused = focused;
    if (focused && this.focusedId) this.setUnread(this.focusedId, false);
  }

  /** truly looked at = active tab in a focused window */
  private isWatched(id: string): boolean {
    return this.windowFocused && id === this.focusedId;
  }

  /**
   * Input reached this session. Only counts as operator engagement when the
   * session is actually being watched — pty:write also carries xterm.js
   * AUTO-replies (cursor-position/device queries answered by hidden panes,
   * backlog replay on reload), which must never clear a flag nobody saw.
   */
  noteInput(id: string): void {
    if (this.isWatched(id)) this.setUnread(id, false);
  }

  private onData(id: string, data: string): void {
    if (this.disabled) return;
    const { bell } = this.scan(id, data);
    // Once the UI has truthfully shown "turn finished," provider-owned idle
    // redraws, title updates, and terminal protocol chatter cannot turn it
    // back into "working." They are observable bytes, not a new operator
    // command. A real next turn arrives through noteEngaged() — UNLESS
    // inference is this session's only signal (see `settled`'s doc comment),
    // in which case a settle it produced is not more durable than the
    // evidence used to reach it, and a fresh burst can still reopen it.
    //
    // The quiescence CLOCK is exempt, and must be: it is bookkeeping about
    // when this Session last spoke, not a claim about what the bytes mean.
    // Freezing it here is how a streaming Agent came to look silent — the
    // latch dropped every byte before this line, `lastDataAt` stopped at the
    // pause that latched it, and twelve seconds later
    // `reclaimStaleReportedTurn` declared a visibly-working turn stale and
    // put a green result on the tab (BUG-008).
    this.lastDataAt.set(id, this.awake());
    if (bell) {
      this.onBell(id, bell);
      return;
    }
    if (this.settled.has(id) && this.reportedTurn(id) !== null) return;
    const sinceResize = this.awake() - (this.lastResizeAt.get(id) ?? -Infinity);
    if (sinceResize >= RESIZE_GRACE_MS) {
      // Output with no turn open is a turn opening (a source that reports
      // none runs a queued message, or real work follows a settle). Output
      // resuming inside an open turn, after any pause, opens nothing.
      if (!this.turns.get(id)?.open && this.liveAgent(id))
        this.openTurn(id, 'output');
      this.setWorking(id, true);
    }
    this.burstBytes.set(id, (this.burstBytes.get(id) ?? 0) + data.length);
  }

  /**
   * A terminal bell: a real BEL, or an OSC 9 / OSC 777 notification.
   *
   * Suppressed at the RAISE, not at any surface: main decides which signal
   * survives and the renderer decides which one is navigable, and the one
   * time a liveness rule was written on both sides of the IPC it drifted
   * within a milestone (S1.1's post-landing review). Every bell writes one
   * `bell` event with how it was taken, so a beep (or its absence) is a file
   * read, not a guess.
   */
  private onBell(id: string, signal: TerminalBellSignal): void {
    const report = this.reportedTurn(id);
    // A terminal nudge cannot overrule a source-owned unfinished/unknown
    // turn or a team still working (see `teamWorkingWithoutGate`). Structured
    // requests have their own channel and identity.
    if (
      report &&
      (!report.blockedOn || report.request === 'working') &&
      (report.ownTurn !== 'available' || sessionHasBackgroundWork(report))
    ) {
      this.emit('bell', id, {
        signal,
        outcome: 'suppressed',
        reason:
          report.ownTurn === 'available'
            ? 'team-working'
            : 'reported-turn-open',
      });
      return;
    }
    // BEL is an explicit turn boundary: the agent is now waiting, not
    // working. Consume the burst too, otherwise acknowledging the bell
    // can reveal stale working state or re-flag the same turn as quiet.
    this.settleAgent(id);
    this.setWorking(id, false);
    this.burstBytes.set(id, 0);
    // In or after a turn another Agent started, the harness's own bell is
    // that Agent's business: nothing is raised, so nothing sounds and
    // nothing changes on screen (Claude Code rings its idle nudge a minute
    // after `Stop`; the operator's 2026-11-05 ruling).
    if (this.agentTurn(id)) {
      this.emit('bell', id, {
        signal,
        outcome: 'suppressed',
        reason: 'agent-turn',
      });
      return;
    }
    const alerted = this.raise(id, 'bell', { request: 'unknown' });
    this.emit('bell', id, { signal, outcome: 'raised', alerted });
  }

  /** turn-boundary detection; public so tests can drive time explicitly */
  sweepNow(): void {
    if (this.disabled || !this.manager) return;
    // Silence on the awake clock; the spawn grace compares wall times.
    const now = this.awake();
    const wall = this.now();
    const live = new Set<string>();
    for (const s of this.manager.list()) {
      live.add(s.id);
      // working → quiet transition (activity truth for status glyphs)
      if (this.working.has(s.id)) {
        const last = this.lastDataAt.get(s.id);
        if (s.exited || last === undefined || now - last >= WORKING_WINDOW_MS) {
          // Going visually quiet is not the same fact as finishing. The latch
          // exists to keep a FINISHED turn finished against idle repaints, so
          // it may only close over a turn nothing says is still open: a slow
          // first token or a long tool call is an ordinary pause inside a
          // reported-open turn, and latching there muted the Agent's own
          // output for the rest of the turn (BUG-008).
          if (
            !s.exited &&
            s.harness !== 'shell' &&
            !this.reportedTurnOpen(s.id)
          )
            this.settled.add(s.id);
          this.setWorking(s.id, false);
        }
      }
      if (s.exited || s.harness === 'shell') continue;
      const last = this.lastDataAt.get(s.id);
      if (last === undefined) continue;
      // Reclaiming a stale report runs BEFORE every other gate below —
      // before the burst threshold, the spawn grace, and the watched check.
      // Those gates all decide whether to enqueue ATTENTION, which is a
      // different question from whether the reported turn is still real, and
      // the tab an operator just aborted is precisely the watched one.
      const reclaimed = this.reclaimStaleReportedTurn(s.id, now - last);
      if (now - last < this.opts.quietMs) continue;
      // A lost Stop can leave the parent reclaimed and its children still
      // listed. Silence prompts a source check, never a child-end (BUG-358).
      if (reclaimed || now - last >= this.reportedTurnStaleMs) {
        const report = this.reportedTurn(s.id);
        if (
          report?.ownTurn === 'available' &&
          !report.blockedOn &&
          report.children.length
        ) {
          this.emit(
            'quiet-children',
            s.id,
            () => this.lastDataAt.get(s.id) === last
          );
        }
      }
      // Quiescence means "no bytes", which is NOT the same fact as "the turn
      // ended". A parent waiting on delegated children, and an Agent parked on
      // a question it asked the operator, are both silent and neither has
      // produced a result. The harness knows; the byte stream cannot (D1/D4).
      //
      // Gated on the SAME record as the reclaim above, deliberately: if the
      // queue could call a turn finished before the reported record agreed,
      // `⌘J` would offer a "ready result" while the light still read working.
      // One condition means one instant, and the two can never disagree. A
      // reclaim closes only the parent's own turn: children it still reports
      // keep withholding the inferred result (their own end delivers it), and
      // a bare reclaimed turn falls through to raise from its own burst.
      //
      // This runs BEFORE the burst is consumed. Deferring to a live report is
      // not the same as deciding this turn produced nothing worth flagging:
      // consuming the evidence here would leave the eventual reclaim with
      // nothing to raise, and an aborted turn would settle silently.
      if (
        this.reportedTurnOpen(s.id) &&
        (!reclaimed || this.delegatedBusy(s.id))
      )
        continue;
      // decision time: the turn is over and the burst is consumed, whether
      // or not it flags
      this.closeTurn(s.id);
      const burst = this.burstBytes.get(s.id) ?? 0;
      this.burstBytes.set(s.id, 0);
      if (burst < this.opts.minBurstBytes) continue;
      // revived/new tabs printing their banner then waiting is not news
      if (wall - s.startedAt < this.opts.spawnGraceMs) continue;
      this.raise(s.id, 'turn-end');
    }
    for (const id of this.retainedAttention.keys()) {
      if (!live.has(id)) this.retainedAttention.delete(id);
    }
    // sessions killed without an exit event (tab closed) leave no residue
    for (const id of Array.from(this.lastDataAt.keys())) {
      if (!live.has(id)) this.drop(id);
    }
  }

  /**
   * A source fact the operator may need: a result, a bell, a request.
   * Returns whether it made attention visibly rise (and so alerted).
   *
   * `retire` names records the same source transition removes, so a turn
   * end that releases a gate and delivers a result is one change and one
   * alert decision, never a fall and a rise.
   */
  private raise(
    id: string,
    kind: PtyAttentionKind,
    {
      request,
      requestId,
      retire,
    }: {
      request?: PtyAttention['request'];
      requestId?: string;
      retire?: (record: PtyAttentionRecord) => boolean;
    } = {}
  ): boolean {
    this.sourceObserved.add(id);
    const records = (this.attention.get(id) ?? []).filter(
      record => !retire?.(record)
    );
    let unread = !this.isWatched(id);
    if (kind === 'turn-end') {
      // A result is the operator's news when he started the turn, or a turn
      // of his withheld it for his team; one another Agent started arrives
      // read and never replaces his (BUG-332). A new turn's result supersedes
      // the last one whatever its read bit; within one turn it is the same.
      const operators = !this.agentTurn(id) || this.withheldForOperator.has(id);
      this.withheldForOperator.delete(id);
      const serial = this.turns.get(id)?.serial ?? 0;
      const held = records.some(
        record => record.source === 'harness' && record.kind === 'turn-end'
      );
      if (held && (!operators || this.resultTurn.get(id) === serial))
        return this.commit(id, records);
      this.resultTurn.set(id, serial);
      if (!operators) unread = false;
    }
    const next: PtyAttentionRecord = {
      source: 'harness',
      kind,
      since: this.now(),
      unread,
      ...(request ? { request } : {}),
      ...(requestId ? { requestId } : {}),
    };
    const key = attentionRecordKey(next);
    const existing = records.find(record => attentionRecordKey(record) === key);
    if (existing && kind !== 'turn-end') {
      const upgrade =
        (existing.kind === 'bell' && kind === 'blocked') ||
        (kind === 'blocked' &&
          requestId !== undefined &&
          existing.requestId !== requestId);
      if (!upgrade) return this.commit(id, records);
    }
    this.markEngaged(id);
    return this.commit(id, [
      ...records.filter(
        record =>
          attentionRecordKey(record) !== key &&
          !(
            kind === 'blocked' &&
            record.source === 'harness' &&
            record.kind === 'bell'
          )
      ),
      next,
    ]);
  }

  /**
   * Every source change to a Session's live records lands here, and this is
   * the only place an alert is emitted: exactly when the visible projection
   * rose (`attentionVisibleRise`). Returns whether it did.
   */
  private commit(id: string, next: PtyAttentionRecord[]): boolean {
    const previous = this.attention.get(id) ?? [];
    if (
      next.length === previous.length &&
      next.every((record, index) => record === previous[index])
    )
      return false;
    if (next.length) this.attention.set(id, next);
    else this.attention.delete(id);
    this.emit('attention', id, this.get(id));
    const rose = attentionVisibleRise(previous, next);
    if (rose) this.emit('alert', id, rose);
    return rose !== null;
  }

  private clear(
    id: string,
    matches: (record: PtyAttentionRecord) => boolean = () => true
  ): void {
    const records = this.attention.get(id);
    if (!records) return;
    this.commit(
      id,
      records.filter(record => !matches(record))
    );
  }

  private setWorking(id: string, working: boolean): void {
    if (working) {
      if (this.working.has(id)) return;
      this.working.add(id);
    } else if (!this.working.delete(id)) {
      return;
    }
    this.emit('activity', id, working);
  }

  private settleAgent(id: string): void {
    const session = this.manager?.list().find(item => item.id === id);
    if (session && session.harness !== 'shell') this.settled.add(id);
  }

  private drop(id: string): void {
    this.sourceObserved.delete(id);
    this.lastDataAt.delete(id);
    this.lastResizeAt.delete(id);
    this.burstBytes.delete(id);
    this.carry.delete(id);
    this.engaged.delete(id);
    this.settled.delete(id);
    this.turns.delete(id);
    this.expected.delete(id);
    this.resultTurn.delete(id);
    this.withheldForOperator.delete(id);
    this.interrupted.delete(id);
    this.setWorking(id, false);
    this.clear(id);
  }

  /**
   * Scan a raw chunk for a REAL bell. The subtlety: BEL both rings the bell
   * AND terminates OSC sequences (every title update is `ESC ] 0;… BEL`), so
   * a naive includes('\x07') would flag every TUI constantly. OSC bodies are
   * skipped (their notify variants 9/777 count as bells); sequences split
   * across chunks are carried per-session and re-scanned when the rest lands.
   */
  private scan(id: string, data: string): { bell: TerminalBellSignal | null } {
    let text = (this.carry.get(id) ?? '') + data;
    this.carry.delete(id);
    let bell: TerminalBellSignal | null = null;
    let i = 0;
    while (i < text.length) {
      const esc = text.indexOf('\x1b]', i);
      const plain = esc === -1 ? text.slice(i) : text.slice(i, esc);
      if (plain.includes('\x07')) bell ??= 'bel';
      if (esc === -1) {
        // a chunk ending mid "ESC ]" must not leak its BEL terminator into
        // the next chunk's plain text
        if (text.endsWith('\x1b')) this.carry.set(id, '\x1b');
        return { bell };
      }
      const belEnd = text.indexOf('\x07', esc + 2);
      const stEnd = text.indexOf('\x1b\\', esc + 2);
      let end: number;
      let skip: number;
      if (belEnd !== -1 && (stEnd === -1 || belEnd < stEnd)) {
        end = belEnd;
        skip = 1;
      } else if (stEnd !== -1) {
        end = stEnd;
        skip = 2;
      } else {
        // unterminated OSC — carry it (bounded) into the next chunk. When
        // capping an oversized fragment (giant OSC 52 clipboard / OSC 1337
        // image payloads), the ESC ] introducer MUST survive the cap or the
        // remainder rescans as plain text and its BEL terminator rings a
        // phantom bell
        const frag = text.slice(esc);
        this.carry.set(
          id,
          frag.length > OSC_CARRY_LIMIT
            ? '\x1b]' + frag.slice(-OSC_CARRY_LIMIT)
            : frag
        );
        return { bell };
      }
      const body = text.slice(esc + 2, end);
      // Terminal notifications ARE bells: OSC 9;<message> / OSC 777;notify;…
      // A numbered OSC 9 is a ConEmu command, not a message: Claude Code
      // emits OSC 9;4 progress during long operations (2.1.318, a setting),
      // and its own allowlist draws the same line ("OSC 9 bodies may not
      // begin with a digit unless in the 9;4 progress form").
      if (body.startsWith('9;') && !/^9;\d/.test(body)) bell ??= 'osc-9';
      if (body.startsWith('777;notify;')) bell ??= 'osc-777';
      i = end + skip;
    }
    return { bell };
  }
}

export const attentionMonitor = new AttentionMonitor();
