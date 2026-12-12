import { describe, expect, it } from 'vitest';
import {
  readBoundedRequestBody,
  RequestBodyTooLargeError,
} from './request-body';

describe('readBoundedRequestBody', () => {
  it('stops reading a streamed request once its byte budget is exceeded', async () => {
    const request = new Request('https://example.test/thing', {
      method: 'POST',
      // 16 bytes of UTF-8 in 8 characters: the budget counts bytes.
      body: 'é'.repeat(8),
    });

    await expect(readBoundedRequestBody(request, 10)).rejects.toBeInstanceOf(
      RequestBodyTooLargeError
    );
  });

  it('refuses a declared length over the budget without reading', async () => {
    const request = new Request('https://example.test/thing', {
      method: 'POST',
      headers: { 'content-length': '5000' },
      body: 'small',
    });

    await expect(readBoundedRequestBody(request, 10)).rejects.toBeInstanceOf(
      RequestBodyTooLargeError
    );
    expect(request.bodyUsed).toBe(false);
  });

  it('returns a body within the budget', async () => {
    const request = new Request('https://example.test/thing', {
      method: 'POST',
      body: 'héllo',
    });

    await expect(readBoundedRequestBody(request, 10)).resolves.toBe('héllo');
  });
});
