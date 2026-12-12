/**
 * The bus core (ENG-029 C4, decision `0052`): address, stamp, log, deliver.
 *
 * Every send resolves its recipients in the sender's Project, stamps one
 * envelope naming all of them, logs it once, asks each recipient harness's
 * launch descriptor for its door (`messaging.agent` or `messaging.operator`)
 * and hands the message to each, recording each recipient's delivery. Each
 * recipient reads who else received it (BUG-329). Handing a message over
 * tells the turn truth who will have started the turn it opens (BUG-332).
 * This module never knows a mechanism and never branches on a harness id;
 * it knows only what a transport declares: its kind, the recipient states
 * it must not type into (`holdWhile`), and whether its `queued` becomes
 * `delivered` when the recipient's next turn starts.
 *
 * Delivery is unconditional on Exawatt's side: no approval, quota, counter
 * or loop detector. Holding is not policing: a message is held only where
 * typing would land in a running turn or an open dialog, and it is typed the
 * moment that ends. Messages to one Session go through its doors in order.
 *
 * Two bounds keep one stuck door from becoming a stuck bus (BUG-357):
 *
 * - **The ledger comes first.** A message is logged, each recipient's
 *   delivery reading `unknown` (accepted, not yet confirmed), BEFORE it is
 *   handed to any door, and each door's answer is logged as that recipient's
 *   next delivery. A hand-over that hangs, or an app that dies mid-delivery,
 *   leaves a record that says exactly that. Nothing is handed to a door from
 *   outside the ledger.
 * - **A door has a deadline.** One that has not answered by it reads
 *   `unknown` (never `delivered`, never `undeliverable`: Exawatt does not
 *   know), the recipient's line moves on to its next message, and the
 *   failure is recorded. An answer that comes later is still logged.
 */
import {
  BUS_MAX_RECIPIENTS,
  busTurnInitiator,
  type AgentHarness,
  type BusDirectoryEntry,
  type BusSendResult,
  type BusSender,
  type DeliveryEvent,
  type DeliveryResult,
  type MessageEnvelope,
  type MessageRecord,
  type RecipientDelivery,
  type TurnInitiator,
} from '@exawatt/core';
import type { DiagnosticRecorder } from '../diagnostics-log';
import type { BusAddressee, BusDirectory } from './directory';
import { LEDGER_DEADLINE_MS, LedgerTimeout, type BusStore } from './ledger';
import type { RecipientStateSource } from './recipient-state';
import {
  BUS_MAX_TEXT_CHARS,
  cleanBusText,
  deliveredText,
  stampEnvelope,
} from './stamping';
import { BUS_MCP_SEND_TOOL } from './mcp-server';
import type {
  BusDeliveryContext,
  BusTarget,
  BusTransport,
  RecipientState,
} from './transports/types';
import { undeliverableTransport } from './transports/undeliverable';

/**
 * How long a door has to say what happened to a message. Every door bounds
 * itself well inside this (a source command by 20 s, a socket by 5 s, a
 * terminal by its echo bound); this is the bound on a door that does not.
 */
const DELIVERY_DEADLINE_MS = 30_000;
/** A hand-over still unanswered after this long is shown as it stands,
 *  instead of every message flashing "not confirmed" on its way through. */
const SLOW_HANDOVER_MS = 2_000;

type Settled<T> =
  | { status: 'fulfilled'; value: T }
  | { status: 'rejected'; reason: unknown }
  | { status: 'timed-out' };

/** A promise's outcome, or `timed-out` at the deadline: never a hold. */
function settledWithin<T>(
  promise: Promise<T>,
  ms: number
): Promise<Settled<T>> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve({ status: 'timed-out' }), ms);
    timer.unref?.();
    promise.then(
      value => {
        clearTimeout(timer);
        resolve({ status: 'fulfilled', value });
      },
      (reason: unknown) => {
        clearTimeout(timer);
        resolve({ status: 'rejected', reason });
      }
    );
  });
}

/** Why a ledger write failed, without the path the error message carries. */
function writeFailure(outcome: Settled<void>): string {
  if (outcome.status === 'timed-out') return 'timed-out';
  const code =
    outcome.status === 'rejected'
      ? (outcome.reason as NodeJS.ErrnoException | null)?.code
      : undefined;
  return typeof code === 'string' ? code : 'error';
}

/** The two doors a harness declares (its descriptor's `messaging`). */
export interface BusDoors {
  agent: BusTransport | null;
  operator: BusTransport | null;
}

/**
 * How one recipient Session can answer, as its own launch set it up: what
 * it received, never what its harness merely declares (the MCP server's
 * install or declaration can fail, and an older Session predates it).
 */
export interface BusReplyDoor {
  /** The launch handed the Agent Exawatt's MCP server: the send tool is in
   *  its own tool list. */
  tool: boolean;
  /** The Agent's own sandbox refuses the `exawatt` command's request. */
  commandSandboxed: boolean;
}

/** A Session whose launch recorded nothing: the command, without a tool. */
const NO_RECORDED_REPLY_DOOR: BusReplyDoor = {
  tool: false,
  commandSandboxed: false,
};

interface BusDispatchDeps {
  directory: BusDirectory;
  store: BusStore;
  recipients: RecipientStateSource;
  /** The recipient harness's declared doors. */
  doorsOf(harness: AgentHarness): BusDoors;
  /** How the recipient Session can answer, as its launch recorded it. */
  replyDoorOf(target: BusTarget): BusReplyDoor | undefined;
  /** What a transport is handed besides the text. */
  contextFor(target: BusTarget): Omit<BusDeliveryContext, 'text' | 'blocked'>;
  /** A harness as the operator reads it (`Claude Code`, `Codex`). */
  harnessLabel(harness: AgentHarness | 'operator'): string;
  /** Called as a message is handed to a recipient's door: the turn it
   *  opens is this initiator's (the turn record's input), and `midTurn` is
   *  what it becomes if a turn is running. Returns the withdrawal the bus
   *  calls when the door did not deliver: a failed delivery opens no turn. */
  expectTurn?(
    ptyId: string,
    initiator: TurnInitiator,
    midTurn: 'joins' | 'next-turn'
  ): () => void;
  /** Every new record and every delivery change. */
  onRecord?(record: MessageRecord): void;
  /** `logs/main.jsonl`: a door past its deadline, a ledger write that
   *  failed. Never the message text or a name. */
  record: DiagnosticRecorder;
  /** The bounds above, for a test that drives them. */
  deadlines?: Partial<{
    deliveryMs: number;
    ledgerMs: number;
    slowHandoverMs: number;
  }>;
  now?: () => number;
}

export interface BusSendInput {
  from: BusSender;
  projectId: string;
  /** Every recipient: a durable Session id or `@handle` each. */
  to: readonly string[];
  text: string;
  /** The sender's own address, so a send to itself is refused. */
  senderSessionId?: string | null;
}

/** One recipient of a message being sent: where it goes and how. */
interface Recipient {
  target: BusTarget;
  handle: string;
  transport: BusTransport;
  /** Exactly what this recipient receives. */
  text: string;
}

interface HeldMessage {
  record: MessageRecord;
  recipient: Recipient;
}

/** A `queued` delivery waiting for its recipient's next turn. */
interface AwaitingTurn {
  record: MessageRecord;
  sessionId: string;
  ran: boolean;
}

function refused(
  reason: string,
  candidates?: BusDirectoryEntry[]
): BusSendResult {
  return { ok: false, reason, ...(candidates ? { candidates } : {}) };
}

/** One recipient's entry in a record. */
function entryOf(record: MessageRecord, sessionId: string): RecipientDelivery {
  const entry = record.deliveries.find(item => item.sessionId === sessionId);
  if (!entry)
    throw new Error(`${sessionId} is not a recipient of ${record.id}`);
  return entry;
}

function holdReason(handle: string, state: RecipientState): string {
  if (state === 'starting') return `Waiting for @${handle} to finish starting`;
  if (state === 'blocked')
    return `Waiting for @${handle} to answer its open question`;
  return `Waiting for @${handle}'s turn to end`;
}

function targetOf(addressee: BusAddressee): BusTarget {
  const { session, entry } = addressee;
  return {
    sessionId: entry.sessionId,
    ptyId: session.id,
    name: entry.name,
    harness: session.harness,
    harnessSessionId: session.harnessSessionId ?? null,
    cwd: session.cwd,
  };
}

export class BusDispatcher {
  /** Per recipient process: the order its doors are used in. */
  private chains = new Map<string, Promise<void>>();
  /** Per recipient process: messages waiting for a state their door allows. */
  private held = new Map<string, HeldMessage[]>();
  /**
   * Per recipient process: `queued` records its next turn delivers, and
   * whether it has run since. A harness that runs a queue drains it before
   * it idles, and back-to-back turns show no idle gap to call a start, so a
   * recipient that has run and then gone idle has taken the message too.
   */
  private awaitingTurn = new Map<string, AwaitingTurn[]>();
  /** At most one open door per recipient. A turn observed before a queue
   * acknowledges acceptance cannot be attributed to that message. */
  private handingToQueue = new Map<
    string,
    { ran: boolean; changed: boolean }
  >();
  private readonly now: () => number;
  private readonly unsubscribe: () => void;
  private readonly deliveryMs: number;
  private readonly ledgerMs: number;
  private readonly slowHandoverMs: number;

  constructor(private readonly deps: BusDispatchDeps) {
    this.now = deps.now ?? Date.now;
    this.deliveryMs = deps.deadlines?.deliveryMs ?? DELIVERY_DEADLINE_MS;
    this.ledgerMs = deps.deadlines?.ledgerMs ?? LEDGER_DEADLINE_MS;
    this.slowHandoverMs = deps.deadlines?.slowHandoverMs ?? SLOW_HANDOVER_MS;
    this.unsubscribe = deps.recipients.subscribe((ptyId, change) => {
      const pending = this.handingToQueue.get(ptyId);
      if (pending) {
        const state = this.deps.recipients.state(ptyId);
        if (
          change === 'turn-start' ||
          state === 'ended' ||
          (pending.ran && state === 'ready')
        )
          pending.changed = true;
        if (state === 'running') pending.ran = true;
      }
      if (change === 'turn-start') this.settleAwaiting(ptyId, true);
      else {
        this.settleAwaiting(ptyId, false);
        this.release(ptyId);
      }
    });
  }

  dispose(): void {
    this.unsubscribe();
  }

  async send(input: BusSendInput): Promise<BusSendResult> {
    const text = cleanBusText(input.text);
    if (!text) return refused('Nothing to send');
    if (text.length > BUS_MAX_TEXT_CHARS)
      return refused(
        `That message is ${text.length} characters; the bus carries up to ${BUS_MAX_TEXT_CHARS}`
      );
    if (!input.to.length) return refused('Say who the message is for');
    if (input.to.length > BUS_MAX_RECIPIENTS)
      return refused(
        `That message names ${input.to.length} recipients; the bus carries one to up to ${BUS_MAX_RECIPIENTS}`
      );
    // Every address resolves, or nothing is sent: a message never reaches
    // some of its recipients while naming one it could not reach.
    const addressees: BusAddressee[] = [];
    for (const to of input.to) {
      const resolution = this.deps.directory.resolve(
        input.projectId,
        to,
        input.senderSessionId ?? null
      );
      if (!resolution.ok)
        return refused(resolution.reason, resolution.candidates);
      if (
        !addressees.some(
          known =>
            known.entry.sessionId === resolution.addressee.entry.sessionId
        )
      )
        addressees.push(resolution.addressee);
    }
    const envelope = stampEnvelope({
      projectId: input.projectId,
      from: input.from,
      to: addressees.map(({ entry }) => ({
        sessionId: entry.sessionId,
        name: entry.name,
        harness: entry.harness,
      })),
      text,
      at: this.now(),
    });
    const senderHarness = this.deps.harnessLabel(input.from.harness);
    const recipients = addressees.map(addressee =>
      this.recipientOf(envelope, addressee, senderHarness)
    );

    // Reserve every recipient's place before the first await. A held
    // message joins the hold queue only in its reserved turn: a later send
    // that saw the dialog first cannot pass an earlier, still logging one.
    const record: MessageRecord = { ...envelope, deliveries: [] };
    const handed: Promise<void>[] = [];
    let ledgerAnswered!: (logged: boolean) => void;
    const logged = new Promise<boolean>(resolve => {
      ledgerAnswered = resolve;
    });
    /** Whether Chatter has this record yet: a delivery change is pushed
     *  only once it has. */
    let announced = false;
    for (const recipient of recipients) {
      const { target, transport } = recipient;
      const state = this.deps.recipients.state(target.ptyId);
      const first: DeliveryResult = this.mustHold(recipient, state)
        ? this.queued(recipient, state)
        : {
            state: 'unknown',
            reason: `Handing it to @${recipient.handle}`,
            adapter: transport.kind,
          };
      handed.push(
        this.inOrder(target.ptyId, async () => {
          if (!(await logged)) return;
          // Neither the state at acceptance nor a state read before waiting
          // for an earlier delivery can authorise a paste now.
          const current = this.deps.recipients.state(target.ptyId);
          if (current === 'ended') {
            await this.ended(record, recipient, announced);
          } else if (this.mustHold(recipient, current)) {
            this.heldQueue(target.ptyId).push({ record, recipient });
            if (first.state !== 'queued')
              await this.update(
                record,
                target.sessionId,
                this.queued(recipient, current),
                announced
              );
          } else {
            await this.deliver(record, recipient, () => announced);
          }
        })
      );
      const event: DeliveryEvent = { ...first, at: this.now() };
      record.deliveries.push({
        sessionId: target.sessionId,
        delivery: event,
        history: [event],
      });
    }

    const append = this.deps.store.append(record);
    const write = await settledWithin(append, this.ledgerMs);
    if (write.status !== 'fulfilled') {
      // Nothing was handed to a door, and nothing will be: what waited
      // behind this message in each recipient's line may go now.
      ledgerAnswered(false);
      // The refusal does not wait for each recipient's line to reach this
      // message: there is nothing in it to hand over.
      this.deps.record('bus.ledger-write-failed', {
        write: 'message',
        reason: writeFailure(write),
        recipients: recipients.length,
      });
      if (write.status === 'timed-out') this.retractIfLogged(record, append);
      else if (write.reason instanceof LedgerTimeout)
        this.retractIfLogged(record, write.reason.completion);
      return refused(
        `Exawatt could not log the message (${
          write.status === 'timed-out'
            ? 'its message log did not answer'
            : String(write.reason)
        })`
      );
    }
    ledgerAnswered(true);
    const announce = () => {
      announced = true;
      this.deps.onRecord?.(this.copy(record));
    };
    const slow = setTimeout(announce, this.slowHandoverMs);
    slow.unref?.();
    // Each is bounded by its door's deadline, so this is too.
    await Promise.all(handed);
    clearTimeout(slow);
    announce();
    return { ok: true, record: this.copy(record) };
  }

  /**
   * A message refused because its log did not answer in time may still land
   * in the ledger later. It was never handed to a door; its record must not
   * go on reading "not confirmed".
   */
  private retractIfLogged(record: MessageRecord, append: Promise<void>): void {
    void append.then(
      () =>
        Promise.all(
          record.deliveries.map(entry =>
            this.update(
              record,
              entry.sessionId,
              {
                state: 'undeliverable',
                reason:
                  'Exawatt did not send it: its message log was not answering',
                adapter: 'bus',
              },
              false
            )
          )
        ),
      () => {}
    );
  }

  /** Where one addressee's copy goes, through which door, as what text. */
  private recipientOf(
    envelope: MessageEnvelope,
    addressee: BusAddressee,
    senderHarness: string
  ): Recipient {
    const target = targetOf(addressee);
    const doors = this.deps.doorsOf(target.harness);
    const kind = envelope.from.kind;
    const transport =
      (kind === 'operator' ? doors.operator : doors.agent) ??
      undeliverableTransport(
        `${this.deps.harnessLabel(target.harness)} takes no ${
          kind === 'operator' ? 'operator' : 'peer'
        } messages through Exawatt yet`
      );
    const reply = this.deps.replyDoorOf(target) ?? NO_RECORDED_REPLY_DOOR;
    return {
      target,
      handle: addressee.entry.handle,
      transport,
      text: deliveredText(
        envelope,
        senderHarness,
        addressee.entry.projectName,
        target.sessionId,
        {
          tool: reply.tool ? BUS_MCP_SEND_TOOL : null,
          commandSandboxed: reply.commandSandboxed,
        }
      ),
    };
  }

  private copy(record: MessageRecord): MessageRecord {
    return {
      ...record,
      to: record.to.map(endpoint => ({ ...endpoint })),
      deliveries: record.deliveries.map(entry => ({
        sessionId: entry.sessionId,
        delivery: { ...entry.delivery },
        history: entry.history.map(event => ({ ...event })),
      })),
    };
  }

  /**
   * Hand one message to its door and answer by the deadline. A transport
   * that throws has failed to deliver; one that never answers has not been
   * heard from. Neither breaks a send or holds the recipient's line.
   */
  private async deliver(
    record: MessageRecord,
    recipient: Recipient,
    announced: () => boolean = () => true
  ): Promise<void> {
    const { transport, target, text } = recipient;
    // Before the door, never after: a door may open the turn as it delivers
    // (a terminal's Enter), and that turn is the sender's, not the operator's.
    const withdraw = this.deps.expectTurn?.(
      target.ptyId,
      busTurnInitiator(record.from),
      transport.midTurn ?? 'joins'
    );
    if (transport.queuedUntilTurnStart)
      this.handingToQueue.set(target.ptyId, {
        ran: this.deps.recipients.state(target.ptyId) === 'running',
        changed: false,
      });
    const door: Promise<DeliveryResult> = (async () =>
      transport.deliver(record, target, {
        ...this.deps.contextFor(target),
        blocked: () => this.deps.recipients.state(target.ptyId) === 'blocked',
        text,
      }))().catch(
      (error: unknown): DeliveryResult => ({
        state: 'unknown',
        reason: `The ${transport.kind} door failed: ${error instanceof Error ? error.message : String(error)}`,
        adapter: transport.kind,
      })
    );
    const answer = await settledWithin(door, this.deliveryMs);
    const pending = this.handingToQueue.get(target.ptyId);
    this.handingToQueue.delete(target.ptyId);
    let result: DeliveryResult;
    if (answer.status === 'fulfilled') {
      result = this.reconcileQueue(
        record,
        recipient,
        answer.value,
        pending?.changed ?? false
      );
    } else {
      // Not delivered and not refused: Exawatt does not know.
      result = {
        state: 'unknown',
        reason: `@${recipient.handle} did not confirm it within ${Math.round(this.deliveryMs / 1000)} s. Check its tab before sending again.`,
        adapter: transport.kind,
      };
      this.deps.record('bus.delivery-timed-out', {
        adapter: transport.kind,
        harness: target.harness,
        deadlineMs: this.deliveryMs,
      });
      // The door may still answer. What it says then is what happened.
      void door.then(late => this.answeredLate(record, recipient, late));
    }
    // A message that never arrived (or may not have) opens no turn: its
    // claim dies with it rather than waiting for some later, unrelated turn.
    if (result.state === 'undeliverable' || result.state === 'unknown')
      withdraw?.();
    await this.update(record, target.sessionId, result, announced());
  }

  /** A door's answer after its deadline: the recipient's next delivery. */
  private async answeredLate(
    record: MessageRecord,
    recipient: Recipient,
    result: DeliveryResult
  ): Promise<void> {
    this.deps.record('bus.delivery-answered-late', {
      adapter: recipient.transport.kind,
      state: result.state,
    });
    // We stopped tracking this handoff at the deadline. A late queue
    // answer cannot claim an unrelated future turn.
    const reconciled = this.reconcileQueue(record, recipient, result, true);
    await this.update(record, recipient.target.sessionId, reconciled);
  }

  /** Arm the turn watcher synchronously with the answer. A start or exit
   * during the ledger write must follow this queue event in the log. */
  private reconcileQueue(
    record: MessageRecord,
    recipient: Recipient,
    result: DeliveryResult,
    ambiguous: boolean
  ): DeliveryResult {
    const { target, transport } = recipient;
    if (result.state !== 'queued' || !transport.queuedUntilTurnStart)
      return result;
    const state = this.deps.recipients.state(target.ptyId);
    if (state === 'ended') return this.noTurn(result.adapter);
    if (ambiguous) {
      this.deps.record('bus.queue-turn-uncertain', { adapter: result.adapter });
      return {
        state: 'unknown',
        reason:
          'The message was queued, but its turn could not be confirmed. Check the tab before sending again.',
        adapter: result.adapter,
      };
    }
    const list = this.awaitingTurn.get(target.ptyId) ?? [];
    list.push({
      record,
      sessionId: target.sessionId,
      ran: state === 'running',
    });
    this.awaitingTurn.set(target.ptyId, list);
    return result;
  }

  private noTurn(adapter: string): DeliveryResult {
    return {
      state: 'unknown',
      reason: 'The Session ended before its next turn started',
      adapter,
    };
  }

  private inOrder<T>(ptyId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(ptyId) ?? Promise.resolve();
    const next = previous.then(work);
    const settled = next.then(
      () => {},
      () => {}
    );
    this.chains.set(ptyId, settled);
    void settled.then(() => {
      if (this.chains.get(ptyId) === settled) this.chains.delete(ptyId);
    });
    return next;
  }

  /**
   * One recipient's delivery moved: in the record now, in the ledger within
   * its deadline, and in Chatter when `announce` says the record is there.
   */
  private async update(
    record: MessageRecord,
    sessionId: string,
    result: DeliveryResult,
    announce = true
  ): Promise<void> {
    const event: DeliveryEvent = { ...result, at: this.now() };
    const entry = entryOf(record, sessionId);
    entry.history.push(event);
    entry.delivery = event;
    const write = await settledWithin(
      this.deps.store.appendDelivery(
        record.projectId,
        record.id,
        sessionId,
        event
      ),
      this.ledgerMs
    );
    if (write.status !== 'fulfilled') {
      // Chatter still shows the change; the ledger on disk is behind it.
      this.deps.record('bus.ledger-write-failed', {
        write: 'delivery',
        reason: writeFailure(write),
        state: event.state,
      });
    }
    if (announce) this.deps.onRecord?.(this.copy(record));
  }

  private settleAwaiting(ptyId: string, turnStarted: boolean): void {
    const list = this.awaitingTurn.get(ptyId);
    if (!list?.length) return;
    const state = this.deps.recipients.state(ptyId);
    const settled = list.filter(item => {
      if (state === 'running') item.ran = true;
      return (
        state === 'ended' || turnStarted || (item.ran && state === 'ready')
      );
    });
    if (!settled.length) return;
    const waiting = list.filter(item => !settled.includes(item));
    if (waiting.length) this.awaitingTurn.set(ptyId, waiting);
    else this.awaitingTurn.delete(ptyId);
    for (const { record, sessionId } of settled) {
      const adapter = entryOf(record, sessionId).delivery.adapter;
      void this.update(
        record,
        sessionId,
        state === 'ended'
          ? this.noTurn(adapter)
          : { state: 'delivered', adapter }
      );
    }
  }

  private mustHold(
    { target, transport }: Recipient,
    state: RecipientState
  ): boolean {
    return (
      transport.holdWhile.length > 0 &&
      (!!this.held.get(target.ptyId)?.length ||
        transport.holdWhile.some(held => held === state))
    );
  }

  private queued(recipient: Recipient, state: RecipientState): DeliveryResult {
    return {
      state: 'queued',
      reason: holdReason(recipient.handle, state),
      adapter: recipient.transport.kind,
    };
  }

  private ended(
    record: MessageRecord,
    recipient: Recipient,
    announce = true
  ): Promise<void> {
    return this.update(
      record,
      recipient.target.sessionId,
      {
        state: 'undeliverable',
        reason: `@${recipient.handle} ended before it could read this`,
        adapter: recipient.transport.kind,
      },
      announce
    );
  }

  /** The recipient's one hold queue, made on first use. */
  private heldQueue(ptyId: string): HeldMessage[] {
    let queue = this.held.get(ptyId);
    if (!queue) {
      queue = [];
      this.held.set(ptyId, queue);
    }
    return queue;
  }

  /** Type every held message its door now allows, in order. */
  private release(ptyId: string): void {
    if (!this.held.get(ptyId)?.length) return;
    void this.inOrder(ptyId, async () => {
      const queue = this.held.get(ptyId);
      while (queue?.length) {
        const { recipient, record } = queue[0];
        const state = this.deps.recipients.state(ptyId);
        if (recipient.transport.holdWhile.some(held => held === state)) break;
        queue.shift();
        if (!queue.length) this.held.delete(ptyId);
        if (state === 'ended') await this.ended(record, recipient);
        else await this.deliver(record, recipient);
      }
    });
  }
}
