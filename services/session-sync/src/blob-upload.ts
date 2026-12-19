import { fail, ok, type Result, type SyncError } from './protocol';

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

/**
 * Streams a request body into R2 without buffering it. The stream counts each
 * chunk; a wrong length or a missed deadline errors the stream before it ends,
 * so R2 never stores the object. R2 checks the declared SHA-256 natively.
 */
export async function uploadBlob(
  bucket: R2Bucket,
  target: { key: string; deadline: number },
  body: ReadableStream<Uint8Array>,
  hash: string,
  bytes: number
): Promise<Result<null>> {
  let received = 0;
  let failure: SyncError | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const verify = new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      timer = setTimeout(
        () => {
          failure = { code: 'upload_timeout', message: 'The upload did not finish in time' };
          controller.error(new Error(failure.message));
        },
        Math.max(0, target.deadline - Date.now())
      );
    },
    transform(chunk, controller) {
      received += chunk.byteLength;
      if (received > bytes) {
        failure = { code: 'invalid_request', message: 'The body is longer than Content-Length' };
        throw new Error(failure.message);
      }
      controller.enqueue(chunk);
    },
    flush() {
      clearTimeout(timer);
      if (received !== bytes) {
        failure = { code: 'invalid_request', message: 'The body is shorter than Content-Length' };
        throw new Error(failure.message);
      }
    },
  });

  try {
    await bucket.put(
      target.key,
      body.pipeThrough(verify).pipeThrough(new FixedLengthStream(bytes)),
      { sha256: hash, httpMetadata: { contentType: 'application/octet-stream' } }
    );
    return ok(null);
  } catch (error) {
    if (failure) return fail(failure.code, failure.message);
    if (isR2ChecksumMismatch(error)) {
      return fail('blob_hash_mismatch', CHECKSUM_MISMATCH_MESSAGE);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
