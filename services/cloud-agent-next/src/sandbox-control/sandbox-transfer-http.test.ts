import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { HonoContext } from '../hono-context.js';
import type { SandboxTransferScope } from '../shared/control-diagnostics.js';
import type { Env } from '../types.js';
import { FixedLengthStreamStub } from '../../test/stubs/fixed-length-stream.js';
import {
  authorizeTransfer,
  declaredLength,
  mediaType,
  readBoundedBytes,
  streamToBucket,
} from './sandbox-transfer-http.js';
import { mintControlLogUploadGrant, mintSandboxTransferGrant } from './sandbox-transfer-grant.js';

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
