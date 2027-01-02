import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  ARCHIVE_READ_MAX_COMPRESSED_BYTES,
  ARCHIVE_READ_MAX_INFLATED_BYTES,
  type ArchiveBucket,
  gzipBytes,
  gzipJson,
  gzipText,
  putImmutable,
  readArchivedObjectBounded,
  readAtMost,
} from '../src/relay/archive';
import { auditBatch, env } from './helpers';

describe('gzip helpers', () => {
  it('compresses exact UTF-8 bytes for text, JSON, and byte input', async () => {
    const text = 'café 你好 🚀';
    const json = { text };
    const fromBytes = await gzipBytes(new TextEncoder().encode(text));
    expect(gunzipSync(new Uint8Array(fromBytes)).toString()).toBe(text);
    expect(gunzipSync(new Uint8Array(await gzipText(text))).toString()).toBe(text);
    expect(gunzipSync(new Uint8Array(await gzipJson(json))).toString()).toBe(JSON.stringify(json));
  });
});

/** The legacy hot-copy drain still reads the old envelope under strict size limits. */
describe('readArchivedObjectBounded', () => {
  it('rejects a compressed body over the cap without consuming it', async () => {
    const key = 'streams/bounded-test/compressed.json.gz';
    const body = new Uint8Array(ARCHIVE_READ_MAX_COMPRESSED_BYTES + 1);
    await putImmutable(env.AUDIT_ARCHIVE, key, body, 'application/gzip');
    expect(await readArchivedObjectBounded(env.AUDIT_ARCHIVE, key)).toMatchObject({
      kind: 'corrupt',
      detail: 'compressed_size',
    });
  });

  it('cancels an oversized object body instead of leaving it unread', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const bucket = {
      get: async () =>
        ({
          size: ARCHIVE_READ_MAX_COMPRESSED_BYTES + 1,
          body,
        }) as unknown as R2ObjectBody,
    } as unknown as ArchiveBucket;
    expect(
      await readArchivedObjectBounded(bucket, 'streams/bounded-test/oversized.json.gz')
    ).toEqual({
      kind: 'corrupt',
      detail: 'compressed_size',
    });
    expect(cancelled).toBe(true);
  });

  it('ignores a cancel failure when rejecting an oversized object body', async () => {
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        return Promise.reject(new Error('cancel failed'));
      },
    });
    const bucket = {
      get: async () =>
        ({
          size: ARCHIVE_READ_MAX_COMPRESSED_BYTES + 1,
          body,
        }) as unknown as R2ObjectBody,
    } as unknown as ArchiveBucket;
    expect(
      await readArchivedObjectBounded(bucket, 'streams/bounded-test/oversized.json.gz')
    ).toEqual({
      kind: 'corrupt',
      detail: 'compressed_size',
    });
  });

  it('accepts a strict archived envelope and reports malformed envelopes as corrupt', async () => {
    const valid = {
      batch: auditBatch(1, 2),
      prevHash: 'a'.repeat(64),
      hash: 'b'.repeat(64),
    };
    const acceptedKey = 'streams/bounded-test/valid-envelope.json.gz';
    await putImmutable(env.AUDIT_ARCHIVE, acceptedKey, await gzipJson(valid), 'application/gzip');
    expect(await readArchivedObjectBounded(env.AUDIT_ARCHIVE, acceptedKey)).toMatchObject({
      kind: 'ok',
      object: valid,
    });

    for (const [name, body] of [
      ['non-hex prevHash', { ...valid, prevHash: 'A'.repeat(64) }],
      ['short hash', { ...valid, hash: 'a'.repeat(63) }],
      ['extra field', { ...valid, extra: true }],
      ['invalid batch', { ...valid, batch: { ...valid.batch, toSeq: 3 } }],
    ] as const) {
      const key = `streams/bounded-test/malformed-${name.replaceAll(' ', '-')}.json.gz`;
      await putImmutable(env.AUDIT_ARCHIVE, key, await gzipJson(body), 'application/gzip');
      expect(await readArchivedObjectBounded(env.AUDIT_ARCHIVE, key)).toEqual({
        kind: 'corrupt',
        detail: 'schema',
      });
    }
  });

  it('rejects a gzip body that inflates past the cap', async () => {
    const key = 'streams/bounded-test/inflated.json.gz';
    const body = await gzipJson({ padding: 'x'.repeat(ARCHIVE_READ_MAX_INFLATED_BYTES) });
    expect(body.byteLength).toBeLessThan(ARCHIVE_READ_MAX_COMPRESSED_BYTES);
    await putImmutable(env.AUDIT_ARCHIVE, key, body, 'application/gzip');
    expect(await readArchivedObjectBounded(env.AUDIT_ARCHIVE, key)).toMatchObject({
      kind: 'corrupt',
      detail: 'inflated_size',
    });
  });
});

describe('readAtMost', () => {
  it('returns exact bytes and rejects chunks that are not bytes', async () => {
    const stream = new ReadableStream<unknown>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.enqueue(new Uint8Array([3]));
        controller.close();
      },
    });
    expect(await readAtMost(stream, 3)).toEqual(new Uint8Array([1, 2, 3]));

    const invalid = new ReadableStream<unknown>({
      start(controller) {
        controller.enqueue('not-bytes');
        controller.close();
      },
    });
    await expect(readAtMost(invalid, 3)).rejects.toThrow(TypeError);
  });

  it('cancels and returns null once the stream exceeds the limit', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.enqueue(new Uint8Array([3]));
      },
      cancel() {
        cancelled = true;
      },
    });
    expect(await readAtMost(stream, 2)).toBeNull();
    expect(cancelled).toBe(true);
    expect(stream.locked).toBe(false);
  });

  it('propagates stream failures and honors aborts', async () => {
    const failure = new Error('stream failed');
    const failed = new ReadableStream<unknown>({
      start(controller) {
        controller.error(failure);
      },
    });
    await expect(readAtMost(failed, 3)).rejects.toBe(failure);

    const abort = new AbortController();
    abort.abort(new Error('stop reading'));
    const pending = new ReadableStream<unknown>({
      pull() {
        return new Promise(() => {});
      },
    });
    await expect(readAtMost(pending, 3, abort.signal)).rejects.toThrow('stop reading');
  });
});

it('accepts a lock-rule rejection only when a matching content-addressed key exists', async () => {
  const key = 'streams/lock-test/batches/fixture.gz';
  const body = new Uint8Array([1, 2, 3]);
  const base = env.AUDIT_ARCHIVE;
  const locked = {
    put: async () => {
      throw new Error('object locked');
    },
    head: base.head.bind(base),
    get: base.get.bind(base),
    list: base.list.bind(base),
  };
  await expect(putImmutable(locked, key, body, 'application/gzip')).rejects.toThrow(
    'object locked'
  );
  expect(await putImmutable(base, key, body, 'application/gzip')).toBe('written');
  expect(await putImmutable(locked, key, body, 'application/gzip')).toBe('existing');
  const stored = await base.get(key);
  if (stored === null) throw new Error('missing immutable fixture');
  expect(new Uint8Array(await stored.arrayBuffer())).toEqual(body);
});
