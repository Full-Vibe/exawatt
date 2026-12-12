import { describe, expect, it, vi } from 'vitest';
import {
  PERMISSIONS,
  type PermissionDeclaration,
  type PermissionRead,
  type PermissionsSnapshot,
} from '@exawatt/core';
import {
  PERMISSION_PROMPT_TIMEOUT_MS,
  PERMISSION_READ_TIMEOUT_MS,
  createPermissionService,
  type PermissionProvider,
} from './permission-service';

/**
 * A provider with the real one's contract: `read` never prompts, `request`
 * stays pending until the user answers, and while it is pending the system
 * reports `denied` (what macOS does, observed 2026-10-04).
 */
function fakeProvider(
  initial: PermissionRead = { ok: true, state: 'not-determined' }
) {
  let current = initial;
  let answer: ((state: 'granted' | 'denied') => void) | null = null;
  const provider = {
    read: vi.fn(async () => current),
    request: vi.fn(
      () =>
        new Promise<PermissionRead>(resolve => {
          // A provider that cannot read keeps failing to read.
          if (current.ok) current = { ok: true, state: 'denied' };
          answer = state => {
            current = { ok: true, state };
            resolve(current);
          };
        })
    ),
    openSettings: vi.fn(async () => undefined),
  } satisfies PermissionProvider;
  return {
    provider,
    set: (next: PermissionRead) => {
      current = next;
    },
    answer: (state: 'granted' | 'denied') => answer?.(state),
  };
}

function service(
  fake = fakeProvider(),
  options: {
    declarations?: readonly PermissionDeclaration[];
    offer?: boolean;
  } = {}
) {
  const published: PermissionsSnapshot[] = [];
  const offerPrimer = vi.fn(() => options.offer ?? true);
  const recorded: Array<[string, Record<string, unknown> | undefined]> = [];
  /** Deadlines the service armed and has not cancelled, fired by hand. */
  const deadlines: { fn: () => void; ms: number }[] = [];
  const instance = createPermissionService({
    providers: { notifications: fake.provider },
    declarations: options.declarations,
    now: () => 1000,
    publish: snapshot => published.push(snapshot),
    offerPrimer,
    record: (event, fields) => recorded.push([event, fields]),
    setTimer: (fn, ms) => {
      const entry = { fn, ms };
      deadlines.push(entry);
      return () => {
        const index = deadlines.indexOf(entry);
        if (index >= 0) deadlines.splice(index, 1);
      };
    },
  });
  /** Let the deadline of that length pass. */
  const expire = (ms: number) => {
    const index = deadlines.findIndex(entry => entry.ms === ms);
    if (index < 0) throw new Error(`no ${ms}ms deadline is armed`);
    deadlines.splice(index, 1)[0]!.fn();
  };
  return {
    instance,
    fake,
    published,
    offerPrimer,
    recorded,
    deadlines,
    expire,
  };
}

const state = (snapshot: PermissionsSnapshot) => snapshot[0]!.state;

describe('reading status', () => {
  it('starts unknown and unchecked, one entry per declaration', () => {
    const { instance } = service();
    expect(instance.snapshot()).toEqual(
      PERMISSIONS.map(declaration => ({
        id: declaration.id,
        state: 'unknown',
        checkedAt: null,
      }))
    );
  });

  it('reads without prompting and reports a change once', async () => {
    const { instance, fake, published } = service();
    expect(state(await instance.refresh())).toBe('not-determined');
    await instance.refresh();
    expect(published).toHaveLength(1);
    expect(fake.provider.request).not.toHaveBeenCalled();
    expect(instance.snapshot()[0]!.checkedAt).toBe(1000);
  });

  it('turns a read that failed, by value or by throw, into unknown and never denied', async () => {
    const failed = service(fakeProvider({ ok: false }));
    expect(state(await failed.instance.refresh())).toBe('unknown');

    const thrown = service();
    thrown.fake.provider.read.mockRejectedValueOnce(new Error('no addon'));
    expect(state(await thrown.instance.refresh())).toBe('unknown');
  });
});

describe('a read that fails after one that answered (BUG-364)', () => {
  it('keeps the grant, marks it stale, and still lets notifications through', async () => {
    const { instance, fake, published, recorded } = service(
      fakeProvider({ ok: true, state: 'granted' })
    );
    await instance.refresh();
    fake.set({ ok: false });

    const after = await instance.refresh();

    expect(after[0]).toMatchObject({ state: 'granted', stale: true });
    expect(await instance.require('notifications', 'why')).toBe(true);
    expect(published.at(-1)![0]).toMatchObject({
      state: 'granted',
      stale: true,
    });
    // One line for the run of failures, not one per read.
    expect(recorded).toEqual([
      [
        'permissions.read-failed',
        { id: 'notifications', cause: 'unavailable', keeping: 'granted' },
      ],
    ]);

    fake.set({ ok: true, state: 'granted' });
    expect((await instance.refresh())[0]).not.toHaveProperty('stale');
  });

  it('keeps a denial a failed read cannot confirm, and invents nothing', async () => {
    const { instance, fake } = service(
      fakeProvider({ ok: true, state: 'denied' })
    );
    await instance.refresh();
    fake.provider.read.mockRejectedValueOnce(new Error('usernoted went away'));
    expect((await instance.refresh())[0]).toMatchObject({
      state: 'denied',
      stale: true,
    });
  });

  it('retries after a deadline and ignores an older answer', async () => {
    const { instance, fake, recorded, expire } = service(
      fakeProvider({ ok: true, state: 'granted' })
    );
    await instance.refresh();
    let answer!: (read: PermissionRead) => void;
    fake.provider.read.mockImplementationOnce(
      () =>
        new Promise<PermissionRead>(resolve => {
          answer = resolve;
        })
    );
    const reads = fake.provider.read.mock.calls.length;

    const hung = instance.refresh();
    const sharing = instance.require('notifications', 'why');
    await vi.waitFor(() =>
      expect(fake.provider.read).toHaveBeenCalledTimes(reads + 1)
    );
    expire(PERMISSION_READ_TIMEOUT_MS);

    expect((await hung)[0]).toMatchObject({ state: 'granted', stale: true });
    expect(await sharing).toBe(true);
    expect(recorded).toContainEqual([
      'permissions.read-failed',
      { id: 'notifications', cause: 'timeout', keeping: 'granted' },
    ]);
    expect(await instance.require('notifications', 'why')).toBe(true);
    expect(fake.provider.read).toHaveBeenCalledTimes(reads + 2);

    answer({ ok: true, state: 'denied' });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(state(instance.snapshot())).toBe('granted');
  });

  it('honors a prompt grant after a stuck read, even if the overdue read later disagrees', async () => {
    const { instance, fake, expire } = service();
    await instance.refresh();
    let release!: (read: PermissionRead) => void;
    fake.provider.read.mockImplementationOnce(
      () =>
        new Promise<PermissionRead>(resolve => {
          release = resolve;
        })
    );
    const stuck = instance.refresh();
    await vi.waitFor(() => expect(release).toBeDefined());
    expire(PERMISSION_READ_TIMEOUT_MS);
    await stuck;
    await instance.ensure('notifications', { reason: 'x', primed: true });
    fake.answer('granted');
    await vi.waitFor(() => expect(state(instance.snapshot())).toBe('granted'));
    expect(await instance.require('notifications', 'x')).toBe(true);
    release({ ok: true, state: 'denied' });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(state(instance.snapshot())).toBe('granted');
  });

  it('shares one native read between callers that ask at the same time', async () => {
    const { instance, fake } = service();
    await Promise.all([
      instance.refresh(),
      instance.refresh(),
      instance.require('notifications', 'why'),
    ]);
    expect(fake.provider.read).toHaveBeenCalledTimes(1);
  });
});

describe('a system prompt nobody answers (BUG-364)', () => {
  it('stops holding the status at its deadline, and says so', async () => {
    const { instance, fake, recorded, expire } = service();
    await instance.ensure('notifications', { reason: 'x', primed: true });
    // macOS reports `denied` while the prompt is up; that is not shown yet.
    expect(state(await instance.refresh())).toBe('not-determined');

    expire(PERMISSION_PROMPT_TIMEOUT_MS);
    expect(state(await instance.refresh())).toBe('not-determined');
    expect(recorded).toContainEqual([
      'permissions.prompt-unanswered',
      { id: 'notifications', afterMs: PERMISSION_PROMPT_TIMEOUT_MS },
    ]);
    // The answer is still read when the user gets to it.
    fake.answer('granted');
    await vi.waitFor(() => expect(state(instance.snapshot())).toBe('granted'));
  });

  it('respects a revocation after a confirmed grant despite a lost prompt callback', async () => {
    const { instance, fake, expire } = service();
    await instance.ensure('notifications', { reason: 'x', primed: true });
    expire(PERMISSION_PROMPT_TIMEOUT_MS);
    fake.set({ ok: true, state: 'granted' });
    expect(await instance.require('notifications', 'why')).toBe(true);
    fake.set({ ok: true, state: 'denied' });
    expect(state(await instance.refresh())).toBe('denied');
    fake.answer('granted');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(state(instance.snapshot())).toBe('denied');
  });

  it('lets the user ask again once the first prompt stopped being waited on', async () => {
    const { instance, fake, expire } = service();
    await instance.ensure('notifications', { reason: 'x', primed: true });
    await instance.ensure('notifications', { reason: 'x', primed: true });
    expect(fake.provider.request).toHaveBeenCalledTimes(1);

    expire(PERMISSION_PROMPT_TIMEOUT_MS);
    await instance.ensure('notifications', { reason: 'x', primed: true });

    expect(fake.provider.request).toHaveBeenCalledTimes(2);
  });

  it('drops the deadline when the prompt is answered', async () => {
    const { instance, fake, deadlines, recorded } = service();
    await instance.ensure('notifications', { reason: 'x', primed: true });
    fake.answer('granted');
    await vi.waitFor(() => expect(state(instance.snapshot())).toBe('granted'));
    expect(deadlines).toEqual([]);
    expect(recorded).toEqual([]);
  });
});

describe('ensure', () => {
  it('shows the primer first and raises nothing without it', async () => {
    const { instance, fake } = service();
    const result = await instance.ensure('notifications', { reason: 'x' });
    expect(result).toEqual({
      id: 'notifications',
      state: 'not-determined',
      outcome: 'primer',
    });
    expect(fake.provider.request).not.toHaveBeenCalled();
  });

  it('raises the system prompt once the primer was answered, and reports it pending', async () => {
    const { instance, fake } = service();
    const result = await instance.ensure('notifications', {
      reason: 'x',
      primed: true,
    });
    expect(fake.provider.request).toHaveBeenCalledTimes(1);
    // macOS reads `denied` while the prompt is up; that is nobody's refusal.
    expect(result.state).toBe('not-determined');
    expect(result.outcome).toBe('requested');
  });

  it('asks the system once however many callers ask while the prompt is up', async () => {
    const { instance, fake } = service();
    await Promise.all([
      instance.ensure('notifications', { reason: 'x', primed: true }),
      instance.ensure('notifications', { reason: 'y', primed: true }),
    ]);
    expect(fake.provider.request).toHaveBeenCalledTimes(1);
  });

  it('reads the answer once the user has given it, and tells the renderer', async () => {
    const { instance, fake, published } = service();
    await instance.ensure('notifications', { reason: 'x', primed: true });
    fake.answer('granted');
    await vi.waitFor(() => expect(state(instance.snapshot())).toBe('granted'));
    expect(state(published.at(-1)!)).toBe('granted');
  });

  it('reports a refusal as denied only after the prompt was answered', async () => {
    const { instance, fake } = service();
    await instance.ensure('notifications', { reason: 'x', primed: true });
    fake.answer('denied');
    await vi.waitFor(() => expect(state(instance.snapshot())).toBe('denied'));
  });

  it('survives a request that fails and reads whatever the system then says', async () => {
    const fake = fakeProvider();
    fake.provider.request.mockRejectedValueOnce(new Error('unavailable'));
    const { instance } = service(fake);
    await instance.ensure('notifications', { reason: 'x', primed: true });
    await vi.waitFor(() =>
      expect(state(instance.snapshot())).toBe('not-determined')
    );
  });

  it('proceeds when granted and sends a denial to System Settings, never prompting', async () => {
    const granted = service(fakeProvider({ ok: true, state: 'granted' }));
    expect(
      (
        await granted.instance.ensure('notifications', {
          reason: 'x',
          primed: true,
        })
      ).outcome
    ).toBe('ready');
    expect(granted.fake.provider.request).not.toHaveBeenCalled();

    const denied = service(fakeProvider({ ok: true, state: 'denied' }));
    expect(
      (
        await denied.instance.ensure('notifications', {
          reason: 'x',
          primed: true,
        })
      ).outcome
    ).toBe('settings');
    expect(denied.fake.provider.request).not.toHaveBeenCalled();
  });

  it('asks about a status it cannot read, and never calls it denied', async () => {
    const { instance, fake } = service(fakeProvider({ ok: false }));
    expect(
      (await instance.ensure('notifications', { reason: 'x' })).outcome
    ).toBe('primer');
    const primed = await instance.ensure('notifications', {
      reason: 'x',
      primed: true,
    });
    expect(fake.provider.request).toHaveBeenCalledTimes(1);
    expect(primed.state).toBe('unknown');
    expect(primed.outcome).toBe('requested');
  });

  it('reports a grant that needs a restart as such', async () => {
    const [declaration] = PERMISSIONS;
    const { instance, fake } = service(fakeProvider(), {
      declarations: [{ ...declaration!, needsRelaunch: true }],
    });
    await instance.ensure('notifications', { reason: 'x', primed: true });
    fake.answer('granted');
    await vi.waitFor(() =>
      expect(state(instance.snapshot())).toBe('needs-relaunch')
    );
  });
});

describe('require, for main at a moment of need', () => {
  it('lets work through when the grant is given', async () => {
    const { instance, offerPrimer } = service(
      fakeProvider({ ok: true, state: 'granted' })
    );
    expect(await instance.require('notifications', 'why')).toBe(true);
    expect(offerPrimer).not.toHaveBeenCalled();
  });

  it('holds the work and offers the primer once per launch when the user was never asked', async () => {
    const { instance, fake, offerPrimer } = service();
    expect(await instance.require('notifications', 'why')).toBe(false);
    expect(await instance.require('notifications', 'why')).toBe(false);
    expect(offerPrimer).toHaveBeenCalledTimes(1);
    expect(offerPrimer).toHaveBeenCalledWith({
      id: 'notifications',
      reason: 'why',
    });
    expect(fake.provider.request).not.toHaveBeenCalled();
  });

  it('offers the primer again when no window could take it', async () => {
    const { instance, offerPrimer } = service(fakeProvider(), { offer: false });
    await instance.require('notifications', 'why');
    await instance.require('notifications', 'why');
    expect(offerPrimer).toHaveBeenCalledTimes(2);
  });

  it('stays quiet about a denial: the user already said no', async () => {
    const { instance, offerPrimer } = service(
      fakeProvider({ ok: true, state: 'denied' })
    );
    expect(await instance.require('notifications', 'why')).toBe(false);
    expect(offerPrimer).not.toHaveBeenCalled();
  });

  it('offers the primer for a status it cannot read, then lets the work try once the user was asked', async () => {
    const { instance, offerPrimer } = service(fakeProvider({ ok: false }));
    expect(await instance.require('notifications', 'why')).toBe(false);
    expect(offerPrimer).toHaveBeenCalledTimes(1);
    await instance.ensure('notifications', { reason: 'why', primed: true });
    expect(await instance.require('notifications', 'why')).toBe(true);
  });
});

describe('System Settings', () => {
  it('opens the grant’s own pane through its provider', async () => {
    const { instance, fake } = service();
    await instance.openSettings('notifications');
    expect(fake.provider.openSettings).toHaveBeenCalledTimes(1);
  });
});
