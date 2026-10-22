/**
 * ENG-008 E5 — the incremental watermarked consumption scanner.
 *
 * Main-process owner of the live local-consumption truth. The spine's §5
 * measurement (cold scan: 19.3 s wall, ~617 MB heap, 2.66 GB read) retired
 * inline scanning permanently, so this service is built around three rules:
 *
 * 1. **Nothing here ever blocks the workspace.** Every pass runs on a thread of
 *    its own (`scan-thread.ts`): main's thread never lists, reads or parses a
 *    corpus file. It merges the pass's messages, each bounded by one read
 *    chunk's parse, so its share of a cold scan grows with retained samples
 *    and files, never with the gigabytes read. Passes are cancellable and
 *    report progress. `snapshot()` never waits on scanning — it returns what
 *    is known now.
 * 2. **A byte is read at most once per life of its file.** Per-file
 *    watermarks (offset + size + mtime + Codex session context) persist
 *    across launches in the userData state store; a warm launch loads parsed
 *    samples from the store and the next pass reads only appended tails.
 * 3. **Change detection is push-first, pull-insured.** `fs.watch` on the two
 *    corpus roots schedules a debounced incremental pass — live truth while
 *    agents burn, zero polling when idle. FSEvents can drop or be
 *    unavailable, so a snapshot pull that finds the last pass stale kicks a
 *    pass as insurance, and an explicit `rescan` verb exists for tests and
 *    the operator. A poll timer was rejected: it would burn stat calls all
 *    day to defend against a rare failure the pull path already covers.
 *
 * Capacity truth (E1) is enforced at this boundary: plan windows are keyed
 * by `planWindowKey` (limitId is not global, and one limitId carries two
 * scopes), `windowMinutes <= 0` records are discarded and counted, the
 * latest observation per bucket is what the snapshot carries (with
 * `observedAt`, so the renderer's `windowFreshness` rule works unchanged),
 * and Claude Code simply has no window records — absent, never zero.
 */
import * as fsNode from 'fs';
import {
  CONSUMPTION_SAMPLE_HORIZON_MS,
  ConsumptionSampleWindow,
  LIVE_CONSUMPTION_SNAPSHOT_VERSION,
  WindowObservationAccumulator,
  addDiagnostics,
  consumptionSourceForHarness,
  derivePlanWindowRates,
  emptyDiagnostics,
  planWindowKey,
  type ConsumptionFileProgress,
  type ConsumptionIncompleteSource,
  type ConsumptionPassFailure,
  type ConsumptionPassMessage,
  type ConsumptionSample,
  type ConsumptionScanState,
  type ConsumptionSourceId,
  type ConsumptionUpdatedEvent,
  type ConsumptionWatermark,
  type ConsumptionWatermarks,
  type LiveConsumptionSnapshot,
  type LiveConsumptionSnapshotRequest,
  type LiveSessionIdentityLink,
  type PlanWindow,
  type PlanWindowObservation,
} from '@exawatt/core';
import {
  defaultClaudeConsumptionRoot,
  defaultCodexConsumptionRoot,
  defaultGrokConsumptionRoot,
} from '@exawatt/core/server';
import type { ConsumptionScannerLike } from '../consumption-ipc';
import type { DiagnosticRecorder } from '../diagnostics-log';
import {
  launchPassThread,
  type ConsumptionPassChannel,
  type ConsumptionPassLauncher,
} from './scan-thread';
import {
  CONSUMPTION_STATE_REPAIR_VERSION,
  ConsumptionStateStore,
  type LoadedConsumptionState,
  emptyConsumptionMeta,
  sourcesOwedReread,
  type ConsumptionScanMetaV1,
} from './state-store';

/** Structural view of `SessionIdentityStore` records — main's identity index. */
export interface ProviderIdentityRecord {
  durableSessionId: string;
  harness: string;
  harnessSessionId: string;
  cwd: string;
}

export interface ConsumptionScannerServiceOptions {
  /** The ONLY directory this service ever writes. */
  stateDir: string;
  claudeRoot?: string;
  codexRoot?: string;
  grokRoot?: string;
  /** Where passes run. Defaults to a worker thread per pass. */
  launchPass?: ConsumptionPassLauncher;
  /** Live read of the durable-Session ↔ provider-conversation index. */
  identities?: () => ProviderIdentityRecord[];
  /** Watch the corpus roots for changes. Default true. */
  watch?: boolean;
  /** Trailing debounce after a watch event. */
  debounceMs?: number;
  /** Floor between two passes, however triggered. */
  minPassIntervalMs?: number;
  /** A snapshot pull older than this kicks an insurance pass. */
  staleAfterMs?: number;
  /**
   * Chunk bound: the input behind one `samples` message, and so the most
   * merge work one message hands main's thread.
   */
  maxChunkBytes?: number;
  /** Files between state-store appends during a pass. */
  appendEveryFiles?: number;
  /** Delay before the automatic initial pass. */
  initialDelayMs?: number;
  /**
   * Sample retention behind the newest sample (BUG-032). Defaults to
   * `CONSUMPTION_SAMPLE_HORIZON_MS`; main widens it to cover an active
   * Operator-profile publication anchor, clamped by `ConsumptionSampleWindow`.
   *
   * A function is a LIVE read, consulted when state is hydrated and again at
   * the end of every pass before the compaction decision — never a value
   * captured at boot. The anchor that widens it is written by the renderer's
   * first sync minutes after launch; a horizon snapshotted before that pruned
   * the history the same sync then published (BUG-141).
   */
  sampleHorizonMs?: number | (() => number);
  /** `logs/main.jsonl`: a pass that failed, or could not read all of a root. */
  record?: DiagnosticRecorder;
  now?: () => number;
}

/** A thrown value as fields safe to record: no message, which can hold a path. */
function failureFields(error: unknown): Record<string, unknown> {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return {
    errorName: error instanceof Error ? error.name : 'unknown',
    ...(typeof code === 'string' ? { code } : {}),
  };
}

/** The pass's own account of why it ended early, as the error it was. */
function passError(failure: ConsumptionPassFailure): Error {
  const { name, code } = failure;
  return Object.assign(new Error('Usage scan did not finish'), {
    name,
    ...(code === undefined ? {} : { code }),
  });
}

/**
 * The store records its own write failures (`store.write-failed`). A write
 * the pass does not wait on must still not become an unhandled rejection.
 */
function unawaited(write: Promise<void>): void {
  write.catch(() => undefined);
}

/** How a pass's stream ended. */
type PassEnd = Extract<ConsumptionPassMessage, { kind: 'end' }>;

interface AppendBuffer {
  samples: ConsumptionSample[];
  observations: PlanWindowObservation[];
  marks: ConsumptionWatermark[];
  files: number;
}

function emptyBuffer(): AppendBuffer {
  return { samples: [], observations: [], marks: [], files: 0 };
}

export class ConsumptionScannerService implements ConsumptionScannerLike {
  private readonly store: ConsumptionStateStore;
  private readonly launchPass: ConsumptionPassLauncher;
  private readonly claudeRoot: string;
  private readonly codexRoot: string;
  private readonly grokRoot: string;
  private readonly now: () => number;
  private readonly watchEnabled: boolean;
  private readonly debounceMs: number;
  private readonly minPassIntervalMs: number;
  private readonly staleAfterMs: number;
  private readonly maxChunkBytes: number;
  private readonly appendEveryFiles: number;
  private readonly initialDelayMs: number;
  private readonly identities: () => ProviderIdentityRecord[];
  private readonly resolveSampleHorizonMs: () => number;
  private readonly record: DiagnosticRecorder;

  /**
   * Bounded live sample state. This is the collection BUG-032 named: it is
   * the compaction floor, the hydrate cost, and the `snapshot()` scan, and it
   * had no size class until it carried a retention horizon.
   */
  private samples: ConsumptionSampleWindow;
  private watermarks: ConsumptionWatermarks = {};
  private latestWindows = new Map<string, PlanWindow>();
  private observations = new WindowObservationAccumulator();
  private diagnostics = emptyDiagnostics();
  private discardedDegenerateWindows = 0;
  private emptySources: ConsumptionSourceId[] = [];
  /**
   * Sources whose root the latest finished pass could not list in full
   * (BUG-364). Their watermarks are kept, they are never called "not
   * installed", and while any folder went unread the settled view refuses,
   * because what was read is not the operator's whole usage.
   */
  private incompleteSources: ConsumptionIncompleteSource[] = [];
  /** The newest state repair completed; see `CONSUMPTION_STATE_REPAIRS`. */
  private repairVersion = CONSUMPTION_STATE_REPAIR_VERSION;

  private phase: ConsumptionScanState['phase'] = 'idle';
  private lastScanAt: string | null = null;
  private corpusBytes: number | null = null;
  private firstScanComplete = false;
  /** Hydrated successes cannot certify a later failed or cancelled pass. */
  private latestPassFinished = false;
  private revision = 0;
  private cancelled = false;
  private progressBySource = new Map<
    ConsumptionSourceId,
    Pick<ConsumptionFileProgress, 'filesSeen' | 'filesTotal' | 'bytesRead'>
  >();

  private started = false;
  private ready: Promise<void> | null = null;
  private passAbort: { aborted: boolean } | null = null;
  private passChannel: ConsumptionPassChannel | null = null;
  private passPromise: Promise<void> | null = null;
  private lastPassEndedMs = 0;
  private scheduled: NodeJS.Timeout | null = null;
  private dirtyWhilePassRunning = false;
  private watchers: fsNode.FSWatcher[] = [];
  private disposed = false;
  private listeners = new Set<(event: ConsumptionUpdatedEvent) => void>();

  constructor(private readonly options: ConsumptionScannerServiceOptions) {
    const horizon = options.sampleHorizonMs;
    this.resolveSampleHorizonMs =
      typeof horizon === 'function'
        ? horizon
        : () => horizon ?? CONSUMPTION_SAMPLE_HORIZON_MS;
    this.samples = new ConsumptionSampleWindow({
      horizonMs: this.resolveSampleHorizonMs(),
    });
    this.store = new ConsumptionStateStore(options.stateDir, {
      sampleHorizonMs: this.resolveSampleHorizonMs,
    });
    this.launchPass = options.launchPass ?? launchPassThread;
    this.claudeRoot = options.claudeRoot ?? defaultClaudeConsumptionRoot();
    this.codexRoot = options.codexRoot ?? defaultCodexConsumptionRoot();
    this.grokRoot = options.grokRoot ?? defaultGrokConsumptionRoot();
    this.now = options.now ?? Date.now;
    this.watchEnabled = options.watch ?? true;
    this.debounceMs = options.debounceMs ?? 10_000;
    this.minPassIntervalMs = options.minPassIntervalMs ?? 30_000;
    this.staleAfterMs = options.staleAfterMs ?? 300_000;
    this.maxChunkBytes = options.maxChunkBytes ?? 4 * 1024 * 1024;
    this.appendEveryFiles = options.appendEveryFiles ?? 25;
    this.initialDelayMs = options.initialDelayMs ?? 1_000;
    this.identities = options.identities ?? (() => []);
    this.record = options.record ?? (() => {});
  }

  /* ---------------------------------------------------------------- */
  /* ConsumptionScannerLike                                            */
  /* ---------------------------------------------------------------- */

  async snapshot(
    request?: LiveConsumptionSnapshotRequest
  ): Promise<LiveConsumptionSnapshot> {
    this.ensureStarted();
    await this.ready;
    this.kickIfStale();
    const samples = this.samples.since(request?.sinceMs);
    const observations = this.observations.list();
    return {
      version: LIVE_CONSUMPTION_SNAPSHOT_VERSION,
      generatedAtMs: this.now(),
      scanState: this.scanState(),
      samples,
      planWindows: [...this.latestWindows.values()].sort((left, right) =>
        left.observedAt < right.observedAt ? 1 : -1
      ),
      discardedDegenerateWindows: this.discardedDegenerateWindows,
      windowObservations: observations,
      windowRates: derivePlanWindowRates(observations),
      sessionIdentities: this.identityLinks(),
      diagnostics: { ...this.diagnostics },
      emptySources: [...this.emptySources],
      incompleteSources: this.incompleteSources.map(entry => ({ ...entry })),
    };
  }

  /**
   * A settled, samples-only view for main-process consumers that derive their
   * own projections (currently the public Operator profile). This deliberately
   * bypasses plan-window assembly: serializing the retained observation
   * history is useful to `/usage`, but unrelated to Operator stats and was the
   * source of a corpus-sized stack overflow in its former duplicate scanner.
   *
   * The shared incremental service remains the only reader of harness logs.
   * We wait for an initial or stale pass so a hosted replacement payload can
   * never erase newer activity with a partial snapshot, and report the prune
   * line so it can never erase OLDER activity either: before
   * `completeSinceMs` the view is missing what retention dropped.
   *
   * It refuses, by throwing, whenever what it holds is not the whole of the
   * operator's local usage: no finished scan yet, saved history that cannot
   * be read, or a usage folder the latest pass could not read (BUG-364). A
   * refusal is recorded as `consumption.view-refused` with its reason.
   */
  async settledSampleView(sinceMs: number): Promise<{
    samples: ConsumptionSample[];
    completeSinceMs: number;
  }> {
    if (!Number.isFinite(sinceMs) || sinceMs < 0) {
      throw new Error('Invalid consumption sample window');
    }
    this.ensureStarted();
    await this.ready;
    this.kickIfStale();
    await this.settle();
    if (!this.firstScanComplete || !this.latestPassFinished) {
      throw this.refusal('scan-unfinished', 'Local usage scan is incomplete');
    }
    // A scan run in memory beside unreadable history holds only what the
    // harnesses still keep; publishing it would replace the older activity.
    if (this.store.blocked) {
      throw this.refusal(
        'history-unreadable',
        'Saved usage history is unreadable'
      );
    }
    // A folder that exists and could not be read may hold any amount of
    // usage. A count without it is not the operator's count.
    const unread = this.incompleteSources;
    if (unread.length > 0) {
      throw this.refusal(
        'folders-unreadable',
        'Local usage folders could not be read completely',
        { sources: unread.map(entry => entry.source) }
      );
    }
    return {
      samples: this.samples.since(sinceMs),
      completeSinceMs: this.samples.prunedThroughMs,
    };
  }

  private refusal(
    reason: 'scan-unfinished' | 'history-unreadable' | 'folders-unreadable',
    message: string,
    fields: Record<string, unknown> = {}
  ): Error {
    this.record('consumption.view-refused', { reason, ...fields });
    return new Error(message);
  }

  rescan(): void {
    this.ensureStarted();
    if (this.passAbort) return; // a pass is running — it already sees the present
    this.schedulePass(0);
  }

  cancelScan(): void {
    if (this.passAbort) this.passAbort.aborted = true;
    this.passChannel?.cancel();
  }

  onUpdated(listener: (event: ConsumptionUpdatedEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Abort any pass, stop watching, settle writes. For shutdown and tests. */
  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.scheduled) clearTimeout(this.scheduled);
    this.scheduled = null;
    this.cancelScan();
    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
    await this.passPromise?.catch(() => undefined);
    await this.store.flush();
  }

  /** Test seam: resolves when the running or scheduled pass has finished. */
  async settle(): Promise<void> {
    await this.ready;
    for (;;) {
      const pending = this.passPromise;
      if (pending) {
        await pending.catch(() => undefined);
        continue;
      }
      if (this.scheduled) {
        await new Promise<void>(resolve => setTimeout(resolve, 10));
        continue;
      }
      return;
    }
  }

  /* ---------------------------------------------------------------- */
  /* startup                                                           */
  /* ---------------------------------------------------------------- */

  private ensureStarted(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.ready = (async () => {
      try {
        this.hydrate(await this.store.load());
      } catch (error) {
        // Nothing saved could be adopted; the first pass rebuilds from the
        // harness logs.
        this.record('consumption.state-load-failed', failureFields(error));
      }
      this.startWatching();
      this.schedulePass(this.initialDelayMs);
    })();
  }

  /** Adopts persisted state wholesale, replacing whatever memory holds. */
  private hydrate(loaded: LoadedConsumptionState): void {
    this.samples = loaded.samples;
    this.watermarks = loaded.watermarks;
    this.observations = new WindowObservationAccumulator(
      {},
      loaded.observations
    );
    this.diagnostics = loaded.meta.diagnostics;
    this.discardedDegenerateWindows = loaded.meta.discardedDegenerateWindows;
    this.firstScanComplete = loaded.meta.firstScanComplete;
    this.lastScanAt = loaded.meta.lastScanAt;
    this.corpusBytes = loaded.meta.corpusBytes;
    this.emptySources = loaded.meta.emptySources;
    this.repairVersion = loaded.meta.repairVersion;
    this.latestWindows.clear();
    for (const window of loaded.meta.planWindows) {
      this.latestWindows.set(planWindowKey(window), window);
    }
    if (loaded.expiredSamples > 0) {
      this.record('consumption.samples-expired', {
        count: loaded.expiredSamples,
        retentionMs: this.samples.retentionMs,
        logBytes: loaded.logBytes,
      });
    }
    if (this.samples.size > 0) this.revision += 1;
  }

  private startWatching(): void {
    if (!this.watchEnabled || this.disposed) return;
    for (const root of [this.claudeRoot, this.codexRoot, this.grokRoot]) {
      try {
        const watcher = fsNode.watch(root, { recursive: true }, () => {
          this.onCorpusChanged();
        });
        watcher.on('error', () => {
          // Watch loss is survivable: the stale-pull insurance path remains.
          watcher.close();
        });
        this.watchers.push(watcher);
      } catch {
        // Root absent (harness not installed) or watch unsupported. The
        // pull-side staleness check covers late installs.
      }
    }
  }

  private onCorpusChanged(): void {
    if (this.passAbort) {
      this.dirtyWhilePassRunning = true;
      return;
    }
    this.schedulePass(this.debounceMs);
  }

  private kickIfStale(): void {
    if (this.passAbort || this.scheduled || this.disposed) return;
    const last = this.lastScanAt ? Date.parse(this.lastScanAt) : 0;
    if (this.now() - last >= this.staleAfterMs) this.schedulePass(0);
  }

  private schedulePass(delayMs: number): void {
    if (this.disposed) return;
    const sinceLast = this.now() - this.lastPassEndedMs;
    const floor =
      this.lastPassEndedMs === 0
        ? 0
        : Math.max(0, this.minPassIntervalMs - sinceLast);
    const delay = Math.max(delayMs, floor);
    if (this.scheduled) {
      // Trailing debounce: the newest request wins.
      clearTimeout(this.scheduled);
    }
    this.scheduled = setTimeout(() => {
      this.scheduled = null;
      if (this.passAbort || this.disposed) return;
      this.passPromise = this.runPass()
        .catch(error => {
          this.record('consumption.pass-failed', failureFields(error));
        })
        .finally(() => {
          this.passPromise = null;
        });
    }, delay);
    this.scheduled.unref?.();
  }

  /* ---------------------------------------------------------------- */
  /* the pass                                                          */
  /* ---------------------------------------------------------------- */

  private async runPass(): Promise<void> {
    const abort = { aborted: false };
    this.passAbort = abort;
    this.latestPassFinished = false;
    if (this.store.blocked) {
      // The saved scan could not be read at launch (BUG-247). Read it again;
      // once it reads, it replaces the in-memory scan, and this pass re-reads
      // only what changed since its watermarks.
      try {
        const loaded = await this.store.load();
        if (!this.store.blocked) this.hydrate(loaded);
      } catch (error) {
        this.record('consumption.state-load-failed', failureFields(error));
      }
    }
    this.phase = this.firstScanComplete ? 'incremental' : 'first-scan';
    this.cancelled = false;
    this.progressBySource = new Map();
    this.dirtyWhilePassRunning = false;
    this.publish();

    const passDiagnostics = { value: emptyDiagnostics() };
    let corpusDuplicates = 0;
    let buffer = emptyBuffer();
    const streamedMarks: ConsumptionWatermarks = {};
    let contentDirty = false;
    let lastProgressPublish = 0;
    let lastContentBump = this.now();

    const flushBuffer = () => {
      if (
        buffer.samples.length === 0 &&
        buffer.observations.length === 0 &&
        buffer.marks.length === 0
      ) {
        return;
      }
      const batch = buffer;
      buffer = emptyBuffer();
      unawaited(
        this.store.append({
          samples: batch.samples,
          observations: batch.observations,
          marks: batch.marks,
        })
      );
    };

    // Each handler is one message's merge: bounded by what one read chunk
    // parsed, never by the corpus.
    const sink = {
      samples: (incoming: ConsumptionSample[]) => {
        for (const sample of incoming) {
          const existing = this.samples.get(sample.idempotencyKey);
          // Retention is enforced HERE, at the write, not at every read. A
          // sample outside the horizon is never admitted to state and is
          // therefore never appended to the log either, which is what keeps
          // the compaction floor bounded.
          const merged = this.samples.add(sample);
          if (!merged) continue;
          if (existing) corpusDuplicates += 1;
          buffer.samples.push(merged);
        }
        if (incoming.length > 0) contentDirty = true;
      },
      planWindows: (incoming: PlanWindow[]) => {
        for (const window of incoming) {
          if (window.windowMinutes <= 0) {
            this.discardedDegenerateWindows += 1;
            continue;
          }
          const key = planWindowKey(window);
          const existing = this.latestWindows.get(key);
          if (!existing || window.observedAt > existing.observedAt) {
            this.latestWindows.set(key, window);
            contentDirty = true;
          }
          const retained = this.observations.addWindow(window);
          if (retained) buffer.observations.push(retained);
        }
      },
      fileScanned: (mark: ConsumptionWatermark) => {
        streamedMarks[mark.path] = mark;
        buffer.marks.push(mark);
        buffer.files += 1;
        if (buffer.files >= this.appendEveryFiles) flushBuffer();
      },
    };

    const onFileScanned = (progress: ConsumptionFileProgress) => {
      this.progressBySource.set(progress.source, {
        filesSeen: progress.filesSeen,
        filesTotal: progress.filesTotal,
        bytesRead: progress.bytesRead,
      });
      const at = this.now();
      if (contentDirty && at - lastContentBump >= 5_000) {
        // Progressive first scan: newest files are scanned first, so the
        // meter's live windows appear long before the pass ends.
        this.revision += 1;
        lastContentBump = at;
        contentDirty = false;
        this.publish();
        lastProgressPublish = at;
      } else if (at - lastProgressPublish >= 500) {
        lastProgressPublish = at;
        this.publish();
      }
    };

    /** Merges one message; returns the stream's end when this is it. */
    const receive = (message: ConsumptionPassMessage): PassEnd | null => {
      switch (message.kind) {
        case 'samples':
          sink.samples(message.samples);
          return null;
        case 'windows':
          sink.planWindows(message.windows);
          return null;
        case 'file-scanned':
          sink.fileScanned(message.mark);
          return null;
        case 'progress':
          onFileScanned(message.progress);
          return null;
        case 'end':
          return message;
      }
    };

    // A repair owed by the saved state (BUG-249) re-reads its sources from
    // byte 0: their watermarks certify samples the old store dropped.
    const reread = sourcesOwedReread(this.repairVersion);

    let aborted = false;
    let finished = false;
    const emptySources: ConsumptionSourceId[] = [];
    const incompleteSources: ConsumptionIncompleteSource[] = [];
    const returnedMarks: ConsumptionWatermarks = {};
    try {
      const channel = this.launchPass({
        claudeRoot: this.claudeRoot,
        codexRoot: this.codexRoot,
        grokRoot: this.grokRoot,
        watermarks: this.watermarks,
        reread: [...reread],
        maxChunkBytes: this.maxChunkBytes,
      });
      this.passChannel = channel;
      // A cancel that landed while the saved scan was being read again.
      if (abort.aborted) channel.cancel();
      let end: PassEnd;
      try {
        end = await new Promise<PassEnd>((resolve, reject) => {
          let over = false;
          channel.onMessage(message => {
            if (over) return;
            try {
              const ended = receive(message);
              if (!ended) return;
              over = true;
              resolve(ended);
            } catch (error) {
              // A merge that throws fails this pass, never main.
              over = true;
              reject(error);
            }
          });
        });
      } finally {
        this.passChannel = null;
        channel.close();
      }
      for (const result of end.sources) {
        passDiagnostics.value = addDiagnostics(
          passDiagnostics.value,
          result.diagnostics
        );
        Object.assign(returnedMarks, result.watermarks);
        if (result.aborted) aborted = true;
        if (result.coverage.status === 'incomplete') {
          // Zero files from a root that could not be read says nothing about
          // whether the harness is installed.
          incompleteSources.push({
            source: result.source,
            unreadable: result.coverage.unreadable,
            truncated: result.coverage.truncated,
          });
        } else if (result.diagnostics.filesSeen === 0) {
          emptySources.push(result.source);
        }
      }
      if (end.failure) throw passError(end.failure);
      finished = true;
    } finally {
      flushBuffer();
      const passDiag = passDiagnostics.value;
      passDiag.duplicatesMerged += corpusDuplicates;
      this.diagnostics = addDiagnostics(this.diagnostics, passDiag);
      if (!finished) {
        // An adapter threw, or the pass's thread died. Every file whose mark
        // arrived was merged first and keeps it, so the next pass resumes
        // there instead of starting over; the pass says nothing else about
        // the corpus, and `schedulePass` records it.
        Object.assign(this.watermarks, streamedMarks, returnedMarks);
      } else if (aborted || abort.aborted) {
        // Keep marks for everything that finished; files never reached keep
        // their previous marks, which are already in `this.watermarks`.
        Object.assign(this.watermarks, returnedMarks);
        this.cancelled = true;
      } else {
        if (incompleteSources.length === 0) {
          // A pass that listed every root in full is the authoritative file
          // inventory: replacing the map lets deleted transcripts' marks
          // fall away.
          this.watermarks = returnedMarks;
        } else {
          // Files this pass could not list are not files that are gone.
          // Their marks stay, so they are not re-read from byte 0 once the
          // folder reads again.
          Object.assign(this.watermarks, returnedMarks);
        }
        this.noteCoverage(incompleteSources);
        this.emptySources = emptySources;
        this.lastScanAt = new Date(this.now()).toISOString();
        this.corpusBytes = Object.values(this.watermarks).reduce(
          (total, mark) => total + mark.size,
          0
        );
        this.firstScanComplete = true;
        this.cancelled = false;
        // Only a completed pass has re-read every owed file, so only it
        // retires the repair; an interrupted one leaves it owed.
        this.latestPassFinished = true;
        if (!incompleteSources.some(entry => reread.has(entry.source))) {
          this.repairVersion = CONSUMPTION_STATE_REPAIR_VERSION;
        }
      }
      this.phase = 'idle';
      this.progressBySource = new Map();
      this.passAbort = null;
      this.lastPassEndedMs = this.now();
      this.revision += 1;
      unawaited(this.store.writeMeta(this.meta()));
      // The horizon is re-resolved from its owner HERE, after the pass, so a
      // publication anchor recorded since boot narrows a window that started
      // at the ceiling. A narrowing that dropped samples has shrunk the
      // retained set under the log, which is exactly the state compaction
      // exists to reclaim — so it compacts regardless of the byte ratio.
      const narrowedBy = this.samples.setHorizonMs(
        this.resolveSampleHorizonMs()
      );
      if (!aborted && (narrowedBy > 0 || this.store.shouldCompact)) {
        unawaited(
          this.store.compact(
            this.samples.values(),
            this.watermarks,
            this.observations.list(),
            this.meta()
          )
        );
      }
      this.publish();
      if (this.dirtyWhilePassRunning && !this.disposed) {
        this.schedulePass(this.debounceMs);
      }
    }
  }

  /** Adopt a finished pass's coverage; record it only when it changed. */
  private noteCoverage(incomplete: ConsumptionIncompleteSource[]): void {
    const before = JSON.stringify(this.incompleteSources);
    this.incompleteSources = incomplete;
    if (JSON.stringify(incomplete) === before) return;
    if (incomplete.length === 0) {
      this.record('consumption.scan-complete-again', {});
      return;
    }
    this.record('consumption.scan-incomplete', {
      sources: incomplete.map(entry => ({ ...entry })),
    });
  }

  /* ---------------------------------------------------------------- */
  /* assembly                                                          */
  /* ---------------------------------------------------------------- */

  private scanState(): ConsumptionScanState {
    let progress: ConsumptionScanState['progress'] = null;
    if (this.phase !== 'idle') {
      let filesSeen = 0;
      let filesTotal = 0;
      let bytesRead = 0;
      for (const entry of this.progressBySource.values()) {
        filesSeen += entry.filesSeen;
        filesTotal += entry.filesTotal;
        bytesRead += entry.bytesRead;
      }
      progress = { filesSeen, filesTotal, bytesRead };
    }
    return {
      phase: this.phase,
      progress,
      lastScanAt: this.lastScanAt,
      corpusBytes: this.corpusBytes,
      firstScanComplete: this.firstScanComplete,
      revision: this.revision,
      cancelled: this.cancelled,
    };
  }

  private identityLinks(): LiveSessionIdentityLink[] {
    const out: LiveSessionIdentityLink[] = [];
    for (const record of this.identities()) {
      const source = consumptionSourceForHarness(record.harness);
      if (!source) continue;
      out.push({
        source,
        providerSessionId: record.harnessSessionId,
        durableSessionId: record.durableSessionId,
        cwd: record.cwd,
      });
    }
    return out;
  }

  private meta(): ConsumptionScanMetaV1 {
    return {
      ...emptyConsumptionMeta(),
      lastScanAt: this.lastScanAt,
      firstScanComplete: this.firstScanComplete,
      corpusBytes: this.corpusBytes,
      discardedDegenerateWindows: this.discardedDegenerateWindows,
      diagnostics: { ...this.diagnostics },
      planWindows: [...this.latestWindows.values()],
      emptySources: [...this.emptySources],
      prunedThroughMs: Number.isFinite(this.samples.prunedThroughMs)
        ? this.samples.prunedThroughMs
        : null,
      repairVersion: this.repairVersion,
    };
  }

  private publish(): void {
    const event: ConsumptionUpdatedEvent = {
      revision: this.revision,
      scanState: this.scanState(),
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        this.record('consumption.listener-failed', failureFields(error));
      }
    }
  }
}
