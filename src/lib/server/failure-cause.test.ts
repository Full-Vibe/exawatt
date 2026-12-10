import { describe, expect, it } from 'vitest';
import { failureCause } from './failure-cause';
import { backendReply, supabaseBackend } from './supabase-backend.test-support';

describe('failureCause', () => {
  it('names a database timeout that postgrest-js reports as a plain object', async () => {
    const backend = supabaseBackend().rest('GET', 'things', () =>
      backendReply.timeout()
    );

    const { error } = await backend.client().from('things').select('id');

    expect(error).not.toBeInstanceOf(Error);
    expect(error).toMatchObject({ code: '' });
    expect(failureCause(error)).toBe('timeout');
  });

  it('names an unreachable database and an aborted call', async () => {
    const backend = supabaseBackend()
      .rest('GET', 'things', () => backendReply.unreachable())
      .rpc('slow', call => backendReply.hang(call));
    const deadline = new AbortController();
    const client = backend.client({ signal: deadline.signal });

    const unreachable = await client.from('things').select('id');
    const pending = client.rpc('slow');
    deadline.abort(new DOMException('gone', 'AbortError'));

    expect(failureCause(unreachable.error)).toBe('network');
    expect(failureCause((await pending).error)).toBe('aborted');
  });

  it('keeps a SQLSTATE and a PostgREST code, and nothing else from the error', async () => {
    const backend = supabaseBackend()
      .rest('POST', 'things', () =>
        backendReply.postgresError('42501', 'private row text', 403)
      )
      .rpc('missing', () =>
        backendReply.postgresError('PGRST202', 'private hint', 404)
      );
    const client = backend.client();

    const refused = await client.from('things').insert({ a: 1 });
    const missing = await client.rpc('missing');

    expect(failureCause(refused.error)).toBe('42501');
    expect(failureCause(missing.error)).toBe('PGRST202');
  });

  it('names a storage failure by its transport cause or HTTP status', async () => {
    const backend = supabaseBackend()
      .objects('POST', 'bucket', () => backendReply.timeout())
      .objects('GET', 'bucket', () =>
        backendReply.storageError(404, 'Object not found')
      );
    const bucket = backend.client().storage.from('bucket');

    const upload = await bucket.upload('a/b.png', new Uint8Array([1]));
    const download = await bucket.download('a/b.png');

    expect(failureCause(upload.error)).toBe('timeout');
    expect(failureCause(download.error)).toMatch(/^http_4\d\d$/);
  });

  it('never echoes text it was handed', () => {
    expect(failureCause(new Error('token=secret'))).toBe('unknown');
    expect(failureCause({ code: 'secret words', message: 'secret' })).toBe(
      'unknown'
    );
    expect(failureCause('secret')).toBe('unknown');
    expect(failureCause(null)).toBe('unknown');
  });
});
