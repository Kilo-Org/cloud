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

/** Thrown when a stream yields a chunk that is not a byte array. */
export class NonByteStreamChunkError extends TypeError {
  constructor() {
    super('Expected a byte stream');
    this.name = 'NonByteStreamChunkError';
  }
}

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

const MAX_TIMER_DELAY_MS = 2_147_483_647;

async function readBounded(
  stream: ReadableStream<unknown>,
  maxBytes: number,
  options: BoundedBodyReadOptions | undefined
): Promise<InternalReadResult> {
  const deadlineMs = options?.deadlineMs;
  const deadlineAt =
    deadlineMs === undefined || deadlineMs === Number.POSITIVE_INFINITY
      ? undefined
      : Number.isFinite(deadlineMs)
        ? performance.now() + deadlineMs
        : performance.now();
  let reader: ReadableStreamDefaultReader<unknown>;
  try {
    reader = stream.getReader();
  } catch (error) {
    return { ok: false, reason: 'failed', error };
  }

  let interruptedReason: 'timeout' | 'aborted' | null = null;
  const interrupt = (reason: 'timeout' | 'aborted') => {
    if (interruptedReason !== null) return;
    interruptedReason = reason;
    // Cancelling resolves or rejects a pending read independently of the cleanup promise.
    void cancelReader(
      reader,
      reason === 'timeout' ? 'stream read timed out' : 'stream read aborted'
    );
  };
  const onAbort = () => interrupt('aborted');
  const signal = options?.signal;
  signal?.addEventListener('abort', onAbort, { once: true });
  let handle: ReturnType<typeof setTimeout> | undefined;
  const armDeadlineTimer = () => {
    if (deadlineAt === undefined || interruptedReason !== null) return;
    const remaining = deadlineAt - performance.now();
    if (remaining <= 0) {
      interrupt('timeout');
      return;
    }
    handle = setTimeout(
      () => {
        handle = undefined;
        if (performance.now() >= deadlineAt) interrupt('timeout');
        else armDeadlineTimer();
      },
      Math.min(remaining, MAX_TIMER_DELAY_MS)
    );
  };
  armDeadlineTimer();

  try {
    if (signal?.aborted === true) {
      onAbort();
      return { ok: false, reason: 'aborted' };
    }
    if (interruptedReason !== null) return { ok: false, reason: interruptedReason };
    if (deadlineAt !== undefined && performance.now() >= deadlineAt) {
      interrupt('timeout');
      return { ok: false, reason: 'timeout' };
    }
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    while (true) {
      if (signal?.aborted) {
        onAbort();
        return { ok: false, reason: 'aborted' };
      }
      if (deadlineAt !== undefined && performance.now() >= deadlineAt) {
        interrupt('timeout');
        return { ok: false, reason: 'timeout' };
      }
      const { done, value } = await reader.read();
      if (interruptedReason !== null) return { ok: false, reason: interruptedReason };
      if (signal?.aborted) {
        onAbort();
        return { ok: false, reason: 'aborted' };
      }
      if (deadlineAt !== undefined && performance.now() >= deadlineAt) {
        interrupt('timeout');
        return { ok: false, reason: 'timeout' };
      }
      if (done) {
        const bytes = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return { ok: true, bytes };
      }
      if (!(value instanceof Uint8Array)) {
        void cancelReader(reader, 'stream yielded non-byte chunk');
        return { ok: false, reason: 'failed', error: new NonByteStreamChunkError() };
      }

      if (value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        void cancelReader(reader, 'stream exceeded ingest byte limit');
        return { ok: false, reason: 'too_large' };
      }
      chunks.push(value);
    }
  } catch (error) {
    if (interruptedReason !== null) return { ok: false, reason: interruptedReason };
    return { ok: false, reason: 'failed', error };
  } finally {
    clearTimeout(handle);
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

async function cancelReader(
  reader: ReadableStreamDefaultReader<unknown>,
  reason: string
): Promise<void> {
  try {
    await reader.cancel(reason);
  } catch (error) {
    // Do not log arbitrary error names or messages from the stream source.
    console.warn('bounded stream cancellation failed', {
      error_name: error instanceof Error ? 'Error' : typeof error,
    });
  }
}
