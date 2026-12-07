/**
 * The body as UTF-8 text, read chunk by chunk with a byte count: null as soon as the count passes
 * `max`, after the rest of the stream is cancelled, so a body without a `Content-Length` (or with
 * a false one) is never held whole in memory.
 */
export async function readBoundedText(
  body: ReadableStream<Uint8Array> | null,
  max: number,
  signal?: AbortSignal
): Promise<string | null> {
  if (body === null) return '';
  signal?.throwIfAborted();
  const reader = body.getReader();
  const cancel = () => void reader.cancel().catch(() => undefined);
  signal?.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      signal?.throwIfAborted();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > max) {
        cancel();
        return null;
      }
      chunks.push(chunk.value);
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
