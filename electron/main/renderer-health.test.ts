import { describe, expect, it } from 'vitest';
import { RECOVERY_BUDGET } from './process-recovery';
import { createRendererHealthWatch } from './renderer-health';
import type { RendererServerHealth } from './renderer-server';

/**
 * The watch against the server's two questions as `renderer-server.ts`
 * answers them: `health` resolves one of its five states, and `replace`
 * resolves once a new server answers or rejects with why it did not.
 */
function world(initial: RendererServerHealth = 'serving') {
  const log: string[] = [];
  const records: Array<[string, Record<string, unknown> | undefined]> = [];
  const state = {
    health: initial as RendererServerHealth | Promise<RendererServerHealth>,
    quitting: false,
    replaceFails: null as string | null,
    replacing: null as Promise<void> | null,
    now: 0,
  };
  const watch = createRendererHealthWatch({
    record: (event, fields) => void records.push([event, fields]),
    isQuitting: () => state.quitting,
    health: async () => state.health,
    replace: async () => {
      log.push('replace');
      if (state.replacing) await state.replacing;
      if (state.replaceFails) throw new Error(state.replaceFails);
      state.health = 'serving';
    },
    openWorkspace: () => log.push('open'),
    showFailure: failure => log.push(`show:${failure.reason}`),
    now: () => state.now,
  });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const events = () => records.map(([event]) => event);
  return { watch, state, log, records, events, settle };
}

const REFUSED = { errorCode: -102, errorDescription: 'ERR_CONNECTION_REFUSED' };

describe('renderer health watch', () => {
  // BUG-365 (11.3): a server alive and not answering exits nothing, so the
  // exit supervisor never fired and the window stayed blank.
  it('replaces a server that is alive and does not answer, then opens the workspace', async () => {
    const { watch, log, records, settle } = world('not-answering');

    watch.loadFailed(REFUSED);
    await settle();

    expect(log).toEqual(['replace', 'open']);
    expect(records).toContainEqual([
      'renderer.load-failed',
      { ...REFUSED, server: 'not-answering', action: 'replace' },
    ]);
    expect(records.map(([event]) => event)).toContain(
      'renderer-server.replaced'
    );
  });

  it('reloads a failed load when the server answers', async () => {
    const { watch, log, settle } = world('serving');
    watch.loadFailed(REFUSED);
    await settle();
    expect(log).toEqual(['open']);
  });

  it('shows the failure with its reason once reloading has not helped', async () => {
    const { watch, log, records, settle } = world('serving');
    for (let attempt = 0; attempt <= RECOVERY_BUDGET.attempts; attempt += 1) {
      watch.loadFailed(REFUSED);
      await settle();
    }

    expect(log.filter(entry => entry === 'open')).toHaveLength(
      RECOVERY_BUDGET.attempts
    );
    expect(log.at(-1)).toBe(
      'show:The workspace did not load (ERR_CONNECTION_REFUSED)'
    );
    expect(records.at(-1)).toEqual([
      'renderer.load-failed',
      { ...REFUSED, server: 'serving', action: 'show' },
    ]);
  });

  it('shows why a replacement failed, and records it', async () => {
    const { watch, state, log, events, settle } = world('not-answering');
    state.replaceFails = 'Timed out starting the packaged renderer';

    watch.loadStalled({ waitedMs: 30_000 });
    await settle();

    expect(log).toEqual([
      'replace',
      'show:Timed out starting the packaged renderer',
    ]);
    expect(events()).toContain('renderer-server.replace-failed');
  });

  it('leaves a server that died to the supervisor that restarts it', async () => {
    for (const health of ['down', 'starting'] as const) {
      const { watch, log, records, settle } = world(health);
      watch.loadFailed(REFUSED);
      await settle();
      expect(log).toEqual([]);
      expect(records).toEqual([
        [
          'renderer.load-failed',
          { ...REFUSED, server: health, action: 'none' },
        ],
      ]);
    }
  });

  it('records a load that never finished, and leaves a serving server alone', async () => {
    const { watch, log, records, settle } = world('serving');
    watch.loadStalled({ waitedMs: 30_000 });
    await settle();
    expect(log).toEqual([]);
    expect(records).toEqual([
      [
        'renderer.load-stalled',
        { waitedMs: 30_000, server: 'serving', action: 'none' },
      ],
    ]);
  });

  it('asks on wake, and says nothing when the server answers', async () => {
    const healthy = world('serving');
    healthy.watch.woke();
    await healthy.settle();
    expect(healthy.records).toEqual([]);
    expect(healthy.log).toEqual([]);

    const hung = world('not-answering');
    hung.watch.woke();
    await hung.settle();
    expect(hung.log).toEqual(['replace', 'open']);
    expect(hung.events()).toContain('renderer.wake');
  });

  it.each(['retry', 'failure'])(
    'handles a %s behind a serving probe',
    async action => {
      const { state, watch, log, settle } = world();
      let answer!: (health: RendererServerHealth) => void;
      state.health = new Promise(done => {
        answer = done;
      });
      if (action === 'retry') {
        watch.loadStalled({ waitedMs: 30_000 });
        watch.retry();
      } else {
        watch.woke();
        watch.loadFailed(REFUSED);
      }
      expect(log).toEqual([]);
      answer('serving');
      await settle();
      expect(log).toEqual(['open']);
    }
  );

  it('opens the workspace on the operator’s retry, with a new budget', async () => {
    const { watch, log, settle } = world('serving');
    for (let attempt = 0; attempt <= RECOVERY_BUDGET.attempts; attempt += 1) {
      watch.loadFailed(REFUSED);
      await settle();
    }
    log.length = 0;

    watch.retry();
    await settle();
    expect(log).toEqual(['open']);
    watch.loadFailed(REFUSED);
    await settle();
    expect(log).toEqual(['open', 'open']);
  });

  it('starts a server that is down when the operator retries', async () => {
    const { watch, log, settle } = world('down');
    watch.retry();
    await settle();
    expect(log).toEqual(['replace', 'open']);
  });

  it('shows the failure in development, where there is no server of ours to ask', async () => {
    const { watch, log, settle } = world('not-started');
    watch.loadFailed(REFUSED);
    await settle();
    expect(log).toEqual([
      'show:The workspace did not load (ERR_CONNECTION_REFUSED)',
    ]);
  });

  it('does nothing once a shutdown has begun', async () => {
    const { watch, state, log, records, settle } = world('not-answering');
    state.quitting = true;
    watch.loadFailed(REFUSED);
    watch.woke();
    await settle();
    expect(log).toEqual([]);
    expect(records).toEqual([]);
  });

  it.each(['retry', 'failure'])(
    'resumes a %s once when shutdown returns to idle',
    async action => {
      const { watch, state, log, events, settle } = world();
      state.quitting = true;
      if (action === 'retry') watch.retry();
      watch.loadFailed(REFUSED);
      watch.woke();
      await settle();
      expect(log).toEqual([]);
      state.quitting = false;
      watch.shutdownCancelled();
      watch.shutdownCancelled();
      await settle();
      expect(log).toEqual(['open']);
      expect(events()).toEqual([
        action === 'retry' ? 'renderer.retry' : 'renderer.load-failed',
      ]);
    }
  );

  it('asks again if shutdown interrupted a probe', async () => {
    const { watch, state, log, settle } = world('serving');
    watch.loadFailed(REFUSED);
    state.quitting = true;
    await settle();
    expect(log).toEqual([]);
    state.health = 'not-answering';
    state.quitting = false;
    watch.shutdownCancelled();
    await settle();
    expect(log).toEqual(['replace', 'open']);
  });

  it('finishes a replacement after cancellation without replacing twice', async () => {
    const { watch, state, log, settle } = world('not-answering');
    let finish!: () => void;
    state.replacing = new Promise<void>(resolve => {
      finish = resolve;
    });
    watch.woke();
    await settle();
    expect(log).toEqual(['replace']);
    state.quitting = true;
    finish();
    await settle();
    expect(log).toEqual(['replace']);
    state.quitting = false;
    watch.shutdownCancelled();
    await settle();
    expect(log).toEqual(['replace', 'open']);
  });

  it('discards queued and in-flight recovery for a superseded document', async () => {
    const { watch, state, log, settle } = world('not-answering');
    watch.loadFailed(REFUSED);
    state.quitting = true;
    watch.retry();
    watch.navigationReset();
    await settle();
    state.quitting = false;
    watch.shutdownCancelled();
    await settle();
    expect(log).toEqual([]);
  });
});
