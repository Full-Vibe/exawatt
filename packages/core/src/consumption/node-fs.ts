/**
 * Node implementation of the `ConsumptionFileSystem` port.
 *
 * This is the ONLY file in `consumption/` that imports `node:*`. It is exported
 * from `@exawatt/core/server`, not from the package root, so the renderer never
 * pulls it in. Everything else in the slice stays environment-free.
 *
 * Reads are strictly read-only: `open(path, 'r')`, never a write, never a
 * mutation of anything under `~/.claude` or `~/.codex`.
 */
import { createReadStream, promises as fsp, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import type {
  ConsumptionChunk,
  ConsumptionFileRef,
  ConsumptionFileSystem,
  ConsumptionListing,
} from './ports';

export interface NodeConsumptionFsOptions {
  /** Only files whose name matches are listed. */
  match?: (fileName: string, fullPath: string) => boolean;
  /** Guard against a pathological tree. */
  maxFiles?: number;
}

const DEFAULT_MAX_FILES = 20_000;

/**
 * One look at a path has three answers, never two (BUG-364). `missing` is the
 * only one that means "nothing is there"; `unreadable` means something may be
 * and this process could not see it (permissions, too many open files, an I/O
 * error, a volume that went away), so a caller must not treat it as empty.
 */
export type PathRead<T> =
  | { status: 'ok'; value: T }
  | { status: 'missing' }
  | { status: 'unreadable'; code: string };

function failedRead(error: unknown): PathRead<never> {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code: unknown }).code)
      : 'unknown';
  // ENOTDIR: a parent on the path is a file, so the path cannot exist.
  return code === 'ENOENT' || code === 'ENOTDIR'
    ? { status: 'missing' }
    : { status: 'unreadable', code };
}

/** The entries of one directory, or why there are none to give. */
export async function listDirectory(
  directory: string
): Promise<PathRead<Dirent[]>> {
  try {
    return {
      status: 'ok',
      value: await fsp.readdir(directory, { withFileTypes: true }),
    };
  } catch (error) {
    return failedRead(error);
  }
}

/** Size and modification time of one path, or why they cannot be given. */
export async function statPath(
  path: string
): Promise<PathRead<{ size: number; mtimeMs: number; isFile: boolean }>> {
  try {
    const stat = await fsp.stat(path);
    return {
      status: 'ok',
      value: { size: stat.size, mtimeMs: stat.mtimeMs, isFile: stat.isFile() },
    };
  } catch (error) {
    return failedRead(error);
  }
}

export class NodeConsumptionFileSystem implements ConsumptionFileSystem {
  constructor(private readonly options: NodeConsumptionFsOptions = {}) {}

  async listFiles(root: string): Promise<ConsumptionListing> {
    const resolved = expandHome(root);
    const out: ConsumptionFileRef[] = [];
    const match =
      this.options.match ?? ((name: string) => name.endsWith('.jsonl'));
    const limit = this.options.maxFiles ?? DEFAULT_MAX_FILES;
    const queue: string[] = [resolved];
    let rootMissing = false;
    let unreadable = 0;
    let truncated = false;
    walk: while (queue.length > 0) {
      const directory = queue.pop()!;
      const listed = await listDirectory(directory);
      if (listed.status === 'missing') {
        // A root that does not exist means the harness is not installed. A
        // directory below it that went away mid-walk is harness cleanup.
        if (directory === resolved) rootMissing = true;
        continue;
      }
      if (listed.status === 'unreadable') {
        unreadable += 1;
        continue;
      }
      for (const entry of listed.value) {
        const full = join(directory, entry.name);
        if (entry.isDirectory()) {
          queue.push(full);
          continue;
        }
        if (!entry.isFile() || !match(entry.name, full)) continue;
        if (out.length >= limit) {
          // One more candidate than the cap allows: the listing is cut short
          // and says so, in place of passing for the whole tree.
          truncated = true;
          break walk;
        }
        const stat = await statPath(full);
        if (stat.status === 'ok') {
          out.push({
            path: full,
            size: stat.value.size,
            mtimeMs: stat.value.mtimeMs,
          });
        } else if (stat.status === 'unreadable') {
          unreadable += 1;
        }
        // `missing`: harness files rotate and disappear mid-scan.
      }
    }
    if (rootMissing) return { files: out, coverage: { status: 'missing' } };
    if (unreadable > 0 || truncated) {
      return {
        files: out,
        coverage: { status: 'incomplete', unreadable, truncated },
      };
    }
    return { files: out, coverage: { status: 'complete' } };
  }

  async readFrom(
    path: string,
    fromByte: number,
    maxBytes?: number
  ): Promise<ConsumptionChunk | null> {
    try {
      const stat = await fsp.stat(path);
      if (fromByte >= stat.size) {
        return { text: '', fromByte, toByte: fromByte };
      }
      // Raw bytes, decoded once at the end: `toByte` must be EXACT so callers
      // can do offset arithmetic, and decoding inside the stream would make a
      // range that splits a multibyte character report the replacement
      // character's byte length instead of the bytes actually read. The
      // replacement character itself is harmless — it can only appear at the
      // very end of a bounded read, after the last newline (a newline is a
      // single byte in UTF-8), so it lands in the unparsed tail.
      const stream = createReadStream(path, {
        start: fromByte,
        // `end` is inclusive.
        ...(maxBytes !== undefined && maxBytes > 0
          ? { end: fromByte + maxBytes - 1 }
          : {}),
      });
      const parts: Buffer[] = [];
      let bytes = 0;
      for await (const part of stream) {
        const buffer = part as Buffer;
        parts.push(buffer);
        bytes += buffer.length;
      }
      return {
        text: Buffer.concat(parts).toString('utf8'),
        fromByte,
        toByte: fromByte + bytes,
      };
    } catch {
      return null;
    }
  }
}

export function expandHome(value: string): string {
  if (value === '~') return homedir();
  if (value.startsWith(`~${sep}`) || value.startsWith('~/')) {
    return join(homedir(), value.slice(2));
  }
  return value;
}

/** `EXAWATT_CLAUDE_PROJECTS_ROOT` mirrors the conversation-catalog override. */
export function defaultClaudeConsumptionRoot(
  env: Record<string, string | undefined> = process.env
): string {
  return env.EXAWATT_CLAUDE_PROJECTS_ROOT ?? join(homedir(), '.claude', 'projects');
}

/** `EXAWATT_CODEX_SESSIONS_ROOT` mirrors the conversation-catalog override. */
export function defaultCodexConsumptionRoot(
  env: Record<string, string | undefined> = process.env
): string {
  return env.EXAWATT_CODEX_SESSIONS_ROOT ?? join(homedir(), '.codex', 'sessions');
}

/**
 * Grok Build's corpus root.
 *
 * `GROK_HOME` is the harness's OWN override and is honored here, so an
 * operator who relocated their Grok state still sees their consumption.
 * Exawatt never SETS it: relocating the home moves auth, config, folder
 * trust, and the whole session corpus with it (ENG-003 S4).
 */
export function defaultGrokConsumptionRoot(
  env: Record<string, string | undefined> = process.env
): string {
  if (env.EXAWATT_GROK_SESSIONS_ROOT) return env.EXAWATT_GROK_SESSIONS_ROOT;
  if (env.GROK_HOME) return join(env.GROK_HOME, 'sessions');
  return join(homedir(), '.grok', 'sessions');
}
