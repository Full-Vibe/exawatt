/**
 * One consumption pass as a stream of bounded messages (ENG-008).
 *
 * A first pass over a heavy operator's history reads ~10 GB and spends tens
 * of seconds of CPU in JSON parsing. That work must never share a thread with
 * the app's IPC, so the pass is expressed here as a function from a request
 * to an ordered message stream, which a caller runs on a thread of its own
 * and consumes elsewhere. The caller merges what arrives; the pass keeps no
 * state between runs.
 *
 * Every message is bounded by one read chunk's parse (`maxChunkBytes` of
 * input), one file's watermark, or one progress tick, so the consumer's work
 * per message never grows with corpus bytes. Order is the contract the
 * persisting consumer relies on: a file's samples always precede its
 * watermark (`ConsumptionScanSink.fileScanned`), and the stream ends with
 * exactly one `end`, posted only once every source has stopped.
 */
import {
  ClaudeConsumptionAdapter,
  CodexConsumptionAdapter,
  GrokConsumptionAdapter,
} from './adapters';
import type {
  ConsumptionCoverage,
  ConsumptionFileProgress,
  ConsumptionFileSystem,
  ConsumptionScanAbort,
  ConsumptionScanOptions,
  ConsumptionWatermark,
  ConsumptionWatermarks,
} from './ports';
import type {
  ConsumptionDiagnostics,
  ConsumptionSample,
  ConsumptionSourceId,
  PlanWindow,
} from './types';

export interface ConsumptionPassRequest {
  claudeRoot: string;
  codexRoot: string;
  grokRoot: string;
  watermarks: ConsumptionWatermarks;
  /** Sources read again from byte 0, ignoring their watermarks (BUG-249). */
  reread: ConsumptionSourceId[];
  /** Input bound of one read, and so of one `samples` message. */
  maxChunkBytes: number;
}

/** One source's share of a finished pass. */
export interface ConsumptionPassSourceResult {
  source: ConsumptionSourceId;
  diagnostics: ConsumptionDiagnostics;
  /** The file inventory this pass saw, with each file's watermark. */
  watermarks: ConsumptionWatermarks;
  aborted: boolean;
  /** How much of the source's root was read; see `ConsumptionCoverage`. */
  coverage: ConsumptionCoverage;
}

/**
 * Why a pass did not finish, as fields safe to record: never the thrown
 * message, which can hold a path.
 */
export interface ConsumptionPassFailure {
  name: string;
  code?: string;
}

export type ConsumptionPassMessage =
  | { kind: 'samples'; samples: ConsumptionSample[] }
  | { kind: 'windows'; windows: PlanWindow[] }
  | { kind: 'file-scanned'; mark: ConsumptionWatermark }
  | { kind: 'progress'; progress: ConsumptionFileProgress }
  | {
      kind: 'end';
      /** Every source that finished, whether or not another one threw. */
      sources: ConsumptionPassSourceResult[];
      /** Set when a source threw, or the pass's thread died. */
      failure: ConsumptionPassFailure | null;
    };

/** A thrown value as the failure that ends a pass. */
export function consumptionPassFailure(error: unknown): ConsumptionPassFailure {
  const code = (error as { code?: unknown } | null)?.code;
  return {
    name: error instanceof Error ? error.name : 'unknown',
    ...(typeof code === 'string' ? { code } : {}),
  };
}

/**
 * Run one pass, posting every result as it is parsed and ending with one
 * `end`. A source that throws does not cut its siblings short: the stream is
 * theirs too, so it ends only when all of them have. Never throws itself.
 */
export async function runConsumptionPass(
  fileSystem: ConsumptionFileSystem,
  request: ConsumptionPassRequest,
  post: (message: ConsumptionPassMessage) => void,
  signal: ConsumptionScanAbort = { aborted: false }
): Promise<void> {
  const adapters = [
    new ClaudeConsumptionAdapter(request.claudeRoot),
    new CodexConsumptionAdapter(request.codexRoot),
    new GrokConsumptionAdapter(request.grokRoot),
  ];
  const reread = new Set(request.reread);
  const options = (source: ConsumptionSourceId): ConsumptionScanOptions => ({
    watermarks: reread.has(source) ? {} : request.watermarks,
    signal,
    maxChunkBytes: request.maxChunkBytes,
    onFileScanned: progress => post({ kind: 'progress', progress }),
    sink: {
      samples: samples => post({ kind: 'samples', samples }),
      planWindows: windows => post({ kind: 'windows', windows }),
      fileScanned: (_file, mark) => post({ kind: 'file-scanned', mark }),
    },
  });
  const settled = await Promise.allSettled(
    adapters.map(adapter => adapter.scan(fileSystem, options(adapter.source)))
  );
  const sources: ConsumptionPassSourceResult[] = [];
  let failure: ConsumptionPassFailure | null = null;
  for (const [index, outcome] of settled.entries()) {
    if (outcome.status === 'rejected') {
      failure ??= consumptionPassFailure(outcome.reason);
      continue;
    }
    const { diagnostics, watermarks, aborted, coverage } = outcome.value;
    sources.push({
      source: adapters[index].source,
      diagnostics,
      watermarks,
      aborted,
      coverage,
    });
  }
  post({ kind: 'end', sources, failure });
}
