import { expect, it, vi } from 'vitest';
import { onRequestError } from './instrumentation';

it('keeps redirect destinations, cookies and raw errors out of server diagnostics', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await onRequestError(
      Object.assign(new Error('private-text'), {
        digest: 'NEXT_REDIRECT;/target?private-token;',
      }),
      {
        path: '/target?private-token',
        headers: { cookie: 'private-cookie' },
        method: 'GET',
      },
      {
        routerKind: 'App Router',
        routeType: 'render',
        routePath: '/target',
        revalidateReason: undefined,
      }
    );
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-');
  } finally {
    log.mockRestore();
  }
});
