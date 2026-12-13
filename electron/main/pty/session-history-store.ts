import * as fs from 'fs';
import * as path from 'path';
import { describeUnreadableConfig } from '@exawatt/core/server';
import {
  replaceFileAtomicAsync,
  setAsideDamagedFile,
} from '../atomic-json-file';
import type { DiagnosticRecorder } from '../diagnostics-log';
import { sessionFailureCode } from './session-failure-code';
import { jsonStateGrammar, readPersistedState } from '../persisted-state-file';
import {
  detach,
  TranscriptWindow,
  type TranscriptSource,
} from './transcript-window';

/**
 * One read of a Session's retained terminal history (BUG-358). Three answers,
 * never two: `absent` is a fact (nothing was ever saved), `unreadable` is the
 * absence of one (history is there and could not be read), and no caller may
 * show or seed the second as the first. `ok` can be a prefix: a journal that
 * goes bad part-way replays up to its first bad record.
 */
export type SessionHistoryRead =
  | { status: 'ok'; text: string; cursor: number; updatedAt: number }
  | { status: 'absent' }
  | { status: 'unreadable' };

/** A flush that left at least one Session's output unsaved. Those Sessions
 *  stay queued and are retried; `cause` is the first failure. */
export class SessionHistoryFlushError extends Error {
  constructor(
    readonly unsaved: number,
    readonly cause: unknown
  ) {
    super(
      `Terminal history for ${unsaved} ${unsaved === 1 ? 'Session' : 'Sessions'} could not be saved.`
    );
    this.name = 'SessionHistoryFlushError';
  }
}

interface StoredHistoryV1 {
  v: 1;
  text: string;
  cursor: number;
  updatedAt: number;
}

interface JournalRecordV1 {
  v: 1;
  fromCursor: number;
  cursor: number;
  retainedLength: number;
  text: string;
  updatedAt: number;
}

/**
 * What the store remembers about a Session it has already written. It holds
 * cursors and a short tail, never the transcript: the point of the journal is
 * that steady-state persistence costs the delta, and keeping a megabyte per
 * paused Session in this map to compare against would give that back.
 */
interface PersistedRecord {
  cursor: number;
  length: number;
  updatedAt: number;
  tail: string;
}

interface QueuedSource {
  source: TranscriptSource;
  updatedAt: number;
}

const COMPACT_JOURNAL_BYTES = 8 * 1024 * 1024;
/**
 * How much of the overlap between the persisted snapshot and the live window
 * is verified before a delta is journalled as a continuation. The structural
 * checks (monotone cursor, no gap) do the real work; this catches a window
 * that was replaced with different content behind the same cursor.
 */
const CONTINUITY_TAIL = 4096;
/**
 * A snapshot larger than this is not one this store wrote: the window is
 * bounded to 4,000,000 characters, and a terminal's control characters cost
 * six bytes each once JSON-escaped.
 */
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
/** A failed save is retried on this schedule, doubling to the cap. */
const RETRY_BASE_MS = 1_000;
const RETRY_CAP_MS = 60_000;

function validSessionId(id: string): boolean {
  return /^[A-Za-z0-9._-]{1,200}$/.test(id);
}

function acceptSnapshot(value: unknown): StoredHistoryV1 | null {
  const raw = value as Partial<StoredHistoryV1> | null;
  return raw &&
    raw.v === 1 &&
    typeof raw.text === 'string' &&
    typeof raw.cursor === 'number' &&
    Number.isFinite(raw.cursor) &&
    raw.cursor >= raw.text.length &&
    typeof raw.updatedAt === 'number'
    ? (raw as StoredHistoryV1)
    : null;
}

const SNAPSHOT_GRAMMAR = jsonStateGrammar(acceptSnapshot, MAX_SNAPSHOT_BYTES);

function parseJournalRecord(line: string): JournalRecordV1 | null {
  let record: Partial<JournalRecordV1> | null;
  try {
    record = JSON.parse(line) as Partial<JournalRecordV1> | null;
  } catch {
    return null;
  }
  return record &&
    record.v === 1 &&
    typeof record.fromCursor === 'number' &&
    typeof record.cursor === 'number' &&
    typeof record.retainedLength === 'number' &&
    typeof record.text === 'string' &&
    typeof record.updatedAt === 'number'
    ? (record as JournalRecordV1)
    : null;
}

function isMissing(error: unknown): boolean {
  return sessionFailureCode(error) === 'ENOENT';
}

/** What one read of the two files found, before it is flattened to text. */
type Loaded =
  | {
      status: 'ok';
      window: TranscriptWindow;
      cursor: number;
      updatedAt: number;
    }
  | { status: 'absent' }
  | { status: 'unreadable' };

/** A Session whose last save failed: when it is tried again, and how often
 *  it has failed, so the failure is recorded once and the recovery once. */
interface FailingSave {
  attempts: number;
  code: string;
  retryAt: number;
}

/**
 * Crash-safe, machine-local terminal history keyed by logical Session.
 *
 * Disk mutations are serialized. New output is appended to a journal and the
 * bounded snapshot is compacted periodically, so steady-state writes scale with
 * new output rather than rewriting the full retained terminal four times/sec.
 *
 * Two rules hold everywhere (BUG-358). Bytes this store could not read are
 * never written over: they are moved aside whole, beside the store
 * (`<file>.corrupt-<time>-<uuid>`), before anything new is written in their
 * place. And output that could not be saved stays queued: a failed save is
 * retried, and both the failure and the recovery are recorded.
 */
export class SessionHistoryStore {
  private readonly dirty = new Map<string, QueuedSource>();
  /** The current write owns the dirty entry until commit. Explicit flushes
   * join it even when no more bytes have arrived since the timer fired. */
  private readonly saving = new Map<string, Promise<void>>();
  private readonly persisted = new Map<string, PersistedRecord>();
  private readonly journalBytes = new Map<string, number>();
  /** Sessions being deleted. Held only while the deletion runs, so a save
   *  already queued cannot bring the files back; a Session started again
   *  under the same id afterwards is saved like any other. */
  private readonly deleted = new Set<string>();
  /**
   * Sessions whose files on disk could not be read, or went bad part-way.
   * Nothing is written for one until both files have been moved aside; the
   * live window is then written whole. A later read that succeeds does not
   * lift this: the window a write would save may have started without what
   * that read found.
   */
  private readonly mustSetAside = new Set<string>();
  /** Sessions whose journal holds bytes past `journalBytes`: an append that
   *  never completed. The journal is cut back there before the next append. */
  private readonly torn = new Set<string>();
  /** History that was damaged and set aside in this run. Reading it answers
   *  `unreadable`, not `absent`, until something new is saved. */
  private readonly damaged = new Set<string>();
  private readonly failing = new Map<string, FailingSave>();
  /** The last thing recorded about a Session's files, so a fact that has not
   *  changed is not recorded again on every read. */
  private readonly noted = new Map<string, string>();
  private timer: NodeJS.Timeout | null = null;
  private timerDueAt = 0;
  private readonly operationTails = new Map<string, Promise<void>>();

  constructor(
    private readonly root: string,
    private readonly flushDelayMs = 250,
    private readonly record: DiagnosticRecorder = () => {}
  ) {}

  async initialize(): Promise<void> {
    await fs.promises.mkdir(this.root, { recursive: true, mode: 0o700 });
    await fs.promises.chmod(this.root, 0o700);
  }

  private file(id: string): string {
    if (!validSessionId(id)) throw new Error('Invalid durable Session ID');
    return path.join(this.root, `${id}.json`);
  }

  private journal(id: string): string {
    this.file(id);
    return path.join(this.root, `${id}.journal`);
  }

  /** Record a fact about a Session's files once, until it changes. */
  private note(id: string, event: string, fields: Record<string, unknown>) {
    const key = `${event}:${JSON.stringify(fields)}`;
    if (this.noted.get(id) === key) return;
    this.noted.set(id, key);
    this.record(event, { sessionId: id, ...fields });
  }

  /**
   * Serialized PER SESSION, not globally (ENG-016 BUG-012, incident 0008).
   * One shared tail meant a fleet of paused Agents queued every load and
   * every journal write behind each other, so one large transcript delayed
   * everyone — on the main process, where a queue is a frozen app. Disk
   * safety only ever needed ordering within a session's own files.
   */
  private serialize<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const tail = this.operationTails.get(id) ?? Promise.resolve();
    const running = tail.then(operation, operation);
    const settled = running.then(
      () => undefined,
      () => undefined
    );
    this.operationTails.set(id, settled);
    // Drop a Session's tail once it is idle, so the map does not grow one
    // entry per Session for the life of the process.
    void settled.then(() => {
      if (this.operationTails.get(id) === settled) {
        this.operationTails.delete(id);
      }
    });
    return running;
  }

  /**
   * What a paused Agent needs to describe itself, WITHOUT reading the
   * transcript (ENG-016 BUG-013). `stat` is O(1); parsing the record is not,
   * because the transcript lives inside the JSON envelope and is retained to
   * megabytes. This is the call the interaction path makes.
   */
  async meta(id: string): Promise<{
    bytes: number;
    updatedAt: number;
    exists: boolean;
  }> {
    this.file(id);
    if (this.deleted.has(id)) return { bytes: 0, updatedAt: 0, exists: false };
    const queued = this.dirty.get(id);
    const pending = queued
      ? { length: queued.source.length, updatedAt: queued.updatedAt }
      : this.persisted.get(id);
    const inspect = async (file: 'snapshot' | 'journal') => {
      try {
        return await fs.promises.stat(
          file === 'snapshot' ? this.file(id) : this.journal(id)
        );
      } catch (error) {
        if (isMissing(error)) return null;
        this.record('session-history.metadata-failed', {
          sessionId: id,
          file,
          code: sessionFailureCode(error),
        });
        throw new Error('Terminal history could not be checked. Try again.');
      }
    };
    const [snapshot, journal] = await Promise.all([
      inspect('snapshot'),
      inspect('journal'),
    ]);
    if (!snapshot && !journal) {
      return pending
        ? {
            bytes: pending.length,
            updatedAt: pending.updatedAt,
            exists: pending.length > 0,
          }
        : { bytes: 0, updatedAt: 0, exists: false };
    }
    // Bytes on disk include the JSON envelope; the in-memory record is exact
    // when we have one, and the file size is the honest estimate otherwise.
    const bytes = pending
      ? pending.length
      : (snapshot?.size ?? 0) + (journal?.size ?? 0);
    const updatedAt = Math.max(
      pending?.updatedAt ?? 0,
      snapshot?.mtimeMs ?? 0,
      journal?.mtimeMs ?? 0
    );
    return { bytes, updatedAt, exists: bytes > 0 };
  }

  private queuedRead(id: string): SessionHistoryRead | null {
    const queued = this.dirty.get(id);
    return queued
      ? {
          status: 'ok',
          text: queued.source.text(),
          cursor: queued.source.cursor,
          updatedAt: queued.updatedAt,
        }
      : null;
  }

  async load(id: string): Promise<SessionHistoryRead> {
    this.file(id);
    if (this.deleted.has(id)) return { status: 'absent' };
    // A just-closed Session can reopen before its final save completes.
    // The queue owns its latest bytes even while the file is unavailable.
    const queued = this.queuedRead(id);
    if (queued) return queued;
    return this.serialize(id, async () => {
      // Look at the queue when the read actually runs. A write ahead of us
      // may have failed, or a newer window may have been queued meanwhile.
      if (this.deleted.has(id)) return { status: 'absent' };
      const pending = this.queuedRead(id);
      if (pending) return pending;
      const loaded = await this.loadUnlocked(id);
      const newer = this.queuedRead(id);
      if (newer) return newer;
      return loaded.status === 'ok'
        ? {
            status: 'ok',
            text: loaded.window.text(),
            cursor: loaded.cursor,
            updatedAt: loaded.updatedAt,
          }
        : loaded;
    });
  }

  /**
   * Replay costs the journal's BYTES, not records x window (ENG-016 BUG-023).
   *
   * The window is unbounded here on purpose: each record states the exact
   * retained length the writer held, and `trimTo` reproduces it by advancing
   * a head offset. Rebuilding the window per record — `(text + delta).slice(
   * -retainedLength)` — is what made resuming one of the operator's real
   * Sessions ~10,000 rebuilds of a saturated 4 MB window.
   *
   * What it finds wrong decides what the next write does (BUG-358):
   *
   * - A snapshot that does not parse is moved aside by the shared owner
   *   (`readPersistedState`), and its journal with it: the journal only
   *   continues that snapshot. The answer is `unreadable`.
   * - A file the operating system would not read stays where it is. The
   *   answer is `unreadable`, and the next write moves it aside first.
   * - A journal that goes bad part-way replays up to its first bad record.
   *   The answer is `ok` with that prefix, and the next write moves both
   *   files aside and saves the live window whole, so no later record is
   *   glued onto the bad one. A journal with nothing replayable before the
   *   bad record, and no snapshot, is `unreadable`.
   * - An incomplete last line is an append that never finished. It is not
   *   replayed, and the journal is cut back to its last newline before the
   *   next append.
   */
  private async loadUnlocked(id: string): Promise<Loaded> {
    this.persisted.delete(id);
    this.journalBytes.delete(id);
    this.torn.delete(id);

    const window = new TranscriptWindow(Number.POSITIVE_INFINITY);
    let cursor = 0;
    let updatedAt = 0;
    const snapshot = await readPersistedState(this.file(id), SNAPSHOT_GRAMMAR);
    if (snapshot.status === 'unreadable') {
      this.mustSetAside.add(id);
      this.note(id, 'session-history.unreadable', {
        file: 'snapshot',
        cause: describeUnreadableConfig(snapshot.cause),
      });
      return { status: 'unreadable' };
    }
    if (snapshot.status === 'set-aside') {
      this.damaged.add(id);
      try {
        this.moveAside(this.journal(id));
      } catch (error) {
        // The journal of a snapshot that is gone cannot be appended to.
        this.mustSetAside.add(id);
        this.note(id, 'session-history.unreadable', {
          file: 'journal',
          cause: `could not be set aside (${sessionFailureCode(error)})`,
        });
        return { status: 'unreadable' };
      }
      this.note(id, 'session-history.set-aside', {
        reason: 'snapshot-damaged',
        recoveryFiles: [path.basename(snapshot.recoveryFile)],
      });
      this.startFresh(id);
      return { status: 'unreadable' };
    }
    if (snapshot.status === 'ok') {
      window.seed(snapshot.value.text, snapshot.value.cursor);
      cursor = snapshot.value.cursor;
      updatedAt = snapshot.value.updatedAt;
    }

    let journal: Buffer | null;
    try {
      journal = await fs.promises.readFile(this.journal(id));
    } catch (error) {
      if (!isMissing(error)) {
        this.mustSetAside.add(id);
        this.note(id, 'session-history.unreadable', {
          file: 'journal',
          cause: `read failed (${sessionFailureCode(error)})`,
        });
        return { status: 'unreadable' };
      }
      journal = null;
    }

    if (snapshot.status === 'missing' && journal === null) {
      this.startFresh(id);
      if (this.damaged.has(id)) return { status: 'unreadable' };
      this.noted.delete(id);
      return { status: 'absent' };
    }

    // Byte offsets, not characters: the journal is cut and measured in bytes,
    // and a newline byte never falls inside a UTF-8 sequence.
    let replayed = 0;
    let damagedAt: number | null = null;
    let offset = 0;
    while (journal && offset < journal.length) {
      const newline = journal.indexOf(0x0a, offset);
      if (newline === -1) break;
      const line = journal.toString('utf8', offset, newline);
      offset = newline + 1;
      if (line) {
        const record = parseJournalRecord(line);
        if (!record) {
          damagedAt = replayed;
          break;
        }
        if (record.cursor > cursor) {
          if (
            record.fromCursor !== cursor ||
            record.cursor - record.fromCursor !== record.text.length ||
            record.retainedLength < 0 ||
            record.retainedLength > window.length + record.text.length
          ) {
            damagedAt = replayed;
            break;
          }
          window.append(record.text);
          window.trimTo(record.retainedLength);
          cursor = record.cursor;
          updatedAt = record.updatedAt;
        }
      }
      replayed = offset;
    }

    if (damagedAt !== null) {
      this.mustSetAside.add(id);
      this.note(id, 'session-history.journal-damaged', {
        replayedBytes: damagedAt,
        journalBytes: journal?.length ?? 0,
      });
      if (snapshot.status === 'missing' && cursor === 0) {
        return { status: 'unreadable' };
      }
      return { status: 'ok', window, cursor, updatedAt };
    }
    if (journal && replayed < journal.length) {
      this.torn.add(id);
      this.note(id, 'session-history.journal-torn', {
        tornBytes: journal.length - replayed,
      });
    } else {
      this.noted.delete(id);
    }
    this.damaged.delete(id);
    this.journalBytes.set(id, replayed);
    this.persisted.set(id, this.observe(window, updatedAt));
    return { status: 'ok', window, cursor, updatedAt };
  }

  /** Nothing is on disk for this Session: the next save writes a snapshot. */
  private startFresh(id: string): void {
    this.journalBytes.set(id, 0);
    this.persisted.set(id, { cursor: 0, length: 0, updatedAt: 0, tail: '' });
  }

  /** Move one file aside through the shared quarantine owner. Returns where
   *  it went, or null when there was no file. Throws when it cannot move. */
  private moveAside(file: string): string | null {
    try {
      return setAsideDamagedFile(file);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  /**
   * Move both of a Session's files aside, whole, so the write that follows
   * replaces nothing. Throws when a file cannot be moved: that write must not
   * happen, and the save stays queued.
   */
  private setAside(id: string): void {
    const moved = [this.file(id), this.journal(id)]
      .map(file => this.moveAside(file))
      .filter((file): file is string => file !== null)
      .map(file => path.basename(file));
    this.mustSetAside.delete(id);
    this.torn.delete(id);
    this.startFresh(id);
    if (moved.length > 0) {
      this.damaged.add(id);
      this.note(id, 'session-history.set-aside', {
        reason: 'unreadable-before-write',
        recoveryFiles: moved,
      });
    }
  }

  /**
   * Read a live window's position and its continuity tail in ONE synchronous
   * step. The source keeps growing while a write is in flight, so anything
   * read after an `await` describes a different moment than the record just
   * written — and recording a cursor ahead of what was journalled leaves a gap
   * the next record starts after, which replays as corrupt history.
   */
  private observe(
    source: TranscriptSource,
    updatedAt: number
  ): PersistedRecord {
    return {
      cursor: source.cursor,
      length: source.length,
      updatedAt,
      tail: source.tail(CONTINUITY_TAIL),
    };
  }

  /**
   * Register a Session's LIVE transcript for persistence.
   *
   * The caller hands over the window itself rather than a copy of its text
   * (ENG-016 BUG-024). The old contract took `{ text, cursor, updatedAt }` on
   * every PTY chunk, which meant joining the whole retained window once per
   * chunk and then slicing it twice more per flush to find the delta.
   */
  queue(id: string, source: TranscriptSource, updatedAt: number): void {
    this.file(id);
    if (this.deleted.has(id)) return;
    this.dirty.set(id, { source, updatedAt });
    this.schedule(this.flushDelayMs);
  }

  /** One timer, due at the earliest moment anything asked for. */
  private schedule(delayMs: number): void {
    const dueAt = Date.now() + delayMs;
    if (this.timer && this.timerDueAt <= dueAt) return;
    if (this.timer) clearTimeout(this.timer);
    this.timerDueAt = dueAt;
    this.timer = setTimeout(() => {
      this.timer = null;
      // Each failure is recorded where it happens and the Session stays
      // queued; a timer has no caller to tell.
      void this.save(false).catch(() => undefined);
    }, delayMs);
    this.timer.unref?.();
  }

  /** Flush one stopped Session, or all Sessions for shutdown. The timer
   * continues to own retries for anything that could not be written. */
  async flush(onlyId?: string): Promise<void> {
    await this.save(true, onlyId);
  }

  /** A destructive close must never queue a deletion behind a stalled
   * write that could finish after the Session was reopened. */
  pendingOperation(id: string): Promise<void> | undefined {
    return this.operationTails.get(id);
  }

  /**
   * Explicit flushes join active writes. The timer leaves a Session whose
   * save just failed until its retry is due, so one unwritable file does
   * not delay the Sessions that can be saved.
   */
  private async save(explicit: boolean, onlyId?: string): Promise<void> {
    if (this.timer && onlyId === undefined) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const failures: unknown[] = [];
    const attempted = new Set<string>();
    const due = (id: string) =>
      (onlyId === undefined || id === onlyId) &&
      !attempted.has(id) &&
      (explicit ||
        (!this.saving.has(id) &&
          (this.failing.get(id)?.retryAt ?? 0) <= Date.now()));
    try {
      await this.initialize();
    } catch (error) {
      for (const id of this.dirty.keys()) {
        if (!due(id)) continue;
        attempted.add(id);
        this.saveFailed(id, error);
        failures.push(error);
      }
    }
    // Each Session persists on its own tail, so a fleet-wide flush costs the
    // slowest single Session instead of the sum of all of them. Output queued
    // while a batch is in flight is picked up by the next batch.
    for (;;) {
      const batch = Array.from(this.dirty.entries()).filter(([id]) => due(id));
      if (batch.length === 0) break;
      const writes = batch.map(async ([id, entry]) => {
        attempted.add(id);
        if (this.deleted.has(id)) return;
        try {
          await this.writeQueued(id, entry);
        } catch (error) {
          failures.push(error);
        }
      });
      // This batch can consume an earlier timer while another Session is
      // backing off. Restore that wakeup before waiting on any writes.
      this.schedulePending();
      await Promise.all(writes);
      // A Session saved in this pass may have produced more output since.
      for (const id of attempted) {
        if (!this.failing.has(id)) attempted.delete(id);
      }
    }
    this.schedulePending();
    if (failures.length > 0) {
      throw new SessionHistoryFlushError(failures.length, failures[0]);
    }
  }

  private schedulePending(): void {
    const retryAt = Math.min(
      ...Array.from(this.dirty.keys(), id =>
        this.saving.has(id) ? Infinity : (this.failing.get(id)?.retryAt ?? 0)
      )
    );
    if (Number.isFinite(retryAt)) {
      this.schedule(Math.max(this.flushDelayMs, retryAt - Date.now()));
    }
  }

  /** Only the owner of the write may retire it or count a failure. Do both
   * inside the Session's serialized operation, before the next reader runs. */
  private writeQueued(id: string, entry: QueuedSource): Promise<void> {
    const active = this.saving.get(id);
    if (active) return active;
    const writing = this.serialize(id, async () => {
      try {
        await this.persist(id, entry);
        if (this.dirty.get(id) === entry) this.dirty.delete(id);
        // The timer for fresh output may have fired during this append.
        else if (this.dirty.has(id)) this.schedule(this.flushDelayMs);
        this.damaged.delete(id);
        this.saveSucceeded(id);
      } catch (error) {
        this.saveFailed(id, error);
        throw error;
      } finally {
        this.saving.delete(id);
      }
    });
    this.saving.set(id, writing);
    return writing;
  }

  /** The output stays queued unless newer output for the Session already is. */
  private saveFailed(id: string, error: unknown): void {
    if (this.deleted.has(id)) return;
    const attempts = (this.failing.get(id)?.attempts ?? 0) + 1;
    const code = sessionFailureCode(error);
    if (this.failing.get(id)?.code !== code) {
      this.record('session-history.flush-failed', {
        sessionId: id,
        code,
        attempt: attempts,
      });
    }
    const delay = Math.min(
      RETRY_CAP_MS,
      RETRY_BASE_MS * 2 ** Math.min(attempts - 1, 16)
    );
    this.failing.set(id, { attempts, code, retryAt: Date.now() + delay });
    // A peer in this batch might never finish. Arm this retry now.
    this.schedule(delay);
  }

  private saveSucceeded(id: string): void {
    const failed = this.failing.get(id);
    if (!failed) return;
    this.failing.delete(id);
    this.record('session-history.flush-recovered', {
      sessionId: id,
      attempts: failed.attempts,
    });
  }

  async delete(id: string): Promise<void> {
    this.file(id);
    this.deleted.add(id);
    this.dirty.delete(id);
    try {
      await this.serialize(id, async () => {
        this.dirty.delete(id);
        await Promise.all([
          fs.promises.rm(this.file(id), { force: true }),
          fs.promises.rm(this.journal(id), { force: true }),
        ]);
        this.persisted.delete(id);
        this.journalBytes.delete(id);
        this.mustSetAside.delete(id);
        this.torn.delete(id);
        this.damaged.delete(id);
        this.failing.delete(id);
        this.noted.delete(id);
      });
    } finally {
      this.deleted.delete(id);
    }
  }

  private async persist(id: string, entry: QueuedSource): Promise<void> {
    if (!this.persisted.has(id) && !this.mustSetAside.has(id)) {
      await this.loadUnlocked(id);
    }
    if (this.mustSetAside.has(id)) {
      // What is on disk could not be read, or cannot be continued. It leaves
      // whole before the live window is written in its place.
      this.setAside(id);
      await this.replace(id, entry);
      return;
    }
    const previous = this.persisted.get(id);

    // One synchronous observation of the live window. Everything below —
    // the continuation test, the delta, the record, and what is remembered
    // afterwards — describes THIS moment, never a later one.
    const { source } = entry;
    const observed = this.observe(source, entry.updatedAt);
    const cursor = observed.cursor;
    const length = observed.length;
    const nextStart = cursor - length;
    const previousStart = previous ? previous.cursor - previous.length : 0;
    const overlapStart = Math.max(previousStart, nextStart);
    const verify = previous
      ? Math.min(previous.cursor - overlapStart, CONTINUITY_TAIL)
      : 0;
    const continues =
      !!previous &&
      cursor >= previous.cursor &&
      nextStart <= previous.cursor &&
      (verify <= 0 ||
        previous.tail.slice(previous.tail.length - verify) ===
          source.range(previous.cursor - verify, verify));
    if (
      !continues ||
      !previous ||
      (previous.cursor === 0 && previous.length === 0)
    ) {
      await this.replace(id, entry);
      return;
    }

    const delta = source.range(previous.cursor, cursor - previous.cursor);
    if (delta.length === 0) {
      this.persisted.set(id, observed);
      return;
    }
    if (delta.length !== cursor - previous.cursor) {
      // The window trimmed past the persisted cursor between the checks and
      // the read; a partial delta would journal a lie, so rewrite instead.
      await this.replace(id, entry);
      return;
    }
    const record: JournalRecordV1 = {
      v: 1,
      fromCursor: previous.cursor,
      cursor: previous.cursor + delta.length,
      retainedLength: length,
      text: delta,
      updatedAt: entry.updatedAt,
    };
    const line = `${JSON.stringify(record)}\n`;
    const known = this.journalBytes.get(id) ?? 0;
    if (this.torn.has(id)) {
      // An append that never completed left bytes past the last record. A
      // record glued onto them would make every later load stop there.
      await fs.promises.truncate(this.journal(id), known).catch(error => {
        if (!isMissing(error)) throw error;
      });
      this.torn.delete(id);
    }
    try {
      await fs.promises.appendFile(this.journal(id), line, {
        encoding: 'utf8',
        mode: 0o600,
      });
      await fs.promises.chmod(this.journal(id), 0o600);
    } catch (error) {
      // How much of the record reached the file is unknown; the retry cuts
      // the journal back to the last record known to be whole.
      this.torn.add(id);
      throw error;
    }
    const bytes = known + Buffer.byteLength(line);
    this.journalBytes.set(id, bytes);
    this.persisted.set(id, observed);
    if (bytes >= COMPACT_JOURNAL_BYTES) await this.replace(id, entry);
  }

  /**
   * Rewrite the whole snapshot and drop the journal. This is the one path that
   * materialises the transcript, and it runs on compaction and first write, not
   * per chunk.
   */
  private async replace(id: string, entry: QueuedSource): Promise<void> {
    const text = entry.source.text();
    const cursor = entry.source.cursor;
    const record: StoredHistoryV1 = {
      v: 1,
      text,
      cursor,
      updatedAt: entry.updatedAt,
    };
    const destination = this.file(id);
    await replaceFileAtomicAsync(destination, JSON.stringify(record), {
      directoryMode: 0o700,
    });
    await fs.promises.rm(this.journal(id), { force: true });
    this.journalBytes.set(id, 0);
    this.persisted.set(id, {
      cursor,
      length: text.length,
      updatedAt: entry.updatedAt,
      tail: detach(text.slice(Math.max(0, text.length - CONTINUITY_TAIL))),
    });
  }
}
