import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { setAttentionNotifications } from './settings-store';

const state = vi.hoisted(() => ({ dir: '', failNext: false }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      if (state.failNext && args[0] === path.join(state.dir, 'settings.json')) {
        state.failNext = false;
        throw Object.assign(new Error('transient read failure'), {
          code: 'EIO',
        });
      }
      return actual.readFileSync(...args);
    },
  };
});

// A second read would succeed. Checking only when committing lets a setter
// overwrite that valid document with a change computed from recovery values.
it('rejects a setter if its first read failed, even if a second would succeed', () => {
  state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-transient-'));
  try {
    const file = path.join(state.dir, 'settings.json');
    const original = JSON.stringify({ terminal: { fontSize: 18 } });
    fs.writeFileSync(file, original);
    state.failNext = true;
    let cause: unknown;
    try {
      setAttentionNotifications(true);
    } catch (error) {
      cause = error;
    }
    expect(state.failNext).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    expect(cause).toMatchObject({ code: 'EIO' });
    setAttentionNotifications(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      terminal: { fontSize: 18 },
      notifications: { attention: true },
    });
  } finally {
    fs.rmSync(state.dir, { recursive: true, force: true });
  }
});
