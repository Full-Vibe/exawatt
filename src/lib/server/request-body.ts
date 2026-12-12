export class RequestBodyTooLargeError extends Error {}

/** Stop consuming an untrusted streamed body as soon as its byte budget is hit. */
export async function readBoundedRequestBody(
  request: Request,
  maxBytes: number,
  signal?: AbortSignal
): Promise<string> {
  signal?.throwIfAborted();
  const declaredLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new RequestBodyTooLargeError('Request is too large');
  }
  if (!request.body) return '';
  const reader = request.body.getReader();
  const cancel = () => {
    // A non-cooperating sender cannot hold up the size or deadline verdict.
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        cancel();
        throw new RequestBodyTooLargeError('Request is too large');
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}
