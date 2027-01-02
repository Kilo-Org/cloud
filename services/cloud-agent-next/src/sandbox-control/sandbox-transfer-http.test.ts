import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { HonoContext } from '../hono-context.js';
import type { SandboxTransferScope } from '../shared/control-diagnostics.js';
import type { Env } from '../types.js';
import { FixedLengthStreamStub } from '../../test/stubs/fixed-length-stream.js';
import { mintSandboxLaunchCredential } from './credential.js';
import { registerControlLogRoutes } from './log-routes.js';
import {
  BoundedBodyReadError,
  authorizeTransfer,
  declaredLength,
  mediaType,
  readBoundedBytes,
  streamToBucket,
} from './sandbox-transfer-http.js';
import { mintControlLogUploadGrant, mintSandboxTransferGrant } from './sandbox-transfer-grant.js';
import { registerStartupFailureRoute } from './startup-failure.js';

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

  function observeStreamToBucket(promise: ReturnType<typeof streamToBucket>): {
    settled: boolean;
    result?: Awaited<ReturnType<typeof streamToBucket>>;
  } {
    const outcome: {
      settled: boolean;
      result?: Awaited<ReturnType<typeof streamToBucket>>;
    } = { settled: false };
    void promise.then(result => {
      outcome.settled = true;
      outcome.result = result;
    });
    return outcome;
  }

  function stalledTimeoutBucket(): R2Bucket {
    return {
      put: vi.fn(() => new Promise<never>(() => undefined)),
    } as unknown as R2Bucket;
  }

  function uploadOptions(deadlineMs: number) {
    return {
      maxBytes: 100,
      sha256: 'e'.repeat(64),
      contentType: 'application/octet-stream',
      deadlineMs,
    };
  }

  it('times out a stalled put and cancels the request without waiting for cancellation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const cancel = vi.fn(() => new Promise<void>(() => undefined));
      let notifyPull: () => void = () => {};
      const pullSeen = new Promise<void>(resolve => {
        notifyPull = resolve;
      });
      const request = streamRequest(stallingStream(cancel, notifyPull), {
        headers: { 'Content-Length': '4' },
      });
      const outcome = observeStreamToBucket(
        streamToBucket(stalledTimeoutBucket(), 'key', request, uploadOptions(25))
      );
      await pullSeen;
      await vi.advanceTimersByTimeAsync(25);
      await flushMicrotasks();
      expect(outcome.settled).toBe(true);
      expect(outcome.result).toEqual({ status: 'timeout' });
      expect(cancel).toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('enforces one total deadline while the body keeps making progress', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const cancel = vi.fn();
      let chunks = 0;
      let pending: ReturnType<typeof setTimeout> | undefined;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            return new Promise<void>(resolve => {
              pending = setTimeout(() => {
                pending = undefined;
                chunks += 1;
                controller.enqueue(new Uint8Array([chunks]));
                resolve();
              }, 10);
            });
          },
          cancel() {
            cancel();
            if (pending !== undefined) clearTimeout(pending);
          },
        },
        { highWaterMark: 0 }
      );
      const bucket = {
        put: vi.fn(async (_key, stream: ReadableStream<Uint8Array>) => {
          const reader = stream.getReader();
          while (true) {
            const { done } = await reader.read();
            if (done) break;
          }
          return { size: chunks };
        }),
      } as unknown as R2Bucket;
      const request = streamRequest(body, { headers: { 'Content-Length': '100' } });
      const outcome = observeStreamToBucket(
        streamToBucket(bucket, 'key', request, uploadOptions(25))
      );
      await vi.advanceTimersByTimeAsync(24);
      expect(chunks).toBeGreaterThanOrEqual(2);
      expect(outcome.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(outcome.settled).toBe(true);
      expect(outcome.result).toEqual({ status: 'timeout' });
      expect(cancel).toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts a stalled put promptly and clears the deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const controller = new AbortController();
      const cancel = vi.fn(() => new Promise<void>(() => undefined));
      let notifyPull: () => void = () => {};
      const pullSeen = new Promise<void>(resolve => {
        notifyPull = resolve;
      });
      const request = streamRequest(stallingStream(cancel, notifyPull), {
        headers: { 'Content-Length': '4' },
        signal: controller.signal,
      });
      const outcome = observeStreamToBucket(
        streamToBucket(stalledTimeoutBucket(), 'key', request, uploadOptions(120_000))
      );
      await pullSeen;
      controller.abort();
      await flushMicrotasks();
      expect(outcome.settled).toBe(true);
      expect(outcome.result).toEqual({ status: 'aborted' });
      expect(cancel).toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a pre-aborted request and cancels its body', async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    const request = streamRequest(stallingStream(cancel), {
      headers: { 'Content-Length': '4' },
      signal: controller.signal,
    });
    controller.abort();
    await expect(
      streamToBucket(stalledTimeoutBucket(), 'key', request, uploadOptions(120_000))
    ).resolves.toEqual({ status: 'aborted' });
    await flushMicrotasks();
    expect(cancel).toHaveBeenCalled();
  });

  it('contains a late put rejection after timing out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let rejectPut!: (error: unknown) => void;
      const bucket = {
        put: vi.fn(
          () =>
            new Promise((_resolve, reject) => {
              rejectPut = reject;
            })
        ),
      } as unknown as R2Bucket;
      let notifyPull: () => void = () => {};
      const pullSeen = new Promise<void>(resolve => {
        notifyPull = resolve;
      });
      const cancel = vi.fn();
      const request = streamRequest(stallingStream(cancel, notifyPull), {
        headers: { 'Content-Length': '4' },
      });
      const outcome = observeStreamToBucket(
        streamToBucket(bucket, 'key', request, uploadOptions(25))
      );
      await pullSeen;
      await vi.advanceTimersByTimeAsync(25);
      await flushMicrotasks();
      expect(outcome.result).toEqual({ status: 'timeout' });

      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        rejectPut(new Error('late storage failure'));
        await new Promise<void>(resolve => setImmediate(resolve));
        await flushMicrotasks();
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('sandbox transfer authorization secret read failures', () => {
  const identity = {
    sandboxId: 'sandbox_transfer_test',
    allocationId: 'allocation_transfer_test',
    wrapperInstanceId: '11111111-1111-4111-8111-111111111111',
  };
  const secret = 'synthetic-transfer-signing-secret';
  const authorization = 'Bearer header-credential-that-must-not-be-logged';
  const rawError = 'raw secret backend failure with credential-that-must-not-be-logged';
  const secretFailureLogTag = 'sandbox_transfer_secret_read_failed';

  async function authorize(
    scope: SandboxTransferScope,
    env: Env,
    options: { authorization?: string; allowLegacy?: boolean } = {}
  ): Promise<Response> {
    const app = new Hono<HonoContext>();
    app.get('/:sandboxId/:allocationId/:wrapperInstanceId/transfer', async c => {
      const result = await authorizeTransfer(c, scope, {
        allowLegacyControlLogGrant: options.allowLegacy ?? false,
      });
      return result instanceof Response ? result : Response.json(result);
    });
    return app.request(
      `/${identity.sandboxId}/${identity.allocationId}/${identity.wrapperInstanceId}/transfer`,
      options.authorization === undefined
        ? {}
        : { headers: { Authorization: options.authorization } },
      env
    );
  }

  async function captureLogs<T>(run: () => Promise<T>): Promise<{
    result: T;
    records: Record<string, unknown>[];
  }> {
    const records: Record<string, unknown>[] = [];
    const capture = (...args: unknown[]) => {
      const first = args[0];
      if (first && typeof first === 'object') {
        records.push(first as Record<string, unknown>);
        return;
      }
      if (typeof first !== 'string') return;
      try {
        const parsed = JSON.parse(first);
        if (parsed && typeof parsed === 'object') records.push(parsed as Record<string, unknown>);
      } catch {
        // Ignore unrelated non-JSON console output.
      }
    };
    const logSpy = vi.spyOn(console, 'log').mockImplementation(capture);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(capture);
    try {
      return { result: await run(), records };
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  }

  function secretFailures(records: Record<string, unknown>[]): Record<string, unknown>[] {
    return records.filter(record => record.logTag === secretFailureLogTag);
  }

  function stsWithoutNextAuthSecret(): Env {
    return {
      ENVIRONMENT: 'production',
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
      STS: {
        getBundle: vi.fn(async () => ({
          status: 'ok',
          workload: 'cloud-agent-next',
          environment: 'production',
          etag: '"0123456789abcdef"',
          stale: false,
          fetchedAt: '2026-11-27T00:00:00.000Z',
          secrets: {},
          missing: ['NEXTAUTH_SECRET'],
        })),
      },
    } as unknown as Env;
  }

  function legacyEnv(secretBinding: string | { get(): Promise<string> }): Env {
    return {
      ENVIRONMENT: 'development',
      SECRETS_SOURCE: 'secrets-store',
      NEXTAUTH_SECRET: secretBinding,
    } as unknown as Env;
  }

  it.each(['logs', 'workspace_artifacts'] as const)(
    'logs one bounded event when the secret read is refused (%s)',
    async scope => {
      const { result, records } = await captureLogs(() =>
        authorize(scope, stsWithoutNextAuthSecret())
      );
      expect(result.status).toBe(401);
      expect(await result.text()).toBe('Unauthorized');
      expect(secretFailures(records)).toEqual([
        expect.objectContaining({
          logTag: secretFailureLogTag,
          scope,
          stage: 'secret_read',
          secretReason: 'missing',
          retryable: false,
        }),
      ]);
    }
  );

  it.each(['logs', 'workspace_artifacts'] as const)(
    'logs one bounded event for an unclassified secret read failure without raw errors (%s)',
    async scope => {
      const env = legacyEnv({
        get: async () => {
          throw new Error(rawError);
        },
      });
      const { result, records } = await captureLogs(() => authorize(scope, env, { authorization }));
      expect(result.status).toBe(401);
      expect(await result.text()).toBe('Unauthorized');
      expect(secretFailures(records)).toEqual([
        expect.objectContaining({
          logTag: secretFailureLogTag,
          scope,
          stage: 'secret_read',
          secretReason: 'unclassified',
          retryable: false,
        }),
      ]);
      const serialized = JSON.stringify(records);
      expect(serialized).not.toContain(rawError);
      expect(serialized).not.toContain(authorization);
      expect(serialized).not.toContain(identity.sandboxId);
      expect(serialized).not.toContain(identity.allocationId);
      expect(serialized).not.toContain(identity.wrapperInstanceId);
    }
  );

  it.each(['logs', 'workspace_artifacts'] as const)(
    'logs one bounded event when the secret is empty without logging credentials (%s)',
    async scope => {
      const { result, records } = await captureLogs(() =>
        authorize(scope, legacyEnv(''), { authorization })
      );
      expect(result.status).toBe(401);
      expect(await result.text()).toBe('Unauthorized');
      expect(secretFailures(records)).toEqual([
        expect.objectContaining({
          logTag: secretFailureLogTag,
          scope,
          stage: 'secret_read',
          secretReason: 'empty',
          retryable: false,
        }),
      ]);
      const serialized = JSON.stringify(records);
      expect(serialized).not.toContain(authorization);
      expect(serialized).not.toContain(identity.sandboxId);
      expect(serialized).not.toContain(identity.allocationId);
      expect(serialized).not.toContain(identity.wrapperInstanceId);
    }
  );

  it('does not report secret read failures for valid or invalid transfer grants', async () => {
    const env = legacyEnv(secret);
    const grant = mintSandboxTransferGrant(identity, ['logs'], secret).grant;
    const otherGrant = mintSandboxTransferGrant(
      { ...identity, sandboxId: 'another_sandbox' },
      ['logs'],
      secret
    ).grant;

    const { records } = await captureLogs(async () => {
      expect((await authorize('logs', env, { authorization })).status).toBe(401);
      expect((await authorize('logs', env, { authorization: `Bearer ${grant}` })).status).toBe(200);
      expect(
        (await authorize('workspace_artifacts', env, { authorization: `Bearer ${grant}` })).status
      ).toBe(403);
      expect((await authorize('logs', env, { authorization: `Bearer ${otherGrant}` })).status).toBe(
        403
      );
    });
    expect(secretFailures(records)).toEqual([]);
    expect(JSON.stringify(records)).not.toContain(secret);
    expect(JSON.stringify(records)).not.toContain(authorization);
  });

  it('accepts opted-in legacy log grants without reporting secret read failures', async () => {
    const env = legacyEnv(secret);
    const legacyGrant = mintControlLogUploadGrant(identity, secret);
    const { records } = await captureLogs(async () => {
      expect(
        (
          await authorize('logs', env, {
            authorization: `Bearer ${legacyGrant}`,
            allowLegacy: true,
          })
        ).status
      ).toBe(200);
      expect(
        (await authorize('logs', env, { authorization: `Bearer ${legacyGrant}` })).status
      ).toBe(401);
      expect(
        (
          await authorize('workspace_artifacts', env, {
            authorization: `Bearer ${legacyGrant}`,
            allowLegacy: true,
          })
        ).status
      ).toBe(401);
    });
    expect(secretFailures(records)).toEqual([]);
  });
});

function streamRequest(
  body: ReadableStream<Uint8Array>,
  options: { method?: string; headers?: Record<string, string>; signal?: AbortSignal } = {}
): Request {
  const init: RequestInit & { duplex: 'half' } = {
    method: options.method ?? 'PUT',
    ...(options.headers === undefined ? {} : { headers: options.headers }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    body,
    duplex: 'half',
  };
  return new Request('http://worker.test/stream', init);
}

function stallingStream(cancel: () => void, onPull?: () => void): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>(
    {
      pull() {
        onPull?.();
        return new Promise<void>(() => undefined);
      },
      cancel,
    },
    { highWaterMark: 0 }
  );
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 50; index += 1) await Promise.resolve();
}

describe('bounded body read fault handling', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns an empty body for a null stream without a signal', async () => {
    const result = await readBoundedBytes({ body: null } as unknown as Request, 10);
    expect(result).toEqual(new Uint8Array());
  });

  it('fails at the deadline even when cancel does not settle a pending read', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const cancel = vi.fn(() => new Promise<void>(() => undefined));
    let notifyRead: () => void = () => {};
    const readSeen = new Promise<void>(resolve => {
      notifyRead = resolve;
    });
    const body = {
      getReader: () => ({
        read: () => {
          notifyRead();
          return new Promise<never>(() => undefined);
        },
        cancel,
      }),
      cancel,
    } as unknown as ReadableStream<Uint8Array>;
    const outcome: { settled: boolean; error?: unknown } = { settled: false };
    void readBoundedBytes({ body } as unknown as Request, 100, 25).then(
      () => {
        outcome.settled = true;
      },
      (error: unknown) => {
        outcome.settled = true;
        outcome.error = error;
      }
    );
    await readSeen;
    await vi.advanceTimersByTimeAsync(25);
    await flushMicrotasks();
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(BoundedBodyReadError);
    expect((outcome.error as BoundedBodyReadError).reason).toBe('timeout');
    expect(cancel).toHaveBeenCalled();
  });

  it('rejects a mid-stream abort promptly when cancel does not settle the pending read', async () => {
    const controller = new AbortController();
    const cancel = vi.fn(() => new Promise<void>(() => undefined));
    let notifyRead: () => void = () => {};
    const readSeen = new Promise<void>(resolve => {
      notifyRead = resolve;
    });
    const body = {
      getReader: () => ({
        read: () => {
          notifyRead();
          return new Promise<never>(() => undefined);
        },
        cancel,
      }),
      cancel,
    } as unknown as ReadableStream<Uint8Array>;
    const outcome: { settled: boolean; error?: unknown } = { settled: false };
    void readBoundedBytes({ body, signal: controller.signal } as unknown as Request, 100).then(
      () => {
        outcome.settled = true;
      },
      (error: unknown) => {
        outcome.settled = true;
        outcome.error = error;
      }
    );
    await readSeen;
    controller.abort();
    await flushMicrotasks();
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(BoundedBodyReadError);
    expect((outcome.error as BoundedBodyReadError).reason).toBe('aborted');
    expect(cancel).toHaveBeenCalled();
  });

  it('fails a stalled stream at the read deadline and cancels the reader', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const cancel = vi.fn();
    let notifyPull: () => void = () => {};
    const pullSeen = new Promise<void>(resolve => {
      notifyPull = resolve;
    });
    const request = streamRequest(stallingStream(cancel, notifyPull));
    const outcome: { settled: boolean; error?: unknown } = { settled: false };
    void readBoundedBytes(request, 100, 25).then(
      () => {
        outcome.settled = true;
      },
      (error: unknown) => {
        outcome.settled = true;
        outcome.error = error;
      }
    );
    await pullSeen;
    await vi.advanceTimersByTimeAsync(25);
    await flushMicrotasks();
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(BoundedBodyReadError);
    expect((outcome.error as BoundedBodyReadError).reason).toBe('timeout');
    expect(cancel).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects a pre-aborted signal and cancels the stream', async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    const request = streamRequest(stallingStream(cancel), { signal: controller.signal });
    controller.abort();
    const outcome: { settled: boolean; error?: unknown } = { settled: false };
    void readBoundedBytes(request, 100).then(
      () => {
        outcome.settled = true;
      },
      (error: unknown) => {
        outcome.settled = true;
        outcome.error = error;
      }
    );
    await flushMicrotasks();
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(BoundedBodyReadError);
    expect((outcome.error as BoundedBodyReadError).reason).toBe('aborted');
    expect((outcome.error as BoundedBodyReadError).cause).toBeUndefined();
    expect(cancel).toHaveBeenCalled();
  });

  it('rejects a mid-stream abort promptly and cancels the stream', async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    let notifySecondPull: () => void = () => {};
    const secondPullSeen = new Promise<void>(resolve => {
      notifySecondPull = resolve;
    });
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(streamController) {
          pulls += 1;
          if (pulls === 1) {
            streamController.enqueue(new Uint8Array([1, 2]));
            return;
          }
          notifySecondPull();
          return new Promise<void>(() => undefined);
        },
        cancel,
      },
      { highWaterMark: 0 }
    );
    const request = streamRequest(stream, { signal: controller.signal });
    const outcome: { settled: boolean; error?: unknown } = { settled: false };
    void readBoundedBytes(request, 100).then(
      () => {
        outcome.settled = true;
      },
      (error: unknown) => {
        outcome.settled = true;
        outcome.error = error;
      }
    );
    await secondPullSeen;
    controller.abort();
    await flushMicrotasks();
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(BoundedBodyReadError);
    expect((outcome.error as BoundedBodyReadError).reason).toBe('aborted');
    expect(cancel).toHaveBeenCalled();
  });

  it('classifies a mid-stream stream error as read_failed with its cause', async () => {
    const failure = new Error('stream read failed');
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.error(failure);
        },
      },
      { highWaterMark: 0 }
    );
    const request = streamRequest(stream);
    const error = await readBoundedBytes(request, 100).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(BoundedBodyReadError);
    expect((error as BoundedBodyReadError).reason).toBe('read_failed');
    expect((error as BoundedBodyReadError).cause).toBe(failure);
  });

  it('classifies a read error racing an abort as aborted', async () => {
    const controller = new AbortController();
    const stream = new ReadableStream<Uint8Array>(
      {
        pull() {
          controller.abort();
          throw new Error('racing read failure');
        },
      },
      { highWaterMark: 0 }
    );
    const request = streamRequest(stream, { signal: controller.signal });
    const error = await readBoundedBytes(request, 100).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(BoundedBodyReadError);
    expect((error as BoundedBodyReadError).reason).toBe('aborted');
  });

  it('rejects an available chunk delivered in the same turn as an abort', async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(streamController) {
          streamController.enqueue(new Uint8Array(16));
          controller.abort();
        },
        cancel,
      },
      { highWaterMark: 0 }
    );
    const request = streamRequest(stream, { signal: controller.signal });
    const error = await readBoundedBytes(request, 8).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(BoundedBodyReadError);
    expect((error as BoundedBodyReadError).reason).toBe('aborted');
    expect(cancel).toHaveBeenCalled();
  });
});

describe('control log and startup failure body faults', () => {
  const secret = 'synthetic-control-body-fault-secret';
  const identity = {
    sandboxId: 'sbx_test',
    allocationId: 'allocation_test',
    wrapperInstanceId: '00000000-0000-4000-8000-000000000001',
  };
  const batchId = '11111111-1111-4111-8111-111111111111';
  const logPath = `/sandbox-logs/${identity.sandboxId}/${identity.allocationId}/${identity.wrapperInstanceId}`;
  const allocationId = '00000000-0000-4000-8000-000000000002';

  afterEach(() => {
    vi.useRealTimers();
  });

  function logEnv(put = vi.fn().mockResolvedValue({ etag: 'etag' })) {
    return {
      env: {
        NEXTAUTH_SECRET: secret,
        R2_BUCKET: { put },
      } as unknown as Env,
      put,
    };
  }

  function logHeaders(contentType: string): Record<string, string> {
    return {
      Authorization: `Bearer ${mintControlLogUploadGrant(identity, secret)}`,
      'Content-Type': contentType,
    };
  }

  function startupEnv() {
    const dispatch = vi.fn().mockResolvedValue(true);
    const getByName = vi.fn(() => ({ reportStartupFailure: dispatch }));
    return {
      env: {
        NEXTAUTH_SECRET: secret,
        SANDBOX_CONTROL: { getByName },
      } as unknown as Env,
      getByName,
      dispatch,
    };
  }

  function startupToken(): string {
    return mintSandboxLaunchCredential(
      { sandboxId: 'sbx_test', allocationId, credential: 'a'.repeat(64) },
      secret
    );
  }

  function startupRequest(body: ReadableStream<Uint8Array>, token: string, signal?: AbortSignal) {
    return new Request('http://worker.test/sandbox-control/sbx_test/startup-failure', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body,
      ...(signal === undefined ? {} : { signal }),
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
  }

  it('times out a stalled archive upload without storing to R2', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const app = new Hono<HonoContext>();
    registerControlLogRoutes(app);
    const { env, put } = logEnv();
    const cancel = vi.fn();
    let notifyPull: () => void = () => {};
    const pullSeen = new Promise<void>(resolve => {
      notifyPull = resolve;
    });
    const request = new Request(`http://worker.test${logPath}/files.tar.gz`, {
      method: 'PUT',
      headers: logHeaders('application/gzip'),
      body: stallingStream(cancel, notifyPull),
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    let response: Response | undefined;
    let routeError: unknown;
    void Promise.resolve(app.fetch(request, env)).then(
      result => {
        response = result;
      },
      (error: unknown) => {
        routeError = error;
      }
    );
    await pullSeen;
    await vi.advanceTimersByTimeAsync(30_000);
    await flushMicrotasks();
    expect(routeError).toBeUndefined();
    expect(response).toBeDefined();
    const result = response as Response;
    expect(result.status).toBe(408);
    expect(await result.text()).toBe('Request timeout');
    expect(cancel).toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('rejects an aborted archive upload without storing to R2', async () => {
    const app = new Hono<HonoContext>();
    registerControlLogRoutes(app);
    const { env, put } = logEnv();
    const controller = new AbortController();
    const cancel = vi.fn();
    let notifySecondPull: () => void = () => {};
    const secondPullSeen = new Promise<void>(resolve => {
      notifySecondPull = resolve;
    });
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(streamController) {
          pulls += 1;
          if (pulls === 1) {
            streamController.enqueue(new Uint8Array([1]));
            return;
          }
          notifySecondPull();
          return new Promise<void>(() => undefined);
        },
        cancel,
      },
      { highWaterMark: 0 }
    );
    const request = new Request(`http://worker.test${logPath}/files.tar.gz`, {
      method: 'PUT',
      headers: logHeaders('application/gzip'),
      body: stream,
      signal: controller.signal,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    let response: Response | undefined;
    void Promise.resolve(app.fetch(request, env)).then(result => {
      response = result;
    });
    await secondPullSeen;
    controller.abort();
    await flushMicrotasks();
    expect(response).toBeDefined();
    const result = response as Response;
    expect(result.status).toBe(499);
    expect(await result.text()).toBe('Request aborted');
    expect(cancel).toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('maps an archive stream error to a 400 without storing to R2', async () => {
    const app = new Hono<HonoContext>();
    registerControlLogRoutes(app);
    const { env, put } = logEnv();
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.error(new Error('archive stream failed'));
        },
      },
      { highWaterMark: 0 }
    );
    const response = await app.fetch(
      new Request(`http://worker.test${logPath}/files.tar.gz`, {
        method: 'PUT',
        headers: logHeaders('application/gzip'),
        body: stream,
        duplex: 'half',
      } as RequestInit & { duplex: 'half' }),
      env
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('Invalid request body');
    expect(put).not.toHaveBeenCalled();
  });

  it('preserves 204 and 413 behavior for archive uploads', async () => {
    const app = new Hono<HonoContext>();
    registerControlLogRoutes(app);
    const { env, put } = logEnv();
    const accepted = await app.fetch(
      new Request(`http://worker.test${logPath}/files.tar.gz`, {
        method: 'PUT',
        headers: logHeaders('application/gzip'),
        body: new Uint8Array([0x1f, 0x8b, 0x08]),
      }),
      env
    );
    expect(accepted.status).toBe(204);
    expect(put).toHaveBeenCalledTimes(1);
    const oversized = await app.fetch(
      new Request(`http://worker.test${logPath}/files.tar.gz`, {
        method: 'PUT',
        headers: logHeaders('application/gzip'),
        body: new Uint8Array(8 * 1024 * 1024 + 1),
      }),
      env
    );
    expect(oversized.status).toBe(413);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('times out a stalled batch upload without storing to R2', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const app = new Hono<HonoContext>();
    registerControlLogRoutes(app);
    const { env, put } = logEnv();
    const cancel = vi.fn();
    let notifyPull: () => void = () => {};
    const pullSeen = new Promise<void>(resolve => {
      notifyPull = resolve;
    });
    const request = new Request(`http://worker.test${logPath}/${batchId}`, {
      method: 'PUT',
      headers: logHeaders('application/json'),
      body: stallingStream(cancel, notifyPull),
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    let response: Response | undefined;
    let routeError: unknown;
    void Promise.resolve(app.fetch(request, env)).then(
      result => {
        response = result;
      },
      (error: unknown) => {
        routeError = error;
      }
    );
    await pullSeen;
    await vi.advanceTimersByTimeAsync(30_000);
    await flushMicrotasks();
    expect(routeError).toBeUndefined();
    expect(response).toBeDefined();
    expect((response as Response).status).toBe(408);
    expect(cancel).toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('rejects an aborted batch upload without storing to R2', async () => {
    const app = new Hono<HonoContext>();
    registerControlLogRoutes(app);
    const { env, put } = logEnv();
    const controller = new AbortController();
    const cancel = vi.fn();
    let notifySecondPull: () => void = () => {};
    const secondPullSeen = new Promise<void>(resolve => {
      notifySecondPull = resolve;
    });
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(streamController) {
          pulls += 1;
          if (pulls === 1) {
            streamController.enqueue(new TextEncoder().encode('{'));
            return;
          }
          notifySecondPull();
          return new Promise<void>(() => undefined);
        },
        cancel,
      },
      { highWaterMark: 0 }
    );
    const request = new Request(`http://worker.test${logPath}/${batchId}`, {
      method: 'PUT',
      headers: logHeaders('application/json'),
      body: stream,
      signal: controller.signal,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    let response: Response | undefined;
    void Promise.resolve(app.fetch(request, env)).then(result => {
      response = result;
    });
    await secondPullSeen;
    controller.abort();
    await flushMicrotasks();
    expect(response).toBeDefined();
    const result = response as Response;
    expect(result.status).toBe(499);
    expect(await result.text()).toBe('Request aborted');
    expect(cancel).toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('maps a batch stream error to a 400 without storing to R2', async () => {
    const app = new Hono<HonoContext>();
    registerControlLogRoutes(app);
    const { env, put } = logEnv();
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.error(new Error('batch stream failed'));
        },
      },
      { highWaterMark: 0 }
    );
    const response = await app.fetch(
      new Request(`http://worker.test${logPath}/${batchId}`, {
        method: 'PUT',
        headers: logHeaders('application/json'),
        body: stream,
        duplex: 'half',
      } as RequestInit & { duplex: 'half' }),
      env
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('Invalid log batch');
    expect(put).not.toHaveBeenCalled();
  });

  it('preserves a 204 batch upload across multi-byte UTF-8 chunk boundaries', async () => {
    const app = new Hono<HonoContext>();
    registerControlLogRoutes(app);
    const { env, put } = logEnv();
    const encoded = new TextEncoder().encode(
      JSON.stringify({
        version: 1,
        sequence: 0,
        droppedRecords: 0,
        records: [
          {
            timestamp: 0,
            event: 'wrapper.status',
            fields: { phase: 'status', reason: 'é' },
          },
        ],
      })
    );
    let offset = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (offset === encoded.byteLength) return controller.close();
          controller.enqueue(encoded.slice(offset, offset + 1));
          offset += 1;
        },
      },
      { highWaterMark: 0 }
    );
    const response = await app.fetch(
      new Request(`http://worker.test${logPath}/${batchId}`, {
        method: 'PUT',
        headers: logHeaders('application/json'),
        body: stream,
        duplex: 'half',
      } as RequestInit & { duplex: 'half' }),
      env
    );
    const responseText = await response.clone().text();
    expect(response.status, responseText).toBe(204);
    expect(put).toHaveBeenCalledTimes(1);
    const storedBody = put.mock.calls[0]?.[1] as string;
    expect(JSON.parse(storedBody).records[0].fields.reason).toBe('é');
    const oversized = await app.fetch(
      new Request(`http://worker.test${logPath}/${batchId}`, {
        method: 'PUT',
        headers: logHeaders('application/json'),
        body: new Uint8Array(256 * 1024 + 1),
      }),
      env
    );
    expect(oversized.status).toBe(413);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('times out a stalled startup-failure report before DO lookup', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const app = new Hono<HonoContext>();
    registerStartupFailureRoute(app);
    const { env, getByName } = startupEnv();
    const token = startupToken();
    const cancel = vi.fn();
    let notifyPull: () => void = () => {};
    const pullSeen = new Promise<void>(resolve => {
      notifyPull = resolve;
    });
    let response: Response | undefined;
    let routeError: unknown;
    void Promise.resolve(
      app.fetch(startupRequest(stallingStream(cancel, notifyPull), token), env)
    ).then(
      result => {
        response = result;
      },
      (error: unknown) => {
        routeError = error;
      }
    );
    await pullSeen;
    await vi.advanceTimersByTimeAsync(30_000);
    await flushMicrotasks();
    expect(routeError).toBeUndefined();
    expect(response).toBeDefined();
    expect((response as Response).status).toBe(408);
    expect(cancel).toHaveBeenCalled();
    expect(getByName).not.toHaveBeenCalled();
  });

  it('rejects an aborted startup-failure report before DO lookup', async () => {
    const app = new Hono<HonoContext>();
    registerStartupFailureRoute(app);
    const { env, getByName } = startupEnv();
    const token = startupToken();
    const controller = new AbortController();
    const cancel = vi.fn();
    let notifySecondPull: () => void = () => {};
    const secondPullSeen = new Promise<void>(resolve => {
      notifySecondPull = resolve;
    });
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(streamController) {
          pulls += 1;
          if (pulls === 1) {
            streamController.enqueue(new TextEncoder().encode('{'));
            return;
          }
          notifySecondPull();
          return new Promise<void>(() => undefined);
        },
        cancel,
      },
      { highWaterMark: 0 }
    );
    let response: Response | undefined;
    void Promise.resolve(app.fetch(startupRequest(stream, token, controller.signal), env)).then(
      result => {
        response = result;
      }
    );
    await secondPullSeen;
    controller.abort();
    await flushMicrotasks();
    expect(response).toBeDefined();
    expect((response as Response).status).toBe(499);
    expect(cancel).toHaveBeenCalled();
    expect(getByName).not.toHaveBeenCalled();
  });

  it('maps a startup-failure stream error to a 400 before DO lookup', async () => {
    const app = new Hono<HonoContext>();
    registerStartupFailureRoute(app);
    const { env, getByName } = startupEnv();
    const token = startupToken();
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.error(new Error('startup report stream failed'));
        },
      },
      { highWaterMark: 0 }
    );
    const response = await app.fetch(startupRequest(stream, token), env);
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('Invalid startup report');
    expect(getByName).not.toHaveBeenCalled();
  });

  it('accepts a 204 startup report streamed across one-byte chunk boundaries', async () => {
    const app = new Hono<HonoContext>();
    registerStartupFailureRoute(app);
    const { env, dispatch } = startupEnv();
    const token = startupToken();
    const report = {
      allocationId,
      code: 'artifact_invalid',
      lock: 'held',
      lockHolderPid: 4242,
      lockHolderCommand: 'sh',
      stage: 'lock',
      causeCode: 'ENOENT',
    } as const;
    const encoded = new TextEncoder().encode(JSON.stringify(report));
    let offset = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (offset === encoded.byteLength) return controller.close();
          controller.enqueue(encoded.slice(offset, offset + 1));
          offset += 1;
        },
      },
      { highWaterMark: 0 }
    );
    const response = await app.fetch(startupRequest(stream, token), env);
    expect(response.status).toBe(204);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining(report));
  });

  it('preserves a 413 startup report without DO lookup', async () => {
    const app = new Hono<HonoContext>();
    registerStartupFailureRoute(app);
    const { env, getByName } = startupEnv();
    const token = startupToken();
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          controller.enqueue(new Uint8Array(1025).fill(0x20));
        },
        cancel,
      },
      { highWaterMark: 0 }
    );
    const response = await app.fetch(startupRequest(stream, token), env);
    expect(response.status).toBe(413);
    expect(cancel).toHaveBeenCalled();
    expect(getByName).not.toHaveBeenCalled();
  });
});
