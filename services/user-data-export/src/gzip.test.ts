import { describe, expect, it } from 'vitest';
import { uploadGzipStream } from './gzip';
import { isAllowedWebCallbackUrl, redirectTargetHost } from './worker';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
}

describe('uploadGzipStream', () => {
  it('flushes full parts periodically and one short final part', async () => {
    const values: Uint8Array[] = [];
    const parts = await uploadGzipStream({
      stream: new Blob([new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9])]).stream(),
      partBytes: 4,
      uploadPart: async (_partNumber, value) => {
        values.push(value.slice());
        return { etag: `etag-${values.length}` };
      },
    });

    expect(parts).toEqual([
      { partNumber: 1, etag: 'etag-1', sizeBytes: 4 },
      { partNumber: 2, etag: 'etag-2', sizeBytes: 4 },
      { partNumber: 3, etag: 'etag-3', sizeBytes: 1 },
    ]);
    expect(values).toEqual([
      new Uint8Array([1, 2, 3, 4]),
      new Uint8Array([5, 6, 7, 8]),
      new Uint8Array([9]),
    ]);
  });

  it('overlaps uploads up to default concurrency and orders results', async () => {
    const uploads: Array<{
      partNumber: number;
      value: Uint8Array;
      gate: Deferred<{ etag: string }>;
    }> = [];
    let active = 0;
    let maxActive = 0;
    const data = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);

    const pending = uploadGzipStream({
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(data);
          controller.close();
        },
      }),
      partBytes: 4,
      uploadPart: (partNumber, value) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        const gate = deferred<{ etag: string }>();
        uploads.push({ partNumber, value: value.slice(), gate });
        return gate.promise.then(part => {
          active -= 1;
          return part;
        });
      },
    });

    await flushMicrotasks();
    expect(uploads.map(upload => upload.partNumber)).toEqual([1, 2, 3]);
    expect(active).toBe(3);
    expect(maxActive).toBe(3);

    uploads[1].gate.resolve({ etag: 'etag-2' });
    await flushMicrotasks();
    expect(uploads.map(upload => upload.partNumber)).toEqual([1, 2, 3, 4]);
    expect(active).toBe(3);

    uploads[3].gate.resolve({ etag: 'etag-4' });
    uploads[2].gate.resolve({ etag: 'etag-3' });
    uploads[0].gate.resolve({ etag: 'etag-1' });

    await expect(pending).resolves.toEqual([
      { partNumber: 1, etag: 'etag-1', sizeBytes: 4 },
      { partNumber: 2, etag: 'etag-2', sizeBytes: 4 },
      { partNumber: 3, etag: 'etag-3', sizeBytes: 4 },
      { partNumber: 4, etag: 'etag-4', sizeBytes: 4 },
    ]);
    expect(maxActive).toBe(3);
    expect(uploads.map(upload => Array.from(upload.value))).toEqual([
      [1, 2, 3, 4],
      [5, 6, 7, 8],
      [9, 10, 11, 12],
      [13, 14, 15, 16],
    ]);
  });

  it('preserves strict serialization when maxConcurrency is 1', async () => {
    const uploads: Array<{ partNumber: number; gate: Deferred<{ etag: string }> }> = [];
    let active = 0;
    let maxActive = 0;
    const pending = uploadGzipStream({
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
          controller.close();
        },
      }),
      partBytes: 4,
      maxConcurrency: 1,
      uploadPart: partNumber => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        const gate = deferred<{ etag: string }>();
        uploads.push({ partNumber, gate });
        return gate.promise.then(part => {
          active -= 1;
          return part;
        });
      },
    });

    await flushMicrotasks();
    expect(uploads.map(upload => upload.partNumber)).toEqual([1]);
    expect(active).toBe(1);

    uploads[0].gate.resolve({ etag: 'etag-1' });
    await flushMicrotasks();
    expect(uploads.map(upload => upload.partNumber)).toEqual([1, 2]);
    expect(active).toBe(1);

    uploads[1].gate.resolve({ etag: 'etag-2' });
    await expect(pending).resolves.toEqual([
      { partNumber: 1, etag: 'etag-1', sizeBytes: 4 },
      { partNumber: 2, etag: 'etag-2', sizeBytes: 4 },
    ]);
    expect(maxActive).toBe(1);
  });

  it('cancels reader and drains in-flight uploads on upload failure', async () => {
    const uploads: Array<{ partNumber: number; gate: Deferred<{ etag: string }> }> = [];
    const error = new Error('upload failed');
    let cancelReason: unknown;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]));
      },
      cancel(reason) {
        cancelled = true;
        cancelReason = reason;
      },
    });

    const pending = uploadGzipStream({
      stream,
      partBytes: 4,
      maxConcurrency: 3,
      uploadPart: partNumber => {
        const gate = deferred<{ etag: string }>();
        uploads.push({ partNumber, gate });
        if (partNumber === 2) gate.reject(error);
        return gate.promise;
      },
    });

    let settled = false;
    let rejection: unknown;
    const result = pending.then(
      () => {
        settled = true;
      },
      (reason: unknown) => {
        settled = true;
        rejection = reason;
      }
    );

    await flushMicrotasks();
    expect(cancelled).toBe(true);
    expect(cancelReason).toBe(error);
    expect(uploads.map(upload => upload.partNumber)).toEqual([1, 2, 3]);
    expect(settled).toBe(false);

    uploads[0].gate.resolve({ etag: 'etag-1' });
    await flushMicrotasks();
    expect(settled).toBe(false);
    expect(uploads.map(upload => upload.partNumber)).toEqual([1, 2, 3]);

    uploads[2].gate.resolve({ etag: 'etag-3' });
    await result;
    expect(settled).toBe(true);
    expect(rejection).toBe(error);
    expect(stream.locked).toBe(false);
    expect(uploads.map(upload => upload.partNumber)).toEqual([1, 2, 3]);
  });

  it('rejects with a synchronous uploadPart error and cancels the stream', async () => {
    const error = new Error('sync upload failure');
    let calls = 0;
    let cancelReason: unknown;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(12));
      },
      cancel(reason) {
        cancelled = true;
        cancelReason = reason;
      },
    });

    await expect(
      uploadGzipStream({
        stream,
        partBytes: 4,
        uploadPart: () => {
          calls += 1;
          throw error;
        },
      })
    ).rejects.toBe(error);
    expect(calls).toBe(1);
    expect(cancelled).toBe(true);
    expect(cancelReason).toBe(error);
    expect(stream.locked).toBe(false);
  });

  it('drains in-flight uploads and preserves stream error first', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        controller = streamController;
      },
    });
    const streamError = new Error('stream aborted');
    const uploadGate = deferred<{ etag: string }>();
    let calls = 0;

    const pending = uploadGzipStream({
      stream,
      partBytes: 4,
      uploadPart: () => {
        calls += 1;
        return uploadGate.promise;
      },
    });

    let settled = false;
    let rejection: unknown;
    const result = pending.then(
      () => {
        settled = true;
      },
      (reason: unknown) => {
        settled = true;
        rejection = reason;
      }
    );

    controller.enqueue(new Uint8Array([1, 2, 3, 4]));
    await flushMicrotasks();
    expect(calls).toBe(1);

    controller.error(streamError);
    await flushMicrotasks();
    expect(settled).toBe(false);

    uploadGate.resolve({ etag: 'etag-1' });
    await result;
    expect(settled).toBe(true);
    expect(rejection).toBe(streamError);
    expect(stream.locked).toBe(false);
  });

  it('reuses a bounded set of part buffers across many parts and a short tail', async () => {
    const partBytes = 8;
    const partCount = 20;
    const tailBytes = 3;
    const source = new Uint8Array(partBytes * partCount + tailBytes);
    for (let i = 0; i < source.length; i += 1) source[i] = i % 251;

    const uploads: Array<{ partNumber: number; bytes: Uint8Array }> = [];
    const backingBuffers = new Set<ArrayBufferLike>();
    let active = 0;
    let maxActive = 0;

    const parts = await uploadGzipStream({
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          for (let offset = 0; offset < source.length; offset += 5) {
            controller.enqueue(source.slice(offset, offset + 5));
          }
          controller.close();
        },
      }),
      partBytes,
      maxConcurrency: 3,
      uploadPart: async (partNumber, value) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        backingBuffers.add(value.buffer);
        uploads.push({ partNumber, bytes: value.slice() });
        await Promise.resolve();
        active -= 1;
        return { etag: `etag-${partNumber}` };
      },
    });

    expect(parts).toHaveLength(21);
    expect(maxActive).toBeLessThanOrEqual(3);
    expect(backingBuffers.size).toBeLessThanOrEqual(3);
    expect(uploads.map(upload => upload.partNumber)).toEqual(
      Array.from({ length: 21 }, (_, i) => i + 1)
    );
    for (const upload of uploads) {
      const start = (upload.partNumber - 1) * partBytes;
      const end = upload.partNumber === 21 ? source.length : start + partBytes;
      expect(upload.bytes).toEqual(source.slice(start, end));
    }
  });

  it('reuses one backing buffer for serialized uploads including a short final part', async () => {
    const source = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    const backingBuffers = new Set<ArrayBufferLike>();
    const calls: Array<{
      partNumber: number;
      byteOffset: number;
      byteLength: number;
      bytes: Uint8Array;
    }> = [];

    const parts = await uploadGzipStream({
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(source.slice(0, 7));
          controller.enqueue(source.slice(7));
          controller.close();
        },
      }),
      partBytes: 4,
      maxConcurrency: 1,
      uploadPart: async (partNumber, value) => {
        backingBuffers.add(value.buffer);
        calls.push({
          partNumber,
          byteOffset: value.byteOffset,
          byteLength: value.byteLength,
          bytes: value.slice(),
        });
        await Promise.resolve();
        return { etag: `etag-${partNumber}` };
      },
    });

    expect(backingBuffers.size).toBe(1);
    expect(parts).toEqual([
      { partNumber: 1, etag: 'etag-1', sizeBytes: 4 },
      { partNumber: 2, etag: 'etag-2', sizeBytes: 4 },
      { partNumber: 3, etag: 'etag-3', sizeBytes: 4 },
      { partNumber: 4, etag: 'etag-4', sizeBytes: 1 },
    ]);
    expect(calls).toEqual([
      { partNumber: 1, byteOffset: 0, byteLength: 4, bytes: new Uint8Array([1, 2, 3, 4]) },
      { partNumber: 2, byteOffset: 0, byteLength: 4, bytes: new Uint8Array([5, 6, 7, 8]) },
      { partNumber: 3, byteOffset: 0, byteLength: 4, bytes: new Uint8Array([9, 10, 11, 12]) },
      { partNumber: 4, byteOffset: 0, byteLength: 1, bytes: new Uint8Array([13]) },
    ]);
  });

  it('holds distinct backing buffers for concurrent uploads and reuses a settled buffer', async () => {
    const source = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    const uploads: Array<{
      partNumber: number;
      buffer: ArrayBufferLike;
      bytes: Uint8Array;
      gate: Deferred<{ etag: string }>;
    }> = [];

    const pending = uploadGzipStream({
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(source);
          controller.close();
        },
      }),
      partBytes: 4,
      maxConcurrency: 3,
      uploadPart: (partNumber, value) => {
        const gate = deferred<{ etag: string }>();
        uploads.push({ partNumber, buffer: value.buffer, bytes: value.slice(), gate });
        return gate.promise;
      },
    });

    await flushMicrotasks();
    expect(uploads.map(upload => upload.partNumber)).toEqual([1, 2, 3]);
    expect(new Set(uploads.map(upload => upload.buffer)).size).toBe(3);
    expect(uploads.map(upload => Array.from(upload.bytes))).toEqual([
      [1, 2, 3, 4],
      [5, 6, 7, 8],
      [9, 10, 11, 12],
    ]);

    uploads[1].gate.resolve({ etag: 'etag-2' });
    await flushMicrotasks();
    expect(uploads.map(upload => upload.partNumber)).toEqual([1, 2, 3, 4]);
    expect(uploads[3].buffer).toBe(uploads[1].buffer);
    expect(uploads[3].buffer).not.toBe(uploads[0].buffer);
    expect(uploads[3].buffer).not.toBe(uploads[2].buffer);
    expect(Array.from(uploads[3].bytes)).toEqual([13, 14, 15, 16]);

    uploads[0].gate.resolve({ etag: 'etag-1' });
    uploads[2].gate.resolve({ etag: 'etag-3' });
    uploads[3].gate.resolve({ etag: 'etag-4' });
    await expect(pending).resolves.toEqual([
      { partNumber: 1, etag: 'etag-1', sizeBytes: 4 },
      { partNumber: 2, etag: 'etag-2', sizeBytes: 4 },
      { partNumber: 3, etag: 'etag-3', sizeBytes: 4 },
      { partNumber: 4, etag: 'etag-4', sizeBytes: 4 },
    ]);
  });

  it('rejects invalid partBytes and maxConcurrency values', async () => {
    const uploadPart = async () => ({ etag: 'etag' });
    for (const partBytes of [0, -1, 1.5, Number.NaN]) {
      await expect(
        uploadGzipStream({
          stream: new Blob([new Uint8Array([1])]).stream(),
          partBytes,
          uploadPart,
        })
      ).rejects.toBeInstanceOf(RangeError);
    }
    for (const maxConcurrency of [0, -1, 1.5, Number.NaN]) {
      await expect(
        uploadGzipStream({
          stream: new Blob([new Uint8Array([1])]).stream(),
          partBytes: 1,
          maxConcurrency,
          uploadPart,
        })
      ).rejects.toBeInstanceOf(RangeError);
    }
  });

  it('returns no parts for an empty stream and handles exact part multiples', async () => {
    let calls = 0;
    const empty = await uploadGzipStream({
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      }),
      partBytes: 4,
      uploadPart: async () => {
        calls += 1;
        return { etag: 'unused' };
      },
    });
    expect(empty).toEqual([]);
    expect(calls).toBe(0);

    const received: Uint8Array[] = [];
    const parts = await uploadGzipStream({
      stream: new Blob([new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])]).stream(),
      partBytes: 4,
      uploadPart: async (partNumber, value) => {
        received.push(value.slice());
        return { etag: `etag-${partNumber}` };
      },
    });
    expect(parts).toEqual([
      { partNumber: 1, etag: 'etag-1', sizeBytes: 4 },
      { partNumber: 2, etag: 'etag-2', sizeBytes: 4 },
    ]);
    expect(received).toEqual([new Uint8Array([1, 2, 3, 4]), new Uint8Array([5, 6, 7, 8])]);
  });

  it('allows HTTPS and loopback HTTP notification callbacks only', () => {
    expect(isAllowedWebCallbackUrl('https://api.kilo.ai')).toBe(true);
    expect(isAllowedWebCallbackUrl('http://localhost:3000')).toBe(true);
    expect(isAllowedWebCallbackUrl('http://127.0.0.1:3000')).toBe(true);
    expect(isAllowedWebCallbackUrl('https://example.com')).toBe(false);
    expect(isAllowedWebCallbackUrl('https://app.kilo.ai')).toBe(false);
    expect(isAllowedWebCallbackUrl('http://api.kilo.ai')).toBe(false);
    expect(isAllowedWebCallbackUrl('not-a-url')).toBe(false);
  });

  it('reports only the redirect target host, never its path or query', () => {
    const requestUrl = new URL('https://api.kilo.ai/api/internal/user-data-exports/ready');

    const crossOrigin = new Response(null, {
      status: 302,
      headers: { location: 'https://login.kilo.ai/auth?token=secret-value' },
    });
    expect(redirectTargetHost(crossOrigin, requestUrl)).toBe('login.kilo.ai');

    const relative = new Response(null, { status: 308, headers: { location: '/login?next=x' } });
    expect(redirectTargetHost(relative, requestUrl)).toBe('api.kilo.ai');

    const missing = new Response(null, { status: 302 });
    expect(redirectTargetHost(missing, requestUrl)).toBe('unknown');
  });
});
