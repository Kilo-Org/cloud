import { describe, expect, it, vi } from 'vitest';
import type { BundleBinding } from '@kilocode/secrets-client';
import { signKiloToken } from '@kilocode/worker-utils/kilo-token';
import { USER_DATA_EXPORT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import type { ExportEnv } from './worker';
import worker, { __test__ } from './index';

const { readyObject } = vi.hoisted(() => ({ readyObject: vi.fn() }));
vi.mock('./databases', () => ({ createStateDb: () => ({ readyObject }) }));

function unexpectedBindingCall(): never {
  throw new Error('unexpected platform binding call');
}

function exportEnv(overrides: Partial<ExportEnv> = {}): ExportEnv {
  return {
    PRIMARY_STATE_DB: { connectionString: 'postgres://state.invalid/export_fixture' },
    EXPORT_WAREHOUSE_DB: { connectionString: 'postgres://warehouse.invalid/export_fixture' },
    EXPORT_BUCKET: {
      head: unexpectedBindingCall,
      get: unexpectedBindingCall,
      put: unexpectedBindingCall,
      createMultipartUpload: unexpectedBindingCall,
      resumeMultipartUpload: unexpectedBindingCall,
      delete: unexpectedBindingCall,
      list: unexpectedBindingCall,
    },
    EXPORT_QUEUE: {
      metrics: unexpectedBindingCall,
      send: unexpectedBindingCall,
      sendBatch: unexpectedBindingCall,
    },
    R2_ACCOUNT_ID: 'synthetic-export',
    R2_BUCKET_NAME: 'fixture-export',
    ...overrides,
  };
}

function invocationContext() {
  return {
    waitUntil: vi.fn<(work: Promise<unknown>) => void>(),
    passThroughOnException: unexpectedBindingCall,
    props: undefined,
  } satisfies ExecutionContext;
}

describe('download URL expiration', () => {
  const now = Date.parse('2026-08-09T03:00:00.000Z');

  it('uses five minutes when the export remains available longer', () => {
    expect(__test__.downloadExpiration('2026-08-09T04:00:00.000Z', now)).toEqual({
      expiresIn: 300,
      expiresAt: '2026-08-09T03:05:00.000Z',
    });
  });

  it('does not outlive the export retention deadline', () => {
    expect(__test__.downloadExpiration('2026-08-09T03:01:00.000Z', now)).toEqual({
      expiresIn: 60,
      expiresAt: '2026-08-09T03:01:00.000Z',
    });
    expect(__test__.downloadExpiration('2026-08-09T02:59:59.000Z', now)).toBeNull();
  });
});

describe('internal request parsing', () => {
  it('rejects chunked bodies larger than 16 KiB without relying on content-length', async () => {
    const request = new Request('https://worker.local/internal', {
      method: 'POST',
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('x'.repeat(16_385)));
          controller.close();
        },
      }),
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });

    await expect(__test__.readJson(request)).rejects.toThrow('Request body is too large');
  });
});

describe('dispatch authorization', () => {
  const message = {
    version: 1,
    operation: 'generate',
    exportId: 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c',
    generation: 0,
  } as const;

  it("does not enqueue or acknowledge another user's export", async () => {
    const state = {
      exportGenerationBelongsToUser: vi.fn().mockResolvedValue(false),
      markOutboxGenerationSent: vi.fn(),
    };
    const queue = { send: vi.fn() };

    await expect(__test__.dispatchExport(message, 'other-user', state, queue)).resolves.toBe(
      'not_found'
    );
    expect(state.exportGenerationBelongsToUser).toHaveBeenCalledWith(
      message.exportId,
      message.generation,
      'other-user'
    );
    expect(queue.send).not.toHaveBeenCalled();
    expect(state.markOutboxGenerationSent).not.toHaveBeenCalled();
  });

  it('enqueues an owned export without putting the assertion in the message', async () => {
    const state = {
      exportGenerationBelongsToUser: vi.fn().mockResolvedValue(true),
      markOutboxGenerationSent: vi.fn(),
    };
    const queue = { send: vi.fn() };

    await expect(__test__.dispatchExport(message, 'owner-user', state, queue)).resolves.toBe(
      'accepted'
    );
    expect(queue.send).toHaveBeenCalledWith(message);
    expect(state.markOutboxGenerationSent).toHaveBeenCalledWith(
      message.exportId,
      message.generation
    );
  });
});

describe('authentication contract', () => {
  const request = (key: string) =>
    new Request('https://worker.local/internal/exports/dispatch', {
      method: 'POST',
      headers: { 'x-internal-api-key': key, authorization: 'Bearer assertion' },
      body: '{}',
    });

  const readable = { get: async () => 'stored-value' };
  const unreadable = {
    get: async () => {
      throw new Error('SecretUnavailableError: NEXTAUTH_SECRET');
    },
  };

  it('answers 503 with Retry-After at the edge when the secret source is unavailable', async () => {
    // `sts` without the binding is a source failure, not a credential failure.
    const response = await worker.fetch(
      request('candidate-key'),
      exportEnv({ SECRETS_SOURCE: 'sts' })
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('30');
  });

  it('keeps 401 and does not compare on a wrong internal key', async () => {
    const getBundle = vi.fn<BundleBinding['getBundle']>(unexpectedBindingCall);
    const ctx = invocationContext();
    const response = await worker.fetch(
      request('wrong-key'),
      exportEnv({
        INTERNAL_API_SECRET: readable,
        NEXTAUTH_SECRET: readable,
        SECRETS_COMPARE_ENABLED: 'true',
        STS: { getBundle, mintTokens: unexpectedBindingCall },
      }),
      ctx
    );
    expect(response.status).toBe(401);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(getBundle).not.toHaveBeenCalled();
  });

  it('does not confirm a correct internal key when another secret cannot be read', async () => {
    const env = exportEnv({ INTERNAL_API_SECRET: readable, NEXTAUTH_SECRET: unreadable });

    // Reading every secret before judging the credential makes both keys indistinguishable.
    await expect(__test__.authenticatedUserId(request('wrong-key'), env)).resolves.toEqual({
      status: 'unavailable',
    });
    await expect(__test__.authenticatedUserId(request('stored-value'), env)).resolves.toEqual({
      status: 'unavailable',
    });
  });
});

describe('export download signing', () => {
  it.each([undefined, 'true'])('keeps legacy signing with comparison flag %s', async flag => {
    const exportId = 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c';
    const userId = 'fixture-export-owner';
    const internal = 'fixture-internal-key';
    const nextAuth = 'fixture-nextauth-secret-that-is-long-enough';
    const getBundle = vi.fn<BundleBinding['getBundle']>().mockResolvedValue({
      status: 'ok',
      workload: 'user-data-export',
      environment: 'production',
      etag: '"0123456789abcdef"',
      stale: false,
      fetchedAt: '2026-11-27T00:00:00.000Z',
      secrets: {
        INTERNAL_API_SECRET: { value: internal, version: 1 },
        NEXTAUTH_SECRET: { value: nextAuth, version: 1 },
        R2_ACCESS_KEY_ID: { value: 'fixture-other-id', version: 1 },
        R2_SECRET_ACCESS_KEY: { value: 'fixture-other-key', version: 1 },
      },
      missing: [],
    });
    const mintTokens = vi.fn(unexpectedBindingCall);
    const env = exportEnv({
      INTERNAL_API_SECRET: internal,
      NEXTAUTH_SECRET: nextAuth,
      R2_ACCESS_KEY_ID: 'fixture-serving-id',
      R2_SECRET_ACCESS_KEY: 'fixture-serving-key',
      STS: { getBundle, mintTokens },
      SECRETS_COMPARE_ENABLED: flag,
    });
    const { token } = await signKiloToken({
      userId,
      pepper: null,
      secret: nextAuth,
      expiresInSeconds: 300,
      audience: USER_DATA_EXPORT_AUDIENCE,
    });
    const request = new Request('https://worker.test/internal/exports/download', {
      method: 'POST',
      headers: { 'x-internal-api-key': internal, authorization: `Bearer ${token}` },
      body: JSON.stringify({ version: 1, exportId }),
    });
    readyObject.mockResolvedValueOnce({
      r2_object_key: 'fixture-object',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
    });
    const ctx = invocationContext();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('no outbound fetch expected'));
    try {
      const response = await worker.fetch(request, env, ctx);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(readyObject).toHaveBeenLastCalledWith(exportId, userId);
      const { downloadUrl } = (await response.json()) as { downloadUrl: string };
      const signedUrl = new URL(downloadUrl);
      expect(signedUrl.pathname).toBe('/fixture-export/fixture-object');
      expect(signedUrl.searchParams.get('X-Amz-Credential')).toMatch(/^fixture-serving-id\//);
      expect(fetch).not.toHaveBeenCalled();
      expect(mintTokens).not.toHaveBeenCalled();
      if (flag === 'true') {
        await Promise.all(ctx.waitUntil.mock.calls.map(([work]) => work));
        expect(getBundle).toHaveBeenCalledOnce();
        expect(log).toHaveBeenCalledWith('user_data_export_secrets_compare', {
          route: 'download_signing',
          secret: 'R2_ACCESS_KEY_ID+R2_SECRET_ACCESS_KEY',
          source: 'secrets-store',
          result: 'mismatch',
        });
      } else {
        expect(ctx.waitUntil).not.toHaveBeenCalled();
        expect(getBundle).not.toHaveBeenCalled();
      }
    } finally {
      fetch.mockRestore();
      log.mockRestore();
    }
  });
});
