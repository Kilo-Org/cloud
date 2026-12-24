import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FixedLengthStreamStub } from '../../test/stubs/fixed-length-stream.js';
import {
  BoundedBodyReadError,
  declaredLength,
  mediaType,
  readBoundedBytes,
  readBoundedBytesResult,
  streamToBucket,
} from './sandbox-transfer-http.js';

beforeAll(() => {
  vi.stubGlobal('FixedLengthStream', FixedLengthStreamStub);
});
afterAll(() => {
  vi.unstubAllGlobals();
});

describe('sandbox transfer HTTP helpers', () => {
  it('parses declared lengths and media types strictly', () => {
    expect(declaredLength(undefined)).toBeUndefined();
    expect(declaredLength('0')).toBe(0);
    expect(declaredLength('42')).toBe(42);
    expect(declaredLength('-1')).toBe('invalid');
    expect(declaredLength('1.5')).toBe('invalid');
    expect(mediaType(undefined)).toBeUndefined();
    expect(mediaType('application/json; charset=utf-8')).toBe('application/json');
  });

  it('buffers only up to the byte cap', async () => {
    const request = new Request('http://worker.test', {
      method: 'PUT',
      body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(await readBoundedBytes(request, 4)).toEqual(new Uint8Array([1, 2, 3, 4]));

    const tooLarge = new Request('http://worker.test', {
      method: 'PUT',
      body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(await readBoundedBytes(tooLarge, 3)).toBeUndefined();
  });

  it('copies one-byte chunks into the result without retaining them', async () => {
    const total = 40_000;
    // The sender reuses one backing buffer, so a retained chunk would read back its last value.
    const shared = new Uint8Array(1);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (sent === total) return controller.close();
          shared[0] = sent % 251;
          sent += 1;
          controller.enqueue(shared);
        },
      },
      { highWaterMark: 0 }
    );
    const read = await readBoundedBytes({ body } as unknown as Request, total);
    expect(read).toEqual(Uint8Array.from({ length: total }, (_, index) => index % 251));
  });

  it('requires a Content-Length before streaming to R2', async () => {
    const put = vi.fn();
    const bucket = { put } as unknown as R2Bucket;
    expect(
      await streamToBucket(
        bucket,
        'key',
        { headers: new Headers(), body: null } as unknown as Request,
        {
          maxBytes: 10,
          sha256: 'a'.repeat(64),
          contentType: 'application/octet-stream',
        }
      )
    ).toEqual({ status: 'missing_length' });
    expect(put).not.toHaveBeenCalled();
  });

  it('rejects invalid and oversized lengths without reading the body', async () => {
    const put = vi.fn();
    const bucket = { put } as unknown as R2Bucket;
    expect(
      await streamToBucket(
        bucket,
        'key',
        new Request('http://worker.test', {
          method: 'PUT',
          headers: { 'Content-Length': 'abc' },
        }),
        { maxBytes: 10, sha256: 'a'.repeat(64), contentType: 'application/octet-stream' }
      )
    ).toEqual({ status: 'invalid_length' });
    expect(
      await streamToBucket(
        bucket,
        'key',
        new Request('http://worker.test', {
          method: 'PUT',
          headers: { 'Content-Length': '11' },
        }),
        { maxBytes: 10, sha256: 'a'.repeat(64), contentType: 'application/octet-stream' }
      )
    ).toEqual({ status: 'too_large' });
    expect(put).not.toHaveBeenCalled();
  });

  it('passes the request stream and hash options straight to R2', async () => {
    const object = { etag: 'etag', size: 256 };
    const put = vi.fn().mockResolvedValue(object);
    const bucket = { put } as unknown as R2Bucket;
    const request = new Request('http://worker.test', {
      method: 'PUT',
      headers: { 'Content-Length': '256' },
      body: new Uint8Array(256),
    });
    const result = await streamToBucket(bucket, 'objects/key', request, {
      maxBytes: 1024,
      sha256: 'b'.repeat(64),
      contentType: 'application/octet-stream',
    });
    expect(result).toEqual({ status: 'stored', object });
    expect(put).toHaveBeenCalledWith('objects/key', expect.any(ReadableStream), {
      sha256: 'b'.repeat(64),
      httpMetadata: { contentType: 'application/octet-stream' },
      onlyIf: { etagDoesNotMatch: '*' },
    });
  });

  it('reports storage unavailability', async () => {
    const bucket = {
      put: vi.fn().mockResolvedValue(null),
    } as unknown as R2Bucket;
    const request = new Request('http://worker.test', {
      method: 'PUT',
      headers: { 'Content-Length': '1' },
      body: new Uint8Array([1]),
    });
    expect(
      await streamToBucket(bucket, 'key', request, {
        maxBytes: 10,
        sha256: 'c'.repeat(64),
        contentType: 'application/octet-stream',
      })
    ).toEqual({ status: 'storage_unavailable' });
  });

  it.each([
    { declared: 1, actual: 4, maxBytes: 3, status: 'too_large' },
    { declared: 4, actual: 1, maxBytes: 10, status: 'invalid_length' },
  ])(
    'fails the upload of $actual bytes declared as $declared before R2 stores it',
    async ({ declared, actual, maxBytes, status }) => {
      const stored = vi.fn();
      const bucket = {
        put: vi.fn(async (_key, body: ReadableStream<Uint8Array>) => {
          const size = (await new Response(body).arrayBuffer()).byteLength;
          stored(size);
          return { size };
        }),
      } as unknown as R2Bucket;
      const result = await streamToBucket(
        bucket,
        'objects/key',
        new Request('http://worker.test', {
          method: 'PUT',
          headers: { 'Content-Length': String(declared) },
          body: new Uint8Array(actual),
        }),
        { maxBytes, sha256: 'a'.repeat(64), contentType: 'application/octet-stream' }
      );
      expect(result).toEqual({ status });
      expect(stored).not.toHaveBeenCalled();
    }
  );

  it('separates a hash mismatch from other storage failures', async () => {
    const bucket = {
      put: vi
        .fn()
        .mockRejectedValue(
          new Error('The SHA-256 you specified did not match the calculated hash of the data')
        ),
    } as unknown as R2Bucket;
    const request = new Request('http://worker.test', {
      method: 'PUT',
      headers: { 'Content-Length': '1' },
      body: new Uint8Array([1]),
    });
    expect(
      await streamToBucket(bucket, 'key', request, {
        maxBytes: 10,
        sha256: 'd'.repeat(64),
        contentType: 'application/octet-stream',
      })
    ).toEqual({ status: 'hash_mismatch' });
  });
});

describe('bounded body read deadlines and stream failures', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function settleWithinTurn<T>(promise: Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const handle = setImmediate(() => reject(new Error('Read did not settle')));
      promise.then(
        value => {
          clearImmediate(handle);
          resolve(value);
        },
        error => {
          clearImmediate(handle);
          reject(error);
        }
      );
    });
  }

  function stallingStream() {
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>(
      {
        pull() {
          markStarted();
          return new Promise<void>(() => {});
        },
        cancel,
      },
      { highWaterMark: 0 }
    );
    return { stream, started, cancel };
  }

  function erroringStream(error: Error) {
    let pulls = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          return;
        }
        controller.error(error);
      },
    });
  }

  async function readFailure(promise: Promise<Uint8Array | undefined>): Promise<unknown> {
    try {
      await promise;
    } catch (error) {
      return error;
    }
    throw new Error('Expected readBoundedBytes to reject');
  }

  it('reads bytes into the result and clears the deadline timer', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.enqueue(new Uint8Array([3]));
        controller.close();
      },
    });
    const result = await readBoundedBytesResult({ body: stream } as unknown as Request, 16);
    expect(result).toEqual({ ok: true, bytes: new Uint8Array([1, 2, 3]) });
    expect(stream.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns timeout when a stalled body exceeds the default deadline', async () => {
    const { stream, started, cancel } = stallingStream();
    const pending = readBoundedBytesResult({ body: stream } as unknown as Request, 16);
    await started;
    await vi.advanceTimersByTimeAsync(29_999);
    const early = await Promise.race([
      pending.then(() => 'settled' as const),
      Promise.resolve('pending' as const),
    ]);
    expect(early).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    const result = await settleWithinTurn(pending);
    expect(result).toEqual({ ok: false, reason: 'timeout' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns aborted when the request signal aborts during a read', async () => {
    const controller = new AbortController();
    const { stream, started, cancel } = stallingStream();
    const pending = readBoundedBytesResult(
      { body: stream, signal: controller.signal } as unknown as Request,
      16
    );
    await started;
    controller.abort();
    const result = await settleWithinTurn(pending);
    expect(result).toEqual({ ok: false, reason: 'aborted' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('honors a pre-aborted options signal without reading the body', async () => {
    const requestSignal = new AbortController().signal;
    const optionController = new AbortController();
    optionController.abort();
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error('body must not be read after abort');
      },
      cancel,
    });
    const result = await readBoundedBytesResult(
      { body: stream, signal: requestSignal } as unknown as Request,
      16,
      { signal: optionController.signal }
    );
    expect(result).toEqual({ ok: false, reason: 'aborted' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it('returns stream_error when a stream fails after a partial chunk', async () => {
    const failure = new Error('stream reset');
    const stream = erroringStream(failure);
    const result = await readBoundedBytesResult({ body: stream } as unknown as Request, 16);
    expect(result).toMatchObject({ ok: false, reason: 'stream_error' });
    if (!result.ok) expect(result.error).toBe(failure);
    expect(stream.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns stream_error when the stream is already locked', async () => {
    const stream = new ReadableStream<Uint8Array>();
    const other = stream.getReader();
    try {
      const result = await readBoundedBytesResult({ body: stream } as unknown as Request, 16);
      expect(result).toMatchObject({ ok: false, reason: 'stream_error' });
      if (!result.ok) expect(result.error).toBeInstanceOf(TypeError);
    } finally {
      other.releaseLock();
    }
  });

  it('returns stream_error for a non-byte chunk', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue('not bytes' as unknown as Uint8Array);
        controller.close();
      },
    });
    const result = await readBoundedBytesResult({ body: stream } as unknown as Request, 16);
    expect(result).toMatchObject({ ok: false, reason: 'stream_error' });
    if (!result.ok) expect(result.error).toBeInstanceOf(Error);
    expect(stream.locked).toBe(false);
  });

  it('returns stream_error after too many consecutive empty chunks', async () => {
    const empty = new Uint8Array(0);
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (pulls >= 1500) return controller.close();
          pulls += 1;
          controller.enqueue(empty);
        },
      },
      { highWaterMark: 0 }
    );
    const result = await readBoundedBytesResult({ body: stream } as unknown as Request, 16);
    expect(result).toMatchObject({ ok: false, reason: 'stream_error' });
    if (!result.ok) expect(result.error).toBeInstanceOf(Error);
    expect(stream.locked).toBe(false);
  });

  it('returns too_large as soon as cumulative chunks exceed the cap and cancels once', async () => {
    const cancel = vi.fn();
    const chunk = new Uint8Array(4).fill(7);
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.enqueue(chunk);
        },
        cancel,
      },
      { highWaterMark: 0 }
    );
    const result = await readBoundedBytesResult({ body: stream } as unknown as Request, 10);
    expect(result).toEqual({ ok: false, reason: 'too_large' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps readBoundedBytes throwing BoundedBodyReadError for aborts and stream errors', async () => {
    const abortedController = new AbortController();
    abortedController.abort();
    const abortedStream = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error('body must not be read after abort');
      },
    });
    const aborted = await readFailure(
      readBoundedBytes(
        { body: abortedStream, signal: abortedController.signal } as unknown as Request,
        16
      )
    );
    expect(aborted).toBeInstanceOf(BoundedBodyReadError);
    expect(aborted).toMatchObject({ name: 'BoundedBodyReadError', reason: 'aborted' });

    const streamFailure = new Error('stream failed');
    const failed = await readFailure(
      readBoundedBytes({ body: erroringStream(streamFailure) } as unknown as Request, 16)
    );
    expect(failed).toBeInstanceOf(BoundedBodyReadError);
    expect(failed).toMatchObject({ name: 'BoundedBodyReadError', reason: 'stream_error' });
    expect((failed as BoundedBodyReadError).cause).toBe(streamFailure);
  });

  it('keeps readBoundedBytes throwing BoundedBodyReadError on timeout', async () => {
    const { stream, started } = stallingStream();
    const pending = readFailure(readBoundedBytes({ body: stream } as unknown as Request, 16));
    await started;
    await vi.advanceTimersByTimeAsync(30_000);
    const timeout = await settleWithinTurn(pending);
    expect(timeout).toBeInstanceOf(BoundedBodyReadError);
    expect(timeout).toMatchObject({ name: 'BoundedBodyReadError', reason: 'timeout' });
  });
});
