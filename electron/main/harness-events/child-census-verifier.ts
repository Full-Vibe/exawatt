/**
 * A second source for the delegated-child census (ENG-023, BUG-358).
 *
 * A reported child is retired by the source's own word: its stop hook, the
 * census on the parent's next boundary, or process exit. When the child's
 * stop and the parent's stop are both lost (a hook post has two seconds),
 * nothing else ever says the child ended, and the parent's result stays
 * withheld behind a team that finished long ago.
 *
 * Claude Code keeps its own record of every subagent beside the parent's
 * transcript: `<projects>/<cwd>/<session>/subagents/agent-<id>.jsonl`, with
 * `agent-<id>.meta.json` next to it. This module reads that record and
 * answers one question about one child: did the harness itself write down
 * that it finished?
 *
 * The answer is `finished` only when every one of these holds, and `unknown`
 * with the reason otherwise. Silence is never part of it (BUG-258): a quiet
 * PTY is only the occasion to ask.
 *
 *   - the meta file says `finished: true`;
 *   - the transcript's last turn record is the assistant's, ended by
 *     `end_turn` or `stop_sequence`, with no tool call left open;
 *   - that record names this child and this parent conversation;
 *   - it was written after the ledger last saw the child start;
 *   - the meta file was written no earlier than that record, so the mark
 *     belongs to this ending and not to one before a resume.
 *
 * Unknown harness layouts leave the ledger unchanged.
 */
import * as fs from 'fs';
import * as path from 'path';

type ChildFinishUnknown =
  /** Not a source whose subagent records this module knows how to read. */
  | 'unsupported-source'
  /** The Session's own conversation id is not known yet. */
  | 'no-conversation'
  /** No record for this child at the place the harness keeps them. */
  | 'no-record'
  /** The harness has not marked the child finished. */
  | 'not-marked-finished'
  /** The transcript does not end on a completed assistant turn. */
  | 'turn-open'
  /** The record is another child's, or another conversation's. */
  | 'not-this-child'
  /** The ending predates the child the ledger holds, or its own mark. */
  | 'stale-record'
  /** The record is there and could not be read or parsed. */
  | 'unreadable'
  /** The read did not come back in time. */
  | 'timed-out';

type ChildFinish =
  | { status: 'finished' }
  | { status: 'unknown'; reason: ChildFinishUnknown };

interface ClaudeChildQuestion {
  /** Claude Code's `projects` directory. */
  projectsRoot: string;
  /** The parent Session's working directory, as launched and canonical. */
  cwds: readonly string[];
  /** The parent conversation's id. */
  harnessSessionId: string;
  /** The child's id: the hook's `agent_id`. */
  childId: string;
  /** When the ledger last saw this child start, in epoch ms. */
  startedAt: number;
}

/** Ids become file names. Anything else is not an id this harness writes. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_META_BYTES = 64 * 1024;
/** The last turn record is within this much of the end, or we cannot tell. */
const TRANSCRIPT_TAIL_BYTES = 512 * 1024;

const unknown = (reason: ChildFinishUnknown): ChildFinish => ({
  status: 'unknown',
  reason,
});

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT';
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** The last `bytes` of a file, cut to whole lines. */
async function tailLines(file: string, bytes: number): Promise<string[]> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const { size, mtimeMs } = await handle.stat();
    const offset = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - offset);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    const after = await handle.stat();
    if (
      bytesRead !== buffer.length ||
      size !== after.size ||
      mtimeMs !== after.mtimeMs
    )
      throw new Error('The transcript changed during verification');
    const lines = buffer.toString('utf8').split('\n');
    // The first line of a tail starts mid-record.
    if (offset > 0) lines.shift();
    return lines;
  } finally {
    await handle.close();
  }
}

async function finishedAt(
  directory: string,
  question: ClaudeChildQuestion
): Promise<ChildFinish> {
  const base = path.join(directory, `agent-${question.childId}`);
  let metaStat: fs.Stats;
  let meta: Record<string, unknown> | null;
  try {
    metaStat = await fs.promises.stat(`${base}.meta.json`);
    if (metaStat.size > MAX_META_BYTES) return unknown('unreadable');
    meta = object(
      JSON.parse(await fs.promises.readFile(`${base}.meta.json`, 'utf8'))
    );
  } catch (error) {
    return unknown(isMissing(error) ? 'no-record' : 'unreadable');
  }
  if (meta?.finished !== true) return unknown('not-marked-finished');

  let lines: string[];
  try {
    lines = await tailLines(`${base}.jsonl`, TRANSCRIPT_TAIL_BYTES);
  } catch (error) {
    return unknown(isMissing(error) ? 'no-record' : 'unreadable');
  }
  // The last turn record. What the harness appends after it (attachments,
  // its own bookkeeping) is not a turn; a line that does not parse could be
  // one, so it ends the search without an answer.
  let last: Record<string, unknown> | null = null;
  for (let index = lines.length - 1; index >= 0 && !last; index -= 1) {
    if (!lines[index].trim()) continue;
    let record: Record<string, unknown> | null;
    try {
      record = object(JSON.parse(lines[index]));
    } catch {
      return unknown('unreadable');
    }
    if (!record || typeof record.type !== 'string')
      return unknown('unreadable');
    if (record.type === 'user' || record.type === 'assistant') last = record;
  }
  if (!last) return unknown('turn-open');
  if (
    last.agentId !== question.childId ||
    last.sessionId !== question.harnessSessionId
  )
    return unknown('not-this-child');
  const message = object(last.message);
  const content = message?.content;
  if (
    last.type !== 'assistant' ||
    (message?.stop_reason !== 'end_turn' &&
      message?.stop_reason !== 'stop_sequence') ||
    !Array.isArray(content) ||
    !content.length ||
    content.some(block => {
      const type = object(block)?.type;
      return typeof type !== 'string' || type.endsWith('tool_use');
    })
  )
    return unknown('turn-open');
  const endedAt =
    typeof last.timestamp === 'string' ? Date.parse(last.timestamp) : NaN;
  if (!Number.isFinite(endedAt)) return unknown('unreadable');
  if (
    !Number.isFinite(question.startedAt) ||
    endedAt <= question.startedAt ||
    metaStat.mtimeMs < endedAt
  )
    return unknown('stale-record');
  return { status: 'finished' };
}

/** Did Claude Code itself record that this child finished? */
async function claudeChildFinished(
  question: ClaudeChildQuestion
): Promise<ChildFinish> {
  if (
    !SAFE_ID.test(question.childId) ||
    !SAFE_ID.test(question.harnessSessionId)
  )
    return unknown('no-record');
  let answer = unknown('no-record');
  for (const cwd of new Set(question.cwds)) {
    answer = await finishedAt(
      path.join(
        question.projectsRoot,
        // Claude Code's own encoding of a working directory.
        cwd.replace(/[^a-zA-Z0-9_-]/g, '-'),
        question.harnessSessionId,
        'subagents'
      ),
      question
    );
    // Anything but "nothing here" is this child's record speaking.
    if (answer.status === 'finished' || answer.reason !== 'no-record') break;
  }
  return answer;
}

/** What the verifier needs to know about the parent Session. */
interface VerifiableSession {
  harness: string;
  cwd: string;
  harnessSessionId: string | null;
}

export type ChildFinishVerifier = (
  sessionId: string,
  child: { id: string; startedAt: number }
) => Promise<ChildFinish>;

/** How long one child's record may take to read before the answer is
 *  `timed-out`. A home directory on a dead mount never answers. */
const VERIFY_DEADLINE_MS = 5_000;

/**
 * The verifier main wires: it finds the parent Session, resolves where its
 * harness keeps subagent records, and bounds the read.
 */
export function createChildFinishVerifier(deps: {
  session: (sessionId: string) => VerifiableSession | null;
  claudeProjectsRoot: () => Promise<string>;
  deadlineMs?: number;
}): ChildFinishVerifier {
  const deadlineMs = deps.deadlineMs ?? VERIFY_DEADLINE_MS;
  return (sessionId, child) => {
    const session = deps.session(sessionId);
    if (session?.harness !== 'claude')
      return Promise.resolve(unknown('unsupported-source'));
    const harnessSessionId = session.harnessSessionId;
    if (!harnessSessionId) return Promise.resolve(unknown('no-conversation'));
    const read = (async (): Promise<ChildFinish> => {
      const canonical = await fs.promises
        .realpath(session.cwd)
        .catch(() => session.cwd);
      return claudeChildFinished({
        projectsRoot: await deps.claudeProjectsRoot(),
        cwds: [session.cwd, canonical],
        harnessSessionId,
        childId: child.id,
        startedAt: child.startedAt,
      });
    })().catch(() => unknown('unreadable'));
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(unknown('timed-out')), deadlineMs);
      void read.then(answer => {
        clearTimeout(timer);
        resolve(answer);
      });
    });
  };
}
