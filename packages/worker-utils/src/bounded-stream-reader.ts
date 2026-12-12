export type BoundedStreamReadResult =
  | { ok: true; bytes: Uint8Array<ArrayBuffer> }
  | { ok: false; reason: 'too_large' };

/** Options of `readBoundedBody`: an abort signal, and one deadline for the whole read. */
export type BoundedBodyReadOptions = {
  signal?: AbortSignal;
  deadlineMs?: number;
};

/** Why a bounded body read stopped without its bytes. */
export type BoundedBodyReadResult =
  | { ok: true; bytes: Uint8Array<ArrayBuffer> }
  | { ok: false; reason: 'too_large' | 'timeout' | 'aborted' | 'failed' };

type InternalReadResult = BoundedBodyReadResult | { ok: false; reason: 'failed'; error: unknown };

/**
 * Reads a byte stream to its cap. This is the throwing form the existing callers were built on:
 * a read failure (including a non-byte chunk) rejects with the original error, and an overflow
 * answers `too_large`. The lock is always released, and an overflowing stream is cancelled
 * without waiting for that cancellation to settle.
 */
export async function readBoundedStream(
  stream: ReadableStream<unknown>,
  declaredBytes: number
): Promise<BoundedStreamReadResult> {
  const result = await readBounded(stream, declaredBytes, undefined);
  if (result.ok) return result;
  if (result.reason === 'failed' && 'error' in result) throw result.error;
  // Without options the only failure left is `too_large`.
  return { ok: false, reason: 'too_large' };
}

/**
 * Reads a byte stream to its cap without ever rejecting: an overflow, one deadline for the
 * whole read (`deadlineMs`, a single timer, never per chunk), an aborting `signal`, and a read
 * failure each answer their `reason` and cancel the stream; the lock is always released.
 */
export async function readBoundedBody(
  stream: ReadableStream<unknown>,
  maxBytes: number,
  options?: BoundedBodyReadOptions
): Promise<BoundedBodyReadResult> {
  const result = await readBounded(stream, maxBytes, options);
  return result.ok || result.reason !== 'failed' ? result : { ok: false, reason: 'failed' };
}

async function readBounded(
  stream: ReadableStream<unknown>,
  maxBytes: number,
  options: BoundedBodyReadOptions | undefined
): Promise<InternalReadResult> {
  let reader: ReadableStreamDefaultReader<unknown> | undefined;
  const interrupted = Promise.withResolvers<'timeout' | 'aborted'>();
  const onAbort = () => interrupted.resolve('aborted');
  options?.signal?.addEventListener('abort', onAbort, { once: true });
  const handle =
    options?.deadlineMs === undefined
      ? undefined
      : setTimeout(() => interrupted.resolve('timeout'), options.deadlineMs);

  try {
    reader = stream.getReader();
    if (options?.signal?.aborted === true) {
      void cancelReader(reader);
      return { ok: false, reason: 'aborted' };
    }
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    while (true) {
      const outcome = await Promise.race([
        reader.read().then(
          value => ({ kind: 'read' as const, value }),
          (error: unknown) => ({ kind: 'error' as const, error })
        ),
        interrupted.promise.then(reason => ({ kind: 'interrupted' as const, reason })),
      ]);
      if (outcome.kind === 'interrupted') {
        void cancelReader(reader);
        return { ok: false, reason: outcome.reason };
      }
      if (outcome.kind === 'error') return { ok: false, reason: 'failed', error: outcome.error };
      if (outcome.value.done) {
        const bytes = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return { ok: true, bytes };
      }
      if (!(outcome.value.value instanceof Uint8Array)) {
        return {
          ok: false,
          reason: 'failed',
          error: new TypeError('Expected a byte stream'),
        };
      }

      totalBytes += outcome.value.value.byteLength;
      if (totalBytes > maxBytes) {
        void cancelReader(reader);
        return { ok: false, reason: 'too_large' };
      }
      chunks.push(outcome.value.value);
    }
  } catch (error) {
    return { ok: false, reason: 'failed', error };
  } finally {
    clearTimeout(handle);
    options?.signal?.removeEventListener('abort', onAbort);
    reader?.releaseLock();
  }
}

async function cancelReader(reader: ReadableStreamDefaultReader<unknown>): Promise<void> {
  try {
    await reader.cancel('stream exceeded ingest byte limit');
  } catch (error) {
    // Do not log arbitrary error names or messages from the stream source.
    console.warn('bounded stream cancellation failed', {
      error_name: error instanceof Error ? 'Error' : typeof error,
    });
  }
}
