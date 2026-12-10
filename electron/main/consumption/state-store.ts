/**
 * ENG-008 E5 — persisted scan state.
 *
 * The corpus costs 19.3 s / 2.66 GB to read cold (spine §5), so what a scan
 * learns must outlive the process. This store owns the ONLY files the
 * consumption scanner ever writes, both inside its own directory under
 * Electron `userData` — the corpora under `~/.claude` and `~/.codex` are
 * strictly read-only to this feature (spine §7), and the privacy test pins
 * that every write lands under this store's root.
 *
 * Layout (versioned by filename; an unknown version is ignored, never
 * migrated in place):
 *
 * - `log-v1.jsonl` — append-only envelopes: `{k:'sample'}` merged samples,
 *   `{k:'obs'}` plan-window observations, `{k:'mark'}` per-file watermarks.
 *   Appends are ordered samples-before-their-watermark (see
 *   `ConsumptionScanSink.fileScanned`), so a torn tail can lose a watermark —
 *   which only costs a re-read — but can never keep a watermark whose
 *   samples were lost. Duplicate keys across appends are collapsed on load by
 *   the same corpus-global idempotency merge the scan itself uses, which is
 *   what makes append-then-reload idempotent.
 * - `meta-v1.json` — atomic replace (tmp + rename, like every store in this
 *   app): schema version, lastScanAt, firstScanComplete, corpusBytes,
 *   lifetime diagnostics, discarded-degenerate-window count, and compaction
 *   bookkeeping.
 *
 * Compaction rewrites the log from live state when appended bytes exceed
 * about twice what live state would write — the log's bloat is bounded, and a
 * crash mid-compaction leaves the old log intact (rename is last).
 *
 * BUG-032 corrected two halves of that sentence. Compaction bounds the LOG
 * against the STATE, so it is only a bound at all if the state is bounded:
 * samples now carry the same retention horizon plan-window observations
 * always had (`ConsumptionSampleWindow`), applied while hydrating so a launch
 * never materializes more than the horizon. And the comparison floor is now
 * what a compaction would write TODAY (`retainedBytes`), not the historical
 * `compactedBytes` in meta — a floor that only ever rose is why a state that
 * shrank could sit under a permanently oversized log.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import {
  readConfigFile,
  type ConfigFileUnreadableCause,
} from '@exawatt/core/server';
import {
  CONSUMPTION_SOURCE_IDS,
  ConsumptionSampleWindow,
  MAX_SEEN_SNAPSHOTS,
  emptyDiagnostics,
  isConsumptionSourceId,
  localLogAssurance,
  type ConsumptionDiagnostics,
  type ConsumptionSample,
  type ConsumptionSourceId,
  type ConsumptionWatermark,
  type ConsumptionWatermarks,
  type PlanWindow,
  type PlanWindowObservation,
} from '@exawatt/core';
import {
  recordStoreDiagnostic,
  setAsideDamagedFile,
} from '../atomic-json-file';
import {
  UnreadableStateWatch,
  jsonStateGrammar,
} from '../persisted-state-file';

const LOG_FILE = 'log-v1.jsonl';
const META_FILE = 'meta-v1.json';
/** Compact when the log exceeds `2 x lastCompactedBytes + slack`. */
const COMPACTION_SLACK_BYTES = 8 * 1024 * 1024;

export interface ConsumptionScanMetaV1 {
  v: 1;
  lastScanAt: string | null;
  firstScanComplete: boolean;
  corpusBytes: number | null;
  discardedDegenerateWindows: number;
  /** Lifetime totals across every pass since this state was created. */
  diagnostics: ConsumptionDiagnostics;
  /**
   * Latest non-degenerate window per bucket (capacity truth). Small (a
   * handful of records), so it rides the atomically-replaced meta rather
   * than the append log.
   */
  planWindows: PlanWindow[];
  /** Sources whose corpus directory held zero files at the last pass. */
  emptySources: ConsumptionSourceId[];
  /** Log size at the last compaction (or first write), for the bloat bound. */
  compactedBytes: number;
  /**
   * The sample window's prune line (`ConsumptionSampleWindow.prunedThroughMs`)
   * as epoch ms, or null when nothing has been pruned. A compacted log no
   * longer holds what was dropped, so the line has to outlive it (BUG-164).
   * Absent in state written before it existed, which reads as never pruned.
   */
  prunedThroughMs: number | null;
  /**
   * The newest one-time repair this state has completed
   * (`CONSUMPTION_STATE_REPAIRS`). Absent in state written before repairs
   * existed, which reads as 0: every repair is still owed. Fresh state starts
   * current, because there is nothing to repair.
   */
  repairVersion: number;
}

/**
 * Sources this store could reload before BUG-249. Its validators were a
 * hand-written pair, so every other source's samples were appended and then
 * dropped on every reload, while the watermarks certifying them survived:
 * the files read as done, were never read again, and the next compaction
 * removed the samples from the log. Frozen history, not a list to maintain.
 */
const RELOADABLE_BEFORE_BUG_249: readonly ConsumptionSourceId[] = [
  'claude-code',
  'codex',
];

/**
 * One-time, versioned repairs of persisted scan state. Each names the sources
 * whose files the next COMPLETED pass reads again from byte 0, ignoring their
 * watermarks. Re-reading is idempotent (samples merge by idempotency key), so
 * a repair interrupted before its pass completes simply runs again.
 */
const CONSUMPTION_STATE_REPAIRS: readonly {
  version: number;
  reread: readonly ConsumptionSourceId[];
}[] = [
  {
    version: 1,
    reread: CONSUMPTION_SOURCE_IDS.filter(
      source => !RELOADABLE_BEFORE_BUG_249.includes(source)
    ),
  },
];

export const CONSUMPTION_STATE_REPAIR_VERSION =
  CONSUMPTION_STATE_REPAIRS[CONSUMPTION_STATE_REPAIRS.length - 1].version;

/** Sources whose files a state at `repairVersion` still owes a full re-read. */
export function sourcesOwedReread(
  repairVersion: number
): ReadonlySet<ConsumptionSourceId> {
  const owed = new Set<ConsumptionSourceId>();
  for (const repair of CONSUMPTION_STATE_REPAIRS) {
    if (repair.version > repairVersion) {
      for (const source of repair.reread) owed.add(source);
    }
  }
  return owed;
}

export interface LoadedConsumptionState {
  meta: ConsumptionScanMetaV1;
  /** Bounded live sample state. Never larger than the retention horizon. */
  samples: ConsumptionSampleWindow;
  watermarks: ConsumptionWatermarks;
  observations: PlanWindowObservation[];
  /** Log lines that failed to parse or validate. Skipped, never fatal. */
  corruptLines: number;
  logBytes: number;
  /** Sample envelopes dropped for age while hydrating. */
  expiredSamples: number;
  /**
   * What a compaction right now would write. This is the honest floor for the
   * bloat bound, and it is what `compactedBytes` is set to after a load: the
   * value persisted in meta is a HISTORICAL artifact, so a state that shrank
   * (retention, deleted transcripts) would otherwise never trigger the
   * compaction that reclaims the space.
   */
  retainedBytes: number;
}

export interface ConsumptionStateStoreOptions {
  /**
   * Sample retention behind the newest sample. See `ConsumptionSampleWindow`.
   * A function is read at `load()` time, not at construction, because the
   * publication anchor that widens it is written after boot (BUG-141).
   */
  sampleHorizonMs?: number | (() => number);
}

/** The three writes the store makes; named in a failure's record. */
type ConsumptionWrite = 'append' | 'meta' | 'compact';

export interface ConsumptionAppendBatch {
  /** Post-merge sample values touched by this batch. */
  samples: ConsumptionSample[];
  observations: PlanWindowObservation[];
  /** Watermarks for files whose samples above are complete. */
  marks: ConsumptionWatermark[];
}

type LogEnvelope =
  | { k: 'sample'; v: Omit<ConsumptionSample, 'assurance'> }
  | { k: 'obs'; v: PlanWindowObservation }
  | { k: 'mark'; v: ConsumptionWatermark };

/**
 * A local-log sample's assurance is CONSTANT per source (`localLogAssurance`),
 * so persisting it per sample would spend ~25% of the state file and the load
 * heap restating one fact 100k+ times. It is stripped on write and re-attached
 * as one shared instance per source on load — derivation, not data loss.
 */
const REHYDRATED_ASSURANCE = Object.fromEntries(
  CONSUMPTION_SOURCE_IDS.map(source => [source, localLogAssurance(source)])
) as Record<ConsumptionSourceId, ConsumptionSample['assurance']>;

function stripAssurance(
  sample: ConsumptionSample
): Omit<ConsumptionSample, 'assurance'> {
  const { assurance: _assurance, ...rest } = sample;
  return rest;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validSample(
  value: unknown
): value is Omit<ConsumptionSample, 'assurance'> {
  if (!isRecord(value)) return false;
  return (
    typeof value.at === 'string' &&
    typeof value.idempotencyKey === 'string' &&
    isConsumptionSourceId(value.source) &&
    typeof value.providerSessionId === 'string' &&
    isRecord(value.usage)
  );
}

function validMark(value: unknown): value is ConsumptionWatermark {
  if (!isRecord(value)) return false;
  return (
    typeof value.path === 'string' &&
    typeof value.size === 'number' &&
    typeof value.mtimeMs === 'number' &&
    typeof value.consumedBytes === 'number'
  );
}

/**
 * A watermark is a ~190-byte record with one unbounded field: the Codex
 * parser's `seenSnapshots` dedupe set, which grows one entry per turn and
 * reached 191 KB (BUG-032). `parseCodexRollout` bounds it going forward; this
 * clamps rows written BEFORE the bound existed, so an install reclaims the
 * space at its next compaction instead of carrying it forever.
 */
function boundedMark(mark: ConsumptionWatermark): ConsumptionWatermark {
  const context = mark.sessionContext;
  if (!isRecord(context)) return mark;
  const seen = context.seenSnapshots;
  if (!Array.isArray(seen) || seen.length <= MAX_SEEN_SNAPSHOTS) return mark;
  return {
    ...mark,
    sessionContext: {
      ...context,
      seenSnapshots: seen.slice(-MAX_SEEN_SNAPSHOTS),
    },
  };
}

function validObservation(value: unknown): value is PlanWindowObservation {
  if (!isRecord(value)) return false;
  return (
    isConsumptionSourceId(value.source) &&
    (value.scope === 'primary' || value.scope === 'secondary') &&
    typeof value.windowMinutes === 'number' &&
    typeof value.usedPercent === 'number' &&
    typeof value.observedAtMs === 'number'
  );
}

export function emptyConsumptionMeta(): ConsumptionScanMetaV1 {
  return {
    v: 1,
    lastScanAt: null,
    firstScanComplete: false,
    corpusBytes: null,
    discardedDegenerateWindows: 0,
    diagnostics: emptyDiagnostics(),
    planWindows: [],
    emptySources: [],
    compactedBytes: 0,
    prunedThroughMs: null,
    repairVersion: CONSUMPTION_STATE_REPAIR_VERSION,
  };
}

function validPlanWindow(value: unknown): value is PlanWindow {
  if (!isRecord(value)) return false;
  return (
    isConsumptionSourceId(value.source) &&
    (value.scope === 'primary' || value.scope === 'secondary') &&
    typeof value.windowMinutes === 'number' &&
    typeof value.usedPercent === 'number' &&
    typeof value.observedAt === 'string'
  );
}

/** A meta of another shape is damaged: the scan state is set aside whole. */
const META_FILE_GRAMMAR = jsonStateGrammar<Partial<ConsumptionScanMetaV1>>(
  value =>
    isRecord(value) && value.v === 1
      ? (value as Partial<ConsumptionScanMetaV1>)
      : null
);

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' ? code : 'unknown';
}

export class ConsumptionStateStore {
  private operationTail: Promise<void> = Promise.resolve();
  private temporarySequence = 0;
  private appendedBytes = 0;
  private compactedBytes = 0;
  /**
   * Set while the scan state exists and cannot be read (BUG-247). The log
   * holds usage the harnesses may have deleted since, so no append, meta
   * write or compaction touches it; the scan runs in memory and `load` is
   * tried again before each pass.
   */
  private unreadable: ConfigFileUnreadableCause | null = null;
  private readonly watch: UnreadableStateWatch;
  /** Writes whose latest attempt failed, by error code. */
  private readonly failing = new Map<ConsumptionWrite, string>();

  constructor(
    private readonly dir: string,
    private readonly options: ConsumptionStateStoreOptions = {}
  ) {
    this.watch = new UnreadableStateWatch(this.metaPath, 'usage history');
  }

  /** The saved state is there and could not be read; writes are withheld. */
  get blocked(): boolean {
    return this.unreadable !== null;
  }

  private markUnreadable(cause: ConfigFileUnreadableCause): void {
    this.unreadable = cause;
    this.watch.failed(cause);
  }

  private markReadable(): void {
    this.unreadable = null;
    this.watch.recovered();
  }

  /**
   * A damaged meta means the log cannot be trusted either, and a fresh scan
   * would compact over it, so both are moved aside with their bytes: the log
   * first, so a failure between the two leaves the meta to say so again.
   * False when a move failed; nothing is then written over either file.
   */
  private setAsideDamagedState(): boolean {
    const moved: string[] = [];
    for (const file of [this.logPath, this.metaPath]) {
      try {
        moved.push(path.basename(setAsideDamagedFile(file)));
      } catch (error) {
        if (errorCode(error) === 'ENOENT') continue;
        this.markUnreadable({ kind: 'io', code: errorCode(error) });
        return false;
      }
    }
    recordStoreDiagnostic('store.set-aside', {
      store: META_FILE,
      recoveryFiles: moved,
    });
    return true;
  }

  get root(): string {
    return this.dir;
  }

  private get logPath(): string {
    return path.join(this.dir, LOG_FILE);
  }

  private get metaPath(): string {
    return path.join(this.dir, META_FILE);
  }

  /**
   * Load persisted state. Returns empty state (meta defaults) when nothing
   * usable exists, never a crash: a missing directory is a first scan; a
   * damaged or unknown-version meta is set aside with the log, bytes kept,
   * and the scan starts from scratch; a meta or log that is there and cannot
   * be read leaves both untouched and the store `blocked` (BUG-247).
   */
  async load(): Promise<LoadedConsumptionState> {
    const horizon = this.options.sampleHorizonMs;
    const fresh = (): LoadedConsumptionState => ({
      meta: emptyConsumptionMeta(),
      samples: new ConsumptionSampleWindow({
        horizonMs: typeof horizon === 'function' ? horizon() : horizon,
      }),
      watermarks: {},
      observations: [],
      corruptLines: 0,
      logBytes: 0,
      expiredSamples: 0,
      retainedBytes: 0,
    });
    const out = fresh();
    // No meta -> no trusted state. The log alone is not resumed without its
    // meta because firstScanComplete would be unknown.
    const read = await readConfigFile(this.metaPath, META_FILE_GRAMMAR);
    if (read.status === 'missing') {
      this.markReadable();
      return out;
    }
    if (read.status === 'unreadable') {
      if (read.cause.kind === 'rejected' && this.setAsideDamagedState()) {
        this.markReadable();
      } else if (read.cause.kind !== 'rejected') {
        this.markUnreadable(read.cause);
      }
      return out;
    }
    const parsed = read.value;
    const meta: ConsumptionScanMetaV1 = {
      ...emptyConsumptionMeta(),
      ...parsed,
      v: 1,
      diagnostics: {
        ...emptyDiagnostics(),
        ...(isRecord(parsed.diagnostics) ? parsed.diagnostics : {}),
      },
      planWindows: Array.isArray(parsed.planWindows)
        ? parsed.planWindows.filter(validPlanWindow)
        : [],
      emptySources: Array.isArray(parsed.emptySources)
        ? parsed.emptySources.filter(isConsumptionSourceId)
        : [],
      prunedThroughMs:
        typeof parsed.prunedThroughMs === 'number' &&
        Number.isFinite(parsed.prunedThroughMs)
          ? parsed.prunedThroughMs
          : null,
      repairVersion:
        typeof parsed.repairVersion === 'number' &&
        Number.isFinite(parsed.repairVersion)
          ? parsed.repairVersion
          : 0,
    };

    let log: fs.promises.FileHandle;
    try {
      log = await fs.promises.open(this.logPath, 'r');
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        this.markUnreadable({ kind: 'io', code: errorCode(error) });
        return fresh();
      }
      this.markReadable();
      out.meta = meta;
      if (meta.prunedThroughMs !== null) {
        out.samples.notePrunedThrough(meta.prunedThroughMs);
      }
      this.compactedBytes = meta.compactedBytes;
      return out;
    }
    out.meta = meta;
    if (meta.prunedThroughMs !== null) {
      out.samples.notePrunedThrough(meta.prunedThroughMs);
    }
    this.compactedBytes = meta.compactedBytes;

    const stream = log.createReadStream({ encoding: 'utf8' });
    let streamError: unknown = null;
    stream.on('error', error => {
      streamError = error;
    });
    const lines = readline.createInterface({
      input: stream,
      crlfDelay: Infinity,
    });
    const observations: PlanWindowObservation[] = [];
    // Bytes that a compaction would keep, measured as we stream. Samples are
    // averaged (the retained SET is only known once the newest instant is,
    // and holding every line's size would defeat the point of the bound);
    // marks and observations are exact.
    let sampleLineBytes = 0;
    let sampleLines = 0;
    let observationBytes = 0;
    const markBytesByPath = new Map<string, number>();
    try {
      for await (const line of lines) {
        const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
        out.logBytes += lineBytes;
        if (line.trim().length === 0) continue;
        let envelope: unknown;
        try {
          envelope = JSON.parse(line);
        } catch {
          out.corruptLines += 1;
          continue;
        }
        if (!isRecord(envelope)) {
          out.corruptLines += 1;
          continue;
        }
        const kind = envelope.k;
        const value = envelope.v;
        if (kind === 'sample' && validSample(value)) {
          sampleLineBytes += lineBytes;
          sampleLines += 1;
          const retained = out.samples.add({
            ...value,
            assurance: REHYDRATED_ASSURANCE[value.source],
          });
          if (!retained) out.expiredSamples += 1;
        } else if (kind === 'mark' && validMark(value)) {
          // Last write wins per path — later passes append newer marks.
          const bounded = boundedMark(value);
          out.watermarks[value.path] = bounded;
          markBytesByPath.set(
            value.path,
            bounded === value
              ? lineBytes
              : Buffer.byteLength(JSON.stringify({ k: 'mark', v: bounded })) + 1
          );
        } else if (kind === 'obs' && validObservation(value)) {
          observations.push(value);
          observationBytes += lineBytes;
        } else {
          out.corruptLines += 1;
        }
      }
    } catch (error) {
      streamError ??= error;
    } finally {
      lines.close();
      await log.close().catch(() => undefined);
    }
    if (streamError) {
      this.markUnreadable({ kind: 'io', code: errorCode(streamError) });
      return fresh();
    }
    this.markReadable();
    out.observations = observations;
    this.appendedBytes = out.logBytes;
    const averageSampleLine =
      sampleLines > 0 ? sampleLineBytes / sampleLines : 0;
    let markBytes = 0;
    for (const bytes of markBytesByPath.values()) markBytes += bytes;
    out.retainedBytes = Math.round(
      averageSampleLine * out.samples.size + markBytes + observationBytes
    );
    // The bloat bound compares the log against what live state WOULD write.
    // Trusting the persisted `compactedBytes` instead is what let a shrinking
    // state sit under a permanently oversized log: `shouldCompact` measured
    // the log against a floor that only ever rose.
    this.compactedBytes = Math.min(this.compactedBytes, out.retainedBytes);
    return out;
  }

  /**
   * Append one batch. Envelope order inside the buffer is samples, then
   * observations, then marks — a torn tail therefore always cuts marks
   * before it cuts the samples they certify.
   */
  append(batch: ConsumptionAppendBatch): Promise<void> {
    if (this.unreadable) return Promise.resolve();
    if (
      batch.samples.length === 0 &&
      batch.observations.length === 0 &&
      batch.marks.length === 0
    ) {
      return this.flush();
    }
    const lines: string[] = [];
    for (const sample of batch.samples) {
      lines.push(
        JSON.stringify({
          k: 'sample',
          v: stripAssurance(sample),
        } as LogEnvelope)
      );
    }
    for (const observation of batch.observations) {
      lines.push(JSON.stringify({ k: 'obs', v: observation } as LogEnvelope));
    }
    for (const mark of batch.marks) {
      lines.push(JSON.stringify({ k: 'mark', v: mark } as LogEnvelope));
    }
    const buffer = lines.join('\n') + '\n';
    this.appendedBytes += Buffer.byteLength(buffer, 'utf8');
    return this.enqueue('append', async () => {
      await this.ensureDir();
      await fs.promises.appendFile(this.logPath, buffer, {
        encoding: 'utf8',
        mode: 0o600,
      });
    });
  }

  /** Atomic meta replace. */
  writeMeta(meta: ConsumptionScanMetaV1): Promise<void> {
    if (this.unreadable) return Promise.resolve();
    return this.enqueue('meta', async () => {
      await this.ensureDir();
      await this.atomicReplace(
        this.metaPath,
        JSON.stringify({ ...meta, compactedBytes: this.compactedBytes })
      );
    });
  }

  get shouldCompact(): boolean {
    return (
      this.appendedBytes > this.compactedBytes * 2 + COMPACTION_SLACK_BYTES
    );
  }

  /**
   * Rewrite the log from live state, atomically. The old log stays intact
   * until the rename lands.
   */
  compact(
    samples: Iterable<ConsumptionSample>,
    watermarks: ConsumptionWatermarks,
    observations: readonly PlanWindowObservation[],
    meta: ConsumptionScanMetaV1
  ): Promise<void> {
    if (this.unreadable) return Promise.resolve();
    return this.enqueue('compact', async () => {
      await this.ensureDir();
      const temporary = `${this.logPath}.tmp-${process.pid}-${++this.temporarySequence}`;
      const stream = fs.createWriteStream(temporary, {
        encoding: 'utf8',
        mode: 0o600,
      });
      let bytes = 0;
      const write = (envelope: LogEnvelope) =>
        new Promise<void>((resolve, reject) => {
          const line = JSON.stringify(envelope) + '\n';
          bytes += Buffer.byteLength(line, 'utf8');
          stream.write(line, error => (error ? reject(error) : resolve()));
        });
      try {
        for (const sample of samples) {
          await write({ k: 'sample', v: stripAssurance(sample) });
        }
        for (const observation of observations) {
          await write({ k: 'obs', v: observation });
        }
        for (const mark of Object.values(watermarks)) {
          await write({ k: 'mark', v: mark });
        }
        await new Promise<void>((resolve, reject) =>
          stream.end((error?: Error | null) =>
            error ? reject(error) : resolve()
          )
        );
        await fs.promises.rename(temporary, this.logPath);
        await fs.promises.chmod(this.logPath, 0o600);
        this.compactedBytes = bytes;
        this.appendedBytes = bytes;
        await this.atomicReplace(
          this.metaPath,
          JSON.stringify({ ...meta, compactedBytes: bytes })
        );
      } finally {
        await fs.promises.rm(temporary, { force: true });
      }
    });
  }

  /** Wait for every queued write to settle. */
  async flush(): Promise<void> {
    await this.operationTail;
  }

  /**
   * Runs one write after the ones before it. A write that fails is recorded
   * here, by error code and never by message (a message can carry a path),
   * so it leaves a line whether or not the caller waits on it (BUG-364). A
   * run of the same failure records once, and the write that succeeds after
   * it records the recovery. The returned promise still rejects for a caller
   * that needs to know.
   */
  private enqueue(
    write: ConsumptionWrite,
    operation: () => Promise<void>
  ): Promise<void> {
    const chained = this.operationTail.then(operation);
    const store = write === 'meta' ? META_FILE : LOG_FILE;
    this.operationTail = chained.then(
      () => {
        if (!this.failing.delete(write)) return;
        recordStoreDiagnostic('store.write-recovered', { store, write });
      },
      error => {
        const code = errorCode(error);
        if (this.failing.get(write) === code) return;
        this.failing.set(write, code);
        recordStoreDiagnostic('store.write-failed', { store, write, code });
      }
    );
    return chained;
  }

  private async ensureDir(): Promise<void> {
    await fs.promises.mkdir(this.dir, { recursive: true, mode: 0o700 });
  }

  private async atomicReplace(target: string, content: string): Promise<void> {
    const temporary = `${target}.tmp-${process.pid}-${++this.temporarySequence}`;
    try {
      await fs.promises.writeFile(temporary, content, {
        encoding: 'utf8',
        mode: 0o600,
      });
      await fs.promises.rename(temporary, target);
      await fs.promises.chmod(target, 0o600);
    } finally {
      await fs.promises.rm(temporary, { force: true });
    }
  }
}
