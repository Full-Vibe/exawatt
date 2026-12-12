import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChildFinishVerifier } from './child-census-verifier';

const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    roots.splice(0).map(root => fs.rm(root, { recursive: true }))
  );
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'exawatt-child-'));
  roots.push(root);
  const cwd = '/project/test';
  const parent = { harness: 'claude', harnessSessionId: 'parent', cwd };
  const directory = path.join(root, '-project-test', 'parent', 'subagents');
  await fs.mkdir(directory, { recursive: true });
  const base = path.join(directory, 'agent-first');
  const meta = base + '.meta.json';
  const transcript = base + '.jsonl';
  const child = { id: 'first', startedAt: 1000 };
  const end = {
    sessionId: 'parent',
    agentId: child.id,
    timestamp: new Date(2000).toISOString(),
    type: 'assistant',
    message: { stop_reason: 'end_turn', content: [{ type: 'text' }] },
  };
  const verify = createChildFinishVerifier({
    session: () => parent,
    claudeProjectsRoot: async () => root,
  });
  const writeLast = (line: unknown) =>
    fs.writeFile(transcript, JSON.stringify(line) + '\n');
  await writeLast(end);
  await fs.writeFile(meta, JSON.stringify({ finished: true }));
  return { verify, child, parent, end, writeLast, meta, transcript };
}

describe('Claude Code child completion evidence', () => {
  it('requires the completion mark and the matching final turn', async () => {
    const { verify, child, meta, transcript } = await fixture();
    await fs.appendFile(transcript, '{"type":"attachment"}\n');
    expect(await verify('S', child)).toEqual({ status: 'finished' });
    await fs.writeFile(meta, '{"finished":false}');
    expect(await verify('S', child)).toMatchObject({ status: 'unknown' });
    await fs.unlink(meta);
    expect(await verify('S', child)).toMatchObject({ status: 'unknown' });
  });

  it('declines a record from another conversation or child, a tool call or a damaged tail', async () => {
    const { verify, child, end, writeLast, transcript } = await fixture();
    for (const invalid of [
      { ...end, agentId: 'other' },
      { ...end, sessionId: 'other' },
      { ...end, message: { stop_reason: 'tool_use' } },
      { ...end, message: { ...end.message, content: [{ type: 'tool_use' }] } },
      { ...end, message: { stop_reason: 'end_turn' } },
      { ...end, type: 'user' },
    ]) {
      await writeLast(invalid);
      expect(await verify('S', child)).toMatchObject({ status: 'unknown' });
    }
    await writeLast(end);
    await fs.appendFile(transcript, '{"type":');
    expect(await verify('S', child)).toMatchObject({ status: 'unknown' });
  });

  it('never borrows a previous ending or an older finish mark after resume', async () => {
    const { verify, child, meta } = await fixture();
    expect(await verify('S', { ...child, startedAt: 2000 })).toMatchObject({
      status: 'unknown',
    });
    await fs.utimes(meta, new Date(1900), new Date(1900));
    expect(await verify('S', child)).toMatchObject({ status: 'unknown' });
  });

  it('requires a known source and safe exact ids', async () => {
    const { verify, child, parent } = await fixture();
    expect(await verify('S', { ...child, id: '../first' })).toMatchObject({
      status: 'unknown',
    });
    parent.harness = 'codex';
    expect(await verify('S', child)).toMatchObject({ status: 'unknown' });
  });

  it('bounds a hung source read without turning it into a completion', async () => {
    vi.useFakeTimers();
    const verify = createChildFinishVerifier({
      session: () => ({
        harness: 'claude',
        harnessSessionId: 'parent',
        cwd: '/',
      }),
      claudeProjectsRoot: () => new Promise(() => {}),
      deadlineMs: 100,
    });
    const answer = verify('S', { id: 'first', startedAt: 1 });
    await vi.advanceTimersByTimeAsync(100);
    expect(await answer).toEqual({ status: 'unknown', reason: 'timed-out' });
  });
});
