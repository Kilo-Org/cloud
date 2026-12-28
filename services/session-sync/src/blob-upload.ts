import { toHex } from './hex';
import { fail, ok, type Result, type SyncError } from './protocol';

/** Metadata of an object R2 verified and stored during `put`. */
export type UploadedBlob = { key: string; size: number; sha256?: string };

function hexSha256(value: unknown): string | undefined {
  if (value instanceof ArrayBuffer) {
    return value.byteLength === 32 ? toHex(value) : undefined;
  }
  if (!ArrayBuffer.isView(value) || value.byteLength !== 32) return undefined;
  const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return toHex(copy);
}

function uploadedBlobFrom(value: unknown): UploadedBlob | null {
  if (typeof value !== 'object' || value === null) return null;
  const { key, size, checksums } = value as {
    key?: unknown;
    size?: unknown;
    checksums?: { sha256?: unknown };
  };
  if (typeof key !== 'string' || typeof size !== 'number' || !Number.isInteger(size) || size < 0) {
    return null;
  }
  const sha256 = hexSha256(checksums?.sha256);
  return sha256 === undefined ? { key, size } : { key, size, sha256 };
}

const CHECKSUM_MISMATCH_MESSAGE = 'The body does not match its SHA-256 hash';

/** R2 reports a rejected native SHA-256 check as code 10037 or a checksum mismatch error. */
function isR2ChecksumMismatch(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (code === 10037 || code === '10037') return true;
  return (
    typeof message === 'string' &&
    /(?:(?:sha-?256|checksum).*(?:mismatch|did not match|does not match)|(?:mismatch|did not match|does not match).*(?:sha-?256|checksum))/i.test(
      message
    )
  );
}

const UPLOAD_TIMEOUT_MESSAGE = 'The upload did not finish in time';

/**
 * Streams a request body into R2 without buffering it. The stream counts each
 * chunk; a wrong length errors the stream before it ends, so R2 never stores
 * the object. The upload deadline stays active through the object-store commit:
 * a stalled PUT is aborted and reported immediately, while any late commit is
 * deleted so the object cannot outlive its reservation. R2 checks the declared
 * SHA-256 natively.
 */
export async function uploadBlob(
  bucket: R2Bucket,
  target: { key: string; deadline: number },
  body: ReadableStream<Uint8Array>,
  hash: string,
  bytes: number,
  waitUntil?: (promise: Promise<unknown>) => void
): Promise<Result<UploadedBlob | null>> {
  const remaining = target.deadline - Date.now();
  if (remaining <= 0) {
    return fail('upload_timeout', UPLOAD_TIMEOUT_MESSAGE);
  }

  let received = 0;
  let failure: SyncError | undefined;
  let timedOut = false;

  const verify = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength;
      if (received > bytes) {
        failure = { code: 'invalid_request', message: 'The body is longer than Content-Length' };
        throw new Error(failure.message);
      }
      controller.enqueue(chunk);
    },
    flush() {
      if (received !== bytes) {
        failure = { code: 'invalid_request', message: 'The body is shorter than Content-Length' };
        throw new Error(failure.message);
      }
    },
  });

  const abort = new AbortController();
  const timeout = Promise.withResolvers<void>();
  const reader = body.getReader();
  const fixed = new FixedLengthStream(bytes);
  const stream = verify.readable.pipeThrough(fixed, { signal: abort.signal });
  const verifyWriter = verify.writable.getWriter();
  const stop = (reason: unknown) => {
    abort.abort(reason);
    void reader.cancel(reason).catch(() => {});
    void verifyWriter.abort(reason).catch(() => {});
  };

  const timer = setTimeout(() => {
    timedOut = true;
    failure = { code: 'upload_timeout', message: UPLOAD_TIMEOUT_MESSAGE };
    stop(new Error(UPLOAD_TIMEOUT_MESSAGE));
    timeout.resolve();
  }, remaining);

  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (timedOut) return;
        if (done) {
          await verifyWriter.close();
          return;
        }
        await verifyWriter.write(value);
      }
    } catch (error) {
      if (timedOut || failure !== undefined) {
        if (!timedOut) void reader.cancel(error).catch(() => {});
        return;
      }
      void reader.cancel(error).catch(() => {});
      await verifyWriter.abort(error).catch(() => {});
    }
  })();
  void pump.catch(() => {});

  const deleteLateObject = async (): Promise<void> => {
    try {
      await bucket.delete(target.key);
    } catch {
      // Preserve the timeout result; the reservation sweep is the backstop.
    }
  };

  try {
    let put: Promise<unknown>;
    try {
      put = Promise.resolve(
        bucket.put(target.key, stream, {
          sha256: hash,
          httpMetadata: { contentType: 'application/octet-stream' },
        })
      );
    } catch (error) {
      put = Promise.reject(error);
    }

    const settled = put.then(
      object => ({ ok: true as const, object }),
      (error: unknown) => ({ ok: false as const, error })
    );

    const outcome = await Promise.race([
      settled.then(result => ({ kind: 'put' as const, result })),
      timeout.promise.then(() => ({ kind: 'timeout' as const })),
    ]);

    if (outcome.kind === 'timeout') {
      const cleanup = settled.then(async result => {
        if (!result.ok) return;
        await deleteLateObject();
      });
      if (waitUntil) waitUntil(cleanup);
      else void cleanup;
      return fail('upload_timeout', UPLOAD_TIMEOUT_MESSAGE);
    }

    const result = outcome.result;
    if (result.ok) {
      if (timedOut || Date.now() >= target.deadline) {
        clearTimeout(timer);
        stop(new Error(UPLOAD_TIMEOUT_MESSAGE));
        const cleanup = deleteLateObject();
        if (waitUntil) waitUntil(cleanup);
        else await cleanup;
        return fail('upload_timeout', UPLOAD_TIMEOUT_MESSAGE);
      }
      return ok(uploadedBlobFrom(result.object));
    }

    stop(result.error);
    if (timedOut) return fail('upload_timeout', UPLOAD_TIMEOUT_MESSAGE);
    if (failure) return fail(failure.code, failure.message);
    if (isR2ChecksumMismatch(result.error)) {
      return fail('blob_hash_mismatch', CHECKSUM_MISMATCH_MESSAGE);
    }
    throw result.error;
  } finally {
    clearTimeout(timer);
  }
}
