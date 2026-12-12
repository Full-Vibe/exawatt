'use client';

/**
 * React access to the bus. The client comes from context: the live client by
 * default, the Demo client wherever the Demo Workspace provides it, so a
 * surface never decides which bus it is reading.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { readRetry } from '@/lib/bridge';
import { useLatestRequest } from '@/hooks/use-latest-request';
import { refusedSend, type BusClient } from './client';
import { createLiveBusClient } from './live-client';
import { useSeenThrough, useSeenThroughEach } from './read-state';
import { agentUnreadCount, unreadCount, upsertMessage } from './selectors';
import type { MessageRecord, BusSendResult } from '@exawatt/core';

let liveClient: BusClient | null = null;
function defaultClient(): BusClient {
  liveClient ??= createLiveBusClient();
  return liveClient;
}

const BusClientContext = createContext<BusClient | null>(null);

export function BusClientProvider({
  client,
  children,
}: {
  client: BusClient;
  children: ReactNode;
}) {
  return (
    <BusClientContext.Provider value={client}>
      {children}
    </BusClientContext.Provider>
  );
}

export function useBusClient(): BusClient {
  return useContext(BusClientContext) ?? defaultClient();
}

export type BusMessagesState =
  | { status: 'loading' }
  | { status: 'ok'; messages: MessageRecord[] }
  | { status: 'unavailable'; reason: string }
  | { status: 'error'; message: string; retry?: () => void };

const LOADING = { status: 'loading' } as const;

/**
 * Team and Fleet follow the same Project ledger. Only pushes racing a
 * read need buffering: while waiting to retry the next list already owns
 * the durable messages. One subscription covers the whole selection.
 */
function useLedgers(projectIds: readonly string[]) {
  const client = useBusClient();
  const reads = useLatestRequest();
  const [current, setCurrent] = useState(() => ({
    client,
    projectIds,
    states: new Map<string, BusMessagesState>(),
    push: null as ((message: MessageRecord) => void) | null,
  }));

  useEffect(() => {
    const ticket = reads.begin();
    const retries = new Map(projectIds.map(id => [id, readRetry()]));
    const early = new Map<string, Map<string, MessageRecord>>();
    const states = new Map<string, BusMessagesState>();
    const publish = (id: string, state: BusMessagesState) => {
      states.set(id, state);
      setCurrent({ client, projectIds, states: new Map(states), push });
    };
    function push(message: MessageRecord) {
      const id = message.projectId;
      if (!ticket.current || !retries.has(id)) return;
      const state = states.get(id);
      if (state?.status === 'ok') {
        publish(id, {
          status: 'ok',
          messages: upsertMessage(state.messages, message),
        });
      } else {
        early.get(id)?.set(message.id, message);
      }
    }
    const unsubscribe = projectIds.length ? client.subscribe(push) : undefined;
    for (const [id, retry] of retries) {
      const load = async () => {
        if (!ticket.current || early.has(id)) return;
        const pending = new Map<string, MessageRecord>();
        early.set(id, pending);
        const result = await client.list(id);
        if (!ticket.current) return;
        early.delete(id);
        if (result.ok) {
          retry.reset();
          let messages = result.records;
          for (const message of pending.values())
            messages = upsertMessage(messages, message);
          publish(id, { status: 'ok', messages });
        } else if ('unavailable' in result) {
          publish(id, { status: 'unavailable', reason: result.reason });
        } else {
          publish(id, {
            status: 'error',
            message: result.reason,
            retry: () => {
              if (!ticket.current || early.has(id)) return;
              retry.reset();
              publish(id, LOADING);
              void load();
            },
          });
          retry.schedule(() => void load());
        }
      };
      void load();
    }
    return () => {
      reads.invalidate();
      for (const retry of retries.values()) retry.reset();
      unsubscribe?.();
    };
  }, [client, projectIds, reads]);

  const publishSent = current.push;
  const send = useCallback(
    async (projectId: string, to: string, text: string) => {
      const ticket = reads.current();
      const result = await client.send({
        projectId,
        to: [to],
        text,
        kind: 'operator',
      });
      if (
        result.ok &&
        result.record.projectId === projectId &&
        ticket.current
      ) {
        publishSent?.(result.record);
      }
      return result;
    },
    [client, reads, publishSent]
  );

  // Never expose the previous Project's messages while the effect switches.
  return {
    states:
      current.client === client && current.projectIds === projectIds
        ? current.states
        : null,
    send,
  };
}

/**
 * One Project's messages in ledger order, kept current by the bus's push.
 * `null` Project reads nothing (and is not `unavailable`).
 */
export function useBusMessages(projectId: string | null): {
  state: BusMessagesState;
  /** Send as operator to one Session of this Project. */
  send: (to: string, text: string) => Promise<BusSendResult>;
} {
  const ids = useMemo(() => (projectId ? [projectId] : []), [projectId]);
  const { states, send } = useLedgers(ids);
  const sendHere = useCallback(
    async (to: string, text: string) =>
      projectId
        ? send(projectId, to, text)
        : refusedSend('Open a Project first'),
    [projectId, send]
  );
  return {
    state: (projectId && states?.get(projectId)) || LOADING,
    send: sendHere,
  };
}

/** Unread in one Project: the Chatter tab's badge. */
export function useProjectUnread(
  projectId: string | null,
  state: BusMessagesState
): number | null {
  const seen = useSeenThrough(projectId);
  return useMemo(
    () => (state.status === 'ok' ? unreadCount(state.messages, seen) : null),
    [seen, state]
  );
}

/** One Agent on the bus: the Session and the Project it is scoped to. */
interface BusParticipant {
  projectId: string;
  sessionId: string;
}

/**
 * Unread messages each Agent sent or received, for Fleet's selection panel
 * (ENG-004 V4.2, packet P5), by Session id. Each distinct Project is read
 * once and followed through one subscription, however many Agents are
 * selected; the reading position is the Chatter tab's, so the two never
 * disagree. An Agent whose Project could not be read has no count until recovery.
 */
export function useSessionUnread(
  participants: readonly BusParticipant[]
): ReadonlyMap<string, number> {
  const projectKey = [...new Set(participants.map(entry => entry.projectId))]
    .sort()
    .join('\u001f');
  const projectIds = useMemo(
    () => (projectKey ? projectKey.split('\u001f') : []),
    [projectKey]
  );
  const { states } = useLedgers(projectIds);
  const seen = useSeenThroughEach(projectIds);
  return useMemo(() => {
    const counts = new Map<string, number>();
    for (const { projectId, sessionId } of participants) {
      const state = states?.get(projectId);
      if (state?.status === 'ok')
        counts.set(
          sessionId,
          agentUnreadCount(state.messages, seen.get(projectId) ?? 0, sessionId)
        );
    }
    return counts;
  }, [states, participants, seen]);
}
