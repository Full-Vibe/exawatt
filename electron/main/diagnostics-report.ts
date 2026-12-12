import fs from 'fs';
import path from 'path';
import {
  anonymizeHomePath,
  redactDiagnosticValue,
  redactDiagnosticText,
} from './diagnostics-redaction';
import { pseudonymizeValue } from './diagnostics-pseudonyms';
import type {
  DiagnosticsLogTail,
  DiagnosticsReport,
} from '@exawatt/core/desktop-bridge';

/**
 * The anonymized diagnostics bundle (ENG-025 F5).
 *
 * What a bug report is missing is machine state, and asking a user to read a
 * terminal is not support. This assembles the same facts a maintainer would
 * otherwise ask for one at a time: which build, signed in or not, what the
 * updater did, what recently failed.
 *
 * The exclusions are the product decision, not an implementation detail.
 * Nothing here reads agent transcripts, prompts, Project names, file paths
 * inside a Project, or Session output. The logs it tails are redacted at
 * write time (`diagnostics-redaction.ts`), and every value is passed through
 * home-path anonymization again on the way out, because a bundle is the one
 * artifact that definitely leaves the machine.
 *
 * The renderer shows the exact object this returns before anything is sent.
 * If a field would embarrass a user to hand over, it does not belong here.
 */

export const DIAGNOSTICS_REPORT_VERSION = 1;

/** Per-log tail, small enough that the whole bundle fits the intake's 32KB
 *  `context` budget with room for the rest of the report. */
const TAIL_LINES = 40;
const MAX_LOG_BYTES = 24_000;
/** Hard ceiling on the serialized bundle. The intake cap is 32KB; stopping
 *  short leaves room for the surrounding feedback context. */
export const MAX_REPORT_BYTES = 28_000;

export interface DiagnosticsReportInput {
  build: {
    sha: string;
    branch: string;
    delivery: string;
  };
  appVersion: string;
  packaged: boolean;
  installPath: string;
  logDirectory: string;
  updateStatus: Record<string, unknown> | null;
  signedIn: boolean;
  liveSessions: number;
  locale: string;
  /**
   * This install's key for the ids Exawatt derives from a server
   * (`diagnostics-pseudonyms.ts`). Null when it could not be read or made, in
   * which case those ids are withheld outright rather than sent as they are.
   */
  pseudonymKey: Buffer | null;
  now?: () => Date;
  /** Injected for tests; defaults to the real filesystem. */
  readLog?: (filePath: string) => DiagnosticsLogRead;
  /**
   * SEAM (Robustness front, packets 4 and 5): whether writes to a log are
   * failing right now. Wire `diagnosticsLogHealth` from `diagnostics-log.ts`
   * here once both branches share a base (`app-ipc.ts`, where this input is
   * built). It answers null for a healthy log. Until it is wired, a report
   * says nothing about write health, which is what it said before.
   */
  logWriteHealth?: (filePath: string) => {
    failingSince: string | null;
    error: string | null;
    lost: number;
    unwritten: readonly string[];
  } | null;
}

/**
 * One read of a log's tail. A log that is there and cannot be read is its
 * own answer: reported as missing evidence, never as "nothing was logged".
 */
export type DiagnosticsLogRead =
  | { status: 'absent' }
  | { status: 'ok'; text: string }
  | { status: 'unreadable'; code: string };

const LOG_NAMES = [
  'updater.jsonl',
  'auth.jsonl',
  'summarizer.jsonl',
  // Main-thread stall records and shell-startup findings (incident `0006`).
  // Riding along here is the whole operator workflow for a beachball: file a
  // report, the trace is already attached.
  'main.jsonl',
  // Connected-source acts and phase transitions (BUG-154): a Connect that
  // failed and one that was cancelled leave different lines here.
  'connected-sources.jsonl',
];

function defaultReadLog(filePath: string): DiagnosticsLogRead {
  try {
    const { size } = fs.statSync(filePath);
    const start = Math.max(0, size - MAX_LOG_BYTES);
    const handle = fs.openSync(filePath, 'r');
    try {
      const buffer = Buffer.alloc(size - start);
      fs.readSync(handle, buffer, 0, buffer.length, start);
      return { status: 'ok', text: buffer.toString('utf8') };
    } finally {
      fs.closeSync(handle);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') return { status: 'absent' };
    return { status: 'unreadable', code: code ?? 'unknown' };
  }
}

/**
 * The complete records of one tail read. A tail read from a byte offset can
 * begin mid-line, so the first partial record is dropped rather than
 * reported as malformed.
 */
function completeRows(raw: string): { rows: string[]; cut: boolean } {
  const rows = raw.split('\n').filter(line => line.trim().length > 0);
  // Compare BYTES, not characters: the reader slices a byte range, so a log
  // with any multibyte content would otherwise look short and keep its
  // mangled first line.
  const startedMidFile = Buffer.byteLength(raw, 'utf8') >= MAX_LOG_BYTES;
  return startedMidFile
    ? { rows: rows.slice(1), cut: true }
    : { rows, cut: false };
}

/**
 * The newest records of one log, across its rotation (BUG-359). The writer
 * rotates `<name>` to `<name>.1` when it fills, so just after a rotation the
 * current file holds a line or two and the failure being reported sits in
 * the previous generation: when the current file cannot fill the tail, the
 * previous one is read behind it.
 *
 * A line that will not parse is kept as redacted text: unparseable evidence
 * still beats none.
 */
function tailLog(
  name: string,
  file: string,
  readLog: (filePath: string) => DiagnosticsLogRead,
  pseudonymKey: Buffer | null,
  health: ReturnType<NonNullable<DiagnosticsReportInput['logWriteHealth']>>
): DiagnosticsLogTail {
  const current = readLog(file);
  const newest =
    current.status === 'ok'
      ? completeRows(current.text)
      : { rows: [], cut: false };
  const previous: DiagnosticsLogRead =
    newest.rows.length < TAIL_LINES && !newest.cut
      ? readLog(`${file}.1`)
      : { status: 'absent' };
  const older =
    previous.status === 'ok'
      ? completeRows(previous.text)
      : { rows: [], cut: false };
  const unreadable =
    current.status === 'unreadable'
      ? current.code
      : previous.status === 'unreadable'
        ? previous.code
        : undefined;
  // Only known fields cross this boundary. A recorder may also carry its
  // absolute path. Buffered records use the same redaction, pseudonyms,
  // per-line and total limits as the two on-disk generations.
  const failure = health?.failingSince ? health : null;
  const buffered = failure?.unwritten ?? [];
  const complete = [...older.rows, ...newest.rows, ...buffered];
  const selected = complete.slice(-TAIL_LINES);
  // Redacting on read as well as on write is not belt-and-braces: a user
  // upgrading into F5.1 still has pre-existing `auth.jsonl` and
  // `summarizer.jsonl` lines that the old writer never sanitized, and those
  // are exactly the lines a first diagnostics report would pick up.
  const lines = selected.map((line, index) => {
    let redacted: unknown;
    try {
      redacted = redactDiagnosticValue(JSON.parse(line));
    } catch {
      redacted = { unparsed: redactDiagnosticText(line, 400) };
    }
    // Every line, old or new and from every log: the pseudonym is applied
    // where the id leaves the machine, not where it was written.
    const safe = pseudonymizeValue(redacted, pseudonymKey);
    const record =
      index >= selected.length - buffered.length
        ? { unwritten: true, record: safe }
        : safe;
    // Never cut a serialized field in the middle of a key or a secret.
    if (Buffer.byteLength(JSON.stringify(record)) > 4096) {
      return { omitted: 'oversized line' };
    }
    return record;
  });
  return {
    name,
    present: current.status !== 'absent' || previous.status !== 'absent',
    ...(failure
      ? {
          writeHealth: {
            failingSince: failure.failingSince,
            error: failure.error,
            lost: failure.lost,
            unwritten: buffered.length,
          },
        }
      : {}),
    ...(unreadable === undefined ? {} : { unreadable }),
    lines,
    ...(selected.length < complete.length || newest.cut || older.cut
      ? { truncated: true }
      : {}),
  };
}

export function buildDiagnosticsReport(
  input: DiagnosticsReportInput
): DiagnosticsReport {
  const now = input.now ?? (() => new Date());
  const readLog = input.readLog ?? defaultReadLog;

  const report: DiagnosticsReport = {
    reportVersion: DIAGNOSTICS_REPORT_VERSION,
    generatedAt: now().toISOString(),
    app: {
      version: input.appVersion,
      sha: input.build.sha,
      branch: input.build.branch,
      delivery: input.build.delivery,
      packaged: input.packaged,
      installPath: anonymizeHomePath(input.installPath),
    },
    system: {
      platform: process.platform,
      arch: process.arch,
      osRelease: process.getSystemVersion?.() ?? '',
      electron: process.versions.electron ?? '',
      node: process.versions.node ?? '',
      locale: input.locale,
    },
    // `ProductUpdateStatus.logPath` is an absolute path under the user's home,
    // so the status object needs the same treatment as everything else. It is
    // the one field here that is not a bare enum or number.
    update: input.updateStatus
      ? (pseudonymizeValue(
          redactDiagnosticValue(input.updateStatus),
          input.pseudonymKey
        ) as Record<string, unknown>)
      : null,
    session: {
      signedIn: input.signedIn,
      liveSessions: input.liveSessions,
    },
    logs: LOG_NAMES.map(name => {
      const file = path.join(input.logDirectory, name);
      return tailLog(
        name,
        file,
        readLog,
        input.pseudonymKey,
        input.logWriteHealth?.(file) ?? null
      );
    }),
  };

  return enforceByteCeiling(report);
}

/**
 * Drop log lines oldest-first until the bundle fits, and say so in `notes`.
 * A silently truncated report reads as "nothing else happened", which is the
 * failure mode this whole feature exists to remove.
 */
function enforceByteCeiling(report: DiagnosticsReport): DiagnosticsReport {
  const size = () => Buffer.byteLength(JSON.stringify(report), 'utf8');
  if (size() <= MAX_REPORT_BYTES) return report;

  // Include the explanation itself in the budget. Prefer to retain every
  // log's newest line, even if a single subsystem has been very noisy.
  let dropped = 0;
  while (size() > MAX_REPORT_BYTES) {
    const widest = report.logs.reduce((a, b) =>
      b.lines.length > a.lines.length ? b : a
    );
    if (!widest.lines.length) {
      // A pathological updater error can itself exceed the entire intake.
      report.update = null;
      report.notes = ['Omitted oversized update details and log lines.'];
      break;
    }
    widest.lines.shift();
    widest.truncated = true;
    dropped += 1;
    report.notes = [
      `Dropped ${dropped} older log line(s) to keep the report under ${MAX_REPORT_BYTES} bytes.`,
    ];
  }
  return report;
}
