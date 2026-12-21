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
  behavior: (key: string, value: ReadableStream, options: R2PutOptions) => Promise<void>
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
  vi.restoreAllMocks();
});

describe('uploadBlob', () => {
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
    const { bucket } = fakeBucket(async (_key, value) => {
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
