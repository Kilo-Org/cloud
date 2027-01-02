import { it, expect, vi } from 'vitest';
import { remoteArtifactStore } from './runtime-publish-store.js';
import {
  RUNTIME_DESCRIPTOR_MAX_BYTES,
  RUNTIME_HARD_MAX_TRANSFER_BYTES,
} from '../src/sandbox-control/runtime-release.js';
const storeWith = (responses: Array<() => Response>) => {
  const request = vi.fn(async () => {
    const next = responses.shift();
    if (!next) throw new Error('Unexpected runtime store request');
    return next();
  });
  return {
    request,
    store: remoteArtifactStore({
      accountId: 'a'.repeat(32),
      bucket: 'runtime-test',
      accessKeyId: 'fixture-key',
      secretAccessKey: 'fixture-secret',
      request: request as unknown as typeof fetch,
    }),
  };
};
const store = (code: string) =>
  storeWith([() => new Response('<Error><Code>' + code + '</Code></Error>', { status: 404 })])
    .store;
const payloadKey = 'runtime-artifacts/v1/objects/' + 'c'.repeat(64);
const stalledBody = () =>
  new Response(
    new ReadableStream({
      pull(controller) {
        controller.error(
          new DOMException('The operation was aborted due to timeout', 'TimeoutError')
        );
      },
    })
  );
it('a missing bucket fails instead of waiting for a missing handoff', async () => {
  const { store, request } = storeWith([
    () => new Response('<Error><Code>NoSuchBucket</Code></Error>', { status: 404 }),
  ]);
  await expect(
    store.getBytes('runtime-artifacts/v1/handoffs/' + 'b'.repeat(40) + '.json')
  ).rejects.toThrow('bucket does not exist');
  expect(request).toHaveBeenCalledTimes(1);
});
it('retries a payload body that times out while streaming', async () => {
  const { store, request } = storeWith([
    stalledBody,
    () => new Response(new Uint8Array([1, 2, 3])),
  ]);
  await expect(store.getBytes(payloadKey)).resolves.toEqual(new Uint8Array([1, 2, 3]));
  expect(request).toHaveBeenCalledTimes(2);
});
it('does not retry a body that yields a non-byte chunk', async () => {
  const { store, request } = storeWith([
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue('not bytes');
            controller.close();
          },
        }) as unknown as ReadableStream<Uint8Array>
      ),
    () => new Response(new Uint8Array([1])),
  ]);
  await expect(store.getBytes(payloadKey)).rejects.toThrow('Expected a byte stream');
  expect(request).toHaveBeenCalledTimes(1);
});
it('names the request and keeps the cause after bounded retries', { timeout: 10_000 }, async () => {
  const { store, request } = storeWith([stalledBody, stalledBody, stalledBody]);
  await expect(store.getBytes(payloadKey)).rejects.toMatchObject({
    message: `runtime store GET ${payloadKey} failed after 3 attempts`,
    cause: { name: 'TimeoutError' },
  });
  expect(request).toHaveBeenCalledTimes(3);
});
it('reads cached source tarballs with the payload byte cap', async () => {
  const bytes = new Uint8Array(128 * 1024);
  const { store } = storeWith([() => new Response(bytes)]);
  await expect(
    store.getBytes(
      'runtime-artifacts/v1/sources/cli-linux-x64-baseline-1.0.0-' + 'd'.repeat(64) + '.tgz'
    )
  ).resolves.toHaveLength(bytes.byteLength);
});
it('a missing key still means publication can be pending', async () => {
  expect(
    await store('NoSuchKey').getBytes('runtime-artifacts/v1/handoffs/' + 'b'.repeat(40) + '.json')
  ).toBeNull();
});
const handoffKey = 'runtime-artifacts/v1/handoffs/' + 'b'.repeat(40) + '.json';
const upload = (responses: Array<() => Response>) => {
  const { store, request } = storeWith(responses);
  return {
    request,
    put: () => store.putIfAbsent(handoffKey, new Uint8Array([1]), 'application/octet-stream'),
  };
};
it('does not upload when the object already exists', async () => {
  const { put, request } = upload([() => new Response(null, { status: 200 })]);
  await expect(put()).resolves.toBe(false);
  expect(request).toHaveBeenCalledTimes(1);
});
it('retries a transient HEAD failure before upload', async () => {
  const { put, request } = upload([
    () => new Response(null, { status: 503 }),
    () => new Response(null, { status: 404 }),
    () => new Response(null, { status: 200 }),
  ]);
  await expect(put()).resolves.toBe(true);
  expect(request).toHaveBeenCalledTimes(3);
});
it('retries a transient PUT failure', async () => {
  const { put, request } = upload([
    () => new Response(null, { status: 404 }),
    () => new Response(null, { status: 503 }),
    () => new Response(null, { status: 200 }),
  ]);
  await expect(put()).resolves.toBe(true);
  expect(request).toHaveBeenCalledTimes(3);
});
it('retries a timed-out HEAD request before upload', { timeout: 10_000 }, async () => {
  const { put, request } = upload([
    () => new Response(null, { status: 408 }),
    () => new Response(null, { status: 404 }),
    () => new Response(null, { status: 200 }),
  ]);
  await expect(put()).resolves.toBe(true);
  expect(request).toHaveBeenCalledTimes(3);
});
it('retries a timed-out PUT request', { timeout: 10_000 }, async () => {
  const { put, request } = upload([
    () => new Response(null, { status: 404 }),
    () => new Response(null, { status: 408 }),
    () => new Response(null, { status: 200 }),
  ]);
  await expect(put()).resolves.toBe(true);
  expect(request).toHaveBeenCalledTimes(3);
});
it(
  'returns false when a timed-out upload is retried and finds the object',
  { timeout: 10_000 },
  async () => {
    const { put, request } = upload([
      () => new Response(null, { status: 404 }),
      () => new Response(null, { status: 408 }),
      () => new Response(null, { status: 412 }),
    ]);
    await expect(put()).resolves.toBe(false);
    expect(request).toHaveBeenCalledTimes(3);
  }
);
it('retries a timed-out GET request', async () => {
  const { store, request } = storeWith([
    () => new Response(null, { status: 408 }),
    () => new Response(new Uint8Array([1])),
  ]);
  await expect(store.getBytes(payloadKey)).resolves.toEqual(new Uint8Array([1]));
  expect(request).toHaveBeenCalledTimes(2);
});
it('fails with status 408 after exhausted timed-out retries', { timeout: 10_000 }, async () => {
  const { store, request } = storeWith([
    () => new Response(null, { status: 408 }),
    () => new Response(null, { status: 408 }),
    () => new Response(null, { status: 408 }),
  ]);
  await expect(store.getBytes(payloadKey)).rejects.toThrow('runtime store GET failed (408)');
  expect(request).toHaveBeenCalledTimes(3);
});
it('returns false when a retried upload finds the object', async () => {
  const { put, request } = upload([
    () => new Response(null, { status: 503 }),
    () => new Response(null, { status: 404 }),
    () => new Response(null, { status: 412 }),
  ]);
  await expect(put()).resolves.toBe(false);
  expect(request).toHaveBeenCalledTimes(3);
});
it('does not retry a permanent HEAD failure', async () => {
  const { put, request } = upload([() => new Response(null, { status: 403 })]);
  await expect(put()).rejects.toThrow('runtime store HEAD failed (403)');
  expect(request).toHaveBeenCalledTimes(1);
});
it('signs every request with the session token of temporary credentials, and only then', async () => {
  const signed = async (sessionToken?: string) => {
    const request = vi.fn(async (_input: Request) => new Response(new Uint8Array([1])));
    await remoteArtifactStore({
      accountId: 'a'.repeat(32),
      bucket: 'runtime-test',
      accessKeyId: 'fixture-key',
      secretAccessKey: 'fixture-secret',
      sessionToken,
      request: request as unknown as typeof fetch,
    }).getBytes(payloadKey);
    return request.mock.calls[0][0];
  };
  expect((await signed('fixture-session')).headers.get('x-amz-security-token')).toBe(
    'fixture-session'
  );
  expect((await signed()).headers.get('x-amz-security-token')).toBeNull();
});
it.each([
  'runtime-artifacts/v1/releases/objects/' + 'a'.repeat(64) + '.json',
  'runtime-artifacts/v1/handoffs/sources/' + 'b'.repeat(40) + '.json',
  'runtime-artifacts/v1/bases/objects/input.json',
  'runtime-artifacts/v1/bases/sources/input.json',
  'runtime-artifacts/v1/objects-archive/' + 'a'.repeat(64),
  'runtime-artifacts/v1/sources-archive/cli.tgz',
])('bounds non-payload key %s using the descriptor byte cap', async key => {
  const atCap = storeWith([() => new Response(new Uint8Array(RUNTIME_DESCRIPTOR_MAX_BYTES))]);
  await expect(atCap.store.getBytes(key)).resolves.toHaveLength(RUNTIME_DESCRIPTOR_MAX_BYTES);
  expect(atCap.request).toHaveBeenCalledTimes(1);

  const overCap = storeWith([() => new Response(new Uint8Array(RUNTIME_DESCRIPTOR_MAX_BYTES + 1))]);
  await expect(overCap.store.getBytes(key)).rejects.toThrow(
    'runtime store object exceeds its byte cap'
  );
  expect(overCap.request).toHaveBeenCalledTimes(1);
});
it('allows prefix-anchored payload keys above the descriptor byte cap', async () => {
  expect(RUNTIME_DESCRIPTOR_MAX_BYTES).toBeLessThan(RUNTIME_HARD_MAX_TRANSFER_BYTES);
  const bytes = new Uint8Array(RUNTIME_DESCRIPTOR_MAX_BYTES + 1);
  for (const key of [
    'runtime-artifacts/v1/objects/' + 'c'.repeat(64),
    'runtime-artifacts/v1/sources/' + 'd'.repeat(64) + '.tgz',
  ]) {
    const { store } = storeWith([() => new Response(bytes)]);
    await expect(store.getBytes(key)).resolves.toHaveLength(bytes.byteLength);
  }
});
