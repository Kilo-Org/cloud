export type UploadedGzipPart = { partNumber: number; etag: string; sizeBytes: number };

export const DEFAULT_UPLOAD_CONCURRENCY = 3;

export async function uploadGzipStream(input: {
  stream: ReadableStream<Uint8Array>;
  partBytes: number;
  maxConcurrency?: number;
  uploadPart: (partNumber: number, value: Uint8Array) => Promise<{ etag: string }>;
}): Promise<UploadedGzipPart[]> {
  const partBytes = input.partBytes;
  const maxConcurrency = input.maxConcurrency ?? DEFAULT_UPLOAD_CONCURRENCY;
  if (!Number.isInteger(partBytes) || partBytes <= 0) {
    throw new RangeError(`partBytes must be a positive integer, received ${partBytes}`);
  }
  if (!Number.isInteger(maxConcurrency) || maxConcurrency <= 0) {
    throw new RangeError(`maxConcurrency must be a positive integer, received ${maxConcurrency}`);
  }

  const reader = input.stream.getReader();
  const uploaded: UploadedGzipPart[] = [];
  const inFlight = new Set<Promise<void>>();
  const freeBuffers: Uint8Array[] = [];
  let partNumber = 1;
  let buffer: Uint8Array | null = null;
  let used = 0;
  let hasError = false;
  let firstError: unknown;
  let uploadFailed = false;
  const cancellation: { promise: Promise<void> | null } = { promise: null };

  const failUpload = (error: unknown) => {
    if (uploadFailed) return;
    uploadFailed = true;
    if (!hasError) {
      hasError = true;
      firstError = error;
    }
    try {
      cancellation.promise = Promise.resolve(reader.cancel(error)).catch(() => {});
    } catch {
      cancellation.promise = null;
    }
  };

  const startUpload = (
    number: number,
    value: Uint8Array,
    sizeBytes: number,
    backingBuffer: Uint8Array
  ) => {
    let resolveTracked!: () => void;
    const tracked = new Promise<void>(resolve => {
      resolveTracked = resolve;
    });
    inFlight.add(tracked);
    const settle = () => {
      if (!hasError && freeBuffers.length < maxConcurrency) freeBuffers.push(backingBuffer);
      inFlight.delete(tracked);
      resolveTracked();
    };
    try {
      void Promise.resolve(input.uploadPart(number, value)).then(
        part => {
          uploaded.push({ partNumber: number, etag: part.etag, sizeBytes });
          settle();
        },
        (error: unknown) => {
          failUpload(error);
          settle();
        }
      );
    } catch (error) {
      failUpload(error);
      settle();
    }
  };

  const waitForSlot = async () => {
    while (inFlight.size >= maxConcurrency && !hasError) {
      await Promise.race(inFlight);
    }
  };

  try {
    try {
      while (!hasError) {
        const result = await reader.read();
        if (hasError) break;
        if (result.done) break;

        const chunk = result.value;
        let offset = 0;
        while (offset < chunk.byteLength && !hasError) {
          if (buffer === null) {
            if (inFlight.size >= maxConcurrency) await waitForSlot();
            if (hasError) break;
            buffer = freeBuffers.pop() ?? new Uint8Array(partBytes);
          }
          const length = Math.min(partBytes - used, chunk.byteLength - offset);
          buffer.set(chunk.subarray(offset, offset + length), used);
          used += length;
          offset += length;
          if (used === partBytes) {
            const value = buffer;
            buffer = null;
            used = 0;
            startUpload(partNumber, value, partBytes, value);
            partNumber += 1;
          }
        }
      }

      if (!hasError && used > 0 && buffer !== null) {
        const sizeBytes = used;
        const backingBuffer = buffer;
        const value = backingBuffer.subarray(0, sizeBytes);
        buffer = null;
        used = 0;
        startUpload(partNumber, value, sizeBytes, backingBuffer);
        partNumber += 1;
      }
    } catch (error) {
      if (!hasError) {
        hasError = true;
        firstError = error;
      }
    }

    buffer = null;
    freeBuffers.length = 0;
    while (inFlight.size > 0) {
      await Promise.all(inFlight);
    }
    if (cancellation.promise !== null) await cancellation.promise;
    if (hasError) throw firstError;
  } finally {
    reader.releaseLock();
  }

  uploaded.sort((a, b) => a.partNumber - b.partNumber);
  return uploaded;
}
