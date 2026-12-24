/**
 * Reads a response body as text, up to `maxBytes`. Answers `null` for a larger body, which is
 * canceled as soon as the limit is known to be exceeded. A read failure rejects.
 *
 * A runtime that exposes no body stream has already buffered the reply, so there only the
 * encoded size of the text can be checked.
 */
export async function readBoundedResponseText(
  response: Response,
  maxBytes: number
): Promise<string | null> {
  const { body } = response;
  if (!body) {
    const text = await response.text();
    return new TextEncoder().encode(text).byteLength > maxBytes ? null : text;
  }
  if (Number(response.headers.get('content-length')) > maxBytes) {
    void body.cancel().catch(() => undefined);
    return null;
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      received += value.byteLength;
      if (received > maxBytes) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}
