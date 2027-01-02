/** Whether a declared Content-Length header is a finite number above `maxBytes`. */
export function exceedsDeclaredContentLength(
  headers: { get(name: string): string | null } | null | undefined,
  maxBytes: number
): boolean {
  const declared = headers?.get?.('content-length') ?? null;
  if (declared === null) return false;
  const declaredBytes = Number(declared);
  return Number.isFinite(declaredBytes) && declaredBytes > maxBytes;
}

export class NonByteStreamChunkError extends Error {
  override name = 'NonByteStreamChunkError';
  constructor() {
    super('Stream produced a chunk that is not a Uint8Array');
  }
}

type BoundedReaderRead =
  | { ok: true; bytes: Uint8Array<ArrayBuffer> }
  | { ok: false; reason: 'too_large' }
  | { ok: false; reason: 'error'; error: unknown };

/** Buffers a byte stream up to `maxBytes`, cancelling and releasing the reader on every path. */
export async function readBoundedReaderBytes(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
  signal?: AbortSignal
): Promise<BoundedReaderRead> {
  const cancel = (reason?: unknown) => reader.cancel(reason).catch(() => {});
  const onAbort = () => void cancel(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    if (signal?.aborted) {
      await cancel(signal.reason);
      return { ok: false, reason: 'error', error: signal.reason };
    }
    for (;;) {
      const { done, value } = await reader.read();
      if (signal?.aborted) {
        await cancel(signal.reason);
        return { ok: false, reason: 'error', error: signal.reason };
      }
      if (done) break;
      if (!(value instanceof Uint8Array)) {
        await cancel();
        return { ok: false, reason: 'error', error: new NonByteStreamChunkError() };
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await cancel();
        return { ok: false, reason: 'too_large' };
      }
      chunks.push(value);
    }
  } catch (error) {
    await cancel();
    return { ok: false, reason: 'error', error: signal?.aborted ? signal.reason : error };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}
