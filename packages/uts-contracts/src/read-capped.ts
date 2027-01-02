/**
 * The body of `response`, at most `limit` bytes. A longer body cancels the stream and throws
 * before the rest arrives, so a misbehaving peer cannot make the reader buffer an unbounded body.
 * Empty chunks are skipped, and bytes are copied into bounded slabs (each filled before the next
 * starts) so a peer sending many tiny chunks cannot retain one heap object per chunk far above
 * the byte cap. The reader is always released in `finally`.
 */
const SLAB_BYTES = 64 * 1024;

export type CappedReadFailureReason = 'too_large' | 'invalid_chunk';

/** A capped read failed because the body was too large or produced a non-byte chunk. */
export class CappedReadError extends Error {
  override name = 'CappedReadError';
  readonly reason: CappedReadFailureReason;

  constructor(reason: CappedReadFailureReason, message: string) {
    super(message);
    this.reason = reason;
  }
}

export async function readCapped(
  response: Response,
  limit: number,
  signal?: AbortSignal
): Promise<Uint8Array<ArrayBuffer>> {
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const cancelOnAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal?.aborted) cancelOnAbort();
  else signal?.addEventListener('abort', cancelOnAbort, { once: true });
  const slabs: { bytes: Uint8Array<ArrayBuffer>; used: number }[] = [];
  let size = 0;
  try {
    for (;;) {
      if (signal?.aborted) throw new Error('response body read aborted');
      const { done, value } = await reader.read();
      if (signal?.aborted) throw new Error('response body read aborted');
      if (done) break;
      const chunk: unknown = value;
      if (!(chunk instanceof Uint8Array)) {
        throw new CappedReadError(
          'invalid_chunk',
          'Stream produced a chunk that is not a Uint8Array'
        );
      }
      if (chunk.byteLength === 0) continue;
      size += chunk.byteLength;
      if (size > limit) {
        throw new CappedReadError('too_large', `response body exceeds ${limit} bytes`);
      }
      let offset = 0;
      while (offset < chunk.byteLength) {
        let slab = slabs[slabs.length - 1];
        if (slab === undefined || slab.used === slab.bytes.byteLength) {
          slab = { bytes: new Uint8Array(Math.min(SLAB_BYTES, limit)), used: 0 };
          slabs.push(slab);
        }
        const count = Math.min(slab.bytes.byteLength - slab.used, chunk.byteLength - offset);
        slab.bytes.set(chunk.subarray(offset, offset + count), slab.used);
        slab.used += count;
        offset += count;
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancelOnAbort);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const slab of slabs) {
    bytes.set(slab.bytes.subarray(0, slab.used), offset);
    offset += slab.used;
  }
  return bytes;
}
