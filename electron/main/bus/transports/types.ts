/**
 * What a bus transport plugin is handed (ENG-029 C4, decision `0052`'s
 * plugin boundary).
 *
 * A transport is the one place that knows a mechanism — a socket, a CLI
 * queue, a terminal — and it is declared by the recipient harness's launch
 * descriptor (`messaging` in `harness-registry.ts`). The bus core resolves it
 * from the descriptor and calls `deliver`; it never branches on a harness id.
 */
import type { AgentHarness, MessagingTransport } from '@exawatt/core';
import type { CommandRun } from '../../unattended-command';

/** The live Session a message is for. */
export interface BusTarget {
  /** Durable Session id: the address. */
  sessionId: string;
  /** The running process's id (`pty-3`), for the doors that need it. */
  ptyId: string;
  name: string;
  harness: AgentHarness;
  /** The source's own conversation id, once known. */
  harnessSessionId: string | null;
  cwd: string;
}

/** The recipient's terminal, for the keystroke door. */
export interface TerminalDoor {
  /** True while the recipient's TUI has bracketed paste switched on. */
  bracketedPaste(): boolean;
  /** One write to the PTY. False when it landed nowhere: the Session has
   *  exited (checked at the write itself, not before a wait). */
  write(data: string): boolean;
  /** Resolves once the TUI has answered the last write (its echo went
   *  quiet), or at a bound if it never does. */
  settled(): Promise<void>;
  /** Press Enter, as its own write: the turn this opens is work given to
   *  the Session, started by the message's sender (the operator's own turn
   *  for an operator message, the peer's for a peer's note). */
  submit(): boolean;
}

/** One argument of a source command. A literal is shell-quoted; free text
 *  travels in the environment and is referenced as `"$NAME"`, so no shell's
 *  quoting rules (fish reads `\\` inside single quotes) can alter it. */
export type SourceCommandArg = string | { env: string; value: string };

/** How a source command ended. Only `exited` has an exit status and output;
 *  a run cut off at its deadline says so, and a door must not read that as
 *  the CLI's refusal. */
export type SourceCommandResult = CommandRun;

export interface BusDeliveryContext {
  /** Exactly what the recipient receives: the stamped text for a peer
   *  message, the operator's own words for an operator message. */
  text: string;
  /** Null when the Session has no terminal Exawatt can write to. */
  terminal: TerminalDoor | null;
  /** An operator question may open while the terminal echoes a paste. */
  blocked(): boolean;
  /** Run the source's own CLI the way its launch resolved it: the login
   *  shell, the launch environment, the Session's directory. */
  runSourceCommand(
    executable: string,
    args: readonly SourceCommandArg[]
  ): Promise<SourceCommandResult>;
  /** The environment the Session's source runs with: its login shell's,
   *  resolved in its directory from the launch's own, so a variable set in
   *  a shell startup file is there even when Exawatt was opened from the
   *  Finder. */
  sourceEnvironment(): Promise<Record<string, string | undefined>>;
}

/** What the recipient is doing, from the existing turn truth and its
 *  terminal. `starting`: its TUI has not drawn its input yet, and input
 *  typed then reaches a program still probing its terminal (measured: a
 *  Claude Code tab given keystrokes in its first instant never drew). */
export type RecipientState =
  | 'starting'
  | 'running'
  | 'blocked'
  | 'ready'
  | 'ended';

/** A transport plugin, plus the two facts the core needs to schedule it. */
export interface BusTransport extends MessagingTransport<
  BusTarget,
  BusDeliveryContext
> {
  /** States in which the core holds a message for this door, delivering it
   *  when the recipient leaves them. A door that never answers a dialog
   *  (a socket, a CLI queue) declares none. */
  holdWhile: readonly Exclude<RecipientState, 'ready' | 'ended'>[];
  /** A `queued` result from this door becomes `delivered` when the
   *  recipient's next turn starts (the harness runs it as that turn). */
  queuedUntilTurnStart?: boolean;
  /** What a message this door delivers into a running turn becomes:
   *  `joins` (the harness reads it into that turn, so it opens no turn of its
   *  own) or `next-turn` (the harness runs it after that turn ends). The turn
   *  record attributes the turn it opens accordingly. Absent is `joins`: a
   *  turn nobody can attribute is the operator's, the safe error. */
  midTurn?: 'joins' | 'next-turn';
}
