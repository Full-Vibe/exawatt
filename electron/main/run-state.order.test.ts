import { describe, expect, it, vi } from 'vitest';

/** Each whole-file replace, held open until the test lets it finish. */
const writes = vi.hoisted(
  () =>
    [] as Array<{
      state: { clean?: boolean; held?: unknown };
      finish: () => void;
      fail: (error: Error) => void;
    }>
);

vi.mock('./atomic-json-file', () => ({
  replaceJsonFileAtomicAsync: (_file: string, state: { clean?: boolean }) =>
    new Promise<void>((finish, fail) => {
      writes.push({ state, finish, fail });
    }),
}));
vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    promises: {
      ...actual.promises,
      mkdir: async () => undefined,
      readFile: async () => {
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
    },
  };
});

import { RunStateStore } from './run-state';

const turn = () => new Promise(resolve => setImmediate(resolve));

async function begun() {
  writes.length = 0;
  const store = new RunStateStore('/run-state.json', '0.2.0');
  const beginning = store.begin();
  await turn();
  writes[0].finish();
  await beginning;
  return store;
}

describe('RunStateStore write order', () => {
  // A held-state write that outlived its shutdown step used to be able to
  // land after `markClean`, and the next launch read a clean restart as an
  // interrupted run.
  it('never lets an earlier write land after a later one', async () => {
    const store = await begun();

    const held = store.recordHeldState({ place: 'settings' });
    const clean = store.markClean('restart');
    await turn();

    // The later write has not started while the earlier one is in flight.
    expect(writes).toHaveLength(2);
    writes[1].finish();
    await held;
    await turn();
    expect(writes).toHaveLength(3);
    expect(writes[2].state).toMatchObject({
      clean: true,
      held: { place: 'settings' },
    });
    writes[2].finish();
    await clean;
  });

  it('still tries the next write after one fails, and tells the failed caller', async () => {
    const store = await begun();

    const held = store.recordHeldState({ place: 'settings' });
    const clean = store.markClean('restart');
    await turn();
    writes[1].fail(new Error('disk full'));

    await expect(held).rejects.toThrow('disk full');
    await turn();
    expect(writes[2].state).toMatchObject({ clean: true });
    writes[2].finish();
    await clean;
  });
});
