import { networkInterfaces } from 'os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HarnessEventChannel, GUARD_TIMEOUT_SECONDS } from './channel';
import { createSafetyGuard } from '../safety/safety-guard';
import { claudeHookEvent } from './claude-hooks';
import type { HarnessEvent } from './delegation-state';

/**
 * The channel against a REAL loopback listener (ENG-023 D1). The security and
 * fail-open properties here are the ones that decide whether this is safe to
 * put in front of a user's agent, so they are exercised over actual HTTP
 * rather than asserted against a mock.
 */

let channel: HarnessEventChannel | null = null;

afterEach(() => {
  channel?.stop();
  channel = null;
});

async function started(): Promise<HarnessEventChannel> {
  channel = new HarnessEventChannel({ now: () => 1_000 });
  expect(await channel.start()).toBe(true);
  return channel;
}

function collect(target: HarnessEventChannel): Array<[string, HarnessEvent]> {
  const seen: Array<[string, HarnessEvent]> = [];
  target.on('event', (id: string, event: HarnessEvent) =>
    seen.push([id, event])
  );
  return seen;
}

async function post(
  registration: { port: number },
  body: unknown,
  headers: Record<string, string> = {}
): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${registration.port}/hook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  await response.text();
  return response.status;
}

describe('HarnessEventChannel', () => {
  it('routes a token to its Session and normalizes the payload', async () => {
    const target = await started();
    const seen = collect(target);
    const registration = target.register('pty-1', claudeHookEvent)!;
    expect(registration).toBeTruthy();

    expect(
      await post(
        registration,
        {
          hook_event_name: 'SubagentStart',
          agent_id: 'a1',
          agent_type: 'Explore',
        },
        { 'x-exawatt-token': registration.token }
      )
    ).toBe(200);

    expect(seen).toEqual([
      [
        'pty-1',
        { kind: 'child-start', childId: 'a1', agentType: 'Explore', at: 1_000 },
      ],
    ]);
  });

  it('answers a guard post with the guard’s decision and emits nothing (ENG-044)', async () => {
    const target = await started();
    const seen = collect(target);
    const registration = target.register('pty-1', claudeHookEvent)!;
    const decided: Array<[string, unknown]> = [];
    target.setGuard(async (sessionId, payload) => {
      decided.push([sessionId, payload]);
      return { hookSpecificOutput: { permissionDecision: 'deny' } };
    });
    const guardPost = async (body: string, token = registration.token) => {
      const response = await fetch(
        `http://127.0.0.1:${registration.port}/guard`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-exawatt-token': token,
          },
          body,
        }
      );
      return { status: response.status, body: await response.json() };
    };

    expect(await guardPost(JSON.stringify({ tool_name: 'Bash' }))).toEqual({
      status: 200,
      body: { hookSpecificOutput: { permissionDecision: 'deny' } },
    });
    expect(decided).toEqual([['pty-1', { tool_name: 'Bash' }]]);
    expect(seen).toEqual([]);

    // Anything that goes wrong is "no decision": the harness proceeds.
    expect((await guardPost('not json')).body).toEqual({});
    target.setGuard(async () => {
      throw new Error('listing failed');
    });
    expect((await guardPost('{}')).body).toEqual({});
    target.setGuard(null);
    expect((await guardPost('{}')).body).toEqual({});
    // And a stranger's token decides nothing.
    expect((await guardPost('{}', 'wrong')).status).toBe(404);
  });

  it('audits the answer dispatched when the deadline crosses after judgment', async () => {
    let now = 100;
    const target = new HarnessEventChannel({ now: () => now });
    channel = target;
    expect(await target.start()).toBe(true);
    const registration = target.register('pty-1', claudeHookEvent)!;
    const record = vi.fn();
    const judge = createSafetyGuard({
      controls: () => ({ processKillGuard: true }),
      protectedPids: () => new Set([4242]),
      sessionRootPid: () => null,
      run: async () => {
        throw new Error('listing unavailable');
      },
      record,
      now: () => now,
    });
    let decided = false;
    target.setGuard(async (id, payload, hook) => {
      const verdict = await judge(id, payload, hook);
      decided = verdict !== null;
      now += GUARD_TIMEOUT_SECONDS * 1000;
      return verdict;
    });
    const response = await fetch(
      `http://127.0.0.1:${registration.port}/guard`,
      {
        method: 'POST',
        headers: { 'x-exawatt-token': registration.token },
        body: JSON.stringify({
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command: 'pkill -f Slack' },
        }),
      }
    );
    expect(await response.json()).toEqual({});
    expect(decided).toBe(true);
    expect(record).not.toHaveBeenCalledWith('safety.denied', expect.anything());
    expect(record).toHaveBeenCalledWith(
      'safety.undecided',
      expect.objectContaining({ outcome: 'unanswered', concluded: 'refused' })
    );
  });

  it('expires the verdict even before a delayed close callback', async () => {
    let now = 100;
    const target = new HarnessEventChannel({ now: () => now });
    channel = target;
    expect(await target.start()).toBe(true);
    const registration = target.register('pty-1', claudeHookEvent)!;
    const waiting: boolean[] = [];
    target.setGuard(async (_id, _payload, hook) => {
      waiting.push(hook.waiting());
      now += GUARD_TIMEOUT_SECONDS * 1000;
      waiting.push(hook.waiting());
      return { decision: 'deny' };
    });
    const response = await fetch(
      `http://127.0.0.1:${registration.port}/guard`,
      {
        method: 'POST',
        headers: { 'x-exawatt-token': registration.token },
        body: '{}',
      }
    );
    expect(await response.json()).toEqual({});
    expect(waiting).toEqual([true, false]);
  });

  it('tells the guard when the hook request closed before it answered (BUG-364)', async () => {
    const target = await started();
    const registration = target.register('pty-1', claudeHookEvent)!;
    let release!: () => void;
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    const seenWaiting: boolean[] = [];
    let judged!: () => void;
    const finished = new Promise<void>(resolve => {
      judged = resolve;
    });
    let observe: (() => boolean) | null = null;
    target.setGuard(async (_sessionId, _payload, hook) => {
      seenWaiting.push(hook.waiting());
      observe = () => hook.waiting();
      await held;
      seenWaiting.push(hook.waiting());
      judged();
      return { hookSpecificOutput: { permissionDecision: 'deny' } };
    });

    // The harness's hook gives up: its timeout passes and it hangs up.
    const hangUp = new AbortController();
    const post = fetch(`http://127.0.0.1:${registration.port}/guard`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-exawatt-token': registration.token,
      },
      body: JSON.stringify({ tool_name: 'Bash' }),
      signal: hangUp.signal,
    }).catch(() => null);
    await vi.waitFor(() => expect(observe).not.toBeNull());
    hangUp.abort();
    await post;
    await vi.waitFor(() => expect(observe!()).toBe(false));
    release();
    await finished;

    expect(seenWaiting).toEqual([true, false]);
  });

  it('keeps two live Sessions apart', async () => {
    const target = await started();
    const seen = collect(target);
    const one = target.register('pty-1', claudeHookEvent)!;
    const two = target.register('pty-2', claudeHookEvent)!;
    expect(one.token).not.toBe(two.token);

    await post(
      one,
      { hook_event_name: 'Stop' },
      { 'x-exawatt-token': one.token }
    );
    await post(
      two,
      { hook_event_name: 'Stop' },
      { 'x-exawatt-token': two.token }
    );

    expect(seen.map(([id]) => id)).toEqual(['pty-1', 'pty-2']);
  });

  it('refuses an absent, wrong, or released token', async () => {
    const target = await started();
    const seen = collect(target);
    const registration = target.register('pty-1', claudeHookEvent)!;

    expect(await post(registration, { hook_event_name: 'Stop' })).toBe(404);
    expect(
      await post(
        registration,
        { hook_event_name: 'Stop' },
        { 'x-exawatt-token': 'guessed' }
      )
    ).toBe(404);

    target.release('pty-1');
    expect(
      await post(
        registration,
        { hook_event_name: 'Stop' },
        { 'x-exawatt-token': registration.token }
      )
    ).toBe(404);
    expect(seen).toEqual([]);
  });

  it('retires the previous token when a Session relaunches', async () => {
    const target = await started();
    const seen = collect(target);
    const first = target.register('pty-1', claudeHookEvent)!;
    const second = target.register('pty-1', claudeHookEvent)!;

    expect(
      await post(
        first,
        { hook_event_name: 'Stop' },
        { 'x-exawatt-token': first.token }
      )
    ).toBe(404);
    expect(
      await post(
        second,
        { hook_event_name: 'Stop' },
        { 'x-exawatt-token': second.token }
      )
    ).toBe(200);
    expect(seen).toHaveLength(1);
  });

  it('answers a malformed body without emitting or throwing', async () => {
    const target = await started();
    const seen = collect(target);
    const registration = target.register('pty-1', claudeHookEvent)!;
    expect(
      await post(registration, '{not json', {
        'x-exawatt-token': registration.token,
      })
    ).toBe(200);
    expect(seen).toEqual([]);
  });

  it('contains a normalizer failure and keeps serving later events', async () => {
    const target = await started();
    const broken = target.register('pty-broken', () => {
      throw new Error('malformed provider event');
    })!;
    expect(await post(broken, {}, { 'x-exawatt-token': broken.token })).toBe(
      200
    );

    const seen = collect(target);
    const healthy = target.register('pty-healthy', claudeHookEvent)!;
    expect(
      await post(
        healthy,
        { hook_event_name: 'Stop' },
        { 'x-exawatt-token': healthy.token }
      )
    ).toBe(200);
    expect(seen).toHaveLength(1);
  });

  it('drops an oversized body instead of buffering it', async () => {
    const target = await started();
    const seen = collect(target);
    const oversized: number[] = [];
    target.on('oversized', () => oversized.push(1));
    const registration = target.register('pty-1', claudeHookEvent)!;
    expect(
      await post(
        registration,
        JSON.stringify({
          hook_event_name: 'Stop',
          filler: 'x'.repeat(5 * 1024 * 1024),
        }),
        { 'x-exawatt-token': registration.token }
      )
    ).toBe(200);
    expect(seen).toEqual([]);
    expect(oversized).toHaveLength(1);
  });

  it('ignores non-POST traffic', async () => {
    const target = await started();
    const registration = target.register('pty-1', claudeHookEvent)!;
    const response = await fetch(`http://127.0.0.1:${registration.port}/hook`, {
      headers: { 'x-exawatt-token': registration.token },
    });
    await response.text();
    expect(response.status).toBe(404);
  });

  it('binds loopback only', async () => {
    // A listener reachable from the LAN would expose an event sink to the
    // network, so the bind address is asserted rather than assumed. Probing
    // 0.0.0.0 would prove nothing — the OS routes it back to this host — so
    // this dials a real external interface. Skipped, visibly, on a host that
    // has none (some CI containers).
    const external = Object.values(networkInterfaces())
      .flat()
      .find(item => item && item.family === 'IPv4' && !item.internal);
    if (!external) {
      expect(external).toBeUndefined();
      return;
    }
    const target = await started();
    const registration = target.register('pty-1', claudeHookEvent)!;
    await expect(
      fetch(`http://${external.address}:${registration.port}/hook`, {
        method: 'POST',
        body: '{}',
        signal: AbortSignal.timeout(1_500),
      })
    ).rejects.toThrow();
  });

  it('survives a client that hangs up mid-request', async () => {
    // `error` and `end` can both fire for one request. A second response would
    // throw ERR_HTTP_HEADERS_SENT inside an event handler, and an uncaught
    // throw here would take down the main process over a hook delivery.
    const target = await started();
    const registration = target.register('pty-1', claudeHookEvent)!;
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on('uncaughtException', onUncaught);
    try {
      const controller = new AbortController();
      const inflight = fetch(`http://127.0.0.1:${registration.port}/hook`, {
        method: 'POST',
        headers: { 'x-exawatt-token': registration.token },
        body: JSON.stringify({ hook_event_name: 'Stop' }),
        signal: controller.signal,
      }).catch(() => undefined);
      controller.abort();
      await inflight;
      await new Promise(done => setTimeout(done, 150));
    } finally {
      process.off('uncaughtException', onUncaught);
    }
    expect(uncaught).toEqual([]);
    // and the channel still serves the next request
    expect(
      await post(
        registration,
        { hook_event_name: 'Stop' },
        { 'x-exawatt-token': registration.token }
      )
    ).toBe(200);
  });

  it('registers nothing before it is listening, so a launch just goes unwatched', () => {
    const idle = new HarnessEventChannel();
    expect(idle.listening).toBe(false);
    expect(idle.register('pty-1', claudeHookEvent)).toBeNull();
  });

  it('is safe to start twice', async () => {
    const target = await started();
    const port = target.register('pty-1', claudeHookEvent)!.port;
    expect(await target.start()).toBe(true);
    expect(target.register('pty-2', claudeHookEvent)!.port).toBe(port);
  });

  describe('the bus paths (ENG-029 C4)', () => {
    async function busPost(
      port: number,
      verb: string,
      body: string,
      token?: string
    ): Promise<{ status: number; text: string }> {
      const response = await fetch(`http://127.0.0.1:${port}/bus/${verb}`, {
        method: 'POST',
        headers: token ? { 'x-exawatt-token': token } : {},
        body,
      });
      return { status: response.status, text: await response.text() };
    }

    it('hands a bus token’s Session, the verb and the body to the bus, and answers its text', async () => {
      const target = await started();
      const calls: [string, string, string][] = [];
      target.setBusHandler(async (sessionId, verb, body) => {
        calls.push([sessionId, verb, body]);
        return { status: 200, text: 'Sent.' };
      });
      const bus = target.registerBus('pty-1')!;
      expect(await busPost(bus.port, 'send', '@x\nhi', bus.token)).toEqual({
        status: 200,
        text: 'Sent.\n',
      });
      expect(calls).toEqual([['pty-1', 'send', '@x\nhi']]);
    });

    it('keeps the two token kinds apart: a hook token never speaks on the bus, a bus token never posts an event', async () => {
      const target = await started();
      const seen = collect(target);
      const calls: string[] = [];
      target.setBusHandler(async sessionId => {
        calls.push(sessionId);
        return { status: 200, text: '' };
      });
      const hook = target.register('pty-1', claudeHookEvent)!;
      const bus = target.registerBus('pty-1')!;
      expect((await busPost(hook.port, 'agents', '', hook.token)).status).toBe(
        403
      );
      expect(
        await post(
          bus,
          { hook_event_name: 'Stop' },
          { 'x-exawatt-token': bus.token }
        )
      ).toBe(404);
      expect(calls).toEqual([]);
      expect(seen).toEqual([]);
    });

    it('refuses a released or unknown bus token, and an oversized body', async () => {
      const target = await started();
      target.setBusHandler(async () => ({ status: 200, text: 'ok' }));
      const bus = target.registerBus('pty-1')!;
      target.releaseBus('pty-1');
      expect((await busPost(bus.port, 'agents', '', bus.token)).status).toBe(
        403
      );
      expect((await busPost(bus.port, 'agents', '')).status).toBe(403);
      const fresh = target.registerBus('pty-2')!;
      expect(
        (await busPost(fresh.port, 'send', 'x'.repeat(70 * 1024), fresh.token))
          .status
      ).toBe(413);
    });

    it('answers a failing bus handler without breaking the channel', async () => {
      const target = await started();
      target.setBusHandler(async () => {
        throw new Error('disk full');
      });
      const bus = target.registerBus('pty-1')!;
      const answer = await busPost(bus.port, 'send', '@x\nhi', bus.token);
      expect(answer.status).toBe(500);
      expect(answer.text).toContain('disk full');
    });
  });
});
