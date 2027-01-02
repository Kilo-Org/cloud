import { afterEach, describe, expect, it, vi } from 'vitest';
import { uploadBlob } from './blob-upload';
import { toHex } from './hex';

const encoder = new TextEncoder();

async function sha256(bytes: Uint8Array): Promise<string> {
  return toHex(await crypto.subtle.digest('SHA-256', bytes));
}

function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

type R2PutOptions = { sha256?: string };

/** Emulates R2 native SHA-256 verification without hashing every chunk ourselves. */
function fakeBucket(
  behavior: (key: string, value: ReadableStream, options: R2PutOptions) => Promise<unknown>
): { bucket: R2Bucket; put: ReturnType<typeof vi.fn> } {
  const put = vi.fn((key: string, value: ReadableStream, options: R2PutOptions) =>
    behavior(key, value, options)
  );
  return { bucket: { put } as unknown as R2Bucket, put };
}

async function consume(value: ReadableStream): Promise<Uint8Array> {
  const reader = value.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    chunks.push(chunk);
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

function nativeR2Put(options: R2PutOptions) {
  return async (key: string, value: ReadableStream, _putOptions?: R2PutOptions): Promise<void> => {
    void key;
    const stored = await consume(value);
    if (options.sha256 !== (await sha256(stored))) {
      const error = new Error('The body does not match its SHA-256 checksum') as Error & {
        code: number;
      };
      error.code = 10037;
      throw error;
    }
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('uploadBlob', () => {
  it('returns the verified R2 put metadata with its native checksum', async () => {
    const bytes = encoder.encode('verified metadata');
    const hash = await sha256(bytes);
    const key = 'blob/verified';
    const stored = {
      key,
      size: bytes.byteLength,
      checksums: { sha256: await crypto.subtle.digest('SHA-256', bytes) },
    } as unknown as R2Object;
    const { bucket } = fakeBucket(async (_key, value) => {
      await consume(value);
      return stored;
    });

    const result = await uploadBlob(
      bucket,
      { key, deadline: Date.now() + 60_000 },
      streamOf(bytes),
      hash,
      bytes.byteLength
    );

    expect(result).toEqual({
      ok: true,
      value: { key, size: bytes.byteLength, sha256: hash },
    });
  });

  it('returns put metadata without a checksum when R2 omits it', async () => {
    const bytes = encoder.encode('no checksum metadata');
    const hash = await sha256(bytes);
    const key = 'blob/no-checksum';
    const stored = {
      key,
      size: bytes.byteLength,
      checksums: {},
    } as unknown as R2Object;
    const { bucket } = fakeBucket(async (_key, value) => {
      await consume(value);
      return stored;
    });

    const result = await uploadBlob(
      bucket,
      { key, deadline: Date.now() + 60_000 },
      streamOf(bytes),
      hash,
      bytes.byteLength
    );

    expect(result).toEqual({ ok: true, value: { key, size: bytes.byteLength } });
  });

  it('returns null when R2 resolves put without object metadata', async () => {
    const bytes = encoder.encode('missing metadata');
    const hash = await sha256(bytes);
    const key = 'blob/no-object';
    const { bucket } = fakeBucket(async (_key, value) => {
      await consume(value);
      return null;
    });

    const result = await uploadBlob(
      bucket,
      { key, deadline: Date.now() + 60_000 },
      streamOf(bytes),
      hash,
      bytes.byteLength
    );

    expect(result).toEqual({ ok: true, value: null });
  });

  it('streams a valid body to R2 with its declared hash', async () => {
    const bytes = encoder.encode('valid payload');
    const hash = await sha256(bytes);
    const putSpy = vi.fn(nativeR2Put({ sha256: hash }));
    const bucket = { put: putSpy } as unknown as R2Bucket;

    const result = await uploadBlob(
      bucket,
      { key: 'blob/key', deadline: Date.now() + 60_000 },
      streamOf(bytes.subarray(0, 4), bytes.subarray(4)),
      hash,
      bytes.byteLength
    );

    expect(result).toEqual({ ok: true, value: null });
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(putSpy.mock.calls[0]?.[2]).toEqual({
      sha256: hash,
      httpMetadata: { contentType: 'application/octet-stream' },
    });
  });

  it('accepts an empty body with its declared empty hash', async () => {
    const hash = await sha256(new Uint8Array(0));
    const putSpy = vi.fn(nativeR2Put({ sha256: hash }));
    const bucket = { put: putSpy } as unknown as R2Bucket;

    const result = await uploadBlob(
      bucket,
      { key: 'blob/empty', deadline: Date.now() + 60_000 },
      streamOf(),
      hash,
      0
    );

    expect(result).toEqual({ ok: true, value: null });
    expect(putSpy).toHaveBeenCalledTimes(1);
  });

  it('maps a native R2 checksum mismatch to blob_hash_mismatch', async () => {
    const bytes = encoder.encode('tampered body');
    const claimed = await sha256(encoder.encode('original body'));
    const { bucket } = fakeBucket(nativeR2Put({ sha256: claimed }));

    const result = await uploadBlob(
      bucket,
      { key: 'blob/corrupt', deadline: Date.now() + 60_000 },
      streamOf(bytes),
      claimed,
      bytes.byteLength
    );

    expect(result).toEqual({
      ok: false,
      error: { code: 'blob_hash_mismatch', message: 'The body does not match its SHA-256 hash' },
    });
  });

  it('maps a message-only mismatch-before-checksum rejection', async () => {
    const bytes = encoder.encode('body');
    const hash = await sha256(bytes);
    const { bucket } = fakeBucket(async () => {
      throw new Error('The body does not match its SHA-256 checksum');
    });

    const result = await uploadBlob(
      bucket,
      { key: 'blob/message', deadline: Date.now() + 60_000 },
      streamOf(bytes),
      hash,
      bytes.byteLength
    );

    expect(result).toEqual({
      ok: false,
      error: { code: 'blob_hash_mismatch', message: 'The body does not match its SHA-256 hash' },
    });
  });

  it('maps a code 10037 rejection without a checksum message', async () => {
    const bytes = encoder.encode('body');
    const hash = await sha256(bytes);
    const { bucket } = fakeBucket(async () => {
      const error = new Error('checksum failed') as Error & { code: number };
      error.code = 10037;
      throw error;
    });

    const result = await uploadBlob(
      bucket,
      { key: 'blob/code', deadline: Date.now() + 60_000 },
      streamOf(bytes),
      hash,
      bytes.byteLength
    );

    expect(result).toEqual({
      ok: false,
      error: { code: 'blob_hash_mismatch', message: 'The body does not match its SHA-256 hash' },
    });
  });

  it('rethrows non-checksum R2 errors unchanged', async () => {
    const bytes = encoder.encode('body');
    const hash = await sha256(bytes);
    const original = new Error('R2 unavailable');
    const { bucket } = fakeBucket(async () => {
      throw original;
    });

    await expect(
      uploadBlob(
        bucket,
        { key: 'blob/error', deadline: Date.now() + 60_000 },
        streamOf(bytes),
        hash,
        bytes.byteLength
      )
    ).rejects.toBe(original);
  });

  it('rejects bodies longer than Content-Length', async () => {
    const bytes = encoder.encode('too long');
    const hash = await sha256(bytes);
    const { bucket } = fakeBucket(nativeR2Put({ sha256: hash }));

    const result = await uploadBlob(
      bucket,
      { key: 'blob/long', deadline: Date.now() + 60_000 },
      streamOf(bytes),
      hash,
      bytes.byteLength - 1
    );

    expect(result).toEqual({
      ok: false,
      error: { code: 'invalid_request', message: 'The body is longer than Content-Length' },
    });
  });

  it('rejects a multi-chunk body that exceeds Content-Length without writing the excess chunk', async () => {
    const first = encoder.encode('part');
    const second = encoder.encode('over');
    const hash = await sha256(new Uint8Array([...first, ...second]));
    const { bucket } = fakeBucket(nativeR2Put({ sha256: hash }));

    const result = await uploadBlob(
      bucket,
      { key: 'blob/multi-long', deadline: Date.now() + 60_000 },
      streamOf(first, second),
      hash,
      first.byteLength + 1
    );

    expect(result).toEqual({
      ok: false,
      error: { code: 'invalid_request', message: 'The body is longer than Content-Length' },
    });
  });

  it('rejects bodies shorter than Content-Length', async () => {
    const bytes = encoder.encode('short');
    const hash = await sha256(bytes);
    const { bucket } = fakeBucket(nativeR2Put({ sha256: hash }));

    const result = await uploadBlob(
      bucket,
      { key: 'blob/short', deadline: Date.now() + 60_000 },
      streamOf(bytes),
      hash,
      bytes.byteLength + 1
    );

    expect(result).toEqual({
      ok: false,
      error: { code: 'invalid_request', message: 'The body is shorter than Content-Length' },
    });
  });

  it('fails with upload_timeout when the deadline passes before the body completes', async () => {
    const bytes = encoder.encode('late');
    const hash = await sha256(bytes);
    const { bucket, put } = fakeBucket(async (_key, value) => {
      await consume(value);
    });
    const stalled = new ReadableStream<Uint8Array>({
      pull: () => new Promise<never>(() => {}),
    });

    const result = await uploadBlob(
      bucket,
      { key: 'blob/timeout', deadline: Date.now() - 1 },
      stalled,
      hash,
      bytes.byteLength
    );

    expect(result).toEqual({
      ok: false,
      error: { code: 'upload_timeout', message: 'The upload did not finish in time' },
    });
    expect(put).not.toHaveBeenCalled();
  });

  it('times out a stalled object-store commit after body flush and deletes the late object', async () => {
    const bytes = encoder.encode('stalled commit');
    const hash = await sha256(bytes);
    const key = 'blob/stalled-commit';
    const flushed = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const deleteSpy = vi.fn(async () => {});
    const putSpy = vi.fn(async (_key: string, value: ReadableStream<Uint8Array>) => {
      await consume(value);
      flushed.resolve();
      await gate.promise;
    });
    const bucket = { put: putSpy, delete: deleteSpy } as unknown as R2Bucket;
    const waitUntil = vi.fn((_promise: Promise<unknown>) => {});

    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
    const deadline = Date.UTC(2026, 0, 1) + 1000;
    const resultPromise = uploadBlob(
      bucket,
      { key, deadline },
      streamOf(bytes),
      hash,
      bytes.byteLength,
      waitUntil
    );
    await flushed.promise;
    await vi.advanceTimersByTimeAsync(1000);
    for (let attempt = 0; attempt < 10 && waitUntil.mock.calls.length === 0; attempt++) {
      await Promise.resolve();
    }
    gate.resolve();
    const result = await resultPromise;
    await Promise.all(waitUntil.mock.calls.map(([work]) => work));

    expect(result).toEqual({
      ok: false,
      error: { code: 'upload_timeout', message: 'The upload did not finish in time' },
    });
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).toHaveBeenCalledWith(key);
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it('deletes the object and reports upload_timeout when put resolves at the deadline', async () => {
    const bytes = encoder.encode('late commit');
    const hash = await sha256(bytes);
    const key = 'blob/late-commit';
    const flushed = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const deleteSpy = vi.fn(async () => {});
    const putSpy = vi.fn(async (_key: string, value: ReadableStream<Uint8Array>) => {
      await consume(value);
      flushed.resolve();
      await gate.promise;
    });
    const bucket = { put: putSpy, delete: deleteSpy } as unknown as R2Bucket;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = Date.UTC(2026, 0, 1);
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const deadline = now + 1000;
    const resultPromise = uploadBlob(
      bucket,
      { key, deadline },
      streamOf(bytes),
      hash,
      bytes.byteLength
    );
    await flushed.promise;
    now = deadline;
    gate.resolve();

    expect(await resultPromise).toEqual({
      ok: false,
      error: { code: 'upload_timeout', message: 'The upload did not finish in time' },
    });
    expect(deleteSpy).toHaveBeenCalledWith(key);
  });

  it('hands an at-deadline delete to waitUntil without delaying the timeout result', async () => {
    const bytes = encoder.encode('late delete');
    const hash = await sha256(bytes);
    const key = 'blob/late-delete';
    const flushed = Promise.withResolvers<void>();
    const putGate = Promise.withResolvers<void>();
    const deleteGate = Promise.withResolvers<void>();
    const deleteSpy = vi.fn(async () => {
      await deleteGate.promise;
    });
    const putSpy = vi.fn(async (_key: string, value: ReadableStream<Uint8Array>) => {
      await consume(value);
      flushed.resolve();
      await putGate.promise;
    });
    const bucket = { put: putSpy, delete: deleteSpy } as unknown as R2Bucket;
    const waited: Promise<unknown>[] = [];
    const waitUntil = vi.fn((promise: Promise<unknown>) => {
      waited.push(promise);
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = Date.UTC(2026, 0, 1);
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const resultPromise = uploadBlob(
      bucket,
      { key, deadline: now + 1000 },
      streamOf(bytes),
      hash,
      bytes.byteLength,
      waitUntil
    );
    try {
      await flushed.promise;
      now += 1000;
      putGate.resolve();
      for (let attempt = 0; attempt < 50 && waitUntil.mock.calls.length === 0; attempt++) {
        await Promise.resolve();
      }

      expect(waitUntil).toHaveBeenCalledTimes(1);
      expect(deleteSpy).toHaveBeenCalledWith(key);
      expect(await resultPromise).toEqual({
        ok: false,
        error: { code: 'upload_timeout', message: 'The upload did not finish in time' },
      });
      deleteGate.resolve();
      await Promise.all(waited);
    } finally {
      deleteGate.resolve();
    }
  });

  it('aborts an unfinished stream transfer when the deadline expires before put settles', async () => {
    const bytes = encoder.encode('streaming');
    const hash = await sha256(bytes);
    const key = 'blob/aborted';
    const cancel = vi.fn();
    const gate = Promise.withResolvers<void>();
    const deleteSpy = vi.fn(async () => {});
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(bytes.subarray(0, 1));
        return new Promise<never>(() => {});
      },
      cancel,
    });
    const putSpy = vi.fn(() => gate.promise);
    const bucket = { put: putSpy, delete: deleteSpy } as unknown as R2Bucket;
    const waitUntil = vi.fn((_promise: Promise<unknown>) => {});

    const now = Date.UTC(2026, 0, 1);
    vi.useFakeTimers({ now });
    const resultPromise = uploadBlob(
      bucket,
      { key, deadline: now + 1000 },
      body,
      hash,
      bytes.byteLength,
      waitUntil
    );
    await vi.advanceTimersByTimeAsync(1000);
    for (let attempt = 0; attempt < 10 && waitUntil.mock.calls.length === 0; attempt++) {
      await Promise.resolve();
    }
    gate.resolve();
    const result = await resultPromise;
    await Promise.all(waitUntil.mock.calls.map(([work]) => work));

    expect(result).toEqual({
      ok: false,
      error: { code: 'upload_timeout', message: 'The upload did not finish in time' },
    });
    expect(cancel).toHaveBeenCalled();
    expect(deleteSpy).toHaveBeenCalledWith(key);
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it('absorbs a stalled store rejection after the timeout without deleting the key', async () => {
    const bytes = encoder.encode('late failure');
    const hash = await sha256(bytes);
    const key = 'blob/late-failure';
    const flushed = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const deleteSpy = vi.fn(async () => {});
    const putSpy = vi.fn(async (_key: string, value: ReadableStream<Uint8Array>) => {
      await consume(value);
      flushed.resolve();
      await gate.promise;
    });
    const bucket = { put: putSpy, delete: deleteSpy } as unknown as R2Bucket;
    const waitUntil = vi.fn((_promise: Promise<unknown>) => {});

    const now = Date.UTC(2026, 0, 1);
    vi.useFakeTimers({ now });
    const resultPromise = uploadBlob(
      bucket,
      { key, deadline: now + 1000 },
      streamOf(bytes),
      hash,
      bytes.byteLength,
      waitUntil
    );
    await flushed.promise;
    await vi.advanceTimersByTimeAsync(1000);
    for (let attempt = 0; attempt < 10 && waitUntil.mock.calls.length === 0; attempt++) {
      await Promise.resolve();
    }
    gate.reject(new Error('Synthetic late store failure'));
    const result = await resultPromise;
    await Promise.all(waitUntil.mock.calls.map(([work]) => work));

    expect(result).toEqual({
      ok: false,
      error: { code: 'upload_timeout', message: 'The upload did not finish in time' },
    });
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it('validates Content-Length in the body pump without constructing an extra transform stream', async () => {
    const bytes = encoder.encode('direct stream');
    const hash = await sha256(bytes);
    const { bucket } = fakeBucket(nativeR2Put({ sha256: hash }));
    const globals = globalThis as unknown as { TransformStream: typeof TransformStream };
    const original = globals.TransformStream;
    let constructed = 0;
    const CountingTransformStream = new Proxy(original, {
      construct(target, args) {
        constructed += 1;
        return Reflect.construct(target, args);
      },
    });
    Object.defineProperty(globals, 'TransformStream', {
      value: CountingTransformStream,
      configurable: true,
      writable: true,
    });
    try {
      const result = await uploadBlob(
        bucket,
        { key: 'blob/direct', deadline: Date.now() + 60_000 },
        streamOf(bytes.subarray(0, 3), bytes.subarray(3)),
        hash,
        bytes.byteLength
      );

      expect(result).toEqual({ ok: true, value: null });
      expect(constructed).toBe(0);
    } finally {
      Object.defineProperty(globals, 'TransformStream', {
        value: original,
        configurable: true,
        writable: true,
      });
    }
  });

  it('does not instantiate crypto.DigestStream', async () => {
    const bytes = encoder.encode('no worker hashing');
    const hash = await sha256(bytes);
    const { bucket } = fakeBucket(nativeR2Put({ sha256: hash }));
    const cryptoWithDigest = crypto as unknown as { DigestStream?: unknown };
    const original = cryptoWithDigest.DigestStream;
    const DigestStreamSpy = vi.fn(function () {
      throw new Error('crypto.DigestStream must not be used');
    });
    Object.defineProperty(cryptoWithDigest, 'DigestStream', {
      value: DigestStreamSpy,
      configurable: true,
      writable: true,
    });
    try {
      const result = await uploadBlob(
        bucket,
        { key: 'blob/native', deadline: Date.now() + 60_000 },
        streamOf(bytes),
        hash,
        bytes.byteLength
      );
      expect(result).toEqual({ ok: true, value: null });
      expect(DigestStreamSpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(cryptoWithDigest, 'DigestStream', {
        value: original,
        configurable: true,
        writable: true,
      });
    }
  });
});
