'use client';

import { useEffect, useSyncExternalStore } from 'react';
import { createLatestRequest } from '@/hooks/use-latest-request';
import { callBridge, readBridge, readRetry } from '@/lib/bridge';
import type {
  AgentNameRecord,
  AgentNameRequest,
  AgentRenameResult,
} from '@exawatt/core';

/**
 * The renderer's read of Agent names (ENG-029 C4).
 *
 * Electron main owns the names (`electron/main/pty/agent-name-store.ts`);
 * this module mirrors them for every surface that prints one, so the tab,
 * the Team tile, the Fleet label and ⌘K all read the same name at the same
 * moment. It never invents a name: a Session main has not named yet reads
 * as `null`, and Demo Mode publishes its own fixture names through the same
 * door.
 */

export type AgentNames = ReadonlyMap<string, AgentNameRecord>;

const EMPTY: AgentNames = new Map();

let snapshot: AgentNames = EMPTY;
const listeners = new Set<() => void>();
let bridgeAttached = false;

function emit(): void {
  for (const listener of listeners) listener();
}

/** Replace the whole mirror. Main's push and Demo Mode both land here. */
export function publishAgentNames(records: readonly AgentNameRecord[]): void {
  snapshot = new Map(records.map(record => [record.durableSessionId, record]));
  emit();
}

/** Merge records main answered for one request, without dropping others. */
function mergeAgentNames(records: readonly AgentNameRecord[]): void {
  if (records.length === 0) return;
  const next = new Map(snapshot);
  for (const record of records) next.set(record.durableSessionId, record);
  snapshot = next;
  emit();
}

function attachBridge(): void {
  if (bridgeAttached || typeof window === 'undefined') return;
  const pty = window.electron?.pty;
  if (!pty?.agentNames || !pty.onAgentNamesChanged) return;
  bridgeAttached = true;
  const retry = readRetry();
  const reads = createLatestRequest();
  const seed = reads.begin();
  pty.onAgentNamesChanged(records => {
    reads.invalidate();
    retry.reset();
    publishAgentNames(records);
  });
  const load = async () => {
    const outcome = await readBridge('pty.agentNames', () => pty.agentNames());
    if (!seed.current) return;
    if (outcome.status !== 'answered') {
      retry.schedule(() => void load());
      return;
    }
    // A name assigned or renamed while reading wins over an older snapshot.
    const next = new Map(
      outcome.value.map(record => [record.durableSessionId, record])
    );
    for (const [id, record] of snapshot) next.set(id, record);
    snapshot = next;
    emit();
  };
  void load();
}

function subscribe(listener: () => void): () => void {
  attachBridge();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function read(): AgentNames {
  return snapshot;
}

function readServer(): AgentNames {
  return EMPTY;
}

/** Every Agent's name, by durable Session id. */
export function useAgentNames(): AgentNames {
  return useSyncExternalStore(subscribe, read, readServer);
}

/** One Agent's name, or null while main has not named it. */
export function agentNameOf(
  names: AgentNames,
  durableSessionId: string | null | undefined
): string | null {
  return durableSessionId ? (names.get(durableSessionId)?.name ?? null) : null;
}

/** One request's inputs: a changed input is a new question for main. */
function requestKey(request: AgentNameRequest): string {
  return [
    request.durableSessionId,
    request.projectKey,
    request.harness,
    request.preferredName ?? '',
  ].join('\u001f');
}

/** Requests main is answering now: asked once, however often the layout
 *  changes meanwhile. */
const inFlight = new Set<string>();
/** Requests main answered it can never satisfy, with its reason: never
 *  asked again until their inputs change (a new key). */
const skipped = new Map<string, string>();

export function useRequestedAgentNames(requests: readonly AgentNameRequest[]) {
  useEffect(() => {
    void ensureAgentNames(requests);
  }, [requests]);
  // Only unmount withdraws all outstanding work. A normal re-render must
  // keep an unchanged request on its original backoff.
  useEffect(
    () => () => {
      void ensureAgentNames([]);
    },
    []
  );
}

const retry = readRetry();
let wanted = new Map<string, AgentNameRequest>();
const deferred = new Set<string>();

/** The layout supplies the complete outstanding set. Retry only its still
 * missing names. A skip from main is terminal for those exact inputs, a
 * timeout, a rejection or a partial answer is not. */
export async function ensureAgentNames(
  requests: readonly AgentNameRequest[]
): Promise<void> {
  wanted = new Map(requests.map(request => [requestKey(request), request]));
  for (const key of deferred) if (!wanted.has(key)) deferred.delete(key);
  if (!deferred.size) retry.reset();
  await requestNames();
}

async function requestNames(): Promise<void> {
  const pty = typeof window === 'undefined' ? undefined : window.electron?.pty;
  if (!pty?.ensureAgentNames) return;
  const asking = [...wanted].filter(
    ([key]) => !inFlight.has(key) && !skipped.has(key) && !deferred.has(key)
  );
  if (!asking.length) return;
  for (const [key] of asking) inFlight.add(key);
  const outcome = await readBridge(
    'pty.ensureAgentNames',
    () => pty.ensureAgentNames(asking.map(([, request]) => request)),
    answer => answer.records.length + answer.skipped.length >= asking.length
  );
  const answer = outcome.status === 'answered' ? outcome.value : null;
  const records = new Map(
    answer?.records.map(record => [record.durableSessionId, record])
  );
  const reasons = new Map(
    answer?.skipped.map(skip => [skip.durableSessionId, skip.reason])
  );
  const fresh: AgentNameRecord[] = [];
  for (const [key, request] of asking) {
    inFlight.delete(key);
    if (!wanted.has(key)) continue;
    const record = records.get(request.durableSessionId);
    const reason = reasons.get(request.durableSessionId);
    if (record) fresh.push(record);
    else if (reason !== undefined) skipped.set(key, reason);
    else {
      deferred.add(key);
      continue;
    }
    wanted.delete(key);
  }
  if (deferred.size)
    retry.schedule(() => {
      deferred.clear();
      void requestNames();
    });
  else retry.reset();
  mergeAgentNames(fresh);
}

/** The operator's rename, answered by main with the name or the reason. */
export async function renameAgent(
  durableSessionId: string,
  name: string
): Promise<AgentRenameResult> {
  const pty = typeof window === 'undefined' ? undefined : window.electron?.pty;
  if (!pty?.renameAgent) {
    return {
      ok: false,
      code: 'unknown',
      reason: 'Renaming is available in the desktop app',
    };
  }
  const outcome = await callBridge('pty.renameAgent', () =>
    pty.renameAgent(durableSessionId, name)
  );
  if (outcome.status !== 'answered')
    return {
      ok: false,
      code: 'unknown',
      reason:
        outcome.status === 'unanswered'
          ? 'Check the Agent name before renaming again.'
          : outcome.message,
    };
  const result = outcome.value;
  if (result.ok) mergeAgentNames([result.record]);
  return result;
}
