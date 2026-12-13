import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { transientAllocationAsync } from '../cost.test-support';
import type { DiagnosticFields } from '../diagnostics-log';
import {
  SessionHistoryFlushError,
  SessionHistoryStore,
} from './session-history-store';
import { TranscriptWindow } from './transcript-window';

// The quarantine move is the shared owner's. It runs for real here; one test
// makes it fail the way the real one does (an errno error, the file where it
// was) to prove nothing is written over bytes that could not be moved.
const quarantine = vi.hoisted(() => ({ refuse: false }));
vi.mock('../atomic-json-file', async importOriginal => {
  const actual = await importOriginal<typeof import('../atomic-json-file')>();
  return {
    ...actual,
    setAsideDamagedFile: (file: string, recoveryFile?: string) => {
      if (quarantine.refuse) {
        throw Object.assign(new Error('EACCES: permission denied, rename'), {
          code: 'EACCES',
        });
      }
      return actual.setAsideDamagedFile(file, recoveryFile);
    },
  };
});

const roots: string[] = [];

interface Recorded {
  event: string;
  fields: DiagnosticFields;
}

async function store(flushDelayMs = 1): Promise<{
  root: string;
  value: SessionHistoryStore;
  recorded: Recorded[];
  /** A second store over the same directory: the next launch. */
  reopen: () => SessionHistoryStore;
}> {
  const root = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), 'exawatt-history-')
  );
  roots.push(root);
  const recorded: Recorded[] = [];
  const record = (event: string, fields: DiagnosticFields = {}) => {
    recorded.push({ event, fields });
  };
  return {
    root,
    value: new SessionHistoryStore(root, flushDelayMs, record),
    recorded,
    reopen: () => new SessionHistoryStore(root, flushDelayMs, record),
  };
}

/** The window a relaunch builds from what the store read back. */
function resumed(read: { text: string; cursor: number }): TranscriptWindow {
  const window = new TranscriptWindow(4_000_000);
  window.seed(read.text, read.cursor);
  return window;
}

/** The files a Session's damaged history was moved to, by what they held. */
async function setAside(root: string, prefix: string): Promise<string[]> {
  const names = (await fs.promises.readdir(root)).filter(
    name => name.startsWith(prefix) && name.includes('.corrupt-')
  );
  return Promise.all(
    names.map(name => fs.promises.readFile(path.join(root, name), 'utf8'))
  );
}

/** A live transcript, which is what the store now persists from. */
function live(text = '', limit = 4_000_000): TranscriptWindow {
  const window = new TranscriptWindow(limit);
  window.append(text);
  return window;
}

afterEach(async () => {
  quarantine.refuse = false;
  await Promise.all(
    roots
      .splice(0)
      .map(root => fs.promises.rm(root, { recursive: true, force: true }))
  );
});

describe('SessionHistoryStore', () => {
  it('atomically persists a versioned snapshot with private permissions', async () => {
    const { root, value } = await store();
    value.queue('tab-one', live('prior output\n'), 42);
    await value.flush();

    await expect(value.load('tab-one')).resolves.toEqual({
      status: 'ok',
      text: 'prior output\n',
      cursor: 13,
      updatedAt: 42,
    });
    expect((await fs.promises.stat(root)).mode & 0o777).toBe(0o700);
    expect(
      (await fs.promises.stat(path.join(root, 'tab-one.json'))).mode & 0o777
    ).toBe(0o600);
    expect(
      (await fs.promises.readdir(root)).some(name => name.includes('.tmp-'))
    ).toBe(false);
  });

  it('keeps output produced during an in-flight flush', async () => {
    const { value } = await store();
    const window = live('one');
    value.queue('tab-one', window, 1);
    const flushing = value.flush();
    window.append('two');
    value.queue('tab-one', window, 2);
    await flushing;
    await value.flush();
    expect(await value.load('tab-one')).toMatchObject({ text: 'onetwo' });
  });

  it('serializes overlapping flushes onto one consistent file', async () => {
    const { root, value } = await store();
    const originalRename = fs.promises.rename.bind(fs.promises);
    let release!: () => void;
    const blocked = new Promise<void>(resolve => {
      release = resolve;
    });
    let markRenameStarted!: () => void;
    const renameStarted = new Promise<void>(resolve => {
      markRenameStarted = resolve;
    });
    let first = true;
    const rename = vi
      .spyOn(fs.promises, 'rename')
      .mockImplementation(async (...args) => {
        if (first) {
          first = false;
          markRenameStarted();
          await blocked;
        }
        return originalRename(...args);
      });
    try {
      const window = live('old');
      value.queue('tab-one', window, 1);
      const older = value.flush();
      await renameStarted;
      window.append('new');
      value.queue('tab-one', window, 2);
      const newer = value.flush();
      release();
      await Promise.all([older, newer]);
      // The store no longer holds a copy of any Session's transcript, so a
      // stale snapshot cannot exist to win the race; ordering is all that is
      // left to prove.
      expect(await value.load('tab-one')).toMatchObject({ text: 'oldnew' });
      expect(
        (await fs.promises.readdir(root)).some(name => name.includes('.tmp-'))
      ).toBe(false);
    } finally {
      rename.mockRestore();
    }
  });

  it('orders deletion after an in-flight write and cannot resurrect history', async () => {
    const { root, value } = await store();
    const originalRename = fs.promises.rename.bind(fs.promises);
    let release!: () => void;
    const blocked = new Promise<void>(resolve => {
      release = resolve;
    });
    let markRenameStarted!: () => void;
    const renameStarted = new Promise<void>(resolve => {
      markRenameStarted = resolve;
    });
    const rename = vi
      .spyOn(fs.promises, 'rename')
      .mockImplementationOnce(async (...args) => {
        markRenameStarted();
        await blocked;
        return originalRename(...args);
      });
    try {
      value.queue('tab-one', live('output'), 1);
      const flushing = value.flush();
      await renameStarted;
      const deleting = value.delete('tab-one');
      release();
      await Promise.all([flushing, deleting]);
      expect(await fs.promises.readdir(root)).not.toContain('tab-one.json');
      expect(await value.load('tab-one')).toEqual({ status: 'absent' });
    } finally {
      rename.mockRestore();
    }
  });

  it('journals incremental output instead of rewriting the full snapshot', async () => {
    const { root, value } = await store();
    const window = live('x'.repeat(4_000_000));
    value.queue('busy', window, 1);
    await value.flush();
    const snapshot = path.join(root, 'busy.json');
    const initialMtime = (await fs.promises.stat(snapshot)).mtimeMs;

    for (let index = 0; index < 20; index += 1) {
      window.append(`${index}`.padEnd(1024, 'y'));
      value.queue('busy', window, index + 2);
      await value.flush();
    }

    expect((await fs.promises.stat(snapshot)).mtimeMs).toBe(initialMtime);
    expect(
      (await fs.promises.stat(path.join(root, 'busy.journal'))).size
    ).toBeLessThan(30_000);
    await expect(value.load('busy')).resolves.toMatchObject({
      text: window.text(),
      cursor: window.cursor,
    });
  });

  it('journals every character when output arrives during a write', async () => {
    // The PTY does not stop while a journal record is being written, and the
    // store persists from the LIVE window. Anything read after the write's
    // await describes a later moment, and recording a cursor ahead of what was
    // journalled leaves a gap that replays as corrupt history.
    const { value } = await store();
    const window = live('start\n');
    value.queue('busy', window, 1);
    await value.flush();

    const original = fs.promises.appendFile.bind(fs.promises);
    const appendFile = vi
      .spyOn(fs.promises, 'appendFile')
      .mockImplementation(async (...args) => {
        const result = await original(...(args as Parameters<typeof original>));
        window.append('during the write\n');
        return result;
      });
    try {
      for (const line of ['first\n', 'second\n', 'third\n']) {
        window.append(line);
        value.queue('busy', window, 2);
        await value.flush();
      }
    } finally {
      appendFile.mockRestore();
    }
    value.queue('busy', window, 3);
    await value.flush();

    expect(await value.load('busy')).toMatchObject({
      status: 'ok',
      cursor: window.cursor,
      text: window.text(),
    });
  });

  it('round-trips a long trimmed transcript through snapshot and journal', async () => {
    const { value } = await store();
    const limit = 20_000;
    const window = live('', limit);
    let seed = 20260816;
    const random = () => {
      seed = (seed * 1103515245 + 12345) >>> 0;
      return seed / 4294967296;
    };
    for (let turn = 0; turn < 200; turn += 1) {
      for (let chunk = 0; chunk < 1 + Math.floor(random() * 6); chunk += 1) {
        let data = '';
        for (let index = 0; index < 1 + Math.floor(random() * 900); index++) {
          const roll = random();
          data +=
            roll < 0.06
              ? '\n'
              : roll < 0.09
                ? '\r'
                : String.fromCharCode(32 + Math.floor(random() * 90));
        }
        window.append(data);
        value.queue('noisy', window, turn + 1);
      }
      await value.flush();
    }
    // Saturated and trimmed many times over: the head sits just after a
    // newline, so retention lands a little under the limit rather than on it.
    expect(window.length).toBeGreaterThan(limit - 4096);
    expect(window.length).toBeLessThanOrEqual(limit);
    expect(await value.load('noisy')).toMatchObject({
      status: 'ok',
      cursor: window.cursor,
      text: window.text(),
    });
  });

  it('rewrites the snapshot when the live transcript is not a continuation', async () => {
    const { value } = await store();
    value.queue('tab-one', live('first run output\n'), 1);
    await value.flush();
    // A window that restarted at zero shares neither cursor nor content.
    value.queue('tab-one', live('second run\n'), 2);
    await value.flush();
    await expect(value.load('tab-one')).resolves.toMatchObject({
      text: 'second run\n',
      cursor: 11,
    });
  });

  it('sets damaged history aside and never writes over it', async () => {
    const { root, value } = await store();
    await value.initialize();
    await fs.promises.writeFile(path.join(root, 'broken.json'), '{nope', {
      mode: 0o600,
    });
    value.queue('healthy', live('ok'), 1);
    await value.flush();

    // Unreadable is its own answer, and stays one for the rest of the run.
    expect(await value.load('broken')).toEqual({ status: 'unreadable' });
    expect(await value.load('broken')).toEqual({ status: 'unreadable' });
    expect(await setAside(root, 'broken.json')).toEqual(['{nope']);
    expect(await value.load('healthy')).toMatchObject({ text: 'ok' });

    // The Session runs on: its new output is saved beside the damaged bytes.
    value.queue('broken', live('after the damage\n'), 2);
    await value.flush();
    expect(await value.load('broken')).toMatchObject({
      status: 'ok',
      text: 'after the damage\n',
    });
    expect(await setAside(root, 'broken.json')).toEqual(['{nope']);

    await value.delete('healthy');
    expect(await value.load('healthy')).toEqual({ status: 'absent' });
    expect(await value.load('broken')).toMatchObject({ status: 'ok' });
  });

  it('sets a damaged snapshot aside together with the journal that continued it', async () => {
    const { root, value, reopen } = await store();
    const window = live('first\n');
    value.queue('tab', window, 1);
    await value.flush();
    window.append('second\n');
    value.queue('tab', window, 2);
    await value.flush();
    const journal = await fs.promises.readFile(
      path.join(root, 'tab.journal'),
      'utf8'
    );
    await fs.promises.writeFile(path.join(root, 'tab.json'), '{"v":1,"te');

    const relaunched = reopen();
    expect(await relaunched.load('tab')).toEqual({ status: 'unreadable' });
    expect(await setAside(root, 'tab.json')).toEqual(['{"v":1,"te']);
    expect(await setAside(root, 'tab.journal')).toEqual([journal]);
  });

  it.skipIf(process.getuid?.() === 0)(
    'never replaces history the operating system would not read',
    async () => {
      const { root, value, recorded, reopen } = await store();
      value.queue('tab', live('irreplaceable\n'), 1);
      await value.flush();
      const snapshot = path.join(root, 'tab.json');
      const saved = await fs.promises.readFile(snapshot, 'utf8');
      await fs.promises.chmod(snapshot, 0o000);

      const relaunched = reopen();
      expect(await relaunched.load('tab')).toEqual({ status: 'unreadable' });
      // The read alone moves nothing: a later read may succeed.
      expect(await fs.promises.readdir(root)).toEqual(['tab.json']);

      // The Session starts with no scrollback and produces output. While the
      // old bytes cannot be moved, nothing is written and the output waits.
      const window = live('new run\n');
      quarantine.refuse = true;
      relaunched.queue('tab', window, 2);
      await expect(relaunched.flush()).rejects.toBeInstanceOf(
        SessionHistoryFlushError
      );
      expect(await fs.promises.readdir(root)).toEqual(['tab.json']);

      // Once they can be moved they are kept whole, and the wait ends.
      quarantine.refuse = false;
      await relaunched.flush();
      const [aside] = (await fs.promises.readdir(root)).filter(name =>
        name.includes('.corrupt-')
      );
      await fs.promises.chmod(path.join(root, aside), 0o600);
      expect(await setAside(root, 'tab.json')).toEqual([saved]);
      expect(await relaunched.load('tab')).toMatchObject({
        status: 'ok',
        text: 'new run\n',
      });
      expect(recorded.map(entry => entry.event)).toEqual(
        expect.arrayContaining([
          'session-history.unreadable',
          'session-history.flush-failed',
          'session-history.set-aside',
          'session-history.flush-recovered',
        ])
      );
    }
  );

  it('answers unreadable for a journal with no snapshot to continue', async () => {
    const { root, value } = await store();
    await value.initialize();
    const orphan = `${JSON.stringify({
      v: 1,
      fromCursor: 40,
      cursor: 44,
      retainedLength: 44,
      text: 'tail',
      updatedAt: 3,
    })}\n`;
    await fs.promises.writeFile(path.join(root, 'tab.journal'), orphan);
    expect(await value.load('tab')).toEqual({ status: 'unreadable' });
    expect(
      await fs.promises.readFile(path.join(root, 'tab.journal'), 'utf8')
    ).toBe(orphan);
  });

  it('rejects path-like Session IDs', async () => {
    const { value } = await store();
    await expect(value.load('../escape')).rejects.toThrow(
      'Invalid durable Session ID'
    );
  });
});

// ── BUG-358: a journal that tore or went bad costs the records after the
// damage, never the history before it, and never the output that follows.
describe('a damaged journal', () => {
  /** A Session with a snapshot and two journal records, as a crash left it. */
  async function journalled() {
    const made = await store();
    const window = live('snapshot\n');
    made.value.queue('tab', window, 1);
    await made.value.flush();
    for (const line of ['one\n', 'two\n']) {
      window.append(line);
      made.value.queue('tab', window, 2);
      await made.value.flush();
    }
    return { ...made, journal: path.join(made.root, 'tab.journal') };
  }

  it('drops an append that never completed and keeps journalling after it', async () => {
    const { journal, reopen } = await journalled();
    // The process died part-way through an append: no newline.
    await fs.promises.appendFile(journal, '{"v":1,"fromCursor":17,"cur');

    const relaunched = reopen();
    const read = await relaunched.load('tab');
    expect(read).toMatchObject({ status: 'ok', text: 'snapshot\none\ntwo\n' });
    if (read.status !== 'ok') return;

    const window = resumed(read);
    window.append('three\n');
    relaunched.queue('tab', window, 3);
    await relaunched.flush();

    // The next launch reads every record, the new one included.
    expect(await reopen().load('tab')).toMatchObject({
      status: 'ok',
      text: 'snapshot\none\ntwo\nthree\n',
      cursor: window.cursor,
    });
  });

  it('replays up to the first bad record and keeps the damaged journal whole', async () => {
    const { journal, reopen, root } = await journalled();
    const [first, second] = (await fs.promises.readFile(journal, 'utf8'))
      .split('\n')
      .filter(Boolean);
    const damaged = `${first}\n{"v":1,"fromCursor":"glued\n${second}\n`;
    await fs.promises.writeFile(journal, damaged);

    const relaunched = reopen();
    const read = await relaunched.load('tab');
    expect(read).toMatchObject({ status: 'ok', text: 'snapshot\none\n' });
    if (read.status !== 'ok') return;
    // Reading moves nothing: the Session may never run again.
    expect(await fs.promises.readFile(journal, 'utf8')).toBe(damaged);

    const window = resumed(read);
    window.append('after\n');
    relaunched.queue('tab', window, 3);
    await relaunched.flush();

    expect(await setAside(root, 'tab.journal')).toEqual([damaged]);
    expect(await reopen().load('tab')).toMatchObject({
      status: 'ok',
      text: 'snapshot\none\nafter\n',
      cursor: window.cursor,
    });
  });
});

// ── BUG-358: output that could not be saved is still owed.
describe('a failed save', () => {
  function diskFull(): Error {
    return Object.assign(new Error('ENOSPC: no space left on device, write'), {
      code: 'ENOSPC',
    });
  }

  it('a shutdown flush joins a background write even without new output', async () => {
    const { value, reopen } = await store();
    const window = live('owed');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let started!: () => void;
    const writing = new Promise<void>(resolve => (started = resolve));
    let fail!: () => void;
    const blocked = new Promise<void>(resolve => (fail = resolve));
    const rename = vi
      .spyOn(fs.promises, 'rename')
      .mockImplementationOnce(async () => {
        started();
        await blocked;
        throw diskFull();
      });
    const init = vi.spyOn(value, 'initialize');
    try {
      value.queue('tab', window, 1);
      await vi.advanceTimersByTimeAsync(1);
      await writing;
      // The directory has already been initialized. Drain the caller's
      // microtasks with the background rename still outstanding.
      init.mockResolvedValueOnce(undefined);
      let settled = false;
      const shutdown = value.flush().finally(() => {
        settled = true;
      });
      const outcome = shutdown.catch((error: unknown) => error);
      await new Promise<void>(resolve => setImmediate(resolve));
      const premature = settled;
      fail();
      expect(await outcome).toBeInstanceOf(SessionHistoryFlushError);
      expect(premature).toBe(false);
      await value.flush();
      expect(await reopen().load('tab')).toMatchObject({ text: 'owed' });
    } finally {
      fail();
      init.mockRestore();
      rename.mockRestore();
      vi.useRealTimers();
    }
  });

  it('loads the latest queued output after an append fails ahead of the read', async () => {
    const { value, reopen } = await store(60_000);
    const window = live('saved');
    value.queue('tab', window, 1);
    await value.flush();
    let started!: () => void;
    const writing = new Promise<void>(resolve => (started = resolve));
    let fail!: () => void;
    const blocked = new Promise<void>(resolve => (fail = resolve));
    const append = vi
      .spyOn(fs.promises, 'appendFile')
      .mockImplementationOnce(async () => {
        started();
        await blocked;
        throw diskFull();
      });
    try {
      window.append(' + owed');
      value.queue('tab', window, 2);
      const saving = expect(value.flush()).rejects.toBeInstanceOf(
        SessionHistoryFlushError
      );
      await writing;
      const loading = value.load('tab');
      fail();
      await saving;
      const loaded = await loading;
      expect(loaded).toMatchObject({
        text: 'saved + owed',
        cursor: window.cursor,
      });
      if (loaded.status !== 'ok') throw new Error('Missing queued output');
      const next = resumed(loaded);
      next.append(' + resumed');
      value.queue('tab', next, 3);
      await value.flush();
      expect(await reopen().load('tab')).toMatchObject({
        text: 'saved + owed + resumed',
      });
    } finally {
      fail();
      append.mockRestore();
    }
  });

  it('stays queued, so asking again saves it', async () => {
    const { value, recorded } = await store();
    const window = live('saved\n');
    value.queue('tab', window, 1);
    await value.flush();

    const appendFile = vi
      .spyOn(fs.promises, 'appendFile')
      .mockRejectedValueOnce(diskFull());
    try {
      window.append('owed\n');
      value.queue('tab', window, 2);
      await expect(value.flush()).rejects.toBeInstanceOf(
        SessionHistoryFlushError
      );
      // Nothing new is queued; the Session is idle. The retry is the store's.
      await value.flush();
    } finally {
      appendFile.mockRestore();
    }
    expect(await value.load('tab')).toMatchObject({ text: 'saved\nowed\n' });
    expect(recorded).toEqual([
      {
        event: 'session-history.flush-failed',
        fields: { sessionId: 'tab', code: 'ENOSPC', attempt: 1 },
      },
      {
        event: 'session-history.flush-recovered',
        fields: { sessionId: 'tab', attempts: 1 },
      },
    ]);
  });

  it('is retried by the store itself, without another caller', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { value, recorded, reopen } = await store();
    const appendFile = vi.spyOn(fs.promises, 'appendFile');
    try {
      const window = live('saved\n');
      value.queue('tab', window, 1);
      await value.flush();

      appendFile.mockRejectedValueOnce(diskFull());
      window.append('owed\n');
      value.queue('tab', window, 2);
      const settled = (event: string) =>
        vi.waitFor(() =>
          expect(recorded.map(entry => entry.event)).toContain(event)
        );
      // The flush timer fires, the save fails, and the retry is scheduled.
      await vi.advanceTimersByTimeAsync(1);
      await settled('session-history.flush-failed');
      await vi.advanceTimersByTimeAsync(60_000);
      await settled('session-history.flush-recovered');
      expect(await reopen().load('tab')).toMatchObject({
        text: 'saved\nowed\n',
      });
    } finally {
      appendFile.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(['same batch', 'earlier timer', 'newer output'])(
    'saves a pending append despite a stalled peer (%s)',
    async scenario => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const { value, recorded, reopen } = await store();
      const first = live('first');
      const second = live('second');
      value.queue('first', first, 1);
      value.queue('second', second, 1);
      await value.flush();
      // The directory exists. Let fake timers drive each batch up to the
      // actual append without racing an asynchronous mkdir or chmod.
      vi.spyOn(value, 'initialize').mockResolvedValue(undefined);
      let release!: () => void;
      const blocked = new Promise<void>(resolve => {
        release = resolve;
      });
      const original = fs.promises.appendFile.bind(fs.promises);
      let finishSecond!: () => void;
      const writingSecond = new Promise<void>(resolve => {
        finishSecond = resolve;
      });
      let attempts = 0;
      const append = vi
        .spyOn(fs.promises, 'appendFile')
        .mockImplementation(async (...args) => {
          if (String(args[0]).endsWith('first.journal')) await blocked;
          else if (++attempts === 1) {
            if (scenario === 'newer output') await writingSecond;
            else throw diskFull();
          }
          await original(...args);
        });
      try {
        first.append(' tail');
        second.append(' tail');
        if (scenario !== 'earlier timer') value.queue('first', first, 2);
        value.queue('second', second, 2);
        await vi.advanceTimersByTimeAsync(1);
        await vi.waitFor(() => expect(attempts).toBe(1));
        if (scenario === 'newer output') {
          second.append(' more');
          value.queue('second', second, 3);
          await vi.advanceTimersByTimeAsync(1);
          finishSecond();
          await value.pendingOperation('second');
        } else {
          expect(recorded.map(line => line.event)).toContain(
            'session-history.flush-failed'
          );
          if (scenario === 'earlier timer') {
            value.queue('first', first, 2);
            await vi.advanceTimersByTimeAsync(1);
          }
        }
        expect(value.pendingOperation('first')).toBeDefined();
        await vi.advanceTimersByTimeAsync(60_000);
        await vi.waitFor(() => expect(attempts).toBe(2));
        await value.pendingOperation('second');
        expect(await reopen().load('second')).toMatchObject({
          text:
            scenario === 'newer output' ? 'second tail more' : 'second tail',
        });
      } finally {
        finishSecond();
        release();
        append.mockRestore();
        await value.flush();
        vi.useRealTimers();
      }
    }
  );

  it('does not hold back the Sessions that can be saved', async () => {
    const { value } = await store();
    const stuck = live('stuck\n');
    const fine = live('fine\n');
    value.queue('stuck', stuck, 1);
    value.queue('fine', fine, 1);
    await value.flush();

    const original = fs.promises.appendFile.bind(fs.promises);
    const appendFile = vi
      .spyOn(fs.promises, 'appendFile')
      .mockImplementation(async (...args) => {
        if (String(args[0]).endsWith('stuck.journal')) throw diskFull();
        return original(...(args as Parameters<typeof original>));
      });
    try {
      stuck.append('more\n');
      fine.append('more\n');
      value.queue('stuck', stuck, 2);
      value.queue('fine', fine, 2);
      await expect(value.flush()).rejects.toMatchObject({ unsaved: 1 });
      expect(await value.load('fine')).toMatchObject({ text: 'fine\nmore\n' });
    } finally {
      appendFile.mockRestore();
    }
    await value.flush();
    expect(await value.load('stuck')).toMatchObject({ text: 'stuck\nmore\n' });
  });
});

describe('a deleted Session', () => {
  it('is saved again when the same Session starts over', async () => {
    const { value, reopen } = await store();
    value.queue('tab', live('first life\n'), 1);
    await value.flush();
    await value.delete('tab');

    value.queue('tab', live('second life\n'), 2);
    await value.flush();
    expect(await reopen().load('tab')).toMatchObject({
      status: 'ok',
      text: 'second life\n',
    });
  });
});

describe('a read inside the flush delay', () => {
  it('answers with the output that is queued, not the older file', async () => {
    // A long delay: nothing here is saved by the timer.
    const { value } = await store(60_000);
    const window = new TranscriptWindow(4_000_000);
    window.append('saved\r\n');
    value.queue('session-a', window, 1);
    await value.flush();
    window.append('printed since the last save\r\n');
    value.queue('session-a', window, 2);

    expect(await value.load('session-a')).toEqual({
      status: 'ok',
      text: 'saved\r\nprinted since the last save\r\n',
      cursor: window.cursor,
      updatedAt: 2,
    });
    await value.flush();
  });
});

// ── ENG-016 BUG-012 / incident 0008: the interaction path must not read the
// transcript, and one Session's transcript must not stall another's.
describe('history metadata and per-Session serialization', () => {
  it('describes a paused Session without parsing its transcript', async () => {
    const { value } = await store();
    await value.initialize();
    value.queue('sess-a', live('x'.repeat(200_000)), 1_000);
    await value.flush();

    const meta = await value.meta('sess-a');
    expect(meta.exists).toBe(true);
    expect(meta.bytes).toBeGreaterThan(100_000);
    expect(meta.updatedAt).toBeGreaterThan(0);

    expect(await value.meta('sess-never')).toEqual({
      bytes: 0,
      updatedAt: 0,
      exists: false,
    });
  });

  it.each(['json', 'journal'])(
    'rejects a failed %s metadata read instead of declaring history absent',
    async suffix => {
      const { value, root, recorded } = await store();
      // A circular link makes stat fail even as a privileged user.
      const file = path.join(root, 'sess-a.' + suffix);
      await fs.promises.symlink(file, file);
      await expect(value.meta('sess-a')).rejects.toThrow();
      expect(recorded).toContainEqual({
        event: 'session-history.metadata-failed',
        fields: expect.objectContaining({ sessionId: 'sess-a', code: 'ELOOP' }),
      });
      expect(JSON.stringify(recorded)).not.toContain(root);
    }
  );

  it('serializes per Session, so one transcript cannot block another', async () => {
    const { value } = await store();
    await value.initialize();
    value.queue('slow', live('y'.repeat(400_000)), 1);
    value.queue('quick', live('ok'), 1);
    await value.flush();

    const [slow, quick] = await Promise.all([
      value.load('slow'),
      value.load('quick'),
    ]);
    expect(slow).toMatchObject({ text: 'y'.repeat(400_000) });
    expect(quick).toMatchObject({ text: 'ok' });
  });
});

// ── ENG-016 BUG-023, incident 0008: resume replays the journal, and replay
// must cost the journal's BYTES. The previous representation rebuilt the whole
// retained window once per record, so a chatty Session was far more expensive
// to resume than a loud one — 10,018 records at the 4 MB cap on the operator's
// own disk, which is ~80 GB of copying for one Resume.
describe('journal replay cost', () => {
  const WINDOW = 2_000_000;

  /**
   * Write a journal arithmetically. Building it by simulating the old string
   * rebuild would itself cost records x window, which is the bug.
   */
  async function journal(
    root: string,
    id: string,
    records: number,
    delta: number
  ): Promise<string> {
    const seed = 'z'.repeat(WINDOW);
    await fs.promises.writeFile(
      path.join(root, `${id}.json`),
      JSON.stringify({ v: 1, text: seed, cursor: WINDOW, updatedAt: 1 })
    );
    const lines: string[] = [];
    let cursor = WINDOW;
    let tail = '';
    for (let index = 0; index < records; index += 1) {
      const text = `${index}`.padEnd(delta, 'q').slice(0, delta);
      lines.push(
        `${JSON.stringify({
          v: 1,
          fromCursor: cursor,
          cursor: cursor + delta,
          retainedLength: WINDOW,
          text,
          updatedAt: index + 2,
        })}\n`
      );
      cursor += delta;
      tail += text;
    }
    await fs.promises.writeFile(
      path.join(root, `${id}.journal`),
      lines.join('')
    );
    return (seed + tail).slice(-WINDOW);
  }

  it('replays at a cost proportional to journal bytes, not records x window', async () => {
    const { root, value } = await store();
    await value.initialize();
    const bytes = 100_000;
    const expectedFew = await journal(root, 'few', 50, bytes / 50);
    const expectedMany = await journal(root, 'many', 4_000, bytes / 4_000);

    const few = await transientAllocationAsync(async () => {
      expect(await value.load('few')).toMatchObject({ text: expectedFew });
    });
    const many = await transientAllocationAsync(async () => {
      expect(await value.load('many')).toMatchObject({ text: expectedMany });
    });

    // Same delta bytes, 80x the records. The string representation copied the
    // 2 MB window per record, so `many` allocated ~8 GB against `few`'s ~100 MB
    // and this ratio was ~80. Anything near 1 means replay follows the bytes.
    //
    // Read as garbage rather than as milliseconds: the ratio of two durations
    // measured minutes apart on a host running several agent worktrees says as
    // much about which of them got the cores as about this code (BUG-057).
    // Allocation volume is the same signal and is indifferent to contention.
    expect(many.bytes).toBeLessThan(Math.max(few.bytes * 8, 32_000_000));
  }, 120_000);
});
