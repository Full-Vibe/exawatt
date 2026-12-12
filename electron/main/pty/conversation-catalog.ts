import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import type { PtyHarness } from './session-manager';
import { recordStoreDiagnostic, storeErrorCode } from '../atomic-json-file';
import { listProjectWorktrees } from './project-resolve';
import {
  recordHostedCallHttpFailure,
  recordHostedCallTransportFailure,
} from '../analytics-bridge';
import {
  AGENT_HARNESSES,
  GROK_SESSION_FILES,
  decodeGrokCwdDirname,
  encodeGrokCwdDirname,
  isAgentHarness,
} from '@exawatt/core';
import {
  COMMUNITY_DISTRIBUTION,
  summarizeConversations,
  isCompatibleServiceProblemError,
  isCompatibleServiceProtocolError,
  type DistributionContractV2,
  type DistributionEndpointRefV1,
} from '@exawatt/core/distribution';
import { agentSourceDeclaration } from './generated-agent-source-declarations';
import {
  parseQwenTranscriptHead,
  qwenProjectDirname,
  qwenRuntimeRoot,
  type QwenTranscriptHead,
} from './qwen-source';
import {
  antigravitySummariesFile,
  readAntigravityConversationSummaries,
} from './antigravity-source';
import { defaultShell, runLoginShell, shellQuote } from './login-shell';
import {
  claudeProjectsRoot,
  codexHome,
  codexStateDatabase,
  grokSessionsRoot,
  harnessEnvironment,
} from './harness-homes';
import { readSqliteSnapshot } from './sqlite-snapshot';
import type {
  ClosedSessionEntry,
  RecentConversation,
} from '@exawatt/core/desktop-bridge';

export type ConversationHarness = Exclude<PtyHarness, 'shell'>;

export interface ConversationDraft extends Omit<
  RecentConversation,
  'agentName'
> {
  fingerprint: string;
  /** The title stands in for one: nothing the operator said or named it.
   *  Defaults to a fallback title with no summary input. */
  standInTitle?: boolean;
  summaryInput: string[];
  /** Exact provider identity when this adapter has one. Project Session rows
   * can be temporarily identity-less even when a matching harness file exists. */
  providerIdentity: string | null;
  /** Conservative secondary reconciliation key within one Project+harness. */
  correlationKey: string | null;
}

// A partial list can be useful for browsing. It cannot prove that a
// transcript uniquely identifies a Session.
type HistoryPurpose = 'display' | 'identity';

export interface ConversationCatalogAdapter {
  /** Sources served by this adapter. This is the registration seam for future
   * harnesses; Project Session history deliberately serves every launchable
   * Agent harness. */
  readonly harnesses: readonly ConversationHarness[];
  list(cwd: string, purpose?: HistoryPurpose): Promise<ConversationDraft[]>;
}

interface CachedSummary {
  fingerprint: string;
  title: string;
  description: string | null;
  storedAt: number;
}

const MAX_LEGACY_METADATA_FILES = 1_000;
const MAX_PROJECT_RESULTS = 100;
const MAX_CACHED_SUMMARIES = 500;
const LIST_CACHE_TTL_MS = 10_000;
const MAX_METADATA_BYTES = 64 * 1024;
const MAX_PREFIX_BYTES = 2 * 1024 * 1024;
const MAX_SUFFIX_BYTES = 1024 * 1024;
const MAX_SUMMARY_CONVERSATIONS = 8;
const MAX_SUMMARY_TURNS = 8;
const MAX_SUMMARY_TURN_CHARS = 700;
const MAX_TITLE_CHARS = 72;
const MAX_DESCRIPTION_CHARS = 220;
const MAX_GENERATED_TITLE_WORDS = 6;
const MAX_GENERATED_DESCRIPTION_WORDS = 18;

async function canonicalDirectory(directory: string): Promise<string> {
  try {
    return await fs.promises.realpath(directory);
  } catch {
    return path.resolve(directory);
  }
}

function directoryIsWithin(directory: string, root: string): boolean {
  if (directory === root) return true;
  const relative = path.relative(root, directory);
  return !!relative && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * One Project membership calculation per catalog load. Provider records can
 * live under the primary checkout, a nested package, or any live worktree.
 * Resolving that set up front avoids spawning git once per candidate.
 */
class ProjectDirectoryScope {
  private constructor(readonly roots: readonly string[]) {}

  static async create(
    projectDirectory: string,
    worktrees: (projectDir: string) => Promise<string[]> = listProjectWorktrees
  ): Promise<ProjectDirectoryScope> {
    const directories = [
      projectDirectory,
      ...(await worktrees(projectDirectory)),
    ];
    const canonical = await Promise.all(directories.map(canonicalDirectory));
    return new ProjectDirectoryScope([...new Set(canonical)]);
  }

  async launchDirectory(directory: string): Promise<string | null> {
    const candidate = await canonicalDirectory(directory);
    if (!this.roots.some(root => directoryIsWithin(candidate, root)))
      return null;
    try {
      const stat = await fs.promises.stat(candidate);
      return stat.isDirectory() ? candidate : null;
    } catch {
      return null;
    }
  }
}

class HistoryReadError extends Error {
  constructor(readonly code: string) {
    super('Could not read local conversation history.');
  }
}

/** Keep readable siblings. Only missing paths (including rotating files)
 *  are an ordinary empty history. Report once per adapter and request. */
class HistoryScan {
  private failure: HistoryReadError | undefined;

  constructor(private readonly purpose: HistoryPurpose = 'display') {}

  failed(error: unknown): void {
    if (error instanceof SyntaxError) return;
    const code = storeErrorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    this.failure ??= new HistoryReadError(code);
  }

  async readText(file: string): Promise<string | null> {
    try {
      return await fs.promises.readFile(file, 'utf8');
    } catch (error) {
      this.failed(error);
      return null;
    }
  }

  async entries(directory: string): Promise<fs.Dirent[]> {
    try {
      return await fs.promises.readdir(directory, { withFileTypes: true });
    } catch (error) {
      this.failed(error);
      return [];
    }
  }

  async files(
    paths: string[]
  ): Promise<Array<{ file: string; stat: fs.Stats }>> {
    const settled = await Promise.allSettled(
      paths.map(async file => ({ file, stat: await fs.promises.stat(file) }))
    );
    return settled.flatMap(result => {
      if (result.status === 'fulfilled') return [result.value];
      this.failed(result.reason);
      return [];
    });
  }

  complete<T>(rows: T[], onFailure?: (error: Error) => void): T[] {
    if (this.failure) {
      if (onFailure) onFailure(this.failure);
      else if (!rows.length || this.purpose === 'identity') throw this.failure;
      else
        recordStoreDiagnostic('conversation-catalog.partial', {
          code: this.failure.code,
        });
    }
    return rows;
  }
}

async function jsonlFiles(
  directory: string,
  scan: HistoryScan
): Promise<string[]> {
  const entries = await scan.entries(directory);
  const nested = await Promise.all(
    entries.map(entry => {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) return jsonlFiles(entryPath, scan);
      return Promise.resolve(entry.name.endsWith('.jsonl') ? [entryPath] : []);
    })
  );
  return nested.flat();
}

async function recentFiles(
  directory: string,
  scan: HistoryScan
): Promise<
  Array<{
    file: string;
    stat: fs.Stats;
  }>
> {
  const files = await jsonlFiles(directory, scan);
  return (await scan.files(files))
    .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
    .slice(0, MAX_LEGACY_METADATA_FILES);
}

async function readFirstLine(file: string, size: number): Promise<string> {
  const prefix = await readRange(file, 0, Math.min(size, MAX_METADATA_BYTES));
  return prefix.split('\n', 1)[0] ?? '';
}

async function readRange(
  file: string,
  start: number,
  length: number
): Promise<string> {
  const handle = await fs.promises.open(file, 'r');
  const buffer = Buffer.allocUnsafe(length);
  try {
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

async function readBoundedLines(file: string, size: number): Promise<string[]> {
  const prefixLength = Math.min(size, MAX_PREFIX_BYTES);
  const prefix = await readRange(file, 0, prefixLength);
  if (size <= prefixLength) return prefix.split('\n').filter(Boolean);
  const suffixStart = Math.max(prefixLength, size - MAX_SUFFIX_BYTES);
  const suffix = await readRange(file, suffixStart, size - suffixStart);
  const suffixLines = suffix.split('\n');
  // The suffix normally begins in the middle of a JSONL record.
  suffixLines.shift();
  return [...prefix.split('\n'), ...suffixLines].filter(Boolean);
}

function recordText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map(item => {
      if (!item || typeof item !== 'object') return '';
      const candidate = item as { text?: unknown; type?: unknown };
      return typeof candidate.text === 'string' ? candidate.text : '';
    })
    .join(' ');
}

const ENVELOPE_PREFIXES = [
  '# AGENTS.md instructions',
  '<environment_context>',
  '<permissions instructions>',
  '<skills_instructions>',
  '<skill_listing>',
  '<apps_instructions>',
  '<plugins_instructions>',
  '<user_shell_command>',
  '<system-reminder>',
];

export function meaningfulOperatorText(value: string): string | null {
  let text = value.replace(/\s+/g, ' ').trim();
  if (!text || ENVELOPE_PREFIXES.some(prefix => text.startsWith(prefix))) {
    return null;
  }
  text = text
    .replace(/<image\b[^>]*>\s*<\/image>/gi, '[Image]')
    .replace(/<image\b[^>]*\/>/gi, '[Image]')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text || text === '[Request interrupted by user]') return null;
  return text;
}

function truncate(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  const prefix = clean.slice(0, maxChars - 1);
  const word = prefix.lastIndexOf(' ');
  return `${prefix.slice(0, word > maxChars / 2 ? word : prefix.length)}…`;
}

function fallbackTitle(turns: string[], harness: ConversationHarness): string {
  const first = turns[0]?.replace(/^\[Image\]\s*/i, '').trim();
  if (first) return truncate(first, MAX_TITLE_CHARS);
  return `${agentSourceDeclaration(harness).label} conversation`;
}

function summaryTurns(turns: string[]): string[] {
  if (turns.length <= MAX_SUMMARY_TURNS) {
    return turns.map(turn => truncate(turn, MAX_SUMMARY_TURN_CHARS));
  }
  return [...turns.slice(0, 3), ...turns.slice(-5)].map(turn =>
    truncate(turn, MAX_SUMMARY_TURN_CHARS)
  );
}

/** Defense-in-depth before any excerpt crosses the hosted-summary boundary.
 * The visible Settings control remains the privacy authority; this prevents
 * common credentials from being disclosed even when the feature is enabled. */
export function redactHostedSummaryText(value: string): string {
  return value
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gi,
      '[REDACTED PRIVATE KEY]'
    )
    .replace(
      /\b(?:sk|sk-ant|xox[baprs])-[_A-Za-z0-9-]{12,}\b/g,
      '[REDACTED TOKEN]'
    )
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{20,})\b/g,
      '[REDACTED TOKEN]'
    )
    .replace(/\bAKIA[A-Z0-9]{16}\b/g, '[REDACTED AWS KEY]')
    .replace(
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
      '[REDACTED JWT]'
    )
    .replace(
      /\b(?:authorization|password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token)\s*[:=]\s*(?:Bearer\s+)?(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      match => {
        const separator = match.match(/\s*[:=]\s*/)?.[0] ?? '=';
        return `${match.slice(0, match.indexOf(separator))}${separator}[REDACTED]`;
      }
    );
}

export function conversationCorrelationKey(
  harness: ConversationHarness,
  firstOperatorTurn: string | null | undefined
): string | null {
  if (!firstOperatorTurn) return null;
  const normalized = firstOperatorTurn
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return normalized ? `${harness}:${normalized}` : null;
}

const FIRST_PERSON_NARRATION =
  /\b(?:i(?:'m| am|'ve| have|'ll| will| found)|we(?:'re| are|'ve| have|'ll| will| found))\b/i;
const LEADING_FIRST_PERSON_NARRATION =
  /^(?:i(?:'m| am|'ve| have|'ll| will| found)|we(?:'re| are|'ve| have|'ll| will| found))\b/i;
const MODEL_PREAMBLE =
  /^(?:based on (?:my|the) (?:analysis|exploration|review|context)|here(?:'s| is)|this (?:conversation|task|request))\b/i;

function looksLikeModelNarration(value: string): boolean {
  const clean = value.replace(/\s+/g, ' ').trim();
  return (
    LEADING_FIRST_PERSON_NARRATION.test(clean) || MODEL_PREAMBLE.test(clean)
  );
}

function usableNativeTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/\s+/g, ' ').trim();
  if (
    !clean ||
    clean.length > MAX_TITLE_CHARS ||
    looksLikeModelNarration(clean)
  ) {
    return null;
  }
  return clean;
}

function usableGeneratedText(
  value: unknown,
  maxChars: number,
  maxWords: number
): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/\s+/g, ' ').trim();
  if (
    !clean ||
    clean.length > maxChars ||
    clean.split(/\s+/).length > maxWords ||
    FIRST_PERSON_NARRATION.test(clean) ||
    MODEL_PREAMBLE.test(clean)
  ) {
    return null;
  }
  return clean;
}

function usableGeneratedTitle(value: unknown): string | null {
  return usableGeneratedText(value, MAX_TITLE_CHARS, MAX_GENERATED_TITLE_WORDS);
}

function usableGeneratedDescription(value: unknown): string | null {
  return usableGeneratedText(
    value,
    MAX_DESCRIPTION_CHARS,
    MAX_GENERATED_DESCRIPTION_WORDS
  );
}

/** Provider indexes can expose a model preview as though it were a title or
 * operator turn. Normalize those records before cache/enrichment so rejected
 * narration never remains visible as the fallback presentation. */
function normalizeDraftPresentation(
  candidate: ConversationDraft
): ConversationDraft {
  const summaryInput = candidate.summaryInput.filter(
    turn => !looksLikeModelNarration(turn)
  );
  const description =
    candidate.description && !looksLikeModelNarration(candidate.description)
      ? candidate.description
      : summaryInput[summaryInput.length - 1]
        ? truncate(summaryInput[summaryInput.length - 1], MAX_DESCRIPTION_CHARS)
        : null;
  if (
    candidate.title.trim() &&
    candidate.title !== candidate.id &&
    !looksLikeModelNarration(candidate.title)
  ) {
    return { ...candidate, description, summaryInput };
  }
  const titleSource = description
    ? [description]
    : summaryInput.length > 0
      ? summaryInput
      : [];
  return {
    ...candidate,
    title: fallbackTitle(titleSource, candidate.harness),
    description,
    titleSource: 'fallback',
    needsSummary: summaryInput.length > 0,
    summaryInput,
  };
}

export class CodexConversationAdapter implements ConversationCatalogAdapter {
  readonly harnesses = ['codex'] as const;

  /** A `sessionsRoot` reads only that root (and `stateDatabase`, when
   *  given); without one, Codex's own home is resolved at every list. */
  constructor(
    private readonly sessionsRoot?: string,
    private readonly stateDatabase?: string | null,
    private readonly projectDirectories: (
      projectDir: string
    ) => Promise<string[]> = listProjectWorktrees,
    private readonly environment: () => Promise<NodeJS.ProcessEnv> = harnessEnvironment
  ) {}

  async list(
    cwd: string,
    purpose: HistoryPurpose = 'display'
  ): Promise<ConversationDraft[]> {
    const [scope, store] = await Promise.all([
      ProjectDirectoryScope.create(cwd, this.projectDirectories),
      this.store(),
    ]);
    const indexed = await this.readIndexed(scope, store.stateDatabase);
    if (indexed) return indexed;
    return this.readLegacyTranscripts(scope, store.sessionsRoot, purpose);
  }

  /** Where Codex keeps this operator's conversations, as his login shell
   *  sets `CODEX_HOME` (BUG-297). The eval sandbox names its own root. */
  private async store(): Promise<{
    sessionsRoot: string;
    stateDatabase: string | null;
  }> {
    if (this.sessionsRoot !== undefined) {
      return {
        sessionsRoot: this.sessionsRoot,
        stateDatabase: this.stateDatabase ?? null,
      };
    }
    const env = await this.environment();
    const sandbox = env.EXAWATT_CODEX_SESSIONS_ROOT;
    return {
      sessionsRoot: sandbox ?? path.join(codexHome(env), 'sessions'),
      stateDatabase:
        env.EXAWATT_CODEX_STATE_DB ??
        (sandbox ? null : codexStateDatabase(env)),
    };
  }

  /** Codex already maintains an indexed thread catalog. Querying that source
   * by Project is both faster and more accurate than rediscovering metadata by
   * walking every rollout file. */
  private async readIndexed(
    scope: ProjectDirectoryScope,
    stateDatabase: string | null
  ): Promise<ConversationDraft[] | null> {
    if (!stateDatabase) return null;
    try {
      // A private copy: opening Codex's WAL database in place writes its
      // `-shm` and `-wal` (BUG-287).
      const records = await readSqliteSnapshot(stateDatabase, database => {
        const predicates = scope.roots.map(
          () => `(cwd = ? OR cwd LIKE ? ESCAPE '\\')`
        );
        const parameters = scope.roots.flatMap(root => [
          root,
          `${escapeSqlLike(`${root}${path.sep}`)}%`,
        ]);
        const statement = database.prepare(`
        SELECT id, cwd, rollout_path, title, first_user_message, preview,
               created_at_ms, updated_at_ms, recency_at_ms
          FROM threads
         WHERE archived = 0 AND (${predicates.join(' OR ')})
           ${codexOperatorThreadPredicate(database)}
         ORDER BY recency_at_ms DESC
         LIMIT ?
      `);
        return statement.all(...parameters, MAX_PROJECT_RESULTS) as Array<
          Record<string, unknown>
        >;
      });
      const rows: ConversationDraft[] = [];
      for (const record of records) {
        if (typeof record.id !== 'string' || typeof record.cwd !== 'string') {
          continue;
        }
        const launchDirectory = await scope.launchDirectory(record.cwd);
        if (!launchDirectory) continue;
        const first = meaningfulOperatorText(
          typeof record.first_user_message === 'string'
            ? record.first_user_message
            : ''
        );
        const preview = meaningfulOperatorText(
          typeof record.preview === 'string' ? record.preview : ''
        );
        const turns = [
          first,
          preview && preview !== first ? preview : null,
        ].filter((turn): turn is string => !!turn);
        const nativeTitle = usableNativeTitle(record.title);
        const startedAt = finiteTimestamp(record.created_at_ms, Date.now());
        const updatedAt = finiteTimestamp(
          record.recency_at_ms,
          finiteTimestamp(record.updated_at_ms, startedAt)
        );
        rows.push({
          id: record.id,
          harness: 'codex',
          cwd: launchDirectory,
          startedAt,
          updatedAt,
          title: nativeTitle ?? fallbackTitle(turns, 'codex'),
          description: turns[turns.length - 1]
            ? truncate(turns[turns.length - 1], MAX_DESCRIPTION_CHARS)
            : null,
          titleSource: nativeTitle ? 'native' : 'fallback',
          needsSummary: !nativeTitle && turns.length > 0,
          providerSessionId: record.id,
          continuation: { kind: 'provider' },
          fingerprint: `index:${updatedAt}:${String(record.title ?? '').length}:${turns.join('').length}`,
          summaryInput: summaryTurns(turns),
          providerIdentity: record.id,
          correlationKey: conversationCorrelationKey('codex', turns[0]),
        });
      }
      return rows;
    } catch {
      return null;
    }
  }

  /** Compatibility path for older Codex installations without state_5.sqlite.
   * Only the first metadata record is read globally; transcript excerpts are
   * opened after Project membership is established. */
  private async readLegacyTranscripts(
    scope: ProjectDirectoryScope,
    sessionsRoot: string,
    purpose: HistoryPurpose
  ): Promise<ConversationDraft[]> {
    const scan = new HistoryScan(purpose);
    const files = await recentFiles(sessionsRoot, scan);
    const rows: ConversationDraft[] = [];

    for (const { file, stat } of files) {
      if (rows.length >= MAX_PROJECT_RESULTS) break;
      try {
        const first = JSON.parse(await readFirstLine(file, stat.size));
        const meta = first?.type === 'session_meta' ? first.payload : null;
        const id = meta?.session_id ?? meta?.id;
        if (
          !id ||
          typeof meta?.cwd !== 'string' ||
          isCodexSubagentSource(meta.source)
        )
          continue;
        const launchDirectory = await scope.launchDirectory(meta.cwd);
        if (!launchDirectory) continue;
        const lines = await readBoundedLines(file, stat.size);

        const turns: string[] = [];
        for (const line of lines.slice(1)) {
          try {
            const record = JSON.parse(line);
            const payload = record?.payload;
            if (record?.type !== 'response_item' || payload?.role !== 'user') {
              continue;
            }
            const text = meaningfulOperatorText(recordText(payload.content));
            if (text) turns.push(text);
          } catch {
            // A partial line is expected at either bounded slice edge.
          }
        }

        const startedAt = Date.parse(meta.timestamp ?? first.timestamp ?? '');
        rows.push({
          id,
          harness: 'codex',
          cwd: launchDirectory,
          startedAt: Number.isFinite(startedAt)
            ? startedAt
            : stat.birthtimeMs || stat.mtimeMs,
          updatedAt: stat.mtimeMs,
          title: fallbackTitle(turns, 'codex'),
          description: turns[turns.length - 1]
            ? truncate(turns[turns.length - 1], MAX_DESCRIPTION_CHARS)
            : null,
          titleSource: 'fallback',
          needsSummary: turns.length > 0,
          providerSessionId: id,
          continuation: { kind: 'provider' },
          fingerprint: `${stat.mtimeMs}:${stat.size}`,
          summaryInput: summaryTurns(turns),
          providerIdentity: id,
          correlationKey: conversationCorrelationKey('codex', turns[0]),
        });
      } catch (error) {
        scan.failed(error);
      }
    }
    // The global rollout pool may contain only other Projects' readable rows.
    return scan.complete(rows);
  }
}

function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, character => `\\${character}`);
}

/** Provider-declared children are not operator resume targets. Apply this
 * before LIMIT so a busy parent cannot crowd every real conversation out.
 * Older indexes may not have either source column; retain their read path. */
function codexOperatorThreadPredicate(
  database: import('node:sqlite').DatabaseSync
): string {
  const columns = new Set(
    (
      database.prepare('PRAGMA table_info(threads)').all() as Array<{
        name: string;
      }>
    ).map(column => column.name)
  );
  return ['source', 'thread_source']
    .filter(column => columns.has(column))
    .map(
      column => `AND CASE WHEN json_valid(${column}) THEN
      json_type(${column}, '$.subagent') IS NULL
      AND COALESCE(json_extract(${column}, '$'), '') != 'subagent'
      ELSE COALESCE(${column}, '') != 'subagent' END`
    )
    .join('\n');
}

function isCodexSubagentSource(source: unknown): boolean {
  return (
    source === 'subagent' ||
    (!!source &&
      typeof source === 'object' &&
      Object.prototype.hasOwnProperty.call(source, 'subagent'))
  );
}

function finiteTimestamp(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

interface ClaudeIndexEntry {
  sessionId?: unknown;
  fullPath?: unknown;
  fileMtime?: unknown;
  firstPrompt?: unknown;
  summary?: unknown;
  created?: unknown;
  modified?: unknown;
  projectPath?: unknown;
  isSidechain?: unknown;
}

export class ClaudeConversationAdapter implements ConversationCatalogAdapter {
  readonly harnesses = ['claude'] as const;

  /** Without a `projectsRoot`, Claude Code's own is resolved at every list,
   *  as the login shell sets `CLAUDE_CONFIG_DIR` (BUG-297). */
  constructor(
    private readonly root?: string,
    private readonly projectDirectories: (
      projectDir: string
    ) => Promise<string[]> = listProjectWorktrees,
    private readonly environment: () => Promise<NodeJS.ProcessEnv> = harnessEnvironment
  ) {}

  async list(
    cwd: string,
    purpose: HistoryPurpose = 'display'
  ): Promise<ConversationDraft[]> {
    const [workingDirectories, projectsRoot] = await Promise.all([
      this.projectDirectories(cwd),
      this.root ?? this.environment().then(claudeProjectsRoot),
    ]);
    const scope = await ProjectDirectoryScope.create(
      cwd,
      async () => workingDirectories
    );
    const projectDirectories = [cwd, ...workingDirectories, ...scope.roots].map(
      directory => ({
        launchDirectory: directory,
        historyDirectory: path.join(
          projectsRoot,
          directory.replace(/[^a-zA-Z0-9_-]/g, '-')
        ),
      })
    );
    // Claude encodes each launch cwd as one directory. Include nested cwd
    // candidates, then check their recorded cwd against scope: encoded names
    // alone are lossy and cannot establish Project ownership.
    const knownDirectories = new Map<string, string | null>(
      projectDirectories.map(item => [
        item.historyDirectory,
        item.launchDirectory,
      ])
    );
    const scan = new HistoryScan(purpose);
    const prefixes = projectDirectories.map(
      item => `${path.basename(item.historyDirectory)}-`
    );
    for (const entry of await scan.entries(projectsRoot)) {
      if (
        entry.isDirectory() &&
        prefixes.some(prefix => entry.name.startsWith(prefix))
      ) {
        const directory = path.join(projectsRoot, entry.name);
        if (!knownDirectories.has(directory))
          knownDirectories.set(directory, null);
      }
    }
    const rows = await Promise.all(
      [...knownDirectories.entries()].map(
        async ([historyDirectory, launchDirectory]) => {
          const excludedIds = new Set<string>();
          const indexed = await this.readIndex(
            historyDirectory,
            scope,
            excludedIds
          );
          const transcripts = await this.readTranscripts(
            scan,
            historyDirectory,
            launchDirectory,
            scope,
            new Set([...indexed.map(row => row.id), ...excludedIds])
          );
          return [...indexed, ...transcripts];
        }
      )
    );
    return scan
      .complete(rows.flat())
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, MAX_PROJECT_RESULTS);
  }

  private async readIndex(
    projectDirectory: string,
    scope: ProjectDirectoryScope,
    excludedIds: Set<string>
  ): Promise<ConversationDraft[]> {
    let parsed: { entries?: ClaudeIndexEntry[] };
    try {
      parsed = JSON.parse(
        await fs.promises.readFile(
          path.join(projectDirectory, 'sessions-index.json'),
          'utf8'
        )
      );
    } catch {
      return [];
    }
    if (!Array.isArray(parsed.entries)) return [];
    const rows: ConversationDraft[] = [];
    for (const entry of parsed.entries) {
      if (typeof entry.sessionId === 'string' && entry.isSidechain === true) {
        excludedIds.add(entry.sessionId);
      }
      if (
        typeof entry.sessionId !== 'string' ||
        typeof entry.projectPath !== 'string' ||
        entry.isSidechain === true
      ) {
        continue;
      }
      const launchDirectory = await scope.launchDirectory(entry.projectPath);
      if (!launchDirectory) continue;
      const first = meaningfulOperatorText(
        typeof entry.firstPrompt === 'string' ? entry.firstPrompt : ''
      );
      const nativeTitle = usableNativeTitle(entry.summary);
      const parsedUpdatedAt =
        typeof entry.fileMtime === 'number'
          ? entry.fileMtime
          : Date.parse(String(entry.modified ?? ''));
      const updatedAt = finiteTimestamp(parsedUpdatedAt, Date.now());
      let size = 0;
      if (typeof entry.fullPath === 'string') {
        try {
          size = (await fs.promises.stat(entry.fullPath)).size;
        } catch {
          // Index metadata remains usable if a transcript rotates after read.
        }
      }
      rows.push({
        id: entry.sessionId,
        harness: 'claude',
        cwd: launchDirectory,
        startedAt: finiteTimestamp(
          Date.parse(String(entry.created ?? '')),
          updatedAt
        ),
        updatedAt,
        title: nativeTitle ?? fallbackTitle(first ? [first] : [], 'claude'),
        description: first ? truncate(first, MAX_DESCRIPTION_CHARS) : null,
        titleSource: nativeTitle ? 'native' : 'fallback',
        needsSummary: !nativeTitle && !!first,
        providerSessionId: entry.sessionId,
        continuation: { kind: 'provider' },
        fingerprint: `${updatedAt}:${size}`,
        summaryInput: first ? [truncate(first, MAX_SUMMARY_TURN_CHARS)] : [],
        providerIdentity: entry.sessionId,
        correlationKey: conversationCorrelationKey('claude', first),
      });
    }
    return rows;
  }

  private async readTranscripts(
    scan: HistoryScan,
    projectDirectory: string,
    sourceDirectory: string | null,
    scope: ProjectDirectoryScope,
    indexedIds: ReadonlySet<string>
  ): Promise<ConversationDraft[]> {
    const defaultLaunchDirectory = sourceDirectory
      ? await scope.launchDirectory(sourceDirectory)
      : null;
    const entries = await scan.entries(projectDirectory);
    const files = await scan.files(
      entries
        .filter(
          entry =>
            entry.isFile() &&
            entry.name.endsWith('.jsonl') &&
            !indexedIds.has(path.basename(entry.name, '.jsonl'))
        )
        .map(entry => path.join(projectDirectory, entry.name))
    );
    files.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
    const rows: ConversationDraft[] = [];

    for (const { file, stat } of files.slice(0, MAX_LEGACY_METADATA_FILES)) {
      if (rows.length >= MAX_PROJECT_RESULTS) break;
      try {
        const lines = await readBoundedLines(file, stat.size);
        const turns: string[] = [];
        let sessionId = path.basename(file, '.jsonl');
        let nativeTitle: string | null = null;
        let startedAt = stat.birthtimeMs || stat.mtimeMs;
        let recordedDirectory: string | null = null;
        let sidechain = false;
        let validRecords = 0;
        for (const line of lines) {
          try {
            const record = JSON.parse(line);
            if (!record || typeof record !== 'object') continue;
            if (typeof record.sessionId === 'string') validRecords++;
            if (record.isSidechain === true) sidechain = true;
            if (typeof record.cwd === 'string') recordedDirectory = record.cwd;
            if (typeof record.sessionId === 'string') {
              sessionId = record.sessionId;
            }
            if (record.type === 'ai-title') {
              nativeTitle = usableNativeTitle(record.aiTitle) ?? nativeTitle;
            } else if (record.type === 'agent-name') {
              nativeTitle = nativeTitle ?? usableNativeTitle(record.agentName);
            } else if (
              record.type === 'user' &&
              record.message?.role === 'user'
            ) {
              const text = meaningfulOperatorText(
                recordText(record.message.content)
              );
              if (text) turns.push(text);
            }
            const timestamp = Date.parse(record.timestamp ?? '');
            if (Number.isFinite(timestamp)) {
              startedAt = Math.min(startedAt, timestamp);
            }
          } catch {
            // A partial line is expected at either bounded slice edge.
          }
        }
        if (!validRecords || sidechain || indexedIds.has(sessionId)) continue;
        const launchDirectory = recordedDirectory
          ? await scope.launchDirectory(recordedDirectory)
          : defaultLaunchDirectory;
        if (!launchDirectory) continue;
        rows.push({
          id: sessionId,
          harness: 'claude',
          cwd: launchDirectory,
          startedAt,
          updatedAt: stat.mtimeMs,
          title: nativeTitle ?? fallbackTitle(turns, 'claude'),
          description: turns[turns.length - 1]
            ? truncate(turns[turns.length - 1], MAX_DESCRIPTION_CHARS)
            : null,
          titleSource: nativeTitle ? 'native' : 'fallback',
          needsSummary: !nativeTitle && turns.length > 0,
          providerSessionId: sessionId,
          continuation: { kind: 'provider' },
          fingerprint: `${stat.mtimeMs}:${stat.size}`,
          summaryInput: summaryTurns(turns),
          providerIdentity: sessionId,
          correlationKey: conversationCorrelationKey('claude', turns[0]),
        });
      } catch (error) {
        scan.failed(error);
      }
    }
    return rows;
  }
}

/**
 * Exawatt's Recently-closed ledger is itself a source of conversation truth.
 * It supplies Project ownership, semantic goals, and the ability to restore a
 * logical Session with retained history. Provider identity remains the row ID
 * when known so the catalog can reconcile both records without duplication.
 */
export class ProjectSessionConversationAdapter implements ConversationCatalogAdapter {
  readonly harnesses = AGENT_HARNESSES;

  constructor(private readonly listSessions: () => ClosedSessionEntry[]) {}

  async list(projectDir: string): Promise<ConversationDraft[]> {
    const scope = await ProjectDirectoryScope.create(projectDir);
    const rows: ConversationDraft[] = [];
    for (const entry of this.listSessions()) {
      if (!isAgentHarness(entry.harness)) continue;
      const launchDirectory = await scope.launchDirectory(entry.cwd);
      if (!launchDirectory) continue;
      const initialTask = meaningfulOperatorText(entry.initialTask ?? '');
      const goal = meaningfulOperatorText(entry.goal ?? '');
      const title = goal
        ? truncate(goal, MAX_TITLE_CHARS)
        : initialTask
          ? truncate(initialTask, MAX_TITLE_CHARS)
          : entry.title;
      rows.push({
        id: entry.harnessSessionId ?? entry.durableSessionId,
        harness: entry.harness,
        cwd: launchDirectory,
        startedAt: entry.closedAt,
        updatedAt: entry.closedAt,
        title,
        description:
          initialTask && initialTask !== title
            ? truncate(initialTask, MAX_DESCRIPTION_CHARS)
            : goal && goal !== title
              ? truncate(goal, MAX_DESCRIPTION_CHARS)
              : null,
        titleSource: goal ? 'generated' : 'fallback',
        // The tab's default label stands in; a title the operator gave
        // it does not.
        standInTitle: !goal && !initialTask && entry.titleKind !== 'operator',
        needsSummary: !goal && !!initialTask,
        providerSessionId: entry.harnessSessionId,
        continuation: {
          kind: 'exawatt-session',
          durableSessionId: entry.durableSessionId,
        },
        fingerprint: `closed:${entry.closedAt}:${entry.initialTask?.length ?? 0}:${entry.goal?.length ?? 0}`,
        summaryInput: initialTask
          ? [truncate(initialTask, MAX_SUMMARY_TURN_CHARS)]
          : [],
        providerIdentity: entry.harnessSessionId,
        correlationKey: conversationCorrelationKey(entry.harness, initialTask),
      });
    }
    return rows;
  }
}

export function parseOpencodeSessionList(raw: string): Array<{
  id: string;
  title: string;
  directory: string;
  created: number;
  updated: number;
}> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return (
    parsed
      .filter(
        (
          entry
        ): entry is {
          id: string;
          title: string;
          directory: string;
          created: number;
          updated: number;
        } =>
          Boolean(entry) &&
          typeof entry === 'object' &&
          typeof entry.id === 'string' &&
          /^[A-Za-z0-9_-]{8,128}$/.test(entry.id) &&
          typeof entry.title === 'string' &&
          typeof entry.directory === 'string' &&
          Boolean(entry.directory) &&
          typeof entry.created === 'number' &&
          Number.isFinite(entry.created) &&
          typeof entry.updated === 'number' &&
          Number.isFinite(entry.updated)
      )
      // The bound keeps the newest, whatever order the CLI printed.
      .sort((a, b) => b.updated - a.updated)
      .slice(0, 200)
  );
}

export class OpenCodeConversationAdapter implements ConversationCatalogAdapter {
  readonly harnesses = ['opencode'] as const;

  constructor(
    private readonly resolveShell: () => Promise<string> = defaultShell
  ) {}

  async list(projectDir: string): Promise<ConversationDraft[]> {
    const shell = await this.resolveShell();
    const testExecutable =
      process.env.EXAWATT_TEST === '1' &&
      process.env.EXAWATT_TEST_HARNESS_BIN &&
      path.isAbsolute(process.env.EXAWATT_TEST_HARNESS_BIN)
        ? path.join(process.env.EXAWATT_TEST_HARNESS_BIN, 'opencode')
        : null;
    const invocation = testExecutable ? shellQuote(testExecutable) : 'opencode';
    const result = await runLoginShell(
      shell,
      `${invocation} --pure session list --format json --max-count 200`,
      {
        label: 'opencode.session-list',
        cwd: projectDir,
        timeoutMs: 15_000,
        maxBuffer: 2 * 1024 * 1024,
      }
    );
    // A list that timed out or failed is not an empty history.
    if (result.kind !== 'exited' || result.exitCode !== 0) {
      throw new Error('OpenCode session catalog command failed');
    }
    const parsed = JSON.parse(result.stdout) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error('OpenCode session catalog returned invalid JSON');
    }
    const scope = await ProjectDirectoryScope.create(projectDir);
    const rows = await Promise.all(
      parseOpencodeSessionList(result.stdout).map(async session => ({
        session,
        launchDirectory: await scope.launchDirectory(session.directory),
      }))
    );
    return rows
      .filter(
        (row): row is typeof row & { launchDirectory: string } =>
          row.launchDirectory !== null
      )
      .map(({ session, launchDirectory }): ConversationDraft => {
        const nativeTitle = usableNativeTitle(session.title);
        return {
          id: session.id,
          harness: 'opencode',
          cwd: launchDirectory,
          startedAt: session.created,
          updatedAt: session.updated,
          title: nativeTitle ?? 'OpenCode session',
          description: null,
          titleSource: nativeTitle ? 'native' : 'fallback',
          needsSummary: false,
          providerSessionId: session.id,
          continuation: { kind: 'provider' },
          fingerprint: `opencode:${session.updated}`,
          summaryInput: [],
          providerIdentity: session.id,
          correlationKey: null,
        };
      });
  }
}

/** Session rows read from Grok Build's own `summary.json` files. */
export interface GrokSessionSummary {
  id: string;
  cwd: string;
  title: string | null;
  createdAt: number;
  updatedAt: number;
  hidden: boolean;
  /** `fork`, `subagent`, `worktree`, … — absent for an operator's own session. */
  sessionKind: string | null;
}

export function parseGrokSessionSummary(
  raw: string,
  fallbackId: string,
  fallbackCwd: string | null
): GrokSessionSummary | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as {
    info?: { id?: unknown; cwd?: unknown };
    session_summary?: unknown;
    generated_title?: unknown;
    created_at?: unknown;
    updated_at?: unknown;
    last_active_at?: unknown;
    hidden?: unknown;
    session_kind?: unknown;
  };
  const id =
    typeof record.info?.id === 'string' && record.info.id
      ? record.info.id
      : fallbackId;
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(id)) return null;
  const cwd =
    typeof record.info?.cwd === 'string' && record.info.cwd
      ? record.info.cwd
      : fallbackCwd;
  if (!cwd) return null;
  const createdAt = Date.parse(String(record.created_at ?? ''));
  const activeAt = Date.parse(String(record.last_active_at ?? ''));
  const updatedAt = Date.parse(String(record.updated_at ?? ''));
  const title =
    usableNativeTitle(record.generated_title) ??
    usableNativeTitle(record.session_summary);
  return {
    id,
    cwd,
    title,
    createdAt: Number.isFinite(createdAt) ? createdAt : 0,
    updatedAt: Number.isFinite(activeAt)
      ? activeAt
      : Number.isFinite(updatedAt)
        ? updatedAt
        : 0,
    // `hidden` is the source's own visibility override; its own pickers honor
    // it, so Exawatt does too rather than surfacing rows Grok Build hides.
    hidden: record.hidden === true,
    sessionKind:
      typeof record.session_kind === 'string' && record.session_kind
        ? record.session_kind
        : null,
  };
}

/**
 * Grok Build conversations, read straight from its own session directories.
 *
 * No subprocess: the harness writes `summary.json` per session under
 * `<grok home>/sessions/<encoded cwd>/<uuid>/`, so the catalog is a directory
 * read rather than a CLI round trip. The cwd component is derived with the
 * harness's own encoding, and the slug+hash form (a cwd whose encoded name
 * would exceed 255 bytes) is resolved through the `.cwd` file the harness
 * writes for exactly that purpose — the encoded name is never recomputed
 * from a hash Exawatt owns.
 *
 * Subagent and fork sessions are excluded: they are the source's internal
 * children, not conversations the operator started, and offering them as
 * resume targets would put another Agent's transcript in a tab.
 */
export class GrokConversationAdapter implements ConversationCatalogAdapter {
  readonly harnesses = ['grok'] as const;

  constructor(
    private readonly root?: string,
    private readonly maxSessions = 200,
    private readonly environment: () => Promise<NodeJS.ProcessEnv> = harnessEnvironment
  ) {}

  async list(projectDir: string): Promise<ConversationDraft[]> {
    const [scope, sessionsRoot] = await Promise.all([
      ProjectDirectoryScope.create(projectDir),
      this.root ?? this.environment().then(grokSessionsRoot),
    ]);
    const scan = new HistoryScan();
    const directories = new Set<string>();
    for (const root of [projectDir, ...scope.roots]) {
      const encoded = encodeGrokCwdDirname(root);
      if (encoded) directories.add(path.join(sessionsRoot, encoded));
    }
    // Long-cwd (slug+hash) directories cannot be derived, only recognized, so
    // the corpus is enumerated once and matched through each directory's own
    // `.cwd` record. Bounded by the same list the derived path uses.
    for (const entry of await this.longFormDirectories(sessionsRoot, scan)) {
      if (await scope.launchDirectory(entry.cwd)) directories.add(entry.path);
    }
    // Newest first across every directory BEFORE the bound, so a long
    // history never pushes today's session out of the list.
    const candidates: Array<RecentFile & { directory: string }> = [];
    for (const directory of directories) {
      for (const file of await historyDates(scan, directory, entry =>
        path.join(entry, GROK_SESSION_FILES.summary)
      )) {
        candidates.push({ ...file, directory });
      }
    }
    const fallbackCwds = new Map<string, Promise<string | null>>();
    const fallbackCwd = (directory: string) => {
      let cwd = fallbackCwds.get(directory);
      if (!cwd) {
        cwd = scan
          .readText(path.join(directory, GROK_SESSION_FILES.cwd))
          .then(contents =>
            decodeGrokCwdDirname(path.basename(directory), contents)
          );
        fallbackCwds.set(directory, cwd);
      }
      return cwd;
    };
    const summaries = await Promise.all(
      newestFirst(candidates)
        .slice(0, this.maxSessions)
        .map(async candidate => {
          const raw = await scan.readText(candidate.file);
          if (raw === null || raw.length > MAX_METADATA_BYTES * 4) return null;
          return parseGrokSessionSummary(
            raw,
            path.basename(path.dirname(candidate.file)),
            await fallbackCwd(candidate.directory)
          );
        })
    );
    const rows: ConversationDraft[] = [];
    for (const summary of summaries) {
      if (!summary || summary.hidden || summary.sessionKind) continue;
      const launchDirectory = await scope.launchDirectory(summary.cwd);
      if (!launchDirectory) continue;
      rows.push({
        id: summary.id,
        harness: 'grok',
        cwd: launchDirectory,
        startedAt: summary.createdAt,
        updatedAt: summary.updatedAt,
        title: summary.title ?? 'Grok Build session',
        description: null,
        titleSource: summary.title ? 'native' : 'fallback',
        needsSummary: false,
        providerSessionId: summary.id,
        continuation: { kind: 'provider' },
        fingerprint: `grok:${summary.updatedAt}`,
        summaryInput: [],
        providerIdentity: summary.id,
        correlationKey: null,
      });
    }
    return scan
      .complete(rows)
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  }

  private async longFormDirectories(
    sessionsRoot: string,
    scan: HistoryScan
  ): Promise<Array<{ path: string; cwd: string }>> {
    const entries = (await scan.entries(sessionsRoot)).map(entry => entry.name);
    const out: Array<{ path: string; cwd: string }> = [];
    for (const entry of entries.slice(0, 5_000)) {
      if (decodeGrokCwdDirname(entry)) continue;
      const directory = path.join(sessionsRoot, entry);
      const contents = await scan.readText(
        path.join(directory, GROK_SESSION_FILES.cwd)
      );
      if (contents === null) continue;
      const cwd = decodeGrokCwdDirname(entry, contents);
      if (cwd) out.push({ path: directory, cwd });
    }
    return out;
  }
}

/** `GROK_HOME` is the harness's own override; Exawatt reads it, never sets it. */
/**
 * Qwen Code's retained history (ENG-003 S5.2): one JSONL transcript per
 * session under `<runtime>/projects/<project>/chats/<sessionId>.jsonl`, where
 * `<project>` is the launch directory with every character that is not a
 * letter or digit replaced by `-`. Only each file's head is read: the title
 * is the operator's first real prompt, and recency is the file's own mtime,
 * so a long transcript costs one bounded read.
 */
export class QwenConversationAdapter implements ConversationCatalogAdapter {
  readonly harnesses = ['qwen'] as const;

  /** Without a root, Qwen Code's own is resolved at every list, so a
   *  `runtimeOutputDir` the operator changes is followed. */
  constructor(
    private readonly runtimeRoot?: string,
    private readonly maxSessions = 200,
    private readonly environment: () => Promise<NodeJS.ProcessEnv> = harnessEnvironment
  ) {}

  async list(projectDir: string): Promise<ConversationDraft[]> {
    const runtimeRoot =
      this.runtimeRoot ?? qwenRuntimeRoot(await this.environment());
    const scope = await ProjectDirectoryScope.create(projectDir);
    const directories = new Set(
      [projectDir, ...scope.roots].map(root =>
        path.join(runtimeRoot, 'projects', qwenProjectDirname(root), 'chats')
      )
    );
    const scan = new HistoryScan();
    const candidates: RecentFile[] = [];
    for (const directory of directories) {
      candidates.push(
        ...(await historyDates(scan, directory, entry =>
          entry.endsWith('.jsonl') ? entry : null
        ))
      );
    }
    const heads = await Promise.all(
      newestFirst(candidates)
        .slice(0, this.maxSessions)
        .map(async candidate => {
          try {
            const head = await readHead(candidate.file, MAX_METADATA_BYTES);
            return parseQwenTranscriptHead(
              head,
              path.basename(candidate.file, '.jsonl'),
              candidate.mtimeMs
            );
          } catch (error) {
            scan.failed(error);
            return null;
          }
        })
    );
    const rows: ConversationDraft[] = [];
    for (const head of heads) {
      if (!head) continue;
      const launchDirectory = await scope.launchDirectory(head.cwd);
      if (!launchDirectory) continue;
      rows.push({
        id: head.id,
        harness: 'qwen',
        cwd: launchDirectory,
        startedAt: head.startedAt,
        updatedAt: head.updatedAt,
        title: head.title
          ? truncate(head.title, MAX_TITLE_CHARS)
          : 'Qwen Code session',
        description: null,
        titleSource: head.title ? 'native' : 'fallback',
        needsSummary: false,
        providerSessionId: head.id,
        continuation: { kind: 'provider' },
        fingerprint: `qwen:${head.updatedAt}`,
        summaryInput: [],
        providerIdentity: head.id,
        correlationKey: null,
      });
    }
    return scan
      .complete(rows)
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  }
}

/**
 * Antigravity's retained history (ENG-003 S5.3): its own SQLite index of
 * every conversation, `conversation_summaries.db`, read read-only. Each row
 * names its workspace directories, so a conversation belongs to a Project
 * when one of them is inside it; Exawatt's own per-launch hooks directory is
 * also a workspace path and never matches. Titles are the ones Antigravity
 * generated; the first prompt (`preview`) is never read.
 */
export class AntigravityConversationAdapter implements ConversationCatalogAdapter {
  readonly harnesses = ['antigravity'] as const;

  constructor(
    private readonly summariesFile?: string,
    private readonly maxSessions = 200
  ) {}

  async list(projectDir: string): Promise<ConversationDraft[]> {
    const summaries = await readAntigravityConversationSummaries(
      this.summariesFile ?? antigravitySummariesFile(),
      this.maxSessions
    );
    const scope = await ProjectDirectoryScope.create(projectDir);
    const rows: ConversationDraft[] = [];
    for (const summary of summaries) {
      let launchDirectory: string | null = null;
      for (const workspace of summary.workspacePaths) {
        launchDirectory = await scope.launchDirectory(workspace);
        if (launchDirectory) break;
      }
      if (!launchDirectory) continue;
      rows.push({
        id: summary.id,
        harness: 'antigravity',
        cwd: launchDirectory,
        startedAt: summary.startedAt,
        updatedAt: summary.updatedAt,
        title: summary.title
          ? truncate(summary.title, MAX_TITLE_CHARS)
          : 'Antigravity conversation',
        description: null,
        titleSource: summary.title ? 'native' : 'fallback',
        needsSummary: false,
        providerSessionId: summary.id,
        continuation: { kind: 'provider' },
        fingerprint: `antigravity:${summary.updatedAt}`,
        summaryInput: [],
        providerIdentity: summary.id,
        correlationKey: null,
      });
    }
    return rows.sort(
      (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)
    );
  }
}

interface RecentFile {
  file: string;
  mtimeMs: number;
}

/**
 * The files a history directory holds, each with its mtime, so a bounded
 * reader can keep the NEWEST ones. Directory order is creation or hash
 * order, never recency: bounding before sorting drops today's session from a
 * long history. `pick` maps a directory entry to the file that dates it, or
 * null to skip it. A missing directory is an empty history; one that cannot
 * be read throws.
 */
export async function datedEntries(
  directory: string,
  pick: (entry: string) => string | null,
  onFailure?: (error: Error) => void
): Promise<RecentFile[]> {
  const scan = new HistoryScan();
  return scan.complete(await historyDates(scan, directory, pick), onFailure);
}

async function historyDates(
  scan: HistoryScan,
  directory: string,
  pick: (entry: string) => string | null
): Promise<RecentFile[]> {
  const entries = await scan.entries(directory);
  const files = await scan.files(
    entries.flatMap(entry => {
      const relative = pick(entry.name);
      return relative ? [path.join(directory, relative)] : [];
    })
  );
  return files.map(({ file, stat }) => ({ file, mtimeMs: stat.mtimeMs }));
}

export function newestFirst<T extends RecentFile>(files: readonly T[]): T[] {
  return [...files].sort(
    (a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file)
  );
}

export async function readHead(file: string, bytes: number): Promise<string> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

/** What a harness's own retained-history reader may need from its caller. */
interface NativeHistoryOptions {
  /** Legacy Codex fixture seam; omitted means Codex's own default root. */
  codexSessionsRoot?: string;
}

/**
 * Each harness's own retained-history reader. Exhaustive on purpose: a new
 * harness fails type-check here until it names the adapter that reads its
 * native session records, which is also what answers its resume candidates.
 */
const NATIVE_HISTORY_ADAPTERS: Record<
  ConversationHarness,
  (options: NativeHistoryOptions) => ConversationCatalogAdapter
> = {
  claude: () => new ClaudeConversationAdapter(),
  codex: ({ codexSessionsRoot }) =>
    new CodexConversationAdapter(codexSessionsRoot),
  opencode: () => new OpenCodeConversationAdapter(),
  grok: () => new GrokConversationAdapter(),
  qwen: () => new QwenConversationAdapter(),
  antigravity: () => new AntigravityConversationAdapter(),
};

export function nativeHistoryAdapter(
  harness: ConversationHarness,
  options: NativeHistoryOptions = {}
): ConversationCatalogAdapter {
  return NATIVE_HISTORY_ADAPTERS[harness](options);
}

/** Who ran a conversation, as main's name owner knows it (BUG-117). */
type ConversationAgentNames = () => (conversation: {
  harness: ConversationHarness;
  durableSessionId: string | null;
  providerSessionId: string | null;
}) => string | null;

export interface ConversationCatalogOptions {
  distribution?: DistributionContractV2;
  /** The Agent name of the Session behind each row, read at every list so
   *  a rename shows at once. Omitted, rows carry no name. */
  agentNames?: ConversationAgentNames;
  adapters?: ConversationCatalogAdapter[];
  projectSessions?: () => ClosedSessionEntry[];
  cacheFile?: string;
  /** Direct test seam. Production callers provide the resolved distribution. */
  summaryEndpoint?: DistributionEndpointRefV1 | string | null;
  fetch?: typeof fetch;
  hostedSummariesEnabled?: () => boolean;
  now?: () => number;
}

export class RecentConversationCatalog {
  private readonly adapters: ConversationCatalogAdapter[];
  private readonly agentNames: ConversationAgentNames;
  private readonly cacheFile: string | null;
  private readonly summaryEndpoint: DistributionEndpointRefV1 | null;
  private readonly fetchFn: typeof fetch;
  private readonly hostedSummariesEnabled: () => boolean;
  private readonly now: () => number;
  private cacheGeneration = 0;
  private cacheMutation = Promise.resolve();
  private readonly listCache = new Map<
    string,
    { expiresAt: number; drafts: ConversationDraft[] }
  >();
  private readonly listInFlight = new Map<
    string,
    Promise<ConversationDraft[]>
  >();

  constructor(options: ConversationCatalogOptions = {}) {
    const distribution = options.distribution ?? COMMUNITY_DISTRIBUTION;
    this.adapters = options.adapters ?? [
      ...AGENT_HARNESSES.map(harness => nativeHistoryAdapter(harness)),
      ...(options.projectSessions
        ? [new ProjectSessionConversationAdapter(options.projectSessions)]
        : []),
    ];
    this.agentNames = options.agentNames ?? (() => () => null);
    this.cacheFile = options.cacheFile ?? null;
    this.summaryEndpoint =
      options.summaryEndpoint !== undefined
        ? typeof options.summaryEndpoint === 'string'
          ? { url: options.summaryEndpoint, protocolVersion: 1 }
          : options.summaryEndpoint
        : distribution.enrichment.conversationSummaries;
    this.fetchFn = options.fetch ?? fetch;
    this.hostedSummariesEnabled =
      options.hostedSummariesEnabled ?? (() => true);
    this.now = options.now ?? Date.now;
  }

  async list(cwd: string): Promise<RecentConversation[]> {
    return (await this.listDrafts(cwd)).map(this.presenter());
  }

  async listForHarness(
    harness: PtyHarness,
    cwd: string
  ): Promise<RecentConversation[]> {
    if (harness === 'shell') return [];
    return (await this.listDrafts(cwd, harness))
      .filter(candidate => candidate.harness === harness)
      .map(this.presenter());
  }

  /**
   * Return every provider identity whose first meaningful operator turn is an
   * exact semantic match for the supplied task. Callers must still enforce a
   * one-to-one match across logical Sessions before adopting any identity.
   */
  async providerIdentityCandidates(
    harness: ConversationHarness,
    cwd: string,
    initialTask: string
  ): Promise<string[]> {
    const correlationKey = conversationCorrelationKey(
      harness,
      meaningfulOperatorText(initialTask)
    );
    if (!correlationKey) return [];
    const identities = (await this.listDrafts(cwd, harness, 'identity'))
      .filter(
        candidate =>
          candidate.correlationKey === correlationKey &&
          !!candidate.providerIdentity
      )
      .map(candidate => candidate.providerIdentity!);
    return [...new Set(identities)];
  }

  /** Ledger mutations and provider launches invalidate the short-lived shared
   * Project view. Visible panes still deduplicate concurrent requests. */
  invalidate(_cwd?: string): void {
    this.cacheGeneration += 1;
    this.listCache.clear();
  }

  async enrich(
    cwd: string,
    accessToken: string
  ): Promise<RecentConversation[]> {
    const summaryEndpoint = this.summaryEndpoint;
    // Capability absence is resolved before auth, evidence assembly, or fetch.
    // The local catalog is the complete community behavior, not an error path.
    if (!summaryEndpoint) return this.list(cwd);
    if (!accessToken || accessToken.length > 8_000) {
      throw new Error('A valid Exawatt session is required for summaries.');
    }
    if (!this.hostedSummariesEnabled()) {
      throw new Error(
        'Hosted conversation summaries are disabled in Settings.'
      );
    }
    const drafts = await this.listDrafts(cwd);
    const pending = drafts
      .filter(
        candidate => candidate.needsSummary && candidate.summaryInput.length
      )
      .slice(0, MAX_SUMMARY_CONVERSATIONS);
    if (pending.length === 0) return drafts.map(this.presenter());

    // Failures below are genuine attempt-and-fail and are counted (ENG-030
    // OS1.5b): the disabled-in-Settings and missing-token cases already threw
    // above, before any request existed, so they can never be reported.
    let body;
    try {
      body = await summarizeConversations(
        summaryEndpoint,
        accessToken,
        {
          schemaVersion: 1,
          conversations: pending.map(candidate => ({
            key: cacheKey(candidate),
            turns: candidate.summaryInput.map(redactHostedSummaryText),
          })),
        },
        {
          signal: AbortSignal.timeout(15_000),
          fetcher: this.fetchFn,
        }
      );
    } catch (error) {
      if (isCompatibleServiceProblemError(error)) {
        recordHostedCallHttpFailure('conversation_summary', error.status);
      } else if (!isCompatibleServiceProtocolError(error)) {
        recordHostedCallTransportFailure('conversation_summary', error);
      }
      throw error;
    }
    const pendingByKey = new Map(pending.map(item => [cacheKey(item), item]));
    await this.mutateCache(cache => {
      for (const item of body.conversations) {
        const candidate = pendingByKey.get(item.key);
        const title = usableGeneratedTitle(item.title);
        const description = usableGeneratedDescription(item.summary);
        if (!candidate || !title || !description) continue;
        cache[item.key] = {
          fingerprint: candidate.fingerprint,
          title,
          description,
          storedAt: this.now(),
        };
      }
    });
    this.invalidate(cwd);
    return (await this.listDrafts(cwd)).map(this.presenter());
  }

  /**
   * A draft as the launcher reads it: private fields dropped, the Agent name
   * of the Session that ran it attached, and a stand-in title replaced by
   * that name, so a row with nothing the operator said reads as the Agent
   * he knows rather than a generic label (BUG-117).
   */
  private presenter(): (draft: ConversationDraft) => RecentConversation {
    const nameOf = this.agentNames();
    return draft => {
      const {
        fingerprint: _fingerprint,
        summaryInput,
        providerIdentity: _providerIdentity,
        correlationKey: _correlationKey,
        standInTitle,
        ...publicRow
      } = draft;
      const agentName = nameOf({
        harness: draft.harness,
        durableSessionId:
          draft.continuation.kind === 'exawatt-session'
            ? draft.continuation.durableSessionId
            : null,
        providerSessionId: draft.providerSessionId,
      });
      const standIn =
        standInTitle ??
        (draft.titleSource === 'fallback' && summaryInput.length === 0);
      return {
        ...publicRow,
        title: agentName && standIn ? agentName : publicRow.title,
        agentName,
      };
    };
  }

  private async listDrafts(
    cwd: string,
    harness?: ConversationHarness,
    purpose: HistoryPurpose = 'display'
  ): Promise<ConversationDraft[]> {
    const generation = this.cacheGeneration;
    const key = `${generation}:${purpose}:${path.resolve(cwd)}:${harness ?? 'all'}`;
    const cached = this.listCache.get(key);
    if (cached && cached.expiresAt > this.now()) return cached.drafts;
    const existing = this.listInFlight.get(key);
    if (existing) return existing;
    const request = this.loadDrafts(cwd, harness, purpose).finally(() => {
      this.listInFlight.delete(key);
    });
    this.listInFlight.set(key, request);
    const drafts = await request;
    if (generation === this.cacheGeneration) {
      this.listCache.set(key, {
        expiresAt: this.now() + LIST_CACHE_TTL_MS,
        drafts,
      });
    }
    return drafts;
  }

  private async mutateCache(
    mutation: (cache: Record<string, CachedSummary>) => void
  ): Promise<void> {
    const operation = this.cacheMutation.then(async () => {
      const cache = await this.readCache();
      mutation(cache);
      await this.writeCache(cache);
    });
    this.cacheMutation = operation.catch(() => undefined);
    await operation;
  }

  private async loadDrafts(
    cwd: string,
    harness: ConversationHarness | undefined,
    purpose: HistoryPurpose
  ): Promise<ConversationDraft[]> {
    const adapters = harness
      ? this.adapters.filter(adapter => adapter.harnesses.includes(harness))
      : this.adapters;
    const settled = await Promise.allSettled(
      adapters.map(adapter => adapter.list(cwd, purpose))
    );
    const deduped = new Map<string, ConversationDraft>();
    let failure: HistoryReadError | undefined;
    for (const [index, result] of settled.entries()) {
      if (result.status !== 'fulfilled') {
        recordStoreDiagnostic('conversation-catalog.read-failed', {
          adapter: adapters[index].constructor.name,
          code: storeErrorCode(result.reason),
        });
        if (purpose === 'identity') throw result.reason;
        if (result.reason instanceof HistoryReadError) failure = result.reason;
        continue;
      }
      for (const candidate of result.value) {
        const normalized = normalizeDraftPresentation(candidate);
        const key = cacheKey(normalized);
        const existing = deduped.get(key);
        deduped.set(
          key,
          existing ? mergeConversationDrafts(existing, normalized) : normalized
        );
      }
    }
    if (!deduped.size && failure) throw failure;
    this.reconcileIdentitylessProjectSessions(deduped);
    const cache = await this.readCache();
    return [...deduped.values()]
      .map(candidate => {
        const cached = cache[cacheKey(candidate)];
        const cachedTitle = usableGeneratedTitle(cached?.title);
        if (
          !cached ||
          cached.fingerprint !== candidate.fingerprint ||
          !cachedTitle
        ) {
          return candidate;
        }
        return {
          ...candidate,
          title: cachedTitle,
          description:
            usableGeneratedDescription(cached.description) ??
            candidate.description,
          titleSource: 'generated' as const,
          needsSummary: false,
        };
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private reconcileIdentitylessProjectSessions(
    conversations: Map<string, ConversationDraft>
  ): void {
    const rows = [...conversations.values()];
    const identitylessGroups = new Map<string, ConversationDraft[]>();
    const providerGroups = new Map<string, ConversationDraft[]>();
    for (const row of rows) {
      if (!row.correlationKey) continue;
      const target =
        row.continuation.kind === 'exawatt-session' && !row.providerIdentity
          ? identitylessGroups
          : row.providerIdentity
            ? providerGroups
            : null;
      if (!target) continue;
      target.set(row.correlationKey, [
        ...(target.get(row.correlationKey) ?? []),
        row,
      ]);
    }
    for (const [correlationKey, projectSessions] of identitylessGroups) {
      const providers = providerGroups.get(correlationKey) ?? [];
      // Reconciliation is one-to-one on both sides. Two retained Sessions with
      // the same opening task must never claim one provider conversation.
      if (projectSessions.length !== 1 || providers.length !== 1) continue;
      const projectSession = projectSessions[0];
      const provider = providers[0];
      conversations.delete(cacheKey(projectSession));
      conversations.set(
        cacheKey(provider),
        mergeConversationDrafts(provider, projectSession)
      );
    }
  }

  private async readCache(): Promise<Record<string, CachedSummary>> {
    if (!this.cacheFile) return {};
    try {
      const parsed = JSON.parse(
        await fs.promises.readFile(this.cacheFile, 'utf8')
      );
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        return {};
      const validated: Record<string, CachedSummary> = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (!value || typeof value !== 'object') continue;
        const candidate = value as Partial<CachedSummary>;
        const title = usableNativeTitle(candidate.title);
        const description =
          candidate.description === null
            ? null
            : typeof candidate.description === 'string' &&
                candidate.description.length <= MAX_DESCRIPTION_CHARS
              ? candidate.description
              : undefined;
        if (
          !title ||
          description === undefined ||
          typeof candidate.fingerprint !== 'string' ||
          !candidate.fingerprint ||
          typeof candidate.storedAt !== 'number' ||
          !Number.isFinite(candidate.storedAt)
        ) {
          continue;
        }
        validated[key] = {
          title,
          description,
          fingerprint: candidate.fingerprint,
          storedAt: candidate.storedAt,
        };
      }
      return Object.fromEntries(
        Object.entries(validated)
          .sort(([, left], [, right]) => right.storedAt - left.storedAt)
          .slice(0, MAX_CACHED_SUMMARIES)
      );
    } catch {
      return {};
    }
  }

  private async writeCache(
    cache: Record<string, CachedSummary>
  ): Promise<void> {
    if (!this.cacheFile) return;
    await fs.promises.mkdir(path.dirname(this.cacheFile), { recursive: true });
    const pruned = Object.fromEntries(
      Object.entries(cache)
        .sort(([, left], [, right]) => right.storedAt - left.storedAt)
        .slice(0, MAX_CACHED_SUMMARIES)
    );
    const temporary = `${this.cacheFile}.tmp-${process.pid}-${randomUUID()}`;
    try {
      await fs.promises.writeFile(temporary, JSON.stringify(pruned), {
        mode: 0o600,
        flag: 'wx',
      });
      await fs.promises.rename(temporary, this.cacheFile);
    } finally {
      await fs.promises.rm(temporary, { force: true });
    }
  }
}

function cacheKey(
  candidate: Pick<ConversationDraft, 'harness' | 'id'>
): string {
  return `${candidate.harness}:${candidate.id}`;
}

const TITLE_SOURCE_RANK: Record<RecentConversation['titleSource'], number> = {
  fallback: 0,
  generated: 1,
  native: 2,
};

/**
 * Reconcile two adapters describing the same exact provider identity. The
 * strongest label provenance owns the presentation, while Exawatt Session
 * continuation wins independently because it restores more state than a bare
 * provider process.
 */
function mergeConversationDrafts(
  left: ConversationDraft,
  right: ConversationDraft
): ConversationDraft {
  const leftRank = TITLE_SOURCE_RANK[left.titleSource];
  const rightRank = TITLE_SOURCE_RANK[right.titleSource];
  const presentation =
    rightRank > leftRank ||
    (rightRank === leftRank && right.updatedAt > left.updatedAt)
      ? right
      : left;
  const other = presentation === left ? right : left;
  const exawattContinuation = [left.continuation, right.continuation].find(
    continuation => continuation.kind === 'exawatt-session'
  );
  return {
    ...presentation,
    id: left.providerIdentity ?? right.providerIdentity ?? presentation.id,
    providerSessionId: left.providerIdentity ?? right.providerIdentity,
    startedAt: Math.min(left.startedAt, right.startedAt),
    updatedAt: Math.max(left.updatedAt, right.updatedAt),
    description: presentation.description ?? other.description,
    continuation: exawattContinuation ?? presentation.continuation,
    providerIdentity: left.providerIdentity ?? right.providerIdentity,
    correlationKey: presentation.correlationKey ?? other.correlationKey,
  };
}
