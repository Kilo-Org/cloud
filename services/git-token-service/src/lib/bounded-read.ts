export class ResponseTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`response body exceeds ${maxBytes} bytes`);
    this.name = 'ResponseTooLargeError';
  }
}

export async function readBoundedBytes(
  stream: ReadableStream<unknown>,
  maxBytes: number
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) {
        throw new TypeError('bounded read received a non-Uint8Array chunk');
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // The bounded read still fails closed if cancellation itself fails.
        }
        throw new ResponseTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function parseBufferedJsonBody(
  contentType: string | undefined,
  body: Uint8Array | undefined,
  maxBytes: number,
  expectedContentType = 'application/json'
): { ok: true; value: unknown } | { ok: false; reason: 'missing_body' | 'invalid_request' } {
  if (!body || body.byteLength === 0) {
    return { ok: false, reason: 'missing_body' };
  }
  if (
    contentType?.split(';', 1)[0].trim().toLowerCase() !== expectedContentType ||
    body.byteLength > maxBytes
  ) {
    return { ok: false, reason: 'invalid_request' };
  }
  try {
    return { ok: true, value: JSON.parse(strictUtf8Decoder.decode(body)) };
  } catch {
    return { ok: false, reason: 'invalid_request' };
  }
}

export async function readBoundedJsonBody(
  stream: ReadableStream<unknown>,
  maxBytes: number
): Promise<unknown> {
  const body = await readBoundedBytes(stream, maxBytes);
  return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(body));
}
