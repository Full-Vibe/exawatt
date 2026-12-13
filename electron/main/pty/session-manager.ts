import { EventEmitter } from 'events';
import { modelChangeResumeOptions } from './session-model-change';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as pty from 'node-pty';
import { expandTilde, resolveProject } from './project-resolve';
import { ScrollbackStore } from './scrollback-store';
import { randomUUID } from 'crypto';
import { buildHarnessCommand } from './harness-command';
import type { HarnessLaunchWiring } from './harness-command';
import type { LaunchMcpServer } from './launch-mcp';
import { harnessEventChannel } from '../harness-events/channel';
import { HookSettingsStore } from '../harness-events/hook-settings-store';
import {
  harnessCarriesAgentName,
  type AgentDirectoryEntry,
  type AgentNameEnsureResult,
  type AgentNameRecord,
  type AgentNameRequest,
  type AgentRenameResult,
  type SafetyControlSettings,
  DEFAULT_AGENT_PERMISSION_MODE,
} from '@exawatt/core';
import { AgentNameStore } from './agent-name-store';
import {
  SessionHistoryFlushError,
  SessionHistoryStore,
  type SessionHistoryRead,
} from './session-history-store';
import type { DiagnosticRecorder } from '../diagnostics-log';
import { sessionFailureCode } from './session-failure-code';
import { stopProcessGroups } from './process-groups';
import {
  invalidateResumeCandidates,
  listResumeCandidates,
  reconcileResumeIdentities as reconcilePersistedResumeIdentities,
  opencodeSessionAgent,
} from './resume-candidates';
import { ownerOfCodexCandidate } from './codex-identity-match';
import { defaultShell, planLoginShell } from './login-shell';
import { probeHarnessPowerControl } from './harness-power-control';
import { createHarnessPowerLaunch } from './harness-power-launch';
import { OrderedWriteBuffer } from './ordered-write-buffer';
import {
  type AgentHarness,
  type AgentPermissionMode,
  type PtyHarness,
} from './harness-types';
import { harnessDescriptor } from './harness-registry';
import { transcriptLines } from './transcript-lines';
import {
  SessionIdentityStore,
  type SessionIdentityRecord,
} from './session-identity-store';
import type {
  DesktopBridgeArgs,
  PtyCreateOptions,
  PtySessionRecord,
  ReconciledResumeIdentity,
  ResumeIdentityHint,
  SessionModelChange,
} from '@exawatt/core/desktop-bridge';

const OPENCODE_IDENTITY_TIMEOUT_MS = 20_000;

/**
 * How long a start may spend asking whether its source can launch, and then
 * preparing the launch, before it gives up and releases what it holds
 * (BUG-358). The second is shorter than the 30 s a quit waits for starts to
 * settle (`agents-starting` in `shutdown-coordinator.ts`), so a start that
 * hangs has left `creating` before a quit would refuse over it.
 */
const LAUNCH_READINESS_DEADLINE_MS = 30_000;
const LAUNCH_PREPARATION_DEADLINE_MS = 25_000;
/** One small write. Past this the process is not kept waiting on it. */
const IDENTITY_CHECKPOINT_DEADLINE_MS = 10_000;
/** A local stop may leave a slow journal write with the history store. */
const HISTORY_CHECKPOINT_DEADLINE_MS = 2_000;
/** How long typed input is held for the catalog read that precedes it. */
const IDENTITY_BASELINE_DEADLINE_MS = 15_000;

/** What a start was awaiting, named in `session.start-timed-out`. */
type StartStep =
  | 'launch-readiness'
  | 'working-directory'
  | 'login-shell'
  | 'project'
  | 'identity-baseline'
  | 'terminal-history'
  | 'agent-name'
  | 'launch-environment'
  | 'power-control'
  | 'mcp-declaration'
  | 'event-channel';

/**
 * One start, from the ask to a running process or an honest refusal. The
 * deadline reads `step` to say what hung, and sets `abandoned` so that work
 * which resumes after it stops before it can spawn anything.
 */
interface StartAttempt {
  readonly durableSessionId: string;
  readonly harness: PtyHarness;
  step: StartStep;
  abandoned: boolean;
  /** The PTY id the launch's wiring is registered under, once allocated. */
  ptyId: string | null;
  /** The process exists: the start can no longer be abandoned. */
  spawned: boolean;
}

/** Unwinds a start whose deadline already passed. Nobody waits for it. */
class StartAbandoned extends Error {}

type Settled<T> = { timedOut: false; value: T } | { timedOut: true };

/**
 * `work`, or the fact that `ms` passed first. The work is not cancelled (a
 * `stat` on a dead mount cannot be); it is no longer waited for, and a
 * timeout is its own answer the caller has to handle.
 */
function settledWithin<T>(work: Promise<T>, ms: number): Promise<Settled<T>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve({ timedOut: true }), ms);
    work.then(
      value => {
        clearTimeout(timer);
        resolve({ timedOut: false, value });
      },
      error => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/**
 * PTY session manager — the terminal-hosting boundary (decision 0005).
 *
 * Owns one real pseudo-terminal per session in the Electron main process.
 * The product gesture upstream is "launch an agent" of a harness type; here
 * that resolves to spawning the harness CLI through the user's login shell
 * (GUI apps get a minimal PATH — the login shell restores brew/nvm/etc.).
 *
 * This interface (ensureRunning/write/resize/stop/list/serialize) is
 * deliberately the ONLY surface the UI sees, so a detachable backend
 * (tmux-style or a standalone daemon) can replace the in-process owner later
 * without UI changes.
 */

export type { AgentHarness, AgentPermissionMode, PtyHarness };

/** How `ensureRunning` answered: it started the process, joined the start
 *  already under way, or found the process running. */
interface EnsuredSession {
  session: PtySessionRecord;
  answer: 'started' | 'joined' | 'running';
}

/** A signal number as this platform names it; numbering differs between
 *  macOS and Linux past the common few, so the name is resolved here. */
function exitSignalName(signal: number): string {
  const entry = Object.entries(os.constants.signals).find(
    ([, value]) => value === signal
  );
  return entry ? entry[0] : `signal ${signal}`;
}

interface Session {
  launchOptions: PtyCreateOptions;
  proc: pty.IPty;
  info: PtySessionRecord;
  /** Real path used only for provider identity matching. Keep info.cwd as the
   * operator-entered path for display/persistence, but do not let macOS's
   * /var → /private/var alias make one launch look like two directories. */
  codexIdentityCwd: string;
  codexTrustAccepted: boolean;
  codexIdentityStarted: boolean;
  /** Provider catalog snapshot taken before Codex starts. Reusing this
   * launch boundary is what makes later identity attachment deterministic. */
  codexIdentityBaseline: Set<string> | null;
  /** When the provider was asked to establish this conversation. A delayed
   * first prompt must not be compared with the older PTY process timestamp. */
  codexIdentityBoundaryAt: number;
  codexInput: OrderedWriteBuffer;
  /** OpenCode creates identity on the first submitted turn, not TUI launch. */
  opencodeIdentityStarted: boolean;
  opencodeIdentityBaseline: Set<string> | null;
  opencodeIdentityBoundaryAt: number;
  opencodeInput: OrderedWriteBuffer;
  /** Collision-resistant source-owned marker persisted on the first OpenCode
   * user message and used to prove the provider session belongs to this PTY. */
  opencodeLaunchAgentName: string | null;
  identityShell: string;
  /** The composer's first task, kept for goal-oriented context summaries
   *  (D18): the operator's own words are the best statement of the goal. */
  initialTask?: string;
  /**
   * Exawatt itself is ending this process (Pause, a model change, Close,
   * quit). Only main knows that: the signal `stopProcessGroups` sends
   * (SIGHUP, escalating to SIGKILL) arrives in the exit event exactly as a
   * foreign kill would, so the exit record must be told which one it is.
   * Set by `stopProcesses` alone, and cleared by it when the stop fails: a
   * process that outlived a failed stop and dies later did not stop cleanly.
   */
  stopRequested?: boolean;
}

/**
 * What a launch adds to its Session's environment beyond Exawatt's own, so a
 * capability can reach the processes an Agent runs without the session
 * manager knowing what it is (ENG-029 C4: the bus's port, token, address and
 * the `exawatt` executable). `release` runs when the Session's process ends.
 */
interface LaunchEnvironmentExtension {
  env: Record<string, string>;
  /** Directories put in front of the inherited PATH. */
  pathPrepend: readonly string[];
  /** An MCP server offered to the launch, handed over through the harness's
   *  own per-launch binding when it declares one (the bus's MCP door). */
  mcpServer?: LaunchMcpServer | null;
  /** Told once the launch's MCP declaration is settled: whether the server
   *  actually reached the launch (a declaration that cannot be written
   *  launches without it). */
  declared?(outcome: { mcpServer: boolean }): void;
  release(): void;
}

type LaunchEnvironmentProvider = (launch: {
  id: string;
  durableSessionId: string;
  harness: PtyHarness;
  /** The permission mode the launch applies (its default included). */
  permissionMode: AgentPermissionMode;
}) => Promise<LaunchEnvironmentExtension | null>;

/** Who made the bytes a `data` event carries (`PtySessionManager.deliver`). */
export type PtyDataOrigin = 'process' | 'exawatt';

export class PtySessionManager extends EventEmitter {
  private sessions = new Map<string, Session>();
  /** Bounded 4 MB per session; late panes replay text and S4 reads visit deltas. */
  private scrollback = new ScrollbackStore();
  private history: SessionHistoryStore | null = null;
  private identities: SessionIdentityStore | null = null;
  private agentNames: AgentNameStore | null = null;
  private hookSettings: HookSettingsStore | null = null;
  private nextId = 1;
  private acceptingCreates = true;
  private creating = 0;
  /** `settleStarts` callers, released when `creating` returns to zero. */
  private readonly startsSettled = new Set<() => void>();
  /** The start under way for each durable Session; a second ask joins it. */
  private readonly starts = new Map<string, Promise<PtySessionRecord>>();
  private sessionOperations = new Set<string>();
  private claimedCodexIds = new Set<string>();
  private claimedOpencodeIds = new Set<string>();
  private pendingProviderIdentities = new Set<Promise<void>>();
  private pendingProviderIdentityBySession = new Map<string, Promise<void>>();
  private productName = 'Exawatt Community';
  /** ENG-044: the safety controls a launch carries, read at each launch. */
  private safetyControls: () => SafetyControlSettings = () => ({});
  private launchEnvironmentProvider: LaunchEnvironmentProvider | null = null;
  private launchEnvironmentReleases = new Map<string, () => void>();
  /** `logs/main.jsonl`. A no-op until main wires it, and in tests. */
  private record: DiagnosticRecorder = () => {};

  /** Where a Session's failures are recorded (BUG-358): the packaged app
   *  keeps no console. */
  setDiagnostics(record: DiagnosticRecorder): void {
    this.record = record;
  }

  /** Install the one provider every later launch's environment consults. */
  setLaunchEnvironmentProvider(
    provider: LaunchEnvironmentProvider | null
  ): void {
    this.launchEnvironmentProvider = provider;
  }

  /** A provider that fails launches the Session without its extension: a
   *  Session must never fail to start because Exawatt wanted to add to it. */
  private async extendLaunchEnvironment(
    id: string,
    durableSessionId: string,
    harness: PtyHarness,
    permissionMode: AgentPermissionMode
  ): Promise<LaunchEnvironmentExtension | null> {
    const provider = this.launchEnvironmentProvider;
    if (!provider) return null;
    try {
      const extension = await provider({
        id,
        durableSessionId,
        harness,
        permissionMode,
      });
      if (extension) this.launchEnvironmentReleases.set(id, extension.release);
      return extension;
    } catch (error) {
      this.record('session.launch-degraded', {
        sessionId: durableSessionId,
        harness,
        without: 'environment-extension',
        code: sessionFailureCode(error),
      });
      return null;
    }
  }

  setProductName(productName: string): void {
    if (!productName.trim()) throw new Error('Product name is required');
    this.productName = productName;
  }

  setSafetyControls(read: () => SafetyControlSettings): void {
    this.safetyControls = read;
  }

  /** The root process of every live Session: no agent's command may take
   *  down its own Session or another's (ENG-044). */
  sessionProcessIds(): number[] {
    return [...this.sessions.values()].map(session => session.proc.pid);
  }

  /** One live Session's root process: the command an agent runs descends
   *  from it (ENG-044). */
  sessionProcessId(id: string): number | null {
    return this.sessions.get(id)?.proc.pid ?? null;
  }

  async configurePersistence(root: string): Promise<void> {
    this.history = new SessionHistoryStore(root, undefined, (event, fields) =>
      this.record(event, fields)
    );
    this.identities = new SessionIdentityStore(
      path.join(path.dirname(root), 'session-identities.json')
    );
    this.agentNames = new AgentNameStore(
      path.join(path.dirname(root), 'agent-names.json')
    );
    this.hookSettings = new HookSettingsStore(
      path.join(path.dirname(root), 'harness-events')
    );
    await Promise.all([
      this.history.initialize(),
      this.identities.initialize(),
      this.agentNames.initialize(),
      this.hookSettings.initialize(),
    ]);
  }

  /**
   * Subscribe one launch to the harness event channel (ENG-023).
   *
   * Every failure here is silent by design: an unbindable port, an unwritable
   * settings file, or a source with no push mechanism all mean the Session
   * launches normally and simply reports no delegation. A Session must never
   * fail to start because Exawatt wanted to watch it.
   */
  private async subscribeToEventChannel(
    id: string,
    harness: PtyHarness,
    harnessSessionId: string | null,
    permissionMode: AgentPermissionMode
  ): Promise<HarnessLaunchWiring> {
    if (harness === 'shell') return {};
    const descriptor = harnessDescriptor(harness);
    const channel = descriptor.eventChannel;
    if (!channel || !this.hookSettings) return {};
    if (!(await harnessEventChannel.start())) return {};
    const { normalize, sessionIdOf } = channel;
    const registration = harnessEventChannel.register(
      id,
      sessionIdOf && (harnessSessionId || channel.learnsSessionId)
        ? (payload, at) => {
            const reported = sessionIdOf(payload);
            // The Session's identity as of THIS payload: known before spawn
            // for a resume or an allocated id, or learned from the first
            // payload of a source that names its own.
            const own =
              this.sessions.get(id)?.info.harnessSessionId ?? harnessSessionId;
            if (own) return reported === own ? normalize(payload, at) : null;
            if (!reported || !channel.learnsSessionId) return null;
            this.learnHarnessIdentity(id, reported);
            return normalize(payload, at);
          }
        : normalize
    );
    if (!registration) return {};
    // A document that cannot be built launches the Agent unsubscribed, the
    // same as a channel that failed to start: status then comes from the
    // terminal, and the launch itself never fails over observation.
    let document: string;
    try {
      document = channel.settings(
        registration.port,
        registration.token,
        this.safetyControls(),
        { permissionMode }
      );
    } catch (error) {
      this.record('session.launch-degraded', {
        ptyId: id,
        harness,
        without: 'event-channel',
        code: sessionFailureCode(error),
      });
      harnessEventChannel.release(id);
      return {};
    }
    const settingsPath =
      channel.document?.kind === 'directory'
        ? await this.hookSettings.writeDirectory(
            id,
            channel.document.file,
            document
          )
        : await this.hookSettings.write(id, document);
    if (!settingsPath) {
      harnessEventChannel.release(id);
      return {};
    }
    return { eventChannelSettingsPath: settingsPath };
  }

  /**
   * Bind the identity a source reported in its first hook payload (Antigravity
   * names its conversation in every payload and offers no flag to allocate
   * one). Exact resume depends on it, so it is remembered the moment it is
   * known. A malformed id is dropped: a resume argv is built from this value.
   */
  private learnHarnessIdentity(id: string, harnessSessionId: string): void {
    const session = this.sessions.get(id);
    if (!session || session.info.exited || session.info.harnessSessionId)
      return;
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(harnessSessionId)) return;
    const info = session.info;
    info.harnessSessionId = harnessSessionId;
    void this.rememberIdentity(info).then(() => {
      if (!this.sessions.has(id)) return;
      this.emit('identity', info.id, info.durableSessionId, harnessSessionId);
      this.emit('session', { ...info });
    });
  }

  /**
   * Write the launch's MCP declaration where the harness's binding reads it
   * (ENG-029 B2). Silent like the event channel: a declaration that cannot
   * be written launches the Agent without the MCP door, never not at all.
   */
  private async declareLaunchMcp(
    id: string,
    harness: PtyHarness,
    server: LaunchMcpServer | null | undefined
  ): Promise<HarnessLaunchWiring['mcp']> {
    if (harness === 'shell' || !server) return undefined;
    const binding = harnessDescriptor(harness).messaging.outbound.mcp;
    if (!binding) return undefined;
    if (binding.kind === 'arguments') return { server };
    if (!this.hookSettings) return undefined;
    try {
      const document = binding.settings(server);
      const documentPath =
        binding.kind === 'directory'
          ? await this.hookSettings.writeDirectory(id, binding.file, document)
          : await this.hookSettings.write(id, document, 'mcp');
      return documentPath ? { server, documentPath } : undefined;
    } catch (error) {
      this.record('session.launch-degraded', {
        ptyId: id,
        harness,
        without: 'mcp-server',
        code: sessionFailureCode(error),
      });
      return undefined;
    }
  }

  /** Drop one Session's ephemeral event configuration files. */
  private cleanupHarnessWiring(id: string): void {
    harnessEventChannel.release(id);
    void this.hookSettings?.remove(id);
    const release = this.launchEnvironmentReleases.get(id);
    this.launchEnvironmentReleases.delete(id);
    release?.();
  }

  pauseCreates(): void {
    this.acceptingCreates = false;
  }

  resumeCreates(): void {
    this.acceptingCreates = true;
  }

  /**
   * Make one durable Session's process run (BUG-305). Main owns that
   * process, so asking again is answered, never refused: the live record
   * when it already runs, the start already under way when one is, and
   * otherwise a new start. A window that missed a start (a reload during a
   * long resume, a second window) asks for a Session it believes is paused
   * and gets the process main is running.
   *
   * `prepare` runs only for a new start, inside it, so an ask that arrives
   * while it runs joins the start instead of preparing a second one. A
   * Session mid-operation (pause, close, model change) is still refused:
   * its process is changing hands, and the operation's own answer says how.
   */
  async ensureRunning(
    options: PtyCreateOptions,
    prepare?: () => Promise<void>
  ): Promise<EnsuredSession> {
    const durableSessionId =
      options.durableSessionId ?? `session-${randomUUID()}`;
    if (this.sessionOperations.has(durableSessionId)) {
      throw new Error('This Session already has an operation in progress');
    }
    const live = this.liveSession(durableSessionId);
    if (live) return { session: { ...live.info }, answer: 'running' };
    const starting = this.starts.get(durableSessionId);
    if (starting) return { session: await starting, answer: 'joined' };
    if (!this.acceptingCreates) {
      throw new Error(`${this.productName} is stopping Sessions`);
    }
    return {
      session: await this.start(options, durableSessionId, prepare),
      answer: 'started',
    };
  }

  private liveSession(durableSessionId: string): Session | undefined {
    for (const session of this.sessions.values()) {
      if (
        session.info.durableSessionId === durableSessionId &&
        !session.info.exited
      )
        return session;
    }
    return undefined;
  }

  /**
   * The one start path, and the one owner of what a start holds (BUG-358).
   *
   * Registered synchronously, before its first await, so every later ask for
   * this durable Session finds it and joins it; a second process for one
   * Session cannot begin. That `starts` entry also makes pause, close and a
   * model change wait, and the start's place in `creating` makes a quit
   * wait. Both are released in one place, the `finally` below, which runs
   * when the start settles or when a phase passes its deadline, whichever
   * comes first. Neither depends on anything the start awaits returning.
   */
  private start(
    options: PtyCreateOptions,
    durableSessionId: string,
    prepare?: () => Promise<void>
  ): Promise<PtySessionRecord> {
    const attempt: StartAttempt = {
      durableSessionId,
      harness: options.harness,
      step: 'launch-readiness',
      abandoned: false,
      ptyId: null,
      spawned: false,
    };
    let creating = false;
    const started: Promise<PtySessionRecord> = (async () => {
      await this.withinStartDeadline(
        attempt,
        LAUNCH_READINESS_DEADLINE_MS,
        async () => {
          await prepare?.();
        }
      );
      if (!this.acceptingCreates) {
        throw new Error(`${this.productName} is stopping Sessions`);
      }
      this.creating += 1;
      creating = true;
      return await this.withinStartDeadline(
        attempt,
        LAUNCH_PREPARATION_DEADLINE_MS,
        () => this.createUnlocked(options, durableSessionId, attempt)
      );
    })().finally(() => {
      if (this.starts.get(durableSessionId) === started)
        this.starts.delete(durableSessionId);
      if (!creating) return;
      this.creating -= 1;
      if (this.creating === 0) {
        const waiting = Array.from(this.startsSettled);
        this.startsSettled.clear();
        for (const settled of waiting) settled();
      }
    });
    this.starts.set(durableSessionId, started);
    return started;
  }

  /**
   * One phase of a start, with its deadline. Past it the start is abandoned:
   * what it registered for the launch is released, the step it was awaiting
   * is recorded, and the caller is told. The Session is exactly as it was
   * before the ask (paused, or not yet started), so asking again starts it.
   *
   * A process that already exists is never abandoned. What follows the
   * spawn is bounded on its own, and the start answers with the record.
   */
  private async withinStartDeadline<T>(
    attempt: StartAttempt,
    deadlineMs: number,
    work: () => Promise<T>
  ): Promise<T> {
    const running = work().catch((error: unknown) => {
      if (!attempt.abandoned) {
        this.record('session.start-failed', {
          sessionId: attempt.durableSessionId,
          harness: attempt.harness,
          step: attempt.step,
          code: sessionFailureCode(error),
        });
      }
      this.releaseUnspawned(attempt);
      throw error;
    });
    const outcome = await settledWithin(running, deadlineMs);
    if (!outcome.timedOut) return outcome.value;
    if (attempt.spawned) return running;
    attempt.abandoned = true;
    this.releaseUnspawned(attempt);
    this.record('session.start-timed-out', {
      sessionId: attempt.durableSessionId,
      harness: attempt.harness,
      step: attempt.step,
      deadlineMs,
    });
    throw new Error(
      attempt.step === 'working-directory'
        ? 'The working directory is not responding. Check that the folder is reachable, then start the agent again.'
        : 'The agent took too long to start. Start it again.'
    );
  }

  /** A launch that will not happen gives back what it registered: its event
   *  channel, its settings files, its environment extension. */
  private releaseUnspawned(attempt: StartAttempt): void {
    if (attempt.ptyId && !attempt.spawned)
      this.cleanupHarnessWiring(attempt.ptyId);
  }

  // async: cwd validation and shell resolution do I/O — a stat on a dead
  // network mount must hang a threadpool worker, never the main event loop
  private async createUnlocked(
    options: PtyCreateOptions,
    durableSessionId: string,
    attempt: StartAttempt
  ): Promise<PtySessionRecord> {
    // Every await before the spawn goes through here. It names the step for
    // the deadline's record, and it stops a start whose deadline passed
    // while the step was awaited: the caller already has its answer and the
    // holds are released, so nothing after this point may happen.
    const step = async <T>(
      name: StartStep,
      work: () => Promise<T>
    ): Promise<T> => {
      attempt.step = name;
      const value = await work();
      if (attempt.abandoned) throw new StartAbandoned();
      return value;
    };
    const cwd = expandTilde((options.cwd || '').trim()) || os.homedir();
    // fail loudly BEFORE spawning: node-pty with a bad cwd dies instantly
    // with no output, which reads as "the harness is broken"
    let stat: fs.Stats;
    try {
      stat = await step('working-directory', () => fs.promises.stat(cwd));
    } catch (error) {
      if (error instanceof StartAbandoned) throw error;
      const code = sessionFailureCode(error);
      throw Object.assign(
        new Error(
          code === 'ENOENT'
            ? `Working directory does not exist: ${cwd}`
            : 'Check access to the working directory, then start the agent again.'
        ),
        { code }
      );
    }
    if (!stat.isDirectory()) {
      throw new Error(`Not a directory: ${cwd}`);
    }
    const canonicalCwd = await step('working-directory', () =>
      fs.promises.realpath(cwd).catch(() => path.resolve(cwd))
    );
    const cols = options.cols ?? 80;
    const rows = options.rows ?? 24;
    // Resolved once: the launch command, the event channel, the environment
    // and the Session's own record all carry the same mode (BUG-331).
    const permissionMode =
      options.permissionMode ?? DEFAULT_AGENT_PERMISSION_MODE;
    const shell = await step('login-shell', () => defaultShell());
    const project = await step('project', () => resolveProject(cwd));
    let codexIdentityBaseline: Set<string> | null = null;
    if (options.harness === 'codex' && !options.resumeSessionId) {
      try {
        invalidateResumeCandidates('codex', cwd);
        codexIdentityBaseline = new Set(
          (
            await step('identity-baseline', () =>
              listResumeCandidates('codex', cwd)
            )
          ).map(candidate => candidate.id)
        );
      } catch (error) {
        if (error instanceof StartAbandoned) throw error;
        this.record('session.launch-degraded', {
          sessionId: durableSessionId,
          harness: options.harness,
          without: 'identity-baseline',
          code: sessionFailureCode(error),
        });
        // The launch-time and nearest-owner constraints below still provide a
        // conservative boundary if the preflight scan was temporarily
        // unavailable. An empty baseline is safer than abandoning identity
        // capture for a composer-launched task that may receive no later input.
        codexIdentityBaseline = new Set();
      }
    }
    let opencodeIdentityBaseline: Set<string> | null = null;
    if (
      options.harness === 'opencode' &&
      !options.resumeSessionId &&
      options.initialPrompt
    ) {
      try {
        opencodeIdentityBaseline = new Set(
          (
            await step('identity-baseline', () =>
              listResumeCandidates('opencode', cwd, undefined, shell)
            )
          ).map(candidate => candidate.id)
        );
      } catch (error) {
        if (error instanceof StartAbandoned) throw error;
        // A transient pre-spawn catalog read (e.g. shell startup noise ahead
        // of the JSON on stdout) must not abort the whole launch. Leaving
        // this `null` defers the snapshot to `beginOpencodeIdentityCapture`,
        // which already retries it post-spawn and degrades gracefully -
        // discarding the buffered turn with an inline "try again" notice -
        // instead of losing the PTY session outright.
        this.record('session.launch-degraded', {
          sessionId: durableSessionId,
          harness: options.harness,
          without: 'identity-baseline',
          code: sessionFailureCode(error),
        });
      }
    }
    const id = `pty-${this.nextId++}`;
    attempt.ptyId = id;
    // A Session that already ran in this process keeps its scrollback in
    // memory, and memory is ahead of disk by whatever the last flush had not
    // reached (BUG-358: a resume used to read disk back over it and lose
    // that tail). Disk is read only when there is nothing in memory.
    const retained: SessionHistoryRead | null =
      this.scrollback.window(durableSessionId) || !this.history
        ? null
        : await step('terminal-history', () =>
            this.history!.load(durableSessionId)
          );
    const harnessSessionId =
      options.harness !== 'shell' &&
      harnessDescriptor(options.harness).allocatesFreshSessionId
        ? (options.resumeSessionId ?? randomUUID())
        : (options.resumeSessionId ?? null);
    // The Agent's name (ENG-029 C4): dealt at its first launch and the same
    // on every relaunch and resume, because it is keyed by the durable
    // Session. Known before spawn, so the launch can carry it.
    const agentName = await step('agent-name', () =>
      this.nameAgent(
        { durableSessionId, harness: options.harness },
        options.projectKey?.trim() || null,
        project.projectDir
      )
    );
    const testHarnessExecutable =
      process.env.EXAWATT_TEST === '1' &&
      process.env.EXAWATT_TEST_HARNESS_BIN &&
      path.isAbsolute(process.env.EXAWATT_TEST_HARNESS_BIN)
        ? path.join(
            process.env.EXAWATT_TEST_HARNESS_BIN,
            // The fixture bin is keyed by the source's binary name, as the
            // registry's own lookup is (`agy` for Antigravity).
            options.harness === 'shell'
              ? options.harness
              : harnessDescriptor(options.harness).source.executable
          )
        : undefined;

    const extension = await step('launch-environment', () =>
      this.extendLaunchEnvironment(
        id,
        durableSessionId,
        options.harness,
        permissionMode
      )
    );
    const launchEnvironment = {
      ...process.env,
      ...extension?.env,
      ...(extension?.pathPrepend.length
        ? {
            PATH: [...extension.pathPrepend, process.env.PATH ?? '']
              .filter(Boolean)
              .join(path.delimiter),
          }
        : {}),
      SHELL: shell,
      TERM_PROGRAM: this.productName,
    };
    const powerCandidate = await step('power-control', () =>
      probeHarnessPowerControl({
        harness: options.harness,
        shell,
        cwd,
        executable: testHarnessExecutable,
        env: launchEnvironment,
      })
    );
    const launchExecutable =
      powerCandidate.state === 'applied-at-launch'
        ? powerCandidate.executable
        : testHarnessExecutable;

    // plain shell: interactive login shell. Harness: run its CLI through the
    // login shell so PATH (homebrew, nvm, ...) resolves like the user's
    // terminal; when the CLI exits the session ends. A resume command always
    // names one exact provider conversation; recency is never identity.
    // Subscribing before spawn is what makes the very first delegated child
    // observable; a channel joined after launch would miss it.
    const opencodeLaunchAgentName =
      options.harness === 'opencode' ? `exawatt-${randomUUID()}` : null;
    const mcp = await step('mcp-declaration', () =>
      this.declareLaunchMcp(id, options.harness, extension?.mcpServer)
    );
    try {
      extension?.declared?.({ mcpServer: !!mcp });
    } catch (error) {
      this.record('session.launch-degraded', {
        sessionId: durableSessionId,
        harness: options.harness,
        without: 'environment-extension-declaration',
        code: sessionFailureCode(error),
      });
    }
    const wiring = {
      ...(await step('event-channel', () =>
        this.subscribeToEventChannel(
          id,
          options.harness,
          harnessSessionId,
          permissionMode
        )
      )),
      ...(mcp ? { mcp } : {}),
      ...(opencodeLaunchAgentName
        ? { launchAgentName: opencodeLaunchAgentName }
        : {}),
      // Resolved, not realpath'd: the operator-entered path is what the
      // Session displays and what a source keys its own record on, but a
      // relative entry must never reach an argv.
      cwd: path.resolve(cwd),
    };
    let proc: pty.IPty;
    let powerLaunch: ReturnType<typeof createHarnessPowerLaunch> | null = null;
    try {
      const ordinaryCommand =
        options.harness === 'shell'
          ? null
          : buildHarnessCommand(
              options.harness,
              harnessSessionId,
              !!options.resumeSessionId,
              testHarnessExecutable,
              options.initialPrompt,
              permissionMode,
              options.model,
              options.effort,
              wiring
            );
      powerLaunch =
        options.harness !== 'shell' &&
        powerCandidate.state === 'applied-at-launch'
          ? createHarnessPowerLaunch({
              shell,
              sourceExecutable: harnessDescriptor(options.harness).source
                .executable,
              candidate: powerCandidate,
              explicitExecutable: testHarnessExecutable,
              ordinaryCommand: ordinaryCommand!,
              controlledCommand: buildHarnessCommand(
                options.harness,
                harnessSessionId,
                !!options.resumeSessionId,
                launchExecutable,
                options.initialPrompt,
                permissionMode,
                options.model,
                options.effort,
                { ...wiring, powerControl: powerCandidate }
              ),
            })
          : null;
      // Startup runs outside the Project. The guard resolves the source in
      // this actual terminal shell before opting out of source-owned sleep.
      const plan = planLoginShell(shell, {
        command: powerLaunch?.command ?? ordinaryCommand,
        directory: cwd,
      });

      proc = pty.spawn(shell, plan.args, {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: plan.cwd,
        // Probes and the process must see the same shell startup environment.
        env: launchEnvironment as Record<string, string>,
      });
    } catch (error) {
      this.cleanupHarnessWiring(id);
      throw error;
    }
    // From here the start cannot be abandoned: a process exists, and the
    // rest of this function runs without awaiting anything unbounded.
    attempt.spawned = true;

    const info: PtySessionRecord = {
      id,
      durableSessionId,
      harness: options.harness,
      title: options.title || options.harness,
      agentName,
      roadmapItemId: options.roadmapItemId ?? null,
      projectDir: project.projectDir,
      projectName: project.projectName,
      cwd,
      cols,
      rows,
      startedAt: Date.now(),
      exited: false,
      exitCode: null,
      exitSignal: null,
      lastDataAt: Date.now(),
      harnessSessionId,
      launchModel: options.model,
      launchEffort: options.effort,
      ...(options.harness === 'shell'
        ? {}
        : { launchPermissionMode: permissionMode }),
      powerControl: powerLaunch?.initialPowerControl ?? powerCandidate,
    };

    const statedTask =
      options.initialPrompt?.trim() || options.statedTask?.trim();
    // Only an ended record can be here: `start` admits one start per durable
    // Session and `ensureRunning` answers a live one before starting. It is
    // replaced only now, so a start that failed or timed out left it alone.
    const ended = Array.from(this.sessions.entries()).find(
      ([, session]) => session.info.durableSessionId === durableSessionId
    );
    if (ended) this.sessions.delete(ended[0]);
    if (retained?.status === 'ok') {
      this.scrollback.seed(durableSessionId, retained.text, retained.cursor);
    }
    this.sessions.set(id, {
      launchOptions: { ...options },
      proc,
      info,
      codexIdentityCwd: canonicalCwd,
      codexTrustAccepted: false,
      codexIdentityStarted: false,
      codexIdentityBaseline,
      codexIdentityBoundaryAt: info.startedAt,
      codexInput: new OrderedWriteBuffer(),
      opencodeIdentityStarted: false,
      opencodeIdentityBaseline,
      opencodeIdentityBoundaryAt: info.startedAt,
      opencodeInput: new OrderedWriteBuffer(),
      opencodeLaunchAgentName,
      identityShell: shell,
      ...(statedTask ? { initialTask: statedTask } : {}),
    });

    // Synchronous custody boundary: durable operator state is restored before
    // any source observer or PTY callback can publish new evidence.
    this.emit('created', { ...info });

    if (retained?.status === 'unreadable') {
      // An empty terminal would say this tab never printed anything. The
      // store has recorded the cause and keeps the bytes it could not read.
      this.appendBuffer(
        id,
        '\x1b[38;5;244m[exawatt] Earlier output for this tab could not be ' +
          'read. The file was kept.\x1b[0m\r\n\r\n'
      );
    }
    if (options.resumeSessionId && options.harness !== 'shell') {
      this.appendBuffer(
        id,
        `\x1b[38;5;244m[exawatt] resuming exact ${options.harness} ` +
          `conversation ${options.resumeSessionId}\x1b[0m\r\n\r\n`
      );
    }

    proc.onData(rawData => {
      const received = powerLaunch?.consume(rawData);
      if (received?.powerControl && !info.exited && this.sessions.has(id)) {
        info.powerControl = received.powerControl;
        this.emit('session', { ...info });
      }
      const data = received?.data ?? rawData;
      if (!data) return;
      info.lastDataAt = Date.now();
      this.deliver(id, data, 'process');
    });
    proc.onExit(({ exitCode, signal }) => {
      // `stopAll` records its own stops and drops the records before this
      // arrives (process death is asynchronous): never resurrect a dropped
      // buffer or record one end twice
      const owner = this.sessions.get(id);
      if (!owner || owner.info.exited) return;
      // Bytes the power-launch reader held back as a possible marker, released
      // at exit: the process wrote them earlier, so they are no evidence that
      // it is writing now.
      const pendingOutput = powerLaunch?.flush();
      if (pendingOutput) this.deliver(id, pendingOutput, 'exawatt');
      this.recordExit(id, owner, exitCode, signal);
    });

    const session = this.sessions.get(id)!;
    if (harnessSessionId && options.harness !== 'shell') {
      await this.rememberIdentity(info);
    } else if (options.harness === 'codex') {
      // Codex creates its provider identity at launch. Capture from the
      // pre-spawn catalog boundary even when the composer supplied the first
      // task as a CLI argument and no later terminal write ever occurs.
      session.codexIdentityStarted = true;
      invalidateResumeCandidates('codex', cwd);
      this.beginCodexIdentityCapture(session);
    } else if (options.harness === 'opencode' && options.initialPrompt) {
      // `--prompt` submits before the PTY can receive a later write. Capture
      // against the pre-spawn baseline so the exact source id is not lost.
      session.opencodeIdentityStarted = true;
      session.opencodeIdentityBoundaryAt = info.startedAt;
      this.beginOpencodeIdentityCapture(session);
    }

    // Source observers need one lifecycle boundary for exact resumes whose
    // provider identity was known before spawn. Fresh Codex launches attach
    // later through the existing `identity` event.
    this.emit('session', { ...info });
    return { ...info };
  }

  /**
   * The one place a process's end is recorded: the exit record, the marker in
   * the buffer, its harness wiring retired, and `exit` to every listener.
   * node-pty's own exit event lands here, and so does `stopAll` for each
   * process it stopped, before it drops the record: that event arrives on a
   * later turn, by which time the record is gone, so quit's exits were never
   * recorded at all.
   */
  private recordExit(
    id: string,
    owner: Session,
    exitCode: number,
    signal: number | undefined
  ): void {
    const info = owner.info;
    const durableSessionId = info.durableSessionId;
    info.exited = true;
    if (owner.stopRequested) {
      // Exawatt's own stop is a clean stop, whatever the process reported:
      // zsh and fish die by the SIGHUP we send, a shell that traps it exits
      // 129, and a straggler is SIGKILLed. Recording that as a signal death
      // painted every Pause, model change and quit as a fault.
      info.exitCode = 0;
      info.exitSignal = null;
    } else {
      info.exitCode = exitCode;
      // node-pty reports a signalled death as exit code 0 PLUS the signal
      // (`pty.cc`: WIFSIGNALED sets only `signal_code`). Keeping only the
      // code recorded an OOM kill as a clean exit (BUG-186).
      info.exitSignal = signal ? exitSignalName(signal) : null;
    }
    // the marker goes through the BUFFER (not just live listeners) so a
    // pane attaching after a fast death still shows what happened
    const marker = `\r\n\x1b[38;5;244m[session ${
      owner.stopRequested
        ? 'stopped'
        : info.exitSignal
          ? `ended by ${info.exitSignal}`
          : `exited ${exitCode}`
    }]\x1b[0m\r\n`;
    this.deliver(id, marker, 'exawatt');
    // A dead process cannot report anything else, and its token is now
    // worthless — retire both before anyone can reuse the id.
    this.cleanupHarnessWiring(id);
    this.emit(
      'exit',
      id,
      info.exitCode,
      durableSessionId,
      info.exitSignal,
      !!owner.stopRequested
    );
  }

  private async rememberIdentity(info: PtySessionRecord): Promise<void> {
    if (info.harness === 'shell' || !info.harnessSessionId) return;
    if (!this.identities) return;
    try {
      const saved = await settledWithin(
        this.identities.remember({
          durableSessionId: info.durableSessionId,
          harness: info.harness,
          harnessSessionId: info.harnessSessionId,
          cwd: info.cwd,
        }),
        IDENTITY_CHECKPOINT_DEADLINE_MS
      );
      if (saved.timedOut) {
        // The process is live and a start may be waiting on this write.
        this.record('session.identity-checkpoint-timed-out', {
          sessionId: info.durableSessionId,
          harness: info.harness,
          deadlineMs: IDENTITY_CHECKPOINT_DEADLINE_MS,
        });
      }
    } catch (error) {
      // The provider process is already live. Do not turn a transient disk
      // error into a false launch failure (and an orphaned, invisible Agent);
      // the identity store remains dirty and the shutdown checkpoint retries.
      this.record('session.identity-checkpoint-failed', {
        sessionId: info.durableSessionId,
        harness: info.harness,
        code: sessionFailureCode(error),
      });
    }
  }

  private async captureCodexIdentity(
    info: PtySessionRecord,
    before: Set<string>,
    submittedAt = info.startedAt
  ): Promise<void> {
    const deadline = Date.now() + 15_000;
    let retryDelayMs = 100;
    while (
      Date.now() < deadline &&
      this.sessions.has(info.id) &&
      !info.harnessSessionId
    ) {
      invalidateResumeCandidates('codex', info.cwd);
      const candidates = await listResumeCandidates('codex', info.cwd);
      const pending = Array.from(this.sessions.values())
        .filter(
          session =>
            session.info.harness === 'codex' &&
            session.codexIdentityStarted &&
            !session.info.harnessSessionId
        )
        .map(session => ({
          id: session.info.id,
          cwd: session.codexIdentityCwd,
          startedAt: session.codexIdentityBoundaryAt,
        }));
      const match = candidates
        .filter(
          candidate =>
            !before.has(candidate.id) &&
            !this.claimedCodexIds.has(candidate.id) &&
            candidate.updatedAt >= submittedAt - 2_000 &&
            Math.abs(candidate.startedAt - info.startedAt) <= 30_000 &&
            ownerOfCodexCandidate(pending, candidate) === info.id
        )
        .sort(
          (a, b) =>
            Math.abs(a.startedAt - info.startedAt) -
              Math.abs(b.startedAt - info.startedAt) ||
            b.updatedAt - a.updatedAt
        )[0];
      if (match) {
        this.claimedCodexIds.add(match.id);
        info.harnessSessionId = match.id;
        await this.rememberIdentity(info);
        this.emit(
          'identity',
          info.id,
          info.durableSessionId,
          info.harnessSessionId
        );
        return;
      }
      await new Promise(resolve => setTimeout(resolve, retryDelayMs));
      retryDelayMs = Math.min(1_600, retryDelayMs * 2);
    }
  }

  /** False when the Session is gone or has exited: nothing was written.
   *  Input held for an identity capture counts as written; it is sent. */
  write(id: string, data: string): boolean {
    const s = this.sessions.get(id);
    if (!s || s.info.exited) return false;
    if (s.codexInput.hold(data)) return true;
    if (s.opencodeInput.hold(data)) return true;
    if (
      s.info.harness === 'codex' &&
      !s.info.harnessSessionId &&
      !s.codexIdentityStarted &&
      /[\r\n]/.test(data)
    ) {
      const output = this.scrollback
        .text(s.info.durableSessionId)
        .toLowerCase();
      if (
        !s.codexTrustAccepted &&
        output.includes('trust') &&
        output.includes('press')
      ) {
        s.codexTrustAccepted = true;
        s.proc.write(data);
        return true;
      }
      s.codexIdentityStarted = true;
      s.codexIdentityBoundaryAt = Date.now();
      this.beginCodexIdentityCapture(s, data);
      return true;
    }
    if (
      s.info.harness === 'opencode' &&
      !s.info.harnessSessionId &&
      !s.opencodeIdentityStarted &&
      /[\r\n]/.test(data)
    ) {
      s.opencodeIdentityStarted = true;
      s.opencodeIdentityBoundaryAt = Date.now();
      this.beginOpencodeIdentityCapture(s, data);
      return true;
    }
    s.proc.write(data);
    return true;
  }

  /** Why an identity capture went without something, for the log. */
  private identityCaptureFailed(
    session: Session,
    stage: 'baseline' | 'capture' | 'setup',
    error: unknown
  ): void {
    this.record('session.identity-capture-failed', {
      sessionId: session.info.durableSessionId,
      harness: session.info.harness,
      stage,
      code: sessionFailureCode(error),
    });
  }

  /** The catalog read an input hold waits on passed its deadline: the hold
   *  is released by its owner, and this is the record of what hung. */
  private inputHoldTimedOut(session: Session): void {
    this.record('session.start-timed-out', {
      sessionId: session.info.durableSessionId,
      harness: session.info.harness,
      step: 'identity-baseline' satisfies StartStep,
      deadlineMs: IDENTITY_BASELINE_DEADLINE_MS,
      holding: 'typed-input',
    });
  }

  /**
   * `firstInput` is the submit that starts the conversation. It is held here,
   * with everything typed after it, until the catalog has been read, and
   * released here: when the read returns, fails, or passes its deadline
   * (BUG-358). The hold never depends on the read coming back.
   */
  private beginCodexIdentityCapture(
    session: Session,
    firstInput?: string
  ): void {
    if (firstInput !== undefined) session.codexInput.begin(firstInput);
    let task!: Promise<void>;
    task = (async () => {
      let before = session.codexIdentityBaseline;
      try {
        if (!before) {
          invalidateResumeCandidates('codex', session.info.cwd);
          const listed = await settledWithin(
            listResumeCandidates('codex', session.info.cwd),
            IDENTITY_BASELINE_DEADLINE_MS
          );
          if (listed.timedOut) {
            this.inputHoldTimedOut(session);
          } else {
            before = new Set(listed.value.map(candidate => candidate.id));
            session.codexIdentityBaseline = before;
          }
        }
      } catch (error) {
        this.identityCaptureFailed(session, 'baseline', error);
      } finally {
        session.codexInput.release(data => {
          if (!session.info.exited && this.sessions.has(session.info.id)) {
            session.proc.write(data);
          }
        });
      }
      if (
        !this.sessions.has(session.info.id) ||
        session.info.harnessSessionId
      ) {
        return;
      }
      try {
        await this.captureCodexIdentity(
          session.info,
          before ?? new Set<string>(),
          session.codexIdentityBoundaryAt
        );
      } catch (error) {
        this.identityCaptureFailed(session, 'capture', error);
      }
      if (!session.info.harnessSessionId) session.codexIdentityStarted = false;
    })()
      .catch(error => {
        // Never let catalog I/O turn a terminal write into an unhandled rejection.
        session.codexIdentityStarted = false;
        this.identityCaptureFailed(session, 'setup', error);
      })
      .finally(() => {
        this.pendingProviderIdentities.delete(task);
        if (
          this.pendingProviderIdentityBySession.get(session.info.id) === task
        ) {
          this.pendingProviderIdentityBySession.delete(session.info.id);
        }
      });
    this.pendingProviderIdentities.add(task);
    this.pendingProviderIdentityBySession.set(session.info.id, task);
  }

  private async captureOpencodeIdentity(
    session: Session,
    before: Set<string>,
    submittedAt = session.info.startedAt,
    deadline = Date.now() + OPENCODE_IDENTITY_TIMEOUT_MS
  ): Promise<'captured' | 'ambiguous' | 'timeout' | 'session-gone'> {
    const info = session.info;
    const launchAgentName = session.opencodeLaunchAgentName;
    if (!launchAgentName) return 'ambiguous';
    let retryDelayMs = 100;
    while (
      Date.now() < deadline &&
      this.sessions.has(info.id) &&
      !info.harnessSessionId
    ) {
      const current = this.sessions.get(info.id);
      if (!current) return 'session-gone';
      let candidates;
      try {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) break;
        candidates = await listResumeCandidates(
          'opencode',
          info.cwd,
          undefined,
          current.identityShell,
          remainingMs
        );
      } catch {
        await new Promise(resolve => setTimeout(resolve, retryDelayMs));
        retryDelayMs = Math.min(1_600, retryDelayMs * 2);
        continue;
      }
      const plausible = candidates.filter(
        candidate =>
          !before.has(candidate.id) &&
          !this.claimedOpencodeIds.has(candidate.id) &&
          candidate.updatedAt >= submittedAt - 2_000 &&
          Math.abs(candidate.startedAt - submittedAt) <= 30_000
      );
      const causalMatches: typeof plausible = [];
      for (const candidate of plausible) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) break;
        try {
          const agent = await opencodeSessionAgent(
            candidate.id,
            info.cwd,
            current.identityShell,
            remainingMs
          );
          if (agent === launchAgentName) causalMatches.push(candidate);
        } catch {
          // The first message can race the session-list row. Poll until the
          // one absolute deadline rather than weakening to a timing guess.
        }
      }
      if (causalMatches.length > 1) return 'ambiguous';
      const match = causalMatches[0];
      if (match) {
        this.claimedOpencodeIds.add(match.id);
        info.harnessSessionId = match.id;
        await this.rememberIdentity(info);
        this.emit(
          'identity',
          info.id,
          info.durableSessionId,
          info.harnessSessionId
        );
        return 'captured';
      }
      await new Promise(resolve => setTimeout(resolve, retryDelayMs));
      retryDelayMs = Math.min(1_600, retryDelayMs * 2);
    }
    return this.sessions.has(info.id) ? 'timeout' : 'session-gone';
  }

  /**
   * As `beginCodexIdentityCapture`: the hold on `firstInput` is taken and
   * released here. OpenCode's submit is discarded, with a notice, when the
   * catalog cannot be read in time: its identity is proven against that
   * read, and a turn sent without it could never be resumed exactly.
   */
  private beginOpencodeIdentityCapture(
    session: Session,
    firstInput?: string
  ): void {
    if (firstInput !== undefined) session.opencodeInput.begin(firstInput);
    let task!: Promise<void>;
    task = (async () => {
      const deadline = Date.now() + OPENCODE_IDENTITY_TIMEOUT_MS;
      let before = session.opencodeIdentityBaseline;
      try {
        if (!before) {
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) throw new Error('snapshot deadline elapsed');
          const listed = await settledWithin(
            listResumeCandidates(
              'opencode',
              session.info.cwd,
              undefined,
              session.identityShell,
              remainingMs
            ),
            Math.min(remainingMs, IDENTITY_BASELINE_DEADLINE_MS)
          );
          if (listed.timedOut) {
            this.inputHoldTimedOut(session);
            throw new Error('snapshot deadline elapsed');
          }
          before = new Set(listed.value.map(candidate => candidate.id));
          session.opencodeIdentityBaseline = before;
        }
      } catch (error) {
        this.identityCaptureFailed(session, 'baseline', error);
        session.opencodeInput.discard();
        session.opencodeIdentityStarted = false;
        const marker =
          '\r\n\x1b[38;5;214m[exawatt] OpenCode session snapshot failed; your task was not submitted. Try again.\x1b[0m\r\n';
        this.deliver(session.info.id, marker, 'exawatt');
        return;
      }
      session.opencodeInput.release(data => {
        if (!session.info.exited && this.sessions.has(session.info.id)) {
          session.proc.write(data);
        }
      });
      if (
        !this.sessions.has(session.info.id) ||
        session.info.harnessSessionId
      ) {
        return;
      }
      try {
        const result = await this.captureOpencodeIdentity(
          session,
          before ?? new Set<string>(),
          session.opencodeIdentityBoundaryAt,
          deadline
        );
        if (
          result !== 'captured' &&
          result !== 'session-gone' &&
          this.sessions.has(session.info.id) &&
          !session.info.harnessSessionId
        ) {
          this.record('session.identity-unverified', {
            sessionId: session.info.durableSessionId,
            harness: session.info.harness,
            reason: result,
          });
          const reason =
            result === 'ambiguous'
              ? 'multiple new sessions matched this turn'
              : 'the provider session did not appear before the verification deadline';
          const marker =
            `\r\n\x1b[38;5;214m[exawatt] OpenCode identity was not verified: ${reason}. ` +
            'This Session will not be offered as an exact resume target.\x1b[0m\r\n';
          this.deliver(session.info.id, marker, 'exawatt');
        }
      } catch (error) {
        this.identityCaptureFailed(session, 'capture', error);
        if (this.sessions.has(session.info.id)) {
          const marker =
            '\r\n\x1b[38;5;214m[exawatt] OpenCode identity verification failed. ' +
            'This Session will not be offered as an exact resume target.\x1b[0m\r\n';
          this.deliver(session.info.id, marker, 'exawatt');
        }
      }
    })()
      .catch(error => {
        session.opencodeIdentityStarted = false;
        this.identityCaptureFailed(session, 'setup', error);
      })
      .finally(() => {
        this.pendingProviderIdentities.delete(task);
        if (
          this.pendingProviderIdentityBySession.get(session.info.id) === task
        ) {
          this.pendingProviderIdentityBySession.delete(session.info.id);
        }
      });
    this.pendingProviderIdentities.add(task);
    this.pendingProviderIdentityBySession.set(session.info.id, task);
  }

  /** operator rename (W0.4): keeps fleet/spatial names in step with the
   *  workspace tab — sessions are ONE identity across surfaces */
  rename(id: string, title: string): void {
    const s = this.sessions.get(id);
    const next = title.trim();
    if (s && next) s.info.title = next;
  }

  /**
   * Deal names to Sessions that have none (a first read of an existing
   * layout, ENG-029 C4), or a name in the Project a Session moved to, and
   * answer the requested Sessions' names plus every request that can never
   * be satisfied as asked, with the reason. Never fails a caller over
   * persistence: a dealt name stays in memory and is written by the shutdown
   * checkpoint.
   */
  async ensureAgentNames(
    requests: readonly AgentNameRequest[]
  ): Promise<AgentNameEnsureResult> {
    // Only validation may skip a name. The renderer retries operational failures.
    try {
      if (!this.agentNames) throw new Error('Agent names are unavailable');
      const { records, changed, skipped } =
        await this.agentNames.ensure(requests);
      this.applyAgentNames(changed);
      return { records, skipped };
    } catch (error) {
      this.record('session.agent-names-unavailable', {
        requested: requests.length,
        code: sessionFailureCode(error),
      });
      throw error;
    }
  }

  agentNameRecords(): AgentNameRecord[] {
    return this.agentNames?.list() ?? [];
  }

  /**
   * The bus directory (ENG-029 C4, decision 0052): every named Agent with
   * its Project, and its live PTY id when one is running. Resolve an
   * address against it with `resolveAgentAddress` from `@exawatt/core`.
   */
  agentDirectory(): (AgentDirectoryEntry & { ptyId: string | null })[] {
    const live = new Map<string, string>();
    for (const [id, session] of this.sessions) {
      if (!session.info.exited) live.set(session.info.durableSessionId, id);
    }
    return this.agentNameRecords().map(record => ({
      durableSessionId: record.durableSessionId,
      projectKey: record.projectKey,
      harness: record.harness,
      name: record.name,
      ptyId: live.get(record.durableSessionId) ?? null,
    }));
  }

  /**
   * Who ran each conversation the launcher lists (BUG-117): the Agent name
   * of its Session, found by durable id or by the provider identity main
   * recorded for it. One read of the identities per list, not per row.
   */
  conversationAgentNames(): (conversation: {
    harness: string;
    durableSessionId: string | null;
    providerSessionId: string | null;
  }) => string | null {
    const names = this.agentNames;
    if (!names) return () => null;
    const byProvider = new Map(
      (this.identities?.list() ?? []).map(record => [
        `${record.harness}:${record.harnessSessionId}`,
        record.durableSessionId,
      ])
    );
    return ({ harness, durableSessionId, providerSessionId }) => {
      const durable =
        durableSessionId ??
        (providerSessionId
          ? byProvider.get(`${harness}:${providerSessionId}`)
          : undefined);
      return durable ? (names.get(durable)?.name ?? null) : null;
    };
  }

  /** The operator's rename: the name every surface and the bus read. */
  async renameAgent(
    durableSessionId: string,
    name: string
  ): Promise<AgentRenameResult> {
    if (!this.agentNames) {
      return {
        ok: false,
        code: 'unknown',
        reason: 'This Agent has no name yet',
      };
    }
    const result = await this.agentNames.rename(durableSessionId, name);
    if (!result.ok) return result;
    this.applyAgentNames([result.record]);
    return result;
  }

  /**
   * A Session already named keeps its name unless the launch names a
   * different Project for it; an unnamed one is dealt a name in the Project
   * the launch names, or in its git Project when it names none.
   */
  private async nameAgent(
    session: { durableSessionId: string; harness: string },
    projectKey: string | null,
    fallbackProjectKey: string
  ): Promise<string | null> {
    if (!this.agentNames || !harnessCarriesAgentName(session.harness))
      return null;
    const known = this.agentNames.get(session.durableSessionId);
    if (known && (!projectKey || known.projectKey === projectKey))
      return known.name;
    try {
      const {
        records: [record],
        changed,
      } = await this.agentNames.ensure([
        { ...session, projectKey: projectKey ?? fallbackProjectKey },
      ]);
      this.applyAgentNames(changed);
      return record?.name ?? null;
    } catch (error) {
      // A Session must never fail to start because it could not be named.
      this.record('session.launch-degraded', {
        sessionId: session.durableSessionId,
        harness: session.harness,
        without: 'agent-name',
        code: sessionFailureCode(error),
      });
      return null;
    }
  }

  /**
   * The one place a name change lands: every live row of a changed record
   * wears its new name, every row of a released one wears none, and every
   * window hears of it. Called on every deal, re-key, rename and release,
   * so no row or window keeps a name the record no longer has. Not a
   * `session` event: that one means a process changed, and its observers
   * (attention, the Codex app-server) would re-attach.
   */
  private applyAgentNames(
    changed: readonly AgentNameRecord[],
    released: readonly string[] = []
  ): void {
    if (changed.length === 0 && released.length === 0) return;
    const byId = new Map<string, string | null>(
      changed.map(record => [record.durableSessionId, record.name])
    );
    for (const id of released) byId.set(id, null);
    for (const session of this.sessions.values()) {
      const name = byId.get(session.info.durableSessionId);
      if (name !== undefined) session.info.agentName = name;
    }
    this.emit('agent-names', this.agentNameRecords());
  }

  /**
   * Free a Session's name for good (delete, purge) through the one owner,
   * so other windows drop it too (BUG-296). Published even when the write
   * fails: the record is already gone from memory, and so from every read.
   */
  private async releaseAgentName(durableSessionId: string): Promise<void> {
    const store = this.agentNames;
    if (!store) return;
    const held = store.get(durableSessionId) !== null;
    try {
      await store.delete(durableSessionId);
    } finally {
      if (held && store.get(durableSessionId) === null)
        this.applyAgentNames([], [durableSessionId]);
    }
  }

  assignRoadmapItem(
    id: string,
    durableSessionId: string,
    itemId: string
  ): PtySessionRecord | null {
    const session = this.sessions.get(id);
    if (
      !session ||
      session.info.exited ||
      session.info.durableSessionId !== durableSessionId
    )
      return null;
    session.info.roadmapItemId = itemId;
    session.launchOptions.roadmapItemId = itemId;
    return { ...session.info };
  }

  resize(id: string, cols: number, rows: number): void {
    const s = this.sessions.get(id);
    if (!s || s.info.exited) return;
    if (
      cols > 0 &&
      rows > 0 &&
      Number.isFinite(cols) &&
      Number.isFinite(rows)
    ) {
      s.proc.resize(cols, rows);
      s.info.cols = cols;
      s.info.rows = rows;
    }
  }

  /**
   * The one way Exawatt ends a process (BUG-358): pause, close, a model
   * change, `kill` and quit all come through here.
   *
   * `stopRequested` is what lets `recordExit` call the death a clean stop,
   * so it is set here, before the signal (the exit can be reported while
   * the stop is still verifying), and it is taken back here when the stop
   * fails. A process that outlived a failed stop and crashes an hour later
   * is recorded as the crash it is.
   */
  private async stopProcesses(targets: readonly Session[]): Promise<void> {
    const stopping = targets.filter(session => !session.info.exited);
    if (stopping.length === 0) return;
    for (const session of stopping) session.stopRequested = true;
    try {
      await stopProcessGroups(
        stopping.map(session => session.proc.pid),
        (pid, signal) => {
          stopping.find(session => session.proc.pid === pid)?.proc.kill(signal);
        }
      );
    } catch (error) {
      const running = stopping.filter(session => !session.info.exited);
      for (const session of running) session.stopRequested = false;
      this.record('session.stop-failed', {
        asked: stopping.length,
        stillRunning: running.length,
        code: sessionFailureCode(error),
      });
      throw error;
    }
  }

  /** Stop the process but RETAIN scrollback and history (D23 park) — the
   *  single-session form of stopAll(). The normal onExit path marks the
   *  session exited and appends the exit marker, so adopters and the tab
   *  see honest stopped state; resume works exactly like after app-quit. */
  async stop(id: string): Promise<void> {
    const s = this.sessions.get(id);
    if (!s || s.info.exited) return;
    await this.stopProcesses([s]);
    if (!this.history) return;
    const sessionId = s.info.durableSessionId;
    try {
      // Only shutdown needs the fleet-wide barrier. A pause, close or model
      // change gives its own transcript a bounded chance to reach disk.
      const saved = await settledWithin(
        this.history.flush(sessionId),
        HISTORY_CHECKPOINT_DEADLINE_MS
      );
      if (saved.timedOut) {
        this.record('session.history-checkpoint-timed-out', {
          sessionId,
          deadlineMs: HISTORY_CHECKPOINT_DEADLINE_MS,
        });
      }
    } catch (error) {
      // The process stopped; that is what was asked. Output the store could
      // not save stays queued there, recorded and retried, and a quit still
      // refuses over it.
      if (!(error instanceof SessionHistoryFlushError)) throw error;
    }
  }

  private acquireSessionOperation(identity: string): () => void {
    if (this.sessionOperations.has(identity) || this.starts.has(identity))
      throw new Error('This Session already has an operation in progress.');
    this.sessionOperations.add(identity);
    return () => {
      this.sessionOperations.delete(identity);
    };
  }

  /** The durable identity is the exclusion boundary across runtime incarnations. */
  private async withSessionOperation<T>(
    id: string,
    run: () => Promise<T>
  ): Promise<T> {
    const session = this.sessions.get(id);
    if (!session) throw new Error('Session is no longer available.');
    const release = this.acquireSessionOperation(session.info.durableSessionId);
    try {
      return await run();
    } finally {
      release();
    }
  }

  async closeSession(
    durableSessionId: string,
    discard: DesktopBridgeArgs<'pty:close-session'>[1] = false
  ): Promise<void> {
    await this.stopAndForget(durableSessionId, {
      discard,
      settleIdentity: true,
    });
  }

  /**
   * Stop a process and discard its Session. The same path a discarded close
   * takes (stop, the exit recorded, the record forgotten, the data purged),
   * without waiting on an identity nobody will resume. `pty:kill` is how the
   * Electron evals clean up what they launched.
   */
  async kill(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) return;
    await this.stopAndForget(session.info.durableSessionId, {
      discard: true,
      settleIdentity: false,
    });
  }

  private async stopAndForget(
    durableSessionId: string,
    {
      discard,
      settleIdentity,
    }: {
      discard: DesktopBridgeArgs<'pty:close-session'>[1];
      settleIdentity: boolean;
    }
  ): Promise<void> {
    const release = this.acquireSessionOperation(durableSessionId);
    try {
      const session = [...this.sessions.values()].find(
        item => item.info.durableSessionId === durableSessionId
      );
      // A later incarnation may have started and even exited before the
      // retry reached main. Only the originally stopped PTY may be discarded.
      if (
        typeof discard !== 'boolean' &&
        (!session?.info.exited ||
          session.info.id !== discard.discardExitedPtyId)
      ) {
        throw new Error('The Session changed. Check it before closing.');
      }
      // Keep a busy file from turning a discard into a deferred deletion.
      // Give an existing write time to finish before stopping a live PTY.
      const pending =
        discard && this.history?.pendingOperation(durableSessionId);
      if (pending) {
        const settled = await settledWithin(
          pending,
          HISTORY_CHECKPOINT_DEADLINE_MS
        );
        if (settled.timedOut) {
          this.record('session.discard-blocked', {
            sessionId: durableSessionId,
          });
          throw new Error(
            'Terminal history is still saving. Try closing again.'
          );
        }
      }
      if (session && !session.info.exited) {
        if (settleIdentity) await this.settleProviderIdentity(session.info.id);
        await this.stopAndConfirmExit(session.info.id);
      }
      // A final write may have started while the process was stopping.
      if (discard && this.history?.pendingOperation(durableSessionId)) {
        this.record('session.discard-blocked', { sessionId: durableSessionId });
        throw new Error('Terminal history is still saving. Try closing again.');
      }
      this.forgetExited(durableSessionId);
      // Forgotten once, just above; a discard then deletes what was retained.
      if (discard) await this.deleteRetained(durableSessionId);
    } finally {
      release();
    }
  }

  /** Await both process-group death and the authoritative node-pty exit event. */
  async stopAndConfirmExit(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (!session || session.info.exited) return;
    let onExit: (exitedId: string) => void = () => {};
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const exited = new Promise<void>((resolve, reject) => {
      expiry = setTimeout(() => {
        if (session.info.exited) return;
        session.stopRequested = false;
        this.record('session.stop-unconfirmed', {
          sessionId: session.info.durableSessionId,
          deadlineMs: 10_000,
        });
        reject(new Error('Agent stop was not confirmed.'));
      }, 10_000);
      onExit = exitedId => {
        if (exitedId === id) resolve();
      };
      this.on('exit', onExit);
    });
    try {
      await Promise.all([this.stop(id), exited]);
    } finally {
      if (expiry) clearTimeout(expiry);
      this.off('exit', onExit);
    }
  }

  /** Prepare all selected identities before admitting a Project-wide stop. */
  async prepareSessionPause(
    id: string
  ): Promise<{ stop(): Promise<void>; release(): void }> {
    const initial = this.sessions.get(id);
    if (!initial) throw new Error('Session is no longer available.');
    const release = this.acquireSessionOperation(initial.info.durableSessionId);
    try {
      await this.settleProviderIdentity(id);
      const session = this.sessions.get(id);
      if (!session) throw new Error('Session is no longer available.');
      if (session.info.harness === 'shell' || !session.info.harnessSessionId)
        throw new Error(
          'A saved Agent conversation is required before pausing.'
        );
      return { stop: () => this.stopAndConfirmExit(id), release };
    } catch (error) {
      release();
      throw error;
    }
  }

  async pauseSession(
    id: string,
    canStop: () => boolean = () => true
  ): Promise<void> {
    const prepared = await this.prepareSessionPause(id);
    try {
      if (!canStop())
        throw new Error(
          'The Agent started working. Pause again to confirm interruption.'
        );
      await prepared.stop();
    } finally {
      prepared.release();
    }
  }

  async changeModel(
    id: string,
    choice: SessionModelChange
  ): Promise<PtySessionRecord> {
    return this.withSessionOperation(id, async () => {
      const session = this.sessions.get(id);
      if (!session || session.info.exited)
        throw new Error('Session is no longer running.');
      const options = modelChangeResumeOptions(
        session.info,
        session.launchOptions,
        choice
      );
      await this.stopAndConfirmExit(id);
      return this.start(options, session.info.durableSessionId);
    });
  }

  /**
   * The Session-forgotten boundary (BUG-025).
   *
   * A PTY exit is NOT a Session ending: a Session outlives many PTY processes
   * and can be forgotten long after its last one died. `exit` therefore cannot
   * bound anything keyed by the durable Session id, and for a long time nothing
   * else could either — a purge deleted history and identity and told no
   * other subscriber. Every Session-keyed store in main
   * (labels, goal visuals, instruction evidence, retry state) grew for the
   * process lifetime as a result.
   *
   * `session-forgotten` is that missing event. It means: main no longer holds
   * a runtime record for this durable Session id, so every store keyed by it
   * must release its slice. It fires whether or not this process ever ran a PTY
   * for the Session — a rehydrated tab whose label and goal visual were
   * restored from the layout has main-side state and no runtime record, and
   * closing it must free that too.
   *
   * It is deliberately NOT emitted by `stopAll`, which parks running Sessions
   * for rehydration on the next launch. Parked is remembered, not forgotten.
   *
   * `SessionScopedState` in `session-scoped-state.ts` is the subscriber side.
   */
  private forgetSession(durableSessionId: string): void {
    this.emit('session-forgotten', durableSessionId);
  }

  /** Drop an EXITED session's runtime record (D23 archive): without this,
   *  rehydration would reconstruct the deliberately-closed tab from the
   *  leftover record. Disk history is untouched — the ledger owns it. */
  forgetExited(durableSessionId: string): void {
    const live = Array.from(this.sessions.values()).some(
      session =>
        session.info.durableSessionId === durableSessionId &&
        !session.info.exited
    );
    if (live) return;
    const found = Array.from(this.sessions.entries()).find(
      ([, session]) => session.info.durableSessionId === durableSessionId
    );
    if (found) this.sessions.delete(found[0]);
    this.scrollback.delete(durableSessionId);
    this.forgetSession(durableSessionId);
  }

  /** Delete a session's retained data (D23 ledger reap) — never a live one. */
  async purgeHistory(durableSessionId: string): Promise<void> {
    const live = Array.from(this.sessions.values()).some(
      session =>
        session.info.durableSessionId === durableSessionId &&
        !session.info.exited
    );
    if (live) return;
    this.scrollback.delete(durableSessionId);
    this.forgetSession(durableSessionId);
    await this.deleteRetained(durableSessionId);
  }

  /** What a purge deletes: terminal history, the provider identity and the
   *  Agent's name. Its callers have already established nothing is running. */
  private async deleteRetained(durableSessionId: string): Promise<void> {
    await Promise.all([
      this.history?.delete(durableSessionId),
      this.identities?.delete(durableSessionId),
      this.releaseAgentName(durableSessionId),
    ]);
  }

  /** replayable scrollback for a session (empty string if unknown) */
  buffer(id: string): string {
    const durableId = this.sessions.get(id)?.info.durableSessionId;
    return durableId ? this.scrollback.text(durableId) : '';
  }

  bufferSnapshot(id: string): { text: string; cursor: number } {
    const durableId = this.sessions.get(id)?.info.durableSessionId;
    return {
      text: durableId ? this.scrollback.text(durableId) : '',
      cursor: durableId ? this.scrollback.cursor(durableId) : 0,
    };
  }

  /** The composer's first task for this session, if one was given (D18). */
  initialTask(id: string): string | null {
    return this.sessions.get(id)?.initialTask ?? null;
  }

  /** Absolute scrollback position used as a last-visited checkpoint. */
  bufferCursor(id: string): number {
    const durableId = this.sessions.get(id)?.info.durableSessionId;
    return durableId ? this.scrollback.cursor(durableId) : 0;
  }

  /** Output produced after a last-visited checkpoint. */
  bufferSince(
    id: string,
    cursor: number
  ): { text: string; truncated: boolean } {
    const durableId = this.sessions.get(id)?.info.durableSessionId;
    return durableId
      ? this.scrollback.since(durableId, cursor)
      : { text: '', truncated: false };
  }

  /**
   * The one way bytes reach a Session's buffer and every `data` listener
   * (panes, the attention monitor, liveness, the bus's terminal doors), named
   * by where they came from. `process`: the program wrote them, now. `exawatt`:
   * Exawatt made them (the exit marker, a notice) or released them late (the
   * power-launch reader's held tail at exit). Panes draw both; only process
   * output is evidence that the program is speaking, so the turn record and
   * liveness read only that (review front 2026-11-05: an exit marker read as
   * output closed a harness stall as "output" instead of "exited").
   */
  private deliver(id: string, data: string, origin: PtyDataOrigin): void {
    const durableSessionId = this.sessions.get(id)?.info.durableSessionId;
    if (!durableSessionId) return;
    this.appendBuffer(id, data);
    this.emit(
      'data',
      id,
      data,
      this.scrollback.cursor(durableSessionId),
      durableSessionId,
      origin
    );
  }

  /** single append path: trims to BUFFER_LIMIT, then resyncs at a line
   *  boundary — a raw slice can land mid-escape-sequence or mid-surrogate,
   *  which garbles the top of every replay */
  private appendBuffer(id: string, data: string): void {
    const durableId = this.sessions.get(id)?.info.durableSessionId;
    if (!durableId) return;
    this.scrollback.append(durableId, data);
    // Hand over the WINDOW, not a copy of its text (ENG-016 BUG-024). Joining
    // the retained 4 MB window here — once per PTY chunk, across every live
    // Session — was a sustained stream of large-object allocations on the main
    // process. The store reads the delta it needs at flush time.
    const window = this.scrollback.window(durableId);
    if (window) this.history?.queue(durableId, window, Date.now());
  }

  list(): PtySessionRecord[] {
    return Array.from(this.sessions.values(), s => ({ ...s.info }));
  }

  /** layout persistence source (W0.2): everything EXCEPT the live process */
  serialize(): PtySessionRecord[] {
    return this.list();
  }

  /**
   * What a paused Agent needs to describe itself. Deliberately does NOT read
   * the transcript (ENG-016 BUG-012, incident 0008): opening a paused Agent
   * used to JSON-parse megabytes on this process, which is a frozen app, and
   * a record only needs its size and when it stopped.
   */
  async retainedHistoryMeta(
    durableSessionId: string
  ): Promise<{ bytes: number; updatedAt: number; exists: boolean }> {
    const runtime = Array.from(this.sessions.values()).find(
      session => session.info.durableSessionId === durableSessionId
    );
    if (runtime) {
      const bytes = this.scrollback.length(durableSessionId);
      return {
        bytes,
        updatedAt: runtime.info.lastDataAt,
        exists: bytes > 0,
      };
    }
    return (
      this.history?.meta(durableSessionId) ?? {
        bytes: 0,
        updatedAt: 0,
        exists: false,
      }
    );
  }

  /**
   * The transcript as readable lines, bounded, and only when the operator
   * asks for it. Rendering happens HERE so megabytes never cross IPC.
   */
  async retainedTranscript(
    durableSessionId: string,
    maxLines = 2_000
  ): Promise<{ lines: string[]; truncated: number; corrupt: boolean }> {
    const history = await this.retainedHistory(durableSessionId);
    const rendered = transcriptLines(
      history.status === 'ok' ? history.text : '',
      { maxLines }
    );
    // `corrupt` is the bridge's word for the third answer: history is there
    // and could not be read, which the pane must not show as "no output".
    return { ...rendered, corrupt: history.status === 'unreadable' };
  }

  async retainedHistory(durableSessionId: string): Promise<SessionHistoryRead> {
    const runtime = Array.from(this.sessions.values()).find(
      session => session.info.durableSessionId === durableSessionId
    );
    if (runtime) {
      return {
        status: 'ok',
        text: this.scrollback.text(durableSessionId),
        cursor: this.scrollback.cursor(durableSessionId),
        updatedAt: runtime.info.lastDataAt,
      };
    }
    return this.history?.load(durableSessionId) ?? { status: 'absent' };
  }

  async flushHistory(): Promise<void> {
    await Promise.all([
      this.history?.flush(),
      this.identities?.flush(),
      this.agentNames?.flush(),
    ]);
  }

  async reconcileResumeIdentities(
    hints: ResumeIdentityHint[]
  ): Promise<ReconciledResumeIdentity[]> {
    // Retries a read that failed at launch, so a file that became readable
    // is not repaired over.
    const saved = await this.identities?.readForReconciliation();
    const durable = new Map(
      (saved ?? []).map(record => [record.durableSessionId, record])
    );
    const repaired = await reconcilePersistedResumeIdentities(hints, durable);
    for (const identity of repaired) {
      try {
        await this.identities?.remember({
          durableSessionId: identity.durableSessionId,
          harness: identity.harness,
          harnessSessionId: identity.harnessSessionId,
          cwd: identity.cwd,
        });
      } catch (error) {
        // The repaired identity is still returned to the renderer and its
        // normal workspace checkpoint. Keep the main-owned copy dirty for the
        // coordinated shutdown retry rather than losing a valid repair.
        this.record('session.identity-checkpoint-failed', {
          sessionId: identity.durableSessionId,
          harness: identity.harness,
          reconciled: true,
          code: sessionFailureCode(error),
        });
      }
    }
    return repaired;
  }

  /**
   * The whole durable-Session ↔ provider-conversation index, read-only.
   * The E5 consumption snapshot exposes it so the renderer can roll provider
   * conversations up into Exawatt Sessions without re-deriving main's state.
   */
  listProviderIdentities(): SessionIdentityRecord[] {
    return this.identities?.list() ?? [];
  }

  durableProviderIdentity(
    durableSessionId: string,
    harness: string
  ): string | null {
    const identity = this.identities?.get(durableSessionId);
    return identity?.harness === harness ? identity.harnessSessionId : null;
  }

  async settleProviderIdentities(
    timeoutMs = OPENCODE_IDENTITY_TIMEOUT_MS + 2_000
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.pendingProviderIdentities.size > 0) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return;
      await Promise.race([
        Promise.allSettled(Array.from(this.pendingProviderIdentities)),
        new Promise(resolve => setTimeout(resolve, remainingMs)),
      ]);
    }
  }

  async settleProviderIdentity(
    sessionId: string,
    timeoutMs = OPENCODE_IDENTITY_TIMEOUT_MS + 2_000
  ): Promise<void> {
    const task = this.pendingProviderIdentityBySession.get(sessionId);
    if (!task) return;
    await Promise.race([
      task,
      new Promise(resolve => setTimeout(resolve, timeoutMs)),
    ]);
  }

  /**
   * Resolves once no Session is part-way through starting, or rejects with
   * `signal`'s reason once it aborts. The lifecycle owner bounds it, names
   * it on screen and lets the operator cancel it, before anything has
   * stopped (BUG-286); an abort ends the wait here too, so nothing keeps
   * watching behind a shutdown that gave up.
   */
  settleStarts(signal?: AbortSignal): Promise<void> {
    if (this.creating === 0) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const settled = () => {
        signal?.removeEventListener('abort', abandoned);
        resolve();
      };
      const abandoned = () => {
        this.startsSettled.delete(settled);
        reject(signal?.reason);
      };
      this.startsSettled.add(settled);
      signal?.addEventListener('abort', abandoned, { once: true });
    });
  }

  /**
   * Stop every running Session (quit, restart, update). `signal` is the
   * caller's wait: once it aborts, nothing more is stopped and nothing is
   * dropped.
   *
   * Only the records this call stopped are dropped (BUG-358). A stop that
   * outlived its caller's wait used to finish later and drop every record,
   * including Sessions started after creates had resumed. Now the processes
   * it stopped are recorded as stopped, their records stay for the tabs
   * still on screen, and the caller is told the wait ended.
   */
  async stopAll(signal?: AbortSignal): Promise<void> {
    this.pauseCreates();
    await this.settleStarts(signal);
    signal?.throwIfAborted();
    const active = Array.from(this.sessions.entries()).filter(
      ([, session]) => !session.info.exited
    );
    await this.stopProcesses(active.map(([, session]) => session));
    // Every group is dead. Record any late exit now so its last output
    // participates in the final history write.
    for (const [id, session] of active) {
      if (!session.info.exited) this.recordExit(id, session, 0, undefined);
    }
    signal?.throwIfAborted();
    // A failed or abandoned flush leaves the app open. The stopped tabs
    // still need their records and scrollback in that case.
    await this.flushHistory();
    signal?.throwIfAborted();
    for (const [id, session] of active) {
      if (this.sessions.get(id) === session) this.sessions.delete(id);
    }
  }
}

export const ptySessions = new PtySessionManager();
