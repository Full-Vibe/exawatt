import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClosedSessionLedger, layoutSessionIds } from './closed-session-ledger';

describe('ClosedSessionLedger (D23)', () => {
  let dir: string;
  let file: string;
  let purged: string[];
  let clock: number;
  /** The saved workspace layout, as `workspace:load` answers it. */
  let layout: () => Promise<unknown>;
  let recorded: Array<{ event: string; fields?: Record<string, unknown> }>;
  let purge: (id: string) => Promise<void>;

  const make = (retentionMs = 1000) =>
    new ClosedSessionLedger(
      file,
      id => purge(id),
      () => clock,
      retentionMs,
      {
        openSessionIds: async () => layoutSessionIds(await layout()),
        record: (event, fields) => recorded.push({ event, fields }),
      }
    );

  const tabs = (...ids: string[]) => ({
    projects: [{ tabs: ids.map(durableSessionId => ({ durableSessionId })) }],
  });

  const entry = (id: string) => ({
    durableSessionId: id,
    title: 'Claude Code',
    titleKind: 'default' as const,
    goal: 'Ship code review fixes',
    harness: 'claude',
    cwd: '/repo',
    projectDir: '/repo',
    projectName: 'repo',
    harnessSessionId: 'provider-1',
    initialTask: null,
  });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exa-ledger-'));
    file = path.join(dir, 'closed-sessions.json');
    purged = [];
    clock = 100_000;
    layout = async () => null;
    recorded = [];
    purge = async id => {
      purged.push(id);
    };
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('round-trips add → list → take, newest first, persisted across instances', () => {
    const ledger = make();
    ledger.add(entry('a'));
    clock += 10;
    ledger.add(entry('b'));

    const reloaded = make();
    expect(reloaded.list().map(e => e.durableSessionId)).toEqual(['b', 'a']);

    const taken = reloaded.take('a');
    expect(taken?.goal).toBe('Ship code review fixes');
    expect(taken?.titleKind).toBe('default');
    expect(taken?.closedAt).toBe(100_000);
    expect(
      make()
        .list()
        .map(e => e.durableSessionId)
    ).toEqual(['b']);
    // take never purges history — reopen must find it intact
    expect(purged).toEqual([]);
  });

  it('keeps a newer title kind on disk and invalidates the cached generation after recovery', () => {
    const newer = { ...entry('a'), titleKind: 'future', closedAt: clock };
    fs.writeFileSync(file, JSON.stringify({ v: 1, entries: [newer] }));
    const ledger = make();
    expect(ledger.list()[0].titleKind).toBeUndefined();
    ledger.add(entry('b'));
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).entries).toContainEqual(
      newer
    );
    fs.unlinkSync(file);
    ledger.invalidate();
    expect(ledger.list()).toEqual([]);
  });

  it('re-closing the same durable Session replaces the older entry', () => {
    const ledger = make();
    ledger.add(entry('a'));
    clock += 50;
    ledger.add({ ...entry('a'), goal: 'Newer goal' });
    const entries = ledger.list();
    expect(entries).toHaveLength(1);
    expect(entries[0].goal).toBe('Newer goal');
    expect(entries[0].closedAt).toBe(100_050);
  });

  it('reap deletes only expired entries and purges exactly their history', async () => {
    const ledger = make(1000);
    ledger.add(entry('old'));
    clock += 2000;
    ledger.add(entry('young'));

    expect(await ledger.reap()).toBe(1);
    expect(ledger.list().map(e => e.durableSessionId)).toEqual(['young']);
    expect(purged).toEqual(['old']);

    // idempotent: nothing further to reap
    expect(await ledger.reap()).toBe(0);
  });

  it('keeps an expired Session that is still a tab in the saved layout (BUG-358)', async () => {
    // Archived, then a Force Quit before the layout save: the Session is in
    // the ledger and still an open tab. Its history is not the reap's to take.
    const ledger = make(1000);
    ledger.add(entry('still-a-tab'));
    ledger.add(entry('closed'));
    clock += 2000;
    layout = async () => tabs('still-a-tab', 'another');

    expect(await ledger.reap()).toBe(1);
    expect(purged).toEqual(['closed']);
    expect(ledger.list().map(e => e.durableSessionId)).toEqual(['still-a-tab']);
    expect(recorded).toEqual([
      {
        event: 'closed-sessions.reap-kept-open-tab',
        fields: { sessionId: 'still-a-tab' },
      },
    ]);

    // Looked at again on the next reap, and reaped once the tab is gone.
    expect(await ledger.reap()).toBe(0);
    expect(recorded).toHaveLength(1);
    layout = async () => tabs('another');
    expect(await ledger.reap()).toBe(1);
    expect(purged).toEqual(['closed', 'still-a-tab']);
  });

  it.each([1, 4, 7])('protects a tab restored by id in layout v%i', async v => {
    const ledger = make();
    ledger.add(entry('old'));
    ledger.add(entry('closed'));
    clock += 2000;
    const projects = [{ tabs: [{ id: 'old' }] }];
    layout = async () =>
      v === 1 ? { v, initiatives: projects } : { v, projects };
    expect(await ledger.reap()).toBe(1);
    expect(purged).toEqual(['closed']);
  });

  it('protects the identity assigned when two saved sessions share a durable id', async () => {
    const ids = layoutSessionIds({
      v: 7,
      projects: [
        {
          tabs: [
            { id: 'one', durableSessionId: 'same' },
            { id: 'two', durableSessionId: 'same' },
            { id: 'remote', kind: 'remote-agent' },
          ],
        },
      ],
    });
    expect(ids).toEqual(new Set(['same', 'two-session']));
  });

  it.each([
    ['cannot be read', () => Promise.reject(new Error('needs recovery'))],
    ['is not a layout it knows', async () => ({ version: 9 })],
    ['has a project without tabs', async () => ({ projects: [{}] })],
    [
      'has a tab without an identity',
      async () => ({ v: 7, projects: [{ tabs: [{}] }] }),
    ],
    [
      'has an unreadable tab',
      async () => ({ v: 7, projects: [{ tabs: [null] }] }),
    ],
  ])('deletes nothing when the saved layout %s', async (_case, read) => {
    const ledger = make(1000);
    ledger.add(entry('old'));
    clock += 2000;
    layout = read;

    await expect(ledger.reap()).rejects.toThrow();
    expect(purged).toEqual([]);
    expect(ledger.list().map(e => e.durableSessionId)).toEqual(['old']);
  });

  it('does not reap a Session reopened while the layout was being read', async () => {
    const ledger = make(1000);
    ledger.add(entry('reopened'));
    clock += 2000;
    let answer!: (value: unknown) => void;
    layout = () => new Promise(resolve => (answer = resolve));

    const reaping = ledger.reap();
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    expect(ledger.take('reopened')).not.toBeNull();
    answer(null);

    expect(await reaping).toBe(0);
    expect(purged).toEqual([]);
  });

  it('records a purge that failed and reaps the rest', async () => {
    const ledger = make(1000);
    ledger.add(entry('stuck'));
    ledger.add(entry('fine'));
    clock += 2000;
    purge = async id => {
      if (id === 'stuck')
        throw Object.assign(new Error('EBUSY: private path'), {
          code: 'EBUSY',
        });
      purged.push(id);
    };

    expect(await ledger.reap()).toBe(2);
    expect(purged).toEqual(['fine']);
    expect(recorded).toEqual([
      {
        event: 'closed-sessions.purge-failed',
        fields: { sessionId: 'stuck', error: 'EBUSY' },
      },
    ]);
  });

  it('a corrupt ledger refuses reads and writes across reopen', () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, '{not json');
    const ledger = make();
    expect(() => ledger.list()).toThrow(/needs recovery/);
    expect(() => ledger.add(entry('a'))).toThrow(/needs recovery/);
    expect(() => make().add(entry('a'))).toThrow(/needs recovery/);
  });

  it.each(['{damaged after load', '{"wrongEnvelope":true}'])(
    'damage after a cached read blocks reap before retained history is deleted: %s',
    async bytes => {
      const ledger = make();
      ledger.add(entry('a'));
      fs.writeFileSync(file, bytes);
      clock += 1001;
      await expect(ledger.reap()).rejects.toThrow(/needs recovery/);
      expect(purged).toEqual([]);
    }
  );

  it.each(['future-source', 'toString', '__proto__'])(
    'restores unsupported source %s as saved identity without purging history',
    harness => {
      const ledger = make();
      const saved = ledger.add({ ...entry('unsupported'), harness });
      expect(make().take(saved.durableSessionId)).toEqual(saved);
      expect(make().list()).toEqual([]);
      expect(purged).toEqual([]);
    }
  );

  it('keeps only inert source extensions through a close/reopen cycle', () => {
    const ledger = make();
    const sourceRecordExtensions = JSON.parse(
      '{"vendor":{"thread":"kept"},"harness":"shell","__proto__":{"polluted":true},"constructor":"bad"}'
    );
    const saved = ledger.add({
      ...entry('opaque'),
      harness: 'retired-source',
      sourceRecordExtensions,
    });
    const reopened = make().take(saved.durableSessionId)!;
    expect(reopened.harness).toBe('retired-source');
    expect(reopened.sourceRecordExtensions).toEqual({
      vendor: { thread: 'kept' },
    });
    expect(Object.hasOwn(reopened.sourceRecordExtensions!, '__proto__')).toBe(
      false
    );
    expect(purged).toEqual([]);
  });

  it('take on an unknown id returns null without touching the file', () => {
    const ledger = make();
    ledger.add(entry('a'));
    expect(ledger.take('missing')).toBeNull();
    expect(ledger.list()).toHaveLength(1);
  });
});
