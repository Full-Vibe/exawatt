import * as path from 'node:path';
import { app, BrowserWindow, safeStorage } from 'electron';
import { OCClient, type OCClientConfig } from '@exawatt/core';
import { handleTrusted } from './ipc-security';
import {
  boundDiagnosticRecorder,
  createDiagnosticsLog,
  type DiagnosticBudget,
  type DiagnosticFields,
  type DiagnosticRecorder,
} from './diagnostics-log';
import {
  createPhaseTracker,
  describeAdd,
  describeAuthorityRequest,
  describeConnect,
  describeMapAgents,
  describeOk,
  describeThrown,
  safeSourceId,
} from './connected-source-diagnostics';
import { ConnectedSourceStore } from './connected-source-store';
import { ConnectedGatewaySession } from './connected-gateway';
import { FileConnectedAgentProjectionPlanStore } from './connected-agent-projection-plan';
import { MAX_MESSAGE_CHARACTERS } from './connected-conversation';
import { ConnectedSourceRuntime } from './connected-source-runtime';
import {
  createSshRemoteExec,
  resolveGatewayCredential,
  testLocalGatewaySource,
} from './gateway-bootstrap';
import { openSshTunnel } from './ssh-tunnel';
import { readSshAliasCandidates } from './ssh-alias-candidates';
import { broadcastToWindows } from './window-broadcast';
import type {
  AddConnectedSourceInput,
  AgentMappingInput,
  ConversationRequest,
  SendToAgentOptions,
} from '@exawatt/core/desktop-bridge';

/**
 * Renderer-safe control plane for configured Agent Sources (ENG-010 C1/C2).
 *
 * The renderer may list what is configured, list the SSH aliases it could
 * offer, add/rename/detach a source, and — since C2 — connect one, read its
 * freshness, read the coworkers it projects, and save where each of them
 * belongs. It never receives connection material: every read goes through a
 * view projection, and the OS keychain lives entirely on this side.
 *
 * ENG-033 H2 opens exactly one command channel and no more: the operator can
 * ask a source for write access, read a coworker's primary conversation, send
 * to that conversation, and follow the reply. Three locks keep it that narrow.
 * The source grants the scope; `ConnectedGatewaySession` allows four write
 * methods and no admin method at all; and the send API here takes an Exawatt
 * Agent id, never a session key, so no renderer call can address a context
 * other than the coworker's primary conversation.
 */

let store: ConnectedSourceStore | null = null;
let runtime: ConnectedSourceRuntime | null = null;

function sourceStore(): ConnectedSourceStore {
  store ??= new ConnectedSourceStore({
    userDataDir: app.getPath('userData'),
    encryption: {
      isAvailable: () => safeStorage.isEncryptionAvailable(),
      encryptString: plain => safeStorage.encryptString(plain),
      decryptString: encrypted => safeStorage.decryptString(encrypted),
    },
  });
  return store;
}

/**
 * `logs/connected-sources.jsonl`, rotated alongside the other main-process
 * logs: refused projections, and since BUG-154 every operator act on a source
 * and every phase transition, in the fields `connected-source-diagnostics.ts`
 * allows and no others.
 *
 * A roster that comes back empty because the projection plan is corrupt looks
 * exactly like a roster that comes back empty because nobody is configured,
 * and a Connect that failed looks exactly like one that was cancelled, and in
 * the packaged app stdout goes nowhere. The recorder is bounded the way the
 * stall trace is, so a source stuck on its reconnect ladder cannot grow the
 * file without limit, and one that cannot write its file keeps its newest
 * lines and tries again (`createDiagnosticsLog`): instrumentation must never
 * keep a source from being read.
 */
/*
 * Two budgets over one file. What happens on its own (phase transitions,
 * above all the reconnect ladder of a server that stays away) and what the
 * operator does (Connect, Save, Detach, a refused projection) must not share
 * one: when they did, a day of retries spent the whole run's allowance and
 * the operator's own failed Connect then left no line (BUG-154 again).
 */
/*
 * Each budget refills (BUG-360): a server that stays away for weeks used to
 * spend the run's 600 lines and leave the rest of the run unrecorded. The
 * phase tracker already sums a reconnect ladder into a handful of lines, so
 * an hour of 120 holds many episodes. Both 24-hour windows at their
 * ceilings allow 1,200 records, plus notices and counts. A sliding day
 * can cross a refill and include twice as many records.
 */
const SOURCE_LOG_BUDGET: DiagnosticBudget = {
  perMinute: 30,
  perHour: 120,
  perDay: 600,
};
let diagnostics: {
  acts: DiagnosticRecorder;
  phases: DiagnosticRecorder;
} | null = null;
function openSourceDiagnostics(logDirectory: string): void {
  if (diagnostics) return;
  const file = createDiagnosticsLog(
    path.join(logDirectory, 'connected-sources.jsonl')
  );
  diagnostics = {
    acts: boundDiagnosticRecorder(file, SOURCE_LOG_BUDGET),
    phases: boundDiagnosticRecorder(file, SOURCE_LOG_BUDGET),
  };
}

function writeLine(
  budget: 'acts' | 'phases',
  event: string,
  fields: DiagnosticFields
): void {
  try {
    diagnostics?.[budget](event, fields);
  } catch {
    // Never load-bearing: a diagnostic that throws must not fail the act.
  }
}

function record(event: string, fields: DiagnosticFields): void {
  writeLine('acts', event, fields);
}

/**
 * Run one operator act and leave one line saying how it ended, including when
 * it threw. `base` carries only fields already made safe by the caller.
 */
async function recorded<T>(
  event: string,
  base: DiagnosticFields,
  run: () => Promise<T> | T,
  describe: (value: T) => DiagnosticFields
): Promise<T> {
  const startedAt = Date.now();
  let value: T;
  try {
    value = await run();
  } catch (error) {
    record(event, {
      ...base,
      ...describeThrown(error),
      elapsedMs: Date.now() - startedAt,
    });
    throw error;
  }
  let fields: DiagnosticFields;
  try {
    fields = describe(value);
  } catch {
    fields = { outcome: 'undescribed' };
  }
  record(event, { ...base, ...fields, elapsedMs: Date.now() - startedAt });
  return value;
}

const phases = createPhaseTracker();

function sourceRuntime(): ConnectedSourceRuntime {
  if (runtime) return runtime;
  const created = new ConnectedSourceRuntime({
    store: sourceStore(),
    plans: new FileConnectedAgentProjectionPlanStore(app.getPath('userData')),
    createSession: (record, context) =>
      new ConnectedGatewaySession(record, {
        /*
         * What Exawatt last saw behind this source. A fresh session has no
         * history of its own, and a relaunch is exactly when a Gateway swapped
         * for a different installation is least visible, so the runtime hands
         * the persisted binding back rather than letting the session learn it
         * only by watching.
         */
        knownIdentity: context.knownIdentity,
        recordDiagnostic: (event, fields) =>
          writeLine('acts', event, fields ?? {}),
        store: sourceStore(),
        openTunnel: openSshTunnel,
        resolveCredential: (transport, dependencies) => {
          const local = testLocalGatewaySource();
          return resolveGatewayCredential(transport, {
            ...dependencies,
            ...(local === undefined ? {} : { local }),
          });
        },
        remoteExec: createSshRemoteExec(),
        createClient: (config: OCClientConfig) => new OCClient(config),
        now: Date.now,
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: handle => clearTimeout(handle as NodeJS.Timeout),
      }),
    now: Date.now,
    recordDiagnostic: (event, fields) => writeLine('acts', event, fields ?? {}),
  });
  created.onChange(change => {
    broadcastToWindows(
      BrowserWindow.getAllWindows(),
      'connected-sources:changed',
      change
    );
    for (const line of phases.observe(change)) {
      writeLine('phases', line.event, line.fields);
    }
  });
  /*
   * Unlike `changed`, this one carries content, because a reply the operator
   * is waiting for is the one thing a pull cannot deliver in time. It stays
   * bounded per run in the runtime, and it is ordered by Exawatt's own
   * counter rather than by a Gateway frame sequence that resets per
   * connection.
   */
  created.onConversationUpdate(update => {
    broadcastToWindows(
      BrowserWindow.getAllWindows(),
      'connected-sources:conversation-updated',
      update
    );
  });
  runtime = created;
  return created;
}

function assertString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Invalid ${label}`);
  }
  if (value.length > 512) throw new Error(`Invalid ${label}`);
  return value;
}

/**
 * The renderer hands over Project and name decisions, never anything the
 * Gateway will see. Shapes are narrowed here; the runtime validates the
 * content and answers with issues rather than throwing.
 */
function readMappingInputs(value: unknown): AgentMappingInput[] {
  if (!Array.isArray(value)) throw new Error('Invalid agent mappings');
  if (value.length > 2_000) throw new Error('Invalid agent mappings');
  return value.map(candidate => {
    if (!candidate || typeof candidate !== 'object') {
      throw new Error('Invalid agent mappings');
    }
    const row = candidate as Record<string, unknown>;
    return {
      nativeAgentId: assertString(row.nativeAgentId, 'source Agent'),
      projectId: assertString(row.projectId, 'Project'),
      projectLabel:
        typeof row.projectLabel === 'string' ? row.projectLabel : undefined,
      displayNameOverride:
        typeof row.displayNameOverride === 'string'
          ? row.displayNameOverride
          : null,
    };
  });
}

/**
 * The paging request, narrowed. Only two fields exist, and neither of them
 * can name a context: which conversation is read follows from the Agent id.
 */
function readConversationRequest(value: unknown): ConversationRequest {
  if (!value || typeof value !== 'object') return {};
  const row = value as Record<string, unknown>;
  return {
    limit: typeof row.limit === 'number' ? row.limit : undefined,
    beforeTurnId:
      typeof row.beforeTurnId === 'string' ? row.beforeTurnId : undefined,
  };
}

/**
 * The outbound message, kept bounded across the boundary without swallowing
 * the runtime's own limit.
 *
 * One character past the limit is deliberate: cutting exactly at the limit
 * would make an over-long message arrive as a silently shortened one that
 * passes, and quietly sending most of what the operator wrote is worse than
 * telling them it was too long. The runtime refuses it with a sentence.
 */
function readMessageText(value: unknown): string {
  return typeof value === 'string'
    ? value.slice(0, MAX_MESSAGE_CHARACTERS + 1)
    : '';
}

function readSendOptions(value: unknown): SendToAgentOptions {
  if (!value || typeof value !== 'object') return {};
  const row = value as Record<string, unknown>;
  return {
    idempotencyKey:
      typeof row.idempotencyKey === 'string' ? row.idempotencyKey : undefined,
  };
}

export function registerConnectedSourcesIPC(logDirectory: string): void {
  // Reuse the known log directory. No path lookup can fail on the error path.
  openSourceDiagnostics(logDirectory);
  handleTrusted('connected-sources:list', async () =>
    sourceStore().listViews()
  );

  /**
   * Passive enumeration only. Listing an alias is not contacting a server;
   * selecting one is, and that happens through connect below.
   */
  handleTrusted('connected-sources:ssh-aliases', async () =>
    readSshAliasCandidates()
  );

  handleTrusted(
    'connected-sources:add',
    async (_event, input: AddConnectedSourceInput) => {
      if (!input || typeof input !== 'object') {
        throw new Error('Invalid source');
      }
      // The store validates exhaustively, including the alias injection guard.
      // This layer only refuses shapes that are not worth handing on.
      assertString(input.displayName, 'source name');
      const result = await recorded(
        'connected-sources.add',
        {},
        () => sourceStore().add(input),
        added => describeAdd(input, added)
      );
      if (!result.ok) return { ok: false as const, issues: result.issues };
      const view = sourceStore()
        .listViews()
        .find(candidate => candidate.id === result.record.id);
      return {
        ok: true as const,
        source: view ?? null,
        created: result.created,
      };
    }
  );

  handleTrusted(
    'connected-sources:rename',
    async (_event, id: unknown, displayName: unknown) => ({
      ok: sourceStore().rename(
        assertString(id, 'source id'),
        assertString(displayName, 'source name')
      ),
    })
  );

  /**
   * Connect one saved source and answer with the Agents it configures. This is
   * the operator act that reaches a server, and it is read-only end to end.
   */
  handleTrusted('connected-sources:connect', async (_event, id: unknown) => {
    const sourceId = assertString(id, 'source id');
    return recorded(
      'connected-sources.connect',
      { sourceId: safeSourceId(sourceId) },
      () => sourceRuntime().connect(sourceId),
      describeConnect
    );
  });

  /**
   * Per-source freshness. Reading it also resumes the sources the operator
   * already paired a device credential with, which is why nothing reconnects
   * at process boot: the first surface that asks is an operator opening the
   * app, not Electron starting up.
   */
  handleTrusted('connected-sources:status', async () => {
    const active = sourceRuntime();
    void active.observeSavedSources();
    return active.status();
  });

  /** The projected coworkers, for the roster. */
  handleTrusted('connected-sources:agents', async () => {
    const active = sourceRuntime();
    void active.observeSavedSources();
    return active.agents();
  });

  /**
   * Save the Project and name decisions the Connect flow collected. A mapping
   * edit is Exawatt's alone: this issues no Gateway call, so it cannot rename,
   * move, or disturb anything on the source.
   */
  handleTrusted(
    'connected-sources:map-agents',
    async (_event, id: unknown, mappings: unknown) => {
      const sourceId = assertString(id, 'source id');
      const inputs = readMappingInputs(mappings);
      return recorded(
        'connected-sources.map-agents',
        { sourceId: safeSourceId(sourceId) },
        () => sourceRuntime().mapAgents(sourceId, inputs),
        result => describeMapAgents(sourceId, result)
      );
    }
  );

  /** What Exawatt may do with each source. Reads state; asks nothing. */
  handleTrusted('connected-sources:command-authority', async () =>
    sourceRuntime().commandAuthority()
  );

  /**
   * Ask one source to raise Exawatt from observation to conversation
   * (ENG-033 H2). The Gateway may answer that a person has to approve the
   * device on the source itself, which is an answer rather than a failure.
   */
  handleTrusted(
    'connected-sources:request-command-authority',
    async (_event, id: unknown) => {
      const sourceId = assertString(id, 'source id');
      return recorded(
        'connected-sources.authority-request',
        { sourceId: safeSourceId(sourceId) },
        () => sourceRuntime().requestCommandAuthority(sourceId),
        result => describeAuthorityRequest(sourceId, result)
      );
    }
  );

  /**
   * Send access in one click (ENG-033 H2.4 P3): Exawatt runs the source's own
   * approval of its own pending request over the operator's SSH login, then
   * asks again. The log records how far it got, never the request id.
   */
  handleTrusted(
    'connected-sources:approve-command-authority',
    async (_event, id: unknown) => {
      const sourceId = assertString(id, 'source id');
      return recorded(
        'connected-sources.authority-approve',
        { sourceId: safeSourceId(sourceId) },
        () => sourceRuntime().approveCommandAuthority(sourceId),
        result => describeAuthorityRequest(sourceId, result)
      );
    }
  );

  /** Hand write access back and keep observing. */
  handleTrusted(
    'connected-sources:relinquish-command-authority',
    async (_event, id: unknown) =>
      sourceRuntime().relinquishCommandAuthority(assertString(id, 'source id'))
  );

  /**
   * One coworker's primary conversation, bounded. `chat.history` is a read, so
   * this needs no command authority and works on a read-only source.
   */
  handleTrusted(
    'connected-sources:conversation',
    async (_event, agentId: unknown, request: unknown) =>
      sourceRuntime().conversation(
        assertString(agentId, 'Agent id'),
        readConversationRequest(request)
      )
  );

  /**
   * Send to that conversation and nothing else.
   *
   * The channel takes an Exawatt Agent id, and the runtime resolves the
   * address from the projection. There is deliberately no session-key
   * parameter here or anywhere above it: a renderer that opens a cron run or
   * a delegated child to read it still has no way to aim a message at one.
   */
  handleTrusted(
    'connected-sources:send',
    async (_event, agentId: unknown, text: unknown, options: unknown) =>
      sourceRuntime().send(
        assertString(agentId, 'Agent id'),
        readMessageText(text),
        readSendOptions(options)
      )
  );

  /**
   * Stop observing. The remote installation keeps working, its coworkers stay
   * in the roster as last-known, and their freshness says so.
   */
  handleTrusted('connected-sources:disconnect', async (_event, id: unknown) => {
    const sourceId = assertString(id, 'source id');
    return recorded(
      'connected-sources.disconnect',
      { sourceId: safeSourceId(sourceId) },
      () => sourceRuntime().disconnect(sourceId),
      result => describeOk(sourceId, result)
    );
  });

  /**
   * Detach. Exawatt forgets the source and its stored credential. The remote
   * installation, its Agents, workspaces, history, and automations are not
   * touched, and the paired device stays revocable on the source itself.
   */
  handleTrusted('connected-sources:detach', async (_event, id: unknown) => {
    const sourceId = assertString(id, 'source id');
    // Order matters. The runtime releases what this process holds — the
    // session, its last snapshot, and this source's rows in the projection
    // plan — while the record is still there to describe it; the store then
    // removes the record and the credential. Reversed, the runtime would be
    // detaching a source it can no longer name.
    return recorded(
      'connected-sources.detach',
      { sourceId: safeSourceId(sourceId) },
      async () => {
        await sourceRuntime().detach(sourceId);
        phases.forget(sourceId);
        return { ok: sourceStore().remove(sourceId) };
      },
      result => describeOk(sourceId, result)
    );
  });
}

/**
 * Quitting Exawatt detaches observation, never execution. Every session
 * closes exactly once; no remote work is paused, stopped, or rescheduled.
 * Called by the shutdown sequence's final cleanup, after the operator has
 * confirmed the quit: a cancelled "Quit and Stop?" keeps every source live.
 */
export function disposeConnectedSources(): Promise<void> {
  return runtime?.dispose() ?? Promise.resolve();
}
